import type { ChartHistorySession, CandleBar } from '../types.ts';
import type { MultiSessionCvdBar } from './cvd.ts';

export type SignalKind = 'ABS' | 'EXH' | 'BOTH';
export type SignalDirection = 'BULL' | 'BEAR';
export type SignalLevelType = 'CONFLUENCE' | 'NPOC' | 'PD_VAH' | 'PD_VAL' | 'PD_POC';
export type SignalStatus = 'CONFIRMED' | 'PENDING' | 'INVALIDATED' | 'EXPIRED';
export type TradeOutcome = 'WIN' | 'TRAIL' | 'LOSS' | 'EOD' | 'OPEN';
export type ExitMode = 'fixed_r' | 'trail_r' | 'trail_swing';

export interface AbsorptionConfig {
  levelTolPct: number;
  absMinRvol: number;
  absMaxBodyPct: number;
  absMinWickPct: number;
  exhMaxRvolRatio: number;
  triggerMaxBars: number;
  exitMode: ExitMode;
  targetR: number;
  breakevenAtR: number;
  trailDistanceR: number;
  trailSwingBars: number;
  minScore: number;
  includeConfluence: boolean;
  includeNpoc: boolean;
  includePd: boolean;
  skipOpenClose: boolean;
}

export const DEFAULT_ABSORPTION_CONFIG: AbsorptionConfig = {
  levelTolPct: 0.12,
  absMinRvol: 1.5,
  absMaxBodyPct: 40,
  absMinWickPct: 45,
  exhMaxRvolRatio: 0.85,
  triggerMaxBars: 2,
  exitMode: 'trail_r',
  targetR: 2.0,
  breakevenAtR: 2.0,
  trailDistanceR: 1.5,
  trailSwingBars: 6,
  minScore: 55,
  includeConfluence: true,
  includeNpoc: true,
  includePd: true,
  skipOpenClose: true,
};

export interface StructuralLevel {
  id: string;
  type: SignalLevelType;
  label: string;
  price: number;
  zoneLow?: number;
  zoneHigh?: number;
  originDate?: string;
  memberCount?: number;
}

export interface TrailPoint {
  barIndex: number;
  chartTime: number;
  stopPrice: number;
}

export interface SignalOutcomeStats {
  outcome: TradeOutcome;
  exitBarIndex: number | null;
  exitChartTime: number | null;
  exitTimeIst: string | null;
  exitPrice: number | null;
  rMultiple: number;
  maxFavorableR: number;
  trailPath: TrailPoint[];
}

export interface AbsorptionSignal {
  id: string;
  sessionDate: string;
  direction: SignalDirection;
  kind: SignalKind;
  isSequenceUpgrade: boolean; // EXH bar following an ABS bar at same level (e.g. sweep + dry-up)
  status: SignalStatus;
  score: number;
  lowConfidence: boolean;
  lowConfidenceNote: string | null;

  // Gate 1: Level
  level: StructuralLevel;
  distancePct: number;

  // Gate 2: Setup bar metrics
  setupBarIndex: number;
  setupChartTime: number;
  setupTimeIst: string;
  setupOpen: number;
  setupHigh: number;
  setupLow: number;
  setupClose: number;
  setupVolumeLots: number;
  rvol: number;
  bodyPct: number;
  upperWickPct: number;
  lowerWickPct: number;
  rejectionWickPct: number;
  cvdDelta: number;
  hasCvdDivergence: boolean;
  exhVolRatio: number | null;
  priorSwingTimeIst: string | null;
  reasons: string[];

  // Gate 4: Trigger bar + Risk plan (populated when CONFIRMED)
  sweepExtreme: number;
  triggerBarIndex: number | null;
  triggerChartTime: number | null;
  triggerTimeIst: string | null;
  entryPrice: number | null;
  stopPrice: number | null;
  riskPerShare: number | null;
  targetPrice: number | null;
  outcome: SignalOutcomeStats | null;

  // Immediate entry comparison baseline (entering on setupBar.close without waiting for Gate 4)
  immEntryPrice: number;
  immStopPrice: number;
  immTargetPrice: number;
  immOutcome: SignalOutcomeStats | null;
}

export interface BucketStats {
  label: string;
  total: number;
  resolved: number;
  wins: number;
  losses: number;
  eod: number;
  winRatePct: number;
  avgR: number;
  totalR: number;
  profitFactor: number | null;
}

export interface AbsorptionScorecard {
  totalSetups: number;
  confirmedCount: number;
  pendingCount: number;
  invalidatedCount: number;
  expiredCount: number;
  gate4All: BucketStats;
  immediateAll: BucketStats;
  highScore70: BucketStats;
  exitComparison: {
    fixedR: BucketStats;
    trailR: BucketStats;
    trailSwing: BucketStats;
  };
  byKind: {
    abs: BucketStats;
    exh: BucketStats;
    both: BucketStats;
  };
  byLevel: {
    confluence: BucketStats;
    npoc: BucketStats;
    pd: BucketStats;
  };
}

