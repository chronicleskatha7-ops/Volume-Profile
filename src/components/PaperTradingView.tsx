import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Download,
  Lock,
  PauseCircle,
  PlayCircle,
  RotateCcw,
  Settings2,
  ShieldCheck,
  Target,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';

interface AutoPaperConfig {
  autoEnabled: boolean;
  startingCapitalRs: number;
  lots: number;
  maxTradesPerDay: number;
  dailyLossLimitRs: number;
  slippagePerUnitRs: number;
}

interface ChargeBreakdown {
  brokerageRs: number;
  sttRs: number;
  exchangeTxnRs: number;
  sebiFeeRs: number;
  stampDutyRs: number;
  gstRs: number;
  totalChargesRs: number;
}

interface PaperExecutionLeg {
  tsIso: string;
  istTime: string;
  side: 'BUY' | 'SELL';
  qty: number;
  lots: number;
  price: number;
  tag: 'ENTRY' | 'T1_PARTIAL' | 'SL' | 'TSL' | 'T2' | 'EOD' | 'MANUAL' | 'ROLLOVER';
  futPrice: number;
}

interface EntryContextSnapshot {
  bullScore: number;
  bearScore: number;
  maxScore: number;
  timeRegime: string;
  timeRegimeLabel: string;
  writerTrap: string;
  positioning: string;
  pcrOi: number | null;
  atmIv: number | null;
  ivTrend: string;
  basisPts: number | null;
  depthImbalancePct: number | null;
  sessionCvdLots: number | null;
  atr5m: number | null;
  compressionRatio: number | null;
  whyBuy: string[];
}

interface OpenPaperPosition {
  id: string;
  istDay: string;
  entryTsIso: string;
  entryTimeIst: string;
  action: 'BUY_CE' | 'BUY_PE';
  contractSymbol: string;
  contractToken: string;
  strike: number;
  strikeChoice: 'ATM' | 'ITM1';
  expiry: string;
  lotsize: number;
  initialLots: number;
  remainingLots: number;
  initialQty: number;
  remainingQty: number;
  avgEntryPrice: number;
  rawEntryAsk: number;
  entrySlippageRs: number;
  capitalDeployedRs: number;
  futEntry: number;
  futSlInitial: number;
  activeFutSl: number;
  futT1: number;
  futT2: number;
  atrAtEntry: number;
  optSlRef: number;
  optT1Ref: number;
  optT2Ref: number;
  rr1: number;
  tslStage: 'INITIAL' | 'COST_BE' | 'TRAILING';
  hitT1: boolean;
  partialGrossPnlRs: number;
  partialSellTurnoverRs: number;
  currentOptBid: number;
  currentOptLtp: number;
  currentFutPrice: number;
  unrealizedGrossRs: number;
  estExitChargesRs: number;
  unrealizedNetRs: number;
  mfeRs: number;
  maeRs: number;
  lastUpdatedIst: string;
  executions: PaperExecutionLeg[];
  context: EntryContextSnapshot;
}

interface ClosedPaperTrade {
  id: string;
  istDay: string;
  entryTsIso: string;
  entryTimeIst: string;
  exitTsIso: string;
  exitTimeIst: string;
  holdMinutes: number;
  action: 'BUY_CE' | 'BUY_PE';
  contractSymbol: string;
  strike: number;
  strikeChoice: 'ATM' | 'ITM1';
  expiry: string;
  lotsize: number;
  lots: number;
  qty: number;
  avgEntryPrice: number;
  avgExitPrice: number;
  futEntry: number;
  futExit: number;
  futSlInitial: number;
  futT1: number;
  futT2: number;
  hitT1: boolean;
  tslStage: 'INITIAL' | 'COST_BE' | 'TRAILING';
  exitReason: string;
  grossPnlRs: number;
  charges: ChargeBreakdown;
  netPnlRs: number;
  returnPctOnCapital: number;
  rMultiple: number;
  mfeRs: number;
  maeRs: number;
  executions: PaperExecutionLeg[];
  context: EntryContextSnapshot;
}

interface EquityPoint {
  tsIso: string;
  label: string;
  equityRs: number;
  netPnlRs: number;
}

interface BucketStat {
  key: string;
  label: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netPnlRs: number;
  avgPnlRs: number;
}

interface DailyStat {
  date: string;
  trades: number;
  wins: number;
  losses: number;
  grossPnlRs: number;
  chargesRs: number;
  netPnlRs: number;
}

interface AutoPaperAnalytics {
  totalTrades: number;
  wins: number;
  losses: number;
  breakeven: number;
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
  currentStreak: number;
  maxWinStreak: number;
  maxLossStreak: number;
  bySide: BucketStat[];
  byStrikeChoice: BucketStat[];
  byExitReason: BucketStat[];
  byTimeRegime: BucketStat[];
  daily: DailyStat[];
  equityCurve: EquityPoint[];
}

interface AutoPaperDailySummary {
  todayDate: string;
  todayTrades: number;
  maxTradesPerDay: number;
  tradesRemaining: number;
  todayWins: number;
  todayLosses: number;
  todayGrossPnlRs: number;
  todayChargesRs: number;
  todayNetPnlRs: number;
  dailyLossLimitRs: number;
  remainingRiskBudgetRs: number;
  riskUsedPct: number;
  dailyLocked: boolean;
  dailyLockReason: string | null;
  postCloseReady: boolean;
}

interface AutoPaperSnapshot {
  config: AutoPaperConfig;
  updatedAtIso: string;
  updatedIst: string;
  istDay: string;
  marketPhase: string;
  statusLabel: string;
  optionWsSubscribed?: boolean;
  lastFeedSource?: 'WEBSOCKET' | 'REST';
  cashBalanceRs: number;
  capitalDeployedRs: number;
  equityRs: number;
  realizedNetPnlRs: number;
  todayTrades: number;
  todayNetPnlRs: number;
  dailyLocked: boolean;
  dailyLockReason: string | null;
  dailySummary?: AutoPaperDailySummary;
  openPosition: OpenPaperPosition | null;
  closedTrades: ClosedPaperTrade[];
  analytics: AutoPaperAnalytics;
}

