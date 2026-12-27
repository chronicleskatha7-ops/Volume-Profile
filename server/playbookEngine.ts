import fs from 'node:fs';
import path from 'node:path';
import type { ChartHistorySession } from '../src/types.ts';
import {
  buildUnifiedConfluenceZones,
  computeCompositeProfile,
  type UnifiedConfluenceZone,
} from '../src/lib/compositeProfile.ts';
import type { ContractStoreFile } from './profileStore.ts';
import type { RadarSnapshot } from './radarEngine.ts';

export type PlaybookKeyKind = 'CVAH' | 'CPOC' | 'CVAL' | 'HVN' | 'LVN' | 'CONF';
export type PlaybookBucket = 'TOUCHING' | 'PREPARING' | 'WATCH' | 'AWAY';
export type PlaybookActionCode =
  | 'WATCH_LONG'
  | 'WATCH_SHORT'
  | 'TAKE_PROFIT'
  | 'DECISION_ZONE'
  | 'WAIT';
export type PlaybookApproach = 'FROM_ABOVE' | 'FROM_BELOW' | 'AT_LEVEL';

export interface PlaybookKeyLevel {
  id: string;
  kind: PlaybookKeyKind;
  label: string;
  role: string;
  price: number;
  zoneLow: number;
  zoneHigh: number;
  isComposite: boolean;
  confluenceLabels?: string[];
  /** Number of 1m-debounced touches on this stock's latest cached session */
  latestSessionTouches: number;
  /** Latest session bar time (IST) when touched, if any */
  lastTouchTimeIst: string | null;
  /** Measured over this stock's prior cached sessions (no lookahead) */
  histSamples: number;
  histRejectPct: number | null;
  histBreakPct: number | null;
  histAvgNet30Pct: number | null;
}

export interface PlaybookCachedStock {
  exch_seg: string;
  token: string;
  symbol: string;
  name: string;
  expiry: string;
  tickSize: number;
  sessionsCount: number;
  startDate: string;
  endDate: string;
  latestSessionDate: string;
  latestClose: number;
  latestOpen: number;
  latestHigh: number;
  latestLow: number;
  latestSessionLastTimeIst: string | null;
  latest5mRvol: number | null;
  latest5mDelta: number | null;
  previousDayDate: string | null;
  previousDayVah: number | null;
  previousDayPoc: number | null;
  previousDayVal: number | null;
  cPoc: number;
  cVah: number;
  cVal: number;
  profileLow: number;
  profileHigh: number;
  valueAreaVolumePct: number;
  hvns: Array<{ price: number; zoneLow: number; zoneHigh: number; pctOfPoc: number; prominencePct: number }>;
  lvns: Array<{ price: number; zoneLow: number; zoneHigh: number; pctOfPoc: number; prominencePct: number }>;
  keyLevels: PlaybookKeyLevel[];
  updatedAtIso: string;
}

export interface PlaybookLiveLevel extends PlaybookKeyLevel {
  distanceRs: number;
  distancePct: number;
  absDistancePct: number;
  side: 'ABOVE' | 'BELOW' | 'AT';
}

export interface PlaybookPlan {
  actionCode: PlaybookActionCode;
  actionLabel: string;
  headline: string;
  approach: PlaybookApproach;
  boxZone: 'BELOW_VALUE' | 'AT_FLOOR' | 'LOWER_VALUE' | 'AT_MAGNET' | 'UPPER_VALUE' | 'AT_CEILING' | 'ABOVE_VALUE';
  boxZoneLabel: string;
  triggerPrice: number;
  invalidationPrice: number;
  target1Price: number | null;
  target1Label: string | null;
  target2Price: number | null;
  target2Label: string | null;
  rewardPct: number | null;
  riskPct: number | null;
  rrRatio: number | null;
  waitFor: string[];
  skipIf: string;
}

export interface PlaybookRow {
  exch_seg: string;
  token: string;
  symbol: string;
  name: string;
  expiry: string;
  sessionsCount: number;
  latestSessionDate: string;
  refPrice: number;
  isLiveTick: boolean;
  lastTickIst: string | null;
  moveFromPrevClosePct: number;
  bucket: PlaybookBucket;
  positionInBoxPct: number;
  cVal: number;
  cPoc: number;
  cVah: number;
  profileLow: number;
  profileHigh: number;
  latest5mRvol: number | null;
  latest5mDelta: number | null;
  activeLevel: PlaybookLiveLevel;
  levels: PlaybookLiveLevel[];
  plan: PlaybookPlan;
}

export interface PlaybookBoardResponse {
  state: 'idle' | 'scanning' | 'ready' | 'error';
  scannedCount: number;
  totalFiles: number;
  currentSymbol: string | null;
  error: string | null;
  cacheUpdatedAtIso: string | null;
  counts: {
    touching: number;
    preparing: number;
    watch: number;
    away: number;
    floorCeiling: number;
    atMagnet: number;
    longSetups: number;
    shortSetups: number;
  };
  items: PlaybookRow[];
}

interface PlaybookCacheFile {
  version: 1;
  updatedAtIso: string;
  fileMtimes: Record<string, number>;
  stocks: Record<string, PlaybookCachedStock>;
}

