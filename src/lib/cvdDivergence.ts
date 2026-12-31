import type { ChartTimeframe, MultiSessionCvdBar, SessionTimeBound } from './cvd.ts';

export type CvdDivMarkerMode = 'pivot' | 'slope' | 'both';

export interface ChartDivergenceMark {
  id: string;
  sessionDate: string;
  source: 'PIVOT' | 'SLOPE';
  kind: 'ABSORPTION' | 'EXHAUSTION' | 'SLOPE_ABS';
  side: 'BULLISH' | 'BEARISH';
  bar1Idx: number;
  bar2Idx: number;
  time1: number;
  time2: number;
  time1Ist: string;
  time2Ist: string;
  price1: number;
  price2: number;
  cvd1: number;
  cvd2: number;
  label: string;
  subLabel: string;
  invalidated: boolean;
  r2?: number;
  cvdRatioPct?: number;
}

const PRICE_FLAT_TOL_PCT = 0.0008;
const PRICE_ABSORPTION_MAX_HOLD_PCT = 0.005;
const PRICE_EXTREME_MIN_PCT = 0.0012;
const MIN_PULLBACK_BETWEEN_SWINGS_PCT = 0.0022;
const INVALIDATION_CLOSE_BUF_PCT = 0.0005;
const INVALIDATION_WICK_BUF_PCT = 0.0012;
const MAX_SWING_LOOKBACK_BARS = 75;
const MIN_BARS_FOR_SCAN = 8;

function getPivotMinBars(tf: ChartTimeframe): number {
  if (tf <= 1) return 10;
  if (tf <= 3) return 8;
  if (tf <= 5) return 6;
  if (tf <= 15) return 4;
  return 3;
}

function getSlopeWindow(tf: ChartTimeframe): number {
  if (tf <= 1) return 15;
  if (tf <= 3) return 10;
  if (tf <= 5) return 6;
  return 4;
}

function isSwingHigh(
  bars: MultiSessionCvdBar[],
  i: number,
  field: 'high' | 'cvdHigh',
): boolean {
  if (i < 2 || i >= bars.length - 1) return false;
  const v = bars[i][field];
  const l1 = bars[i - 1][field];
  const l2 = bars[i - 2][field];
  const r1 = bars[i + 1][field];
  if (v < l1 || v < l2 || v < r1) return false;
  if (i + 2 < bars.length && v < bars[i + 2][field]) return false;
  return v > l1 || v > l2 || v > r1;
}

function isSwingLow(
  bars: MultiSessionCvdBar[],
  i: number,
  field: 'low' | 'cvdLow',
): boolean {
  if (i < 2 || i >= bars.length - 1) return false;
  const v = bars[i][field];
  const l1 = bars[i - 1][field];
  const l2 = bars[i - 2][field];
  const r1 = bars[i + 1][field];
  if (v > l1 || v > l2 || v > r1) return false;
  if (i + 2 < bars.length && v > bars[i + 2][field]) return false;
  return v < l1 || v < l2 || v < r1;
}

/** Numerically stable two-pass linear regression (R² guaranteed in [0, 1]). */
function linRegTwoPass(
  bars: MultiSessionCvdBar[],
  start: number,
  len: number,
  getter: (b: MultiSessionCvdBar) => number,
): { slope: number; r2: number; net: number } {
  const meanX = (len - 1) / 2;
  let sumY = 0;
  for (let i = 0; i < len; i++) {
    sumY += getter(bars[start + i]);
  }
  const meanY = sumY / len;

  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < len; i++) {
    const dx = i - meanX;
    const dy = getter(bars[start + i]) - meanY;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }

  const slope = sxx === 0 ? 0 : sxy / sxx;
  const r2 = sxx === 0 || syy === 0 ? 0 : Math.min(1, Math.max(0, (sxy * sxy) / (sxx * syy)));
  const net = getter(bars[start + len - 1]) - getter(bars[start]);
  return { slope, r2, net };
}

interface PivotCandidate {
  kind: 'ABSORPTION' | 'EXHAUSTION';
  side: 'BULLISH' | 'BEARISH';
  k: number;
  j: number;
  span: number;
  invalidated: boolean;
  strengthScore: number;
  cvdMovePctOfRange: number;
}

