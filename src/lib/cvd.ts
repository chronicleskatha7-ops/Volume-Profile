import type { CandleBar } from '../types.ts';

export type ChartTimeframe = 1 | 3 | 5 | 15 | 30 | 60;
export type CvdUnit = 'shares' | 'lots';
export type CvdPolarityMode = 'close_prev' | 'open_close';

export interface CvdAggregatedBar {
  index: number;
  bucketStartMin: number;
  timeIst: string;       // Bucket start time HH:mm (IST)
  lastMinuteIst: string; // Last 1m bar time included
  barCount: number;
  epochMs: number;
  // Price OHLCV aggregated on selected timeframe
  open: number;
  high: number;
  low: number;
  close: number;
  volumeLots: number;
  volumeDisplay: number;
  // Daily-anchored CVD OHLC computed from 1m intrabar polarity
  cvdOpen: number;
  cvdHigh: number;
  cvdLow: number;
  cvdClose: number;
  cvdDelta: number;
}

export interface MultiSessionCvdBar extends CvdAggregatedBar {
  sessionDate: string;
  chartTime: number; // Unix seconds shifted by +05:30 so lightweight-charts renders authentic IST labels
}

export interface SessionTimeBound {
  date: string;
  firstChartTime: number;
  lastChartTime: number;
  firstBarIndex: number;
  lastBarIndex: number;
}

export interface CvdSummary {
  timeframe: ChartTimeframe;
  unit: CvdUnit;
  polarity: CvdPolarityMode;
  open: number;
  high: number;
  low: number;
  close: number;
  totalVolumeDisplay: number;
  totalVolumeLots: number;
  upMinutes: number;
  downMinutes: number;
  tieMinutes: number;
}

export interface CvdResult {
  bars: CvdAggregatedBar[];
  summary: CvdSummary;
  minuteToBucketIndex: Map<string, number>;
}

