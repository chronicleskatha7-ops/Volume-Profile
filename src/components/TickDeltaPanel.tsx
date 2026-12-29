import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type UTCTimestamp,
} from 'lightweight-charts';
import { X } from 'lucide-react';

type TickDeltaTimeframe = 1 | 5 | 15;
type TickDeltaUnit = 'lots' | 'shares';

interface TickGapRecord {
  startIst: string;
  endIst: string;
  durationSec: number;
  skippedVolLots: number;
  reason: 'WS_DISCONNECT' | 'RESTART';
}

interface TickDeltaPriceBinView {
  price: number;
  low: number;
  high: number;
  buyLots: number;
  sellLots: number;
  unclassifiedLots: number;
  netDeltaLots: number;
  totalLots: number;
  packets: number;
  isDeltaPoc: boolean;
}

interface TickDeltaBarView {
  minuteIst: string;
  epochMs: number;
  chartTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  cvdOpen: number;
  cvdHigh: number;
  cvdLow: number;
  cvdClose: number;
  deltaLots: number;
  buyLots: number;
  sellLots: number;
  unclassifiedLots: number;
  packets: number;
}

interface TickDeltaSnapshotView {
  mode: 'SNAP_QUOTE_MODE3_ESTIMATE';
  label: string;
  wsState: 'CONNECTED' | 'CONNECTING' | 'DISCONNECTED' | 'PAUSED_CLOSED';
  marketPhase: string;
  istDay: string;
  selectedDate: string | null;
  isLiveToday: boolean;
  availableDates: string[];
  symbol: string | null;
  token: string | null;
  lotsize: number;
  binStep: number;
  timeframe: TickDeltaTimeframe;
  hasData: boolean;
  packetCount: number;
  lastPacketIst: string | null;
  lastLtp: number | null;
  lastBid: number | null;
  lastAsk: number | null;
  lastDeltaLots: number;
  lastMethod: string | null;
  totalBuyLots: number;
  totalSellLots: number;
  totalUnclassifiedLots: number;
  netDeltaLots: number;
  cumulativeCvdLots: number;
  deltaPocPrice: number | null;
  deltaPocNetLots: number;
  quality: {
    quoteClassifiedLots: number;
    tickClassifiedLots: number;
    unclassifiedLots: number;
    skippedGapLots: number;
    quotePct: number;
    tickPct: number;
    unclassifiedPct: number;
    gapCount: number;
    totalGapSec: number;
    orientationSwappedCount: number;
  };
  gaps: TickGapRecord[];
  bins: TickDeltaPriceBinView[];
  bars: TickDeltaBarView[];
  updatedAtIso: string;
}

interface TickDeltaPanelProps {
  onClose: () => void;
}

