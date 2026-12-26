import { useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { UnifiedOverviewChart } from './UnifiedOverviewChart.tsx';
import type { LiveEngineSnapshot, NakedPocScanResponse } from '../types.ts';

interface OverviewDashboardProps {
  data: NakedPocScanResponse;
  liveSnapshot?: LiveEngineSnapshot | null;
  scanning: boolean;
  onRescan: () => void;
  lastSyncedIst: string | null;
}

type BottomTab = 'active' | 'confluence' | 'touches' | 'sessions' | 'engine';

interface LadderItem {
  id: string;
  label: string;
  sublabel: string;
  price: number;
  distance: number;
  distancePct: number;
  kind: 'CURRENT' | 'NPOC' | 'PD_VAH' | 'PD_POC' | 'PD_VAL' | 'VAH' | 'POC' | 'VAL';
}

function fmtPrice(n: number): string {
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtVol(v: number): string {
  return Math.round(v).toLocaleString('en-IN');
}

function formatMarketPhase(phase?: LiveEngineSnapshot['marketPhase']): string {
  switch (phase) {
    case 'LIVE':
      return 'Market Open (Live)';
    case 'PRE_OPEN':
      return 'Pre-Open (09:00–09:15)';
    case 'POST_CLOSE':
      return 'Post-Close';
    case 'CLOSED_WEEKEND':
      return 'Closed (Weekend)';
    case 'CLOSED_OVERNIGHT':
      return 'Closed (Overnight)';
    default:
      return 'Checking';
  }
}

function formatFeedMode(mode?: LiveEngineSnapshot['feedMode'], wsState?: LiveEngineSnapshot['wsState']): { label: string; color: string } {
  if (mode === 'WEBSOCKET') {
    if (wsState === 'CONNECTED') return { label: 'WebSocket V2 Live', color: 'text-emerald-700' };
    return { label: 'WebSocket Connecting', color: 'text-slate-700' };
  }
  if (mode === 'REST_FALLBACK') {
    return { label: 'REST Fallback', color: 'text-amber-700' };
  }
  return { label: 'Feed Paused (Closed)', color: 'text-slate-500' };
}

function formatEngineHealth(health?: LiveEngineSnapshot['health']): { label: string; color: string } {
  switch (health) {
    case 'LIVE_SYNCED':
      return { label: 'Auto-Syncing Live', color: 'text-emerald-700' };
    case 'READY_IDLE':
      return { label: 'Armed & Ready', color: 'text-slate-900' };
    case 'STALE':
      return { label: 'Feed Stale (>4m lag)', color: 'text-amber-700' };
    case 'DEGRADED':
      return { label: 'Retrying after error', color: 'text-red-700' };
    case 'HOLIDAY_OR_NO_DATA':
      return { label: 'Holiday / No trades', color: 'text-amber-700' };
    case 'CREDENTIALS_MISSING':
      return { label: 'Secrets required', color: 'text-amber-700' };
    default:
      return { label: 'Starting up', color: 'text-slate-600' };
  }
}

export function OverviewDashboard({
  data,
  liveSnapshot,
  scanning,
  onRescan,
  lastSyncedIst,
}: OverviewDashboardProps) {
  const [bottomTab, setBottomTab] = useState<BottomTab>('active');
  const { scan, fetchMeta, instrument } = data;
  const close = scan.latestSessionClose;

  // Build strict price-sorted vertical ladder around latest close
  const ladder = useMemo<LadderItem[]>(() => {
    const items: LadderItem[] = [];
    const add = (
      id: string,
      label: string,
      sublabel: string,
      price: number,
      kind: LadderItem['kind'],
    ) => {
      const distance = price - close;
      const distancePct = close > 0 ? (distance / close) * 100 : 0;
      items.push({ id, label, sublabel, price, distance, distancePct, kind });
    };

    add('current', 'Last Close', scan.latestSessionDate, close, 'CURRENT');
    add('today-vah', 'Session VAH', scan.latestSessionDate, scan.latestProfileSummary.vah, 'VAH');
    add('today-poc', 'Session POC', scan.latestSessionDate, scan.latestProfileSummary.poc, 'POC');
    add('today-val', 'Session VAL', scan.latestSessionDate, scan.latestProfileSummary.val, 'VAL');

    if (scan.previousDayVah !== null && scan.previousDayDate) {
      add('pd-vah', 'PD-VAH', scan.previousDayDate, scan.previousDayVah, 'PD_VAH');
    }
    if (scan.previousDayPoc !== null && scan.previousDayDate) {
      add('pd-poc', 'PD-POC', scan.previousDayDate, scan.previousDayPoc, 'PD_POC');
    }
    if (scan.previousDayVal !== null && scan.previousDayDate) {
      add('pd-val', 'PD-VAL', scan.previousDayDate, scan.previousDayVal, 'PD_VAL');
    }

    for (const p of scan.activeNakedPocs) {
      add(
        p.id,
        'Active nPOC',
        `${p.originDate} · ${p.sessionsAge}d${p.gapThroughEvents.length > 0 ? ` · ${p.gapThroughEvents.length} gap` : ''}`,
        p.poc,
        'NPOC',
      );
    }

    return items.sort((a, b) => b.price - a.price);
  }, [scan, close]);

  const nearestAbove = useMemo(
    () =>
      scan.activeNakedPocs
        .filter((p) => p.poc > close)
        .sort((a, b) => a.poc - b.poc)[0] || null,
    [scan.activeNakedPocs, close],
  );

  const nearestBelow = useMemo(
    () =>
      scan.activeNakedPocs
        .filter((p) => p.poc < close)
        .sort((a, b) => b.poc - a.poc)[0] || null,
    [scan.activeNakedPocs, close],
  );

  const latestSessionTouches = useMemo(
    () =>
      scan.mitigatedPocs.filter(
        (p) => p.firstTouchEvent && p.firstTouchEvent.date === scan.latestSessionDate,
      ),
    [scan.mitigatedPocs, scan.latestSessionDate],
  );

  const kindColor = (kind: LadderItem['kind']) => {
    switch (kind) {
      case 'CURRENT':
        return 'bg-slate-900 text-white';
      case 'NPOC':
        return 'text-amber-800 bg-amber-50/70';
      case 'VAH':
      case 'PD_VAH':
        return 'text-red-700';
      case 'POC':
      case 'PD_POC':
        return 'text-amber-700';
      case 'VAL':
      case 'PD_VAL':
        return 'text-emerald-700';
    }
  };

  const healthMeta = formatEngineHealth(liveSnapshot?.health);
  const feedMeta = formatFeedMode(liveSnapshot?.feedMode, liveSnapshot?.wsState);

  return (
    <div className="space-y-5">
      {/* Compact contract & automated engine status strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-slate-600 font-mono tabular-nums">
          <span className="font-semibold text-slate-900">{instrument.symbol}</span>
          <span aria-hidden="true">·</span>
          <span>{instrument.exch_seg} Token {instrument.token}</span>
          <span aria-hidden="true">·</span>
          <span>Lot {instrument.lotsize}</span>
          <span aria-hidden="true">·</span>
          <span>Tick ₹{instrument.tickSize.toFixed(2)}</span>
          {liveSnapshot && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-sans text-slate-700 font-medium">
                {formatMarketPhase(liveSnapshot.marketPhase)}
              </span>
              <span aria-hidden="true">·</span>
              <span className={`font-sans font-semibold ${feedMeta.color}`}>
                {feedMeta.label}
              </span>
              <span aria-hidden="true">·</span>
              <span className={`font-sans font-semibold ${healthMeta.color}`}>
                {healthMeta.label}
              </span>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
          {liveSnapshot?.cacheStats && liveSnapshot.cacheStats.cachedSessionsCount > 0 && (
            <span className="font-mono tabular-nums text-slate-600">
              Cache {liveSnapshot.cacheStats.cachedSessionsCount}d ({liveSnapshot.cacheStats.fetchedSessionsThisBoot} fetched)
            </span>
          )}
          {liveSnapshot?.lastTickIst && (
            <span className="font-mono tabular-nums text-slate-600">
              Tick {liveSnapshot.lastTickIst} ({liveSnapshot.ticksReceivedToday.toLocaleString('en-IN')})
            </span>
          )}
          {lastSyncedIst && <span className="font-mono tabular-nums">Synced {lastSyncedIst} IST</span>}
          {liveSnapshot?.nextSyncInSec !== null &&
            liveSnapshot?.nextSyncInSec !== undefined &&
            liveSnapshot.feedMode !== 'WEBSOCKET' && (
              <span className="font-mono tabular-nums text-slate-500">
                Next check {liveSnapshot.nextSyncInSec}s
              </span>
            )}
          <button
            type="button"
            onClick={onRescan}
            disabled={scanning}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white border border-slate-300 text-slate-800 rounded-md hover:bg-slate-50 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`} />
            {scanning ? 'Syncing...' : 'Reconcile Now'}
          </button>
        </div>
      </div>

      {liveSnapshot?.lastError && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-2.5 text-xs text-amber-900">
          Auto-sync warning: <span className="font-mono">{liveSnapshot.lastError}</span> (showing last verified snapshot while retrying automatically).
        </div>
      )}

      {/* Single-glance 5-KPI strip */}
      <div className="grid grid-cols-2 md:grid-cols-5 bg-white border border-slate-200 rounded-lg divide-y md:divide-y-0 md:divide-x divide-slate-200">
        <div className="px-4 py-3.5">
          <div className="text-xs text-slate-500">
            {liveSnapshot?.marketPhase === 'LIVE' && liveSnapshot.liveLtp !== null
              ? `Live LTP (${scan.latestSessionDate})`
              : `Latest Close (${scan.latestSessionDate})`}
          </div>
          <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-slate-900">
            ₹{fmtPrice(
              liveSnapshot?.marketPhase === 'LIVE' && liveSnapshot.liveLtp !== null
                ? liveSnapshot.liveLtp
                : close,
            )}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-500">
            {fmtPrice(scan.latestSessionLow)} – {fmtPrice(scan.latestSessionHigh)}
          </div>
        </div>

        <div className="px-4 py-3.5">
          <div className="text-xs text-slate-500">Active Naked POCs</div>
          <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-amber-700">
            {scan.activeNakedPocs.length}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-500">
            {scan.priorSessionsCount} prior sessions
          </div>
        </div>

        <div className="px-4 py-3.5">
          <div className="text-xs text-slate-500">Nearest nPOC Above</div>
          <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-slate-900">
            {nearestAbove ? `₹${fmtPrice(nearestAbove.poc)}` : 'None'}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-500">
            {nearestAbove
              ? `+${nearestAbove.distanceFromClose.toFixed(2)} (+${nearestAbove.distancePct.toFixed(2)}%)`
              : 'No active overhead nPOC'}
          </div>
        </div>

        <div className="px-4 py-3.5">
          <div className="text-xs text-slate-500">Nearest nPOC Below</div>
          <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-slate-900">
            {nearestBelow ? `₹${fmtPrice(nearestBelow.poc)}` : 'None'}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-500">
            {nearestBelow
              ? `${nearestBelow.distanceFromClose.toFixed(2)} (${nearestBelow.distancePct.toFixed(2)}%)`
              : 'No active support nPOC'}
          </div>
        </div>

        <div className="px-4 py-3.5 col-span-2 md:col-span-1">
          <div className="text-xs text-slate-500">Data & Cache</div>
          <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-emerald-700">
            {fmtVol(fetchMeta.totalValidBars)} bars
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-500">
            {liveSnapshot?.cacheStats
              ? `${liveSnapshot.cacheStats.cachedSessionsCount} cached · ${liveSnapshot.cacheStats.fetchedSessionsThisBoot} fetched`
              : `${fetchMeta.droppedInvalidCount} bad · ${fetchMeta.droppedDuplicateCount} dup`}
          </div>
        </div>
      </div>

      {/* Primary Split: Interactive Chart + Vertical Price Ladder */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
        <div className="xl:col-span-8">
          <UnifiedOverviewChart data={data} />
        </div>

        <div className="xl:col-span-4 space-y-5">
          {/* Vertical Level Ladder */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-100 flex items-baseline justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">Price Level Ladder</h3>
              <span className="text-xs text-slate-500">Sorted high to low</span>
            </div>
            <div className="divide-y divide-slate-100 max-h-[340px] overflow-y-auto">
              {ladder.map((item) => (
                <div
                  key={item.id}
                  className={`px-4 py-2.5 flex items-center justify-between gap-3 text-xs ${kindColor(item.kind)}`}
                >
                  <div className="min-w-0">
                    <div className="font-medium truncate">{item.label}</div>
                    <div
                      className={`text-[11px] font-mono tabular-nums truncate ${
                        item.kind === 'CURRENT' ? 'text-slate-300' : 'text-slate-500'
                      }`}
                    >
                      {item.sublabel}
                    </div>
                  </div>
                  <div className="text-right font-mono tabular-nums shrink-0">
                    <div className="font-semibold">₹{fmtPrice(item.price)}</div>
                    <div
                      className={`text-[11px] ${
                        item.kind === 'CURRENT' ? 'text-slate-300' : 'text-slate-500'
                      }`}
                    >
                      {item.kind === 'CURRENT'
                        ? 'Reference'
                        : `${item.distance >= 0 ? '+' : ''}${item.distance.toFixed(2)} (${item.distancePct >= 0 ? '+' : ''}${item.distancePct.toFixed(2)}%)`}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Latest Session Touch Events */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-100 flex items-baseline justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">Latest Session Touches</h3>
              <span className="text-xs text-slate-500 font-mono tabular-nums">
                {scan.latestSessionDate}
              </span>
            </div>
            {latestSessionTouches.length === 0 ? (
              <div className="px-4 py-5 text-xs text-slate-500">
                No prior Naked POC was touched during {scan.latestSessionDate}.
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {latestSessionTouches.map((p) => {
                  const ev = p.firstTouchEvent!;
                  return (
                    <div key={p.id} className="px-4 py-3 space-y-1 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900">
                          {p.isPreviousDayPoc ? 'PD-POC' : 'nPOC'} ₹{fmtPrice(p.poc)}
                        </span>
                        <span className="font-mono tabular-nums text-cyan-800 font-medium">
                          {ev.timeIst} IST
                        </span>
                      </div>
                      <div className="font-mono tabular-nums text-slate-600">
                        Origin {p.originDate} · Bar {fmtPrice(ev.low)}–{fmtPrice(ev.high)} (O {fmtPrice(ev.open)} → C {fmtPrice(ev.close)})
                      </div>
                      <div className="text-slate-500">
                        Mitigated on wick touch · Pin Bar evaluation awaiting strategy rules
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Bottom Compact Operational Ledger */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-200 flex flex-wrap items-center gap-1">
          {[
            { id: 'active' as const, label: `Active nPOCs (${scan.activeNakedPocs.length})` },
            { id: 'confluence' as const, label: `Confluence Zones (${scan.confluenceZones.length})` },
            { id: 'touches' as const, label: `Mitigated Log (${scan.mitigatedPocs.length})` },
            { id: 'sessions' as const, label: `30-Day Sessions (${scan.sessions.length})` },
            { id: 'engine' as const, label: `Automation Log (${liveSnapshot?.events.length ?? 0})` },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setBottomTab(t.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                bottomTab === t.id
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="overflow-x-auto">
          {bottomTab === 'active' && (
            <table className="w-full text-xs border-collapse min-w-[660px]">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500 font-medium">
                  <th className="text-left px-4 py-2.5">Origin Date</th>
                  <th className="text-right px-4 py-2.5">nPOC Price</th>
                  <th className="text-right px-4 py-2.5">Bin Range</th>
                  <th className="text-right px-4 py-2.5">Distance</th>
                  <th className="text-right px-4 py-2.5">Age (Days)</th>
                  <th className="text-right px-4 py-2.5">Gap-Throughs</th>
                  <th className="text-left px-4 py-2.5">Rule Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                {scan.activeNakedPocs.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-6 font-sans text-slate-500 text-center">
                      No active Naked POCs remain in this contract window.
                    </td>
                  </tr>
                ) : (
                  scan.activeNakedPocs.map((p) => (
                    <tr key={p.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2.5 text-slate-900">{p.originDate}</td>
                      <td className="px-4 py-2.5 text-right font-semibold text-amber-700">₹{fmtPrice(p.poc)}</td>
                      <td className="px-4 py-2.5 text-right text-slate-600">
                        {fmtPrice(p.pocLow)}–{fmtPrice(p.pocHigh)}
                      </td>
                      <td className="px-4 py-2.5 text-right text-slate-700">
                        {p.distanceFromClose >= 0 ? '+' : ''}
                        {p.distanceFromClose.toFixed(2)} ({p.distancePct >= 0 ? '+' : ''}
                        {p.distancePct.toFixed(2)}%)
                      </td>
                      <td className="px-4 py-2.5 text-right text-slate-700">{p.sessionsAge}</td>
                      <td className="px-4 py-2.5 text-right text-slate-700">{p.gapThroughEvents.length}</td>
                      <td className="px-4 py-2.5 font-sans text-slate-600">
                        {p.gapThroughEvents.length > 0 ? 'Gapped · Kept active' : 'Unvisited'}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          )}

          {bottomTab === 'confluence' && (
            <div className="divide-y divide-slate-100">
              {scan.confluenceZones.length === 0 ? (
                <div className="px-4 py-6 text-xs text-slate-500 text-center">
                  No overlapping active nPOC / PD-VAH / PD-VAL zones within {scan.confluenceTolerancePct}% tolerance.
                </div>
              ) : (
                scan.confluenceZones.map((z) => (
                  <div key={z.id} className="px-4 py-3 flex flex-wrap items-baseline justify-between gap-3 text-xs">
                    <div className="font-mono tabular-nums font-semibold text-slate-900">
                      ₹{fmtPrice(z.low)} – ₹{fmtPrice(z.high)} ({z.widthPct.toFixed(3)}%)
                    </div>
                    <div className="font-mono tabular-nums text-slate-600 flex flex-wrap gap-x-3">
                      {z.members.map((m) => (
                        <span key={m.id}>
                          {m.label} ₹{fmtPrice(m.price)}
                        </span>
                      ))}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {bottomTab === 'touches' && (
            <table className="w-full text-xs border-collapse min-w-[700px]">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500 font-medium">
                  <th className="text-left px-4 py-2.5">Origin Date</th>
                  <th className="text-right px-4 py-2.5">POC</th>
                  <th className="text-left px-4 py-2.5">First Touch (IST)</th>
                  <th className="text-right px-4 py-2.5">Touch L–H</th>
                  <th className="text-right px-4 py-2.5">Touch O→C</th>
                  <th className="text-left px-4 py-2.5">Type</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                {scan.mitigatedPocs.map((p) => (
                  <tr key={p.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-2.5 text-slate-900">{p.originDate}</td>
                    <td className="px-4 py-2.5 text-right text-slate-700">₹{fmtPrice(p.poc)}</td>
                    <td className="px-4 py-2.5 text-slate-700">
                      {p.mitigatedDate} · {p.mitigatedTimeIst}
                    </td>
                    <td className="px-4 py-2.5 text-right text-slate-600">
                      {p.firstTouchEvent ? `${fmtPrice(p.firstTouchEvent.low)}–${fmtPrice(p.firstTouchEvent.high)}` : '—'}
                    </td>
                    <td className="px-4 py-2.5 text-right text-slate-600">
                      {p.firstTouchEvent ? `${fmtPrice(p.firstTouchEvent.open)}→${fmtPrice(p.firstTouchEvent.close)}` : '—'}
                    </td>
                    <td className="px-4 py-2.5 font-sans text-slate-500">
                      {p.firstTouchEvent?.isPreviousDayPocOnTouch ? 'PD-POC touch' : 'Prior nPOC touch'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {bottomTab === 'sessions' && (
            <table className="w-full text-xs border-collapse min-w-[700px]">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500 font-medium">
                  <th className="text-left px-4 py-2.5">Date</th>
                  <th className="text-right px-4 py-2.5">Bars</th>
                  <th className="text-right px-4 py-2.5">Range L–H</th>
                  <th className="text-right px-4 py-2.5">VAH</th>
                  <th className="text-right px-4 py-2.5">POC</th>
                  <th className="text-right px-4 py-2.5">VAL</th>
                  <th className="text-right px-4 py-2.5">Volume</th>
                  <th className="text-left px-4 py-2.5">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                {scan.sessions.map((s) => (
                  <tr key={s.date} className="hover:bg-slate-50/70">
                    <td className="px-4 py-2.5 text-slate-900">{s.date}</td>
                    <td className="px-4 py-2.5 text-right text-slate-600">{s.barCount}</td>
                    <td className="px-4 py-2.5 text-right text-slate-600">
                      {fmtPrice(s.profileLow)}–{fmtPrice(s.profileHigh)}
                    </td>
                    <td className="px-4 py-2.5 text-right text-red-700">{fmtPrice(s.vah)}</td>
                    <td className="px-4 py-2.5 text-right font-medium text-amber-700">{fmtPrice(s.poc)}</td>
                    <td className="px-4 py-2.5 text-right text-emerald-700">{fmtPrice(s.val)}</td>
                    <td className="px-4 py-2.5 text-right text-slate-700">{fmtVol(s.totalVolume)}</td>
                    <td
                      className={`px-4 py-2.5 font-sans font-medium ${
                        s.pocStatus === 'ACTIVE'
                          ? 'text-amber-700'
                          : s.pocStatus === 'CURRENT_SESSION'
                            ? 'text-slate-900'
                            : 'text-slate-400'
                      }`}
                    >
                      {s.pocStatus === 'ACTIVE'
                        ? 'Active Naked'
                        : s.pocStatus === 'CURRENT_SESSION'
                          ? 'Latest Session'
                          : 'Mitigated'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {bottomTab === 'engine' && (
            <div className="divide-y divide-slate-100">
              {liveSnapshot && (
                <div className="px-4 py-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600 bg-slate-50/70 font-mono tabular-nums">
                  <span>Feed: <strong className="text-slate-900">{liveSnapshot.feedMode}</strong> ({liveSnapshot.wsState})</span>
                  <span>Reconnects: {liveSnapshot.wsReconnectCount}</span>
                  <span>Ticks today: {liveSnapshot.ticksReceivedToday.toLocaleString('en-IN')}</span>
                  <span>
                    Stored: {liveSnapshot.cacheStats.cachedSessionsCount} finalized · {liveSnapshot.cacheStats.fetchedSessionsThisBoot} fetched this boot
                  </span>
                  {liveSnapshot.cacheStats.storeFile && (
                    <span className="text-slate-500">File: {liveSnapshot.cacheStats.storeFile}</span>
                  )}
                </div>
              )}
              <div className="px-4 py-2 text-[11px] text-slate-500 bg-white font-mono tabular-nums">
                Hands-free IST cycle: 08:45 Prep &amp; Rollover Check → 09:00 Auth Warm-up → 09:14 WS Arm → 09:15–15:44 Live Ticks → 15:47 Settle &amp; Lock Cache
              </div>
              {liveSnapshot?.todayMissingMinutes && liveSnapshot.todayMissingMinutes.length > 0 && (
                <div className="px-4 py-2.5 text-xs text-amber-800 bg-amber-50/60">
                  Missing minutes detected today:{' '}
                  <span className="font-mono tabular-nums">
                    {liveSnapshot.todayMissingMinutes.join(', ')}
                  </span>
                </div>
              )}
              {!liveSnapshot?.events?.length ? (
                <div className="px-4 py-6 text-xs text-slate-500 text-center">
                  No automation events recorded yet.
                </div>
              ) : (
                liveSnapshot.events.map((ev, i) => (
                  <div key={`${ev.timeIst}-${i}`} className="px-4 py-2.5 flex items-baseline gap-3 text-xs">
                    <span className="font-mono tabular-nums text-slate-400 shrink-0">{ev.timeIst}</span>
                    <span
                      className={`font-medium shrink-0 ${
                        ev.level === 'error'
                          ? 'text-red-700'
                          : ev.level === 'warn'
                            ? 'text-amber-700'
                            : 'text-slate-600'
                      }`}
                    >
                      {ev.level === 'error' ? 'Error' : ev.level === 'warn' ? 'Warning' : 'Info'}
                    </span>
                    <span className="text-slate-800">{ev.message}</span>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
