import type { ChartHistorySession, ProfileBin } from '../types.ts';

export interface CompositeNode {
  id: string;
  kind: 'HVN' | 'LVN';
  price: number;
  zoneLow: number;
  zoneHigh: number;
  volume: number;
  smoothedVolume: number;
  pctOfPoc: number;
  prominencePct: number;
  binIndex: number;
}

export interface CompositeProfileResult {
  sessionsCount: number;
  startDate: string;
  endDate: string;
  profileLow: number;
  profileHigh: number;
  rowHeight: number;
  tickSizeUsed: number;
  totalVolume: number;
  upVolume: number;
  downVolume: number;
  poc: number;
  pocLow: number;
  pocHigh: number;
  pocVolume: number;
  pocBinIndex: number;
  vah: number;
  val: number;
  valueAreaVolumePct: number;
  bins: ProfileBin[];
  smoothed: number[];
  hvns: CompositeNode[];
  lvns: CompositeNode[];
}

function snapToTick(price: number, tick: number): number {
  const rounded = Math.round(price / tick) * tick;
  const decimals = tick >= 1 ? 0 : Math.min(4, Math.ceil(-Math.log10(tick)) + 1);
  return Number(rounded.toFixed(decimals));
}

function smoothSeries(values: number[]): number[] {
  const n = values.length;
  if (n < 5) return values.slice();
  // Symmetric [1, 2, 3, 2, 1] kernel preserves true peaks/valleys while suppressing single-row quantization noise.
  const kernel = [1, 2, 3, 2, 1];
  const out = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    let acc = 0;
    let wSum = 0;
    for (let k = -2; k <= 2; k++) {
      const idx = i + k;
      if (idx < 0 || idx >= n) continue;
      const w = kernel[k + 2];
      acc += values[idx] * w;
      wSum += w;
    }
    out[i] = wSum > 0 ? acc / wSum : 0;
  }
  return out;
}

function computePeakProminence(arr: number[], idx: number): number {
  const height = arr[idx];
  // Walk left until reaching a higher peak or edge, track lowest valley passed.
  let leftMin = height;
  for (let i = idx - 1; i >= 0; i--) {
    if (arr[i] < leftMin) leftMin = arr[i];
    if (arr[i] > height) break;
  }
  // Walk right until reaching a higher peak or edge, track lowest valley passed.
  let rightMin = height;
  for (let i = idx + 1; i < arr.length; i++) {
    if (arr[i] < rightMin) rightMin = arr[i];
    if (arr[i] > height) break;
  }
  return Math.max(0, height - Math.max(leftMin, rightMin));
}

function computeValleyProminence(arr: number[], idx: number): { prominence: number; boundedBothSides: boolean } {
  const depth = arr[idx];
  let leftMax = depth;
  let foundLowerLeft = false;
  for (let i = idx - 1; i >= 0; i--) {
    if (arr[i] > leftMax) leftMax = arr[i];
    if (arr[i] < depth) {
      foundLowerLeft = true;
      break;
    }
  }
  let rightMax = depth;
  let foundLowerRight = false;
  for (let i = idx + 1; i < arr.length; i++) {
    if (arr[i] > rightMax) rightMax = arr[i];
    if (arr[i] < depth) {
      foundLowerRight = true;
      break;
    }
  }
  const boundedBothSides = leftMax > depth && rightMax > depth;
  const reference = Math.min(leftMax, rightMax);
  // Keep outer profile edges from being misclassified as LVNs.
  if (foundLowerLeft && foundLowerRight && reference === depth) {
    return { prominence: 0, boundedBothSides: false };
  }
  return {
    prominence: boundedBothSides ? Math.max(0, reference - depth) : 0,
    boundedBothSides,
  };
}

