import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Bell,
  BellOff,
  CheckCircle2,
  Clock,
  Database,
  Lock,
  RefreshCw,
  ShieldAlert,
  Target,
  XCircle,
} from 'lucide-react';

type SignalAction = 'BUY_CE' | 'BUY_PE' | 'NO_TRADE';
type CheckStatus = 'PASS' | 'WARN' | 'FAIL' | 'WAIT';

interface OptionEdgeCheck {
  id: string;
  label: string;
  status: CheckStatus;
  bias: 'BULL' | 'BEAR' | 'NEUTRAL';
  value: string;
  detail: string;
}

interface OptionLegView {
  token: string;
  symbol: string;
  expiry: string;
  strike: number;
  optionType: 'CE' | 'PE';
  lotsize: number;
  ltp: number;
  bestBid: number;
  bestAsk: number;
  spreadRs: number;
  spreadPct: number;
  volume: number;
  oi: number;
  oiOpen: number | null;
  oiChange: number | null;
  oiChangePct: number | null;
  oiChange15m: number | null;
  iv: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  lotCostRs: number;
  thetaPerHourRs: number | null;
  thetaBePts30m: number | null;
  recommended: boolean;
}

interface OptionChainRow {
  strike: number;
  isAtm: boolean;
  ce: OptionLegView | null;
  pe: OptionLegView | null;
}

interface OptionTradePlan {
  action: 'BUY_CE' | 'BUY_PE';
  confidenceLabel: 'HIGH' | 'MEDIUM';
  alignedCount: number;
  totalChecks: number;
  contractSymbol: string;
  contractToken: string;
  strike: number;
  optionType: 'CE' | 'PE';
  strikeChoice: 'ATM' | 'ITM1';
  expiry: string;
  lotsize: number;
  futTriggerPrice: number;
  futSlPrice: number;
  futTarget1Price: number;
  futTarget2Price: number;
  futTarget1Label: string;
  futTarget2Label: string;
  futTrailRule: string;
  optionEntryLow: number;
  optionEntryHigh: number;
  optionLtp: number;
  optionSl: number;
  optionTarget1: number;
  optionTarget2: number;
  optionTslRule: string;
  optionExitRule: string;
  lotCostRs: number;
  maxRiskPerLotRs: number;
  target1ProfitPerLotRs: number;
  target2ProfitPerLotRs: number;
  rrTarget1: number;
  rrTarget2: number;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  iv: number | null;
  thetaBePts30m: number | null;
  spreadPct: number;
  whyBuy: string[];
  risks: string[];
}

interface OptionEdgeSnapshot {
  updatedAtIso: string;
  updatedIst: string;
  istDay: string;
  marketPhase: string;
  timeRegime: string;
  timeRegimeLabel: string;
  dataSourceNote: string;
  loading: boolean;
  lastError: string | null;
  action: SignalAction;
  headline: string;
  reasonSummary: string;
  bullScore: number;
  bearScore: number;
  maxScore: number;
  plan: OptionTradePlan | null;
  spot: {
    price: number | null;
    prevClose: number | null;
    changePts: number | null;
    changePct: number | null;
  };
  futures: {
    symbol: string | null;
    price: number | null;
    prevClose: number | null;
    basisPts: number | null;
    basisPct: number | null;
    basisOpenPts: number | null;
    basisChangePts: number | null;
    oi: number | null;
    oiOpen: number | null;
    oiChange: number | null;
    oiChangePct: number | null;
    oiChange15m: number | null;
    positioning: string;
    positioningLabel: string;
  };
  optionsSummary: {
    expiry: string | null;
    dteDays: number | null;
    atmStrike: number | null;
    atmStraddleRs: number | null;
    expectedMovePct: number | null;
    expectedMovePts: number | null;
    atmIv: number | null;
    ivTrend: string;
    atmThetaPerHour: number | null;
    pcrOi: number | null;
    totalCeOi: number;
    totalPeOi: number;
    totalCeOiChange: number | null;
    totalPeOiChange: number | null;
    totalCeOiChange15m: number | null;
    totalPeOiChange15m: number | null;
    writerTrap: string;
    writerTrapLabel: string;
  };
  orderFlow: {
    cvd15mDeltaLots: number | null;
    cvdSessionCloseLots: number | null;
    orb15High?: number | null;
    orb15Low?: number | null;
    orb30High?: number | null;
    orb30Low?: number | null;
    activeDivLabel: string | null;
    activeDivSide: 'BULL' | 'BEAR' | null;
    tickHasData: boolean;
    tickQuotePct: number;
    tickGapCount: number;
    tickDelta15mLots: number | null;
    depthImbalancePct: number | null;
    totalBidQty: number;
    totalAskQty: number;
    vpLocation: string;
    nearestSupport: number | null;
    nearestResistance: number | null;
    cPoc: number | null;
    cVah: number | null;
    cVal: number | null;
    pdVah: number | null;
    pdPoc: number | null;
    pdVal: number | null;
  };
  volatility: {
    atr5m: number | null;
    atrMedian5m: number | null;
    compressionRatio: number | null;
    regime: string;
  };
  checklist: OptionEdgeCheck[];
  chain: OptionChainRow[];
}

