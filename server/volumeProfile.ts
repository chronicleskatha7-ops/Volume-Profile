import type { CandleBar } from './angelClient.ts';

export type RowsLayout = 'number_of_rows' | 'ticks_per_row';
export type VaExpansionMode = 'two_row' | 'one_row';
export type PocTieBreak = 'center' | 'higher' | 'lower';

export interface VolumeProfileConfig {
  rowsLayout: RowsLayout;
  rowSize: number;           // Number of rows (e.g. 500) OR ticks per row (e.g. 1)
  valueAreaPct: number;      // e.g. 70
  vaExpansion: VaExpansionMode;
  pocTieBreak: PocTieBreak;
  tickSize: number;          // From Angel One ScripMaster (in INR)
  snapToTick: boolean;       // True matches TradingView mintick snapping
}

export interface ProfileBin {
  index: number;
  low: number;
  high: number;
  mid: number;
  upVolume: number;
  downVolume: number;
  totalVolume: number;
  pctOfTotal: number;
  inValueArea: boolean;
  isPoc: boolean;
}

export interface VolumeProfileSummary {
  profileLow: number;
  profileHigh: number;
  rangeSpan: number;
  tickSizeUsed: number;
  rawRowHeight: number;
  ticksPerRow: number;
  rowHeight: number;
  binCount: number;
  totalVolume: number;
  totalUpVolume: number;
  totalDownVolume: number;
  vaTargetVolume: number;
  vaActualVolume: number;
  vaActualPct: number;
  poc: number;
  pocLow: number;
  pocHigh: number;
  pocIndex: number;
  pocVolume: number;
  vah: number;
  vahMid: number;
  val: number;
  valMid: number;
}

export interface VolumeProfileResult {
  summary: VolumeProfileSummary;
  bins: ProfileBin[];
}

export interface ProfileComparisonVariant {
  id: string;
  label: string;
  note: string;
  binCount: number;
  rowHeight: number;
  poc: number;
  vah: number;
  val: number;
  vaActualPct: number;
}

function decimalsForStep(step: number): number {
  if (step <= 0 || !Number.isFinite(step)) return 2;
  const s = step.toFixed(6).replace(/0+$/, '');
  const idx = s.indexOf('.');
  return idx === -1 ? 0 : Math.min(4, Math.max(2, s.length - idx - 1));
}

function roundTo(val: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(val * f) / f;
}

function findPocIndex(bins: Array<{ totalVolume: number }>, tieBreak: PocTieBreak): number {
  let maxVol = -1;
  let tied: number[] = [];
  const eps = 1e-6;

  for (let i = 0; i < bins.length; i++) {
    const v = bins[i].totalVolume;
    if (v > maxVol + eps) {
      maxVol = v;
      tied = [i];
    } else if (Math.abs(v - maxVol) <= eps) {
      tied.push(i);
    }
  }

  if (tied.length === 1) return tied[0];
  if (tieBreak === 'lower') return tied[0];
  if (tieBreak === 'higher') return tied[tied.length - 1];

  const center = (bins.length - 1) / 2;
  let best = tied[0];
  let bestDist = Math.abs(best - center);
  for (let i = 1; i < tied.length; i++) {
    const dist = Math.abs(tied[i] - center);
    if (dist < bestDist) {
      bestDist = dist;
      best = tied[i];
    }
  }
  return best;
}

function expandValueArea(
  bins: Array<{ totalVolume: number }>,
  pocIndex: number,
  targetVolume: number,
  mode: VaExpansionMode,
): { vaLowIdx: number; vaHighIdx: number; vaVolume: number } {
  const step = mode === 'two_row' ? 2 : 1;
  let vaLowIdx = pocIndex;
  let vaHighIdx = pocIndex;
  let vaVolume = bins[pocIndex].totalVolume;

  while (vaVolume < targetVolume && (vaLowIdx > 0 || vaHighIdx < bins.length - 1)) {
    const canUp = vaHighIdx < bins.length - 1;
    const canDown = vaLowIdx > 0;

    let upVol = 0;
    let upCount = 0;
    if (canUp) {
      for (let k = 1; k <= step && vaHighIdx + k < bins.length; k++) {
        upVol += bins[vaHighIdx + k].totalVolume;
        upCount++;
      }
    }

    let downVol = 0;
    let downCount = 0;
    if (canDown) {
      for (let k = 1; k <= step && vaLowIdx - k >= 0; k++) {
        downVol += bins[vaLowIdx - k].totalVolume;
        downCount++;
      }
    }

    if (canUp && (!canDown || upVol > downVol)) {
      vaHighIdx += upCount;
      vaVolume += upVol;
    } else if (canDown && (!canUp || downVol > upVol)) {
      vaLowIdx -= downCount;
      vaVolume += downVol;
    } else {
      // Exact tie: expand the side with more remaining room; otherwise prefer upward
      const roomUp = bins.length - 1 - vaHighIdx;
      const roomDown = vaLowIdx;
      if (roomUp >= roomDown && canUp) {
        vaHighIdx += upCount;
        vaVolume += upVol;
      } else if (canDown) {
        vaLowIdx -= downCount;
        vaVolume += downVol;
      } else {
        break;
      }
    }
  }

  return { vaLowIdx, vaHighIdx, vaVolume };
}