const CACHE_VERSION = 1;
const STORE_DIR = path.resolve(process.cwd(), 'data', 'store');
const CACHE_PATH = path.resolve(STORE_DIR, 'playbook-cache.json');
const CONTRACT_FILE_RE = /^[A-Z]+_\d+\.json$/;
const MAX_COMPOSITE_SESSIONS = 30;
const TOUCH_BAND_PCT = 0.10;
const PREPARE_BAND_PCT = 0.40;
const WATCH_BAND_PCT = 1.00;
const HIST_TOUCH_PCT = 0.08;
const HIST_LEAVE_PCT = 0.25;
const HIST_DECISIVE_PCT = 0.3;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function timeBucket5m(timeIst: string): number {
  const [hh, mm] = timeIst.split(':').map(Number);
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return -1;
  const totalMin = hh * 60 + mm - (9 * 60 + 15);
  if (totalMin < 0 || totalMin > 375) return -1;
  return Math.floor(totalMin / 5);
}

function barDelta(bar: { open: number; close: number; high: number; low: number; volume: number }): number {
  const range = bar.high - bar.low;
  if (range <= 1e-9) {
    if (bar.close > bar.open) return bar.volume;
    if (bar.close < bar.open) return -bar.volume;
    return 0;
  }
  const dir = (bar.close - bar.open) / range;
  return dir * bar.volume;
}

function computeLast5mMetrics(sessions: ContractStoreFile['sessions'][string][]): {
  rvol: number | null;
  delta: number | null;
  lastTimeIst: string | null;
} {
  if (sessions.length === 0) return { rvol: null, delta: null, lastTimeIst: null };
  const latest = sessions[sessions.length - 1];
  const bars = latest.bars;
  if (!bars || bars.length === 0) return { rvol: null, delta: null, lastTimeIst: null };

  const lastBar = bars[bars.length - 1];
  const lastSlice = bars.slice(-5);
  const lastVol = lastSlice.reduce((s, b) => s + (b.volume || 0), 0);
  const lastDelta = Math.round(lastSlice.reduce((s, b) => s + barDelta(b), 0));
  const targetBucket = timeBucket5m(lastBar.timeIst);

  if (targetBucket < 0 || sessions.length < 3) {
    return { rvol: null, delta: lastDelta, lastTimeIst: lastBar.timeIst };
  }

  const priorSlice = sessions.slice(Math.max(0, sessions.length - 21), -1);
  let sumVol = 0;
  let sampleDays = 0;
  for (const s of priorSlice) {
    let dayBucketVol = 0;
    let found = 0;
    for (const b of s.bars) {
      if (timeBucket5m(b.timeIst) === targetBucket) {
        dayBucketVol += b.volume || 0;
        found++;
      }
    }
    if (found > 0 && dayBucketVol > 0) {
      sumVol += dayBucketVol;
      sampleDays++;
    }
  }

  const avgVol = sampleDays >= 2 ? sumVol / sampleDays : 0;
  const rvol = avgVol > 0 ? round2(lastVol / avgVol) : null;
  return { rvol, delta: lastDelta, lastTimeIst: lastBar.timeIst };
}

function countLatestSessionTouches(
  bars: ContractStoreFile['sessions'][string]['bars'],
  levelPrice: number,
  bandPct: number,
): { count: number; lastTimeIst: string | null } {
  if (!bars || bars.length === 0 || levelPrice <= 0) return { count: 0, lastTimeIst: null };
  const touchDist = levelPrice * (bandPct / 100);
  const leaveDist = levelPrice * (Math.max(bandPct * 2, HIST_LEAVE_PCT) / 100);
  let count = 0;
  let armed = true;
  let lastTimeIst: string | null = null;

  for (const b of bars) {
    const mid = (b.high + b.low) / 2;
    const touches = b.low <= levelPrice + touchDist && b.high >= levelPrice - touchDist;
    if (armed && touches) {
      count++;
      lastTimeIst = b.timeIst;
      armed = false;
    } else if (!armed && Math.abs(mid - levelPrice) >= leaveDist) {
      armed = true;
    }
  }
  return { count, lastTimeIst };
}

/**
 * Measures real historical 30-minute reaction at a given level price across
 * prior cached sessions on the exact same stock (debounced touches).
 */