export interface AbsorptionAnalysisResult {
  signals: AbsorptionSignal[];
  scorecard: AbsorptionScorecard;
}

const LEVEL_PRIORITY: Record<SignalLevelType, number> = {
  CONFLUENCE: 4,
  NPOC: 3,
  PD_VAH: 2,
  PD_VAL: 2,
  PD_POC: 1,
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/**
 * Builds lookahead-free structural levels as of the OPEN of `sessions[dayIdx]`
 * using ONLY prior sessions `sessions[0 .. dayIdx - 1]`.
 */
function buildLevelsAsOfDay(
  sessions: ChartHistorySession[],
  dayIdx: number,
  config: AbsorptionConfig,
): StructuralLevel[] {
  if (dayIdx <= 0) return [];
  const prev = sessions[dayIdx - 1];
  const raw: StructuralLevel[] = [];

  // Track daily H/L envelopes of earlier sessions for exact nPOC mitigation check
  const envelopes = sessions.slice(0, dayIdx).map((s) => {
    let lo = Infinity;
    let hi = -Infinity;
    for (const b of s.bars) {
      if (b.low < lo) lo = b.low;
      if (b.high > hi) hi = b.high;
    }
    return { low: lo, high: hi };
  });

  // Prior day VAH / POC / VAL
  const pdLevels: Array<{ type: SignalLevelType; label: string; price: number }> = [
    { type: 'PD_VAH', label: `PD-VAH (${prev.date.slice(5)})`, price: prev.summary.vah },
    { type: 'PD_POC', label: `PD-POC (${prev.date.slice(5)})`, price: prev.summary.poc },
    { type: 'PD_VAL', label: `PD-VAL (${prev.date.slice(5)})`, price: prev.summary.val },
  ];

  // Active Naked POCs as of dayIdx open (unmitigated across j+1 .. dayIdx-1)
  const activeNpocs: StructuralLevel[] = [];
  for (let j = 0; j < dayIdx; j++) {
    const poc = sessions[j].summary.poc;
    let touched = false;
    for (let k = j + 1; k < dayIdx; k++) {
      if (envelopes[k].low <= poc && envelopes[k].high >= poc) {
        touched = true;
        break;
      }
    }
    if (!touched) {
      activeNpocs.push({
        id: `npoc:${sessions[j].date}:${poc}`,
        type: 'NPOC',
        label: j === dayIdx - 1 ? `PD-POC (${sessions[j].date.slice(5)})` : `nPOC (${sessions[j].date.slice(5)})`,
        price: poc,
        originDate: sessions[j].date,
      });
    }
  }

  // Build confluence clusters (active nPOCs + PD_VAH + PD_VAL within 0.15%)
  const confCandidates: Array<{ label: string; price: number }> = [
    ...activeNpocs.map((n) => ({ label: n.label, price: n.price })),
    { label: `PD-VAH (${prev.date.slice(5)})`, price: prev.summary.vah },
    { label: `PD-VAL (${prev.date.slice(5)})`, price: prev.summary.val },
  ].sort((a, b) => a.price - b.price);

  const confluenceZones: StructuralLevel[] = [];
  if (config.includeConfluence && confCandidates.length >= 2) {
    let cluster = [confCandidates[0]];
    const flushCluster = () => {
      if (cluster.length >= 2) {
        const low = cluster[0].price;
        const high = cluster[cluster.length - 1].price;
        const center = (low + high) / 2;
        confluenceZones.push({
          id: `conf:${prev.date}:${round2(low)}-${round2(high)}`,
          type: 'CONFLUENCE',
          label: `Conf ×${cluster.length}`,
          price: round2(center),
          zoneLow: low,
          zoneHigh: high,
          memberCount: cluster.length,
        });
      }
    };
    for (let i = 1; i < confCandidates.length; i++) {
      const c = confCandidates[i];
      const base = cluster[0].price;
      const diffPct = base > 0 ? ((c.price - base) / base) * 100 : 999;
      if (diffPct <= 0.15) {
        cluster.push(c);
      } else {
        flushCluster();
        cluster = [c];
      }
    }
    flushCluster();
  }

  raw.push(...confluenceZones);
  if (config.includeNpoc) raw.push(...activeNpocs);
  if (config.includePd) {
    for (const p of pdLevels) {
      // Avoid duplicating PD-POC if already listed identically as PD-POC active nPOC
      if (p.type === 'PD_POC' && config.includeNpoc && activeNpocs.some((n) => Math.abs(n.price - p.price) < 1e-6)) {
        continue;
      }
      raw.push({
        id: `pd:${prev.date}:${p.type}`,
        type: p.type,
        label: p.label,
        price: p.price,
        originDate: prev.date,
      });
    }
  }

  return raw;
}

function getLevelBounds(lvl: StructuralLevel): { low: number; high: number } {
  if (lvl.type === 'CONFLUENCE' && lvl.zoneLow !== undefined && lvl.zoneHigh !== undefined) {
    return { low: lvl.zoneLow, high: lvl.zoneHigh };
  }
  return { low: lvl.price, high: lvl.price };
}

function computeLowConfidenceGuard(
  bars1mInBucket: CandleBar[],
  barCvdDelta: number,
  tickSize: number,
): { lowConfidence: boolean; note: string | null } {
  if (bars1mInBucket.length <= 1 || Math.abs(barCvdDelta) <= 0) {
    return { lowConfidence: false, note: null };
  }
  const tick = tickSize > 0 ? tickSize : 0.05;
  const totalVol = bars1mInBucket.reduce((acc, b) => acc + b.volume, 0);
  if (totalVol <= 0) return { lowConfidence: false, note: null };

  for (const b of bars1mInBucket) {
    const share = b.volume / totalVol;
    const bodyTicks = Math.abs(b.close - b.open) / tick;
    if (share >= 0.6 && bodyTicks <= 2.01) {
      return {
        lowConfidence: true,
        note: `${b.timeIst} drove ${Math.round(share * 100)}% of vol on a ${bodyTicks.toFixed(0)}-tick body`,
      };
    }
  }
  return { lowConfidence: false, note: null };
}

function simulateOutcome(
  barsInSession: MultiSessionCvdBar[],
  entryLocalIdx: number,
  direction: SignalDirection,
  entryPrice: number,
  initialStopPrice: number,
  config: AbsorptionConfig,
  exitModeOverride: ExitMode,
  stopBuffer: number,
  isLastSession: boolean,
): SignalOutcomeStats {
  const risk = Math.abs(entryPrice - initialStopPrice);
  const trailPath: TrailPoint[] = [
    {
      barIndex: barsInSession[entryLocalIdx].index,
      chartTime: barsInSession[entryLocalIdx].chartTime,
      stopPrice: round2(initialStopPrice),
    },
  ];

  if (risk <= 1e-9) {
    return {
      outcome: 'LOSS',
      exitBarIndex: barsInSession[entryLocalIdx].index,
      exitChartTime: barsInSession[entryLocalIdx].chartTime,
      exitTimeIst: barsInSession[entryLocalIdx].timeIst,
      exitPrice: entryPrice,
      rMultiple: 0,
      maxFavorableR: 0,
      trailPath,
    };
  }

  const fixedTarget =
    direction === 'BULL'
      ? entryPrice + risk * config.targetR
      : entryPrice - risk * config.targetR;

  let activeStop = initialStopPrice;
  let peakPrice = entryPrice;
  let mfeR = 0;

  for (let i = entryLocalIdx + 1; i < barsInSession.length; i++) {
    const b = barsInSession[i];
    // Stop scanning at 15:39 IST (exclude closing auction print 15:40–15:44)
    const minOfDay = parseMinutes(b.timeIst);
    if (minOfDay >= 15 * 60 + 40) break;

    if (direction === 'BULL') {
      // 1. Check stop active AT START of bar (zero lookahead!)
      if (b.low <= activeStop) {
        const realizedR = (activeStop - entryPrice) / risk;
        return {
          outcome: realizedR >= -0.001 ? 'TRAIL' : 'LOSS',
          exitBarIndex: b.index,
          exitChartTime: b.chartTime,
          exitTimeIst: b.timeIst,
          exitPrice: round2(activeStop),
          rMultiple: round2(realizedR),
          maxFavorableR: round2(mfeR),
          trailPath,
        };
      }

      const favR = (b.high - entryPrice) / risk;
      if (favR > mfeR) mfeR = favR;

      // 2. Fixed R target check
      if (exitModeOverride === 'fixed_r' && b.high >= fixedTarget) {
        return {
          outcome: 'WIN',
          exitBarIndex: b.index,
          exitChartTime: b.chartTime,
          exitTimeIst: b.timeIst,
          exitPrice: round2(fixedTarget),
          rMultiple: round2((fixedTarget - entryPrice) / risk),
          maxFavorableR: round2(mfeR),
          trailPath,
        };
      }

      // 3. After surviving bar i, update trailing stop (never loosens!)
      if (exitModeOverride !== 'fixed_r') {
        if (b.high > peakPrice) peakPrice = b.high;
        const peakR = (peakPrice - entryPrice) / risk;
        let nextStop = activeStop;

        if (peakR >= config.breakevenAtR && nextStop < entryPrice) {
          nextStop = entryPrice;
        }

        if (exitModeOverride === 'trail_r' && peakR >= config.breakevenAtR) {
          const cand = peakPrice - risk * config.trailDistanceR;
          if (cand > nextStop) nextStop = cand;
        } else if (exitModeOverride === 'trail_swing' && peakR >= config.breakevenAtR) {
          const winStart = Math.max(entryLocalIdx, i - config.trailSwingBars + 1);
          let swingLow = Infinity;
          for (let k = winStart; k <= i; k++) {
            if (barsInSession[k].low < swingLow) swingLow = barsInSession[k].low;
          }
          const cand = swingLow - stopBuffer;
          if (cand > nextStop) nextStop = cand;
        }

        if (nextStop > activeStop + 1e-6) {
          activeStop = nextStop;
          trailPath.push({ barIndex: b.index, chartTime: b.chartTime, stopPrice: round2(activeStop) });
        }
      }
    } else {
      // BEAR
      if (b.high >= activeStop) {
        const realizedR = (entryPrice - activeStop) / risk;
        return {
          outcome: realizedR >= -0.001 ? 'TRAIL' : 'LOSS',
          exitBarIndex: b.index,
          exitChartTime: b.chartTime,
          exitTimeIst: b.timeIst,
          exitPrice: round2(activeStop),
          rMultiple: round2(realizedR),
          maxFavorableR: round2(mfeR),
          trailPath,
        };
      }

      const favR = (entryPrice - b.low) / risk;
      if (favR > mfeR) mfeR = favR;

      if (exitModeOverride === 'fixed_r' && b.low <= fixedTarget) {
        return {
          outcome: 'WIN',
          exitBarIndex: b.index,
          exitChartTime: b.chartTime,
          exitTimeIst: b.timeIst,
          exitPrice: round2(fixedTarget),
          rMultiple: round2((entryPrice - fixedTarget) / risk),
          maxFavorableR: round2(mfeR),
          trailPath,
        };
      }

      if (exitModeOverride !== 'fixed_r') {
        if (b.low < peakPrice) peakPrice = b.low;
        const peakR = (entryPrice - peakPrice) / risk;
        let nextStop = activeStop;

        if (peakR >= config.breakevenAtR && nextStop > entryPrice) {
          nextStop = entryPrice;
        }

        if (exitModeOverride === 'trail_r' && peakR >= config.breakevenAtR) {
          const cand = peakPrice + risk * config.trailDistanceR;
          if (cand < nextStop) nextStop = cand;
        } else if (exitModeOverride === 'trail_swing' && peakR >= config.breakevenAtR) {
          const winStart = Math.max(entryLocalIdx, i - config.trailSwingBars + 1);
          let swingHigh = -Infinity;
          for (let k = winStart; k <= i; k++) {
            if (barsInSession[k].high > swingHigh) swingHigh = barsInSession[k].high;
          }
          const cand = swingHigh + stopBuffer;
          if (cand < nextStop) nextStop = cand;
        }

        if (nextStop < activeStop - 1e-6) {
          activeStop = nextStop;
          trailPath.push({ barIndex: b.index, chartTime: b.chartTime, stopPrice: round2(activeStop) });
        }
      }
    }
  }

  // Exit at last intraday bar prior to 15:40
  let lastValid = barsInSession[entryLocalIdx];
  for (let i = barsInSession.length - 1; i > entryLocalIdx; i--) {
    if (parseMinutes(barsInSession[i].timeIst) < 15 * 60 + 40) {
      lastValid = barsInSession[i];
      break;
    }
  }

  const realizedR =
    direction === 'BULL'
      ? (lastValid.close - entryPrice) / risk
      : (entryPrice - lastValid.close) / risk;

  if (isLastSession && lastValid.index === barsInSession[entryLocalIdx].index) {
    return {
      outcome: 'OPEN',
      exitBarIndex: null,
      exitChartTime: null,
      exitTimeIst: null,
      exitPrice: null,
      rMultiple: 0,
      maxFavorableR: 0,
      trailPath,
    };
  }

  return {
    outcome: 'EOD',
    exitBarIndex: lastValid.index,
    exitChartTime: lastValid.chartTime,
    exitTimeIst: lastValid.timeIst,
    exitPrice: round2(lastValid.close),
    rMultiple: round2(realizedR),
    maxFavorableR: round2(mfeR),
    trailPath,
  };
}

function summarizeBucket(label: string, outcomes: SignalOutcomeStats[]): BucketStats {
  const total = outcomes.length;
  const resolvedArr = outcomes.filter((o) => o.outcome !== 'OPEN');
  const resolved = resolvedArr.length;
  const wins = resolvedArr.filter((o) => o.outcome === 'WIN' || (o.outcome === 'TRAIL' && o.rMultiple > 0.05)).length;
  const losses = resolvedArr.filter((o) => o.outcome === 'LOSS').length;
  const eod = resolvedArr.filter((o) => o.outcome === 'EOD' || (o.outcome === 'TRAIL' && o.rMultiple <= 0.05)).length;

  let totalR = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  for (const o of resolvedArr) {
    totalR += o.rMultiple;
    if (o.rMultiple > 0) grossWinR += o.rMultiple;
    else if (o.rMultiple < 0) grossLossR += Math.abs(o.rMultiple);
  }

  const winDecided = wins + losses;
  const winRatePct = winDecided > 0 ? (wins / winDecided) * 100 : 0;
  const avgR = resolved > 0 ? totalR / resolved : 0;
  const profitFactor = grossLossR > 0 ? grossWinR / grossLossR : grossWinR > 0 ? 99 : null;

  return {
    label,
    total,
    resolved,
    wins,
    losses,
    eod,
    winRatePct: Math.round(winRatePct * 10) / 10,
    avgR: Math.round(avgR * 100) / 100,
    totalR: Math.round(totalR * 100) / 100,
    profitFactor: profitFactor !== null ? Math.round(profitFactor * 100) / 100 : null,
  };
}

export function detectAbsorptionExhaustion(params: {
  sessions: ChartHistorySession[];
  cvdBars: MultiSessionCvdBar[];
  timeframe: number;
  tickSize: number;
  config?: Partial<AbsorptionConfig>;
}): AbsorptionAnalysisResult {
  const config: AbsorptionConfig = { ...DEFAULT_ABSORPTION_CONFIG, ...(params.config ?? {}) };
  const { sessions, cvdBars, timeframe, tickSize } = params;
  const tick = tickSize > 0 ? tickSize : 0.05;
  const stopBuffer = Math.max(tick * 2, 0.1);

  // Group cvdBars by sessionDate
  const barsByDate = new Map<string, MultiSessionCvdBar[]>();
  for (const b of cvdBars) {
    let arr = barsByDate.get(b.sessionDate);
    if (!arr) {
      arr = [];
      barsByDate.set(b.sessionDate, arr);
    }
    arr.push(b);
  }

  const signals: AbsorptionSignal[] = [];
  const fixedROutcomes: SignalOutcomeStats[] = [];
  const trailROutcomes: SignalOutcomeStats[] = [];
  const trailSwingOutcomes: SignalOutcomeStats[] = [];

  for (let dayIdx = 1; dayIdx < sessions.length; dayIdx++) {
    const sess = sessions[dayIdx];
    const dayBars = barsByDate.get(sess.date);
    if (!dayBars || dayBars.length < 5) continue;

    const levels = buildLevelsAsOfDay(sessions, dayIdx, config);
    if (levels.length === 0) continue;

    // Index raw 1m bars by bucket start time for the low-confidence guard
    const raw1mByBucket = new Map<number, CandleBar[]>();
    const sessionOpenMin = 9 * 60 + 15;
    for (const rb of sess.bars) {
      const m = parseMinutes(rb.timeIst);
      const bs = sessionOpenMin + Math.floor(Math.max(0, m - sessionOpenMin) / timeframe) * timeframe;
      let arr = raw1mByBucket.get(bs);
      if (!arr) {
        arr = [];
        raw1mByBucket.set(bs, arr);
      }
      arr.push(rb);
    }

    const isLastSession = dayIdx === sessions.length - 1;
    let lastSignalEndIdx = -1;
    let lastAbsBar: { localIdx: number; levelId: string; direction: SignalDirection } | null = null;

    for (let i = 0; i < dayBars.length; i++) {
      const b = dayBars[i];
      const minOfDay = parseMinutes(b.timeIst);

      // Gate 3: Skip opening volatility (09:15–09:19) and closing auction (15:40–15:44)
      if (config.skipOpenClose && (minOfDay < 9 * 60 + 20 || minOfDay >= 15 * 60 + 40)) {
        continue;
      }

      // Compute rolling 20-bar volume average (include prior session tail if early in day)
      const globalIdx = b.index;
      const winStart = Math.max(0, globalIdx - 20);
      let sumVol = 0;
      let countVol = 0;
      for (let k = winStart; k < globalIdx; k++) {
        sumVol += cvdBars[k].volumeLots;
        countVol++;
      }
      const avgVol = countVol > 0 ? sumVol / countVol : b.volumeLots;
      const rvol = avgVol > 0 ? b.volumeLots / avgVol : 1;

      const range = Math.max(tick, b.high - b.low);
      const body = Math.abs(b.close - b.open);
      const bodyPct = (body / range) * 100;
      const upperWickPct = ((b.high - Math.max(b.open, b.close)) / range) * 100;
      const lowerWickPct = ((Math.min(b.open, b.close) - b.low) / range) * 100;

      // Gate 1: Match best structural level touched/swept by this bar
      const tol = b.close * (config.levelTolPct / 100);
      let bestLevel: StructuralLevel | null = null;
      let bestDistPct = Infinity;

      for (const lvl of levels) {
        const bounds = getLevelBounds(lvl);
        if (b.low <= bounds.high + tol && b.high >= bounds.low - tol) {
          const distPct = lvl.price > 0 ? (Math.abs(b.close - lvl.price) / lvl.price) * 100 : 0;
          if (
            !bestLevel ||
            LEVEL_PRIORITY[lvl.type] > LEVEL_PRIORITY[bestLevel.type] ||
            (LEVEL_PRIORITY[lvl.type] === LEVEL_PRIORITY[bestLevel.type] && distPct < bestDistPct)
          ) {
            bestLevel = lvl;
            bestDistPct = distPct;
          }
        }
      }
      if (!bestLevel) continue;

      const bounds = getLevelBounds(bestLevel);

      // Infer likely setup direction (support rejection = BULL, resistance rejection = BEAR)
      const bullSide =
        (b.open >= bounds.low - tol && b.low <= bounds.high + tol && b.close >= bounds.low - tol * 0.5) ||
        lowerWickPct >= upperWickPct + 12;
      const bearSide =
        (b.open <= bounds.high + tol && b.high >= bounds.low - tol && b.close <= bounds.high + tol * 0.5) ||
        upperWickPct >= lowerWickPct + 12;

      let direction: SignalDirection;
      if (bullSide && !bearSide) direction = 'BULL';
      else if (bearSide && !bullSide) direction = 'BEAR';
      else direction = lowerWickPct >= upperWickPct ? 'BULL' : 'BEAR';

      const rejectionWickPct = direction === 'BULL' ? lowerWickPct : upperWickPct;

      // Gate 2A: Absorption check (high effort + tight body or long rejection wick holding level)
      const isAbs =
        rvol >= config.absMinRvol &&
        (bodyPct <= config.absMaxBodyPct || rejectionWickPct >= config.absMinWickPct);

      // Gate 2B: Exhaustion check (new/retested swing extreme + fading vol and/or CVD divergence)
      let isExh = false;
      let hasCvdDivergence = false;
      let exhVolRatio: number | null = null;
      let priorSwingTimeIst: string | null = null;

      const lbStart = Math.max(0, i - 14);
      const lbEnd = i - 2; // at least 2 bars ago
      if (lbEnd >= lbStart) {
        let swingBar: MultiSessionCvdBar | null = null;
        for (let k = lbStart; k <= lbEnd; k++) {
          const cand = dayBars[k];
          if (!swingBar) swingBar = cand;
          else if (direction === 'BULL' && cand.low < swingBar.low) swingBar = cand;
          else if (direction === 'BEAR' && cand.high > swingBar.high) swingBar = cand;
        }
        if (swingBar) {
          const sweptOrRetested =
            direction === 'BULL'
              ? b.low <= swingBar.low + tol * 0.5
              : b.high >= swingBar.high - tol * 0.5;
          const volFading = swingBar.volumeLots > 0 && b.volumeLots <= swingBar.volumeLots * config.exhMaxRvolRatio;
          const cvdDiv =
            direction === 'BULL'
              ? b.cvdLow > swingBar.cvdLow
              : b.cvdHigh < swingBar.cvdHigh;
          const closedRejected =
            direction === 'BULL'
              ? rejectionWickPct >= 38 && b.close >= bounds.low - tol * 0.35
              : rejectionWickPct >= 38 && b.close <= bounds.high + tol * 0.35;

          if (sweptOrRetested && closedRejected && (volFading || cvdDiv)) {
            isExh = true;
            hasCvdDivergence = cvdDiv;
            exhVolRatio = swingBar.volumeLots > 0 ? Math.round((b.volumeLots / swingBar.volumeLots) * 100) / 100 : null;
            priorSwingTimeIst = swingBar.timeIst;
          }
        }
      }

      if (!isAbs && !isExh) continue;

      // Avoid emitting back-to-back overlapping duplicates unless this is a clean ABS -> EXH sequence upgrade
      const isSequenceUpgrade =
        Boolean(isExh) &&
        lastAbsBar !== null &&
        lastAbsBar.levelId === bestLevel.id &&
        lastAbsBar.direction === direction &&
        i - lastAbsBar.localIdx <= 2;

      if (i <= lastSignalEndIdx && !isSequenceUpgrade) continue;

      // Build transparent 0–100 evidence score
      let score = 0;
      const reasons: string[] = [];

      // Location points (max 25)
      if (bestLevel.type === 'CONFLUENCE') {
        score += 25;
        reasons.push(`Confluence zone (${bestLevel.label})`);
      } else if (bestLevel.type === 'NPOC') {
        score += 20;
        reasons.push(`Active ${bestLevel.label}`);
      } else {
        score += 15;
        reasons.push(`${bestLevel.label}`);
      }

      // Absorption / volume points (max 35)
      if (isAbs) {
        const volPts = Math.min(20, Math.round(10 + (rvol - config.absMinRvol) * 6));
        score += volPts;
        reasons.push(`High effort: ${rvol.toFixed(1)}× avg vol`);
        const shapePts = rejectionWickPct >= config.absMinWickPct ? 15 : 10;
        score += shapePts;
        reasons.push(
          rejectionWickPct >= config.absMinWickPct
            ? `Strong ${direction === 'BULL' ? 'lower' : 'upper'} wick ${Math.round(rejectionWickPct)}% (body ${Math.round(bodyPct)}%)`
            : `Compressed body ${Math.round(bodyPct)}% stalled at level`,
        );
      }

      // Exhaustion / divergence points (max 30)
      if (isExh) {
        score += 15;
        reasons.push(
          exhVolRatio !== null
            ? `Swing ${direction === 'BULL' ? 'low' : 'high'} sweep vs ${priorSwingTimeIst} (${exhVolRatio.toFixed(2)}× vol)`
            : `Exhaustion sweep vs ${priorSwingTimeIst}`,
        );
        if (hasCvdDivergence) {
          score += 15;
          reasons.push(`CVD divergence at extreme`);
        }
      }

      if (isAbs && isExh) {
        score += 10;
        reasons.push('Both ABS + EXH converged on same bar');
      } else if (isSequenceUpgrade) {
        score += 10;
        reasons.push('Sequence upgrade: ABS followed by EXH sweep');
      }

      // Extra wick / close reclaim polish (max 10)
      const cleanReclaim =
        direction === 'BULL' ? b.close >= bounds.low : b.close <= bounds.high;
      if (cleanReclaim) {
        score += 8;
        reasons.push(`Closed cleanly ${direction === 'BULL' ? 'above' : 'below'} level`);
      }

      score = Math.min(100, score);
      if (score < config.minScore) continue;

      const kind: SignalKind = isAbs && isExh ? 'BOTH' : isAbs ? 'ABS' : 'EXH';
      if (isAbs) {
        lastAbsBar = { localIdx: i, levelId: bestLevel.id, direction };
      }

      const raw1m = raw1mByBucket.get(b.bucketStartMin) ?? [];
      const guard = computeLowConfidenceGuard(raw1m, b.cvdDelta, tick);

      // Gate 4: Confirmation state machine across the next `1 .. triggerMaxBars` closed bars
      let sweepExtreme = direction === 'BULL' ? b.low : b.high;
      let status: SignalStatus = isLastSession && i >= dayBars.length - 1 ? 'PENDING' : 'EXPIRED';
      let triggerBarIndex: number | null = null;
      let triggerChartTime: number | null = null;
      let triggerTimeIst: string | null = null;
      let entryPrice: number | null = null;
      let stopPrice: number | null = null;
      let riskPerShare: number | null = null;
      let targetPrice: number | null = null;
      let outcome: SignalOutcomeStats | null = null;

      const maxCheck = Math.min(dayBars.length - 1, i + config.triggerMaxBars);
      for (let t = i + 1; t <= maxCheck; t++) {
        const tb = dayBars[t];
        const tMin = parseMinutes(tb.timeIst);
        if (config.skipOpenClose && tMin >= 15 * 60 + 40) {
          status = 'EXPIRED';
          break;
        }

        // Update sweep extreme if next bar briefly wicks past and snaps back inside
        if (direction === 'BULL' && tb.low < sweepExtreme) {
          if (tb.close < sweepExtreme - tol * 0.6) {
            status = 'INVALIDATED';
            break;
          }
          sweepExtreme = tb.low;
        } else if (direction === 'BEAR' && tb.high > sweepExtreme) {
          if (tb.close > sweepExtreme + tol * 0.6) {
            status = 'INVALIDATED';
            break;
          }
          sweepExtreme = tb.high;
        }

        const confirmed =
          direction === 'BULL'
            ? tb.close > b.high && tb.close >= bounds.low
            : tb.close < b.low && tb.close <= bounds.high;

        if (confirmed) {
          status = 'CONFIRMED';
          triggerBarIndex = tb.index;
          triggerChartTime = tb.chartTime;
          triggerTimeIst = tb.timeIst;
          entryPrice = round2(tb.close);
          stopPrice = round2(direction === 'BULL' ? sweepExtreme - stopBuffer : sweepExtreme + stopBuffer);
          riskPerShare = round2(Math.abs(entryPrice - stopPrice));
          targetPrice = round2(
            direction === 'BULL'
              ? entryPrice + riskPerShare * config.targetR
              : entryPrice - riskPerShare * config.targetR,
          );
          outcome = simulateOutcome(
            dayBars,
            t,
            direction,
            entryPrice,
            stopPrice,
            config,
            config.exitMode,
            stopBuffer,
            isLastSession,
          );
          fixedROutcomes.push(
            simulateOutcome(dayBars, t, direction, entryPrice, stopPrice, config, 'fixed_r', stopBuffer, isLastSession),
          );
          trailROutcomes.push(
            simulateOutcome(dayBars, t, direction, entryPrice, stopPrice, config, 'trail_r', stopBuffer, isLastSession),
          );
          trailSwingOutcomes.push(
            simulateOutcome(dayBars, t, direction, entryPrice, stopPrice, config, 'trail_swing', stopBuffer, isLastSession),
          );
          lastSignalEndIdx = t;
          break;
        }

        if (t === maxCheck && isLastSession && maxCheck === dayBars.length - 1) {
          status = 'PENDING';
        }
      }

      if (status !== 'CONFIRMED') {
        lastSignalEndIdx = Math.max(lastSignalEndIdx, i);
      }

      // Immediate baseline outcome (entering at setupBar.close with zero Gate 4 wait)
      const immEntryPrice = round2(b.close);
      const immStopPrice = round2(direction === 'BULL' ? b.low - stopBuffer : b.high + stopBuffer);
      const immRisk = Math.max(tick, Math.abs(immEntryPrice - immStopPrice));
      const immTargetPrice = round2(
        direction === 'BULL'
          ? immEntryPrice + immRisk * config.targetR
          : immEntryPrice - immRisk * config.targetR,
      );
      const immOutcome = simulateOutcome(
        dayBars,
        i,
        direction,
        immEntryPrice,
        immStopPrice,
        config,
        config.exitMode,
        stopBuffer,
        isLastSession,
      );

      signals.push({
        id: `${sess.date}:${b.timeIst}:${kind}:${direction}`,
        sessionDate: sess.date,
        direction,
        kind,
        isSequenceUpgrade,
        status,
        score,
        lowConfidence: guard.lowConfidence,
        lowConfidenceNote: guard.note,
        level: bestLevel,
        distancePct: Math.round(bestDistPct * 1000) / 1000,
        setupBarIndex: b.index,
        setupChartTime: b.chartTime,
        setupTimeIst: b.timeIst,
        setupOpen: b.open,
        setupHigh: b.high,
        setupLow: b.low,
        setupClose: b.close,
        setupVolumeLots: b.volumeLots,
        rvol: Math.round(rvol * 100) / 100,
        bodyPct: Math.round(bodyPct),
        upperWickPct: Math.round(upperWickPct),
        lowerWickPct: Math.round(lowerWickPct),
        rejectionWickPct: Math.round(rejectionWickPct),
        cvdDelta: b.cvdDelta,
        hasCvdDivergence,
        exhVolRatio,
        priorSwingTimeIst,
        reasons,
        sweepExtreme: round2(sweepExtreme),
        triggerBarIndex,
        triggerChartTime,
        triggerTimeIst,
        entryPrice,
        stopPrice,
        riskPerShare,
        targetPrice,
        outcome,
        immEntryPrice,
        immStopPrice,
        immTargetPrice,
        immOutcome,
      });
    }
  }

  const confirmed = signals.filter((s) => s.status === 'CONFIRMED' && s.outcome !== null);
  const confirmedOutcomes = confirmed.map((s) => s.outcome!);
  const immOutcomes = signals.filter((s) => s.immOutcome !== null).map((s) => s.immOutcome!);

  const scorecard: AbsorptionScorecard = {
    totalSetups: signals.length,
    confirmedCount: confirmed.length,
    pendingCount: signals.filter((s) => s.status === 'PENDING').length,
    invalidatedCount: signals.filter((s) => s.status === 'INVALIDATED').length,
    expiredCount: signals.filter((s) => s.status === 'EXPIRED').length,
    gate4All: summarizeBucket('Gate 4 Confirmed', confirmedOutcomes),
    immediateAll: summarizeBucket('Immediate Entry', immOutcomes),
    highScore70: summarizeBucket(
      'Score 70+',
      confirmed.filter((s) => s.score >= 70).map((s) => s.outcome!),
    ),
    exitComparison: {
      fixedR: summarizeBucket(`Fixed ${config.targetR.toFixed(1)}R`, fixedROutcomes),
      trailR: summarizeBucket(`Trail ${config.trailDistanceR.toFixed(1)}R`, trailROutcomes),
      trailSwing: summarizeBucket(`Swing (${config.trailSwingBars}b)`, trailSwingOutcomes),
    },
    byKind: {
      abs: summarizeBucket(
        'ABS',
        confirmed.filter((s) => s.kind === 'ABS').map((s) => s.outcome!),
      ),
      exh: summarizeBucket(
        'EXH',
        confirmed.filter((s) => s.kind === 'EXH').map((s) => s.outcome!),
      ),
      both: summarizeBucket(
        'ABS+EXH',
        confirmed.filter((s) => s.kind === 'BOTH').map((s) => s.outcome!),
      ),
    },
    byLevel: {
      confluence: summarizeBucket(
        'Confluence',
        confirmed.filter((s) => s.level.type === 'CONFLUENCE').map((s) => s.outcome!),
      ),
      npoc: summarizeBucket(
        'nPOC',
        confirmed.filter((s) => s.level.type === 'NPOC').map((s) => s.outcome!),
      ),
      pd: summarizeBucket(
        'PD Levels',
        confirmed
          .filter((s) => s.level.type === 'PD_VAH' || s.level.type === 'PD_VAL' || s.level.type === 'PD_POC')
          .map((s) => s.outcome!),
      ),
    },
  };

  return { signals, scorecard };
}