function selectSpacedNodes<T extends { binIndex: number; prominencePct: number }>(
  candidates: T[],
  minSpacingBins: number,
  maxCount: number,
): T[] {
  const sorted = [...candidates].sort((a, b) => b.prominencePct - a.prominencePct);
  const picked: T[] = [];
  for (const c of sorted) {
    if (picked.length >= maxCount) break;
    if (picked.every((p) => Math.abs(p.binIndex - c.binIndex) >= minSpacingBins)) {
      picked.push(c);
    }
  }
  return picked.sort((a, b) => b.binIndex - a.binIndex);
}

/**
 * Aggregates cached per-session Volume Profile bins into a single multi-session
 * Composite Volume Profile with zero volume drift via proportional overlap mapping.
 *
 * Extracts:
 * - cPOC (highest total-volume composite row)
 * - cVAH / cVAL (70% Value Area expanding outward from cPOC)
 * - Smoothed HVN shelves (major institutional acceptance peaks)
 * - Smoothed LVN valleys (genuine low-volume rejection/air pockets between peaks)
 */
export function computeCompositeProfile(params: {
  sessions: ChartHistorySession[];
  tickSize: number;
  targetRows?: number;
  valueAreaPct?: number;
  maxHvns?: number;
  maxLvns?: number;
}): CompositeProfileResult | null {
  const { sessions, targetRows = 120, valueAreaPct = 70, maxHvns = 4, maxLvns = 4 } = params;
  const tick = params.tickSize > 0 ? params.tickSize : 0.05;

  const usableSessions = sessions.filter(
    (s) => Array.isArray(s.bins) && s.bins.length > 0 && s.summary.totalVolume > 0,
  );
  if (usableSessions.length === 0) return null;

  let profileLow = Infinity;
  let profileHigh = -Infinity;
  for (const s of usableSessions) {
    for (const b of s.bins) {
      if (b.totalVolume <= 0) continue;
      if (b.low < profileLow) profileLow = b.low;
      if (b.high > profileHigh) profileHigh = b.high;
    }
  }
  if (!Number.isFinite(profileLow) || !Number.isFinite(profileHigh) || profileHigh <= profileLow) {
    return null;
  }

  const span = profileHigh - profileLow;
  const ticksInSpan = Math.max(1, Math.round(span / tick));
  const rowCount = Math.max(24, Math.min(targetRows, ticksInSpan));
  const ticksPerRow = Math.max(1, Math.ceil(ticksInSpan / rowCount));
  const rowHeight = ticksPerRow * tick;
  const actualRows = Math.max(1, Math.ceil((span - 1e-9) / rowHeight));
  const gridHigh = profileLow + actualRows * rowHeight;

  const upArr = new Array<number>(actualRows).fill(0);
  const dnArr = new Array<number>(actualRows).fill(0);

  let sourceTotal = 0;
  for (const s of usableSessions) {
    for (const b of s.bins) {
      if (b.totalVolume <= 0) continue;
      const bSpan = b.high - b.low;
      const up = Math.max(0, b.upVolume);
      const dn = Math.max(0, b.downVolume);
      sourceTotal += up + dn;

      if (bSpan <= 1e-9) {
        const idx = Math.max(0, Math.min(actualRows - 1, Math.floor((b.mid - profileLow) / rowHeight)));
        upArr[idx] += up;
        dnArr[idx] += dn;
        continue;
      }

      const startIdx = Math.max(0, Math.min(actualRows - 1, Math.floor((b.low - profileLow) / rowHeight)));
      const endIdx = Math.max(0, Math.min(actualRows - 1, Math.floor((b.high - 1e-9 - profileLow) / rowHeight)));

      for (let i = startIdx; i <= endIdx; i++) {
        const rLow = profileLow + i * rowHeight;
        const rHigh = rLow + rowHeight;
        const overlap = Math.max(0, Math.min(b.high, rHigh) - Math.max(b.low, rLow));
        if (overlap <= 0) continue;
        const ratio = overlap / bSpan;
        upArr[i] += up * ratio;
        dnArr[i] += dn * ratio;
      }
    }
  }

  const totalArr = upArr.map((u, i) => u + dnArr[i]);
  const totalVolume = totalArr.reduce((acc, v) => acc + v, 0);
  const upVolume = upArr.reduce((acc, v) => acc + v, 0);
  const downVolume = dnArr.reduce((acc, v) => acc + v, 0);
  if (totalVolume <= 0 || sourceTotal <= 0) return null;

  // Locate cPOC (center-most tie-break if exact equal volume)
  let pocIdx = 0;
  let maxRowVol = -1;
  const centerIdx = (actualRows - 1) / 2;
  for (let i = 0; i < actualRows; i++) {
    const v = totalArr[i];
    if (
      v > maxRowVol + 1e-9 ||
      (Math.abs(v - maxRowVol) <= 1e-9 && Math.abs(i - centerIdx) < Math.abs(pocIdx - centerIdx))
    ) {
      maxRowVol = v;
      pocIdx = i;
    }
  }

  // Expand 70% Value Area outward from cPOC (2-row pair comparison matching TradingView/Market Profile)
  const targetVaVol = totalVolume * (valueAreaPct / 100);
  let vaLowIdx = pocIdx;
  let vaHighIdx = pocIdx;
  let vaVol = totalArr[pocIdx];

  while (vaVol < targetVaVol && (vaLowIdx > 0 || vaHighIdx < actualRows - 1)) {
    const upPair =
      vaHighIdx < actualRows - 1
        ? totalArr[vaHighIdx + 1] + (vaHighIdx + 2 < actualRows ? totalArr[vaHighIdx + 2] : 0)
        : -1;
    const dnPair =
      vaLowIdx > 0
        ? totalArr[vaLowIdx - 1] + (vaLowIdx - 2 >= 0 ? totalArr[vaLowIdx - 2] : 0)
        : -1;

    if (upPair >= dnPair && vaHighIdx < actualRows - 1) {
      vaHighIdx++;
      vaVol += totalArr[vaHighIdx];
      if (vaVol < targetVaVol && vaHighIdx < actualRows - 1) {
        vaHighIdx++;
        vaVol += totalArr[vaHighIdx];
      }
    } else if (vaLowIdx > 0) {
      vaLowIdx--;
      vaVol += totalArr[vaLowIdx];
      if (vaVol < targetVaVol && vaLowIdx > 0) {
        vaLowIdx--;
        vaVol += totalArr[vaLowIdx];
      }
    } else {
      break;
    }
  }

  const bins: ProfileBin[] = [];
  for (let i = 0; i < actualRows; i++) {
    const low = snapToTick(profileLow + i * rowHeight, tick);
    const high = snapToTick(profileLow + (i + 1) * rowHeight, tick);
    const mid = snapToTick((low + high) / 2, tick);
    const tv = totalArr[i];
    bins.push({
      index: i,
      low,
      high,
      mid,
      upVolume: upArr[i],
      downVolume: dnArr[i],
      totalVolume: tv,
      pctOfTotal: totalVolume > 0 ? (tv / totalVolume) * 100 : 0,
      inValueArea: i >= vaLowIdx && i <= vaHighIdx,
      isPoc: i === pocIdx,
    });
  }

  const smoothed = smoothSeries(totalArr);
  const maxSmoothed = Math.max(...smoothed, 1);

  // Determine active populated range so outer profile tapering tails aren't flagged as LVNs
  const tailFloor = maxSmoothed * 0.08;
  let coreStart = 0;
  while (coreStart < actualRows - 1 && smoothed[coreStart] < tailFloor) coreStart++;
  let coreEnd = actualRows - 1;
  while (coreEnd > coreStart && smoothed[coreEnd] < tailFloor) coreEnd--;

  const minSpacing = Math.max(4, Math.round(actualRows * 0.045));
  const hvnCandidates: CompositeNode[] = [];
  const lvnCandidates: CompositeNode[] = [];

  for (let i = Math.max(1, coreStart + 1); i <= Math.min(actualRows - 2, coreEnd - 1); i++) {
    const val = smoothed[i];
    const prev = smoothed[i - 1];
    const next = smoothed[i + 1];

    // Local peak (HVN)
    if (val >= prev && val >= next && (val > prev || val > next)) {
      const prom = computePeakProminence(smoothed, i);
      const promPct = (prom / maxSmoothed) * 100;
      const pctOfPoc = maxRowVol > 0 ? (totalArr[i] / maxRowVol) * 100 : 0;
      const farFromPoc = Math.abs(i - pocIdx) >= Math.max(3, Math.round(minSpacing * 0.8));

      if (farFromPoc && val >= maxSmoothed * 0.32 && promPct >= 10) {
        hvnCandidates.push({
          id: `hvn:${i}:${bins[i].mid}`,
          kind: 'HVN',
          price: bins[i].mid,
          zoneLow: bins[Math.max(0, i - 1)].low,
          zoneHigh: bins[Math.min(actualRows - 1, i + 1)].high,
          volume: totalArr[i],
          smoothedVolume: val,
          pctOfPoc: Math.round(pctOfPoc * 10) / 10,
          prominencePct: Math.round(promPct * 10) / 10,
          binIndex: i,
        });
      }
    }

    // Local valley (LVN) strictly bounded by higher smoothed volume on both sides
    if (val <= prev && val <= next && (val < prev || val < next)) {
      const { prominence, boundedBothSides } = computeValleyProminence(smoothed, i);
      const promPct = (prominence / maxSmoothed) * 100;
      const pctOfPoc = maxRowVol > 0 ? (totalArr[i] / maxRowVol) * 100 : 0;

      if (boundedBothSides && val <= maxSmoothed * 0.68 && promPct >= 10) {
        lvnCandidates.push({
          id: `lvn:${i}:${bins[i].mid}`,
          kind: 'LVN',
          price: bins[i].mid,
          zoneLow: bins[Math.max(0, i - 1)].low,
          zoneHigh: bins[Math.min(actualRows - 1, i + 1)].high,
          volume: totalArr[i],
          smoothedVolume: val,
          pctOfPoc: Math.round(pctOfPoc * 10) / 10,
          prominencePct: Math.round(promPct * 10) / 10,
          binIndex: i,
        });
      }
    }
  }

  const hvns = selectSpacedNodes(hvnCandidates, minSpacing, maxHvns);
  const lvns = selectSpacedNodes(lvnCandidates, minSpacing, maxLvns);

  return {
    sessionsCount: usableSessions.length,
    startDate: usableSessions[0].date,
    endDate: usableSessions[usableSessions.length - 1].date,
    profileLow: snapToTick(profileLow, tick),
    profileHigh: snapToTick(gridHigh, tick),
    rowHeight: snapToTick(rowHeight, tick),
    tickSizeUsed: tick,
    totalVolume,
    upVolume,
    downVolume,
    poc: bins[pocIdx].mid,
    pocLow: bins[pocIdx].low,
    pocHigh: bins[pocIdx].high,
    pocVolume: maxRowVol,
    pocBinIndex: pocIdx,
    vah: bins[vaHighIdx].high,
    val: bins[vaLowIdx].low,
    valueAreaVolumePct: totalVolume > 0 ? Math.round((vaVol / totalVolume) * 1000) / 10 : 0,
    bins,
    smoothed,
    hvns,
    lvns,
  };
}

