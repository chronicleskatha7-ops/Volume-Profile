import { useMemo, useState } from 'react';
import type { NakedPocScanResponse, ProfileBin } from '../types.ts';
import {
  computeSessionCvd,
  formatCvdValue,
  type ChartTimeframe,
  type CvdPolarityMode,
  type CvdUnit,
} from '../lib/cvd.ts';

interface UnifiedOverviewChartProps {
  data: NakedPocScanResponse;
}

const TIMEFRAMES: ChartTimeframe[] = [1, 3, 5, 15];

function fmtPrice(p: number): string {
  return p.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtVol(v: number): string {
  if (Math.abs(v) >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (Math.abs(v) >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return Math.round(v).toLocaleString('en-IN');
}

export function UnifiedOverviewChart({ data }: UnifiedOverviewChartProps) {
  const { scan, instrument } = data;
  const rawBars1m = scan.latestSessionBars;
  const bins = scan.latestProfileBins;
  const summary = scan.latestProfileSummary;

  const [timeframe, setTimeframe] = useState<ChartTimeframe>(5);
  const [showCvd, setShowCvd] = useState(true);
  const [cvdUnit, setCvdUnit] = useState<CvdUnit>('shares');
  const [cvdPolarity, setCvdPolarity] = useState<CvdPolarityMode>('close_prev');

  const [showNakedPocs, setShowNakedPocs] = useState(true);
  const [showPrevDayLevels, setShowPrevDayLevels] = useState(true);
  const [showTouches, setShowTouches] = useState(true);
  const [zoomMode, setZoomMode] = useState<'session' | 'all_levels'>('session');

  const [hoverY, setHoverY] = useState<number | null>(null);
  const [hoverBin, setHoverBin] = useState<ProfileBin | null>(null);
  const [hoverBarIdx, setHoverBarIdx] = useState<number | null>(null);

  const cvd = useMemo(
    () =>
      computeSessionCvd({
        bars1m: rawBars1m,
        lotsize: instrument.lotsize,
        timeframe,
        unit: cvdUnit,
        polarity: cvdPolarity,
      }),
    [rawBars1m, instrument.lotsize, timeframe, cvdUnit, cvdPolarity],
  );

  const bars = cvd.bars;

  const width = 920;
  const priceHeight = 430;
  const cvdHeight = 168;
  const height = showCvd ? priceHeight + cvdHeight : priceHeight;

  const padTop = 22;
  const padBottom = showCvd ? 18 : 34;
  const padLeft = 14;
  const padRight = 88;
  const plotH = priceHeight - padTop - padBottom;
  const plotW = width - padLeft - padRight;
  const histW = Math.round(plotW * 0.24);
  const candleLeft = padLeft + histW + 6;
  const candleAreaW = plotW - histW - 6;

  // CVD sub-pane coordinates (aligned strictly to candleLeft & candleAreaW)
  const cvdPaneTop = priceHeight + 28;
  const cvdPaneBottom = height - 28;
  const cvdPlotH = Math.max(40, cvdPaneBottom - cvdPaneTop);

  // Touches that occurred specifically during the latest session
  const latestTouches = useMemo(
    () =>
      scan.mitigatedPocs.filter(
        (p) => p.firstTouchEvent && p.firstTouchEvent.date === scan.latestSessionDate,
      ),
    [scan.mitigatedPocs, scan.latestSessionDate],
  );

  const { minP, maxP, maxBinVol, yTicks, visibleNakedPocs, offscreenAbove, offscreenBelow } =
    useMemo(() => {
      let lo = summary.profileLow;
      let hi = summary.profileHigh;

      if (showPrevDayLevels) {
        if (scan.previousDayVah !== null) hi = Math.max(hi, scan.previousDayVah);
        if (scan.previousDayVal !== null) lo = Math.min(lo, scan.previousDayVal);
        if (scan.previousDayPoc !== null) {
          lo = Math.min(lo, scan.previousDayPoc);
          hi = Math.max(hi, scan.previousDayPoc);
        }
      }

      if (zoomMode === 'all_levels' && showNakedPocs) {
        for (const p of scan.activeNakedPocs) {
          lo = Math.min(lo, p.poc);
          hi = Math.max(hi, p.poc);
        }
      } else if (zoomMode === 'session' && showNakedPocs) {
        const maxReach = (summary.profileHigh - summary.profileLow) * 0.9;
        for (const p of scan.activeNakedPocs) {
          if (p.poc >= summary.profileLow - maxReach && p.poc <= summary.profileHigh + maxReach) {
            lo = Math.min(lo, p.poc);
            hi = Math.max(hi, p.poc);
          }
        }
      }

      const span = Math.max(hi - lo, summary.tickSizeUsed || 0.1);
      const pad = span * 0.06;
      const min = lo - pad;
      const max = hi + pad;

      let maxVol = 0;
      for (let i = 0; i < bins.length; i++) {
        if (bins[i].totalVolume > maxVol) maxVol = bins[i].totalVolume;
      }

      const ticks: number[] = [];
      for (let i = 0; i <= 6; i++) {
        ticks.push(min + ((max - min) * i) / 6);
      }

      const visible = scan.activeNakedPocs.filter((p) => p.poc >= min && p.poc <= max);
      const above = scan.activeNakedPocs.filter((p) => p.poc > max);
      const below = scan.activeNakedPocs.filter((p) => p.poc < min);

      return {
        minP: min,
        maxP: max,
        maxBinVol: maxVol || 1,
        yTicks: ticks,
        visibleNakedPocs: visible,
        offscreenAbove: above,
        offscreenBelow: below,
      };
    }, [bins, scan, summary, showNakedPocs, showPrevDayLevels, zoomMode]);

  const { cvdMin, cvdMax, cvdTicks } = useMemo(() => {
    let lo = Math.min(0, cvd.summary.low);
    let hi = Math.max(0, cvd.summary.high);
    const span = Math.max(hi - lo, cvdUnit === 'shares' ? Math.max(100, instrument.lotsize) : 10);
    const pad = span * 0.1;
    lo -= pad;
    hi += pad;
    const ticks: number[] = [];
    for (let i = 0; i <= 3; i++) {
      ticks.push(lo + ((hi - lo) * i) / 3);
    }
    return { cvdMin: lo, cvdMax: hi, cvdTicks: ticks };
  }, [cvd.summary.low, cvd.summary.high, cvdUnit, instrument.lotsize]);

  const priceToY = (p: number) =>
    maxP === minP ? padTop + plotH / 2 : padTop + ((maxP - p) / (maxP - minP)) * plotH;
  const yToPrice = (y: number) => maxP - ((y - padTop) / plotH) * (maxP - minP);

  const cvdToY = (v: number) =>
    cvdMax === cvdMin
      ? cvdPaneTop + cvdPlotH / 2
      : cvdPaneTop + ((cvdMax - v) / (cvdMax - cvdMin)) * cvdPlotH;

  const timeTicks = useMemo(() => {
    if (bars.length <= 1) return [];
    const step = Math.max(1, Math.floor(bars.length / 7));
    const list: Array<{ idx: number; label: string }> = [];
    for (let i = 0; i < bars.length; i += step) {
      list.push({ idx: i, label: bars[i].timeIst });
    }
    return list;
  }, [bars]);

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = ((e.clientX - rect.left) * width) / rect.width;
    const sy = ((e.clientY - rect.top) * height) / rect.height;

    if (sx < padLeft || sx > width - padRight || sy < padTop || sy > (showCvd ? cvdPaneBottom : priceHeight - padBottom)) {
      setHoverY(null);
      setHoverBin(null);
      setHoverBarIdx(null);
      return;
    }

    if (sy <= priceHeight - padBottom) {
      setHoverY(sy);
      const p = yToPrice(sy);
      let found: ProfileBin | null = null;
      for (let i = 0; i < bins.length; i++) {
        if (p >= bins[i].low && p <= bins[i].high) {
          found = bins[i];
          break;
        }
      }
      setHoverBin(found);
    } else {
      setHoverY(null);
      setHoverBin(null);
    }

    if (sx >= candleLeft && bars.length > 0) {
      const idx = Math.max(
        0,
        Math.min(bars.length - 1, Math.floor(((sx - candleLeft) / candleAreaW) * bars.length)),
      );
      setHoverBarIdx(idx);
    } else {
      setHoverBarIdx(null);
    }
  };

  const handleMouseLeave = () => {
    setHoverY(null);
    setHoverBin(null);
    setHoverBarIdx(null);
  };

  const activeBar = hoverBarIdx !== null ? bars[hoverBarIdx] : bars.length > 0 ? bars[bars.length - 1] : null;
  const hoverBar = hoverBarIdx !== null ? bars[hoverBarIdx] : null;
  const candleBodyW = Math.max(1.2, Math.min(7.5, (candleAreaW / Math.max(1, bars.length)) * 0.72));
  const hoverCx =
    hoverBarIdx !== null && bars.length > 0
      ? candleLeft + ((hoverBarIdx + 0.5) / bars.length) * candleAreaW
      : null;

  const vahY = priceToY(summary.vah);
  const pocY = priceToY(summary.poc);
  const valY = priceToY(summary.val);
  const cvdZeroY = cvdToY(0);
  const cvdCloseY = cvdToY(cvd.summary.close);

  return (
    <div className="bg-white border border-slate-200 rounded-lg overflow-hidden flex flex-col">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-3 border-b border-slate-100">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-sm font-semibold text-slate-900 font-mono">{instrument.symbol}</h2>
          <span className="text-xs text-slate-500 font-mono tabular-nums">
            {scan.latestSessionDate} · {bars.length}×{timeframe}m ({rawBars1m.length}×1m)
          </span>
          {(offscreenAbove.length > 0 || offscreenBelow.length > 0) && (
            <span className="text-xs text-amber-700">
              · {offscreenAbove.length > 0 ? `${offscreenAbove.length} nPOC above` : ''}
              {offscreenAbove.length > 0 && offscreenBelow.length > 0 ? ', ' : ''}
              {offscreenBelow.length > 0 ? `${offscreenBelow.length} nPOC below` : ''}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Timeframe switcher */}
          <div className="flex items-center p-0.5 bg-slate-100 rounded-md mr-0.5" role="group" aria-label="Chart timeframe">
            {TIMEFRAMES.map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => setTimeframe(tf)}
                className={`px-2 py-1 text-xs font-mono font-medium rounded transition-colors whitespace-nowrap cursor-pointer ${
                  timeframe === tf ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {tf}m
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setShowCvd((v) => !v)}
            className={`px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              showCvd
                ? 'bg-teal-50 border-teal-300 text-teal-900'
                : 'bg-white border-slate-200 text-slate-500 hover:text-slate-800'
            }`}
          >
            CVD 1D
          </button>
          <button
            type="button"
            onClick={() => setShowNakedPocs((v) => !v)}
            className={`px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              showNakedPocs
                ? 'bg-amber-50 border-amber-300 text-amber-900'
                : 'bg-white border-slate-200 text-slate-500 hover:text-slate-800'
            }`}
          >
            nPOCs
          </button>
          <button
            type="button"
            onClick={() => setShowPrevDayLevels((v) => !v)}
            className={`px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              showPrevDayLevels
                ? 'bg-slate-100 border-slate-300 text-slate-900'
                : 'bg-white border-slate-200 text-slate-500 hover:text-slate-800'
            }`}
          >
            PD Levels
          </button>
          <button
            type="button"
            onClick={() => setShowTouches((v) => !v)}
            className={`px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              showTouches
                ? 'bg-cyan-50 border-cyan-300 text-cyan-900'
                : 'bg-white border-slate-200 text-slate-500 hover:text-slate-800'
            }`}
          >
            Touches ({latestTouches.length})
          </button>
          <div className="flex items-center p-0.5 bg-slate-100 rounded-md ml-0.5">
            <button
              type="button"
              onClick={() => setZoomMode('session')}
              className={`px-2 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap cursor-pointer ${
                zoomMode === 'session' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              Session
            </button>
            <button
              type="button"
              onClick={() => setZoomMode('all_levels')}
              className={`px-2 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap cursor-pointer ${
                zoomMode === 'all_levels' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              All nPOCs
            </button>
          </div>
        </div>
      </div>

      {/* Compact CVD 1D control/readout bar when enabled */}
      {showCvd && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-1.5 bg-slate-50/70 border-b border-slate-100 text-[11px] font-mono tabular-nums">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
            <span className="font-sans font-semibold text-slate-800">
              CVD 1D · 1m→{timeframe}m
            </span>
            {activeBar && (
              <>
                <span className="text-slate-500">{activeBar.timeIst}</span>
                <span className={activeBar.cvdClose >= activeBar.cvdOpen ? 'text-teal-700 font-semibold' : 'text-rose-700 font-semibold'}>
                  O {formatCvdValue(activeBar.cvdOpen)} · H {formatCvdValue(activeBar.cvdHigh)} · L {formatCvdValue(activeBar.cvdLow)} · C {formatCvdValue(activeBar.cvdClose)}
                </span>
                <span className="text-slate-500">
                  (Δ {activeBar.cvdDelta >= 0 ? '+' : ''}
                  {formatCvdValue(activeBar.cvdDelta)})
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-2 font-sans">
            <div className="flex items-center p-0.5 bg-slate-200/70 rounded">
              <button
                type="button"
                onClick={() => setCvdUnit('shares')}
                className={`px-1.5 py-0.5 text-[11px] font-medium rounded cursor-pointer ${
                  cvdUnit === 'shares' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                }`}
              >
                Shares
              </button>
              <button
                type="button"
                onClick={() => setCvdUnit('lots')}
                className={`px-1.5 py-0.5 text-[11px] font-medium rounded cursor-pointer ${
                  cvdUnit === 'lots' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                }`}
              >
                Lots
              </button>
            </div>
            <div className="flex items-center p-0.5 bg-slate-200/70 rounded" title="Bar-polarity rule for 1-minute CVD estimation">
              <button
                type="button"
                onClick={() => setCvdPolarity('close_prev')}
                className={`px-1.5 py-0.5 text-[11px] font-medium rounded cursor-pointer ${
                  cvdPolarity === 'close_prev' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                }`}
              >
                C/PrevC
              </button>
              <button
                type="button"
                onClick={() => setCvdPolarity('open_close')}
                className={`px-1.5 py-0.5 text-[11px] font-medium rounded cursor-pointer ${
                  cvdPolarity === 'open_close' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                }`}
              >
                C/O
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main SVG Plot (Price + Volume Profile + aligned CVD 1D pane) */}
      <div className="w-full overflow-x-auto">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full min-w-[600px] h-auto block select-none cursor-crosshair"
          onMouseMove={handleMouseMove}
          onMouseLeave={handleMouseLeave}
          role="img"
          aria-label={`Live tracking chart and CVD 1D for ${instrument.symbol}`}
        >
          {/* Horizontal gridlines (Price) */}
          {yTicks.map((t, i) => {
            const y = priceToY(t);
            return (
              <g key={i}>
                <line x1={padLeft} y1={y} x2={width - padRight} y2={y} stroke="#e2e8f0" strokeWidth={1} />
                <text
                  x={width - padRight + 8}
                  y={y + 3.5}
                  fontSize="10.5"
                  fill="#64748b"
                  fontFamily="IBM Plex Mono, monospace"
                >
                  {fmtPrice(t)}
                </text>
              </g>
            );
          })}

          {/* Confluence Zones shading */}
          {scan.confluenceZones.map((z) => {
            const yTop = priceToY(z.high);
            const yBot = priceToY(z.low);
            return (
              <rect
                key={z.id}
                x={padLeft}
                y={Math.min(yTop, yBot) - 2}
                width={plotW}
                height={Math.max(4, Math.abs(yBot - yTop) + 4)}
                fill="#f59e0b"
                opacity={0.12}
              />
            );
          })}

          {/* Histogram background VA band */}
          <rect
            x={padLeft}
            y={Math.min(vahY, valY)}
            width={histW}
            height={Math.max(1, Math.abs(valY - vahY))}
            fill="#f1f5f9"
            opacity={0.85}
          />

          {/* Up/Down Volume Profile Histogram (always frozen from 1m bars) */}
          {bins.map((bin) => {
            const yTop = priceToY(bin.high);
            const yBot = priceToY(bin.low);
            const h = Math.max(0.7, yBot - yTop);
            const upW = (bin.upVolume / maxBinVol) * histW;
            const downW = (bin.downVolume / maxBinVol) * histW;
            const op = hoverBin?.index === bin.index ? 1 : bin.inValueArea ? 0.9 : 0.4;
            return (
              <g key={bin.index} opacity={op}>
                {upW > 0 && <rect x={padLeft} y={yTop} width={upW} height={h} fill="#0891b2" />}
                {downW > 0 && <rect x={padLeft + upW} y={yTop} width={downW} height={h} fill="#e11d48" />}
              </g>
            );
          })}

          {/* Previous Day VAH / POC / VAL subtle dotted references */}
          {showPrevDayLevels && (
            <g opacity={0.78}>
              {scan.previousDayVah !== null && (
                <g>
                  <line
                    x1={candleLeft}
                    y1={priceToY(scan.previousDayVah)}
                    x2={width - padRight}
                    y2={priceToY(scan.previousDayVah)}
                    stroke="#b91c1c"
                    strokeWidth={1}
                    strokeDasharray="2 4"
                  />
                  <text
                    x={width - padRight - 4}
                    y={priceToY(scan.previousDayVah) - 3}
                    textAnchor="end"
                    fontSize="9.5"
                    fill="#b91c1c"
                    fontFamily="IBM Plex Mono, monospace"
                  >
                    PD-VAH {fmtPrice(scan.previousDayVah)}
                  </text>
                </g>
              )}
              {scan.previousDayPoc !== null && (
                <g>
                  <line
                    x1={candleLeft}
                    y1={priceToY(scan.previousDayPoc)}
                    x2={width - padRight}
                    y2={priceToY(scan.previousDayPoc)}
                    stroke="#a16207"
                    strokeWidth={1}
                    strokeDasharray="2 4"
                  />
                  <text
                    x={width - padRight - 4}
                    y={priceToY(scan.previousDayPoc) - 3}
                    textAnchor="end"
                    fontSize="9.5"
                    fill="#a16207"
                    fontFamily="IBM Plex Mono, monospace"
                  >
                    PD-POC {fmtPrice(scan.previousDayPoc)}
                  </text>
                </g>
              )}
              {scan.previousDayVal !== null && (
                <g>
                  <line
                    x1={candleLeft}
                    y1={priceToY(scan.previousDayVal)}
                    x2={width - padRight}
                    y2={priceToY(scan.previousDayVal)}
                    stroke="#15803d"
                    strokeWidth={1}
                    strokeDasharray="2 4"
                  />
                  <text
                    x={width - padRight - 4}
                    y={priceToY(scan.previousDayVal) + 10}
                    textAnchor="end"
                    fontSize="9.5"
                    fill="#15803d"
                    fontFamily="IBM Plex Mono, monospace"
                  >
                    PD-VAL {fmtPrice(scan.previousDayVal)}
                  </text>
                </g>
              )}
            </g>
          )}

          {/* Active Naked POC horizontal lines */}
          {showNakedPocs &&
            visibleNakedPocs.map((p) => {
              const y = priceToY(p.poc);
              return (
                <g key={p.id}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={width - padRight}
                    y2={y}
                    stroke="#d97706"
                    strokeWidth={1.4}
                    strokeDasharray="6 3"
                  />
                  <rect x={width - padRight + 2} y={y - 8} width={80} height={16} rx={3} fill="#b45309" />
                  <text
                    x={width - padRight + 42}
                    y={y + 3.5}
                    textAnchor="middle"
                    fontSize="9.5"
                    fontWeight="600"
                    fill="#ffffff"
                    fontFamily="IBM Plex Mono, monospace"
                  >
                    {fmtPrice(p.poc)}
                  </text>
                  <text
                    x={candleLeft + 6}
                    y={y - 4}
                    fontSize="9.5"
                    fontWeight="600"
                    fill="#92400e"
                    fontFamily="IBM Plex Mono, monospace"
                  >
                    nPOC {p.originDate}
                  </text>
                </g>
              );
            })}

          {/* Candlesticks on selected timeframe */}
          {bars.map((bar, idx) => {
            const cx = candleLeft + ((idx + 0.5) / bars.length) * candleAreaW;
            const yH = priceToY(bar.high);
            const yL = priceToY(bar.low);
            const yO = priceToY(bar.open);
            const yC = priceToY(bar.close);
            const isUp = bar.close >= bar.open;
            const col = isUp ? '#0f766e' : '#be123c';
            return (
              <g key={bar.epochMs}>
                <line x1={cx} y1={yH} x2={cx} y2={yL} stroke={col} strokeWidth={0.95} />
                <rect
                  x={cx - candleBodyW / 2}
                  y={Math.min(yO, yC)}
                  width={candleBodyW}
                  height={Math.max(1, Math.abs(yC - yO))}
                  fill={col}
                />
              </g>
            );
          })}

          {/* First-touch event markers on latest session */}
          {showTouches &&
            latestTouches.map((t) => {
              const ev = t.firstTouchEvent!;
              const idx = cvd.minuteToBucketIndex.get(ev.timeIst);
              if (idx === undefined) return null;
              const cx = candleLeft + ((idx + 0.5) / bars.length) * candleAreaW;
              const cy = priceToY(t.poc);
              return (
                <g key={t.id}>
                  <circle cx={cx} cy={cy} r={5} fill="#0e7490" stroke="#ffffff" strokeWidth={1.5} />
                  <text
                    x={cx + 8}
                    y={cy + 3}
                    fontSize="9.5"
                    fontWeight="600"
                    fill="#0e7490"
                    fontFamily="IBM Plex Mono, monospace"
                  >
                    Touch {ev.timeIst} ({t.isPreviousDayPoc ? 'PD-POC' : t.originDate.slice(5)})
                  </text>
                </g>
              );
            })}

          {/* Current session VAH / POC / VAL solid lines */}
          <line x1={padLeft} y1={vahY} x2={width - padRight} y2={vahY} stroke="#dc2626" strokeWidth={1.4} />
          <line x1={padLeft} y1={pocY} x2={width - padRight} y2={pocY} stroke="#d97706" strokeWidth={1.7} />
          <line x1={padLeft} y1={valY} x2={width - padRight} y2={valY} stroke="#16a34a" strokeWidth={1.4} />

          {/* Right-axis tags for latest session VAH / POC / VAL */}
          {[
            { y: vahY, label: fmtPrice(summary.vah), bg: '#dc2626' },
            { y: pocY, label: fmtPrice(summary.poc), bg: '#d97706' },
            { y: valY, label: fmtPrice(summary.val), bg: '#16a34a' },
          ].map((tag, i) => (
            <g key={i}>
              <rect x={width - padRight + 2} y={tag.y - 8.5} width={80} height={17} rx={3} fill={tag.bg} />
              <text
                x={width - padRight + 42}
                y={tag.y + 3.5}
                textAnchor="middle"
                fontSize="10"
                fontWeight="600"
                fill="#ffffff"
                fontFamily="IBM Plex Mono, monospace"
              >
                {tag.label}
              </text>
            </g>
          ))}

          {/* CVD 1D Sub-Pane */}
          {showCvd && (
            <g>
              {/* Pane divider */}
              <line x1={0} y1={priceHeight} x2={width} y2={priceHeight} stroke="#cbd5e1" strokeWidth={1} />
              <text
                x={padLeft}
                y={priceHeight + 17}
                fontSize="10"
                fontWeight="600"
                fill="#334155"
                fontFamily="IBM Plex Mono, monospace"
              >
                CVD 1D ({cvdUnit === 'shares' ? `shares · lot ${instrument.lotsize}` : 'lots'}) · {cvdPolarity === 'close_prev' ? 'C vs PrevC' : 'C vs O'}
              </text>
              <text
                x={padLeft + histW}
                y={priceHeight + 17}
                textAnchor="end"
                fontSize="9.5"
                fill="#64748b"
                fontFamily="IBM Plex Mono, monospace"
              >
                High {formatCvdValue(cvd.summary.high)} · Low {formatCvdValue(cvd.summary.low)}
              </text>

              {/* CVD horizontal gridlines */}
              {cvdTicks.map((t, i) => {
                const y = cvdToY(t);
                return (
                  <g key={i}>
                    <line x1={candleLeft} y1={y} x2={width - padRight} y2={y} stroke="#f1f5f9" strokeWidth={1} />
                    <text
                      x={width - padRight + 8}
                      y={y + 3.5}
                      fontSize="10"
                      fill="#64748b"
                      fontFamily="IBM Plex Mono, monospace"
                    >
                      {formatCvdValue(t)}
                    </text>
                  </g>
                );
              })}

              {/* CVD Zero baseline */}
              <line
                x1={candleLeft}
                y1={cvdZeroY}
                x2={width - padRight}
                y2={cvdZeroY}
                stroke="#94a3b8"
                strokeWidth={1}
                strokeDasharray="3 3"
              />

              {/* CVD OHLC candles aligned 1:1 with price candles */}
              {bars.map((bar, idx) => {
                const cx = candleLeft + ((idx + 0.5) / bars.length) * candleAreaW;
                const yH = cvdToY(bar.cvdHigh);
                const yL = cvdToY(bar.cvdLow);
                const yO = cvdToY(bar.cvdOpen);
                const yC = cvdToY(bar.cvdClose);
                const isUp = bar.cvdClose >= bar.cvdOpen;
                const col = isUp ? '#0f766e' : '#be123c';
                return (
                  <g key={`cvd-${bar.epochMs}`}>
                    <line x1={cx} y1={yH} x2={cx} y2={yL} stroke={col} strokeWidth={0.95} />
                    <rect
                      x={cx - candleBodyW / 2}
                      y={Math.min(yO, yC)}
                      width={candleBodyW}
                      height={Math.max(1.2, Math.abs(yC - yO))}
                      fill={col}
                    />
                  </g>
                );
              })}

              {/* Right-axis tag for closing/current CVD */}
              <rect
                x={width - padRight + 2}
                y={cvdCloseY - 8.5}
                width={80}
                height={17}
                rx={3}
                fill={cvd.summary.close >= 0 ? '#0f766e' : '#be123c'}
              />
              <text
                x={width - padRight + 42}
                y={cvdCloseY + 3.5}
                textAnchor="middle"
                fontSize="10"
                fontWeight="600"
                fill="#ffffff"
                fontFamily="IBM Plex Mono, monospace"
              >
                {formatCvdValue(cvd.summary.close)}
              </text>
            </g>
          )}

          {/* X-axis timestamps */}
          {timeTicks.map((t) => {
            const x = candleLeft + ((t.idx + 0.5) / bars.length) * candleAreaW;
            return (
              <text
                key={t.idx}
                x={x}
                y={height - 10}
                textAnchor="middle"
                fontSize="10.5"
                fill="#64748b"
                fontFamily="IBM Plex Mono, monospace"
              >
                {t.label}
              </text>
            );
          })}

          {/* Synchronized vertical crosshair spanning Price + CVD */}
          {hoverCx !== null && (
            <line
              x1={hoverCx}
              y1={padTop}
              x2={hoverCx}
              y2={showCvd ? cvdPaneBottom : priceHeight - padBottom}
              stroke="#334155"
              strokeWidth={1}
              strokeDasharray="3 3"
              opacity={0.55}
            />
          )}

          {/* Horizontal price crosshair */}
          {hoverY !== null && (
            <line
              x1={padLeft}
              y1={hoverY}
              x2={width - padRight}
              y2={hoverY}
              stroke="#334155"
              strokeWidth={1}
              strokeDasharray="3 3"
              opacity={0.65}
            />
          )}
        </svg>
      </div>

      {/* Hover readout footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 bg-slate-50 border-t border-slate-100 text-xs font-mono tabular-nums text-slate-600 min-h-[38px]">
        {hoverBin ? (
          <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
            <span className="text-slate-900 font-medium">
              ₹{fmtPrice(hoverBin.low)}–{fmtPrice(hoverBin.high)}
            </span>
            <span className="text-cyan-700">Up {fmtVol(hoverBin.upVolume)}</span>
            <span className="text-rose-700">Down {fmtVol(hoverBin.downVolume)}</span>
            <span className="text-slate-900">
              Total {fmtVol(hoverBin.totalVolume)} ({hoverBin.pctOfTotal.toFixed(2)}%)
            </span>
          </div>
        ) : (
          <span className="font-sans text-slate-500">
            Hover to inspect Volume Profile rows, {timeframe}m candles, and aligned CVD 1D bars (estimated from 1m OHLC).
          </span>
        )}
        {hoverBar && (
          <div className="flex flex-wrap items-center gap-x-2.5 text-slate-600">
            <span className="text-slate-900 font-medium">{hoverBar.timeIst}</span>
            <span>O {fmtPrice(hoverBar.open)}</span>
            <span>H {fmtPrice(hoverBar.high)}</span>
            <span>L {fmtPrice(hoverBar.low)}</span>
            <span>C {fmtPrice(hoverBar.close)}</span>
            <span>
              V {fmtVol(cvdUnit === 'shares' ? hoverBar.volumeDisplay : hoverBar.volumeLots)}
              {cvdUnit === 'lots' ? ' lots' : ''}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