function detectSessionPivotMarks(
  sessBars: MultiSessionCvdBar[],
  globalOffset: number,
  sessionDate: string,
  timeframe: ChartTimeframe,
): ChartDivergenceMark[] {
  const n = sessBars.length;
  const minBars = getPivotMinBars(timeframe);
  if (n < Math.max(MIN_BARS_FOR_SCAN, minBars + 3)) return [];

  let sessionCvdHigh = -Infinity;
  let sessionCvdLow = Infinity;
  for (let i = 0; i < n; i++) {
    if (sessBars[i].cvdHigh > sessionCvdHigh) sessionCvdHigh = sessBars[i].cvdHigh;
    if (sessBars[i].cvdLow < sessionCvdLow) sessionCvdLow = sessBars[i].cvdLow;
  }
  const cvdRange = Math.max(0, sessionCvdHigh - sessionCvdLow);
  if (cvdRange <= 0) return [];

  const minCvdDiffExhaustion = cvdRange * 0.15;
  const minCvdDiffAbsorption = cvdRange * 0.18;
  const lastIdx = n - 1;
  const maxSwing2Idx = n - 2;
  const minSwing2Idx = 2 + minBars;
  if (maxSwing2Idx < minSwing2Idx) return [];

  const candidates: PivotCandidate[] = [];

  for (let j = maxSwing2Idx; j >= minSwing2Idx; j--) {
    const b2 = sessBars[j];
    const isBearPricePivot = isSwingHigh(sessBars, j, 'high');
    const isBearCvdPivot = isSwingHigh(sessBars, j, 'cvdHigh');
    const isBullPricePivot = isSwingLow(sessBars, j, 'low');
    const isBullCvdPivot = isSwingLow(sessBars, j, 'cvdLow');
    if (!isBearPricePivot && !isBearCvdPivot && !isBullPricePivot && !isBullCvdPivot) continue;

    const startK = Math.max(2, j - MAX_SWING_LOOKBACK_BARS);
    const endK = j - minBars;
    if (endK < startK) continue;

    if (isBearPricePivot || isBearCvdPivot) {
      const p2 = b2.high;
      const c2 = b2.cvdHigh;
      for (let k = startK; k <= endK; k++) {
        const kPricePivot = isSwingHigh(sessBars, k, 'high');
        const kCvdPivot = isSwingHigh(sessBars, k, 'cvdHigh');
        if (!kPricePivot && !kCvdPivot) continue;
        const p1 = sessBars[k].high;
        const c1 = sessBars[k].cvdHigh;
        if (p1 <= 0) continue;

        const ceiling = Math.max(p1, p2);
        const floorRef = Math.min(p1, p2);
        let brokenBetween = false;
        let minLowBetween = Infinity;
        for (let m = k + 1; m < j; m++) {
          if (sessBars[m].high > ceiling * 1.0005) {
            brokenBetween = true;
            break;
          }
          if (sessBars[m].low < minLowBetween) minLowBetween = sessBars[m].low;
        }
        if (brokenBetween) continue;
        if ((floorRef - minLowBetween) / floorRef < MIN_PULLBACK_BETWEEN_SWINGS_PCT) continue;

        const closeBreak = ceiling * (1 + INVALIDATION_CLOSE_BUF_PCT);
        const wickBreak = ceiling * (1 + INVALIDATION_WICK_BUF_PCT);
        let invalidated = false;
        for (let m = j + 1; m <= lastIdx; m++) {
          if (sessBars[m].close > closeBreak || sessBars[m].high > wickBreak) {
            invalidated = true;
            break;
          }
        }

        let kind: 'ABSORPTION' | 'EXHAUSTION' | null = null;
        if (
          isBearCvdPivot &&
          c2 - c1 >= minCvdDiffAbsorption &&
          p2 <= p1 * (1 + PRICE_FLAT_TOL_PCT) &&
          p2 >= p1 * (1 - PRICE_ABSORPTION_MAX_HOLD_PCT)
        ) {
          kind = 'ABSORPTION';
        } else if (
          isBearPricePivot &&
          kPricePivot &&
          p2 >= p1 * (1 + PRICE_EXTREME_MIN_PCT) &&
          c1 - c2 >= minCvdDiffExhaustion
        ) {
          kind = 'EXHAUSTION';
        }
        if (!kind) continue;

        const cvdScore = Math.abs(c2 - c1) / Math.max(1, cvdRange);
        const priceScore = (Math.abs(p2 - p1) / p1) * 10;
        candidates.push({
          kind,
          side: 'BEARISH',
          k,
          j,
          span: j - k,
          invalidated,
          strengthScore: cvdScore + priceScore,
          cvdMovePctOfRange: cvdScore * 100,
        });
        break;
      }
    }

    if (isBullPricePivot || isBullCvdPivot) {
      const p2 = b2.low;
      const c2 = b2.cvdLow;
      for (let k = startK; k <= endK; k++) {
        const kPricePivot = isSwingLow(sessBars, k, 'low');
        const kCvdPivot = isSwingLow(sessBars, k, 'cvdLow');
        if (!kPricePivot && !kCvdPivot) continue;
        const p1 = sessBars[k].low;
        const c1 = sessBars[k].cvdLow;
        if (p1 <= 0) continue;

        const floor = Math.min(p1, p2);
        const ceilRef = Math.max(p1, p2);
        let brokenBetween = false;
        let maxHighBetween = -Infinity;
        for (let m = k + 1; m < j; m++) {
          if (sessBars[m].low < floor * 0.9995) {
            brokenBetween = true;
            break;
          }
          if (sessBars[m].high > maxHighBetween) maxHighBetween = sessBars[m].high;
        }
        if (brokenBetween) continue;
        if ((maxHighBetween - ceilRef) / ceilRef < MIN_PULLBACK_BETWEEN_SWINGS_PCT) continue;

        const closeBreak = floor * (1 - INVALIDATION_CLOSE_BUF_PCT);
        const wickBreak = floor * (1 - INVALIDATION_WICK_BUF_PCT);
        let invalidated = false;
        for (let m = j + 1; m <= lastIdx; m++) {
          if (sessBars[m].close < closeBreak || sessBars[m].low < wickBreak) {
            invalidated = true;
            break;
          }
        }

        let kind: 'ABSORPTION' | 'EXHAUSTION' | null = null;
        if (
          isBullCvdPivot &&
          c1 - c2 >= minCvdDiffAbsorption &&
          p2 >= p1 * (1 - PRICE_FLAT_TOL_PCT) &&
          p2 <= p1 * (1 + PRICE_ABSORPTION_MAX_HOLD_PCT)
        ) {
          kind = 'ABSORPTION';
        } else if (
          isBullPricePivot &&
          kPricePivot &&
          p2 <= p1 * (1 - PRICE_EXTREME_MIN_PCT) &&
          c2 - c1 >= minCvdDiffExhaustion
        ) {
          kind = 'EXHAUSTION';
        }
        if (!kind) continue;

        const cvdScore = Math.abs(c2 - c1) / Math.max(1, cvdRange);
        const priceScore = (Math.abs(p2 - p1) / p1) * 10;
        candidates.push({
          kind,
          side: 'BULLISH',
          k,
          j,
          span: j - k,
          invalidated,
          strengthScore: cvdScore + priceScore,
          cvdMovePctOfRange: cvdScore * 100,
        });
        break;
      }
    }
  }

  if (candidates.length === 0) return [];

  // Prioritize active unbroken divergences first (matching scanner parity), then longest span & freshness
  candidates.sort((a, b) => {
    if (a.invalidated !== b.invalidated) return a.invalidated ? 1 : -1;
    if (b.span !== a.span) return b.span - a.span;
    if (b.j !== a.j) return b.j - a.j;
    return b.strengthScore - a.strengthScore;
  });

  // Keep non-overlapping highlights (at most 1 active + 2 extra historical per session to avoid clutter)
  const chosen: PivotCandidate[] = [];
  for (const cand of candidates) {
    if (chosen.length >= 3) break;
    const overlaps = chosen.some(
      (c) => c.side === cand.side && Math.max(c.k, cand.k) <= Math.min(c.j, cand.j),
    );
    if (overlaps) continue;
    chosen.push(cand);
  }

  return chosen.map((c) => {
    const b1 = sessBars[c.k];
    const b2 = sessBars[c.j];
    const isBear = c.side === 'BEARISH';
    const shortKind = c.kind === 'ABSORPTION' ? 'ABS' : 'EXH';
    return {
      id: `PIV:${sessionDate}:${c.side}:${c.kind}:${c.k}-${c.j}`,
      sessionDate,
      source: 'PIVOT',
      kind: c.kind,
      side: c.side,
      bar1Idx: globalOffset + c.k,
      bar2Idx: globalOffset + c.j,
      time1: b1.chartTime,
      time2: b2.chartTime,
      time1Ist: b1.timeIst,
      time2Ist: b2.timeIst,
      price1: isBear ? b1.high : b1.low,
      price2: isBear ? b2.high : b2.low,
      cvd1: isBear ? b1.cvdHigh : b1.cvdLow,
      cvd2: isBear ? b2.cvdHigh : b2.cvdLow,
      label: `${isBear ? 'BEAR' : 'BULL'} ${shortKind}`,
      subLabel: `${Math.round(c.cvdMovePctOfRange)}%`,
      invalidated: c.invalidated,
      cvdRatioPct: Math.round(c.cvdMovePctOfRange),
    };
  });
}

