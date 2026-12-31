import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Download,
  Loader2,
  Power,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  Square,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';

type ScannerStage =
  | 'WAITING_DATA'
  | 'ORB_FORMING'
  | 'SCANNING'
  | 'WATCH_CE'
  | 'WATCH_PE'
  | 'TRIGGERED'
  | 'IN_TRADE'
  | 'EXPIRED'
  | 'SKIPPED';

interface OrbScannerConfig {
  autoEnabled: boolean;
  startingCapitalRs: number;
  lotsPerTrade: number;
  dailyLossLimitRs: number;
  slBufferAtrMult: number;
  breakevenTriggerR: number;
  breakevenLockR: number;
  trailAtrMult: number;
  slModelVersion?: number;
  maxSpreadPct: number;
  slippagePerUnitRs: number;
  orbMinutes: number;
  maxWatchCandles: number;
  vwapFilterEnabled: boolean;
  vpShiftFilterEnabled: boolean;
  includeIndices: boolean;
  includeStocks: boolean;
  allowAfterCutoff: boolean;
}

interface FoUniverseStatus {
  state: 'idle' | 'loading' | 'ready' | 'error';
  totalRawCount: number;
  futuresCount: number;
  indicesCount: number;
  stocksCount: number;
  optionsCount: number;
  loadedAtIso: string | null;
  istDay: string | null;
  source: 'live' | 'cache' | 'none';
  error: string | null;
}

interface ScannerRowView {
  name: string;
  futSymbol: string;
  futToken: string;
  instrumenttype: 'FUTIDX' | 'FUTSTK';
  expiry: string;
  lotsize: number;
  stage: ScannerStage;
  ltp: number;
  dayChangePct: number;
  orbHigh: number | null;
  orbLow: number | null;
  orbRangePct: number | null;
  vwap: number | null;
  vwapBias: 'ABOVE' | 'BELOW' | null;
  vpShift: {
    d1Date: string;
    d1Poc: number;
    d1Vah: number;
    d1Val: number;
    d2Date: string;
    d2Poc: number;
    d2Vah: number;
    d2Val: number;
    shift: 'UP' | 'DOWN' | 'FLAT';
    pocShiftPct: number;
  } | null;
  atr5m: number | null;
  barsCount: number;
  watchSide: 'CE' | 'PE' | null;
  watchLevel: number | null;
  breakoutTimeIst: string | null;
  candlesWaited: number;
  maxWatchCandles: number;
  atmStrike: number | null;
  atmCeSymbol: string | null;
  atmPeSymbol: string | null;
  lastSignalTimeIst: string | null;
  lastNote: string;
  feedSource: 'WS' | 'REST' | 'NONE';
}

interface OrbOpenPosition {
  id: string;
  istDay: string;
  name: string;
  instrumenttype: 'FUTIDX' | 'FUTSTK';
  futSymbol: string;
  futToken: string;
  action: 'BUY_CE' | 'BUY_PE';
  optionSymbol: string;
  optionToken: string;
  strike: number;
  expiry: string;
  lotsize: number;
  lots: number;
  qty: number;
  entryTsIso: string;
  entryTimeIst: string;
  rawEntryAsk: number;
  avgEntryPrice: number;
  entrySpreadPct: number;
  capitalDeployedRs: number;
  orbHigh: number;
  orbLow: number;
  retestCandleTimeIst: string;
  retestCandleLow: number;
  retestCandleHigh: number;
  futEntry: number;
  initialFutSl: number;
  activeTrailSl: number;
  peakFutPrice: number;
  atrAtEntry: number;
  currentAtr: number;
  beLocked?: boolean;
  tslActive: boolean;
  currentFutLtp: number;
  currentOptLtp: number;
  currentOptBid: number;
  currentOptAsk: number;
  unrealizedGrossRs: number;
  estExitChargesRs: number;
  unrealizedNetRs: number;
  mfeRs: number;
  maeRs: number;
  feedSource: 'WS' | 'REST';
  lastUpdatedIst: string;
}

interface OrbClosedTrade {
  id: string;
  istDay: string;
  name: string;
  instrumenttype: 'FUTIDX' | 'FUTSTK';
  futSymbol: string;
  action: 'BUY_CE' | 'BUY_PE';
  optionSymbol: string;
  strike: number;
  expiry: string;
  lotsize: number;
  lots: number;
  qty: number;
  entryTimeIst: string;
  exitTimeIst: string;
  holdMinutes: number;
  avgEntryPrice: number;
  avgExitPrice: number;
  orbHigh: number;
  orbLow: number;
  futEntry: number;
  futExit: number;
  initialFutSl: number;
  finalTrailSl: number;
  peakFutPrice: number;
  atrAtEntry: number;
  exitReason: string;
  exitLabel: string;
  grossPnlRs: number;
  charges: { totalChargesRs: number };
  netPnlRs: number;
  returnPctOnCapital: number;
  mfeRs: number;
  maeRs: number;
}

interface OrbBucketStat {
  key: string;
  label: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netPnlRs: number;
  avgPnlRs: number;
}

interface OrbScannerSnapshot {
  config: OrbScannerConfig;
  universe: FoUniverseStatus;
  wsState: 'DISCONNECTED' | 'CONNECTING' | 'CONNECTED' | 'ERROR';
  marketPhase: 'PRE_MARKET' | 'LIVE' | 'POST_CLOSE' | 'WEEKEND';
  istDay: string;
  updatedIst: string;
  updatedAtIso: string;
  backfill: {
    running: boolean;
    done: number;
    total: number;
    lastCompletedIst: string | null;
    error: string | null;
  };
  vpSync: {
    running: boolean;
    done: number;
    total: number;
    lastCompletedIst: string | null;
    error: string | null;
  };
  summary: {
    totalSymbols: number;
    orbFormingCount: number;
    scanningCount: number;
    watchCount: number;
    inTradeCount: number;
    triggeredCount: number;
    expiredCount: number;
    skippedCount: number;
    startingCapitalRs: number;
    cashBalanceRs: number;
    capitalDeployedRs: number;
    unrealizedNetRs: number;
    realizedNetPnlRs: number;
    equityRs: number;
    todayTrades: number;
    todayWins: number;
    todayLosses: number;
    todayNetPnlRs: number;
    dailyLocked: boolean;
    dailyLockReason: string | null;
  };
  openPositions: OrbOpenPosition[];
  rows: ScannerRowView[];
  closedTrades: OrbClosedTrade[];
  analytics: {
    totalTrades: number;
    wins: number;
    losses: number;
    winRatePct: number;
    grossPnlRs: number;
    totalChargesRs: number;
    netPnlRs: number;
    returnPct: number;
    profitFactor: number | null;
    expectancyRs: number;
    avgWinRs: number;
    avgLossRs: number;
    bestTradeRs: number;
    worstTradeRs: number;
    avgHoldMinutes: number;
    maxDrawdownRs: number;
    maxDrawdownPct: number;
    bySide: OrbBucketStat[];
    byCategory: OrbBucketStat[];
    byExitReason: OrbBucketStat[];
    equityCurve: Array<{ tsIso: string; label: string; equityRs: number; netPnlRs: number }>;
  };
  events: Array<{
    id: string;
    istTime: string;
    name: string;
    kind: 'WATCH' | 'ENTRY' | 'EXIT' | 'SKIP' | 'EXPIRE' | 'INFO';
    message: string;
  }>;
}