function fmtPrice(p: number | null): string {
  if (p === null || !Number.isFinite(p)) return '—';
  return p.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtDelta(lots: number, lotsize: number, unit: TickDeltaUnit): string {
  const val = unit === 'shares' ? lots * Math.max(1, lotsize) : lots;
  const sign = val > 0 ? '+' : '';
  const abs = Math.abs(val);
  if (abs >= 1_000_000) return `${sign}${(val / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}${(val / 1_000).toFixed(1)}K`;
  return `${sign}${Math.round(val).toLocaleString('en-IN')}`;
}

function fmtVol(lots: number, lotsize: number, unit: TickDeltaUnit): string {
  const val = unit === 'shares' ? lots * Math.max(1, lotsize) : lots;
  const abs = Math.abs(val);
  if (abs >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(val / 1_000).toFixed(1)}K`;
  return Math.round(val).toLocaleString('en-IN');
}

export function TickDeltaPanel({ onClose }: TickDeltaPanelProps) {
  const [selectedDate, setSelectedDate] = useState<string>('');
  const [binStep, setBinStep] = useState<1 | 2 | 5 | 10>(5);
  const [timeframe, setTimeframe] = useState<TickDeltaTimeframe>(5);
  const [unit, setUnit] = useState<TickDeltaUnit>('lots');
  const [snap, setSnap] = useState<TickDeltaSnapshotView | null>(null);
  const [error, setError] = useState<string | null>(null);

  const cvdContainerRef = useRef<HTMLDivElement | null>(null);
  const cvdChartRef = useRef<IChartApi | null>(null);
  const cvdSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);

  useEffect(() => {
    const params = new URLSearchParams();
    if (selectedDate) params.set('date', selectedDate);
    params.set('binStep', String(binStep));
    params.set('timeframe', String(timeframe));
    const qs = params.toString();

    let cancelled = false;
    setError(null);

    const es = new EventSource(`/api/tick-delta/stream?${qs}`);
    es.onmessage = (evt) => {
      if (cancelled) return;
      try {
        setSnap(JSON.parse(evt.data) as TickDeltaSnapshotView);
      } catch {
        // ignore keep-alive frames
      }
    };
    es.onerror = () => {
      // fallback single fetch on reconnect error
      fetch(`/api/tick-delta/state?${qs}`, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: TickDeltaSnapshotView | null) => {
          if (!cancelled && data) setSnap(data);
        })
        .catch(() => {
          if (!cancelled) setError('Unable to reach live tick-delta stream.');
        });
    };

    return () => {
      cancelled = true;
      es.close();
    };
  }, [selectedDate, binStep, timeframe]);

  // Mount lightweight-charts mini Tick CVD pane
  useEffect(() => {
    const el = cvdContainerRef.current;
    if (!el) return;

    const chart = createChart(el, {
      width: el.clientWidth || 340,
      height: el.clientHeight || 165,
      layout: {
        background: { type: ColorType.Solid, color: '#ffffff' },
        textColor: '#475569',
        fontFamily: '"IBM Plex Mono", ui-monospace, monospace',
        fontSize: 10,
      },
      grid: {
        vertLines: { color: '#f1f5f9' },
        horzLines: { color: '#f1f5f9' },
      },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: '#e2e8f0' },
      timeScale: {
        borderColor: '#e2e8f0',
        timeVisible: true,
        secondsVisible: false,
      },
    });

    const series = chart.addSeries(CandlestickSeries, {
      upColor: '#0d9488',
      downColor: '#e11d48',
      borderUpColor: '#0d9488',
      borderDownColor: '#e11d48',
      wickUpColor: '#0d9488',
      wickDownColor: '#e11d48',
    });

    cvdChartRef.current = chart;
    cvdSeriesRef.current = series;

    const ro = new ResizeObserver(() => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        chart.applyOptions({ width: el.clientWidth, height: el.clientHeight });
      }
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      chart.remove();
      cvdChartRef.current = null;
      cvdSeriesRef.current = null;
    };
  }, []);

  useEffect(() => {
    const series = cvdSeriesRef.current;
    const chart = cvdChartRef.current;
    if (!series || !chart || !snap) return;
    const mult = unit === 'shares' ? Math.max(1, snap.lotsize) : 1;
    const data = snap.bars.map((b) => ({
      time: b.chartTime as UTCTimestamp,
      open: b.cvdOpen * mult,
      high: b.cvdHigh * mult,
      low: b.cvdLow * mult,
      close: b.cvdClose * mult,
    }));
    series.setData(data);
    if (data.length > 0) {
      chart.timeScale().fitContent();
    }
  }, [snap, unit]);

  const maxAbsNet = useMemo(() => {
    if (!snap || snap.bins.length === 0) return 1;
    return Math.max(1, ...snap.bins.map((b) => Math.abs(b.netDeltaLots)));
  }, [snap]);

  const wsLabel =
    snap?.wsState === 'CONNECTED'
      ? 'Recording'
      : snap?.wsState === 'CONNECTING'
        ? 'Connecting'
        : snap?.wsState === 'DISCONNECTED'
          ? 'Reconnecting'
          : 'Market Closed';

  const wsTone =
    snap?.wsState === 'CONNECTED'
      ? 'text-emerald-700 bg-emerald-50 border-emerald-200'
      : snap?.wsState === 'DISCONNECTED'
        ? 'text-amber-700 bg-amber-50 border-amber-200'
        : 'text-slate-600 bg-slate-100 border-slate-200';

  const lotsize = snap?.lotsize ?? 1;

  return (
    <aside className="w-full lg:w-[390px] xl:w-[420px] shrink-0 bg-white border border-slate-200 rounded-lg flex flex-col h-[calc(100vh-70px)] min-h-[600px] overflow-hidden">
      {/* Header */}
      <div className="px-3 py-2 border-b border-slate-200 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-xs font-bold text-slate-900 whitespace-nowrap">Tick Δ Profile</span>
            <span className={`px-1.5 py-0.5 text-[10px] font-medium rounded border whitespace-nowrap ${wsTone}`}>
              {wsLabel}
            </span>
          </div>
          <div className="text-[10px] text-slate-500 font-mono truncate">
            SnapQuote Mode 3 · Est. (not exchange TBT)
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          title="Close Tick Delta panel"
          className="p-1 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Controls */}
      <div className="px-3 py-2 border-b border-slate-100 flex flex-wrap items-center gap-1.5 bg-slate-50/70">
        {snap && snap.availableDates.length > 0 && (
          <select
            value={selectedDate || snap.selectedDate || ''}
            onChange={(e) => setSelectedDate(e.target.value)}
            className="text-[11px] font-mono bg-white border border-slate-200 rounded px-1.5 py-1 text-slate-700"
          >
            {!snap.availableDates.includes(snap.istDay) && (
              <option value={snap.istDay}>{snap.istDay} (Today)</option>
            )}
            {snap.availableDates.map((d) => (
              <option key={d} value={d}>
                {d === snap.istDay ? `${d} (Today)` : d}
              </option>
            ))}
          </select>
        )}

        <div className="flex items-center p-0.5 bg-slate-200/70 rounded">
          {([1, 2, 5, 10] as const).map((step) => (
            <button
              key={step}
              type="button"
              onClick={() => setBinStep(step)}
              className={`px-1.5 py-0.5 text-[10px] font-mono rounded cursor-pointer ${
                binStep === step ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {step}pt
            </button>
          ))}
        </div>

        <div className="flex items-center p-0.5 bg-slate-200/70 rounded">
          {([1, 5, 15] as const).map((tf) => (
            <button
              key={tf}
              type="button"
              onClick={() => setTimeframe(tf)}
              className={`px-1.5 py-0.5 text-[10px] font-mono rounded cursor-pointer ${
                timeframe === tf ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tf}m
            </button>
          ))}
        </div>

        <div className="flex items-center p-0.5 bg-slate-200/70 rounded ml-auto">
          {(['lots', 'shares'] as const).map((u) => (
            <button
              key={u}
              type="button"
              onClick={() => setUnit(u)}
              className={`px-1.5 py-0.5 text-[10px] font-medium rounded cursor-pointer ${
                unit === u ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {u === 'lots' ? 'Lots' : 'Qty'}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="mx-3 mt-2 px-2.5 py-1.5 text-[11px] text-red-800 bg-red-50 border border-red-200 rounded">
          {error}
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-4 border-b border-slate-200 text-center divide-x divide-slate-100">
        <div className="py-1.5 px-1">
          <div className="text-[10px] text-slate-500">Net Δ</div>
          <div
            className={`text-xs font-mono font-bold tabular-nums ${
              (snap?.netDeltaLots ?? 0) > 0
                ? 'text-teal-700'
                : (snap?.netDeltaLots ?? 0) < 0
                  ? 'text-rose-700'
                  : 'text-slate-700'
            }`}
          >
            {snap?.hasData ? fmtDelta(snap.netDeltaLots, lotsize, unit) : '—'}
          </div>
        </div>
        <div className="py-1.5 px-1">
          <div className="text-[10px] text-slate-500">Buy Δ</div>
          <div className="text-xs font-mono font-semibold tabular-nums text-teal-700">
            {snap?.hasData ? fmtVol(snap.totalBuyLots, lotsize, unit) : '—'}
          </div>
        </div>
        <div className="py-1.5 px-1">
          <div className="text-[10px] text-slate-500">Sell Δ</div>
          <div className="text-xs font-mono font-semibold tabular-nums text-rose-700">
            {snap?.hasData ? fmtVol(snap.totalSellLots, lotsize, unit) : '—'}
          </div>
        </div>
        <div className="py-1.5 px-1">
          <div className="text-[10px] text-slate-500">Δ POC</div>
          <div className="text-xs font-mono font-semibold tabular-nums text-amber-800">
            {snap?.deltaPocPrice !== null && snap?.deltaPocPrice !== undefined ? fmtPrice(snap.deltaPocPrice) : '—'}
          </div>
        </div>
      </div>

      {/* Live quote & Data quality strip */}
      <div className="px-3 py-1.5 border-b border-slate-100 text-[10px] font-mono text-slate-600 flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
        <span>
          Bid <b className="text-teal-700">{fmtPrice(snap?.lastBid ?? null)}</b> · Ask{' '}
          <b className="text-rose-700">{fmtPrice(snap?.lastAsk ?? null)}</b>
        </span>
        {snap?.hasData ? (
          <span>
            QR <b>{snap.quality.quotePct}%</b> · TR <b>{snap.quality.tickPct}%</b> · {snap.packetCount.toLocaleString('en-IN')} pkts
          </span>
        ) : (
          <span>0 pkts recorded</span>
        )}
      </div>

      {snap && snap.quality.gapCount > 0 && (
        <div className="mx-3 mt-1.5 px-2.5 py-1 text-[10px] text-amber-900 bg-amber-50 border border-amber-200 rounded font-mono">
          {snap.quality.gapCount} gap(s) · {snap.quality.totalGapSec}s missed ·{' '}
          {fmtVol(snap.quality.skippedGapLots, lotsize, unit)} skipped (excluded from Δ)
        </div>
      )}

      {/* Tick CVD Chart */}
      <div className="px-3 pt-2 pb-1 flex items-center justify-between text-[10px] text-slate-500">
        <span className="font-semibold text-slate-700">Live Tick CVD ({timeframe}m)</span>
        <span className="font-mono">
          Separate from 1m Proxy
        </span>
      </div>
      <div className="h-[155px] shrink-0 border-y border-slate-100 relative">
        <div ref={cvdContainerRef} className="w-full h-full" />
        {(!snap || !snap.hasData) && (
          <div className="absolute inset-0 bg-white/90 flex items-center justify-center px-4 text-center text-[11px] text-slate-500">
            Waiting for live NIFTY SnapQuote ticks (auto-starts 09:14 IST, Mon–Fri). Existing 1m Proxy CVD chart is unchanged.
          </div>
        )}
      </div>

      {/* Price-level Volume Delta Profile (Footprint-style diverging bars) */}
      <div className="px-3 py-1.5 border-b border-slate-100 flex items-center justify-between text-[10px]">
        <span className="font-semibold text-slate-700">Delta by Price ({binStep}pt)</span>
        <span className="font-mono text-slate-400">← Sell Δ | Buy Δ →</span>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-2 py-1">
        {!snap || !snap.hasData ? (
          <div className="h-full flex flex-col items-center justify-center px-4 text-center gap-1.5">
            <div className="text-xs font-semibold text-slate-700">No Tick Δ recorded yet for {snap?.selectedDate ?? 'today'}</div>
            <div className="text-[11px] text-slate-500 leading-relaxed">
              Historical 1-minute candles cannot be converted to tick delta. Once NIFTY trades live (09:15–15:44 IST), this panel records Mode 3 SnapQuote bid/ask snapshots to disk and builds the price-level delta profile here.
            </div>
          </div>
        ) : (
          <div className="space-y-[2px]">
            {snap.bins.map((bin) => {
              const pct = Math.min(100, (Math.abs(bin.netDeltaLots) / maxAbsNet) * 100);
              const isPos = bin.netDeltaLots > 0;
              const isNeg = bin.netDeltaLots < 0;
              const isAtLtp =
                snap.lastLtp !== null && snap.lastLtp >= bin.low && snap.lastLtp < bin.high;

              return (
                <div
                  key={bin.low}
                  title={`${fmtPrice(bin.low)}–${fmtPrice(bin.high)} | Buy: ${fmtVol(bin.buyLots, lotsize, unit)} | Sell: ${fmtVol(bin.sellLots, lotsize, unit)} | Net: ${fmtDelta(bin.netDeltaLots, lotsize, unit)} | ${bin.packets} pkts`}
                  className={`grid grid-cols-[68px_1fr_54px] items-center gap-1.5 px-1 py-[2px] rounded text-[10px] font-mono tabular-nums ${
                    bin.isDeltaPoc
                      ? 'bg-amber-50 border border-amber-200'
                      : isAtLtp
                        ? 'bg-slate-100'
                        : 'hover:bg-slate-50'
                  }`}
                >
                  <span className={`text-left ${bin.isDeltaPoc ? 'font-bold text-amber-900' : isAtLtp ? 'font-bold text-slate-900' : 'text-slate-600'}`}>
                    {fmtPrice(bin.price)}
                  </span>

                  <div className="h-3 grid grid-cols-2 items-center relative">
                    <div className="h-full flex justify-end pr-[1px] border-r border-slate-300">
                      {isNeg && (
                        <div
                          className="h-full bg-rose-500/80 rounded-l-[2px]"
                          style={{ width: `${pct}%` }}
                        />
                      )}
                    </div>
                    <div className="h-full flex justify-start pl-[1px]">
                      {isPos && (
                        <div
                          className="h-full bg-teal-600/80 rounded-r-[2px]"
                          style={{ width: `${pct}%` }}
                        />
                      )}
                    </div>
                  </div>

                  <span
                    className={`text-right font-semibold ${
                      isPos ? 'text-teal-700' : isNeg ? 'text-rose-700' : 'text-slate-400'
                    }`}
                  >
                    {fmtDelta(bin.netDeltaLots, lotsize, unit)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Footer note */}
      <div className="px-3 py-1.5 border-t border-slate-200 bg-slate-50 text-[10px] text-slate-500 flex items-center justify-between gap-2">
        <span className="truncate">{snap?.symbol ?? 'NIFTY'} · {snap?.lastPacketIst ? `Last ${snap.lastPacketIst} IST` : 'Forward-only log'}</span>
        <span className="font-mono whitespace-nowrap">data/ticks/</span>
      </div>
    </aside>
  );
}
