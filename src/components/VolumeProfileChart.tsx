import { useMemo, useRef, useState } from 'react';
import type { CandleBar, ProfileBin, VolumeProfileSummary } from '../types.ts';

interface VolumeProfileChartProps {
  bars: CandleBar[];
  bins: ProfileBin[];
  summary: VolumeProfileSummary;
  symbol: string;
  date: string;
}

function formatVol(v: number): string {
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return Math.round(v).toLocaleString('en-IN');
}

function formatPrice(p: number): string {
  return p.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function VolumeProfileChart({ bars, bins, summary, symbol, date }: VolumeProfileChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [hoverBin, setHoverBin] = useState<ProfileBin | null>(null);
  const [hoverY, setHoverY] = useState<number | null>(null);
  const [hoverBar, setHoverBar] = useState<CandleBar | null>(null);

  const width = 1040;
  const height = 470;
  const padTop = 24;
  const padBottom = 34;
  const padLeft = 16;
  const padRight = 84;
  const plotHeight = height - padTop - padBottom;
  const plotWidth = width - padLeft - padRight;
  const histWidth = Math.round(plotWidth * 0.3);
  const candleLeft = padLeft + histWidth + 6;
  const candleWidthArea = plotWidth - histWidth - 6;

  const { minP, maxP, maxBinVol, yTicks } = useMemo(() => {
    const span = Math.max(summary.profileHigh - summary.profileLow, summary.tickSizeUsed || 0.1);
    const pad = span * 0.04;
    const min = summary.profileLow - pad;
    const max = summary.profileHigh + pad;
    let maxVol = 0;
    for (let i = 0; i < bins.length; i++) {
      if (bins[i].totalVolume > maxVol) maxVol = bins[i].totalVolume;
    }
    const tickCount = 6;
    const ticks: number[] = [];
    for (let i = 0; i <= tickCount; i++) {
      ticks.push(min + ((max - min) * i) / tickCount);
    }
    return { minP: min, maxP: max, maxBinVol: maxVol || 1, yTicks: ticks };
  }, [bins, summary.profileHigh, summary.profileLow, summary.tickSizeUsed]);

  const priceToY = (p: number) => {
    if (maxP === minP) return padTop + plotHeight / 2;
    return padTop + ((maxP - p) / (maxP - minP)) * plotHeight;
  };

  const yToPrice = (y: number) => {
    return maxP - ((y - padTop) / plotHeight) * (maxP - minP);
  };

  const xTimeTicks = useMemo(() => {
    if (bars.length <= 1) return [];
    const step = Math.max(1, Math.floor(bars.length / 6));
    const list: Array<{ idx: number; label: string }> = [];
    for (let i = 0; i < bars.length; i += step) {
      list.push({ idx: i, label: bars[i].timeIst });
    }
    return list;
  }, [bars]);

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const scaleX = width / rect.width;
    const scaleY = height / rect.height;
    const sx = (e.clientX - rect.left) * scaleX;
    const sy = (e.clientY - rect.top) * scaleY;

    if (sy < padTop || sy > height - padBottom || sx < padLeft || sx > width - padRight) {
      setHoverBin(null);
      setHoverY(null);
      setHoverBar(null);
      return;
    }

    const p = yToPrice(sy);
    let found: ProfileBin | null = null;
    for (let i = 0; i < bins.length; i++) {
      if (p >= bins[i].low && p <= bins[i].high) {
        found = bins[i];
        break;
      }
    }
    if (!found && bins.length > 0) {
      let best = bins[0];
      let bestDist = Math.abs(bins[0].mid - p);
      for (let i = 1; i < bins.length; i++) {
        const d = Math.abs(bins[i].mid - p);
        if (d < bestDist) {
          bestDist = d;
          best = bins[i];
        }
      }
      found = best;
    }

    setHoverBin(found);
    setHoverY(sy);

    if (sx >= candleLeft && bars.length > 0) {
      const ratio = (sx - candleLeft) / candleWidthArea;
      const idx = Math.max(0, Math.min(bars.length - 1, Math.floor(ratio * bars.length)));
      setHoverBar(bars[idx]);
    } else {
      setHoverBar(null);
    }
  };

  const handleMouseLeave = () => {
    setHoverBin(null);
    setHoverY(null);
    setHoverBar(null);
  };

  const candleBodyW = Math.max(1, Math.min(6, (candleWidthArea / Math.max(1, bars.length)) * 0.72));
  const vahY = priceToY(summary.vah);
  const pocY = priceToY(summary.poc);
  const valY = priceToY(summary.val);

  return (
    <div ref={containerRef} className="w-full bg-white border border-slate-200 rounded-lg overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-slate-100">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-sm font-semibold text-slate-900">{symbol}</h2>
          <span className="text-xs text-slate-500 font-mono tabular-nums">{date}</span>
          <span className="text-xs text-slate-300" aria-hidden="true">·</span>
          <span className="text-xs text-slate-500">1m Angel One candles · {summary.binCount} rows</span>
        </div>
        <div className="flex flex-wrap items-center gap-4 text-xs font-mono tabular-nums">
          <span className="text-red-700 font-medium">VAH {formatPrice(summary.vah)}</span>
          <span className="text-amber-700 font-medium">POC {formatPrice(summary.poc)}</span>
          <span className="text-emerald-700 font-medium">VAL {formatPrice(summary.val)}</span>
        </div>
      </div>

      <div className="relative w-full overflow-x-auto">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full min-w-[640px] h-auto block select-none cursor-crosshair"
          onMouseMove={handleMouseMove}
          onMouseLeave={handleMouseLeave}
          role="img"
          aria-label={`Volume profile chart for ${symbol} on ${date}`}
        >
          {/* Horizontal gridlines & Y-axis labels */}
          {yTicks.map((t, i) => {
            const y = priceToY(t);
            return (
              <g key={i}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={width - padRight}
                  y2={y}
                  stroke="#e2e8f0"
                  strokeWidth={1}
                />
                <text
                  x={width - padRight + 8}
                  y={y + 3.5}
                  fontSize="11"
                  fill="#64748b"
                  fontFamily="IBM Plex Mono, monospace"
                >
                  {formatPrice(t)}
                </text>
              </g>
            );
          })}

          {/* Range boundary ticks */}
          <line
            x1={padLeft}
            y1={padTop}
            x2={padLeft}
            y2={height - padBottom}
            stroke="#94a3b8"
            strokeWidth={1}
            strokeDasharray="3 3"
          />

          {/* Shaded value area background behind histogram */}
          <rect
            x={padLeft}
            y={Math.min(vahY, valY)}
            width={histWidth}
            height={Math.max(1, Math.abs(valY - vahY))}
            fill="#f1f5f9"
            opacity={0.75}
          />

          {/* Volume Profile Up/Down histogram */}
          {bins.map((bin) => {
            const yTop = priceToY(bin.high);
            const yBot = priceToY(bin.low);
            const h = Math.max(0.75, yBot - yTop);
            const upW = (bin.upVolume / maxBinVol) * histWidth;
            const downW = (bin.downVolume / maxBinVol) * histWidth;
            const opacity = bin.inValueArea ? 0.92 : 0.42;

            return (
              <g key={bin.index} opacity={hoverBin && hoverBin.index === bin.index ? 1 : opacity}>
                {upW > 0 && (
                  <rect x={padLeft} y={yTop} width={upW} height={h} fill="#0891b2" />
                )}
                {downW > 0 && (
                  <rect x={padLeft + upW} y={yTop} width={downW} height={h} fill="#e11d48" />
                )}
              </g>
            );
          })}

          {/* 1-minute candlesticks */}
          {bars.map((bar, idx) => {
            const cx = candleLeft + ((idx + 0.5) / bars.length) * candleWidthArea;
            const yHigh = priceToY(bar.high);
            const yLow = priceToY(bar.low);
            const yOpen = priceToY(bar.open);
            const yClose = priceToY(bar.close);
            const isUp = bar.close >= bar.open;
            const color = isUp ? '#0f766e' : '#be123c';
            const bodyTop = Math.min(yOpen, yClose);
            const bodyH = Math.max(1, Math.abs(yClose - yOpen));

            return (
              <g key={bar.epochMs}>
                <line x1={cx} y1={yHigh} x2={cx} y2={yLow} stroke={color} strokeWidth={0.9} />
                <rect
                  x={cx - candleBodyW / 2}
                  y={bodyTop}
                  width={candleBodyW}
                  height={bodyH}
                  fill={color}
                />
              </g>
            );
          })}

          {/* VAH, POC, VAL horizontal lines */}
          <line x1={padLeft} y1={vahY} x2={width - padRight} y2={vahY} stroke="#dc2626" strokeWidth={1.6} />
          <line x1={padLeft} y1={pocY} x2={width - padRight} y2={pocY} stroke="#d97706" strokeWidth={1.9} />
          <line x1={padLeft} y1={valY} x2={width - padRight} y2={valY} stroke="#16a34a" strokeWidth={1.6} />

          {/* Right axis tags for VAH, POC, VAL */}
          {[
            { y: vahY, label: formatPrice(summary.vah), bg: '#dc2626' },
            { y: pocY, label: formatPrice(summary.poc), bg: '#d97706' },
            { y: valY, label: formatPrice(summary.val), bg: '#16a34a' },
          ].map((tag, i) => (
            <g key={i}>
              <rect x={width - padRight + 2} y={tag.y - 9} width={76} height={18} rx={3} fill={tag.bg} />
              <text
                x={width - padRight + 40}
                y={tag.y + 3.5}
                textAnchor="middle"
                fontSize="10.5"
                fontWeight="600"
                fill="#ffffff"
                fontFamily="IBM Plex Mono, monospace"
              >
                {tag.label}
              </text>
            </g>
          ))}

          {/* X-axis IST timestamps */}
          {xTimeTicks.map((tick) => {
            const x = candleLeft + ((tick.idx + 0.5) / bars.length) * candleWidthArea;
            return (
              <text
                key={tick.idx}
                x={x}
                y={height - 12}
                textAnchor="middle"
                fontSize="11"
                fill="#64748b"
                fontFamily="IBM Plex Mono, monospace"
              >
                {tick.label}
              </text>
            );
          })}

          {/* Hover crosshair line */}
          {hoverY !== null && (
            <line
              x1={padLeft}
              y1={hoverY}
              x2={width - padRight}
              y2={hoverY}
              stroke="#334155"
              strokeWidth={1}
              strokeDasharray="4 3"
              opacity={0.7}
            />
          )}
        </svg>
      </div>

      {/* Live readout strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 bg-slate-50 border-t border-slate-100 text-xs font-mono tabular-nums text-slate-600 min-h-[38px]">
        {hoverBin ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="text-slate-900 font-medium">
              Row {hoverBin.index + 1}: {formatPrice(hoverBin.low)}–{formatPrice(hoverBin.high)}
            </span>
            <span className="text-cyan-700">Up {formatVol(hoverBin.upVolume)}</span>
            <span className="text-rose-700">Down {formatVol(hoverBin.downVolume)}</span>
            <span className="text-slate-900">
              Total {formatVol(hoverBin.totalVolume)} ({hoverBin.pctOfTotal.toFixed(2)}%)
            </span>
            <span className="text-slate-500">
              {hoverBin.isPoc ? 'POC' : hoverBin.inValueArea ? 'Inside VA' : 'Outside VA'}
            </span>
          </div>
        ) : (
          <span className="font-sans text-slate-500">
            Hover across the chart to inspect individual price rows and 1-minute candles.
          </span>
        )}
        {hoverBar && (
          <div className="flex flex-wrap items-center gap-x-3 text-slate-600">
            <span className="text-slate-900 font-medium">{hoverBar.timeIst} IST</span>
            <span>O {formatPrice(hoverBar.open)}</span>
            <span>H {formatPrice(hoverBar.high)}</span>
            <span>L {formatPrice(hoverBar.low)}</span>
            <span>C {formatPrice(hoverBar.close)}</span>
            <span>V {formatVol(hoverBar.volume)}</span>
          </div>
        )}
      </div>
    </div>
  );
}