type StageFilter = 'ALL' | 'WATCH' | 'IN_TRADE' | 'TRIGGERED' | 'SCANNING' | 'ORB_FORMING' | 'EXPIRED' | 'SKIPPED' | 'IDX' | 'STK';
type SubTab = 'scanner' | 'analytics' | 'events';

function fmtRs(val: number): string {
  const abs = Math.abs(Math.round(val));
  const prefix = val < 0 ? '−₹' : '₹';
  return `${prefix}${abs.toLocaleString('en-IN')}`;
}

function fmtSignedRs(val: number): string {
  const abs = Math.abs(Math.round(val));
  if (val > 0) return `+₹${abs.toLocaleString('en-IN')}`;
  if (val < 0) return `−₹${abs.toLocaleString('en-IN')}`;
  return '₹0';
}

function fmtNum(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v.toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function stageBadge(stage: ScannerStage): { label: string; cls: string } {
  switch (stage) {
    case 'IN_TRADE':
      return { label: 'IN TRADE', cls: 'bg-indigo-100 text-indigo-900 border-indigo-300' };
    case 'TRIGGERED':
      return { label: 'TRIGGERED', cls: 'bg-emerald-100 text-emerald-900 border-emerald-300' };
    case 'WATCH_CE':
      return { label: 'WATCH CE', cls: 'bg-emerald-50 text-emerald-800 border-emerald-200' };
    case 'WATCH_PE':
      return { label: 'WATCH PE', cls: 'bg-rose-50 text-rose-800 border-rose-200' };
    case 'SCANNING':
      return { label: 'SCANNING', cls: 'bg-sky-50 text-sky-800 border-sky-200' };
    case 'ORB_FORMING':
      return { label: 'ORB FORMING', cls: 'bg-amber-50 text-amber-800 border-amber-200' };
    case 'EXPIRED':
      return { label: 'EXPIRED', cls: 'bg-slate-100 text-slate-600 border-slate-200' };
    case 'SKIPPED':
      return { label: 'SKIPPED', cls: 'bg-orange-50 text-orange-800 border-orange-200' };
    default:
      return { label: 'WAITING', cls: 'bg-slate-50 text-slate-500 border-slate-200' };
  }
}

export function OrbScannerView() {
  const [snap, setSnap] = useState<OrbScannerSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [subTab, setSubTab] = useState<SubTab>('scanner');
  const [stageFilter, setStageFilter] = useState<StageFilter>('ALL');
  const [search, setSearch] = useState('');
  const [showSettings, setShowSettings] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  // Local editable config draft
  const [draft, setDraft] = useState<OrbScannerConfig | null>(null);

  useEffect(() => {
    let active = true;
    const es = new EventSource('/api/orb-scanner/stream');
    es.onmessage = (evt) => {
      try {
        const parsed = JSON.parse(evt.data) as OrbScannerSnapshot;
        if (active) {
          setSnap(parsed);
          setError(null);
        }
      } catch {
        // ignore keep-alive frames
      }
    };
    es.onerror = () => {
      if (active) setError((prev) => prev ?? 'Reconnecting to live F&O ORB Scanner stream...');
    };

    fetch('/api/orb-scanner/state', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: OrbScannerSnapshot | null) => {
        if (active && d) setSnap(d);
      })
      .catch(() => {
        if (active) setError('Unable to reach ORB Scanner API.');
      });

    return () => {
      active = false;
      es.close();
    };
  }, []);

  useEffect(() => {
    if (showSettings && snap) {
      setDraft((prev) => prev ?? { ...snap.config });
    }
  }, [showSettings, snap]);

  const postJson = useCallback(async (url: string, body?: unknown, tag?: string) => {
    setBusyAction(tag ?? url);
    setError(null);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const payload = (await res.json().catch(() => null)) as (OrbScannerSnapshot & { error?: string }) | null;
      if (!res.ok) {
        setError(payload?.error || 'Action failed.');
        return;
      }
      if (payload) setSnap(payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error.');
    } finally {
      setBusyAction(null);
    }
  }, []);

  const filteredRows = useMemo(() => {
    if (!snap) return [];
    const q = search.trim().toUpperCase();
    return snap.rows.filter((r) => {
      if (q && !r.name.includes(q) && !r.futSymbol.includes(q)) return false;
      if (stageFilter === 'WATCH') return r.stage === 'WATCH_CE' || r.stage === 'WATCH_PE';
      if (stageFilter === 'IN_TRADE') return r.stage === 'IN_TRADE';
      if (stageFilter === 'TRIGGERED') return r.stage === 'TRIGGERED';
      if (stageFilter === 'SCANNING') return r.stage === 'SCANNING';
      if (stageFilter === 'ORB_FORMING') return r.stage === 'ORB_FORMING';
      if (stageFilter === 'EXPIRED') return r.stage === 'EXPIRED';
      if (stageFilter === 'SKIPPED') return r.stage === 'SKIPPED';
      if (stageFilter === 'IDX') return r.instrumenttype === 'FUTIDX';
      if (stageFilter === 'STK') return r.instrumenttype === 'FUTSTK';
      return true;
    });
  }, [snap, search, stageFilter]);

  // SVG Equity curve polyline points
  const eqChart = useMemo(() => {
    const pts = snap?.analytics.equityCurve ?? [];
    if (pts.length < 2) return null;
    const w = 640;
    const h = 150;
    const padX = 12;
    const padY = 14;
    const vals = pts.map((p) => p.equityRs);
    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const span = Math.max(100, maxV - minV);
    const coords = pts.map((p, idx) => {
      const x = padX + (idx / (pts.length - 1)) * (w - padX * 2);
      const y = h - padY - ((p.equityRs - minV) / span) * (h - padY * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const lastEq = vals[vals.length - 1];
    const startEq = vals[0];
    return {
      w,
      h,
      points: coords.join(' '),
      positive: lastEq >= startEq,
      minV,
      maxV,
    };
  }, [snap?.analytics.equityCurve]);

  if (!snap) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-12 flex flex-col items-center justify-center gap-3 text-sm text-slate-600">
        <Loader2 className="w-6 h-6 animate-spin text-slate-500" />
        <span>Loading live Angel One F&amp;O ORB Retest Scanner...</span>
      </div>
    );
  }

  const s = snap.summary;
  const riskUsed = Math.max(0, -Math.min(0, s.todayNetPnlRs));
  const riskPct = snap.config.dailyLossLimitRs > 0 ? Math.min(100, Math.round((riskUsed / snap.config.dailyLossLimitRs) * 100)) : 0;

  return (
    <div className="space-y-3">
      {/* 1. Command Header */}
      <div className="bg-white border border-slate-200 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-bold text-slate-900">F&amp;O {snap.config.orbMinutes}m ORB Retest Scanner &amp; Paper Trader</h2>
            <span
              className={`px-2 py-0.5 text-[10.5px] font-mono font-bold rounded border ${
                snap.wsState === 'CONNECTED'
                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                  : snap.marketPhase === 'LIVE'
                    ? 'bg-amber-50 text-amber-800 border-amber-200'
                    : 'bg-slate-100 text-slate-600 border-slate-200'
              }`}
            >
              {snap.wsState === 'CONNECTED' ? 'WS LIVE' : snap.marketPhase === 'LIVE' ? 'REST LIVE' : snap.marketPhase}
            </span>
            {snap.config.vwapFilterEnabled && (
              <span className="px-2 py-0.5 text-[10.5px] font-mono font-bold rounded border bg-indigo-50 text-indigo-800 border-indigo-200">
                VWAP FILTER
              </span>
            )}
            {snap.config.vpShiftFilterEnabled && (
              <span className="px-2 py-0.5 text-[10.5px] font-mono font-bold rounded border bg-sky-50 text-sky-800 border-sky-200">
                2D VP FILTER
              </span>
            )}
            {s.dailyLocked && (
              <span className="px-2 py-0.5 text-[10.5px] font-mono font-bold rounded border bg-rose-50 text-rose-800 border-rose-200">
                DAILY LOCKED
              </span>
            )}
          </div>
          <p className="text-xs text-slate-500 font-mono tabular-nums">
            Angel One NFO ({snap.universe.indicesCount} IDX · {snap.universe.stocksCount} STK · {snap.universe.optionsCount.toLocaleString('en-IN')} opts) · {snap.config.orbMinutes}m ORB · {snap.config.maxWatchCandles}×5m retest · 0 slippage · Entry-candle SL (+{snap.config.slBufferAtrMult}×ATR) → BE@{snap.config.breakevenTriggerR}R (+{snap.config.breakevenLockR}R) → Trail {snap.config.trailAtrMult}×ATR · Unlimited pos/trades · {snap.updatedIst} IST
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void postJson('/api/orb-scanner/config', { autoEnabled: !snap.config.autoEnabled }, 'toggle-auto')}
            disabled={busyAction === 'toggle-auto'}
            className={`px-3 py-1.5 text-xs font-semibold rounded-md border inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
              snap.config.autoEnabled
                ? 'bg-emerald-600 border-emerald-700 text-white hover:bg-emerald-700'
                : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
            }`}
          >
            <Power className="w-3.5 h-3.5" />
            {snap.config.autoEnabled ? 'Auto-Trade ON' : 'Auto-Trade OFF'}
          </button>

          <button
            type="button"
            onClick={() => void postJson('/api/orb-scanner/backfill', undefined, 'backfill')}
            disabled={snap.backfill.running || busyAction === 'backfill'}
            title="Backfill today's 09:15–now 1m candles from Angel One to compute exact ORB High/Low & ATR(14)"
            className="px-2.5 py-1.5 text-xs font-semibold bg-white border border-slate-200 rounded-md text-slate-700 hover:bg-slate-50 disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            {snap.backfill.running ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                Backfill {snap.backfill.done}/{snap.backfill.total}
              </>
            ) : (
              <>
                <Activity className="w-3.5 h-3.5" />
                Backfill ORB
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => void postJson('/api/orb-scanner/refresh-vp', undefined, 'refresh-vp')}
            disabled={snap.vpSync?.running || busyAction === 'refresh-vp'}
            title="Sync last 2 completed trading days' Volume Profile (POC / VAH / VAL) from Angel One"
            className="px-2.5 py-1.5 text-xs font-semibold bg-white border border-slate-200 rounded-md text-slate-700 hover:bg-slate-50 disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            {snap.vpSync?.running ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                VP {snap.vpSync.done}/{snap.vpSync.total}
              </>
            ) : (
              <>
                <TrendingUp className="w-3.5 h-3.5" />
                Sync 2D VP
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => void postJson('/api/orb-scanner/refresh-universe', undefined, 'refresh')}
            disabled={busyAction === 'refresh'}
            className="px-2.5 py-1.5 text-xs font-semibold bg-white border border-slate-200 rounded-md text-slate-700 hover:bg-slate-50 disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busyAction === 'refresh' ? 'animate-spin' : ''}`} />
            Refresh F&amp;O
          </button>

          <a
            href="/api/orb-scanner/export"
            download="profilecheck-fo-orb-paper-trades.csv"
            className="px-2.5 py-1.5 text-xs font-semibold bg-white border border-slate-200 rounded-md text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            CSV
          </a>

          <button
            type="button"
            onClick={() => {
              setDraft({ ...snap.config });
              setShowSettings((v) => !v);
            }}
            className={`px-2.5 py-1.5 text-xs font-semibold rounded-md border inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
              showSettings
                ? 'bg-slate-900 border-slate-900 text-white'
                : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
            }`}
          >
            <Settings2 className="w-3.5 h-3.5" />
            Rules
          </button>
        </div>
      </div>

      {error && (
        <div className="bg-rose-50 border border-rose-200 rounded-lg px-3.5 py-2 text-xs text-rose-800">
          {error}
        </div>
      )}

      {s.dailyLocked && s.dailyLockReason && (
        <div className="bg-rose-50 border border-rose-200 rounded-lg px-3.5 py-2 text-xs font-medium text-rose-900">
          Auto-entry paused: {s.dailyLockReason}. Existing open positions remain monitored with live trailing ATR stop until exit.
        </div>
      )}

      {/* Editable Rule & Risk Drawer */}
      {showSettings && draft && (
        <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700">Strategy &amp; Risk Settings (Saved to Disk)</h3>
            <span className="text-[11px] text-slate-500">
              Rule: {draft.orbMinutes}m ORB breakout{draft.vwapFilterEnabled ? ' + VWAP bias' : ''}{draft.vpShiftFilterEnabled ? ' + 2D VP shift' : ''} → retest &amp; reject in next {draft.maxWatchCandles} × 5m bars → ATM CE/PE (0 slippage)
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 p-3 bg-slate-50 border border-slate-200 rounded-md text-xs">
            <div className="space-y-1.5">
              <span className="text-slate-700 font-semibold block">ORB Timeframe (minutes)</span>
              <div className="flex flex-wrap items-center gap-1.5">
                {[5, 15, 30, 45, 60].map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setDraft({ ...draft, orbMinutes: m })}
                    className={`px-2 py-1 text-[11px] font-mono font-semibold rounded border cursor-pointer ${
                      draft.orbMinutes === m
                        ? 'bg-slate-900 border-slate-900 text-white'
                        : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    {m}m
                  </button>
                ))}
                <input
                  type="number"
                  min={5}
                  max={120}
                  step={5}
                  value={draft.orbMinutes}
                  onChange={(e) => setDraft({ ...draft, orbMinutes: Number(e.target.value) })}
                  className="w-16 px-2 py-1 border border-slate-300 rounded font-mono bg-white"
                  title="Custom ORB duration in minutes (5–120, multiple of 5)"
                />
              </div>
              <span className="text-[10.5px] text-slate-500 block font-mono">
                09:15 – {String(Math.floor((555 + Math.max(5, Math.min(120, Math.round((draft.orbMinutes || 30) / 5) * 5))) / 60)).padStart(2, '0')}:
                {String((555 + Math.max(5, Math.min(120, Math.round((draft.orbMinutes || 30) / 5) * 5))) % 60).padStart(2, '0')} IST
              </span>
            </div>

            <label className="space-y-1.5 block">
              <span className="text-slate-700 font-semibold block">Retest Watch Candles (× 5m)</span>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={1}
                  max={30}
                  step={1}
                  value={draft.maxWatchCandles}
                  onChange={(e) => setDraft({ ...draft, maxWatchCandles: Number(e.target.value) })}
                  className="w-24 px-2.5 py-1 border border-slate-300 rounded font-mono bg-white"
                />
                <span className="text-[11px] text-slate-500 font-mono">
                  ({Math.max(1, Math.min(30, Math.round(draft.maxWatchCandles || 6))) * 5} min window)
                </span>
              </div>
            </label>

            <div className="space-y-1.5">
              <span className="text-slate-700 font-semibold block">Trend Filter &amp; Execution</span>
              <label className="inline-flex items-center gap-2 cursor-pointer text-slate-800">
                <input
                  type="checkbox"
                  checked={draft.vwapFilterEnabled}
                  onChange={(e) => setDraft({ ...draft, vwapFilterEnabled: e.target.checked })}
                />
                <span>VWAP Filter <span className="text-slate-500">(Above = CE · Below = PE)</span></span>
              </label>
              <label className="inline-flex items-center gap-2 cursor-pointer text-slate-800">
                <input
                  type="checkbox"
                  checked={draft.vpShiftFilterEnabled}
                  onChange={(e) => setDraft({ ...draft, vpShiftFilterEnabled: e.target.checked })}
                />
                <span>2D VP Shift <span className="text-slate-500">(Shifting Up = CE · Down = PE)</span></span>
              </label>
              <div className="text-[10.5px] font-mono text-emerald-700 font-semibold">
                HFT Fill Mode: Exact Live Ask / Bid · 0 slippage
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-5 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-slate-600 font-medium">Starting Capital (₹)</span>
              <input
                type="number"
                value={draft.startingCapitalRs}
                onChange={(e) => setDraft({ ...draft, startingCapitalRs: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 font-medium">Lots / Trade</span>
              <input
                type="number"
                min={1}
                max={20}
                value={draft.lotsPerTrade}
                onChange={(e) => setDraft({ ...draft, lotsPerTrade: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 font-medium">Daily Loss Cap (₹)</span>
              <input
                type="number"
                value={draft.dailyLossLimitRs}
                onChange={(e) => setDraft({ ...draft, dailyLossLimitRs: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 font-medium" title="Buffer added below entry-candle Low (CE) or above entry-candle High (PE), min 2 ticks">
                Entry-Candle SL Buf (×ATR)
              </span>
              <input
                type="number"
                step={0.05}
                min={0}
                max={2}
                value={draft.slBufferAtrMult}
                onChange={(e) => setDraft({ ...draft, slBufferAtrMult: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 font-medium" title="Futures move (in R) required before locking breakeven and arming trailing stop">
                BE Trigger (× R)
              </span>
              <input
                type="number"
                step={0.1}
                min={0.5}
                max={5}
                value={draft.breakevenTriggerR}
                onChange={(e) => setDraft({ ...draft, breakevenTriggerR: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 font-medium" title="Profit cushion locked past entry (+R) when BE triggers to cover option spread and theta decay">
                BE Lock Cushion (+R)
              </span>
              <input
                type="number"
                step={0.05}
                min={0}
                max={2}
                value={draft.breakevenLockR}
                onChange={(e) => setDraft({ ...draft, breakevenLockR: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 font-medium" title="Trailing stop distance from peak futures price (engaged only after BE lock)">
                Trailing Stop (× ATR)
              </span>
              <input
                type="number"
                step={0.1}
                min={0.5}
                max={6}
                value={draft.trailAtrMult}
                onChange={(e) => setDraft({ ...draft, trailAtrMult: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 font-medium">Max Spread (%)</span>
              <input
                type="number"
                step={0.1}
                value={draft.maxSpreadPct}
                onChange={(e) => setDraft({ ...draft, maxSpreadPct: Number(e.target.value) })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
              />
            </label>
            <div className="space-y-1">
              <span className="text-slate-600 font-medium block">Slippage</span>
              <div className="w-full px-2.5 py-1.5 border border-emerald-200 bg-emerald-50 text-emerald-800 rounded font-mono font-semibold">
                ₹0.00 (Real Ask/Bid)
              </div>
            </div>
            <div className="flex flex-col justify-end gap-1.5">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.includeIndices}
                  onChange={(e) => setDraft({ ...draft, includeIndices: e.target.checked })}
                />
                <span>Include Indices</span>
              </label>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.includeStocks}
                  onChange={(e) => setDraft({ ...draft, includeStocks: e.target.checked })}
                />
                <span>Include Stocks</span>
              </label>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
            <div className="flex items-center gap-2">
              {!confirmReset ? (
                <button
                  type="button"
                  onClick={() => setConfirmReset(true)}
                  className="px-2.5 py-1.5 text-xs font-semibold text-rose-700 bg-rose-50 border border-rose-200 rounded hover:bg-rose-100 inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Reset Account
                </button>
              ) : (
                <div className="inline-flex items-center gap-2">
                  <span className="text-xs text-rose-800 font-medium">Clear all ORB paper trades?</span>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmReset(false);
                      void postJson('/api/orb-scanner/reset', undefined, 'reset');
                    }}
                    className="px-2.5 py-1 text-xs font-semibold bg-rose-600 text-white rounded hover:bg-rose-700 cursor-pointer"
                  >
                    Confirm Reset
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmReset(false)}
                    className="px-2 py-1 text-xs text-slate-600 hover:text-slate-900 cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowSettings(false)}
                className="px-3 py-1.5 text-xs font-semibold text-slate-600 bg-white border border-slate-200 rounded hover:bg-slate-50 cursor-pointer"
              >
                Close
              </button>
              <button
                type="button"
                onClick={async () => {
                  await postJson('/api/orb-scanner/config', draft, 'save-cfg');
                  setShowSettings(false);
                }}
                disabled={busyAction === 'save-cfg'}
                className="px-3.5 py-1.5 text-xs font-semibold bg-slate-900 text-white rounded hover:bg-slate-800 cursor-pointer"
              >
                Save Rules
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 2. KPI Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
        <div className="bg-white border border-slate-200 rounded-lg px-3.5 py-2.5">
          <div className="text-[11px] font-medium text-slate-500">Account Equity</div>
          <div className="text-base font-bold font-mono tabular-nums text-slate-900">{fmtRs(s.equityRs)}</div>
          <div className="text-[10.5px] font-mono text-slate-500">Cash {fmtRs(s.cashBalanceRs)}</div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg px-3.5 py-2.5">
          <div className="text-[11px] font-medium text-slate-500">Realized Net P&amp;L</div>
          <div className={`text-base font-bold font-mono tabular-nums ${s.realizedNetPnlRs >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
            {fmtSignedRs(s.realizedNetPnlRs)}
          </div>
          <div className="text-[10.5px] font-mono text-slate-500">{snap.analytics.returnPct}% on cap</div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg px-3.5 py-2.5">
          <div className="text-[11px] font-medium text-slate-500">Open MTM (Net Est.)</div>
          <div className={`text-base font-bold font-mono tabular-nums ${s.unrealizedNetRs >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
            {fmtSignedRs(s.unrealizedNetRs)}
          </div>
          <div className="text-[10.5px] font-mono text-slate-500">Deployed {fmtRs(s.capitalDeployedRs)}</div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg px-3.5 py-2.5">
          <div className="text-[11px] font-medium text-slate-500">Open Positions</div>
          <div className="text-base font-bold font-mono tabular-nums text-indigo-700">
            {snap.openPositions.length} <span className="text-xs font-normal text-slate-400">· No cap</span>
          </div>
          <div className="text-[10.5px] font-mono text-slate-500">{s.watchCount} on watch</div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg px-3.5 py-2.5">
          <div className="text-[11px] font-medium text-slate-500">Today Trades &amp; W/L</div>
          <div className="text-base font-bold font-mono tabular-nums text-slate-900">
            {s.todayTrades} <span className="text-xs font-normal text-slate-400">· No cap</span>
          </div>
          <div className="text-[10.5px] font-mono text-slate-500">
            <span className="text-emerald-700">{s.todayWins}W</span> · <span className="text-rose-700">{s.todayLosses}L</span>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg px-3.5 py-2.5">
          <div className="flex items-center justify-between text-[11px] font-medium text-slate-500">
            <span>Daily Risk Used</span>
            <span className="font-mono">{riskPct}%</span>
          </div>
          <div className="text-sm font-bold font-mono tabular-nums text-slate-900 mt-0.5">
            {fmtRs(Math.max(0, snap.config.dailyLossLimitRs - riskUsed))} left
          </div>
          <svg viewBox="0 0 100 6" className="w-full h-1.5 mt-1.5" role="img" aria-label="Daily loss limit gauge">
            <rect x="0" y="0" width="100" height="6" rx="3" fill="#e2e8f0" />
            <rect
              x="0"
              y="0"
              width={Math.max(0, Math.min(100, riskPct))}
              height="6"
              rx="3"
              fill={riskPct >= 80 ? '#e11d48' : riskPct >= 45 ? '#d97706' : '#059669'}
            />
          </svg>
        </div>
      </div>

      {/* 3. Real-Time Open Paper Positions Panel */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between gap-2 bg-slate-50/70">
          <div className="flex items-center gap-2">
            <span className="text-xs font-bold text-slate-900 uppercase tracking-wider">Live Open Paper Positions</span>
            <span className="px-1.5 py-0.5 text-[10.5px] font-mono font-bold bg-indigo-50 text-indigo-800 border border-indigo-200 rounded">
              {snap.openPositions.length}
            </span>
          </div>
          {snap.openPositions.length > 0 && (
            <button
              type="button"
              onClick={() => void postJson('/api/orb-scanner/square-off', {}, 'sq-all')}
              disabled={busyAction === 'sq-all'}
              className="px-2.5 py-1 text-[11px] font-semibold bg-rose-600 text-white rounded hover:bg-rose-700 inline-flex items-center gap-1 cursor-pointer"
            >
              <Square className="w-3 h-3" />
              Square Off All
            </button>
          )}
        </div>

        {snap.openPositions.length === 0 ? (
          <div className="px-4 py-6 text-center text-xs text-slate-500">
            No open option positions right now. When a watched F&amp;O symbol retests and rejects its {snap.config.orbMinutes}m ORB level within {snap.config.maxWatchCandles} × 5m candles{snap.config.vwapFilterEnabled ? ' aligned with VWAP' : ''}{snap.config.vpShiftFilterEnabled ? ' & 2D VP shift' : ''}, the ATM CE/PE paper trade opens automatically at live Ask (0 slippage) with a trailing ATR stop.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs font-mono tabular-nums">
              <thead className="bg-slate-50 text-[10.5px] uppercase tracking-wider text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="px-3 py-2 text-left">Option Contract</th>
                  <th className="px-2 py-2 text-center">Side</th>
                  <th className="px-2 py-2 text-right">Qty</th>
                  <th className="px-2 py-2 text-right">Entry Ask</th>
                  <th className="px-2 py-2 text-right">Opt Bid / LTP</th>
                  <th className="px-2 py-2 text-right">Fut LTP</th>
                  <th className="px-2 py-2 text-right">Init SL</th>
                  <th className="px-2 py-2 text-right">Trail ATR Stop</th>
                  <th className="px-2 py-2 text-right">Peak Fut</th>
                  <th className="px-2 py-2 text-right">MFE / MAE</th>
                  <th className="px-3 py-2 text-right">Net MTM</th>
                  <th className="px-3 py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {snap.openPositions.map((p) => {
                  const isCe = p.action === 'BUY_CE';
                  return (
                    <tr key={p.id} className="hover:bg-slate-50/70">
                      <td className="px-3 py-2.5 text-left">
                        <div className="font-bold text-slate-900">{p.optionSymbol}</div>
                        <div className="text-[10px] text-slate-500 font-sans">
                          {p.name} · ORB {fmtNum(p.orbLow)}–{fmtNum(p.orbHigh)} · {p.entryTimeIst} ·{' '}
                          <span className={p.feedSource === 'WS' ? 'text-emerald-700 font-semibold' : 'text-amber-700'}>
                            {p.feedSource}
                          </span>
                        </div>
                      </td>
                      <td className="px-2 py-2.5 text-center">
                        <span
                          className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10.5px] font-bold border ${
                            isCe
                              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                              : 'bg-rose-50 text-rose-800 border-rose-200'
                          }`}
                        >
                          {isCe ? <TrendingUp className="w-3 h-3" /> : <TrendingDown className="w-3 h-3" />}
                          {isCe ? 'CE' : 'PE'}
                        </span>
                      </td>
                      <td className="px-2 py-2.5 text-right text-slate-700">
                        {p.qty}
                        <span className="text-[10px] text-slate-400 ml-0.5">({p.lots}L)</span>
                      </td>
                      <td className="px-2 py-2.5 text-right text-slate-900">₹{fmtNum(p.avgEntryPrice)}</td>
                      <td className="px-2 py-2.5 text-right">
                        <div className="font-semibold text-slate-900">₹{fmtNum(p.currentOptBid)}</div>
                        <div className="text-[10px] text-slate-400">LTP ₹{fmtNum(p.currentOptLtp)}</div>
                      </td>
                      <td className="px-2 py-2.5 text-right text-slate-800">{fmtNum(p.currentFutLtp)}</td>
                      <td className="px-2 py-2.5 text-right text-rose-700">{fmtNum(p.initialFutSl)}</td>
                      <td className="px-2 py-2.5 text-right">
                        <div className={`font-bold ${p.tslActive ? 'text-emerald-700' : p.beLocked ? 'text-sky-700' : 'text-amber-700'}`}>
                          {fmtNum(p.activeTrailSl)}
                        </div>
                        <div className="text-[10px] text-slate-400 font-sans">
                          {p.tslActive ? 'TRAILING' : p.beLocked ? 'BE LOCKED' : `ENTRY SL · ATR ${fmtNum(p.currentAtr)}`}
                        </div>
                      </td>
                      <td className="px-2 py-2.5 text-right text-slate-700">{fmtNum(p.peakFutPrice)}</td>
                      <td className="px-2 py-2.5 text-right text-[10.5px]">
                        <div className="text-emerald-700">{fmtSignedRs(p.mfeRs)}</div>
                        <div className="text-rose-700">{fmtSignedRs(p.maeRs)}</div>
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        <div className={`font-bold ${p.unrealizedNetRs >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                          {fmtSignedRs(p.unrealizedNetRs)}
                        </div>
                        <div className="text-[10px] text-slate-400">Fee ₹{Math.round(p.estExitChargesRs)}</div>
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        <button
                          type="button"
                          onClick={() => void postJson('/api/orb-scanner/square-off', { positionId: p.id }, p.id)}
                          disabled={busyAction === p.id}
                          className="px-2 py-1 text-[10.5px] font-sans font-semibold bg-white border border-rose-200 text-rose-700 rounded hover:bg-rose-50 cursor-pointer"
                        >
                          Exit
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

      {/* 4. Sub-Tab Navigation */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center p-0.5 bg-slate-200/70 rounded-md border border-slate-200">
          {(
            [
              { id: 'scanner', label: `Live Scanner (${s.totalSymbols})` },
              { id: 'analytics', label: `Trades & Analytics (${snap.analytics.totalTrades})` },
              { id: 'events', label: `Event Log (${snap.events.length})` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSubTab(tab.id)}
              className={`px-3 py-1.5 text-xs font-semibold rounded cursor-pointer whitespace-nowrap ${
                subTab === tab.id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-slate-600">
          <span>ORB Forming: <strong>{s.orbFormingCount}</strong></span>
          <span>Scanning: <strong>{s.scanningCount}</strong></span>
          <span className="text-emerald-700">Watch: <strong>{s.watchCount}</strong></span>
          <span className="text-indigo-700">In Trade: <strong>{s.inTradeCount}</strong></span>
          <span>Expired: <strong>{s.expiredCount}</strong></span>
        </div>
      </div>

      {/* 5a. Live Scanner Table */}
      {subTab === 'scanner' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-3.5 py-2.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 bg-slate-50/70">
            <div className="flex flex-wrap items-center gap-1">
              {(
                ['ALL', 'WATCH', 'IN_TRADE', 'TRIGGERED', 'SCANNING', 'ORB_FORMING', 'EXPIRED', 'SKIPPED', 'IDX', 'STK'] as StageFilter[]
              ).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setStageFilter(f)}
                  className={`px-2 py-1 text-[10.5px] font-semibold rounded border cursor-pointer whitespace-nowrap ${
                    stageFilter === f
                      ? 'bg-slate-900 border-slate-900 text-white'
                      : 'bg-white border-slate-200 text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {f.replace('_', ' ')}
                </button>
              ))}
            </div>

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                placeholder="Search F&O symbol..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-8 pr-3 py-1 text-xs border border-slate-200 rounded-md bg-white w-48 focus:outline-none focus:border-slate-400"
              />
            </div>
          </div>

          <div className="overflow-x-auto max-h-[540px] overflow-y-auto">
            <table className="w-full text-xs font-mono tabular-nums">
              <thead className="sticky top-0 z-10 bg-slate-50 text-[10.5px] uppercase tracking-wider text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="px-3 py-2 text-left">Underlying</th>
                  <th className="px-2 py-2 text-center">Stage</th>
                  <th className="px-2 py-2 text-right">Fut LTP</th>
                  <th className="px-2 py-2 text-right">Day %</th>
                  <th className="px-2 py-2 text-right">ORB Low – High</th>
                  <th className="px-2 py-2 text-right">VWAP</th>
                  <th className="px-2 py-2 text-center">2D VP Shift</th>
                  <th className="px-2 py-2 text-right">5m ATR</th>
                  <th className="px-2 py-2 text-center">Watch Window</th>
                  <th className="px-2 py-2 text-left">ATM Contract</th>
                  <th className="px-3 py-2 text-left">Status Note</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredRows.length === 0 ? (
                  <tr>
                    <td colSpan={11} className="px-4 py-8 text-center text-xs text-slate-500 font-sans">
                      {snap.universe.state === 'loading'
                        ? 'Downloading live F&O universe from Angel One Scrip Master...'
                        : 'No F&O symbols match this filter.'}
                    </td>
                  </tr>
                ) : (
                  filteredRows.map((r) => {
                    const badge = stageBadge(r.stage);
                    const atmSym = r.watchSide === 'CE' ? r.atmCeSymbol : r.watchSide === 'PE' ? r.atmPeSymbol : r.atmStrike ? `${r.atmStrike} CE/PE` : '—';
                    return (
                      <tr key={r.futToken} className="hover:bg-slate-50/80">
                        <td className="px-3 py-2 text-left">
                          <div className="flex items-center gap-1.5">
                            <span className="font-bold text-slate-900">{r.name}</span>
                            <span
                              className={`px-1 py-0 text-[9.5px] font-sans font-semibold rounded ${
                                r.instrumenttype === 'FUTIDX'
                                  ? 'bg-indigo-50 text-indigo-700'
                                  : 'bg-slate-100 text-slate-500'
                              }`}
                            >
                              {r.instrumenttype === 'FUTIDX' ? 'IDX' : 'STK'}
                            </span>
                          </div>
                          <div className="text-[10px] text-slate-400">
                            {r.futSymbol} · Lot {r.lotsize}
                          </div>
                        </td>
                        <td className="px-2 py-2 text-center">
                          <span className={`inline-block px-1.5 py-0.5 text-[10px] font-sans font-bold rounded border whitespace-nowrap ${badge.cls}`}>
                            {badge.label}
                          </span>
                        </td>
                        <td className="px-2 py-2 text-right font-semibold text-slate-900">
                          {r.ltp > 0 ? fmtNum(r.ltp) : '—'}
                        </td>
                        <td
                          className={`px-2 py-2 text-right font-medium ${
                            r.dayChangePct > 0 ? 'text-emerald-700' : r.dayChangePct < 0 ? 'text-rose-700' : 'text-slate-500'
                          }`}
                        >
                          {r.ltp > 0 ? `${r.dayChangePct > 0 ? '+' : ''}${r.dayChangePct.toFixed(2)}%` : '—'}
                        </td>
                        <td className="px-2 py-2 text-right text-slate-700 whitespace-nowrap">
                          {r.orbLow !== null && r.orbHigh !== null ? (
                            <span>
                              {fmtNum(r.orbLow)} – {fmtNum(r.orbHigh)}
                              {r.orbRangePct !== null && (
                                <span className="text-[10px] text-slate-400 ml-1">({r.orbRangePct}%)</span>
                              )}
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="px-2 py-2 text-right whitespace-nowrap">
                          {r.vwap !== null ? (
                            <span
                              className={
                                r.vwapBias === 'ABOVE'
                                  ? 'text-emerald-700 font-semibold'
                                  : r.vwapBias === 'BELOW'
                                    ? 'text-rose-700 font-semibold'
                                    : 'text-slate-600'
                              }
                            >
                              {fmtNum(r.vwap)}{' '}
                              <span className="text-[10px]">{r.vwapBias === 'ABOVE' ? '↑' : r.vwapBias === 'BELOW' ? '↓' : ''}</span>
                            </span>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                        <td className="px-2 py-2 text-center whitespace-nowrap">
                          {r.vpShift ? (
                            <span
                              title={`${r.vpShift.d1Date}: POC ${r.vpShift.d1Poc} (VA ${r.vpShift.d1Val}–${r.vpShift.d1Vah})\n${r.vpShift.d2Date}: POC ${r.vpShift.d2Poc} (VA ${r.vpShift.d2Val}–${r.vpShift.d2Vah})`}
                              className={`inline-block px-1.5 py-0.5 text-[10px] font-mono font-bold rounded border ${
                                r.vpShift.shift === 'UP'
                                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                  : r.vpShift.shift === 'DOWN'
                                    ? 'bg-rose-50 text-rose-700 border-rose-200'
                                    : 'bg-slate-50 text-slate-600 border-slate-200'
                              }`}
                            >
                              {r.vpShift.shift === 'UP' ? 'UP ↑' : r.vpShift.shift === 'DOWN' ? 'DOWN ↓' : 'FLAT →'}{' '}
                              {r.vpShift.pocShiftPct > 0 ? `+${r.vpShift.pocShiftPct.toFixed(2)}%` : `${r.vpShift.pocShiftPct.toFixed(2)}%`}
                            </span>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                        <td className="px-2 py-2 text-right text-slate-700">{fmtNum(r.atr5m)}</td>
                        <td className="px-2 py-2 text-center">
                          {r.stage === 'WATCH_CE' || r.stage === 'WATCH_PE' ? (
                            <div className="inline-flex flex-col items-center gap-0.5">
                              <span className="text-[10.5px] font-bold text-slate-800">
                                {r.candlesWaited}/{r.maxWatchCandles}
                              </span>
                              {r.maxWatchCandles <= 10 && (
                                <div className="flex items-center gap-0.5">
                                  {Array.from({ length: r.maxWatchCandles }).map((_, idx) => (
                                    <span
                                      key={idx}
                                      className={`w-2 h-1.5 rounded-xs ${
                                        idx < r.candlesWaited
                                          ? r.stage === 'WATCH_CE'
                                            ? 'bg-emerald-500'
                                            : 'bg-rose-500'
                                          : 'bg-slate-200'
                                      }`}
                                    />
                                  ))}
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="text-slate-400">{r.barsCount > 0 ? `${r.barsCount}b` : '—'}</span>
                          )}
                        </td>
                        <td className="px-2 py-2 text-left text-[11px] text-slate-700 whitespace-nowrap">
                          {atmSym}
                        </td>
                        <td className="px-3 py-2 text-left text-[11px] text-slate-600 font-sans max-w-[260px] truncate" title={r.lastNote}>
                          {r.lastNote}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 5b. Closed Trades & Analytics */}
      {subTab === 'analytics' && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5">
            <div className="bg-white border border-slate-200 rounded-lg px-3 py-2">
              <div className="text-[10.5px] text-slate-500">Win Rate</div>
              <div className="text-sm font-bold font-mono text-slate-900">{snap.analytics.winRatePct}%</div>
              <div className="text-[10px] font-mono text-slate-500">{snap.analytics.wins}W / {snap.analytics.losses}L</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg px-3 py-2">
              <div className="text-[10.5px] text-slate-500">Profit Factor</div>
              <div className="text-sm font-bold font-mono text-slate-900">{snap.analytics.profitFactor ?? '—'}</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg px-3 py-2">
              <div className="text-[10.5px] text-slate-500">Expectancy</div>
              <div className={`text-sm font-bold font-mono ${snap.analytics.expectancyRs >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                {fmtSignedRs(snap.analytics.expectancyRs)}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg px-3 py-2">
              <div className="text-[10.5px] text-slate-500">Avg Win</div>
              <div className="text-sm font-bold font-mono text-emerald-700">{fmtSignedRs(snap.analytics.avgWinRs)}</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg px-3 py-2">
              <div className="text-[10.5px] text-slate-500">Avg Loss</div>
              <div className="text-sm font-bold font-mono text-rose-700">{fmtSignedRs(snap.analytics.avgLossRs)}</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg px-3 py-2">
              <div className="text-[10.5px] text-slate-500">Max Drawdown</div>
              <div className="text-sm font-bold font-mono text-rose-700">{fmtRs(snap.analytics.maxDrawdownRs)}</div>
              <div className="text-[10px] font-mono text-slate-500">{snap.analytics.maxDrawdownPct}%</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg px-3 py-2">
              <div className="text-[10.5px] text-slate-500">NSE Charges</div>
              <div className="text-sm font-bold font-mono text-slate-900">{fmtRs(snap.analytics.totalChargesRs)}</div>
              <div className="text-[10px] font-mono text-slate-500">Gross {fmtSignedRs(snap.analytics.grossPnlRs)}</div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
            <div className="lg:col-span-2 bg-white border border-slate-200 rounded-lg p-3.5">
              <div className="text-xs font-bold text-slate-800 mb-2">Equity Curve</div>
              {eqChart ? (
                <svg viewBox={`0 0 ${eqChart.w} ${eqChart.h}`} className="w-full h-36" role="img" aria-label="ORB Scanner equity curve">
                  <line x1="12" y1="14" x2={eqChart.w - 12} y2="14" stroke="#f1f5f9" strokeWidth="1" />
                  <line x1="12" y1={eqChart.h / 2} x2={eqChart.w - 12} y2={eqChart.h / 2} stroke="#f1f5f9" strokeWidth="1" />
                  <line x1="12" y1={eqChart.h - 14} x2={eqChart.w - 12} y2={eqChart.h - 14} stroke="#f1f5f9" strokeWidth="1" />
                  <polyline
                    fill="none"
                    stroke={eqChart.positive ? '#059669' : '#e11d48'}
                    strokeWidth="2"
                    points={eqChart.points}
                  />
                </svg>
              ) : (
                <div className="h-36 flex items-center justify-center text-xs text-slate-400">
                  Equity curve renders after the first closed trade.
                </div>
              )}
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-3 text-xs">
              <div>
                <div className="font-bold text-slate-800 mb-1.5">By Side (CE vs PE)</div>
                {snap.analytics.bySide.length === 0 ? (
                  <div className="text-slate-400">No trades yet.</div>
                ) : (
                  <div className="space-y-1 font-mono">
                    {snap.analytics.bySide.map((b) => (
                      <div key={b.key} className="flex items-center justify-between">
                        <span className="font-sans text-slate-700">{b.label} ({b.trades})</span>
                        <span className={b.netPnlRs >= 0 ? 'text-emerald-700 font-semibold' : 'text-rose-700 font-semibold'}>
                          {fmtSignedRs(b.netPnlRs)} · {b.winRatePct}%
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="pt-2 border-t border-slate-100">
                <div className="font-bold text-slate-800 mb-1.5">By Category (IDX vs STK)</div>
                {snap.analytics.byCategory.length === 0 ? (
                  <div className="text-slate-400">No trades yet.</div>
                ) : (
                  <div className="space-y-1 font-mono">
                    {snap.analytics.byCategory.map((b) => (
                      <div key={b.key} className="flex items-center justify-between">
                        <span className="font-sans text-slate-700">{b.label} ({b.trades})</span>
                        <span className={b.netPnlRs >= 0 ? 'text-emerald-700 font-semibold' : 'text-rose-700 font-semibold'}>
                          {fmtSignedRs(b.netPnlRs)} · {b.winRatePct}%
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="pt-2 border-t border-slate-100">
                <div className="font-bold text-slate-800 mb-1.5">By Exit Reason</div>
                {snap.analytics.byExitReason.length === 0 ? (
                  <div className="text-slate-400">No trades yet.</div>
                ) : (
                  <div className="space-y-1 font-mono">
                    {snap.analytics.byExitReason.map((b) => (
                      <div key={b.key} className="flex items-center justify-between">
                        <span className="font-sans text-slate-700">{b.label} ({b.trades})</span>
                        <span className={b.netPnlRs >= 0 ? 'text-emerald-700 font-semibold' : 'text-rose-700 font-semibold'}>
                          {fmtSignedRs(b.netPnlRs)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs font-mono tabular-nums">
                <thead className="bg-slate-50 text-[10.5px] uppercase tracking-wider text-slate-500 border-b border-slate-200">
                  <tr>
                    <th className="px-3 py-2 text-left">Date / Time</th>
                    <th className="px-2 py-2 text-left">Option</th>
                    <th className="px-2 py-2 text-right">Qty</th>
                    <th className="px-2 py-2 text-right">Entry → Exit</th>
                    <th className="px-2 py-2 text-right">Fut Entry → Exit</th>
                    <th className="px-2 py-2 text-right">Init SL → Trail</th>
                    <th className="px-2 py-2 text-left">Exit</th>
                    <th className="px-2 py-2 text-right">Fees</th>
                    <th className="px-3 py-2 text-right">Net P&amp;L</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {snap.closedTrades.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="px-4 py-8 text-center text-xs text-slate-500 font-sans">
                        No closed ORB scanner trades recorded yet.
                      </td>
                    </tr>
                  ) : (
                    snap.closedTrades.map((t) => (
                      <tr key={t.id} className="hover:bg-slate-50/70">
                        <td className="px-3 py-2 text-left text-slate-700 whitespace-nowrap">
                          <div>{t.istDay}</div>
                          <div className="text-[10px] text-slate-400">
                            {t.entryTimeIst.slice(0, 5)} → {t.exitTimeIst.slice(0, 5)} ({t.holdMinutes}m)
                          </div>
                        </td>
                        <td className="px-2 py-2 text-left">
                          <div className="font-semibold text-slate-900">{t.optionSymbol}</div>
                          <div className="text-[10px] text-slate-400">{t.name} · ORB {fmtNum(t.orbLow)}–{fmtNum(t.orbHigh)}</div>
                        </td>
                        <td className="px-2 py-2 text-right text-slate-700">{t.qty}</td>
                        <td className="px-2 py-2 text-right text-slate-800 whitespace-nowrap">
                          ₹{fmtNum(t.avgEntryPrice)} → ₹{fmtNum(t.avgExitPrice)}
                        </td>
                        <td className="px-2 py-2 text-right text-slate-700 whitespace-nowrap">
                          {fmtNum(t.futEntry)} → {fmtNum(t.futExit)}
                        </td>
                        <td className="px-2 py-2 text-right text-slate-600 whitespace-nowrap">
                          {fmtNum(t.initialFutSl)} → {fmtNum(t.finalTrailSl)}
                        </td>
                        <td className="px-2 py-2 text-left font-sans text-slate-700">{t.exitLabel}</td>
                        <td className="px-2 py-2 text-right text-slate-500">₹{Math.round(t.charges.totalChargesRs)}</td>
                        <td className={`px-3 py-2 text-right font-bold whitespace-nowrap ${t.netPnlRs >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                          {fmtSignedRs(t.netPnlRs)}
                          <div className="text-[10px] font-normal">{t.returnPctOnCapital}%</div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* 5c. Live Event Log */}
      {subTab === 'events' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          {snap.events.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-slate-500">No scanner events logged yet.</div>
          ) : (
            <div className="divide-y divide-slate-100 max-h-[460px] overflow-y-auto">
              {snap.events.map((ev) => (
                <div key={ev.id} className="px-4 py-2 flex items-start gap-3 text-xs">
                  <span className="font-mono text-slate-400 shrink-0">{ev.istTime}</span>
                  <span
                    className={`px-1.5 py-0.5 text-[10px] font-bold rounded shrink-0 ${
                      ev.kind === 'ENTRY'
                        ? 'bg-emerald-100 text-emerald-800'
                        : ev.kind === 'EXIT'
                          ? 'bg-indigo-100 text-indigo-800'
                          : ev.kind === 'WATCH'
                            ? 'bg-sky-100 text-sky-800'
                            : ev.kind === 'SKIP'
                              ? 'bg-orange-100 text-orange-800'
                              : 'bg-slate-100 text-slate-700'
                    }`}
                  >
                    {ev.kind}
                  </span>
                  <span className="font-mono font-bold text-slate-800 shrink-0">{ev.name}</span>
                  <span className="text-slate-600">{ev.message}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