function detectSessionSlopeMarks(
  sessBars: MultiSessionCvdBar[],
  globalOffset: number,
  sessionDate: string,
  timeframe: ChartTimeframe,
): ChartDivergenceMark[] {
  const win = getSlopeWindow(timeframe);
  const n = sessBars.length;
  if (n < win + 2) return [];

  const marks: ChartDivergenceMark[] = [];
  let lastBullIdx = -999;
  let lastBearIdx = -999;

  for (let i = win; i < n; i++) {
    const start = i - win + 1;
    const bStart = sessBars[start];
    const bEnd = sessBars[i];
    if (bEnd.bucketStartMin < 9 * 60 + 40 || bEnd.bucketStartMin > 14 * 60 + 50) continue;

    let winVol = 0;
    for (let k = start; k <= i; k++) winVol += sessBars[k].volumeDisplay;
    if (winVol <= 0 || bStart.close <= 0) continue;

    const cReg = linRegTwoPass(sessBars, start, win, (x) => x.cvdClose);
    if (cReg.r2 < 0.75) continue;

    const cvdRatio = cReg.net / winVol;
    if (Math.abs(cvdRatio) < 0.35) continue;

    const pReg = linRegTwoPass(sessBars, start, win, (x) => x.close);
    const pPct = (pReg.net / bStart.close) * 100;

    if (
      i - lastBullIdx >= win &&
      cReg.slope < 0 &&
      cvdRatio <= -0.35 &&
      pPct >= 0 &&
      pPct <= 2.0
    ) {
      lastBullIdx = i;
      marks.push({
        id: `SLP:${sessionDate}:BULL:${start}-${i}`,
        sessionDate,
        source: 'SLOPE',
        kind: 'SLOPE_ABS',
        side: 'BULLISH',
        bar1Idx: globalOffset + start,
        bar2Idx: globalOffset + i,
        time1: bStart.chartTime,
        time2: bEnd.chartTime,
        time1Ist: bStart.timeIst,
        time2Ist: bEnd.timeIst,
        price1: bStart.close,
        price2: bEnd.close,
        cvd1: bStart.cvdClose,
        cvd2: bEnd.cvdClose,
        label: 'SLOPE↑',
        subLabel: `${Math.round(cvdRatio * 100)}%`,
        invalidated: false,
        r2: cReg.r2,
        cvdRatioPct: Math.round(cvdRatio * 100),
      });
    } else if (
      i - lastBearIdx >= win &&
      cReg.slope > 0 &&
      cvdRatio >= 0.35 &&
      pPct <= 0 &&
      pPct >= -2.0
    ) {
      lastBearIdx = i;
      marks.push({
        id: `SLP:${sessionDate}:BEAR:${start}-${i}`,
        sessionDate,
        source: 'SLOPE',
        kind: 'SLOPE_ABS',
        side: 'BEARISH',
        bar1Idx: globalOffset + start,
        bar2Idx: globalOffset + i,
        time1: bStart.chartTime,
        time2: bEnd.chartTime,
        time1Ist: bStart.timeIst,
        time2Ist: bEnd.timeIst,
        price1: bStart.close,
        price2: bEnd.close,
        cvd1: bStart.cvdClose,
        cvd2: bEnd.cvdClose,
        label: 'SLOPE↓',
        subLabel: `+${Math.round(cvdRatio * 100)}%`,
        invalidated: false,
        r2: cReg.r2,
        cvdRatioPct: Math.round(cvdRatio * 100),
      });
    }
  }

  return marks;
}

export function computeChartDivergences(params: {
  bars: MultiSessionCvdBar[];
  sessionBounds: SessionTimeBound[];
  timeframe: ChartTimeframe;
  mode: CvdDivMarkerMode;
}): ChartDivergenceMark[] {
  const { bars, sessionBounds, timeframe, mode } = params;
  if (bars.length === 0 || sessionBounds.length === 0) return [];

  const all: ChartDivergenceMark[] = [];
  for (const bound of sessionBounds) {
    const sessBars = bars.slice(bound.firstBarIndex, bound.lastBarIndex + 1);
    if (sessBars.length < 6) continue;

    if (mode === 'pivot' || mode === 'both') {
      const pivots = detectSessionPivotMarks(sessBars, bound.firstBarIndex, bound.date, timeframe);
      for (const m of pivots) all.push(m);
    }
    if (mode === 'slope' || mode === 'both') {
      const slopes = detectSessionSlopeMarks(sessBars, bound.firstBarIndex, bound.date, timeframe);
      for (const m of slopes) all.push(m);
    }
  }

  return all;
}