function measureHistoricalReaction(
  sessions: ContractStoreFile['sessions'][string][],
  levelPrice: number,
): { samples: number; rejectPct: number | null; breakPct: number | null; avgNet30Pct: number | null } {
  if (sessions.length < 3 || levelPrice <= 0) {
    return { samples: 0, rejectPct: null, breakPct: null, avgNet30Pct: null };
  }

  const evalSessions = sessions.slice(-Math.min(sessions.length, 25));
  const touchDist = levelPrice * (HIST_TOUCH_PCT / 100);
  const leaveDist = levelPrice * (HIST_LEAVE_PCT / 100);
  const thrPct = HIST_DECISIVE_PCT;

  let samples = 0;
  let rejects = 0;
  let breaks = 0;
  let net30Sum = 0;

  for (const s of evalSessions) {
    const bars = s.bars;
    if (!bars || bars.length < 40) continue;
    let armed = true;

    for (let i = 3; i < bars.length - 31; i++) {
      const b = bars[i];
      const touches = b.low <= levelPrice + touchDist && b.high >= levelPrice - touchDist;
      if (armed && touches) {
        armed = false;
        const approachClose = bars[Math.max(0, i - 3)].close;
        const fromAbove = approachClose >= levelPrice;

        let maxBncPct = 0;
        let maxThrPct = 0;
        let outcome: 'REJ' | 'BREAK' | 'CHOP' = 'CHOP';

        const endIdx = Math.min(bars.length - 1, i + 30);
        for (let k = i + 1; k <= endIdx; k++) {
          const fk = bars[k];
          const bnc = fromAbove
            ? ((fk.high - levelPrice) / levelPrice) * 100
            : ((levelPrice - fk.low) / levelPrice) * 100;
          const thr = fromAbove
            ? ((levelPrice - fk.low) / levelPrice) * 100
            : ((fk.high - levelPrice) / levelPrice) * 100;
          if (bnc > maxBncPct) maxBncPct = bnc;
          if (thr > maxThrPct) maxThrPct = thr;

          if (outcome === 'CHOP') {
            if (bnc >= thrPct && maxThrPct < thrPct) {
              outcome = 'REJ';
            } else if (thr >= thrPct && maxBncPct < thrPct) {
              outcome = 'BREAK';
            } else if (bnc >= thrPct && maxThrPct >= thrPct) {
              // Sweep then reclaim counts as rejection only if it finishes back on the rejection side
              const endClose = bars[endIdx].close;
              const reclaimed = fromAbove ? endClose > levelPrice : endClose < levelPrice;
              outcome = reclaimed ? 'REJ' : 'BREAK';
            }
          }
        }

        const c30 = bars[endIdx].close;
        const net30 = fromAbove
          ? ((c30 - levelPrice) / levelPrice) * 100
          : ((levelPrice - c30) / levelPrice) * 100;

        samples++;
        if (outcome === 'REJ') rejects++;
        else if (outcome === 'BREAK') breaks++;
        net30Sum += net30;
      } else if (!armed && Math.abs((b.high + b.low) / 2 - levelPrice) >= leaveDist) {
        armed = true;
      }
    }
  }

  if (samples === 0) {
    return { samples: 0, rejectPct: null, breakPct: null, avgNet30Pct: null };
  }
  return {
    samples,
    rejectPct: round1((rejects / samples) * 100),
    breakPct: round1((breaks / samples) * 100),
    avgNet30Pct: round2(net30Sum / samples),
  };
}

function roleDescription(kind: PlaybookKeyKind): string {
  switch (kind) {
    case 'CVAH':
      return '30d Ceiling · Expensive edge';
    case 'CVAL':
      return '30d Floor · Cheap edge';
    case 'CPOC':
      return '30d Magnet · Fair value center';
    case 'HVN':
      return 'Thick Wall · Price pauses here';
    case 'LVN':
      return 'Thin Gap · Fast reject or break';
    case 'CONF':
      return 'Stacked 30d Zone · Multiple levels agree';
  }
}