function fmtNum(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v.toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function fmtSigned(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const sign = v > 0 ? '+' : '';
  return `${sign}${v.toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

function fmtLakhs(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v === 0) return '—';
  return `${(v / 100_000).toFixed(2)}L`;
}

function fmtSignedLakhs(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const sign = v > 0 ? '+' : '';
  return `${sign}${(v / 100_000).toFixed(2)}L`;
}

function fmtRs(v: number | null | undefined, digits = 0): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `₹${v.toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

function checkStatusStyle(status: CheckStatus): string {
  switch (status) {
    case 'PASS':
      return 'text-emerald-700 bg-emerald-50 border-emerald-200';
    case 'FAIL':
      return 'text-rose-700 bg-rose-50 border-rose-200';
    case 'WARN':
      return 'text-amber-700 bg-amber-50 border-amber-200';
    default:
      return 'text-slate-600 bg-slate-100 border-slate-200';
  }
}

function checkIcon(status: CheckStatus) {
  switch (status) {
    case 'PASS':
      return <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />;
    case 'FAIL':
      return <XCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />;
    case 'WARN':
      return <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />;
    default:
      return <Clock className="w-3.5 h-3.5 text-slate-400 shrink-0" />;
  }
}

function biasTag(bias: 'BULL' | 'BEAR' | 'NEUTRAL') {
  if (bias === 'BULL') {
    return <span className="text-[10px] font-bold tracking-wider text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded">BULL</span>;
  }
  if (bias === 'BEAR') {
    return <span className="text-[10px] font-bold tracking-wider text-rose-700 bg-rose-50 border border-rose-200 px-1.5 py-0.5 rounded">BEAR</span>;
  }
  return <span className="text-[10px] font-mono text-slate-400 px-1">—</span>;
}

interface RecordedSignal {
  id: string;
  istDay: string;
  entryTimeIst: string;
  action: 'BUY_CE' | 'BUY_PE';
  contractSymbol: string;
  strikeChoice: 'ATM' | 'ITM1';
  expiry: string;
  lotsize: number;
  futEntry: number;
  futSl: number;
  futT1: number;
  futT2: number;
  optEntry: number;
  optExit: number | null;
  futExit: number | null;
  exitTimeIst: string | null;
  exitReason: string | null;
  status: 'OPEN' | 'CLOSED';
  hitT1: boolean;
  ptsPerFut: number | null;
  pnlPerLotRs: number | null;
}

interface EdgeHistorySummary {
  todayIst: string;
  recordingActive: boolean;
  recordedDays: Array<{ date: string; snapshotCount: number; sizeKb: number }>;
  totalSnapshotsToday: number;
  todaySignals: RecordedSignal[];
  recentSignals: RecordedSignal[];
  todayStats: {
    tradesTaken: number;
    openCount: number;
    wins: number;
    losses: number;
    realizedPts: number;
    realizedPnlPerLotRs: number;
  };
}

const PREFS_KEY = 'profilecheck_option_edge_prefs_v1';

interface EdgePrefs {
  lots: number;
  maxTradesPerDay: number;
  dailyLossLimitRs: number;
  soundEnabled: boolean;
}

function loadPrefs(): EdgePrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<EdgePrefs>;
      return {
        lots: Math.max(1, Math.min(20, Math.round(Number(p.lots) || 1))),
        maxTradesPerDay: Math.max(1, Math.min(10, Math.round(Number(p.maxTradesPerDay) || 2))),
        dailyLossLimitRs: Math.max(500, Math.round(Number(p.dailyLossLimitRs) || 5000)),
        soundEnabled: Boolean(p.soundEnabled),
      };
    }
  } catch {
    // ignore storage errors
  }
  return { lots: 1, maxTradesPerDay: 2, dailyLossLimitRs: 5000, soundEnabled: false };
}

function playSignalChime(action: 'BUY_CE' | 'BUY_PE') {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    const base = action === 'BUY_CE' ? 660 : 440;
    osc.frequency.setValueAtTime(base, ctx.currentTime);
    osc.frequency.setValueAtTime(action === 'BUY_CE' ? 880 : 330, ctx.currentTime + 0.12);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.36);
  } catch {
    // browser may block autoplay audio
  }
}