function fmtRs(v: number | null | undefined, digits = 0): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const sign = v < 0 ? '−' : '';
  return `${sign}₹${Math.abs(v).toLocaleString('en-IN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

function fmtSignedRs(v: number | null | undefined, digits = 0): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const prefix = v > 0 ? '+' : v < 0 ? '−' : '';
  return `${prefix}₹${Math.abs(v).toLocaleString('en-IN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

function fmtNum(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v.toLocaleString('en-IN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function pnlTone(v: number): string {
  if (v > 0) return 'text-emerald-700';
  if (v < 0) return 'text-rose-700';
  return 'text-slate-900';
}

export function PaperTradingView() {
  const [snap, setSnap] = useState<AutoPaperSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmSquareOff, setConfirmSquareOff] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const [draft, setDraft] = useState<AutoPaperConfig | null>(null);

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch('/api/auto-paper/state', { cache: 'no-store' });
      if (res.ok) {
        const data = (await res.json()) as AutoPaperSnapshot;
        setSnap(data);
        setError(null);
      }
    } catch {
      // keep previous snapshot
    }
  }, []);

  useEffect(() => {
    const es = new EventSource('/api/auto-paper/stream');
    es.onmessage = (evt) => {
      try {
        const next = JSON.parse(evt.data) as AutoPaperSnapshot;
        setSnap(next);
        setError(null);
      } catch {
        // ignore heartbeat frames
      }
    };
    es.onerror = () => {
      void fetchState();
    };
    return () => {
      es.close();
    };
  }, [fetchState]);

  useEffect(() => {
    if (showSettings && snap && !draft) {
      setDraft({ ...snap.config });
    }
    if (!showSettings) {
      setDraft(null);
    }
  }, [showSettings, snap, draft]);

  const updateConfig = useCallback(async (patch: Partial<AutoPaperConfig>) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/auto-paper/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = (await res.json()) as AutoPaperSnapshot & { error?: string };
      if (!res.ok) {
        setError(data.error || 'Failed to update automation settings.');
        return;
      }
      setSnap(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error updating settings.');
    } finally {
      setBusy(false);
    }
  }, []);

  const handleSaveSettings = useCallback(async () => {
    if (!draft) return;
    await updateConfig(draft);
    setShowSettings(false);
  }, [draft, updateConfig]);

  const handleSquareOff = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/auto-paper/square-off', { method: 'POST' });
      const data = (await res.json()) as AutoPaperSnapshot & { error?: string };
      if (!res.ok) {
        setError(data.error || 'Failed to square off active position.');
        return;
      }
      setSnap(data);
      setConfirmSquareOff(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error squaring off position.');
    } finally {
      setBusy(false);
    }
  }, []);

  const handleReset = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/auto-paper/reset', { method: 'POST' });
      const data = (await res.json()) as AutoPaperSnapshot & { error?: string };
      if (!res.ok) {
        setError(data.error || 'Failed to reset paper account.');
        return;
      }
      setSnap(data);
      setConfirmReset(false);
      setExpandedId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error resetting account.');
    } finally {
      setBusy(false);
    }
  }, []);

  const config = snap?.config;
  const analytics = snap?.analytics;
  const pos = snap?.openPosition ?? null;

  const statusBadgeClass = !config?.autoEnabled
    ? 'bg-slate-200 text-slate-800 border-slate-300'
    : pos
      ? 'bg-emerald-600 text-white border-emerald-700'
      : snap?.dailyLocked
        ? 'bg-rose-600 text-white border-rose-700'
        : snap?.marketPhase === 'LIVE'
          ? 'bg-teal-600 text-white border-teal-700'
          : 'bg-slate-800 text-white border-slate-900';

  const shortStatus = !config?.autoEnabled
    ? 'PAUSED'
    : pos
      ? 'IN TRADE'
      : snap?.dailyLocked
        ? 'LOCKED'
        : snap?.marketPhase === 'LIVE'
          ? 'AUTO ON'
          : 'STANDBY';

  const unrealizedNet = pos?.unrealizedNetRs ?? 0;

  return (
    <div className="space-y-2.5">
      {/* 1. Account & Automation Header */}
      <section className="bg-white rounded-lg border border-slate-200 p-3.5 sm:p-4 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-bold tracking-wide ${statusBadgeClass}`}>
                <ShieldCheck className="w-3.5 h-3.5" />
                {shortStatus}
              </span>
              <h1 className="text-base sm:text-lg font-bold text-slate-900 tracking-tight truncate">
                Automated Paper Trading & Analytics
              </h1>
              <span className="text-[11px] font-mono text-slate-500">
                {snap?.statusLabel ?? 'Connecting...'}
              </span>
            </div>
            <p className="text-xs text-slate-600">
              Fully automated on server boot using real-life Bid/Ask fills, slippage, spread &amp; drift guards, 15m post-exit cooldown, exact NSE F&amp;O charges, 50% T1 partial booking, breakeven runner hold, and 15:15 IST hard exit.
              {snap && (
                <span className="ml-2 font-mono text-[11px] text-slate-500">
                  Updated {snap.updatedIst} IST · {snap.istDay}
                </span>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={busy || !config}
              onClick={() => { void updateConfig({ autoEnabled: !config?.autoEnabled }); }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md border transition-colors cursor-pointer disabled:opacity-50 ${
                config?.autoEnabled
                  ? 'bg-emerald-50 border-emerald-300 text-emerald-900 hover:bg-emerald-100'
                  : 'bg-slate-900 border-slate-900 text-white hover:bg-slate-800'
              }`}
            >
              {config?.autoEnabled ? <PauseCircle className="w-3.5 h-3.5" /> : <PlayCircle className="w-3.5 h-3.5" />}
              {config?.autoEnabled ? 'Auto Enabled' : 'Resume Auto'}
            </button>

            <button
              type="button"
              onClick={() => setShowSettings((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-md border transition-colors cursor-pointer ${
                showSettings
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              <Settings2 className="w-3.5 h-3.5" />
              Settings
            </button>

            <a
              href="/api/auto-paper/export"
              download="profilecheck-auto-paper-trades.csv"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-md border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              Export CSV
            </a>

            {!confirmReset ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmReset(true)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-md border border-rose-200 bg-white text-rose-700 hover:bg-rose-50 transition-colors cursor-pointer disabled:opacity-50"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Reset
              </button>
            ) : (
              <div className="inline-flex items-center gap-1 bg-rose-50 border border-rose-300 rounded-md px-2 py-1">
                <span className="text-[11px] font-semibold text-rose-900 mr-1">Clear all trades?</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => { void handleReset(); }}
                  className="px-2 py-0.5 text-[11px] font-bold bg-rose-600 text-white rounded hover:bg-rose-700 cursor-pointer"
                >
                  Confirm
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmReset(false)}
                  className="px-1.5 py-0.5 text-[11px] font-semibold text-slate-700 hover:text-slate-900 cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Account Balance Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 pt-2.5 border-t border-slate-100">
          <MetricBox
            label="Total Equity"
            value={fmtRs(snap?.equityRs)}
            sub={`Start ${fmtRs(config?.startingCapitalRs)}`}
          />
          <MetricBox
            label="Available Cash"
            value={fmtRs(snap?.cashBalanceRs)}
            sub={`Max/Day ${config?.maxTradesPerDay ?? 2}`}
          />
          <MetricBox
            label="Deployed Capital"
            value={fmtRs(snap?.capitalDeployedRs)}
            sub={pos ? `${pos.remainingLots}L (${pos.remainingQty} qty)` : 'No open exposure'}
          />
          <MetricBox
            label="Unrealized MTM (Net)"
            value={fmtSignedRs(unrealizedNet)}
            valueClass={pnlTone(unrealizedNet)}
            sub={pos ? `Gross ${fmtSignedRs(pos.unrealizedGrossRs)}` : 'Flat'}
          />
          <MetricBox
            label="Realized Net P&L"
            value={fmtSignedRs(analytics?.netPnlRs ?? 0)}
            valueClass={pnlTone(analytics?.netPnlRs ?? 0)}
            sub={`Return ${(analytics?.returnPct ?? 0) >= 0 ? '+' : ''}${fmtNum(analytics?.returnPct ?? 0, 2)}%`}
          />
          <MetricBox
            label="Total Charges"
            value={fmtRs(analytics?.totalChargesRs ?? 0, 2)}
            sub={`Today ${snap?.todayTrades ?? 0}/${config?.maxTradesPerDay ?? 2} · ${fmtSignedRs(snap?.todayNetPnlRs ?? 0)}`}
          />
        </div>

        {/* Collapsible Settings Drawer */}
        {showSettings && draft && (
          <div className="bg-slate-50 border border-slate-200 rounded-md p-3 flex flex-wrap items-end gap-3 text-xs">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold text-slate-600">Starting Capital (₹)</span>
              <input
                type="number"
                min={10000}
                step={10000}
                value={draft.startingCapitalRs}
                onChange={(e) => setDraft({ ...draft, startingCapitalRs: Math.max(10000, Number(e.target.value) || 100000) })}
                className="w-28 font-mono font-bold bg-white border border-slate-300 rounded px-2 py-1 text-slate-900"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold text-slate-600">Lots / Trade</span>
              <input
                type="number"
                min={1}
                max={20}
                step={1}
                value={draft.lots}
                onChange={(e) => setDraft({ ...draft, lots: Math.max(1, Math.min(20, Math.round(Number(e.target.value) || 2))) })}
                className="w-20 font-mono font-bold bg-white border border-slate-300 rounded px-2 py-1 text-slate-900"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold text-slate-600">Max Trades / Day</span>
              <input
                type="number"
                min={1}
                max={10}
                step={1}
                value={draft.maxTradesPerDay}
                onChange={(e) => setDraft({ ...draft, maxTradesPerDay: Math.max(1, Math.min(10, Math.round(Number(e.target.value) || 2))) })}
                className="w-24 font-mono font-bold bg-white border border-slate-300 rounded px-2 py-1 text-slate-900"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold text-slate-600">Daily Loss Lock (₹)</span>
              <input
                type="number"
                min={500}
                step={500}
                value={draft.dailyLossLimitRs}
                onChange={(e) => setDraft({ ...draft, dailyLossLimitRs: Math.max(500, Math.round(Number(e.target.value) || 5000)) })}
                className="w-28 font-mono font-bold bg-white border border-slate-300 rounded px-2 py-1 text-slate-900"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold text-slate-600">Slippage (₹/unit)</span>
              <input
                type="number"
                min={0}
                max={5}
                step={0.1}
                value={draft.slippagePerUnitRs}
                onChange={(e) => setDraft({ ...draft, slippagePerUnitRs: Math.max(0, Math.min(5, Number(e.target.value) || 0)) })}
                className="w-24 font-mono font-bold bg-white border border-slate-300 rounded px-2 py-1 text-slate-900"
              />
            </label>
            <div className="flex items-center gap-2 ml-auto">
              <span className="text-[11px] text-slate-500 hidden sm:inline">Use ≥ 2 lots for live 50% T1 partial booking</span>
              <button
                type="button"
                disabled={busy}
                onClick={() => { void handleSaveSettings(); }}
                className="px-3 py-1.5 bg-slate-900 text-white font-semibold rounded-md hover:bg-slate-800 cursor-pointer disabled:opacity-50"
              >
                Save Settings
              </button>
            </div>
          </div>
        )}

        {snap?.dailyLocked && (
          <div className="text-xs text-rose-900 bg-rose-50 border border-rose-300 rounded-md px-3 py-2 flex items-center gap-2 font-medium">
            <Lock className="w-3.5 h-3.5 text-rose-600 shrink-0" />
            <span>
              <strong>Daily Risk Lock Active:</strong> {snap.dailyLockReason}. Auto-entries are paused until the next trading session.
            </span>
          </div>
        )}

        {error && (
          <div className="text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-md px-3 py-2 flex items-center gap-2">
            <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
            <span>{error}</span>
          </div>
        )}
      </section>

      {/* 1b. Today's Session Summary & Risk Budget */}
      {snap?.dailySummary && (
        <section className={`rounded-lg border px-3.5 py-2.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 ${
          snap.dailySummary.dailyLocked
            ? 'bg-rose-50/70 border-rose-300'
            : snap.dailySummary.postCloseReady
              ? 'bg-slate-900 border-slate-900 text-white'
              : 'bg-white border-slate-200'
        }`}>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
            <div className="flex items-center gap-1.5">
              <span className={`text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded border ${
                snap.dailySummary.dailyLocked
                  ? 'bg-rose-600 text-white border-rose-700'
                  : snap.dailySummary.postCloseReady
                    ? 'bg-teal-500 text-white border-teal-400'
                    : 'bg-slate-100 text-slate-700 border-slate-200'
              }`}>
                {snap.dailySummary.dailyLocked
                  ? 'LOSS / TRADE LOCKED'
                  : snap.dailySummary.postCloseReady
                    ? 'SESSION RECAP'
                    : 'TODAY RISK BUDGET'}
              </span>
              <span className={`font-mono font-semibold ${snap.dailySummary.postCloseReady ? 'text-slate-200' : 'text-slate-700'}`}>
                {snap.dailySummary.todayDate}
              </span>
            </div>

            <span className={`font-mono ${snap.dailySummary.postCloseReady ? 'text-slate-200' : 'text-slate-600'}`}>
              Trades: <strong className={snap.dailySummary.postCloseReady ? 'text-white' : 'text-slate-900'}>
                {snap.dailySummary.todayTrades}/{snap.dailySummary.maxTradesPerDay}
              </strong>{' '}
              ({snap.dailySummary.todayWins}W/{snap.dailySummary.todayLosses}L · {snap.dailySummary.tradesRemaining} left)
            </span>

            <span className={`font-mono ${snap.dailySummary.postCloseReady ? 'text-slate-200' : 'text-slate-600'}`}>
              Gross: <strong className={snap.dailySummary.postCloseReady ? 'text-white' : pnlTone(snap.dailySummary.todayGrossPnlRs)}>
                {fmtSignedRs(snap.dailySummary.todayGrossPnlRs)}
              </strong>
              {' · '}Fees: <strong className={snap.dailySummary.postCloseReady ? 'text-slate-100' : 'text-slate-800'}>
                {fmtRs(snap.dailySummary.todayChargesRs, 2)}
              </strong>
              {' · '}Net: <strong className={
                snap.dailySummary.postCloseReady
                  ? snap.dailySummary.todayNetPnlRs >= 0 ? 'text-emerald-300' : 'text-rose-300'
                  : pnlTone(snap.dailySummary.todayNetPnlRs)
              }>
                {fmtSignedRs(snap.dailySummary.todayNetPnlRs)}
              </strong>
            </span>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <div className="flex items-center gap-2">
              <svg viewBox="0 0 120 10" className="w-28 h-2.5 shrink-0" role="img" aria-label="Daily loss limit used">
                <rect x={0} y={2} width={120} height={6} rx={3} fill={snap.dailySummary.postCloseReady ? '#334155' : '#e2e8f0'} />
                <rect
                  x={0}
                  y={2}
                  width={Math.max(0, Math.min(120, (snap.dailySummary.riskUsedPct / 100) * 120))}
                  height={6}
                  rx={3}
                  fill={snap.dailySummary.riskUsedPct >= 100 ? '#e11d48' : snap.dailySummary.riskUsedPct >= 60 ? '#f59e0b' : '#10b981'}
                />
              </svg>
              <span className={`font-mono text-[11px] whitespace-nowrap ${snap.dailySummary.postCloseReady ? 'text-slate-200' : 'text-slate-600'}`}>
                Risk left: <strong className={snap.dailySummary.postCloseReady ? 'text-white' : 'text-slate-900'}>
                  {fmtRs(snap.dailySummary.remainingRiskBudgetRs)}
                </strong>/{fmtRs(snap.dailySummary.dailyLossLimitRs)}
              </span>
            </div>
          </div>
        </section>
      )}

      {/* 2. Active Open Position Card */}
      {pos ? (
        <section className={`bg-white rounded-lg border-2 overflow-hidden ${pos.action === 'BUY_CE' ? 'border-emerald-500' : 'border-rose-500'}`}>
          <div className={`px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 border-b ${
            pos.action === 'BUY_CE' ? 'bg-emerald-50 border-emerald-200' : 'bg-rose-50 border-rose-200'
          }`}>
            <div className="flex flex-wrap items-center gap-2">
              <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-bold text-white ${
                pos.action === 'BUY_CE' ? 'bg-emerald-600' : 'bg-rose-600'
              }`}>
                {pos.action === 'BUY_CE' ? <ArrowUpRight className="w-3.5 h-3.5" /> : <ArrowDownRight className="w-3.5 h-3.5" />}
                {pos.action === 'BUY_CE' ? 'BUY CE' : 'BUY PE'}
              </span>
              <span className="font-mono text-sm font-bold text-slate-900">{pos.contractSymbol}</span>
              <span className="text-[11px] font-mono bg-white border border-slate-300 rounded px-1.5 py-0.5 text-slate-700">
                {pos.strikeChoice} · Exp {pos.expiry} · Rem {pos.remainingQty}/{pos.initialQty} qty ({pos.remainingLots}/{pos.initialLots}L)
              </span>
              <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${
                pos.tslStage === 'TRAILING'
                  ? 'bg-teal-50 text-teal-800 border-teal-300'
                  : pos.tslStage === 'COST_BE'
                    ? 'bg-amber-50 text-amber-800 border-amber-300'
                    : 'bg-slate-100 text-slate-700 border-slate-300'
              }`}>
                TSL: {pos.tslStage}
              </span>
              <span className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${
                snap?.optionWsSubscribed
                  ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                  : 'bg-white text-slate-600 border-slate-300'
              }`}>
                {snap?.optionWsSubscribed ? 'WS LIVE' : snap?.lastFeedSource === 'WEBSOCKET' ? 'WS SYNC' : 'REST 15s'}
              </span>
            </div>

            <div className="flex items-center gap-2">
              {!confirmSquareOff ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmSquareOff(true)}
                  className="px-3 py-1 text-xs font-semibold bg-slate-900 text-white rounded-md hover:bg-slate-800 cursor-pointer disabled:opacity-50"
                >
                  Square Off Now
                </button>
              ) : (
                <div className="inline-flex items-center gap-1 bg-white border border-rose-300 rounded-md px-2 py-0.5">
                  <span className="text-[11px] font-semibold text-rose-800">Exit at live bid?</span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => { void handleSquareOff(); }}
                    className="px-2 py-0.5 text-[11px] font-bold bg-rose-600 text-white rounded hover:bg-rose-700 cursor-pointer"
                  >
                    Confirm
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmSquareOff(false)}
                    className="px-1.5 py-0.5 text-[11px] font-semibold text-slate-600 hover:text-slate-900 cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="p-4 space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
              <MetricBox label="Avg Fill (Ask+Slip)" value={fmtRs(pos.avgEntryPrice, 2)} sub={`Raw Ask ${fmtRs(pos.rawEntryAsk, 2)}`} />
              <MetricBox label="Live Bid / LTP" value={fmtRs(pos.currentOptBid, 2)} sub={`LTP ${fmtRs(pos.currentOptLtp, 2)}`} />
              <MetricBox label="Futures Price" value={fmtNum(pos.currentFutPrice, 1)} sub={`Entry ${fmtNum(pos.futEntry, 1)}`} />
              <MetricBox label="Live Gross MTM" value={fmtSignedRs(pos.unrealizedGrossRs)} valueClass={pnlTone(pos.unrealizedGrossRs)} sub={`Est Fees ${fmtRs(pos.estExitChargesRs, 2)}`} />
              <MetricBox label="Live Net MTM" value={fmtSignedRs(pos.unrealizedNetRs)} valueClass={pnlTone(pos.unrealizedNetRs)} sub={`Entered ${pos.entryTimeIst}`} />
              <MetricBox label="MFE / MAE" value={`${fmtSignedRs(pos.mfeRs)}`} valueClass="text-emerald-700" sub={`MAE ${fmtSignedRs(pos.maeRs)}`} />
            </div>

            <PositionLevelGauge pos={pos} />

            {/* Execution Legs */}
            <div className="bg-slate-50 border border-slate-200 rounded-md px-3 py-2">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1.5">Execution Legs</div>
              <div className="flex flex-wrap gap-2 text-[11px] font-mono">
                {pos.executions.map((leg, i) => (
                  <span
                    key={i}
                    className={`inline-flex items-center gap-1.5 px-2 py-1 rounded border bg-white ${
                      leg.side === 'BUY' ? 'border-emerald-200 text-emerald-900' : 'border-rose-200 text-rose-900'
                    }`}
                  >
                    <strong>{leg.tag}</strong>
                    <span>{leg.side} {leg.qty} @ ₹{leg.price.toFixed(2)}</span>
                    <span className="text-slate-400">({leg.istTime})</span>
                  </span>
                ))}
              </div>
            </div>
          </div>
        </section>
      ) : (
        <section className="bg-white rounded-lg border border-slate-200 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 text-xs text-slate-700">
            <Activity className="w-4 h-4 text-slate-400 shrink-0" />
            <span>
              <strong className="text-slate-900">No open paper position.</strong>{' '}
              {config?.autoEnabled
                ? `Engine is armed to automatically execute ${config.lots} lot${config.lots > 1 ? 's' : ''} whenever Option Edge fires a live BUY CE / BUY PE signal (09:30–14:45 IST) with realistic Ask+slippage entry.`
                : 'Auto-trading is currently paused. Click Resume Auto to enable automatic live-signal execution.'}
            </span>
          </div>
          <span className="text-[11px] font-mono text-slate-500 shrink-0">
            Slippage: ₹{fmtNum(config?.slippagePerUnitRs ?? 0.5, 2)}/u · Max {config?.maxTradesPerDay ?? 2}/day
          </span>
        </section>
      )}

      {/* 3. 6-KPI Analytics Strip */}
      <section className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-2.5">
        <KpiCard
          label="Win Rate"
          value={analytics && analytics.totalTrades > 0 ? `${analytics.winRatePct.toFixed(1)}%` : '—'}
          sub={`${analytics?.wins ?? 0}W · ${analytics?.losses ?? 0}L · ${analytics?.breakeven ?? 0}BE (${analytics?.totalTrades ?? 0})`}
          tone={(analytics?.winRatePct ?? 0) >= 50 ? 'emerald' : analytics?.totalTrades ? 'rose' : 'slate'}
        />
        <KpiCard
          label="Profit Factor"
          value={
            analytics && analytics.totalTrades > 0
              ? analytics.profitFactor === null
                ? '∞'
                : analytics.profitFactor.toFixed(2)
              : '—'
          }
          sub={`Gross ${fmtSignedRs(analytics?.grossPnlRs ?? 0)}`}
          tone={
            analytics && analytics.totalTrades > 0 && (analytics.profitFactor === null || analytics.profitFactor >= 1.2)
              ? 'emerald'
              : analytics?.totalTrades
                ? 'amber'
                : 'slate'
          }
        />
        <KpiCard
          label="Expectancy"
          value={analytics && analytics.totalTrades > 0 ? fmtSignedRs(analytics.expectancyRs) : '—'}
          sub="Avg net ₹ / trade"
          tone={(analytics?.expectancyRs ?? 0) > 0 ? 'emerald' : (analytics?.expectancyRs ?? 0) < 0 ? 'rose' : 'slate'}
        />
        <KpiCard
          label="Max Drawdown"
          value={analytics && analytics.maxDrawdownRs > 0 ? `−${fmtRs(analytics.maxDrawdownRs)}` : fmtRs(0)}
          sub={`${fmtNum(analytics?.maxDrawdownPct ?? 0, 2)}% peak-to-trough`}
          tone={(analytics?.maxDrawdownPct ?? 0) >= 10 ? 'rose' : 'slate'}
        />
        <KpiCard
          label="Avg Win / Loss"
          value={analytics && analytics.totalTrades > 0 ? fmtSignedRs(analytics.avgWinRs) : '—'}
          sub={`Loss ${analytics && analytics.losses > 0 ? fmtSignedRs(analytics.avgLossRs) : '—'}`}
          tone="slate"
        />
        <KpiCard
          label="Avg Hold & Streak"
          value={analytics && analytics.totalTrades > 0 ? `${analytics.avgHoldMinutes}m` : '—'}
          sub={
            analytics && analytics.totalTrades > 0
              ? `Streak ${analytics.currentStreak > 0 ? `+${analytics.currentStreak}W` : analytics.currentStreak < 0 ? `${analytics.currentStreak}L` : '0'} · Best ${fmtSignedRs(analytics.bestTradeRs)}`
              : 'No closed trades yet'
          }
          tone="slate"
        />
      </section>

      {/* 4. Equity Curve & Daily Net P&L Charts */}
      <section className="grid grid-cols-1 xl:grid-cols-3 gap-2.5">
        <div className="xl:col-span-2 bg-white rounded-lg border border-slate-200 p-3.5 sm:p-4">
          <div className="flex items-center justify-between mb-2">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
              {(analytics?.netPnlRs ?? 0) >= 0 ? (
                <TrendingUp className="w-3.5 h-3.5 text-emerald-600" />
              ) : (
                <TrendingDown className="w-3.5 h-3.5 text-rose-600" />
              )}
              Equity Curve (Net After Charges)
            </h2>
            <span className="text-[11px] font-mono text-slate-500">
              Start {fmtRs(config?.startingCapitalRs ?? 100000)} → Now {fmtRs(snap?.equityRs ?? 100000)}
            </span>
          </div>
          <EquityCurveChart
            points={analytics?.equityCurve ?? []}
            startingCapital={config?.startingCapitalRs ?? 100000}
          />
        </div>

        <div className="bg-white rounded-lg border border-slate-200 p-3.5 sm:p-4">
          <div className="flex items-center justify-between mb-2">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700">
              Daily Net P&amp;L
            </h2>
            <span className="text-[11px] font-mono text-slate-500">
              {analytics?.daily.length ?? 0} day{(analytics?.daily.length ?? 0) === 1 ? '' : 's'}
            </span>
          </div>
          <DailyPnlChart daily={analytics?.daily ?? []} />
        </div>
      </section>

      {/* 5. Analytical Breakdowns Grid */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2.5">
        <BreakdownCard title="CE vs PE" buckets={analytics?.bySide ?? []} />
        <BreakdownCard title="ATM vs ITM1" buckets={analytics?.byStrikeChoice ?? []} />
        <BreakdownCard title="By Exit Reason" buckets={analytics?.byExitReason ?? []} />
        <BreakdownCard title="By Time Regime" buckets={analytics?.byTimeRegime ?? []} />
      </section>

      {/* 6. Saved Trade Journal Table */}
      <section className="bg-white rounded-lg border border-slate-200 overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700">
            Saved Trade Journal &amp; Execution Audit
          </h2>
          <span className="text-[11px] font-mono text-slate-500">
            {snap?.closedTrades.length ?? 0} saved trade{(snap?.closedTrades.length ?? 0) === 1 ? '' : 's'} · Click any row for charges &amp; entry context
          </span>
        </div>

        {(snap?.closedTrades.length ?? 0) === 0 ? (
          <div className="px-4 py-8 text-center text-xs text-slate-500 space-y-1">
            <p className="font-semibold text-slate-700">No closed paper trades saved yet.</p>
            <p>
              Keep the app running during market hours (<span className="font-mono">09:15–15:30 IST</span>). Every automated trade, partial booking, trailing stop, exact NSE charge breakdown, and entry context snapshot will be saved permanently here.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[11px] font-mono border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase text-[10px] text-left">
                  <th className="px-3 py-2 w-7"></th>
                  <th className="px-2 py-2">Date / Time</th>
                  <th className="px-2 py-2">Contract</th>
                  <th className="px-2 py-2 text-right">Qty</th>
                  <th className="px-2 py-2 text-right">Entry → Exit</th>
                  <th className="px-2 py-2 text-right">Gross</th>
                  <th className="px-2 py-2 text-right">Charges</th>
                  <th className="px-2 py-2 text-right">Net P&amp;L</th>
                  <th className="px-2 py-2 text-right">R</th>
                  <th className="px-2 py-2 text-right">Hold</th>
                  <th className="px-3 py-2">Exit Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {snap!.closedTrades.map((t) => {
                  const isOpen = expandedId === t.id;
                  return (
                    <TradeJournalRow
                      key={t.id}
                      trade={t}
                      expanded={isOpen}
                      onToggle={() => setExpandedId(isOpen ? null : t.id)}
                    />
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function MetricBox({
  label,
  value,
  sub,
  valueClass = 'text-slate-900',
}: {
  label: string;
  value: string;
  sub: string;
  valueClass?: string;
}) {
  return (
    <div className="bg-slate-50 border border-slate-200/80 rounded-md px-2.5 py-2 min-w-0">
      <div className="text-[10px] uppercase tracking-wider font-semibold text-slate-500 truncate">{label}</div>
      <div className={`text-sm sm:text-[15px] font-mono font-bold tabular-nums truncate ${valueClass}`}>{value}</div>
      <div className="text-[10px] font-mono text-slate-500 truncate">{sub}</div>
    </div>
  );
}

function KpiCard({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: string;
  sub: string;
  tone: 'emerald' | 'rose' | 'amber' | 'slate';
}) {
  const valueTone =
    tone === 'emerald'
      ? 'text-emerald-700'
      : tone === 'rose'
        ? 'text-rose-700'
        : tone === 'amber'
          ? 'text-amber-700'
          : 'text-slate-900';

  return (
    <div className="bg-white rounded-lg border border-slate-200 px-3 py-2.5 min-w-0">
      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 truncate">{label}</div>
      <div className={`text-lg font-mono font-bold tabular-nums mt-0.5 truncate ${valueTone}`}>{value}</div>
      <div className="text-[11px] font-mono text-slate-500 truncate mt-0.5">{sub}</div>
    </div>
  );
}

function PositionLevelGauge({ pos }: { pos: OpenPaperPosition }) {
  const isLong = pos.action === 'BUY_CE';
  const low = Math.min(pos.futSlInitial, pos.activeFutSl, pos.futEntry, pos.futT1, pos.futT2, pos.currentFutPrice);
  const high = Math.max(pos.futSlInitial, pos.activeFutSl, pos.futEntry, pos.futT1, pos.futT2, pos.currentFutPrice);
  const span = Math.max(1, high - low);
  const toX = (price: number) => 20 + ((price - low) / span) * 560;

  const slX = toX(pos.activeFutSl);
  const entryX = toX(pos.futEntry);
  const t1X = toX(pos.futT1);
  const t2X = toX(pos.futT2);
  const curX = toX(pos.currentFutPrice);

  return (
    <div className="bg-slate-50 border border-slate-200 rounded-md px-3 py-2 space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-slate-600">
        <span className="inline-flex items-center gap-1 font-sans font-bold uppercase text-[10px] tracking-wider text-slate-500">
          <Target className="w-3 h-3" />
          Futures Execution Corridor ({isLong ? 'Long CE' : 'Short Bias PE'})
        </span>
        <span>
          Active SL <strong className="text-rose-700">{fmtNum(pos.activeFutSl, 1)}</strong> · Entry{' '}
          <strong className="text-slate-900">{fmtNum(pos.futEntry, 1)}</strong> · T1{' '}
          <strong className="text-emerald-700">{fmtNum(pos.futT1, 1)}</strong> · T2{' '}
          <strong className="text-emerald-800">{fmtNum(pos.futT2, 1)}</strong>
        </span>
      </div>
      <svg viewBox="0 0 600 44" className="w-full h-11 overflow-visible" role="img" aria-label="Futures stop loss to target progress">
        <line x1={20} y1={20} x2={580} y2={20} stroke="#cbd5e1" strokeWidth={4} strokeLinecap="round" />
        <line
          x1={Math.min(slX, entryX)}
          y1={20}
          x2={Math.max(slX, entryX)}
          y2={20}
          stroke="#fb7185"
          strokeWidth={4}
          strokeLinecap="round"
        />
        <line
          x1={Math.min(entryX, t2X)}
          y1={20}
          x2={Math.max(entryX, t2X)}
          y2={20}
          stroke="#34d399"
          strokeWidth={4}
          strokeLinecap="round"
        />
        {/* Level ticks */}
        <circle cx={slX} cy={20} r={4.5} fill="#e11d48" />
        <circle cx={entryX} cy={20} r={4.5} fill="#0f172a" />
        <circle cx={t1X} cy={20} r={4.5} fill={pos.hitT1 ? '#059669' : '#10b981'} />
        <circle cx={t2X} cy={20} r={4.5} fill="#047857" />
        {/* Current futures marker */}
        <polygon points={`${curX},6 ${curX - 5},14 ${curX + 5},14`} fill="#0f766e" />
        <line x1={curX} y1={14} x2={curX} y2={26} stroke="#0f766e" strokeWidth={2.5} />
        <text x={slX} y={38} textAnchor="middle" fontSize="9" fill="#be123c" fontFamily="monospace" fontWeight="700">SL</text>
        <text x={entryX} y={38} textAnchor="middle" fontSize="9" fill="#0f172a" fontFamily="monospace" fontWeight="700">ENT</text>
        <text x={t1X} y={38} textAnchor="middle" fontSize="9" fill="#047857" fontFamily="monospace" fontWeight="700">T1</text>
        <text x={t2X} y={38} textAnchor="middle" fontSize="9" fill="#065f46" fontFamily="monospace" fontWeight="700">T2</text>
      </svg>
    </div>
  );
}

function EquityCurveChart({ points, startingCapital }: { points: EquityPoint[]; startingCapital: number }) {
  const geom = useMemo(() => {
    if (points.length < 2) return null;
    const width = 640;
    const height = 180;
    const padL = 56;
    const padR = 14;
    const padT = 14;
    const padB = 26;
    const innerW = width - padL - padR;
    const innerH = height - padT - padB;

    const vals = points.map((p) => p.equityRs);
    vals.push(startingCapital);
    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const pad = Math.max(1000, (maxV - minV) * 0.15);
    const yMin = minV - pad;
    const yMax = maxV + pad;

    const toX = (idx: number) => padL + (idx / (points.length - 1)) * innerW;
    const toY = (val: number) => padT + ((yMax - val) / (yMax - yMin)) * innerH;

    const linePts = points.map((p, i) => `${toX(i).toFixed(1)},${toY(p.equityRs).toFixed(1)}`).join(' ');
    const areaPts = `${padL},${(padT + innerH).toFixed(1)} ${linePts} ${toX(points.length - 1).toFixed(1)},${(padT + innerH).toFixed(1)}`;
    const baseY = toY(startingCapital);
    const last = points[points.length - 1];
    const positive = last.equityRs >= startingCapital;

    return { width, height, padL, padR, padT, innerH, innerW, yMin, yMax, baseY, linePts, areaPts, positive, last, toX, toY };
  }, [points, startingCapital]);

  if (!geom) {
    return (
      <div className="h-[180px] flex items-center justify-center bg-slate-50 rounded-md border border-dashed border-slate-200 text-xs text-slate-500">
        Equity curve plots automatically after the first closed paper trade.
      </div>
    );
  }

  const stroke = geom.positive ? '#059669' : '#e11d48';
  const fill = geom.positive ? '#10b981' : '#f43f5e';
  const lastX = geom.toX(points.length - 1);
  const lastY = geom.toY(geom.last.equityRs);

  return (
    <svg viewBox={`0 0 ${geom.width} ${geom.height}`} className="w-full h-[180px]" role="img" aria-label="Paper trading equity curve">
      <line x1={geom.padL} y1={geom.baseY} x2={geom.width - geom.padR} y2={geom.baseY} stroke="#94a3b8" strokeDasharray="4 4" strokeWidth={1} />
      <polygon points={geom.areaPts} fill={fill} fillOpacity={0.1} />
      <polyline points={geom.linePts} fill="none" stroke={stroke} strokeWidth={2} strokeLinejoin="round" />
      <circle cx={lastX} cy={lastY} r={3.5} fill={stroke} />
      <text x={geom.padL - 6} y={geom.padT + 4} textAnchor="end" fontSize="9.5" fill="#64748b" fontFamily="monospace">
        ₹{Math.round(geom.yMax / 1000)}k
      </text>
      <text x={geom.padL - 6} y={geom.baseY + 3} textAnchor="end" fontSize="9.5" fill="#334155" fontFamily="monospace" fontWeight="700">
        ₹{Math.round(startingCapital / 1000)}k
      </text>
      <text x={geom.padL - 6} y={geom.padT + geom.innerH} textAnchor="end" fontSize="9.5" fill="#64748b" fontFamily="monospace">
        ₹{Math.round(geom.yMin / 1000)}k
      </text>
      <text x={geom.padL} y={geom.height - 8} textAnchor="start" fontSize="9.5" fill="#64748b" fontFamily="monospace">
        {points[0].label}
      </text>
      <text x={geom.width - geom.padR} y={geom.height - 8} textAnchor="end" fontSize="9.5" fill="#64748b" fontFamily="monospace">
        {geom.last.label}
      </text>
    </svg>
  );
}

function DailyPnlChart({ daily }: { daily: DailyStat[] }) {
  const ordered = useMemo(() => [...daily].reverse().slice(-12), [daily]);

  if (ordered.length === 0) {
    return (
      <div className="h-[180px] flex items-center justify-center bg-slate-50 rounded-md border border-dashed border-slate-200 text-xs text-slate-500">
        Daily P&amp;L bars appear here as sessions complete.
      </div>
    );
  }

  const width = 340;
  const height = 180;
  const padL = 12;
  const padR = 12;
  const padT = 16;
  const padB = 26;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;
  const maxAbs = Math.max(500, ...ordered.map((d) => Math.abs(d.netPnlRs)));
  const zeroY = padT + innerH / 2;
  const barSlot = innerW / ordered.length;
  const barW = Math.max(8, Math.min(28, barSlot * 0.62));

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-[180px]" role="img" aria-label="Daily net P&L bar chart">
      <line x1={padL} y1={zeroY} x2={width - padR} y2={zeroY} stroke="#cbd5e1" strokeWidth={1} />
      {ordered.map((d, idx) => {
        const cx = padL + idx * barSlot + barSlot / 2;
        const barH = Math.max(2, (Math.abs(d.netPnlRs) / maxAbs) * (innerH / 2 - 4));
        const isGain = d.netPnlRs >= 0;
        const y = isGain ? zeroY - barH : zeroY;
        return (
          <g key={d.date}>
            <rect
              x={cx - barW / 2}
              y={y}
              width={barW}
              height={barH}
              rx={2}
              fill={isGain ? '#10b981' : '#f43f5e'}
            >
              <title>{`${d.date}: ${fmtSignedRs(d.netPnlRs)} (${d.trades} trades, ${d.wins}W/${d.losses}L)`}</title>
            </rect>
            <text x={cx} y={height - 8} textAnchor="middle" fontSize="8.5" fill="#64748b" fontFamily="monospace">
              {d.date.slice(5)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function BreakdownCard({ title, buckets }: { title: string; buckets: BucketStat[] }) {
  return (
    <div className="bg-white rounded-lg border border-slate-200 overflow-hidden">
      <div className="px-3 py-2 border-b border-slate-200 bg-slate-50/70">
        <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-700">{title}</h3>
      </div>
      {buckets.length === 0 ? (
        <div className="px-3 py-4 text-[11px] text-slate-400 text-center">No data yet</div>
      ) : (
        <div className="divide-y divide-slate-100">
          {buckets.map((b) => (
            <div key={b.key} className="px-3 py-2 flex items-center justify-between gap-2 text-[11px]">
              <div className="min-w-0">
                <div className="font-semibold text-slate-900 truncate" title={b.label}>{b.label}</div>
                <div className="font-mono text-[10px] text-slate-500">
                  {b.trades}T · {b.wins}W/{b.losses}L ({b.winRatePct.toFixed(0)}%)
                </div>
              </div>
              <div className="text-right font-mono shrink-0">
                <div className={`font-bold ${pnlTone(b.netPnlRs)}`}>{fmtSignedRs(b.netPnlRs)}</div>
                <div className="text-[10px] text-slate-400">avg {fmtSignedRs(b.avgPnlRs)}</div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function TradeJournalRow({
  trade: t,
  expanded,
  onToggle,
}: {
  trade: ClosedPaperTrade;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <>
      <tr onClick={onToggle} className="hover:bg-slate-50 cursor-pointer transition-colors">
        <td className="px-3 py-2 text-slate-400">
          {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        </td>
        <td className="px-2 py-2 whitespace-nowrap text-slate-700">
          <div className="font-semibold text-slate-900">{t.istDay}</div>
          <div className="text-[10px] text-slate-500">{t.entryTimeIst.slice(0, 5)} → {t.exitTimeIst.slice(0, 5)}</div>
        </td>
        <td className="px-2 py-2 whitespace-nowrap">
          <div className="flex items-center gap-1.5">
            <span className={`text-[9px] font-sans font-bold px-1.5 py-0.5 rounded ${
              t.action === 'BUY_CE' ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-rose-50 text-rose-700 border border-rose-200'
            }`}>
              {t.action === 'BUY_CE' ? 'CE' : 'PE'}
            </span>
            <span className="font-bold text-slate-900">{t.contractSymbol}</span>
          </div>
          <div className="text-[10px] text-slate-500">{t.strikeChoice} · {t.lots}L</div>
        </td>
        <td className="px-2 py-2 text-right text-slate-700">{t.qty}</td>
        <td className="px-2 py-2 text-right whitespace-nowrap text-slate-700">
          ₹{t.avgEntryPrice.toFixed(2)} → ₹{t.avgExitPrice.toFixed(2)}
        </td>
        <td className={`px-2 py-2 text-right font-semibold whitespace-nowrap ${pnlTone(t.grossPnlRs)}`}>
          {fmtSignedRs(t.grossPnlRs)}
        </td>
        <td className="px-2 py-2 text-right text-slate-600 whitespace-nowrap">
          {fmtRs(t.charges.totalChargesRs, 2)}
        </td>
        <td className={`px-2 py-2 text-right font-bold whitespace-nowrap ${pnlTone(t.netPnlRs)}`}>
          {fmtSignedRs(t.netPnlRs)}
        </td>
        <td className={`px-2 py-2 text-right whitespace-nowrap ${pnlTone(t.rMultiple)}`}>
          {t.rMultiple >= 0 ? '+' : ''}{t.rMultiple.toFixed(2)}R
        </td>
        <td className="px-2 py-2 text-right text-slate-600 whitespace-nowrap">{t.holdMinutes}m</td>
        <td className="px-3 py-2 whitespace-nowrap font-sans font-semibold text-slate-700">{t.exitReason}</td>
      </tr>

      {expanded && (
        <tr className="bg-slate-50/80">
          <td colSpan={11} className="px-4 py-3 border-t border-slate-200">
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 text-[11px]">
              {/* Itemized Charges */}
              <div className="bg-white border border-slate-200 rounded-md p-2.5 space-y-1">
                <div className="text-[10px] font-sans font-bold uppercase tracking-wider text-slate-500 mb-1">
                  Itemized NSE F&amp;O Charges
                </div>
                <ChargeLine label="Brokerage (₹20/order)" value={t.charges.brokerageRs} />
                <ChargeLine label="STT (0.1% sell)" value={t.charges.sttRs} />
                <ChargeLine label="Exchange Txn (0.03503%)" value={t.charges.exchangeTxnRs} />
                <ChargeLine label="SEBI Fee (₹10/Cr)" value={t.charges.sebiFeeRs} />
                <ChargeLine label="Stamp Duty (0.003% buy)" value={t.charges.stampDutyRs} />
                <ChargeLine label="GST (18%)" value={t.charges.gstRs} />
                <div className="pt-1 border-t border-slate-200 flex justify-between font-bold text-slate-900">
                  <span>Total Charges</span>
                  <span>{fmtRs(t.charges.totalChargesRs, 2)}</span>
                </div>
                <div className="pt-1.5 flex justify-between text-[10px] text-slate-500">
                  <span>MFE: <strong className="text-emerald-700">{fmtSignedRs(t.mfeRs)}</strong></span>
                  <span>MAE: <strong className="text-rose-700">{fmtSignedRs(t.maeRs)}</strong></span>
                  <span>ROI: <strong>{t.returnPctOnCapital >= 0 ? '+' : ''}{t.returnPctOnCapital.toFixed(2)}%</strong></span>
                </div>
              </div>

              {/* Execution Legs */}
              <div className="bg-white border border-slate-200 rounded-md p-2.5 space-y-1.5">
                <div className="text-[10px] font-sans font-bold uppercase tracking-wider text-slate-500">
                  Execution Legs ({t.executions.length})
                </div>
                <div className="space-y-1">
                  {t.executions.map((leg, i) => (
                    <div key={i} className="flex items-center justify-between gap-2 text-[10px] bg-slate-50 border border-slate-100 rounded px-2 py-1">
                      <span className={`font-bold ${leg.side === 'BUY' ? 'text-emerald-700' : 'text-rose-700'}`}>
                        {leg.tag} · {leg.side} {leg.qty}
                      </span>
                      <span className="text-slate-800">₹{leg.price.toFixed(2)} (Fut {leg.futPrice.toFixed(1)})</span>
                      <span className="text-slate-400">{leg.istTime}</span>
                    </div>
                  ))}
                </div>
                <div className="pt-1 border-t border-slate-100 text-[10px] text-slate-600 flex justify-between">
                  <span>Fut: {fmtNum(t.futEntry, 1)} → {fmtNum(t.futExit, 1)}</span>
                  <span>SL {fmtNum(t.futSlInitial, 1)} · T1 {fmtNum(t.futT1, 1)}</span>
                </div>
              </div>

              {/* Entry Context Snapshot */}
              <div className="bg-white border border-slate-200 rounded-md p-2.5 space-y-1.5 font-sans">
                <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                  Entry Context Snapshot
                </div>
                <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-[10px] font-mono text-slate-700">
                  <span>Score: <strong>{t.context.bullScore}/{t.context.bearScore}</strong> (/{t.context.maxScore})</span>
                  <span>PCR: <strong>{fmtNum(t.context.pcrOi, 2)}</strong></span>
                  <span>IV: <strong>{fmtNum(t.context.atmIv, 1)}%</strong> ({t.context.ivTrend})</span>
                  <span>Basis: <strong>{fmtNum(t.context.basisPts, 1)}</strong></span>
                  <span>Depth: <strong>{fmtNum(t.context.depthImbalancePct, 1)}%</strong></span>
                  <span>CVD: <strong>{fmtNum(t.context.sessionCvdLots, 0)}</strong></span>
                  <span>ATR: <strong>{fmtNum(t.context.atr5m, 1)}</strong></span>
                  <span>Comp: <strong>{fmtNum(t.context.compressionRatio, 2)}×</strong></span>
                </div>
                <div className="text-[10px] text-slate-600">
                  <strong>{t.context.positioning}</strong> · <strong>{t.context.writerTrap}</strong> · {t.context.timeRegimeLabel}
                </div>
                {t.context.whyBuy.length > 0 && (
                  <ul className="text-[10px] text-slate-600 list-disc pl-4 space-y-0.5 pt-0.5 border-t border-slate-100">
                    {t.context.whyBuy.slice(0, 5).map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function ChargeLine({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex justify-between text-slate-600">
      <span>{label}</span>
      <span>{fmtRs(value, 2)}</span>
    </div>
  );
}
