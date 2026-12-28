import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronRight, Search } from 'lucide-react';
import type {
  CvdDivergenceMode,
  CvdDivergencePolarity,
  CvdDivergenceResponse,
  CvdDivergenceRow,
  CvdDivergenceSide,
  CvdDivergenceType,
} from '../types.ts';
import { formatCvdValue } from '../lib/cvd.ts';

interface CvdDivergenceTabProps {
  data: CvdDivergenceResponse | null;
  loading: boolean;
  polarity: CvdDivergencePolarity;
  minBars: 3 | 6 | 9;
  mode: CvdDivergenceMode;
  onChangePolarity: (p: CvdDivergencePolarity) => void;
  onChangeMinBars: (m: 3 | 6 | 9) => void;
  onChangeMode: (m: CvdDivergenceMode) => void;
  onRefresh: () => void;
  onOpenChart: (exchange: string, token: string) => void;
}

type TypeFilter = 'ALL' | CvdDivergenceType;
type SideFilter = 'ALL' | CvdDivergenceSide;
type SortKey = 'divergenceBars' | 'barsAgo' | 'symbol' | 'cvdStrength' | 'zoneDist' | 'invalidationDist';

function fmtPrice(n: number): string {
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtPct(n: number, showSign = true): string {
  const sign = showSign && n > 0 ? '+' : '';
  return `${sign}${n.toFixed(2)}%`;
}

function fmtDeltaLots(n: number): string {
  const sign = n > 0 ? '+' : '';
  return `${sign}${formatCvdValue(n)}`;
}

function signalLabel(type: CvdDivergenceType, side: CvdDivergenceSide): string {
  const s = side === 'BULLISH' ? 'Bullish' : 'Bearish';
  const t = type === 'ABSORPTION' ? 'Absorption' : 'Exhaustion';
  return `${s} ${t}`;
}

function signalHint(type: CvdDivergenceType, side: CvdDivergenceSide): string {
  if (type === 'ABSORPTION' && side === 'BEARISH') return 'CVD HH · Price flat/LH';
  if (type === 'ABSORPTION' && side === 'BULLISH') return 'CVD LL · Price flat/HL';
  if (type === 'EXHAUSTION' && side === 'BEARISH') return 'Price HH · CVD LH';
  return 'Price LL · CVD HL';
}

/**
 * Compact dual-line inline SVG comparing normalized Price vs CVD 1D from Swing 1 to current bar,
 * with dashed divergence lines connecting Swing 1 -> Swing 2.
 */
function DivergenceSparkline({ row }: { row: CvdDivergenceRow }) {
  const pts = row.sparkline;
  if (!pts || pts.length < 2) {
    return <span className="text-[11px] text-slate-400">No trace</span>;
  }

  const w = 120;
  const h = 36;
  const padX = 5;
  const padY = 5;
  const innerW = w - padX * 2;
  const innerH = h - padY * 2;

  let pMin = Infinity;
  let pMax = -Infinity;
  let cMin = Infinity;
  let cMax = -Infinity;

  for (const pt of pts) {
    if (pt.price < pMin) pMin = pt.price;
    if (pt.price > pMax) pMax = pt.price;
    if (pt.cvd < cMin) cMin = pt.cvd;
    if (pt.cvd > cMax) cMax = pt.cvd;
  }

  const pSpan = Math.max(0.0001, pMax - pMin);
  const cSpan = Math.max(0.0001, cMax - cMin);

  const toX = (i: number) => padX + (i / Math.max(1, pts.length - 1)) * innerW;
  const toPy = (p: number) => padY + (1 - (p - pMin) / pSpan) * innerH;
  const toCy = (c: number) => padY + (1 - (c - cMin) / cSpan) * innerH;

  const pricePath = pts.map((pt, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toPy(pt.price).toFixed(1)}`).join(' ');
  const cvdPath = pts.map((pt, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toCy(pt.cvd).toFixed(1)}`).join(' ');

  const s1 = Math.max(0, Math.min(pts.length - 1, row.swing1Idx));
  const s2 = Math.max(0, Math.min(pts.length - 1, row.swing2Idx));
  const cvdColor = row.side === 'BULLISH' ? '#059669' : '#dc2626';

  return (
    <svg
      width={w}
      height={h}
      viewBox={`0 0 ${w} ${h}`}
      className="block shrink-0"
      role="img"
      aria-label={`${row.symbol} ${signalLabel(row.type, row.side)} sparkline comparing price and CVD`}
    >
      {/* Price line (slate-800) */}
      <path d={pricePath} fill="none" stroke="#1e293b" strokeWidth="1.25" strokeLinejoin="round" opacity="0.85" />
      {/* CVD line (semantic green/red) */}
      <path d={cvdPath} fill="none" stroke={cvdColor} strokeWidth="1.25" strokeLinejoin="round" opacity="0.9" />
      {/* Divergence guide connectors */}
      <line
        x1={toX(s1)}
        y1={toPy(pts[s1].price)}
        x2={toX(s2)}
        y2={toPy(pts[s2].price)}
        stroke="#0f172a"
        strokeWidth="1"
        strokeDasharray="2 2"
      />
      <line
        x1={toX(s1)}
        y1={toCy(pts[s1].cvd)}
        x2={toX(s2)}
        y2={toCy(pts[s2].cvd)}
        stroke={cvdColor}
        strokeWidth="1"
        strokeDasharray="2 2"
      />
      {/* Anchor dots */}
      <circle cx={toX(s1)} cy={toPy(pts[s1].price)} r="2" fill="#0f172a" />
      <circle cx={toX(s2)} cy={toPy(pts[s2].price)} r="2.2" fill="#0f172a" />
      <circle cx={toX(s1)} cy={toCy(pts[s1].cvd)} r="2" fill={cvdColor} />
      <circle cx={toX(s2)} cy={toCy(pts[s2].cvd)} r="2.2" fill={cvdColor} />
    </svg>
  );
}

export function CvdDivergenceTab({
  data,
  loading,
  polarity,
  minBars,
  mode,
  onChangePolarity,
  onChangeMinBars,
  onChangeMode,
  onRefresh,
  onOpenChart,
}: CvdDivergenceTabProps) {
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('ALL');
  const [sideFilter, setSideFilter] = useState<SideFilter>('ALL');
  const [atZoneOnly, setAtZoneOnly] = useState(false);
  const [search, setSearch] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('divergenceBars');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'divergenceBars' || key === 'cvdStrength' ? 'desc' : 'asc');
    }
  };

  const filtered = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    const rows = data.items.filter((row) => {
      if (typeFilter !== 'ALL' && row.type !== typeFilter) return false;
      if (sideFilter !== 'ALL' && row.side !== sideFilter) return false;
      if (atZoneOnly && !row.zone?.atZone) return false;
      if (q) {
        const hay = `${row.symbol} ${row.name} ${row.zone?.label || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const mult = sortDir === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      switch (sortKey) {
        case 'symbol':
          return a.symbol.localeCompare(b.symbol) * mult;
        case 'cvdStrength':
          return (a.cvdMovePctOfRange - b.cvdMovePctOfRange) * mult;
        case 'zoneDist': {
          const ad = a.zone?.absDistancePct ?? 999;
          const bd = b.zone?.absDistancePct ?? 999;
          return (ad - bd) * mult;
        }
        case 'invalidationDist':
          return (Math.abs(a.distanceToInvalidationPct) - Math.abs(b.distanceToInvalidationPct)) * mult;
        case 'barsAgo': {
          if (a.barsAgo !== b.barsAgo) return (a.barsAgo - b.barsAgo) * mult;
          return b.divergenceBars - a.divergenceBars;
        }
        case 'divergenceBars':
        default: {
          if (a.divergenceBars !== b.divergenceBars) return (a.divergenceBars - b.divergenceBars) * mult;
          if (a.barsAgo !== b.barsAgo) return a.barsAgo - b.barsAgo;
          return b.cvdMovePctOfRange - a.cvdMovePctOfRange;
        }
      }
    });
    return rows;
  }, [data, typeFilter, sideFilter, atZoneOnly, search, sortKey, sortDir]);

  const sortArrow = (key: SortKey) => {
    if (sortKey !== key) return null;
    return sortDir === 'asc' ? (
      <ArrowUp className="inline w-3 h-3 ml-0.5 -mt-0.5 text-slate-700" />
    ) : (
      <ArrowDown className="inline w-3 h-3 ml-0.5 -mt-0.5 text-slate-700" />
    );
  };

  return (
    <div className="space-y-5">
      {/* Header & honest session line */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight text-slate-900">
            5m CVD Price Divergence
          </h1>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 tabular-nums">
            <span>5m timeframe</span>
            <span aria-hidden="true">·</span>
            <span>Daily CVD reset 09:15 IST</span>
            <span aria-hidden="true">·</span>
            <span>
              {data ? `${data.totalScanned} of ${data.totalUniverse} futures scanned` : 'Scanning 220 futures'}
            </span>
            {data?.sessionMode === 'today' && data.hasTodayData && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-emerald-700 font-medium">
                  Live session {data.sessionDateUsed}
                </span>
              </>
            )}
            {data?.sessionMode === 'latest' && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-amber-700 font-medium">
                  Last session preview: {data.sessionDateUsed ?? '—'}
                  {!data.hasTodayData ? ` (no bars yet for ${data.istDay})` : ''}
                </span>
              </>
            )}
          </div>
        </div>

        {/* Session selector (Today vs Latest Session preview) */}
        <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg shrink-0">
          <button
            type="button"
            onClick={() => onChangeMode('today')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              mode === 'today' || (mode === 'auto' && data?.sessionMode === 'today')
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Today Only
          </button>
          <button
            type="button"
            onClick={() => onChangeMode('latest')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              mode === 'latest' || (mode === 'auto' && data?.sessionMode === 'latest')
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Latest Session
          </button>
        </div>
      </div>

      {/* 4-cell KPI summary strip (single-elevation bordered bar with hairline dividers) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-lg divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="px-4 py-3.5 space-y-1">
          <div className="text-xs text-slate-500">Active Signals</div>
          <div className="text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            {data ? data.counts.total : '—'}
          </div>
          <div className="text-xs text-slate-500 tabular-nums">
            {data ? `Min ${data.minBars} bars (${data.minBars * 5}m+) · longest first` : 'Loading scan'}
          </div>
        </div>

        <div className="px-4 py-3.5 space-y-1">
          <div className="text-xs text-slate-500">Absorption</div>
          <div className="text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            {data ? data.counts.absorption : '—'}
          </div>
          <div className="text-xs text-slate-500 tabular-nums">
            {data
              ? `${data.counts.bullishAbsorption} bullish · ${data.counts.bearishAbsorption} bearish`
              : 'Passive wall holding'}
          </div>
        </div>

        <div className="px-4 py-3.5 space-y-1">
          <div className="text-xs text-slate-500">Exhaustion</div>
          <div className="text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            {data ? data.counts.exhaustion : '—'}
          </div>
          <div className="text-xs text-slate-500 tabular-nums">
            {data
              ? `${data.counts.bullishExhaustion} bullish · ${data.counts.bearishExhaustion} bearish`
              : 'Momentum fading'}
          </div>
        </div>

        <div className="px-4 py-3.5 space-y-1">
          <div className="text-xs text-slate-500">At Playbook Zone</div>
          <div className="text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            {data ? data.counts.atZone : '—'}
          </div>
          <div className="text-xs text-slate-500 tabular-nums">
            Within 0.40% of 30-day level
          </div>
        </div>
      </div>

      {/* Controls toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {/* Type segmented filter */}
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
            {([
              { id: 'ALL', label: 'All' },
              { id: 'ABSORPTION', label: 'Absorption' },
              { id: 'EXHAUSTION', label: 'Exhaustion' },
            ] as const).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setTypeFilter(opt.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  typeFilter === opt.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* Side segmented filter */}
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
            {([
              { id: 'ALL', label: 'Both Sides' },
              { id: 'BULLISH', label: 'Bullish' },
              { id: 'BEARISH', label: 'Bearish' },
            ] as const).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setSideFilter(opt.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  sideFilter === opt.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* Minimum divergence span toggle (3, 6, or 9 bars on 5m) */}
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
            {([3, 6, 9] as const).map((barsOpt) => (
              <button
                key={barsOpt}
                type="button"
                onClick={() => onChangeMinBars(barsOpt)}
                className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer tabular-nums ${
                  minBars === barsOpt ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Min {barsOpt} bars
              </button>
            ))}
          </div>

          {/* CVD polarity toggle matching Chart tab */}
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
            {([
              { id: 'close_prev', label: 'Close vs Prev' },
              { id: 'open_close', label: 'Open vs Close' },
            ] as const).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => onChangePolarity(opt.id)}
                className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  polarity === opt.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* At Playbook Zone Only toggle */}
          <button
            type="button"
            onClick={() => setAtZoneOnly((prev) => !prev)}
            className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              atZoneOnly
                ? 'bg-slate-900 border-slate-900 text-white'
                : 'bg-white border-slate-200 text-slate-700 hover:border-slate-300 hover:text-slate-900'
            }`}
          >
            At Zone Only
          </button>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter symbol or zone"
              className="pl-8 pr-3 py-1.5 text-xs bg-white border border-slate-200 rounded-lg text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-slate-400 w-48"
            />
          </div>
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="px-3 py-1.5 text-xs font-medium bg-white border border-slate-200 rounded-lg text-slate-700 hover:border-slate-300 hover:text-slate-900 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {loading ? 'Scanning...' : 'Refresh'}
          </button>
        </div>
      </div>

      {/* Results table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        {!data && loading ? (
          <div className="p-6 space-y-3">
            {[0, 1, 2, 3, 4].map((i) => (
              <div key={i} className="h-10 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : data && data.sessionMode === 'today' && !data.hasTodayData ? (
          <div className="px-6 py-14 text-center space-y-3">
            <div className="text-sm font-medium text-slate-900">
              No 5m bars yet for today ({data.istDay})
            </div>
            <p className="text-xs text-slate-500 max-w-md mx-auto leading-relaxed">
              Live intraday signals appear automatically once NSE opens at 09:15 IST and at least 30 minutes of 5m candles have formed. You can preview the most recent completed session now.
            </p>
            <button
              type="button"
              onClick={() => onChangeMode('latest')}
              className="mt-1 px-4 py-2 text-xs font-semibold bg-slate-900 text-white rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
            >
              Preview Latest Session
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="px-6 py-12 text-center space-y-2">
            <div className="text-sm font-medium text-slate-900">
              No active divergences match these filters
            </div>
            <p className="text-xs text-slate-500">
              Try switching minimum span to 3 bars, clearing the zone filter, or switching CVD polarity mode.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-medium text-slate-500">
                  <th className="py-2.5 px-4 whitespace-nowrap">
                    <button type="button" onClick={() => toggleSort('symbol')} className="hover:text-slate-900 cursor-pointer">
                      Stock{sortArrow('symbol')}
                    </button>
                  </th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Signal</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Price vs CVD</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">
                    <button type="button" onClick={() => toggleSort('divergenceBars')} className="hover:text-slate-900 cursor-pointer">
                      Div Bars{sortArrow('divergenceBars')}
                    </button>
                  </th>
                  <th className="py-2.5 px-3 whitespace-nowrap">
                    <button type="button" onClick={() => toggleSort('barsAgo')} className="hover:text-slate-900 cursor-pointer">
                      Formed{sortArrow('barsAgo')}
                    </button>
                  </th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Price Swings</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">
                    <button type="button" onClick={() => toggleSort('cvdStrength')} className="hover:text-slate-900 cursor-pointer">
                      CVD Swings (Lots){sortArrow('cvdStrength')}
                    </button>
                  </th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">
                    <button type="button" onClick={() => toggleSort('invalidationDist')} className="hover:text-slate-900 cursor-pointer">
                      Invalidation{sortArrow('invalidationDist')}
                    </button>
                  </th>
                  <th className="py-2.5 px-3 whitespace-nowrap">
                    <button type="button" onClick={() => toggleSort('zoneDist')} className="hover:text-slate-900 cursor-pointer">
                      Playbook Zone{sortArrow('zoneDist')}
                    </button>
                  </th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Spot</th>
                  <th className="py-2.5 px-4 text-right whitespace-nowrap">Chart</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {filtered.map((row) => {
                  const isBull = row.side === 'BULLISH';
                  return (
                    <tr
                      key={`${row.exch_seg}:${row.token}`}
                      className="hover:bg-slate-50/90 transition-colors"
                    >
                      <td className="py-2.5 px-4 whitespace-nowrap">
                        <div className="font-semibold text-slate-900">{row.name}</div>
                        <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                          {row.symbol}
                        </div>
                      </td>

                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <div className={`font-semibold ${isBull ? 'text-emerald-700' : 'text-red-700'}`}>
                          {signalLabel(row.type, row.side)}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {signalHint(row.type, row.side)}
                        </div>
                      </td>

                      <td className="py-2 px-3">
                        <DivergenceSparkline row={row} />
                      </td>

                      <td className="py-2.5 px-3 text-right whitespace-nowrap tabular-nums">
                        <div className="font-mono font-semibold text-slate-900">
                          {row.divergenceBars} bars
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {row.divergenceMinutes}m span
                        </div>
                      </td>

                      <td className="py-2.5 px-3 whitespace-nowrap tabular-nums">
                        <div className="font-mono font-medium text-slate-900">
                          {row.formedTimeIst} IST
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {row.barsAgo} {row.barsAgo === 1 ? 'bar' : 'bars'} ago · vs {row.swing1TimeIst}
                        </div>
                      </td>

                      <td className="py-2.5 px-3 text-right whitespace-nowrap font-mono tabular-nums">
                        <div className="text-slate-900">
                          {fmtPrice(row.swing1Price)} → {fmtPrice(row.swing2Price)}
                        </div>
                        <div className={`text-[11px] ${row.priceDiffPct >= 0 ? 'text-slate-600' : 'text-slate-600'}`}>
                          {fmtPct(row.priceDiffPct)}
                        </div>
                      </td>

                      <td className="py-2.5 px-3 text-right whitespace-nowrap font-mono tabular-nums">
                        <div className="text-slate-900">
                          {formatCvdValue(row.swing1Cvd)} → {formatCvdValue(row.swing2Cvd)}
                        </div>
                        <div className={`text-[11px] ${row.cvdDiffLots >= 0 ? 'text-emerald-700' : 'text-red-700'}`}>
                          {fmtDeltaLots(row.cvdDiffLots)} · {row.cvdMovePctOfRange.toFixed(0)}% rng
                        </div>
                      </td>

                      <td className="py-2.5 px-3 text-right whitespace-nowrap font-mono tabular-nums">
                        <div className="text-slate-900">₹{fmtPrice(row.invalidationPrice)}</div>
                        <div className="text-[11px] text-slate-500">
                          {fmtPct(row.distanceToInvalidationPct)} away
                        </div>
                      </td>

                      <td className="py-2.5 px-3 whitespace-nowrap tabular-nums">
                        {row.zone ? (
                          <div>
                            <div className={`font-medium ${row.zone.atZone ? 'text-amber-800' : 'text-slate-700'}`}>
                              {row.zone.label} · ₹{fmtPrice(row.zone.price)}
                            </div>
                            <div className="text-[11px] text-slate-500 font-mono">
                              {row.zone.absDistancePct.toFixed(2)}% away{row.zone.atZone ? ' · At zone' : ''}
                            </div>
                          </div>
                        ) : (
                          <span className="text-[11px] text-slate-400">—</span>
                        )}
                      </td>

                      <td className="py-2.5 px-3 text-right whitespace-nowrap font-mono tabular-nums">
                        <div className="font-medium text-slate-900">₹{fmtPrice(row.spotPrice)}</div>
                        <div className={`text-[11px] ${row.moveFromPrevClosePct >= 0 ? 'text-emerald-700' : 'text-red-700'}`}>
                          {fmtPct(row.moveFromPrevClosePct)}
                        </div>
                      </td>

                      <td className="py-2.5 px-4 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => onOpenChart(row.exch_seg, row.token)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-md hover:border-slate-400 hover:text-slate-900 transition-colors cursor-pointer"
                        >
                          Open
                          <ChevronRight className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Concise transparent methodology note */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 leading-relaxed">
        <span>
          Sparkline: dark line is 5m price, colored line is daily-anchored CVD (lots). Dashed lines mark Swing 1 to Swing 2.
        </span>
        <span>
          Angel One provides 1m OHLCV candles (no bid/ask aggressor tape), so CVD uses the Chart tab&apos;s exact 1m polarity proxy.
        </span>
      </div>
    </div>
  );
}