export function computeVolumeProfile(bars: CandleBar[], config: VolumeProfileConfig): VolumeProfileResult {
  if (bars.length === 0) {
    throw new Error('No candles available to compute Volume Profile.');
  }

  let profileLow = Infinity;
  let profileHigh = -Infinity;
  for (let i = 0; i < bars.length; i++) {
    if (bars[i].low < profileLow) profileLow = bars[i].low;
    if (bars[i].high > profileHigh) profileHigh = bars[i].high;
  }

  const effectiveTick = config.tickSize > 0 ? config.tickSize : 0.05;
  const priceDecimals = decimalsForStep(effectiveTick);
  const rangeSpan = Math.max(0, profileHigh - profileLow);

  let rowHeight: number;
  let rawRowHeight: number;
  let ticksPerRow: number;
  let binCount: number;
  let baseLow = profileLow;

  if (rangeSpan === 0) {
    rawRowHeight = effectiveTick;
    ticksPerRow = 1;
    rowHeight = effectiveTick;
    binCount = 1;
  } else if (config.rowsLayout === 'ticks_per_row') {
    ticksPerRow = Math.max(1, Math.round(config.rowSize));
    rawRowHeight = ticksPerRow * effectiveTick;
    rowHeight = rawRowHeight;
    binCount = Math.max(1, Math.ceil((rangeSpan + effectiveTick * 1e-6) / rowHeight));
    // Include upper boundary bar if high lands exactly on grid edge
    if (baseLow + binCount * rowHeight < profileHigh - 1e-9) {
      binCount++;
    }
  } else {
    const requestedRows = Math.max(10, Math.min(1000, Math.round(config.rowSize)));
    rawRowHeight = rangeSpan / requestedRows;
    if (config.snapToTick) {
      ticksPerRow = Math.max(1, Math.round(rawRowHeight / effectiveTick));
      rowHeight = ticksPerRow * effectiveTick;
      // Anchor on integer tick grid matching TradingView's mintick alignment
      baseLow = Math.floor(profileLow / effectiveTick + 1e-7) * effectiveTick;
      const topTick = Math.ceil(profileHigh / effectiveTick - 1e-7) * effectiveTick;
      binCount = Math.max(1, Math.round((topTick - baseLow) / rowHeight));
      // Ensure profileHigh is covered (inclusive of top tick)
      if (baseLow + binCount * rowHeight <= profileHigh + 1e-9) {
        binCount++;
      }
      // Hard safety guard against extreme low-tick instruments
      if (binCount > 2500) {
        ticksPerRow = Math.ceil((topTick - baseLow) / (effectiveTick * 2500));
        rowHeight = ticksPerRow * effectiveTick;
        binCount = Math.max(1, Math.ceil((topTick - baseLow) / rowHeight));
      }
    } else {
      ticksPerRow = rawRowHeight / effectiveTick;
      rowHeight = rawRowHeight;
      binCount = requestedRows;
    }
  }

  const bins: ProfileBin[] = new Array(binCount);
  for (let i = 0; i < binCount; i++) {
    const low = baseLow + i * rowHeight;
    const high = low + rowHeight;
    bins[i] = {
      index: i,
      low: roundTo(low, priceDecimals),
      high: roundTo(high, priceDecimals),
      mid: roundTo((low + high) / 2, Math.max(priceDecimals, 2)),
      upVolume: 0,
      downVolume: 0,
      totalVolume: 0,
      pctOfTotal: 0,
      inValueArea: false,
      isPoc: false,
    };
  }

  let totalUpVolume = 0;
  let totalDownVolume = 0;

  for (let b = 0; b < bars.length; b++) {
    const bar = bars[b];
    if (bar.volume <= 0) continue;

    const isUp = bar.close >= bar.open;
    if (isUp) {
      totalUpVolume += bar.volume;
    } else {
      totalDownVolume += bar.volume;
    }

    const candleRange = bar.high - bar.low;
    if (candleRange <= 1e-9) {
      const idx = Math.max(0, Math.min(binCount - 1, Math.floor((bar.close - baseLow) / rowHeight)));
      if (isUp) {
        bins[idx].upVolume += bar.volume;
      } else {
        bins[idx].downVolume += bar.volume;
      }
      bins[idx].totalVolume += bar.volume;
      continue;
    }

    const startIdx = Math.max(0, Math.min(binCount - 1, Math.floor((bar.low - baseLow) / rowHeight)));
    const endIdx = Math.max(0, Math.min(binCount - 1, Math.floor((bar.high - baseLow) / rowHeight)));

    // Compute exact overlap weights across touched bins
    let overlapSum = 0;
    const overlaps: Array<{ idx: number; len: number }> = [];
    for (let i = startIdx; i <= endIdx; i++) {
      const binLow = baseLow + i * rowHeight;
      const binHigh = binLow + rowHeight;
      const overlap = Math.min(binHigh, bar.high) - Math.max(binLow, bar.low);
      if (overlap > 1e-12) {
        overlaps.push({ idx: i, len: overlap });
        overlapSum += overlap;
      }
    }

    if (overlapSum <= 1e-12) {
      const idx = Math.max(0, Math.min(binCount - 1, Math.floor((bar.close - baseLow) / rowHeight)));
      if (isUp) {
        bins[idx].upVolume += bar.volume;
      } else {
        bins[idx].downVolume += bar.volume;
      }
      bins[idx].totalVolume += bar.volume;
      continue;
    }

    for (let j = 0; j < overlaps.length; j++) {
      const { idx, len } = overlaps[j];
      const alloc = bar.volume * (len / overlapSum);
      if (isUp) {
        bins[idx].upVolume += alloc;
      } else {
        bins[idx].downVolume += alloc;
      }
      bins[idx].totalVolume += alloc;
    }
  }

  const totalVolume = totalUpVolume + totalDownVolume;
  for (let i = 0; i < bins.length; i++) {
    bins[i].pctOfTotal = totalVolume > 0 ? (bins[i].totalVolume / totalVolume) * 100 : 0;
  }

  const pocIndex = findPocIndex(bins, config.pocTieBreak);
  bins[pocIndex].isPoc = true;

  const vaTargetVolume = totalVolume * (config.valueAreaPct / 100);
  const { vaLowIdx, vaHighIdx, vaVolume } = expandValueArea(
    bins,
    pocIndex,
    vaTargetVolume,
    config.vaExpansion,
  );

  for (let i = vaLowIdx; i <= vaHighIdx; i++) {
    bins[i].inValueArea = true;
  }

  return {
    summary: {
      profileLow: roundTo(profileLow, priceDecimals),
      profileHigh: roundTo(profileHigh, priceDecimals),
      rangeSpan: roundTo(rangeSpan, priceDecimals),
      tickSizeUsed: effectiveTick,
      rawRowHeight: roundTo(rawRowHeight, 4),
      ticksPerRow: roundTo(ticksPerRow, 4),
      rowHeight: roundTo(rowHeight, 4),
      binCount,
      totalVolume: roundTo(totalVolume, 2),
      totalUpVolume: roundTo(totalUpVolume, 2),
      totalDownVolume: roundTo(totalDownVolume, 2),
      vaTargetVolume: roundTo(vaTargetVolume, 2),
      vaActualVolume: roundTo(vaVolume, 2),
      vaActualPct: totalVolume > 0 ? roundTo((vaVolume / totalVolume) * 100, 2) : 0,
      poc: bins[pocIndex].mid,
      pocLow: bins[pocIndex].low,
      pocHigh: bins[pocIndex].high,
      pocIndex,
      pocVolume: roundTo(bins[pocIndex].totalVolume, 2),
      vah: bins[vaHighIdx].high,
      vahMid: bins[vaHighIdx].mid,
      val: bins[vaLowIdx].low,
      valMid: bins[vaLowIdx].mid,
    },
    bins,
  };
}

