import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronRight, Search } from 'lucide-react';
import type { RadarCloudStatus, RadarNearestLevel, RadarSnapshot, RadarStockRow } from '../types.ts';

interface RadarDashboardProps {
  radar: RadarSnapshot | null;
  onSelectStock: (exchange: string, token: string) => void;
  onRadarAction: (action: 'start' | 'pause' | 'rebuild') => void;
  actionPending: boolean;
  cloudStatus: RadarCloudStatus;
  onSignInCloud: () => void;
  onSignOutCloud: () => void;
  onSyncCloudNow: () => void;
}

type LevelFilter = 'ALL' | 'NPOC' | 'CONFLUENCE' | 'PD' | 'TOUCHED';

const THRESHOLD_OPTIONS = [0.25, 0.5, 0.75, 1.5] as const;

function fmtPrice(n: number): string {
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtEta(sec: number | null): string {
  if (sec === null || sec <= 0) return 'finishing';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function pickFilteredLevel(row: RadarStockRow, filter: LevelFilter): RadarNearestLevel | null {
  switch (filter) {
    case 'NPOC':
      return row.nearestNpoc;
    case 'CONFLUENCE':
      return row.nearestConfluence;
    case 'PD':
      return row.nearestPd;
    case 'TOUCHED':
    case 'ALL':
    default:
      return row.nearestLevel;
  }
}

function levelColorClass(kind?: RadarNearestLevel['kind']): string {
  switch (kind) {
    case 'NPOC':
      return 'text-amber-700';
    case 'CONFLUENCE':
      return 'text-cyan-800';
    case 'PD_VAH':
      return 'text-red-700';
    case 'PD_POC':
      return 'text-amber-700';
    case 'PD_VAL':
      return 'text-emerald-700';
    default:
      return 'text-slate-700';
  }
}

function proximityBarClass(pct: number, touched: boolean): string {
  if (touched || pct <= 0.05) return 'bg-cyan-600';
  if (pct <= 0.35) return 'bg-amber-500';
  return 'bg-slate-400';
}

function formatContext(lvl: RadarNearestLevel): string {
  if (lvl.kind === 'CONFLUENCE') {
    return lvl.zoneLabels && lvl.zoneLabels.length > 0
      ? lvl.zoneLabels.slice(0, 2).join(' + ')
      : `${lvl.confluenceCount ?? 2} stacked levels`;
  }
  if (lvl.kind === 'NPOC') {
    const parts: string[] = [];
    if (lvl.originDate) parts.push(lvl.originDate.slice(5));
    if (lvl.sessionsAge !== undefined) parts.push(`${lvl.sessionsAge}d`);
    if (lvl.gapCount && lvl.gapCount > 0) parts.push(`${lvl.gapCount} gap`);
    return parts.join(' · ') || 'Unvisited POC';
  }
  return lvl.originDate ? `Prev Day (${lvl.originDate.slice(5)})` : 'Prior Session';
}

function LaneTable({
  title,
  subtitle,
  rows,
  accentClass,
  maxThreshold,
  onSelectStock,
}: {
  title: string;
  subtitle: string;
  rows: Array<{ row: RadarStockRow; level: RadarNearestLevel }>;
  accentClass: string;
  maxThreshold: number;
  onSelectStock: (exchange: string, token: string) => void;
}) {
  if (rows.length === 0) return null;

  return (
    <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
      <div className="px-4 py-2.5 border-b border-slate-200 flex items-baseline justify-between gap-3">
        <div className="flex items-baseline gap-2.5 min-w-0">
          <h2 className={`text-sm font-semibold ${accentClass}`}>{title}</h2>
          <span className="text-xs font-mono tabular-nums text-slate-500">{rows.length}</span>
        </div>
        <span className="text-xs text-slate-500 truncate">{subtitle}</span>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-xs border-collapse min-w-[680px]">
          <thead>
            <tr className="border-b border-slate-100 text-slate-500 font-medium">
              <th className="text-left px-4 py-2">Stock</th>
              <th className="text-right px-4 py-2">{rows[0]?.row.isLiveTick ? 'Live LTP' : 'Close / LTP'}</th>
              <th className="text-left px-4 py-2">Key Level</th>
              <th className="text-right px-4 py-2">Distance</th>
              <th className="text-left px-4 py-2">Context</th>
              <th className="text-left px-4 py-2 w-32">Closeness</th>
              <th className="w-8 px-2 py-2" aria-label="Open chart" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map(({ row, level }) => {
              const closeness = Math.max(
                4,
                Math.min(100, Math.round((1 - Math.min(level.absDistancePct, maxThreshold) / maxThreshold) * 100)),
              );
              const isApproachingUp = level.direction === 'ABOVE_PRICE';
              const isApproachingDown = level.direction === 'BELOW_PRICE';

              return (
                <tr
                  key={row.token}
                  onClick={() => onSelectStock(row.exch_seg, row.token)}
                  className="hover:bg-slate-50 cursor-pointer transition-colors"
                >
                  <td className="px-4 py-2.5" title={`Angel One front-month feed: ${row.symbol}`}>
                    <div className="flex items-baseline gap-2">
                      <span className="font-semibold text-slate-900 font-mono">{row.name}1!</span>
                      <span className="text-[11px] font-mono text-slate-400">
                        {row.expiry ? `roll ${row.expiry.slice(0, 5)}` : ''}
                      </span>
                    </div>
                    {row.touchedToday && (
                      <div className="text-[11px] font-medium text-cyan-800 truncate max-w-[180px]">
                        Touched: {row.touchedLevelLabels.join(', ')}
                      </div>
                    )}
                  </td>

                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                    <div className="font-semibold text-slate-900 inline-flex items-center justify-end gap-1">
                      <span>₹{fmtPrice(row.refPrice)}</span>
                      {isApproachingUp && (
                        <ArrowUp className="w-3 h-3 text-slate-400" aria-label="Level above price" />
                      )}
                      {isApproachingDown && (
                        <ArrowDown className="w-3 h-3 text-slate-400" aria-label="Level below price" />
                      )}
                    </div>
                    {row.isLiveTick ? (
                      <div
                        className={`text-[11px] ${
                          row.moveFromPrevClosePct >= 0 ? 'text-emerald-700' : 'text-red-700'
                        }`}
                      >
                        {row.moveFromPrevClosePct >= 0 ? '+' : ''}
                        {row.moveFromPrevClosePct.toFixed(2)}%
                      </div>
                    ) : (
                      <div className="text-[11px] text-slate-400">
                        {row.latestSessionDate.slice(5)} close
                      </div>
                    )}
                  </td>

                  <td className="px-4 py-2.5 font-mono tabular-nums">
                    <span className={`font-semibold font-sans ${levelColorClass(level.kind)}`}>
                      {level.label}
                    </span>{' '}
                    <span className="text-slate-900 font-medium">₹{fmtPrice(level.price)}</span>
                  </td>

                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                    <div className="font-semibold text-slate-900">
                      {level.absDistancePct.toFixed(2)}%
                    </div>
                    <div className="text-[11px] text-slate-500">
                      {level.distanceRs >= 0 ? '+' : ''}
                      {level.distanceRs.toFixed(2)}
                    </div>
                  </td>

                  <td className="px-4 py-2.5 text-slate-600 font-mono tabular-nums">
                    {formatContext(level)}
                  </td>

                  <td className="px-4 py-2.5">
                    <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full ${proximityBarClass(level.absDistancePct, row.touchedToday)}`}
                        style={{ width: `${row.touchedToday ? 100 : closeness}%` }}
                      />
                    </div>
                  </td>

                  <td className="px-2 py-2.5 text-right text-slate-400">
                    <ChevronRight className="w-4 h-4 inline-block" />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function RadarDashboard({
  radar,
  onSelectStock,
  cloudStatus,
  onSignInCloud,
  onSignOutCloud,
  onSyncCloudNow,
}: RadarDashboardProps) {
  const [filter, setFilter] = useState<LevelFilter>('ALL');
  const [maxThreshold, setMaxThreshold] = useState<number>(0.75);
  const [query, setQuery] = useState('');
  const [showAway, setShowAway] = useState(false);
  const [showStale, setShowStale] = useState(false);

  const grouped = useMemo(() => {
    const items = radar?.items ?? [];
    const q = query.trim().toUpperCase().replace(/1!$/, '');

    const touching: Array<{ row: RadarStockRow; level: RadarNearestLevel }> = [];
    const approaching: Array<{ row: RadarStockRow; level: RadarNearestLevel }> = [];
    const near: Array<{ row: RadarStockRow; level: RadarNearestLevel }> = [];
    const away: Array<{ row: RadarStockRow; level: RadarNearestLevel }> = [];
    const stale: Array<{ row: RadarStockRow; level: RadarNearestLevel }> = [];

    for (const row of items) {
      if (q && !row.name.toUpperCase().includes(q) && !row.symbol.toUpperCase().includes(q)) {
        continue;
      }

      const level = pickFilteredLevel(row, filter);
      if (!level) continue;

      if (row.isStale) {
        stale.push({ row, level });
        continue;
      }

      if (filter === 'TOUCHED' && !row.touchedToday) {
        continue;
      }

      if (filter === 'TOUCHED' || row.touchedToday || level.absDistancePct <= 0.05) {
        touching.push({ row, level });
      } else if (level.absDistancePct <= Math.min(0.35, maxThreshold)) {
        approaching.push({ row, level });
      } else if (level.absDistancePct <= maxThreshold) {
        near.push({ row, level });
      } else {
        away.push({ row, level });
      }
    }

    const byDist = (
      a: { row: RadarStockRow; level: RadarNearestLevel },
      b: { row: RadarStockRow; level: RadarNearestLevel },
    ) => {
      if (a.row.touchedToday !== b.row.touchedToday) return a.row.touchedToday ? -1 : 1;
      return a.level.absDistancePct - b.level.absDistancePct;
    };

    touching.sort(byDist);
    approaching.sort(byDist);
    near.sort(byDist);
    away.sort(byDist);
    stale.sort((a, b) => a.row.name.localeCompare(b.row.name));

    return { touching, approaching, near, away, stale };
  }, [radar, filter, maxThreshold, query]);

  const progress = radar?.progress;
  const indexPct =
    progress && progress.universeCount > 0
      ? Math.min(100, Math.round((progress.indexedCount / progress.universeCount) * 100))
      : 0;
  const lastSavedAgoSec = progress?.lastSavedAtIso
    ? Math.max(0, Math.round((Date.now() - Date.parse(progress.lastSavedAtIso)) / 1000))
    : null;

  return (
    <div className="space-y-5">
      {/* Header row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg sm:text-xl font-semibold tracking-tight text-slate-900">
            Futures Proximity Radar
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Front-month continuous NSE stock futures (<span className="font-mono">SYMBOL1!</span>) nearing Naked POCs, Confluence Zones, or Prior Day levels. Click any row to open its full chart.
          </p>
        </div>
      </div>

      {/* Compact live telemetry & status strip */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs font-mono tabular-nums text-slate-600">
        <span className="font-semibold text-slate-900">
          {progress?.indexedCount ?? 0}/{progress?.universeCount ?? 0} futures indexed
        </span>
        {radar?.expectedPrevDay && (
          <>
            <span aria-hidden="true">·</span>
            <span
              className={
                (radar.staleCount ?? 0) === 0 && (radar.verifiedCount ?? 0) > 0
                  ? 'text-emerald-700 font-semibold'
                  : 'text-amber-700 font-semibold'
              }
            >
              {radar.verifiedCount ?? 0} verified for {radar.expectedPrevDay.slice(5)}
              {(radar.staleCount ?? 0) > 0 ? ` (${radar.staleCount} refreshing)` : ''}
            </span>
          </>
        )}
        <span aria-hidden="true">·</span>
        <span className={radar?.marketOpen ? 'text-emerald-700 font-sans font-semibold' : 'text-slate-600 font-sans font-medium'}>
          {radar?.marketOpen
            ? radar.wsState === 'CONNECTED'
              ? `WebSocket V2 Live (${radar.subscribedTokensCount} tokens)`
              : `Live (${radar.wsState})`
            : 'Market Closed · Ranked by last close (WS arms 09:14 IST)'}
        </span>
        {radar && radar.totalTicksToday > 0 && (
          <>
            <span aria-hidden="true">·</span>
            <span>{radar.totalTicksToday.toLocaleString('en-IN')} ticks today</span>
          </>
        )}
        {radar?.istTime && (
          <>
            <span aria-hidden="true">·</span>
            <span>{radar.istTime} IST</span>
          </>
        )}
      </div>

      {/* Compact Firestore cloud persistence bar */}
      <div className="bg-white border border-slate-200 rounded-lg px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
        {!cloudStatus.authReady ? (
          <span className="text-slate-500">Checking cloud backup...</span>
        ) : !cloudStatus.signedIn ? (
          <>
            <span className="text-slate-600">
              Sign in with Google to save the compact Radar index permanently in Firestore (survives restarts &amp; syncs across laptop/phone).
            </span>
            <button
              type="button"
              onClick={onSignInCloud}
              className="px-3 py-1 text-xs font-semibold bg-slate-900 text-white rounded-md hover:bg-slate-800 cursor-pointer whitespace-nowrap"
            >
              Sign in &amp; Save to Cloud
            </button>
          </>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-slate-700 font-mono tabular-nums">
              <span className="font-sans font-medium text-slate-900">
                {cloudStatus.syncState === 'hydrating'
                  ? 'Restoring Radar from Firestore...'
                  : cloudStatus.syncState === 'syncing'
                    ? 'Saving new levels to Firestore...'
                    : cloudStatus.syncState === 'error'
                      ? 'Cloud sync issue'
                      : 'Cloud backup active'}
              </span>
              {cloudStatus.cloudCount !== null && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{cloudStatus.cloudCount} stocks stored</span>
                </>
              )}
              {cloudStatus.lastSyncedIst && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-slate-500">synced {cloudStatus.lastSyncedIst}</span>
                </>
              )}
              {cloudStatus.error && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-sans text-red-700">{cloudStatus.error}</span>
                </>
              )}
            </div>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={onSyncCloudNow}
                disabled={cloudStatus.syncState === 'syncing' || cloudStatus.syncState === 'hydrating'}
                className="text-xs font-medium text-slate-800 hover:underline disabled:opacity-40 cursor-pointer whitespace-nowrap"
              >
                Backup Now
              </button>
              <button
                type="button"
                onClick={onSignOutCloud}
                className="text-xs text-slate-500 hover:text-slate-800 cursor-pointer whitespace-nowrap"
              >
                Sign out
              </button>
            </div>
          </>
        )}
      </div>

      {/* Subtle one-time indexing progress bar (auto-hides once Ready!) */}
      {progress && (progress.state === 'indexing' || progress.state === 'paused') && (
        <div className="bg-white border border-slate-200 rounded-lg px-4 py-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="text-slate-800 font-medium">
              {progress.state === 'indexing'
                ? `Building initial 30-session level index${progress.currentSymbol ? ` · ${progress.currentSymbol}` : ''}`
                : 'Background indexing paused (already-indexed stocks remain live below)'}
            </div>
            <div className="font-mono tabular-nums text-slate-500">
              {indexPct}% · {progress.indexedCount}/{progress.universeCount}
              {progress.state === 'indexing' && progress.etaSec !== null && ` · ~${fmtEta(progress.etaSec)} left`}
            </div>
          </div>
          <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
            <div
              className="h-full bg-slate-900 rounded-full transition-all duration-300"
              style={{ width: `${indexPct}%` }}
            />
          </div>
          <div className="text-[11px] text-slate-500 flex flex-wrap items-center justify-between gap-2">
            <span>Saved automatically after every stock. Future restarts resume from cache instantly.</span>
            {progress.lastSavedSymbol && lastSavedAgoSec !== null && (
              <span className="font-mono tabular-nums text-slate-600">
                Last saved {progress.lastSavedSymbol} · {lastSavedAgoSec < 60 ? `${lastSavedAgoSec}s ago` : `${Math.floor(lastSavedAgoSec / 60)}m ago`}
              </span>
            )}
          </div>
        </div>
      )}

      {progress?.lastError && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-2 text-xs text-amber-900">
          Last indexing note: <span className="font-mono">{progress.lastError}</span>
        </div>
      )}

      {/* Single-glance 4-KPI strip */}
      <div className="grid grid-cols-2 md:grid-cols-4 bg-white border border-slate-200 rounded-lg divide-y md:divide-y-0 md:divide-x divide-slate-200">
        <div className="px-4 py-3.5">
          <div className="text-xs text-slate-500">Touching / At Level</div>
          <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-cyan-800">
            {grouped.touching.length}
          </div>
          <div className="text-[11px] text-slate-500">≤ 0.05% or touched today</div>
        </div>

        <div className="px-4 py-3.5">
          <div className="text-xs text-slate-500">Approaching</div>
          <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-amber-700">
            {grouped.approaching.length}
          </div>
          <div className="text-[11px] text-slate-500">0.05% – 0.35% away</div>
        </div>

        <div className="px-4 py-3.5">
          <div className="text-xs text-slate-500">On Radar</div>
          <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-900">
            {grouped.near.length}
          </div>
          <div className="text-[11px] text-slate-500">Up to {maxThreshold.toFixed(2)}% away</div>
        </div>

        <div className="px-4 py-3.5">
          <div className="text-xs text-slate-500">Away from Levels</div>
          <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-500">
            {grouped.away.length}
          </div>
          <div className="text-[11px] text-slate-500">Beyond {maxThreshold.toFixed(2)}% threshold</div>
        </div>
      </div>

      {/* Filter toolbar (single row) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1">
          {[
            { id: 'ALL' as const, label: 'All Levels' },
            { id: 'NPOC' as const, label: 'nPOC Only' },
            { id: 'CONFLUENCE' as const, label: 'Confluence' },
            { id: 'PD' as const, label: 'PD Levels' },
            { id: 'TOUCHED' as const, label: `Touched Today (${radar?.counts.touchedToday ?? 0})` },
          ].map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setFilter(opt.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                filter === opt.id
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-600 hover:bg-slate-200/70 hover:text-slate-900'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-0.5 bg-white border border-slate-200 rounded-md p-0.5 text-xs font-mono tabular-nums">
            {THRESHOLD_OPTIONS.map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setMaxThreshold(t)}
                className={`px-2 py-1 rounded transition-colors cursor-pointer whitespace-nowrap ${
                  maxThreshold === t ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {t.toFixed(2)}%
              </button>
            ))}
          </div>

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter symbol..."
              className="h-8 pl-8 pr-2.5 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-slate-500 w-36"
            />
          </div>
        </div>
      </div>

      {/* Empty states */}
      {(!radar || radar.items.length === 0) ? (
        <div className="bg-white border border-slate-200 rounded-lg px-6 py-12 text-center space-y-2">
          <h2 className="text-sm font-semibold text-slate-900">
            {progress?.state === 'waiting_auth'
              ? 'Angel One credentials required to index futures universe'
              : 'Preparing real-time 220-stock Volume Profile Radar...'}
          </h2>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Each stock appears here automatically as its 30-session Naked POC and Prior Day levels finish caching.
          </p>
        </div>
      ) : grouped.touching.length === 0 && grouped.approaching.length === 0 && grouped.near.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-lg px-6 py-10 text-center space-y-1">
          <div className="text-sm font-semibold text-slate-900">
            No stocks match this filter within {maxThreshold.toFixed(2)}%
          </div>
          <p className="text-xs text-slate-500">
            Widen the % distance toggle above or switch to All Levels.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          <LaneTable
            title="Touching / At Level"
            subtitle="≤ 0.05% away or wick-touched today"
            rows={grouped.touching}
            accentClass="text-cyan-800"
            maxThreshold={maxThreshold}
            onSelectStock={onSelectStock}
          />
          <LaneTable
            title="Approaching"
            subtitle="0.05% – 0.35% away"
            rows={grouped.approaching}
            accentClass="text-amber-700"
            maxThreshold={maxThreshold}
            onSelectStock={onSelectStock}
          />
          <LaneTable
            title="On Radar"
            subtitle={`0.35% – ${maxThreshold.toFixed(2)}% away`}
            rows={grouped.near}
            accentClass="text-slate-900"
            maxThreshold={maxThreshold}
            onSelectStock={onSelectStock}
          />
        </div>
      )}

      {/* Collapsed "Away" drawer so 200 distant stocks never add clutter */}
      {grouped.away.length > 0 && (
        <div className="space-y-3">
          <button
            type="button"
            onClick={() => setShowAway((v) => !v)}
            className="w-full px-4 py-2.5 text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 flex items-center justify-between cursor-pointer"
          >
            <span>
              {showAway ? 'Hide' : 'Show'} {grouped.away.length} stocks farther than {maxThreshold.toFixed(2)}% from key levels
            </span>
            <span className="font-mono text-slate-400">{showAway ? '−' : '+'}</span>
          </button>

          {showAway && (
            <LaneTable
              title="Farther from Levels"
              subtitle={`Sorted closest first (beyond ${maxThreshold.toFixed(2)}%)`}
              rows={grouped.away}
              accentClass="text-slate-600"
              maxThreshold={Math.max(maxThreshold, 2)}
              onSelectStock={onSelectStock}
            />
          )}
        </div>
      )}

      {/* Collapsed drawer for any rows waiting on fresh prior-day levels so stale values never pollute alerts */}
      {grouped.stale.length > 0 && (
        <div className="space-y-3">
          <button
            type="button"
            onClick={() => setShowStale((v) => !v)}
            className="w-full px-4 py-2.5 text-xs font-medium text-amber-800 bg-amber-50/70 border border-amber-200 rounded-lg hover:bg-amber-50 flex items-center justify-between cursor-pointer"
          >
            <span>
              {showStale ? 'Hide' : 'Show'} {grouped.stale.length} refreshing stocks held out of alerts until {radar?.expectedPrevDay?.slice(5) || 'latest'} levels load
            </span>
            <span className="font-mono text-amber-600">{showStale ? '−' : '+'}</span>
          </button>

          {showStale && (
            <LaneTable
              title="Refreshing Prior-Day Levels"
              subtitle="Excluded from Touching/Approaching until verified"
              rows={grouped.stale}
              accentClass="text-amber-800"
              maxThreshold={Math.max(maxThreshold, 2)}
              onSelectStock={onSelectStock}
            />
          )}
        </div>
      )}
    </div>
  );
}