function buildStockEntry(store: ContractStoreFile): PlaybookCachedStock | null {
  const sortedDates = Object.keys(store.sessions).sort((a, b) => a.localeCompare(b));
  if (sortedDates.length < 5) return null;

  const recentDates = sortedDates.slice(-MAX_COMPOSITE_SESSIONS);
  const recentSessions = recentDates.map((d) => store.sessions[d]).filter(Boolean);
  if (recentSessions.length < 5) return null;

  const latest = recentSessions[recentSessions.length - 1];
  const prev = recentSessions.length >= 2 ? recentSessions[recentSessions.length - 2] : null;
  if (!latest.bars || latest.bars.length === 0) return null;

  const chartSessions: ChartHistorySession[] = recentSessions.map((s, idx) => ({
    date: s.date,
    bars: [],
    bins: s.bins,
    summary: s.summary,
    pocStatus: idx === recentSessions.length - 1 ? 'CURRENT_SESSION' : 'MITIGATED',
  }));

  const tickSize = store.contract.tickSize > 0 ? store.contract.tickSize : 0.05;
  const comp = computeCompositeProfile({
    sessions: chartSessions,
    tickSize,
    targetRows: 120,
    valueAreaPct: 70,
    maxHvns: 4,
    maxLvns: 4,
  });
  if (!comp) return null;

  // Identify active naked POCs directly from precomputed session summaries & subsequent bar highs/lows
  const nakedPocList: Array<{ originDate: string; poc: number; status: 'ACTIVE' | 'MITIGATED'; isPreviousDayPoc?: boolean }> = [];
  const lastIdx = recentSessions.length - 1;
  const sessionExtremes = recentSessions.map((s) => {
    let lo = Infinity;
    let hi = -Infinity;
    for (const b of s.bars) {
      if (b.low < lo) lo = b.low;
      if (b.high > hi) hi = b.high;
    }
    return { lo, hi };
  });
  for (let i = 0; i < lastIdx; i++) {
    const poc = recentSessions[i].summary.poc;
    if (!Number.isFinite(poc) || poc <= 0) continue;
    let touched = false;
    for (let j = i + 1; j <= lastIdx; j++) {
      const ext = sessionExtremes[j];
      if (ext.lo <= poc && ext.hi >= poc) {
        touched = true;
        break;
      }
    }
    nakedPocList.push({
      originDate: recentSessions[i].date,
      poc,
      status: touched ? 'MITIGATED' : 'ACTIVE',
      isPreviousDayPoc: i === lastIdx - 1,
    });
  }

  const unifiedConfs: UnifiedConfluenceZone[] = buildUnifiedConfluenceZones({
    nakedPocs: nakedPocList,
    previousDayDate: prev ? prev.date : null,
    previousDayVah: prev ? prev.summary.vah : null,
    previousDayVal: prev ? prev.summary.val : null,
    compositeProfile: comp,
    tolerancePct: 0.15,
  }).filter((z) => z.hasComposite);

  // Build deduplicated, high-signal 30-day Key Levels only (skip daily-only noise!)
  const rawLevels: Array<{
    id: string;
    kind: PlaybookKeyKind;
    label: string;
    price: number;
    zoneLow: number;
    zoneHigh: number;
    confluenceLabels?: string[];
  }> = [];

  for (const z of unifiedConfs) {
    rawLevels.push({
      id: z.id,
      kind: 'CONF',
      label: `CONF ×${z.memberCount}`,
      price: z.center,
      zoneLow: z.low,
      zoneHigh: z.high,
      confluenceLabels: z.labels,
    });
  }

  const coveredByConf = (price: number) =>
    unifiedConfs.some((z) => price >= z.low * 0.9992 && price <= z.high * 1.0008);

  if (!coveredByConf(comp.vah)) {
    rawLevels.push({
      id: `cvah:${comp.vah}`,
      kind: 'CVAH',
      label: 'cVAH',
      price: comp.vah,
      zoneLow: round2(comp.vah - comp.rowHeight * 0.5),
      zoneHigh: round2(comp.vah + comp.rowHeight * 0.5),
    });
  }
  if (!coveredByConf(comp.poc)) {
    rawLevels.push({
      id: `cpoc:${comp.poc}`,
      kind: 'CPOC',
      label: 'cPOC',
      price: comp.poc,
      zoneLow: comp.pocLow,
      zoneHigh: comp.pocHigh,
    });
  }
  if (!coveredByConf(comp.val)) {
    rawLevels.push({
      id: `cval:${comp.val}`,
      kind: 'CVAL',
      label: 'cVAL',
      price: comp.val,
      zoneLow: round2(comp.val - comp.rowHeight * 0.5),
      zoneHigh: round2(comp.val + comp.rowHeight * 0.5),
    });
  }
  for (const hvn of comp.hvns) {
    if (!coveredByConf(hvn.price)) {
      rawLevels.push({
        id: hvn.id,
        kind: 'HVN',
        label: 'HVN',
        price: hvn.price,
        zoneLow: hvn.zoneLow,
        zoneHigh: hvn.zoneHigh,
      });
    }
  }
  for (const lvn of comp.lvns) {
    if (!coveredByConf(lvn.price)) {
      rawLevels.push({
        id: lvn.id,
        kind: 'LVN',
        label: 'LVN',
        price: lvn.price,
        zoneLow: lvn.zoneLow,
        zoneHigh: lvn.zoneHigh,
      });
    }
  }

  rawLevels.sort((a, b) => b.price - a.price);

  const keyLevels: PlaybookKeyLevel[] = rawLevels.map((lvl) => {
    const touch = countLatestSessionTouches(latest.bars, lvl.price, HIST_TOUCH_PCT);
    const hist = measureHistoricalReaction(recentSessions, lvl.price);
    return {
      id: lvl.id,
      kind: lvl.kind,
      label: lvl.label,
      role: roleDescription(lvl.kind),
      price: round2(lvl.price),
      zoneLow: round2(lvl.zoneLow),
      zoneHigh: round2(lvl.zoneHigh),
      isComposite: true,
      ...(lvl.confluenceLabels ? { confluenceLabels: lvl.confluenceLabels } : {}),
      latestSessionTouches: touch.count,
      lastTouchTimeIst: touch.lastTimeIst,
      histSamples: hist.samples,
      histRejectPct: hist.rejectPct,
      histBreakPct: hist.breakPct,
      histAvgNet30Pct: hist.avgNet30Pct,
    };
  });

  const latestClose = latest.bars[latest.bars.length - 1].close;
  const latestOpen = latest.bars[0].open;
  const m5 = computeLast5mMetrics(recentSessions);
  const symbol = store.contract.symbol || '';
  const name = symbol.replace(/\d{2}[A-Z]{3}\d{2}FUT$/i, '').replace(/FUT$/i, '') || symbol;

  return {
    exch_seg: store.contract.exch_seg,
    token: store.contract.token,
    symbol,
    name: name.toUpperCase(),
    expiry: store.contract.expiry || '',
    tickSize,
    sessionsCount: comp.sessionsCount,
    startDate: comp.startDate,
    endDate: comp.endDate,
    latestSessionDate: latest.date,
    latestClose: round2(latestClose),
    latestOpen: round2(latestOpen),
    latestHigh: round2(latest.summary.profileHigh),
    latestLow: round2(latest.summary.profileLow),
    latestSessionLastTimeIst: m5.lastTimeIst,
    latest5mRvol: m5.rvol,
    latest5mDelta: m5.delta,
    previousDayDate: prev ? prev.date : null,
    previousDayVah: prev ? round2(prev.summary.vah) : null,
    previousDayPoc: prev ? round2(prev.summary.poc) : null,
    previousDayVal: prev ? round2(prev.summary.val) : null,
    cPoc: round2(comp.poc),
    cVah: round2(comp.vah),
    cVal: round2(comp.val),
    profileLow: round2(comp.profileLow),
    profileHigh: round2(comp.profileHigh),
    valueAreaVolumePct: comp.valueAreaVolumePct,
    hvns: comp.hvns.map((h) => ({
      price: round2(h.price),
      zoneLow: round2(h.zoneLow),
      zoneHigh: round2(h.zoneHigh),
      pctOfPoc: h.pctOfPoc,
      prominencePct: h.prominencePct,
    })),
    lvns: comp.lvns.map((l) => ({
      price: round2(l.price),
      zoneLow: round2(l.zoneLow),
      zoneHigh: round2(l.zoneHigh),
      pctOfPoc: l.pctOfPoc,
      prominencePct: l.prominencePct,
    })),
    keyLevels,
    updatedAtIso: new Date().toISOString(),
  };
}