export function computeSensitivityVariants(
  bars: CandleBar[],
  baseConfig: VolumeProfileConfig,
): ProfileComparisonVariant[] {
  const specs: Array<{ id: string; label: string; note: string; cfg: VolumeProfileConfig }> = [
    {
      id: 'tv_2row_tick',
      label: 'Tick-snapped · 2-row VA',
      note: 'TradingView standard mintick alignment & CBOT 2-row expansion',
      cfg: { ...baseConfig, snapToTick: true, vaExpansion: 'two_row' },
    },
    {
      id: 'tv_1row_tick',
      label: 'Tick-snapped · 1-row VA',
      note: 'Same mintick bins, single-row Value Area expansion',
      cfg: { ...baseConfig, snapToTick: true, vaExpansion: 'one_row' },
    },
    {
      id: 'float_2row',
      label: 'Exact float bins · 2-row VA',
      note: 'Divides range strictly into requested row count (no mintick snap)',
      cfg: { ...baseConfig, snapToTick: false, vaExpansion: 'two_row' },
    },
  ];

  return specs.map((s) => {
    const res = computeVolumeProfile(bars, s.cfg);
    return {
      id: s.id,
      label: s.label,
      note: s.note,
      binCount: res.summary.binCount,
      rowHeight: res.summary.rowHeight,
      poc: res.summary.poc,
      vah: res.summary.vah,
      val: res.summary.val,
      vaActualPct: res.summary.vaActualPct,
    };
  });
}