export interface UnifiedConfluenceMember {
  kind: 'NPOC' | 'PD_VAH' | 'PD_VAL' | 'CPOC' | 'CVAH' | 'CVAL' | 'HVN' | 'LVN';
  label: string;
  price: number;
  isComposite: boolean;
}

export interface UnifiedConfluenceZone {
  id: string;
  low: number;
  high: number;
  center: number;
  widthPct: number;
  memberCount: number;
  hasComposite: boolean;
  labels: string[];
  members: UnifiedConfluenceMember[];
}

/**
 * Non-destructively clusters active nPOCs, prior-day VAH/VAL, and 30-day
 * Composite levels (cPOC, cVAH, cVAL, HVN, LVN) within `tolerancePct` (default 0.15%).
 */
export function buildUnifiedConfluenceZones(params: {
  nakedPocs: Array<{ originDate: string; poc: number; status: 'ACTIVE' | 'MITIGATED'; isPreviousDayPoc?: boolean }>;
  previousDayDate: string | null;
  previousDayVah: number | null;
  previousDayVal: number | null;
  compositeProfile: CompositeProfileResult | null;
  tolerancePct?: number;
}): UnifiedConfluenceZone[] {
  const tol = Math.max(0.01, Math.min(2, params.tolerancePct ?? 0.15));
  const members: UnifiedConfluenceMember[] = [];

  for (const np of params.nakedPocs) {
    if (np.status !== 'ACTIVE' || !Number.isFinite(np.poc) || np.poc <= 0) continue;
    members.push({
      kind: 'NPOC',
      label: np.isPreviousDayPoc ? 'PD-POC' : `nPOC ${np.originDate.slice(5)}`,
      price: np.poc,
      isComposite: false,
    });
  }

  if (params.previousDayVah !== null && params.previousDayVah > 0) {
    members.push({ kind: 'PD_VAH', label: 'PD-VAH', price: params.previousDayVah, isComposite: false });
  }
  if (params.previousDayVal !== null && params.previousDayVal > 0) {
    members.push({ kind: 'PD_VAL', label: 'PD-VAL', price: params.previousDayVal, isComposite: false });
  }

  const cp = params.compositeProfile;
  if (cp) {
    if (cp.poc > 0) members.push({ kind: 'CPOC', label: 'cPOC', price: cp.poc, isComposite: true });
    if (cp.vah > 0) members.push({ kind: 'CVAH', label: 'cVAH', price: cp.vah, isComposite: true });
    if (cp.val > 0) members.push({ kind: 'CVAL', label: 'cVAL', price: cp.val, isComposite: true });
    for (const hvn of cp.hvns) {
      members.push({ kind: 'HVN', label: 'HVN', price: hvn.price, isComposite: true });
    }
    for (const lvn of cp.lvns) {
      members.push({ kind: 'LVN', label: 'LVN', price: lvn.price, isComposite: true });
    }
  }

  if (members.length < 2) return [];
  members.sort((a, b) => a.price - b.price);

  const zones: UnifiedConfluenceZone[] = [];
  let group: UnifiedConfluenceMember[] = [members[0]];

  const flush = () => {
    if (group.length < 2) return;
    const low = group[0].price;
    const high = group[group.length - 1].price;
    const center = Math.round(((low + high) / 2) * 100) / 100;
    const widthPct = low > 0 ? Math.round(((high - low) / low) * 10000) / 100 : 0;
    const hasComposite = group.some((m) => m.isComposite);
    const labels = group.map((m) => m.label);
    zones.push({
      id: `uconf:${low.toFixed(2)}-${high.toFixed(2)}`,
      low,
      high,
      center,
      widthPct,
      memberCount: group.length,
      hasComposite,
      labels,
      members: group,
    });
  };

  for (let i = 1; i < members.length; i++) {
    const m = members[i];
    const base = group[0].price;
    const diffPct = base > 0 ? ((m.price - base) / base) * 100 : 999;
    if (diffPct <= tol) {
      group.push(m);
    } else {
      flush();
      group = [m];
    }
  }
  flush();

  return zones.sort((a, b) => {
    if (b.memberCount !== a.memberCount) return b.memberCount - a.memberCount;
    if (a.hasComposite !== b.hasComposite) return a.hasComposite ? -1 : 1;
    return b.center - a.center;
  });
}