export function OptionEdgeView() {
  const [snap, setSnap] = useState<OptionEdgeSnapshot | null>(null);
  const [history, setHistory] = useState<EdgeHistorySummary | null>(null);
  const [prefs, setPrefs] = useState<EdgePrefs>(() => loadPrefs());
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prevActionRef = useRef<SignalAction>('NO_TRADE');

  useEffect(() => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {
      // ignore storage errors
    }
  }, [prefs]);

  const fetchHistory = useCallback(async () => {
    try {
      const res = await fetch('/api/option-edge/history', { cache: 'no-store' });
      if (res.ok) {
        setHistory((await res.json()) as EdgeHistorySummary);
      }
    } catch {
      // keep prior history
    }
  }, []);

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch('/api/option-edge/state', { cache: 'no-store' });
      if (res.ok) {
        setSnap((await res.json()) as OptionEdgeSnapshot);
        setError(null);
      }
    } catch {
      // keep prior snapshot
    }
  }, []);

  useEffect(() => {
    void fetchHistory();
  }, [fetchHistory]);

  useEffect(() => {
    const es = new EventSource('/api/option-edge/stream');
    es.onmessage = (evt) => {
      try {
        const next = JSON.parse(evt.data) as OptionEdgeSnapshot;
        if (
          prefs.soundEnabled &&
          prevActionRef.current === 'NO_TRADE' &&
          (next.action === 'BUY_CE' || next.action === 'BUY_PE')
        ) {
          playSignalChime(next.action);
        }
        if (prevActionRef.current !== next.action) {
          void fetchHistory();
        }
        prevActionRef.current = next.action;
        setSnap(next);
        setError(null);
      } catch {
        // ignore keep-alive
      }
    };
    es.onerror = () => {
      void fetchState();
    };
    return () => {
      es.close();
    };
  }, [fetchState, fetchHistory, prefs.soundEnabled]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      const res = await fetch('/api/option-edge/refresh', { method: 'POST' });
      const data = (await res.json()) as OptionEdgeSnapshot & { error?: string };
      if (!res.ok) {
        setError(data.error || 'Failed to refresh Option Edge data.');
        return;
      }
      setSnap(data);
      void fetchHistory();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error refreshing Option Edge.');
    } finally {
      setRefreshing(false);
    }
  }, [fetchHistory]);

  const action = snap?.action ?? 'NO_TRADE';
  const plan = snap?.plan ?? null;
  const maxScore = snap?.maxScore || 8;
  const bullPct = Math.min(100, Math.round(((snap?.bullScore ?? 0) / maxScore) * 100));
  const bearPct = Math.min(100, Math.round(((snap?.bearScore ?? 0) / maxScore) * 100));

  const heroTheme =
    action === 'BUY_CE'
      ? 'bg-emerald-50/80 border-emerald-300'
      : action === 'BUY_PE'
        ? 'bg-rose-50/80 border-rose-300'
        : 'bg-white border-slate-200';

  const heroBadgeTheme =
    action === 'BUY_CE'
      ? 'bg-emerald-600 text-white'
      : action === 'BUY_PE'
        ? 'bg-rose-600 text-white'
        : 'bg-slate-800 text-white';

  const depthPct = snap?.orderFlow.depthImbalancePct;
  const lots = prefs.lots;
  const todayTrades = history?.todayStats.tradesTaken ?? 0;
  const todayPnlRs = (history?.todayStats.realizedPnlPerLotRs ?? 0) * lots;
  const dailyTradeLocked = todayTrades >= prefs.maxTradesPerDay;
  const dailyLossLocked = todayPnlRs <= -prefs.dailyLossLimitRs;
  const dailyLocked = dailyTradeLocked || dailyLossLocked;

  return (
    <div className="space-y-2.5">
      {/* 1. Hero Decision Banner */}
      <section className={`rounded-lg border p-3.5 sm:p-4 ${heroTheme}`}>
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="space-y-1.5 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-bold tracking-wide uppercase ${heroBadgeTheme}`}>
                {action === 'BUY_CE' && <ArrowUpRight className="w-3.5 h-3.5" />}
                {action === 'BUY_PE' && <ArrowDownRight className="w-3.5 h-3.5" />}
                {action === 'NO_TRADE' && <ShieldAlert className="w-3.5 h-3.5" />}
                {action === 'BUY_CE' ? 'BUY CE' : action === 'BUY_PE' ? 'BUY PE' : 'NO TRADE'}
              </span>
              <h1 className="text-base sm:text-lg font-bold text-slate-900 tracking-tight truncate">
                {snap?.headline ?? 'NO TRADE — Loading'}
              </h1>
              {plan && (
                <span className="text-[11px] font-mono font-semibold text-slate-700 bg-white/80 border border-slate-300 px-2 py-0.5 rounded">
                  {plan.confidenceLabel} · {plan.alignedCount}/{plan.totalChecks} Checks
                </span>
              )}
            </div>
            <p className="text-xs sm:text-[13px] text-slate-700 leading-snug max-w-4xl">
              {snap?.reasonSummary ?? 'Correlating NIFTY Spot, Futures OI, Option Chain ΔOI, Greeks, Depth, VP & CVD...'}
            </p>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 font-mono">
              <span>{snap?.timeRegimeLabel ?? '—'}</span>
              <span>·</span>
              <span>Updated {snap?.updatedIst ?? '—'} IST</span>
              <span>·</span>
              <span className="font-sans">{snap?.dataSourceNote ?? ''}</span>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {/* Compact Bull vs Bear Confluence Meter */}
            <div className="bg-white border border-slate-200 rounded-md px-3 py-2 min-w-[185px]">
              <div className="flex items-center justify-between text-[11px] font-mono font-semibold mb-1">
                <span className="text-emerald-700">BULL {fmtNum(snap?.bullScore ?? 0, 1)}</span>
                <span className="text-slate-400">/ {fmtNum(maxScore, 1)}</span>
                <span className="text-rose-700">BEAR {fmtNum(snap?.bearScore ?? 0, 1)}</span>
              </div>
              <div className="grid grid-cols-2 gap-1 h-1.5">
                <div className="bg-slate-100 rounded-sm overflow-hidden flex justify-end">
                  <div className="bg-emerald-500 h-full transition-all" style={{ width: `${bullPct}%` }} />
                </div>
                <div className="bg-slate-100 rounded-sm overflow-hidden">
                  <div className="bg-rose-500 h-full transition-all" style={{ width: `${bearPct}%` }} />
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={() => { void handleRefresh(); }}
              disabled={refreshing}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              {refreshing ? 'Refreshing...' : 'Refresh'}
            </button>
          </div>
        </div>

        {/* Compact Sizing, Daily Loss Limit & Alert Controls */}
        <div className="mt-3 pt-2.5 border-t border-slate-200/80 flex flex-wrap items-center justify-between gap-2.5 text-[11px]">
          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex items-center gap-1.5 text-slate-600 font-semibold">
              <span>Lots</span>
              <select
                value={prefs.lots}
                onChange={(e) => setPrefs((p) => ({ ...p, lots: Number(e.target.value) || 1 }))}
                className="font-mono font-bold text-slate-900 bg-white border border-slate-300 rounded px-1.5 py-0.5 cursor-pointer"
              >
                {[1, 2, 3, 4, 5].map((n) => (
                  <option key={n} value={n}>{n}</option>
                ))}
              </select>
            </label>
            <label className="inline-flex items-center gap-1.5 text-slate-600 font-semibold">
              <span>Max/Day</span>
              <select
                value={prefs.maxTradesPerDay}
                onChange={(e) => setPrefs((p) => ({ ...p, maxTradesPerDay: Number(e.target.value) || 2 }))}
                className="font-mono font-bold text-slate-900 bg-white border border-slate-300 rounded px-1.5 py-0.5 cursor-pointer"
              >
                {[1, 2, 3, 4].map((n) => (
                  <option key={n} value={n}>{n}</option>
                ))}
              </select>
            </label>
            <label className="inline-flex items-center gap-1.5 text-slate-600 font-semibold">
              <span>Loss Lock ₹</span>
              <input
                type="number"
                min={500}
                step={500}
                value={prefs.dailyLossLimitRs}
                onChange={(e) => setPrefs((p) => ({ ...p, dailyLossLimitRs: Math.max(500, Number(e.target.value) || 5000) }))}
                className="w-20 font-mono font-bold text-slate-900 bg-white border border-slate-300 rounded px-1.5 py-0.5"
              />
            </label>
            <button
              type="button"
              onClick={() => setPrefs((p) => ({ ...p, soundEnabled: !p.soundEnabled }))}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border font-semibold cursor-pointer ${
                prefs.soundEnabled
                  ? 'bg-teal-50 border-teal-300 text-teal-900'
                  : 'bg-white border-slate-200 text-slate-500 hover:text-slate-800'
              }`}
              title="Play a chime when signal flips from NO TRADE to BUY CE or BUY PE"
            >
              {prefs.soundEnabled ? <Bell className="w-3 h-3" /> : <BellOff className="w-3 h-3" />}
              Alert
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-3 font-mono text-slate-600">
            <span>Today: <strong className="text-slate-900">{todayTrades}/{prefs.maxTradesPerDay}</strong> trades</span>
            <span>P&amp;L: <strong className={todayPnlRs > 0 ? 'text-emerald-700' : todayPnlRs < 0 ? 'text-rose-700' : 'text-slate-800'}>{todayPnlRs >= 0 ? '+' : ''}{fmtRs(todayPnlRs)}</strong></span>
            <span className="inline-flex items-center gap-1 text-slate-500" title="Live 1m snapshots saved automatically during market hours">
              <Database className="w-3 h-3" />
              {history?.totalSnapshotsToday ?? 0} snap{history?.totalSnapshotsToday === 1 ? '' : 's'}
            </span>
          </div>
        </div>

        {dailyLocked && (
          <div className="mt-2.5 text-xs text-rose-900 bg-rose-50 border border-rose-300 rounded-md px-3 py-1.5 flex items-center gap-2 font-medium">
            <Lock className="w-3.5 h-3.5 text-rose-600 shrink-0" />
            <span>
              <strong>Daily Risk Lock Active:</strong>{' '}
              {dailyLossLocked
                ? `Today's realized P&L (${fmtRs(todayPnlRs)}) reached your −${fmtRs(prefs.dailyLossLimitRs)} loss cap.`
                : `Reached ${todayTrades}/${prefs.maxTradesPerDay} max trades for today.`}
              {' '}Stop trading to protect capital.
            </span>
          </div>
        )}

        {(error || snap?.lastError) && (
          <div className="mt-2.5 text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-md px-3 py-1.5 flex items-center gap-2">
            <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
            <span>{error || snap?.lastError}</span>
          </div>
        )}
      </section>

      {/* 2. Actionable Trade Execution Card (strictly shown only when plan !== null) */}
      {plan ? (
        <section className={`bg-white rounded-lg border-2 overflow-hidden ${dailyLocked ? 'border-rose-400 opacity-90' : 'border-slate-900'}`}>
          <div className={`px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 border-b ${
            plan.action === 'BUY_CE' ? 'bg-emerald-50 border-emerald-200' : 'bg-rose-50 border-rose-200'
          }`}>
            <div className="flex flex-wrap items-center gap-2.5">
              <Target className={`w-4 h-4 ${plan.action === 'BUY_CE' ? 'text-emerald-700' : 'text-rose-700'}`} />
              <span className="text-sm font-mono font-bold text-slate-900">{plan.contractSymbol}</span>
              <span className="text-[11px] font-mono font-semibold text-slate-700 bg-white border border-slate-300 px-1.5 py-0.5 rounded">
                {plan.strikeChoice} · Exp {plan.expiry} · {lots} lot{lots > 1 ? 's' : ''} ({lots * plan.lotsize} qty)
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs font-mono">
              <span>Cost ({lots}L): <strong className="text-slate-900">{fmtRs(plan.lotCostRs * lots)}</strong></span>
              <span>Spread: <strong className={plan.spreadPct > 0.8 ? 'text-amber-700' : 'text-slate-900'}>{plan.spreadPct.toFixed(2)}%</strong></span>
              <span>Δ <strong className="text-slate-900">{fmtNum(plan.delta, 2)}</strong></span>
              <span>Θ <strong className="text-slate-900">{fmtNum(plan.theta, 2)}</strong></span>
              <span>IV <strong className="text-slate-900">{fmtNum(plan.iv, 1)}%</strong></span>
              <span>BE <strong className="text-slate-900">{fmtNum(plan.thetaBePts30m, 1)}pt/30m</strong></span>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
            {/* Option Premium Execution Plan */}
            <div className="p-4 space-y-3">
              <h2 className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                Option Premium Execution (Estimated from Live Greeks · {lots} Lot{lots > 1 ? 's' : ''})
              </h2>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <LevelBox label="Entry Zone" value={`₹${plan.optionEntryLow}–${plan.optionEntryHigh}`} sub={`LTP ₹${plan.optionLtp}`} tone="neutral" />
                <LevelBox label="Stop Loss" value={fmtRs(plan.optionSl, 2)} sub={`Risk ${fmtRs(plan.maxRiskPerLotRs * lots)}`} tone="loss" />
                <LevelBox label="Target 1" value={fmtRs(plan.optionTarget1, 2)} sub={`+${fmtRs(plan.target1ProfitPerLotRs * lots)} (${plan.rrTarget1}R)`} tone="gain" />
                <LevelBox label="Target 2" value={fmtRs(plan.optionTarget2, 2)} sub={`+${fmtRs(plan.target2ProfitPerLotRs * lots)} (${plan.rrTarget2}R)`} tone="gain" />
              </div>
              <div className="space-y-1.5 text-xs text-slate-700 bg-slate-50 border border-slate-200 rounded-md p-2.5">
                <p><strong className="text-slate-900">TSL Rule:</strong> {plan.optionTslRule}</p>
                <p><strong className="text-slate-900">Exit Rule:</strong> {plan.optionExitRule}</p>
              </div>
            </div>

            {/* NIFTY Futures Trigger Levels */}
            <div className="p-4 space-y-3">
              <h2 className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                NIFTY Futures Trigger & Structure Levels
              </h2>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <LevelBox label="Trigger" value={fmtNum(plan.futTriggerPrice, 1)} sub="Futures Entry" tone="neutral" />
                <LevelBox label="Invalidation" value={fmtNum(plan.futSlPrice, 1)} sub="Futures SL" tone="loss" />
                <LevelBox label="Target 1" value={fmtNum(plan.futTarget1Price, 1)} sub={plan.futTarget1Label} tone="gain" />
                <LevelBox label="Target 2" value={fmtNum(plan.futTarget2Price, 1)} sub={plan.futTarget2Label} tone="gain" />
              </div>
              <div className="text-xs text-slate-700 bg-slate-50 border border-slate-200 rounded-md p-2.5">
                <p><strong className="text-slate-900">Futures Trail:</strong> {plan.futTrailRule}</p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 border-t border-slate-200 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 bg-slate-50/50">
            <div className="px-4 py-3">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-emerald-700 mb-1.5">Why to Buy</h3>
              <ul className="space-y-1 text-xs text-slate-700">
                {plan.whyBuy.map((item, i) => (
                  <li key={i} className="flex items-start gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="px-4 py-3">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-amber-700 mb-1.5">Key Risks & Guards</h3>
              <ul className="space-y-1 text-xs text-slate-700">
                {plan.risks.map((item, i) => (
                  <li key={i} className="flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </section>
      ) : (
        <section className="bg-white rounded-lg border border-slate-200 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 text-xs text-slate-700">
            <Activity className="w-4 h-4 text-slate-400 shrink-0" />
            <span>
              <strong className="text-slate-900">No active trade plan.</strong>{' '}
              A contract, Entry, SL, TSL, T1, and T2 will appear here automatically only when live NIFTY data clears all risk gates (09:30–14:45 IST excl. 11:45–13:15 midday chop, PD VP + ORB-15 + Session CVD all agree, score ≥ 4.5 / lead ≥ 2.0, ITM1 priority, SL ≤ 55 pts, spread ≤ 1.2%, no straddle pin, no IV spike, R:R ≥ 1.5, beats 30m theta BE).
            </span>
          </div>
          {snap?.orderFlow.nearestSupport !== null && snap?.orderFlow.nearestResistance !== null && (
            <div className="flex items-center gap-3 text-xs font-mono shrink-0 text-slate-600">
              <span>Support <strong className="text-emerald-700">{fmtNum(snap?.orderFlow.nearestSupport, 1)}</strong></span>
              <span>Resist <strong className="text-rose-700">{fmtNum(snap?.orderFlow.nearestResistance, 1)}</strong></span>
            </div>
          )}
        </section>
      )}

      {/* 3. 6-Pillar Live Telemetry Grid */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2.5">
        {/* Pillar 1: Spot & Basis */}
        <TelemetryCard title="Spot & Futures Basis">
          <div className="flex items-baseline justify-between gap-2">
            <div>
              <div className="text-[11px] text-slate-500">NIFTY Spot</div>
              <div className="text-lg font-mono font-bold text-slate-900">{fmtNum(snap?.spot.price, 2)}</div>
            </div>
            <div className="text-right">
              <div className="text-[11px] text-slate-500">Basis (Fut − Spot)</div>
              <div className={`text-base font-mono font-bold ${
                (snap?.futures.basisPts ?? 0) >= 0 ? 'text-emerald-700' : 'text-rose-700'
              }`}>
                {fmtSigned(snap?.futures.basisPts, 1)} pts
              </div>
            </div>
          </div>
          <div className="mt-2 pt-2 border-t border-slate-100 grid grid-cols-2 gap-2 text-[11px] font-mono text-slate-600">
            <span>Fut: <strong className="text-slate-900">{fmtNum(snap?.futures.price, 2)}</strong></span>
            <span className="text-right">
              Spot Chg:{' '}
              <strong className={(snap?.spot.changePts ?? 0) >= 0 ? 'text-emerald-700' : 'text-rose-700'}>
                {fmtSigned(snap?.spot.changePts, 1)} ({fmtSigned(snap?.spot.changePct, 2)}%)
              </strong>
            </span>
            <span>Basis %: <strong className="text-slate-900">{fmtNum(snap?.futures.basisPct, 3)}%</strong></span>
            <span className="text-right">Shift: <strong className="text-slate-900">{fmtSigned(snap?.futures.basisChangePts, 1)} pts</strong></span>
          </div>
        </TelemetryCard>

        {/* Pillar 2: Futures OI & Positioning */}
        <TelemetryCard title="Futures OI & Positioning">
          <div className="flex items-baseline justify-between gap-2">
            <div>
              <div className="text-[11px] text-slate-500">Open Interest</div>
              <div className="text-lg font-mono font-bold text-slate-900">{fmtLakhs(snap?.futures.oi)}</div>
            </div>
            <div className="text-right">
              <div className="text-[11px] text-slate-500">15m ΔOI</div>
              <div className="text-base font-mono font-bold text-slate-800">{fmtSignedLakhs(snap?.futures.oiChange15m)}</div>
            </div>
          </div>
          <div className="mt-2 pt-2 border-t border-slate-100 space-y-1 text-[11px]">
            <div className="flex items-center justify-between font-mono text-slate-600">
              <span>vs Open</span>
              <strong className="text-slate-900">
                {fmtSignedLakhs(snap?.futures.oiChange)} ({fmtSigned(snap?.futures.oiChangePct, 2)}%)
              </strong>
            </div>
            <div className="text-slate-700 font-semibold truncate">{snap?.futures.positioningLabel ?? '—'}</div>
          </div>
        </TelemetryCard>

        {/* Pillar 3: ATM Straddle & IV */}
        <TelemetryCard title="ATM Straddle & IV">
          <div className="flex items-baseline justify-between gap-2">
            <div>
              <div className="text-[11px] text-slate-500">ATM {snap?.optionsSummary.atmStrike ?? '—'} Straddle</div>
              <div className="text-lg font-mono font-bold text-slate-900">
                {snap?.optionsSummary.atmStraddleRs ? fmtRs(snap.optionsSummary.atmStraddleRs, 2) : '—'}
              </div>
            </div>
            <div className="text-right">
              <div className="text-[11px] text-slate-500">ATM IV</div>
              <div className="text-base font-mono font-bold text-slate-900">
                {snap?.optionsSummary.atmIv ? `${snap.optionsSummary.atmIv.toFixed(2)}%` : '—'}
              </div>
            </div>
          </div>
          <div className="mt-2 pt-2 border-t border-slate-100 grid grid-cols-2 gap-1.5 text-[11px] font-mono text-slate-600">
            <span>Exp Move: <strong className="text-slate-900">±{fmtNum(snap?.optionsSummary.expectedMovePts, 0)}pt</strong></span>
            <span className="text-right">Theta/hr: <strong className="text-slate-900">{snap?.optionsSummary.atmThetaPerHour ? `₹${snap.optionsSummary.atmThetaPerHour}` : '—'}</strong></span>
            <span>IV Trend: <strong className="text-slate-900">{snap?.optionsSummary.ivTrend ?? '—'}</strong></span>
            <span className="text-right">DTE: <strong className="text-slate-900">{snap?.optionsSummary.dteDays ?? '—'}d</strong> ({snap?.optionsSummary.expiry ?? '—'})</span>
          </div>
        </TelemetryCard>

        {/* Pillar 4: PCR & Writer Trap */}
        <TelemetryCard title="ATM±3 PCR & Writer Trap">
          <div className="flex items-baseline justify-between gap-2">
            <div>
              <div className="text-[11px] text-slate-500">Put-Call Ratio (OI)</div>
              <div className="text-lg font-mono font-bold text-slate-900">{fmtNum(snap?.optionsSummary.pcrOi, 2)}</div>
            </div>
            <div className="text-right text-[11px] font-mono text-slate-600">
              <div>CE OI: <strong className="text-rose-700">{fmtLakhs(snap?.optionsSummary.totalCeOi)}</strong></div>
              <div>PE OI: <strong className="text-emerald-700">{fmtLakhs(snap?.optionsSummary.totalPeOi)}</strong></div>
            </div>
          </div>
          <div className="mt-2 pt-2 border-t border-slate-100 space-y-1 text-[11px]">
            <div className="flex items-center justify-between font-mono text-slate-600">
              <span>ΔOI CE / PE</span>
              <span>
                <strong className="text-rose-700">{fmtSignedLakhs(snap?.optionsSummary.totalCeOiChange15m ?? snap?.optionsSummary.totalCeOiChange)}</strong>
                {' / '}
                <strong className="text-emerald-700">{fmtSignedLakhs(snap?.optionsSummary.totalPeOiChange15m ?? snap?.optionsSummary.totalPeOiChange)}</strong>
              </span>
            </div>
            <div className={`font-semibold truncate ${
              snap?.optionsSummary.writerTrap === 'CE_TRAP_BULLISH'
                ? 'text-emerald-700'
                : snap?.optionsSummary.writerTrap === 'PE_TRAP_BEARISH'
                  ? 'text-rose-700'
                  : snap?.optionsSummary.writerTrap === 'STRADDLE_PIN'
                    ? 'text-amber-700'
                    : 'text-slate-700'
            }`}>
              {snap?.optionsSummary.writerTrapLabel ?? '—'}
            </div>
          </div>
        </TelemetryCard>

        {/* Pillar 5: Order Flow & Depth */}
        <TelemetryCard title="Session CVD, ORB & Depth">
          <div className="flex items-baseline justify-between gap-2">
            <div>
              <div className="text-[11px] text-slate-500">Session CVD (lots)</div>
              <div className={`text-lg font-mono font-bold ${
                (snap?.orderFlow.cvdSessionCloseLots ?? 0) > 0
                  ? 'text-emerald-700'
                  : (snap?.orderFlow.cvdSessionCloseLots ?? 0) < 0
                    ? 'text-rose-700'
                    : 'text-slate-900'
              }`}>
                {fmtSigned(snap?.orderFlow.cvdSessionCloseLots, 0)}
              </div>
            </div>
            <div className="text-right">
              <div className="text-[11px] text-slate-500">Top-5 Bid/Ask</div>
              <div className="text-base font-mono font-bold text-slate-900">
                {depthPct !== null && depthPct !== undefined ? `${depthPct.toFixed(1)}%` : '—'}
              </div>
            </div>
          </div>
          {depthPct !== null && depthPct !== undefined && (
            <div className="mt-1.5 h-1.5 w-full bg-rose-200 rounded-sm overflow-hidden">
              <div className="h-full bg-emerald-500" style={{ width: `${Math.max(0, Math.min(100, depthPct))}%` }} />
            </div>
          )}
          <div className="mt-2 pt-2 border-t border-slate-100 space-y-1 text-[11px] font-mono text-slate-600">
            <div className="flex items-center justify-between">
              <span>ORB-15:</span>
              <strong className="text-slate-900">
                {snap?.orderFlow.orb15Low != null && snap?.orderFlow.orb15High != null
                  ? `${fmtNum(snap.orderFlow.orb15Low, 0)}–${fmtNum(snap.orderFlow.orb15High, 0)}`
                  : '—'}
              </strong>
            </div>
            <div className="flex items-center justify-between">
              <span>Div (info): <strong className={
                snap?.orderFlow.activeDivSide === 'BULL'
                  ? 'text-emerald-700'
                  : snap?.orderFlow.activeDivSide === 'BEAR'
                    ? 'text-rose-700'
                    : 'text-slate-600'
              }>{snap?.orderFlow.activeDivLabel ?? 'None'}</strong></span>
              <span>QR: <strong className="text-slate-900">{snap?.orderFlow.tickHasData ? `${snap.orderFlow.tickQuotePct}%` : '—'}</strong></span>
            </div>
          </div>
        </TelemetryCard>

        {/* Pillar 6: Volatility & Regime */}
        <TelemetryCard title="Volatility & Time Regime">
          <div className="flex items-baseline justify-between gap-2">
            <div>
              <div className="text-[11px] text-slate-500">5m ATR(14)</div>
              <div className="text-lg font-mono font-bold text-slate-900">
                {snap?.volatility.atr5m !== null && snap?.volatility.atr5m !== undefined ? `${snap.volatility.atr5m.toFixed(1)} pts` : '—'}
              </div>
            </div>
            <div className="text-right">
              <div className="text-[11px] text-slate-500">Compression</div>
              <div className={`text-base font-mono font-bold ${
                snap?.volatility.regime === 'COMPRESSED'
                  ? 'text-teal-700'
                  : snap?.volatility.regime === 'EXPANDED'
                    ? 'text-amber-700'
                    : 'text-slate-900'
              }`}>
                {snap?.volatility.compressionRatio !== null && snap?.volatility.compressionRatio !== undefined
                  ? `${snap.volatility.compressionRatio.toFixed(2)}×`
                  : '—'}
              </div>
            </div>
          </div>
          <div className="mt-2 pt-2 border-t border-slate-100 space-y-1 text-[11px]">
            <div className="flex items-center justify-between font-mono text-slate-600">
              <span>Median ATR: <strong className="text-slate-900">{fmtNum(snap?.volatility.atrMedian5m, 1)}</strong></span>
              <strong className="text-slate-900">{snap?.volatility.regime ?? '—'}</strong>
            </div>
            <div className="text-slate-700 font-medium truncate">{snap?.orderFlow.vpLocation ?? '—'}</div>
          </div>
        </TelemetryCard>
      </section>

      {/* 4. 9-Point Correlation Checklist */}
      <section className="bg-white rounded-lg border border-slate-200 overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between">
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700">
            10-Point Correlation Checklist
          </h2>
          <span className="text-[11px] font-mono text-slate-500">
            PD VAL {fmtNum(snap?.orderFlow.pdVal, 0)} · PD POC {fmtNum(snap?.orderFlow.pdPoc, 0)} · PD VAH {fmtNum(snap?.orderFlow.pdVah, 0)}
          </span>
        </div>
        <div className="divide-y divide-slate-100">
          {(snap?.checklist ?? []).map((item) => (
            <div
              key={item.id}
              className="px-4 py-2 flex flex-col md:flex-row md:items-center justify-between gap-1.5 text-xs"
            >
              <div className="flex items-center gap-2 min-w-[210px]">
                {checkIcon(item.status)}
                <span className="font-semibold text-slate-900">{item.label}</span>
                <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${checkStatusStyle(item.status)}`}>
                  {item.status}
                </span>
                {biasTag(item.bias)}
              </div>
              <div className="font-mono font-semibold text-slate-800 md:text-right min-w-[180px]">
                {item.value}
              </div>
              <div className="text-slate-500 md:text-right md:max-w-md truncate" title={item.detail}>
                {item.detail}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* 5. ATM ±3 Live Option Chain */}
      <section className="bg-white rounded-lg border border-slate-200 overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700">
            ATM ±3 Option Chain & Live Greeks
          </h2>
          <span className="text-[11px] font-mono text-slate-500">
            Expiry: {snap?.optionsSummary.expiry ?? '—'} · ATM: {snap?.optionsSummary.atmStrike ?? '—'}
          </span>
        </div>

        {(snap?.chain.length ?? 0) === 0 ? (
          <div className="px-4 py-6 text-center text-xs text-slate-500">
            No option chain quotes loaded yet. Click <strong>Refresh</strong> after Scrip Master finishes loading.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[11px] font-mono border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase text-[10px]">
                  <th colSpan={5} className="px-2 py-1.5 text-center border-r border-slate-200 text-emerald-700">CALLS (CE)</th>
                  <th className="px-2 py-1.5 text-center border-r border-slate-200 text-slate-800">Strike</th>
                  <th colSpan={5} className="px-2 py-1.5 text-center text-rose-700">PUTS (PE)</th>
                </tr>
                <tr className="bg-slate-50/70 border-b border-slate-200 text-slate-500 text-[10px]">
                  <th className="px-2 py-1 text-right">Δ</th>
                  <th className="px-2 py-1 text-right">IV</th>
                  <th className="px-2 py-1 text-right">Θ</th>
                  <th className="px-2 py-1 text-right">OI (Δ)</th>
                  <th className="px-2 py-1 text-right border-r border-slate-200">LTP / Bid-Ask</th>
                  <th className="px-2 py-1 text-center border-r border-slate-200"></th>
                  <th className="px-2 py-1 text-left">LTP / Bid-Ask</th>
                  <th className="px-2 py-1 text-right">OI (Δ)</th>
                  <th className="px-2 py-1 text-right">Θ</th>
                  <th className="px-2 py-1 text-right">IV</th>
                  <th className="px-2 py-1 text-right">Δ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {snap!.chain.map((row) => (
                  <tr
                    key={row.strike}
                    className={row.isAtm ? 'bg-amber-50/60' : 'hover:bg-slate-50'}
                  >
                    <ChainLegCells leg={row.ce} side="CE" />
                    <td className="px-2.5 py-2 text-center font-bold border-r border-slate-200 bg-slate-50/60 text-slate-900 whitespace-nowrap">
                      {row.strike}
                      {row.isAtm && (
                        <span className="ml-1 text-[9px] font-sans font-bold text-amber-800 bg-amber-100 border border-amber-300 px-1 rounded">
                          ATM
                        </span>
                      )}
                    </td>
                    <ChainLegCells leg={row.pe} side="PE" />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 6. Recorded Signal Outcomes & Saved Live Market Sessions */}
      <section className="grid grid-cols-1 xl:grid-cols-3 gap-2.5">
        <div className="xl:col-span-2 bg-white rounded-lg border border-slate-200 overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between gap-2">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700">
              Signal Outcome Log
            </h2>
            <span className="text-[11px] font-mono text-slate-500">
              {history?.recentSignals.length ?? 0} recorded signal{(history?.recentSignals.length ?? 0) === 1 ? '' : 's'}
            </span>
          </div>
          {(history?.recentSignals.length ?? 0) === 0 ? (
            <div className="px-4 py-5 text-center text-xs text-slate-500">
              No live signals triggered yet. Every future <strong>BUY CE</strong> / <strong>BUY PE</strong> signal and its exit outcome (SL, T1, T2, TSL, or 15:15 EOD) will be logged here automatically.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[11px] font-mono border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 text-[10px] uppercase">
                    <th className="px-3 py-1.5 text-left">Date / Time</th>
                    <th className="px-2 py-1.5 text-left">Contract</th>
                    <th className="px-2 py-1.5 text-right">Fut In → Out</th>
                    <th className="px-2 py-1.5 text-right">Opt In → Out</th>
                    <th className="px-2 py-1.5 text-center">Outcome</th>
                    <th className="px-3 py-1.5 text-right">P&amp;L ({lots}L)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {history!.recentSignals.map((sig) => {
                    const pnl = sig.pnlPerLotRs !== null ? sig.pnlPerLotRs * lots : null;
                    return (
                      <tr key={sig.id} className="hover:bg-slate-50">
                        <td className="px-3 py-2 text-slate-700 whitespace-nowrap">
                          {sig.istDay} <span className="text-slate-400">{sig.entryTimeIst.slice(0, 5)}</span>
                        </td>
                        <td className="px-2 py-2 whitespace-nowrap">
                          <span className={`font-bold mr-1.5 ${sig.action === 'BUY_CE' ? 'text-emerald-700' : 'text-rose-700'}`}>
                            {sig.action === 'BUY_CE' ? 'CE' : 'PE'}
                          </span>
                          <span className="text-slate-900">{sig.contractSymbol}</span>
                        </td>
                        <td className="px-2 py-2 text-right text-slate-700 whitespace-nowrap">
                          {fmtNum(sig.futEntry, 1)} → {sig.futExit !== null ? fmtNum(sig.futExit, 1) : '—'}
                        </td>
                        <td className="px-2 py-2 text-right text-slate-700 whitespace-nowrap">
                          ₹{sig.optEntry.toFixed(1)} → {sig.optExit !== null ? `₹${sig.optExit.toFixed(1)}` : '—'}
                        </td>
                        <td className="px-2 py-2 text-center whitespace-nowrap">
                          {sig.status === 'OPEN' ? (
                            <span className="px-1.5 py-0.5 rounded bg-sky-50 border border-sky-200 text-sky-800 text-[10px] font-bold">OPEN</span>
                          ) : (
                            <span className="text-slate-600">{sig.exitReason ?? 'CLOSED'}</span>
                          )}
                        </td>
                        <td className={`px-3 py-2 text-right font-bold whitespace-nowrap ${
                          pnl === null ? 'text-slate-400' : pnl > 0 ? 'text-emerald-700' : pnl < 0 ? 'text-rose-700' : 'text-slate-700'
                        }`}>
                          {pnl === null ? '—' : `${pnl >= 0 ? '+' : ''}${fmtRs(pnl)}`}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="bg-white rounded-lg border border-slate-200 overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between gap-2">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700">
              Recorded Market Days
            </h2>
            <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${
              history?.recordingActive
                ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                : 'bg-slate-100 border-slate-200 text-slate-600'
            }`}>
              {history?.recordingActive ? 'REC LIVE' : 'STANDBY'}
            </span>
          </div>
          {(history?.recordedDays.length ?? 0) === 0 ? (
            <div className="px-4 py-5 text-xs text-slate-500 leading-relaxed">
              During live hours (<strong>09:15–15:30 IST</strong>), 1-minute snapshots of Spot, Futures OI, Basis, ATM ±3 Option Chain, Greeks, and Depth are saved automatically to disk so you can backtest the full 10-point system over real recorded days.
            </div>
          ) : (
            <div className="divide-y divide-slate-100 max-h-56 overflow-y-auto">
              {history!.recordedDays.map((d) => (
                <div key={d.date} className="px-4 py-2 flex items-center justify-between text-xs font-mono">
                  <span className="font-semibold text-slate-900">{d.date}</span>
                  <span className="text-slate-600">{d.snapshotCount} snaps · {d.sizeKb} KB</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

function TelemetryCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="bg-white rounded-lg border border-slate-200 p-3">
      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-2">{title}</div>
      {children}
    </div>
  );
}

function LevelBox({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: string;
  sub: string;
  tone: 'neutral' | 'gain' | 'loss';
}) {
  const toneCls =
    tone === 'gain'
      ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
      : tone === 'loss'
        ? 'bg-rose-50/70 border-rose-200 text-rose-900'
        : 'bg-slate-50 border-slate-200 text-slate-900';
  return (
    <div className={`rounded-md border px-2.5 py-2 ${toneCls}`}>
      <div className="text-[10px] font-semibold uppercase tracking-wide opacity-70">{label}</div>
      <div className="text-sm font-mono font-bold mt-0.5 whitespace-nowrap">{value}</div>
      <div className="text-[10px] font-mono opacity-80 truncate">{sub}</div>
    </div>
  );
}

function ChainLegCells({ leg, side }: { leg: OptionLegView | null; side: 'CE' | 'PE' }) {
  const hi = leg?.recommended
    ? side === 'CE'
      ? 'bg-emerald-100/80'
      : 'bg-rose-100/80'
    : '';
  if (!leg) {
    return (
      <>
        <td colSpan={5} className={`px-2 py-2 text-center text-slate-300 ${side === 'CE' ? 'border-r border-slate-200' : ''}`}>—</td>
      </>
    );
  }
  const oiDelta = leg.oiChange15m ?? leg.oiChange;
  const ba = leg.bestBid > 0 || leg.bestAsk > 0 ? `${leg.bestBid.toFixed(1)}/${leg.bestAsk.toFixed(1)}` : '—';
  if (side === 'CE') {
    return (
      <>
        <td className={`px-2 py-2 text-right text-slate-700 ${hi}`}>{fmtNum(leg.delta, 2)}</td>
        <td className={`px-2 py-2 text-right text-slate-700 ${hi}`}>{leg.iv ? `${leg.iv.toFixed(1)}%` : '—'}</td>
        <td className={`px-2 py-2 text-right text-slate-600 ${hi}`}>{fmtNum(leg.theta, 1)}</td>
        <td className={`px-2 py-2 text-right whitespace-nowrap ${hi}`}>
          <div className="text-slate-900">{fmtLakhs(leg.oi)}</div>
          {oiDelta !== null && (
            <div className={`text-[10px] ${oiDelta >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
              {fmtSignedLakhs(oiDelta)}
            </div>
          )}
        </td>
        <td className={`px-2 py-2 text-right border-r border-slate-200 whitespace-nowrap ${hi}`}>
          <div className="font-bold text-slate-900">
            ₹{leg.ltp.toFixed(2)}
            {leg.recommended && (
              <span className="ml-1 text-[9px] font-sans font-bold text-white bg-emerald-600 px-1 rounded">BUY</span>
            )}
          </div>
          <div className="text-[10px] text-slate-500">{ba}</div>
        </td>
      </>
    );
  }
  return (
    <>
      <td className={`px-2 py-2 text-left whitespace-nowrap ${hi}`}>
        <div className="font-bold text-slate-900">
          ₹{leg.ltp.toFixed(2)}
          {leg.recommended && (
            <span className="ml-1 text-[9px] font-sans font-bold text-white bg-rose-600 px-1 rounded">BUY</span>
          )}
        </div>
        <div className="text-[10px] text-slate-500">{ba}</div>
      </td>
      <td className={`px-2 py-2 text-right whitespace-nowrap ${hi}`}>
        <div className="text-slate-900">{fmtLakhs(leg.oi)}</div>
        {oiDelta !== null && (
          <div className={`text-[10px] ${oiDelta >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
            {fmtSignedLakhs(oiDelta)}
          </div>
        )}
      </td>
      <td className={`px-2 py-2 text-right text-slate-600 ${hi}`}>{fmtNum(leg.theta, 1)}</td>
      <td className={`px-2 py-2 text-right text-slate-700 ${hi}`}>{leg.iv ? `${leg.iv.toFixed(1)}%` : '—'}</td>
      <td className={`px-2 py-2 text-right text-slate-700 ${hi}`}>{fmtNum(leg.delta, 2)}</td>
    </>
  );
}
