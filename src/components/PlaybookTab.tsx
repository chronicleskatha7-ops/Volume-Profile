import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronRight, Search } from 'lucide-react';
import type {
  PlaybookActionCode,
  PlaybookBoardResponse,
  PlaybookKeyKind,
  PlaybookRow,
} from '../types.ts';

interface PlaybookTabProps {
  board: PlaybookBoardResponse | null;
  loading: boolean;
  onRefresh: (force: boolean) => void;
  onOpenChart: (exchange: string, token: string) => void;
  onPaperBuy?: (token: string) => void;
}

type RangeFilter = 'TOUCHING' | 'PREPARING' | 'ALL';
type ZoneFilter = 'ALL' | 'EDGES' | 'HVN' | 'LVN' | 'CONF' | 'LONG' | 'SHORT';

function fmtPrice(n: number): string {
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function actionTextClass(code: PlaybookActionCode): string {
  switch (code) {
    case 'WATCH_LONG':
      return 'text-emerald-700';
    case 'WATCH_SHORT':
      return 'text-red-700';
    case 'TAKE_PROFIT':
      return 'text-indigo-700';
    case 'DECISION_ZONE':
      return 'text-amber-700';
    default:
      return 'text-slate-500';
  }
}

function kindTextClass(kind: PlaybookKeyKind): string {
  switch (kind) {
    case 'CONF':
      return 'text-amber-800';
    case 'CVAL':
      return 'text-emerald-700';
    case 'CVAH':
      return 'text-red-700';
    case 'CPOC':
      return 'text-indigo-700';
    case 'HVN':
      return 'text-cyan-800';
    case 'LVN':
      return 'text-fuchsia-800';
  }
}

/**
 * Compact horizontal map showing where live price sits inside the stock's 30-day
 * Composite Value Area (cVAL -> cPOC -> cVAH) with key HVN/LVN markers.
 */
function ThirtyDayMapBar({ row }: { row: PlaybookRow }) {
  const minVal = Math.min(row.cVal, row.profileLow, row.refPrice);
  const maxVal = Math.max(row.cVah, row.profileHigh, row.refPrice);
  const span = Math.max(0.01, maxVal - minVal);
  const toPct = (price: number) => Math.max(2, Math.min(98, ((price - minVal) / span) * 100));

  const valLeft = toPct(row.cVal);
  const vahRight = toPct(row.cVah);
  const pocLeft = toPct(row.cPoc);
  const priceLeft = toPct(row.refPrice);

  return (
    <div className="space-y-2.5">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-slate-900">Where price is in the 30-day map</span>
        <span className="text-slate-500 font-mono tabular-nums">
          {row.plan.boxZoneLabel}
        </span>
      </div>

      <div className="relative h-14 select-none">
        {/* Baseline track (full 30d range) */}
        <div className="absolute left-0 right-0 top-6 h-2 bg-slate-100 rounded-sm" />

        {/* 70% Value Area shaded band (cVAL -> cVAH) */}
        <div
          className="absolute top-5 h-4 bg-slate-200/85 border border-slate-300 rounded-sm"
          style={{
            left: `${valLeft}%`,
            width: `${Math.max(2, vahRight - valLeft)}%`,
          }}
        />

        {/* Minor HVN / LVN ticks */}
        {row.levels
          .filter((l) => l.kind === 'HVN' || l.kind === 'LVN' || l.kind === 'CONF')
          .map((l) => (
            <div
              key={l.id}
              title={`${l.label} ₹${fmtPrice(l.price)}`}
              className={`absolute top-4 h-6 w-px ${
                l.kind === 'CONF'
                  ? 'bg-amber-600'
                  : l.kind === 'HVN'
                    ? 'bg-cyan-700/70'
                    : 'bg-fuchsia-700/60'
              }`}
              style={{ left: `${toPct(l.price)}%` }}
            />
          ))}

        {/* cPOC vertical anchor */}
        <div
          className="absolute top-3.5 h-7 w-0.5 bg-indigo-700"
          style={{ left: `${pocLeft}%` }}
          title={`cPOC ₹${fmtPrice(row.cPoc)}`}
        />

        {/* Live Price Marker */}
        <div
          className="absolute top-1 flex flex-col items-center -translate-x-1/2"
          style={{ left: `${priceLeft}%` }}
        >
          <span className="text-[10px] font-mono font-semibold tabular-nums text-slate-900 bg-white px-1 leading-tight whitespace-nowrap">
            ₹{fmtPrice(row.refPrice)}
          </span>
          <div className="w-2.5 h-2.5 bg-slate-900 rotate-45 mt-1" />
        </div>

        {/* Bottom numeric anchors */}
        <div className="absolute left-0 right-0 top-11 flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-600">
          <span className="text-emerald-700">Floor ₹{fmtPrice(row.cVal)}</span>
          <span className="text-indigo-700">Magnet ₹{fmtPrice(row.cPoc)}</span>
          <span className="text-red-700">Ceiling ₹{fmtPrice(row.cVah)}</span>
        </div>
      </div>
    </div>
  );
}

function PrepPanel({
  row,
  onOpenChart,
  onPaperBuy,
}: {
  row: PlaybookRow;
  onOpenChart: (exchange: string, token: string) => void;
  onPaperBuy?: (token: string) => void;
}) {
  const { activeLevel, plan } = row;
  const rvolNote =
    row.latest5mRvol === null
      ? 'No 5m pace baseline yet'
      : row.latest5mRvol < 0.8
        ? `${row.latest5mRvol.toFixed(2)}× quiet dry-up (favors hold)`
        : row.latest5mRvol >= 2.0
          ? `${row.latest5mRvol.toFixed(2)}× volume spike (watch if push fails)`
          : `${row.latest5mRvol.toFixed(2)}× steady volume (watch for break)`;

  const nearbyLevels = useMemo(() => {
    const sorted = [...row.levels].sort((a, b) => a.absDistancePct - b.absDistancePct);
    const below = row.levels.filter((l) => l.price < row.refPrice && l.id !== activeLevel.id).sort((a, b) => b.price - a.price)[0];
    const above = row.levels.filter((l) => l.price > row.refPrice && l.id !== activeLevel.id).sort((a, b) => a.price - b.price)[0];
    const picked = new Map<string, (typeof row.levels)[number]>();
    if (above) picked.set(above.id, above);
    picked.set(activeLevel.id, activeLevel);
    if (below) picked.set(below.id, below);
    for (const s of sorted) {
      if (picked.size >= 4) break;
      picked.set(s.id, s);
    }
    return Array.from(picked.values()).sort((a, b) => b.price - a.price);
  }, [row, activeLevel]);

  return (
    <aside className="bg-white border border-slate-200 rounded-lg divide-y divide-slate-200 lg:sticky lg:top-20">
      {/* Top identity & primary action */}
      <div className="p-5 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-baseline gap-2.5">
            <h2 className="text-xl font-semibold tracking-tight text-slate-900 font-mono">
              {row.name}1!
            </h2>
            <span className="text-base font-mono font-semibold tabular-nums text-slate-900">
              ₹{fmtPrice(row.refPrice)}
            </span>
            {row.isLiveTick && (
              <span
                className={`text-xs font-mono tabular-nums font-medium ${
                  row.moveFromPrevClosePct >= 0 ? 'text-emerald-700' : 'text-red-700'
                }`}
              >
                {row.moveFromPrevClosePct >= 0 ? '+' : ''}
                {row.moveFromPrevClosePct.toFixed(2)}%
              </span>
            )}
          </div>
          <div className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
            {row.isLiveTick ? `Live tick ${row.lastTickIst || ''} IST` : `${row.latestSessionDate.slice(5)} close`}
            {' · '}
            {row.sessionsCount}d profile
            {' · '}
            {activeLevel.label} {activeLevel.absDistancePct.toFixed(2)}% away
          </div>
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 shrink-0">
          {onPaperBuy && (plan.actionCode === 'WATCH_LONG' || plan.actionCode === 'WATCH_SHORT') && (
            <button
              type="button"
              onClick={() => onPaperBuy(row.token)}
              className={`px-3.5 py-2 text-xs font-semibold border rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                plan.actionCode === 'WATCH_LONG'
                  ? 'border-emerald-300 text-emerald-800 hover:bg-emerald-50'
                  : 'border-red-300 text-red-800 hover:bg-red-50'
              }`}
            >
              Paper Buy {plan.actionCode === 'WATCH_LONG' ? 'CE' : 'PE'}
            </button>
          )}
          <button
            type="button"
            onClick={() => onOpenChart(row.exch_seg, row.token)}
            className="px-4 py-2 text-xs font-semibold bg-slate-900 text-white rounded-md hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Open Chart
          </button>
        </div>
      </div>

      {/* Headline Stance & Next Steps */}
      <div className="p-5 space-y-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className={`text-sm font-semibold ${actionTextClass(plan.actionCode)}`}>
            {plan.actionLabel}
          </span>
          <span className="text-xs text-slate-500">
            {activeLevel.confluenceLabels && activeLevel.confluenceLabels.length > 0
              ? activeLevel.confluenceLabels.join(' + ')
              : activeLevel.role}
          </span>
        </div>
        <p className="text-sm text-slate-800 leading-relaxed">{plan.headline}</p>

        {/* Key Numbers Row (unboxed, clean hairline grid) */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-slate-100 text-xs">
          <div>
            <div className="text-slate-500">Watch Level</div>
            <div className="mt-0.5 font-mono font-semibold tabular-nums text-slate-900">
              ₹{fmtPrice(plan.triggerPrice)}
            </div>
          </div>
          <div>
            <div className="text-slate-500">Stand Aside</div>
            <div className="mt-0.5 font-mono font-semibold tabular-nums text-red-700">
              ₹{fmtPrice(plan.invalidationPrice)}
            </div>
            {plan.riskPct !== null && (
              <div className="text-[11px] font-mono tabular-nums text-slate-400">
                {plan.riskPct.toFixed(2)}% risk
              </div>
            )}
          </div>
          <div>
            <div className="text-slate-500">Next Target</div>
            <div className="mt-0.5 font-mono font-semibold tabular-nums text-emerald-700">
              {plan.target1Price !== null ? `₹${fmtPrice(plan.target1Price)}` : 'Range edge'}
            </div>
            {plan.target1Label && (
              <div className="text-[11px] font-mono tabular-nums text-slate-400">
                {plan.target1Label}
                {plan.rewardPct !== null ? ` · +${plan.rewardPct.toFixed(2)}%` : ''}
              </div>
            )}
          </div>
          <div>
            <div className="text-slate-500">Reward : Risk</div>
            <div className="mt-0.5 font-mono font-semibold tabular-nums text-slate-900">
              {plan.rrRatio !== null ? `${plan.rrRatio.toFixed(1)} : 1` : '—'}
            </div>
            {plan.target2Label && plan.target2Price !== null && (
              <div className="text-[11px] font-mono tabular-nums text-slate-400">
                T2 {plan.target2Label} ₹{fmtPrice(plan.target2Price)}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 30-Day Map Visual */}
      <div className="p-5">
        <ThirtyDayMapBar row={row} />
      </div>

      {/* Exact Checklist: What to do next */}
      <div className="p-5 space-y-3">
        <h3 className="text-xs font-semibold text-slate-900">What to prepare right now</h3>
        <ol className="space-y-2 text-xs text-slate-700 leading-relaxed list-decimal list-inside">
          {plan.waitFor.map((step, idx) => (
            <li key={idx}>{step}</li>
          ))}
        </ol>
        <div className="pt-2 border-t border-slate-100 text-xs text-slate-700">
          <span className="font-semibold text-red-700">Skip if: </span>
          {plan.skipIf}
        </div>
      </div>

      {/* Only the 3-4 lines that matter today */}
      <div className="p-5 space-y-2.5">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-xs font-semibold text-slate-900">Only these {nearbyLevels.length} prices matter today</h3>
          <span className="text-[11px] text-slate-500">Daily noise hidden</span>
        </div>

        <div className="divide-y divide-slate-100 text-xs">
          {nearbyLevels.map((lvl) => {
            const isCurrent = lvl.id === activeLevel.id;
            return (
              <div
                key={lvl.id}
                className={`py-2 flex items-center justify-between gap-3 ${isCurrent ? 'font-semibold' : ''}`}
              >
                <div className="min-w-0">
                  <div className="flex items-baseline gap-2">
                    <span className={kindTextClass(lvl.kind)}>{lvl.label}</span>
                    <span className="font-mono tabular-nums text-slate-900">₹{fmtPrice(lvl.price)}</span>
                    {isCurrent && (
                      <span className="text-[11px] font-normal text-slate-500">Active</span>
                    )}
                  </div>
                  <div className="text-[11px] font-normal text-slate-500 truncate">
                    {lvl.confluenceLabels && lvl.confluenceLabels.length > 0
                      ? lvl.confluenceLabels.join(' + ')
                      : lvl.role}
                  </div>
                </div>
                <div className="text-right font-mono tabular-nums shrink-0">
                  <div className="text-slate-800">
                    {lvl.distancePct >= 0 ? '+' : ''}
                    {lvl.distancePct.toFixed(2)}%
                  </div>
                  <div className="text-[11px] font-normal text-slate-500">
                    {lvl.histSamples > 0 && lvl.histRejectPct !== null
                      ? `${lvl.histRejectPct.toFixed(0)}% held (${lvl.histSamples})`
                      : 'Few touches'}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Measured recent context (strictly factual from cached 1m bars) */}
      <div className="p-5 text-xs text-slate-600 space-y-1.5">
        <div className="font-semibold text-slate-900">Recent reaction context ({row.name}1!)</div>
        <div className="font-mono tabular-nums">
          Latest 5m pace: <span className="text-slate-900">{rvolNote}</span>
        </div>
        <div className="font-mono tabular-nums">
          {activeLevel.label} on {row.latestSessionDate.slice(5)}:{' '}
          <span className="text-slate-900">
            {activeLevel.latestSessionTouches === 0
              ? 'Not touched yet (fresh test)'
              : activeLevel.latestSessionTouches === 1
                ? `1st touch at ${activeLevel.lastTouchTimeIst || ''} IST (next touch often cleaner)`
                : `${activeLevel.latestSessionTouches} touches (last ${activeLevel.lastTouchTimeIst || ''} IST)`}
          </span>
        </div>
        {activeLevel.histSamples > 0 && (
          <div className="font-mono tabular-nums">
            Last {row.sessionsCount}d history at ₹{fmtPrice(activeLevel.price)}:{' '}
            <span className="text-slate-900">
              {activeLevel.histRejectPct?.toFixed(0) ?? '—'}% rejected · {activeLevel.histBreakPct?.toFixed(0) ?? '—'}% broke ({activeLevel.histSamples} touches)
            </span>
          </div>
        )}
      </div>
    </aside>
  );
}

export function PlaybookTab({ board, loading, onRefresh, onOpenChart, onPaperBuy }: PlaybookTabProps) {
  const [rangeFilter, setRangeFilter] = useState<RangeFilter>('PREPARING');
  const [zoneFilter, setZoneFilter] = useState<ZoneFilter>('ALL');
  const [query, setQuery] = useState('');
  const [selectedToken, setSelectedToken] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const items = board?.items ?? [];
    const q = query.trim().toUpperCase().replace(/1!$/, '');

    return items.filter((r) => {
      if (q && !r.name.toUpperCase().includes(q) && !r.symbol.toUpperCase().includes(q)) {
        return false;
      }
      // If user searches explicitly, show matching stock regardless of distance filter
      if (!q) {
        if (rangeFilter === 'TOUCHING' && r.bucket !== 'TOUCHING') return false;
        if (rangeFilter === 'PREPARING' && r.bucket !== 'TOUCHING' && r.bucket !== 'PREPARING') return false;
      }
      const confLabels = r.activeLevel.confluenceLabels ?? [];
      switch (zoneFilter) {
        case 'EDGES':
          return (
            r.activeLevel.kind === 'CVAL' ||
            r.activeLevel.kind === 'CVAH' ||
            r.plan.boxZone === 'AT_FLOOR' ||
            r.plan.boxZone === 'AT_CEILING'
          );
        case 'HVN':
          return r.activeLevel.kind === 'HVN' || confLabels.includes('HVN');
        case 'LVN':
          return r.activeLevel.kind === 'LVN' || confLabels.includes('LVN');
        case 'CONF':
          return r.activeLevel.kind === 'CONF';
        case 'LONG':
          return r.plan.actionCode === 'WATCH_LONG';
        case 'SHORT':
          return r.plan.actionCode === 'WATCH_SHORT';
        default:
          return true;
      }
    });
  }, [board, rangeFilter, zoneFilter, query]);

  // Keep selected stock synced with visible list
  useEffect(() => {
    if (filtered.length === 0) {
      setSelectedToken(null);
      return;
    }
    if (!selectedToken || !filtered.some((r) => r.token === selectedToken)) {
      setSelectedToken(filtered[0].token);
    }
  }, [filtered, selectedToken]);

  const selectedRow = useMemo(
    () => filtered.find((r) => r.token === selectedToken) ?? filtered[0] ?? null,
    [filtered, selectedToken],
  );

  const isScanning = board?.state === 'scanning';
  const scanPct =
    board && board.totalFiles > 0
      ? Math.min(100, Math.round((board.scannedCount / board.totalFiles) * 100))
      : 0;

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-lg sm:text-xl font-semibold tracking-tight text-slate-900">
            Trade Playbook
          </h1>
          <p className="text-xs text-slate-500 mt-0.5 max-w-2xl">
            Only the key 30-day zones (Floor cVAL, Magnet cPOC, Ceiling cVAH, HVN walls, LVN gaps) — ranked by closeness with exact next steps to prepare.
          </p>
        </div>
        <button
          type="button"
          onClick={() => onRefresh(true)}
          disabled={loading || isScanning}
          className="text-xs font-medium text-slate-600 hover:text-slate-900 underline underline-offset-4 disabled:opacity-40 cursor-pointer whitespace-nowrap"
        >
          {isScanning ? 'Scanning cached data...' : 'Rebuild 30d levels'}
        </button>
      </div>

      {/* Quiet unboxed status metadata line */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs font-mono tabular-nums text-slate-500">
        <span className="text-slate-900 font-semibold">
          {board?.items.length ?? 0} stocks ready
        </span>
        {board?.totalFiles ? (
          <>
            <span aria-hidden="true">·</span>
            <span>{board.scannedCount}/{board.totalFiles} cached contracts scanned</span>
          </>
        ) : null}
        {board?.cacheUpdatedAtIso && (
          <>
            <span aria-hidden="true">·</span>
            <span>
              30d composite updated{' '}
              {new Intl.DateTimeFormat('en-GB', {
                timeZone: 'Asia/Kolkata',
                day: '2-digit',
                month: 'short',
                hour: '2-digit',
                minute: '2-digit',
                hour12: false,
              }).format(new Date(board.cacheUpdatedAtIso))}{' '}
              IST
            </span>
          </>
        )}
        {board?.error && (
          <>
            <span aria-hidden="true">·</span>
            <span className="text-red-700 font-sans">{board.error}</span>
          </>
        )}
      </div>

      {/* First-time background scan progress bar */}
      {isScanning && (
        <div className="bg-white border border-slate-200 rounded-lg px-4 py-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-slate-800">
              Building 30-day Composite Volume Profile levels{board?.currentSymbol ? ` · ${board.currentSymbol}` : ''}
            </span>
            <span className="font-mono tabular-nums text-slate-500">
              {scanPct}% · {board?.scannedCount ?? 0}/{board?.totalFiles ?? 0}
            </span>
          </div>
          <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
            <div
              className="h-full bg-slate-900 transition-all duration-200"
              style={{ width: `${scanPct}%` }}
            />
          </div>
        </div>
      )}

      {/* 4-cell KPI strip */}
      <div className="grid grid-cols-2 md:grid-cols-4 bg-white border border-slate-200 rounded-lg divide-y md:divide-y-0 md:divide-x divide-slate-200">
        <div className="px-4 py-3.5">
          <div className="text-xs text-slate-500">Touching Now</div>
          <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-900">
            {board?.counts.touching ?? 0}
          </div>
          <div className="text-[11px] text-slate-500">≤ 0.10% from key zone</div>
        </div>
        <div className="px-4 py-3.5">
          <div className="text-xs text-slate-500">Preparing</div>
          <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-amber-700">
            {board?.counts.preparing ?? 0}
          </div>
          <div className="text-[11px] text-slate-500">0.10% – 0.40% away</div>
        </div>
        <div className="px-4 py-3.5">
          <div className="text-xs text-slate-500">Watch Long / Short</div>
          <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-900">
            <span className="text-emerald-700">{board?.counts.longSetups ?? 0}</span>
            <span className="text-slate-300 mx-1.5">/</span>
            <span className="text-red-700">{board?.counts.shortSetups ?? 0}</span>
          </div>
          <div className="text-[11px] text-slate-500">Near actionable edges</div>
        </div>
        <div className="px-4 py-3.5">
          <div className="text-xs text-slate-500">At Magnet (cPOC)</div>
          <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-indigo-700">
            {board?.counts.atMagnet ?? 0}
          </div>
          <div className="text-[11px] text-slate-500">Take-profit, avoid entries</div>
        </div>
      </div>

      {/* Filters toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1">
          {[
            { id: 'TOUCHING' as const, label: `Touching Now (${board?.counts.touching ?? 0})` },
            { id: 'PREPARING' as const, label: `Touching + Prep (${(board?.counts.touching ?? 0) + (board?.counts.preparing ?? 0)})` },
            { id: 'ALL' as const, label: 'All Stocks' },
          ].map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setRangeFilter(opt.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                rangeFilter === opt.id
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-600 hover:bg-slate-200/70 hover:text-slate-900'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-0.5 bg-white border border-slate-200 rounded-md p-0.5 text-xs">
            {[
              { id: 'ALL' as const, label: 'All' },
              { id: 'CONF' as const, label: 'Conf' },
              { id: 'EDGES' as const, label: 'Floor/Ceil' },
              { id: 'HVN' as const, label: 'HVN' },
              { id: 'LVN' as const, label: 'LVN' },
              { id: 'LONG' as const, label: 'Long' },
              { id: 'SHORT' as const, label: 'Short' },
            ].map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setZoneFilter(opt.id)}
                className={`px-2 py-1 rounded transition-colors cursor-pointer whitespace-nowrap ${
                  zoneFilter === opt.id ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Find stock..."
              className="h-8 pl-8 pr-2.5 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-slate-500 w-36"
            />
          </div>
        </div>
      </div>

      {/* Main 2-Pane Split: Clean Queue (Left) + Actionable Prep Card (Right) */}
      {!board || (board.items.length === 0 && (loading || isScanning)) ? (
        <div className="bg-white border border-slate-200 rounded-lg px-6 py-14 text-center space-y-2">
          <div className="text-sm font-semibold text-slate-900">Preparing your 30-day Zone Playbook...</div>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Scanning cached futures contracts to extract only the key Floor, Ceiling, Magnet, HVN, and LVN levels. Stocks appear automatically as they finish.
          </p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-lg px-6 py-12 text-center space-y-2">
          <div className="text-sm font-semibold text-slate-900">
            No stocks match this view right now
          </div>
          <p className="text-xs text-slate-500">
            Switch to All Stocks or widen your filter above to prepare upcoming alerts.
          </p>
          <button
            type="button"
            onClick={() => {
              setRangeFilter('ALL');
              setZoneFilter('ALL');
              setQuery('');
            }}
            className="mt-2 px-4 py-2 text-xs font-semibold bg-slate-900 text-white rounded-md hover:bg-slate-800 cursor-pointer"
          >
            Show All Stocks
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Left Queue */}
          <section className="lg:col-span-7 bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-2.5 border-b border-slate-200 flex items-baseline justify-between gap-3">
              <div className="flex items-baseline gap-2">
                <h2 className="text-sm font-semibold text-slate-900">Action Queue</h2>
                <span className="text-xs font-mono tabular-nums text-slate-500">{filtered.length}</span>
              </div>
              <span className="text-xs text-slate-500">Select any stock to see exact next steps</span>
            </div>

            <div className="overflow-x-auto max-h-[70vh] overflow-y-auto">
              <table className="w-full text-xs border-collapse min-w-[540px]">
                <thead className="sticky top-0 bg-white z-10">
                  <tr className="border-b border-slate-200 text-slate-500 font-medium">
                    <th className="text-left px-4 py-2.5">Stock</th>
                    <th className="text-right px-3 py-2.5">Price</th>
                    <th className="text-left px-3 py-2.5">Key Zone</th>
                    <th className="text-right px-3 py-2.5">Dist</th>
                    <th className="text-left px-3 py-2.5">Next Step</th>
                    <th className="w-7 px-2 py-2.5" aria-label="Select" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filtered.map((row) => {
                    const isSelected = selectedRow?.token === row.token;
                    const lvl = row.activeLevel;
                    return (
                      <tr
                        key={row.token}
                        onClick={() => setSelectedToken(row.token)}
                        className={`cursor-pointer transition-colors ${
                          isSelected ? 'bg-slate-100' : 'hover:bg-slate-50'
                        }`}
                      >
                        <td className="px-4 py-2.5">
                          <div className="font-mono font-semibold text-slate-900">{row.name}1!</div>
                          <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                            {row.bucket === 'TOUCHING'
                              ? 'Touching'
                              : row.bucket === 'PREPARING'
                                ? 'Preparing'
                                : row.bucket === 'WATCH'
                                  ? 'On watch'
                                  : 'Away'}
                            {lvl.latestSessionTouches > 0 ? ` · ${lvl.latestSessionTouches}× hit` : ''}
                          </div>
                        </td>

                        <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                          <div className="font-semibold text-slate-900 inline-flex items-center justify-end gap-0.5">
                            ₹{fmtPrice(row.refPrice)}
                            {lvl.side === 'ABOVE' && <ArrowUp className="w-3 h-3 text-slate-400" />}
                            {lvl.side === 'BELOW' && <ArrowDown className="w-3 h-3 text-slate-400" />}
                          </div>
                          <div
                            className={`text-[11px] ${
                              row.isLiveTick
                                ? row.moveFromPrevClosePct >= 0
                                  ? 'text-emerald-700'
                                  : 'text-red-700'
                                : 'text-slate-400'
                            }`}
                          >
                            {row.isLiveTick
                              ? `${row.moveFromPrevClosePct >= 0 ? '+' : ''}${row.moveFromPrevClosePct.toFixed(2)}%`
                              : row.latestSessionDate.slice(5)}
                          </div>
                        </td>

                        <td className="px-3 py-2.5">
                          <div className="flex items-baseline gap-1.5">
                            <span className={`font-semibold ${kindTextClass(lvl.kind)}`}>
                              {lvl.label}
                            </span>
                            <span className="font-mono tabular-nums text-slate-900">
                              ₹{fmtPrice(lvl.price)}
                            </span>
                          </div>
                          {lvl.confluenceLabels && lvl.confluenceLabels.length > 0 && (
                            <div className="text-[11px] text-slate-500 truncate max-w-[160px]">
                              {lvl.confluenceLabels.join(' + ')}
                            </div>
                          )}
                        </td>

                        <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                          <div className="font-medium text-slate-900">
                            {lvl.absDistancePct.toFixed(2)}%
                          </div>
                          {lvl.histSamples > 0 && lvl.histRejectPct !== null && (
                            <div className="text-[11px] text-slate-500">
                              {lvl.histRejectPct.toFixed(0)}% held
                            </div>
                          )}
                        </td>

                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span className={`font-semibold ${actionTextClass(row.plan.actionCode)}`}>
                            {row.plan.actionLabel}
                          </span>
                        </td>

                        <td className="px-2 py-2.5 text-right text-slate-400">
                          <ChevronRight className={`w-4 h-4 inline-block ${isSelected ? 'text-slate-900' : ''}`} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* Right Prep Card */}
          <div className="lg:col-span-5">
            {selectedRow && (
              <PrepPanel row={selectedRow} onOpenChart={onOpenChart} onPaperBuy={onPaperBuy} />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