const SESSION_OPEN_MIN = 9 * 60 + 15; // 09:15 IST
export const IST_CHART_OFFSET_SEC = 330 * 60; // +05:30 offset for UTC-based chart axes

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function formatMinutes(totalMin: number): string {
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${h < 10 ? '0' : ''}${h}:${m < 10 ? '0' : ''}${m}`;
}

function resolveMinuteSign(
  bar: CandleBar,
  prevClose: number | null,
  prevSign: number,
  mode: CvdPolarityMode,
): { sign: number; category: 'up' | 'down' | 'tie' } {
  if (mode === 'close_prev') {
    if (prevClose !== null && bar.close > prevClose) return { sign: 1, category: 'up' };
    if (prevClose !== null && bar.close < prevClose) return { sign: -1, category: 'down' };
    if (bar.close > bar.open) return { sign: 1, category: 'tie' };
    if (bar.close < bar.open) return { sign: -1, category: 'tie' };
    return { sign: prevSign, category: 'tie' };
  }

  // open_close mode: candle polarity first, then close vs prevClose, then carry prior sign
  if (bar.close > bar.open) return { sign: 1, category: 'up' };
  if (bar.close < bar.open) return { sign: -1, category: 'down' };
  if (prevClose !== null && bar.close > prevClose) return { sign: 1, category: 'tie' };
  if (prevClose !== null && bar.close < prevClose) return { sign: -1, category: 'tie' };
  return { sign: prevSign, category: 'tie' };
}

export function bucketEpochSecIst(dateIso: string, bucketStartMin: number): number {
  const [y, m, d] = dateIso.split('-').map(Number);
  const hour = Math.floor(bucketStartMin / 60);
  const minute = bucketStartMin % 60;
  // Store wall-clock IST digits as UTC epoch seconds so lightweight-charts renders IST clock labels natively
  return Math.floor(Date.UTC(y, m - 1, d, hour, minute, 0) / 1000);
}

/**
 * Computes daily-anchored (1D, resets to 0 at 09:15 IST) Cumulative Volume Delta
 * from 1-minute futures OHLCV bars, aggregated onto the selected chart timeframe
 * (1m / 3m / 5m / 15m / 30m / 1h) mirroring TradingView's `CVD 1D Time 1`.
 */
export function computeSessionCvd(params: {
  bars1m: CandleBar[];
  lotsize: number;
  timeframe: ChartTimeframe;
  unit: CvdUnit;
  polarity: CvdPolarityMode;
}): CvdResult {
  const { bars1m, timeframe, unit, polarity } = params;
  const multiplier = unit === 'shares' ? Math.max(1, params.lotsize || 1) : 1;

  const minuteToBucketIndex = new Map<string, number>();
  const bars: CvdAggregatedBar[] = [];

  if (bars1m.length === 0) {
    return {
      bars,
      summary: {
        timeframe,
        unit,
        polarity,
        open: 0,
        high: 0,
        low: 0,
        close: 0,
        totalVolumeDisplay: 0,
        totalVolumeLots: 0,
        upMinutes: 0,
        downMinutes: 0,
        tieMinutes: 0,
      },
      minuteToBucketIndex,
    };
  }

  let runningCvd = 0;
  let sessionHigh = 0;
  let sessionLow = 0;
  let prevClose: number | null = null;
  let prevSign = 1;
  let totalVolumeLots = 0;
  let upMinutes = 0;
  let downMinutes = 0;
  let tieMinutes = 0;

  let currentBucket: CvdAggregatedBar | null = null;

  for (let i = 0; i < bars1m.length; i++) {
    const bar = bars1m[i];
    const minOfDay = parseMinutes(bar.timeIst);
    const offset = Math.max(0, minOfDay - SESSION_OPEN_MIN);
    const bucketStartMin = SESSION_OPEN_MIN + Math.floor(offset / timeframe) * timeframe;

    const { sign, category } = resolveMinuteSign(bar, prevClose, prevSign, polarity);
    if (category === 'up') upMinutes++;
    else if (category === 'down') downMinutes++;
    else tieMinutes++;

    prevSign = sign;
    prevClose = bar.close;

    const volDisplay = bar.volume * multiplier;
    const delta = sign * volDisplay;
    const cvdBefore = runningCvd;
    runningCvd += delta;
    totalVolumeLots += bar.volume;

    if (i === 0) {
      sessionHigh = Math.max(cvdBefore, runningCvd);
      sessionLow = Math.min(cvdBefore, runningCvd);
    } else {
      if (runningCvd > sessionHigh) sessionHigh = runningCvd;
      if (runningCvd < sessionLow) sessionLow = runningCvd;
    }

    if (!currentBucket || currentBucket.bucketStartMin !== bucketStartMin) {
      currentBucket = {
        index: bars.length,
        bucketStartMin,
        timeIst: formatMinutes(bucketStartMin),
        lastMinuteIst: bar.timeIst,
        barCount: 1,
        epochMs: bar.epochMs,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volumeLots: bar.volume,
        volumeDisplay: volDisplay,
        cvdOpen: cvdBefore,
        cvdHigh: Math.max(cvdBefore, runningCvd),
        cvdLow: Math.min(cvdBefore, runningCvd),
        cvdClose: runningCvd,
        cvdDelta: runningCvd - cvdBefore,
      };
      bars.push(currentBucket);
    } else {
      currentBucket.lastMinuteIst = bar.timeIst;
      currentBucket.barCount += 1;
      if (bar.high > currentBucket.high) currentBucket.high = bar.high;
      if (bar.low < currentBucket.low) currentBucket.low = bar.low;
      currentBucket.close = bar.close;
      currentBucket.volumeLots += bar.volume;
      currentBucket.volumeDisplay += volDisplay;
      if (runningCvd > currentBucket.cvdHigh) currentBucket.cvdHigh = runningCvd;
      if (runningCvd < currentBucket.cvdLow) currentBucket.cvdLow = runningCvd;
      currentBucket.cvdClose = runningCvd;
      currentBucket.cvdDelta = currentBucket.cvdClose - currentBucket.cvdOpen;
    }

    minuteToBucketIndex.set(bar.timeIst, currentBucket.index);
  }

  return {
    bars,
    summary: {
      timeframe,
      unit,
      polarity,
      open: 0,
      high: sessionHigh,
      low: sessionLow,
      close: runningCvd,
      totalVolumeDisplay: totalVolumeLots * multiplier,
      totalVolumeLots,
      upMinutes,
      downMinutes,
      tieMinutes,
    },
    minuteToBucketIndex,
  };
}

/**
 * Computes continuous multi-session aggregated OHLCV + daily-reset CVD 1D bars
 * across all 30+ sessions (resets cleanly to 0 at 09:15 IST each trading day).
 */
export function computeMultiSessionCvd(params: {
  sessions: Array<{ date: string; bars: CandleBar[] }>;
  lotsize: number;
  timeframe: ChartTimeframe;
  unit: CvdUnit;
  polarity: CvdPolarityMode;
}): {
  bars: MultiSessionCvdBar[];
  sessionBounds: SessionTimeBound[];
  byChartTime: Map<number, MultiSessionCvdBar>;
} {
  const { sessions, lotsize, timeframe, unit, polarity } = params;
  const allBars: MultiSessionCvdBar[] = [];
  const sessionBounds: SessionTimeBound[] = [];
  const byChartTime = new Map<number, MultiSessionCvdBar>();

  for (const sess of sessions) {
    if (!sess.bars || sess.bars.length === 0) continue;
    const res = computeSessionCvd({
      bars1m: sess.bars,
      lotsize,
      timeframe,
      unit,
      polarity,
    });
    if (res.bars.length === 0) continue;

    const firstIdx = allBars.length;
    let firstChartTime = 0;
    let lastChartTime = 0;

    for (let i = 0; i < res.bars.length; i++) {
      const b = res.bars[i];
      const chartTime = bucketEpochSecIst(sess.date, b.bucketStartMin);
      const item: MultiSessionCvdBar = {
        ...b,
        index: allBars.length,
        sessionDate: sess.date,
        chartTime,
      };
      allBars.push(item);
      byChartTime.set(chartTime, item);
      if (i === 0) firstChartTime = chartTime;
      if (i === res.bars.length - 1) lastChartTime = chartTime;
    }

    sessionBounds.push({
      date: sess.date,
      firstChartTime,
      lastChartTime,
      firstBarIndex: firstIdx,
      lastBarIndex: allBars.length - 1,
    });
  }

  return { bars: allBars, sessionBounds, byChartTime };
}

export function formatCvdValue(val: number): string {
  const abs = Math.abs(val);
  const sign = val < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}K`;
  return `${sign}${Math.round(abs).toLocaleString('en-IN')}`;
}