function fmtRs(n: number): string {
  return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function buildPlan(stock: PlaybookCachedStock, refPrice: number, levels: PlaybookLiveLevel[], active: PlaybookLiveLevel): PlaybookPlan {
  const span = Math.max(0.01, stock.cVah - stock.cVal);
  const posPct = ((refPrice - stock.cVal) / span) * 100;

  let boxZone: PlaybookPlan['boxZone'] = 'LOWER_VALUE';
  let boxZoneLabel = 'Lower half of 30d value';
  if (posPct < -5) {
    boxZone = 'BELOW_VALUE';
    boxZoneLabel = 'Below 30d value (cheap / breakdown)';
  } else if (posPct <= 10) {
    boxZone = 'AT_FLOOR';
    boxZoneLabel = 'Bottom edge of 30d value (Floor)';
  } else if (Math.abs(refPrice - stock.cPoc) / Math.max(0.01, refPrice) <= 0.0035) {
    boxZone = 'AT_MAGNET';
    boxZoneLabel = 'Center of 30d value (Magnet)';
  } else if (posPct < 50) {
    boxZone = 'LOWER_VALUE';
    boxZoneLabel = 'Lower half of 30d value';
  } else if (posPct < 90) {
    boxZone = 'UPPER_VALUE';
    boxZoneLabel = 'Upper half of 30d value';
  } else if (posPct <= 105) {
    boxZone = 'AT_CEILING';
    boxZoneLabel = 'Top edge of 30d value (Ceiling)';
  } else {
    boxZone = 'ABOVE_VALUE';
    boxZoneLabel = 'Above 30d value (expensive / breakout)';
  }

  const approach: PlaybookApproach =
    active.side === 'BELOW'
      ? 'FROM_ABOVE'
      : active.side === 'ABOVE'
        ? 'FROM_BELOW'
        : 'AT_LEVEL';

  const confLabels = active.confluenceLabels ?? [];
  const hasCval = active.kind === 'CVAL' || confLabels.some((l) => l === 'cVAL');
  const hasCvah = active.kind === 'CVAH' || confLabels.some((l) => l === 'cVAH');
  const hasCpoc = active.kind === 'CPOC' || confLabels.some((l) => l === 'cPOC');
  const hasHvn = active.kind === 'HVN' || confLabels.some((l) => l === 'HVN');
  const hasLvn = active.kind === 'LVN' || confLabels.some((l) => l === 'LVN');

  const aboveLevels = levels.filter((l) => l.price > active.price * 1.0015).sort((a, b) => a.price - b.price);
  const belowLevels = levels.filter((l) => l.price < active.price * 0.9985).sort((a, b) => b.price - a.price);

  const isAtEdgeFloor = hasCval || posPct <= 10;
  const isAtEdgeCeiling = hasCvah || posPct >= 90;

  const isLongBias =
    isAtEdgeFloor ||
    (approach === 'FROM_ABOVE' && (hasHvn || active.kind === 'CONF') && !hasCpoc) ||
    (approach === 'AT_LEVEL' && (hasHvn || active.kind === 'CONF') && !hasCpoc && posPct <= 40) ||
    ((approach === 'FROM_ABOVE' || (approach === 'AT_LEVEL' && posPct <= 35)) && hasLvn && posPct < 45);
  const isShortBias =
    isAtEdgeCeiling ||
    (approach === 'FROM_BELOW' && (hasHvn || active.kind === 'CONF') && !hasCpoc) ||
    (approach === 'AT_LEVEL' && (hasHvn || active.kind === 'CONF') && !hasCpoc && posPct >= 60) ||
    ((approach === 'FROM_BELOW' || (approach === 'AT_LEVEL' && posPct >= 65)) && hasLvn && posPct > 55);

  const isFar = active.absDistancePct > PREPARE_BAND_PCT;
  let actionCode: PlaybookActionCode = 'WAIT';
  let actionLabel = 'Wait';
  let headline = '';

  if (isFar) {
    actionCode = 'WAIT';
    actionLabel = 'Wait';
    headline = `Between zones (${active.absDistancePct.toFixed(2)}% from ${active.label}). Set an alert at ${fmtRs(active.price)} instead of chasing the middle.`;
  } else if (hasCpoc && !hasCval && !hasCvah && !hasHvn && !hasLvn) {
    actionCode = 'TAKE_PROFIT';
    actionLabel = 'Take Profit';
    headline = `Price is at the 30d magnet (${active.label} ${fmtRs(active.price)}). Exit existing trades here — avoid fresh entries in fair value.`;
  } else if (hasLvn && !hasCval && !hasCvah && !isLongBias && !isShortBias) {
    actionCode = 'DECISION_ZONE';
    actionLabel = 'Decision Zone';
    headline = `Thin volume gap at ${fmtRs(active.price)}. Let price pick a side — bounce back or slice cleanly through to the next node.`;
  } else if (isLongBias && !isShortBias) {
    actionCode = 'WATCH_LONG';
    actionLabel = 'Watch Long';
    headline = `Testing support at ${active.label} ${fmtRs(active.price)}. Prepare to buy ONLY if sellers fail to hold below it.`;
  } else if (isShortBias && !isLongBias) {
    actionCode = 'WATCH_SHORT';
    actionLabel = 'Watch Short';
    headline = `Testing resistance at ${active.label} ${fmtRs(active.price)}. Prepare to sell ONLY if buyers fail to hold above it.`;
  } else if (hasHvn || active.kind === 'CONF') {
    if (approach === 'FROM_ABOVE' || (approach === 'AT_LEVEL' && posPct <= 40)) {
      actionCode = 'WATCH_LONG';
      actionLabel = 'Watch Long';
      headline = `At ${active.label} wall (${fmtRs(active.price)}) in the lower zone. Watch for buyers to defend and reclaim upward.`;
    } else if (approach === 'FROM_BELOW' || (approach === 'AT_LEVEL' && posPct >= 60)) {
      actionCode = 'WATCH_SHORT';
      actionLabel = 'Watch Short';
      headline = `At ${active.label} wall (${fmtRs(active.price)}) in the upper zone. Watch for sellers to reject it back down.`;
    } else {
      actionCode = 'DECISION_ZONE';
      actionLabel = 'Decision Zone';
      headline = `Mid-range ${active.label} wall at ${fmtRs(active.price)}. Wait for a clear push away before picking a side.`;
    }
  } else {
    actionCode = 'DECISION_ZONE';
    actionLabel = 'Decision Zone';
    headline = `Price is near ${active.label} ${fmtRs(active.price)}. Wait for a clear hold or failure before acting.`;
  }

  const invalidationBuf = Math.max(stock.tickSize * 2, active.price * 0.0025);
  const triggerPrice = round2(active.price);
  const isUpPlay =
    actionCode === 'WATCH_LONG' ||
    (actionCode !== 'WATCH_SHORT' && (posPct <= 50 || approach === 'FROM_ABOVE'));

  const invalidationPrice = round2(
    isUpPlay
      ? Math.min(active.zoneLow, active.price) - invalidationBuf
      : Math.max(active.zoneHigh, active.price) + invalidationBuf,
  );

  const t1 = isUpPlay ? aboveLevels[0] ?? null : belowLevels[0] ?? null;
  const t2 = isUpPlay ? aboveLevels[1] ?? null : belowLevels[1] ?? null;

  const target1Price = t1 ? t1.price : null;
  const target1Label = t1 ? t1.label : null;
  const target2Price = t2 ? t2.price : null;
  const target2Label = t2 ? t2.label : null;

  const riskPct = triggerPrice > 0 ? round2((Math.abs(triggerPrice - invalidationPrice) / triggerPrice) * 100) : null;
  const rewardPct =
    target1Price !== null && triggerPrice > 0
      ? round2((Math.abs(target1Price - triggerPrice) / triggerPrice) * 100)
      : null;
  const rrRatio = riskPct && rewardPct && riskPct > 0 ? round2(rewardPct / riskPct) : null;

  const waitFor: string[] = [];
  let skipIf = '';

  if (actionCode === 'TAKE_PROFIT') {
    waitFor.push(`If already holding a trade into ${fmtRs(active.price)}, lock in gains or trail stops tightly.`);
    waitFor.push(`For a fresh trade, wait for price to reach an outer edge (${fmtRs(stock.cVal)} floor or ${fmtRs(stock.cVah)} ceiling).`);
    skipIf = `Do not chase small candles right inside ${fmtRs(active.zoneLow)} – ${fmtRs(active.zoneHigh)}; 30d POC tends to chop.`;
  } else if (actionCode === 'WATCH_LONG') {
    waitFor.push(`Let price tap ${fmtRs(active.price)} (or dip briefly below ${fmtRs(active.zoneLow)}) and close back ABOVE ${fmtRs(active.price)}.`);
    waitFor.push(`Favor entries when 5m volume is quiet (<0.8× dry-up) OR a big spike (≥2×) that immediately fails to push lower.`);
    waitFor.push(`Best odds if this is the 2nd hold of the day (quick leave within ~7m, not camping sideways).`);
    skipIf = `Skip the long if steady 1×–2× volume candles keep closing and staying below ${fmtRs(invalidationPrice)}.`;
  } else if (actionCode === 'WATCH_SHORT') {
    waitFor.push(`Let price tap ${fmtRs(active.price)} (or poke briefly above ${fmtRs(active.zoneHigh)}) and close back BELOW ${fmtRs(active.price)}.`);
    waitFor.push(`Favor entries when 5m volume is quiet (<0.8× dry-up) OR a climax push (≥2×) that immediately stalls.`);
    waitFor.push(`Look for fast rejection back down — avoid shorts that hover flat on the level for 10+ minutes.`);
    skipIf = `Skip the short if steady 1×–2× volume candles keep closing and holding above ${fmtRs(invalidationPrice)}.`;
  } else if (actionCode === 'DECISION_ZONE') {
    waitFor.push(`Watch the next 5–15 minutes around ${fmtRs(active.price)} (${active.label}).`);
    waitFor.push(`If price rejects cleanly back away, trade toward ${target1Price ? `${target1Label} ${fmtRs(target1Price)}` : 'the next major wall'}.`);
    skipIf = `Do not predict the direction before price closes cleanly outside ${fmtRs(active.zoneLow)} – ${fmtRs(active.zoneHigh)}.`;
  } else {
    waitFor.push(`No action yet. Price is ${active.absDistancePct.toFixed(2)}% away from ${active.label} (${fmtRs(active.price)}).`);
    waitFor.push(`Prepare alert near ${fmtRs(active.price)} so you only react at real 30d walls.`);
    skipIf = `Avoid mid-range trades between ${fmtRs(belowLevels[0]?.price ?? stock.cVal)} and ${fmtRs(aboveLevels[0]?.price ?? stock.cVah)}.`;
  }

  return {
    actionCode,
    actionLabel,
    headline,
    approach,
    boxZone,
    boxZoneLabel,
    triggerPrice,
    invalidationPrice,
    target1Price,
    target1Label,
    target2Price,
    target2Label,
    rewardPct,
    riskPct,
    rrRatio,
    waitFor,
    skipIf,
  };
}

class PlaybookEngine {
  private cache: PlaybookCacheFile = {
    version: CACHE_VERSION,
    updatedAtIso: '',
    fileMtimes: {},
    stocks: {},
  };
  private cacheLoaded = false;
  private scanState: 'idle' | 'scanning' | 'ready' | 'error' = 'idle';
  private scannedCount = 0;
  private totalFiles = 0;
  private currentSymbol: string | null = null;
  private lastError: string | null = null;
  private scanPromise: Promise<void> | null = null;
  private lastBoardKey = '';
  private lastBoard: PlaybookBoardResponse | null = null;

  warmOnBoot(): void {
    this.loadCacheOnce();
    if (this.totalFiles === 0) {
      this.totalFiles = this.listContractFiles().length;
    }
    this.startScan(false);
  }

  private loadCacheOnce() {
    if (this.cacheLoaded) return;
    this.cacheLoaded = true;
    try {
      if (!fs.existsSync(CACHE_PATH)) return;
      const parsed = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) as Partial<PlaybookCacheFile>;
      if (parsed && parsed.version === CACHE_VERSION && parsed.stocks && typeof parsed.stocks === 'object') {
        this.cache = {
          version: CACHE_VERSION,
          updatedAtIso: typeof parsed.updatedAtIso === 'string' ? parsed.updatedAtIso : '',
          fileMtimes: parsed.fileMtimes && typeof parsed.fileMtimes === 'object' ? parsed.fileMtimes : {},
          stocks: parsed.stocks,
        };
        if (Object.keys(this.cache.stocks).length > 0) {
          this.scanState = 'ready';
          this.scannedCount = Object.keys(this.cache.stocks).length;
        }
      }
    } catch {
      // start fresh on corrupt cache
    }
  }

  private saveCache() {
    try {
      if (!fs.existsSync(STORE_DIR)) fs.mkdirSync(STORE_DIR, { recursive: true });
      const tmp = `${CACHE_PATH}.${process.pid}.${Date.now()}.tmp`;
      this.cache.updatedAtIso = new Date().toISOString();
      fs.writeFileSync(tmp, JSON.stringify(this.cache), 'utf8');
      fs.renameSync(tmp, CACHE_PATH);
    } catch {
      // non-fatal
    }
  }

  startScan(force = false): void {
    this.loadCacheOnce();
    if (this.scanPromise) return;
    if (!force && this.scanState === 'ready') {
      // Check silently if any contract files are newer/missing
      const stale = this.countStaleFiles();
      if (stale === 0) return;
    }
    this.scanPromise = this.runScan(force).finally(() => {
      this.scanPromise = null;
    });
  }

  private listContractFiles(): string[] {
    try {
      if (!fs.existsSync(STORE_DIR)) return [];
      return fs.readdirSync(STORE_DIR).filter((f) => CONTRACT_FILE_RE.test(f)).sort();
    } catch {
      return [];
    }
  }

  private countStaleFiles(): number {
    const files = this.listContractFiles();
    let count = 0;
    for (const file of files) {
      try {
        const stat = fs.statSync(path.join(STORE_DIR, file));
        if (this.cache.fileMtimes[file] !== stat.mtimeMs) count++;
      } catch {
        // skip
      }
    }
    return count;
  }

  private async runScan(force: boolean): Promise<void> {
    const files = this.listContractFiles();
    this.totalFiles = files.length;
    if (files.length === 0) {
      this.scanState = 'ready';
      this.scannedCount = 0;
      return;
    }

    this.scanState = 'scanning';
    this.lastError = null;
    let processed = 0;
    let dirty = false;

    for (const file of files) {
      const fullPath = path.resolve(STORE_DIR, file);
      if (!fullPath.startsWith(STORE_DIR + path.sep)) continue;

      try {
        const stat = fs.statSync(fullPath);
        const existingMtime = this.cache.fileMtimes[file];
        const tokenGuess = file.replace(/^[A-Z]+_/, '').replace(/\.json$/, '');
        if (!force && existingMtime === stat.mtimeMs && this.cache.stocks[tokenGuess]) {
          processed++;
          this.scannedCount = processed;
          continue;
        }

        const raw = fs.readFileSync(fullPath, 'utf8');
        const parsed = JSON.parse(raw) as ContractStoreFile;
        if (parsed && parsed.contract && parsed.sessions) {
          this.currentSymbol = parsed.contract.symbol;
          const entry = buildStockEntry(parsed);
          if (entry) {
            this.cache.stocks[entry.token] = entry;
            this.cache.fileMtimes[file] = stat.mtimeMs;
            dirty = true;
          }
        }
      } catch (err) {
        this.lastError = err instanceof Error ? err.message.slice(0, 120) : 'Error reading cached contract';
      }

      processed++;
      this.scannedCount = processed;

      // Periodically flush progress and yield so live WebSocket ticks stay responsive
      if (processed % 25 === 0) {
        if (dirty) {
          this.saveCache();
          dirty = false;
        }
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    if (dirty) {
      this.saveCache();
    }
    this.currentSymbol = null;
    this.scanState = 'ready';
    this.scannedCount = Object.keys(this.cache.stocks).length;
  }

  getBoard(radarSnapshot: RadarSnapshot): PlaybookBoardResponse {
    this.loadCacheOnce();
    if (this.scanState === 'idle') {
      this.startScan(false);
    }

    const boardKey = `${radarSnapshot.updatedAtIso}|${this.cache.updatedAtIso}|${this.scanState}|${this.scannedCount}`;
    if (this.lastBoard && this.lastBoardKey === boardKey) {
      return this.lastBoard;
    }

    const radarByToken = new Map(radarSnapshot.items.map((r) => [r.token, r]));
    const rows: PlaybookRow[] = [];

    for (const stock of Object.values(this.cache.stocks)) {
      if (stock.keyLevels.length === 0) continue;
      const live = radarByToken.get(stock.token);
      const refPrice = live && live.refPrice > 0 ? live.refPrice : stock.latestClose;
      if (!Number.isFinite(refPrice) || refPrice <= 0) continue;

      const levels: PlaybookLiveLevel[] = stock.keyLevels
        .map((lvl) => {
          const distanceRs = round2(lvl.price - refPrice);
          const distancePct = round2(((lvl.price - refPrice) / refPrice) * 100);
          const absDistancePct = round2(Math.abs(distancePct));
          const inZone = refPrice >= lvl.zoneLow && refPrice <= lvl.zoneHigh;
          const side: PlaybookLiveLevel['side'] = inZone || absDistancePct <= 0.05
            ? 'AT'
            : lvl.price > refPrice
              ? 'ABOVE'
              : 'BELOW';
          return {
            ...lvl,
            distanceRs,
            distancePct,
            absDistancePct,
            side,
          };
        })
        .sort((a, b) => b.price - a.price);

      const closest = [...levels].sort((a, b) => {
        // Slight preference for Confluence zones when distance is virtually tied
        const aScore = a.absDistancePct - (a.kind === 'CONF' ? 0.04 : 0);
        const bScore = b.absDistancePct - (b.kind === 'CONF' ? 0.04 : 0);
        return aScore - bScore;
      })[0];
      if (!closest) continue;

      let bucket: PlaybookBucket = 'AWAY';
      if (closest.absDistancePct <= TOUCH_BAND_PCT) bucket = 'TOUCHING';
      else if (closest.absDistancePct <= PREPARE_BAND_PCT) bucket = 'PREPARING';
      else if (closest.absDistancePct <= WATCH_BAND_PCT) bucket = 'WATCH';

      const span = Math.max(0.01, stock.cVah - stock.cVal);
      const positionInBoxPct = round1(((refPrice - stock.cVal) / span) * 100);
      const plan = buildPlan(stock, refPrice, levels, closest);

      rows.push({
        exch_seg: stock.exch_seg,
        token: stock.token,
        symbol: stock.symbol,
        name: live?.name || stock.name,
        expiry: live?.expiry || stock.expiry,
        sessionsCount: stock.sessionsCount,
        latestSessionDate: stock.latestSessionDate,
        refPrice: round2(refPrice),
        isLiveTick: Boolean(live?.isLiveTick),
        lastTickIst: live?.lastTickIst ?? stock.latestSessionLastTimeIst,
        moveFromPrevClosePct: live ? round2(live.moveFromPrevClosePct) : 0,
        bucket,
        positionInBoxPct,
        cVal: stock.cVal,
        cPoc: stock.cPoc,
        cVah: stock.cVah,
        profileLow: stock.profileLow,
        profileHigh: stock.profileHigh,
        latest5mRvol: stock.latest5mRvol,
        latest5mDelta: stock.latest5mDelta,
        activeLevel: closest,
        levels,
        plan,
      });
    }

    const bucketRank: Record<PlaybookBucket, number> = {
      TOUCHING: 0,
      PREPARING: 1,
      WATCH: 2,
      AWAY: 3,
    };

    rows.sort((a, b) => {
      if (bucketRank[a.bucket] !== bucketRank[b.bucket]) {
        return bucketRank[a.bucket] - bucketRank[b.bucket];
      }
      if (a.activeLevel.kind === 'CONF' && b.activeLevel.kind !== 'CONF' && a.bucket === 'TOUCHING') return -1;
      if (b.activeLevel.kind === 'CONF' && a.activeLevel.kind !== 'CONF' && b.bucket === 'TOUCHING') return 1;
      return a.activeLevel.absDistancePct - b.activeLevel.absDistancePct;
    });

    const counts = {
      touching: 0,
      preparing: 0,
      watch: 0,
      away: 0,
      floorCeiling: 0,
      atMagnet: 0,
      longSetups: 0,
      shortSetups: 0,
    };

    for (const r of rows) {
      if (r.bucket === 'TOUCHING') counts.touching++;
      else if (r.bucket === 'PREPARING') counts.preparing++;
      else if (r.bucket === 'WATCH') counts.watch++;
      else counts.away++;

      if (r.bucket === 'TOUCHING' || r.bucket === 'PREPARING') {
        if (r.activeLevel.kind === 'CVAL' || r.activeLevel.kind === 'CVAH' || r.plan.boxZone === 'AT_FLOOR' || r.plan.boxZone === 'AT_CEILING') {
          counts.floorCeiling++;
        }
        if (r.plan.actionCode === 'TAKE_PROFIT') counts.atMagnet++;
        if (r.plan.actionCode === 'WATCH_LONG') counts.longSetups++;
        if (r.plan.actionCode === 'WATCH_SHORT') counts.shortSetups++;
      }
    }

    const result: PlaybookBoardResponse = {
      state: this.scanState,
      scannedCount: this.scannedCount,
      totalFiles: this.totalFiles || Object.keys(this.cache.stocks).length,
      currentSymbol: this.currentSymbol,
      error: this.lastError,
      cacheUpdatedAtIso: this.cache.updatedAtIso || null,
      counts,
      items: rows,
    };
    this.lastBoardKey = boardKey;
    this.lastBoard = result;
    return result;
  }
}

export const playbookEngine = new PlaybookEngine();
