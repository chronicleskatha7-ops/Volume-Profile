import { useState } from 'react';
import { AlertCircle, Bell, LineChart, RefreshCw, Trash2, X } from 'lucide-react';
import type { PaperClosedTrade, PaperLevelSummary, PaperPosition, PaperStateResponse } from '../types.ts';

interface PaperTradingTabProps {
  paper: PaperStateResponse | null;
  loading: boolean;
  error: string | null;
  onScanNow: () => void;
  onClosePosition: (positionId: string) => void;
  onCloseAll: () => void;
  onClearAll: () => void;
  onTestTelegram: () => void;
  onOpenChart: (exchange: string, token: string) => void;
}

type StudySubTab = 'live' | 'results' | 'activity';

function fmtRs(val: number, showSign = false): string {
  const sign = showSign ? (val > 0 ? '+' : val < 0 ? '-' : '') : val < 0 ? '-' : '';
  const abs = Math.abs(val);
  return `${sign}₹${abs.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
}

function fmtPrice(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return `₹${val.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtPct(val: number | null | undefined, digits = 1): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return `${val > 0 ? '+' : ''}${val.toFixed(digits)}%`;
}

function pnlTone(val: number): string {
  if (val > 0) return 'text-emerald-700';
  if (val < 0) return 'text-red-700';
  return 'text-slate-700';
}

function formatIsoIstShort(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(d);
}

function pricingSourceLabel(src: PaperPosition['pricingSource']): string {
  if (src === 'ANGEL1_DEPTH') return 'Bid/Ask';
  if (src === 'ANGEL1_LTP') return 'LTP';
  return 'Close';
}

function levelKindLabel(kind: string): string {
  const k = kind.toUpperCase();
  if (k === 'CONF') return 'Confluence';
  if (k === 'CVAL') return 'cVAL';
  if (k === 'CVAH') return 'cVAH';
  return k || 'Zone';
}

function PositionRow({
  pos,
  loading,
  onClose,
  onOpenChart,
}: {
  pos: PaperPosition;
  loading: boolean;
  onClose: (id: string) => void;
  onOpenChart: (exch: string, token: string) => void;
}) {
  const isCe = pos.optionType === 'CE';
  const distToSlPct =
    pos.currentUnderlying > 0
      ? ((pos.currentUnderlying - pos.underlyingSl) / pos.currentUnderlying) * 100
      : 0;
  const distToT1Pct =
    pos.currentUnderlying > 0
      ? ((pos.target1Price - pos.currentUnderlying) / pos.currentUnderlying) * 100
      : 0;

  return (
    <tr className="border-b border-slate-100 hover:bg-slate-50/70 transition-colors align-top">
      <td className="py-3 px-4">
        <div className="font-semibold text-slate-900 text-xs">{pos.optionSymbol}</div>
        <div className="text-[11px] text-slate-500 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className={isCe ? 'text-emerald-700 font-medium' : 'text-red-700 font-medium'}>
            BUY {pos.optionType}
          </span>
          <span className="tabular-nums">1 lot · {pos.qty} qty</span>
          <span>Exp {pos.expiry}</span>
        </div>
        <div className="text-[11px] text-slate-400 mt-0.5 tabular-nums">
          Opened {pos.openedAtIst} IST
        </div>
      </td>

      <td className="py-3 px-4">
        <div className="text-xs font-medium text-slate-900">{pos.levelLabel}</div>
        <div className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
          Zone {fmtPrice(pos.levelPrice)}
        </div>
        <div className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
          R:R {pos.playbookRR !== null ? `1:${pos.playbookRR.toFixed(2)}` : '—'}
        </div>
      </td>

      <td className="py-3 px-4 tabular-nums">
        <div className="text-xs font-semibold text-slate-900">
          {fmtPrice(pos.currentUnderlying)}
        </div>
        <div className="text-[11px] text-slate-500 mt-0.5">
          Entry {fmtPrice(pos.entryUnderlying)}
        </div>
        <div className="text-[11px] mt-1 space-y-0.5">
          <div className={pos.slMovedToT1 ? 'text-emerald-700 font-medium' : 'text-red-700'}>
            {pos.slMovedToT1 ? 'Trail SL' : 'SL'} {fmtPrice(pos.underlyingSl)}{' '}
            <span className="text-slate-400">({Math.abs(distToSlPct).toFixed(2)}%)</span>
            {pos.slMovedToT1 && (
              <span className="text-slate-400 font-normal"> · was {fmtPrice(pos.initialUnderlyingSl)}</span>
            )}
          </div>
          <div className={pos.t1Hit ? 'text-emerald-700 font-semibold' : 'text-slate-700'}>
            T1 {fmtPrice(pos.target1Price)}
            {pos.t1Hit ? (
              <span> · HIT @ {pos.t1HitAtIst}</span>
            ) : (
              <span className="text-slate-400"> ({Math.abs(distToT1Pct).toFixed(2)}%)</span>
            )}
          </div>
          {pos.target2Price !== null ? (
            <div className="text-slate-700">T2 {fmtPrice(pos.target2Price)}</div>
          ) : (
            <div className="text-slate-400">T2 none (exits at T1)</div>
          )}
        </div>
      </td>

      <td className="py-3 px-4 tabular-nums">
        <div className="text-xs font-medium text-slate-900">
          {fmtPrice(pos.entryOptionPrice)} <span className="text-slate-400 font-normal">→</span>{' '}
          {fmtPrice(pos.bestBid > 0 ? pos.bestBid : pos.currentOptionPrice)}
        </div>
        <div className="text-[11px] text-slate-500 mt-0.5">
          Bid {fmtPrice(pos.bestBid)} · Ask {fmtPrice(pos.bestAsk)}
        </div>
        <div className="text-[11px] text-slate-500 mt-0.5">
          Spread {pos.spreadPct !== null ? `${pos.spreadPct.toFixed(1)}%` : '—'} ·{' '}
          {pricingSourceLabel(pos.pricingSource)}
        </div>
        <div className="text-[11px] text-slate-400 mt-0.5">
          Vol {pos.optionVolume.toLocaleString('en-IN')} · OI {pos.openInterest.toLocaleString('en-IN')}
        </div>
        {(pos.impliedVolatility !== null || pos.delta !== null) && (
          <div className="text-[11px] text-slate-400 mt-0.5">
            {pos.impliedVolatility !== null ? `IV ${pos.impliedVolatility.toFixed(1)}%` : ''}
            {pos.impliedVolatility !== null && pos.delta !== null ? ' · ' : ''}
            {pos.delta !== null ? `Δ ${pos.delta.toFixed(2)}` : ''}
          </div>
        )}
      </td>

      <td className="py-3 px-4 text-right tabular-nums">
        <div className={`text-xs font-semibold ${pnlTone(pos.unrealizedNetRs)}`}>
          {fmtRs(pos.unrealizedNetRs, true)}
        </div>
        <div className={`text-[11px] font-medium mt-0.5 ${pnlTone(pos.unrealizedPct)}`}>
          {fmtPct(pos.unrealizedPct)}
        </div>
        <div className="text-[11px] text-slate-400 mt-0.5">
          Gross {fmtRs(pos.unrealizedGrossRs, true)}
        </div>
      </td>

      <td className="py-3 px-4 text-right whitespace-nowrap">
        <div className="inline-flex items-center gap-2">
          <button
            type="button"
            onClick={() => onOpenChart(pos.exch_seg, pos.token)}
            className="text-xs font-medium text-slate-600 hover:text-slate-900 inline-flex items-center gap-1 cursor-pointer"
          >
            <LineChart className="w-3.5 h-3.5" />
            Chart
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => onClose(pos.id)}
            className="text-xs font-medium text-red-700 hover:text-red-900 disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
            Close
          </button>
        </div>
      </td>
    </tr>
  );
}

function LevelBreakdownTable({ rows }: { rows: PaperLevelSummary[] }) {
  return (
    <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-slate-900 uppercase tracking-wide">
          Performance by Level Type
        </h3>
        <span className="text-[11px] text-slate-500">
          SL trails to T1 once hit
        </span>
      </div>
      {rows.length === 0 ? (
        <div className="px-4 py-6 text-xs text-slate-500 text-center">
          No closed level signals yet. Performance by zone type will populate automatically as trades finish.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-medium text-slate-500 uppercase tracking-wide">
                <th className="py-2.5 px-4">Level Type</th>
                <th className="py-2.5 px-3 text-right">Trades</th>
                <th className="py-2.5 px-3 text-right">T1 Hit %</th>
                <th className="py-2.5 px-3 text-right">T2</th>
                <th className="py-2.5 px-3 text-right">T1 Trail</th>
                <th className="py-2.5 px-3 text-right">SL</th>
                <th className="py-2.5 px-3 text-right">EOD</th>
                <th className="py-2.5 px-3 text-right">Win %</th>
                <th className="py-2.5 px-3 text-right">Avg %</th>
                <th className="py-2.5 px-4 text-right">Net P&amp;L</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={row.levelKind}
                  className="border-b border-slate-100 last:border-b-0 text-xs tabular-nums"
                >
                  <td className="py-2.5 px-4 font-semibold text-slate-900">
                    {levelKindLabel(row.levelKind)}
                  </td>
                  <td className="py-2.5 px-3 text-right text-slate-700">{row.trades}</td>
                  <td className="py-2.5 px-3 text-right font-medium text-emerald-700">
                    {row.t1HitRatePct.toFixed(1)}%
                  </td>
                  <td className="py-2.5 px-3 text-right text-emerald-700">{row.t2Hits}</td>
                  <td className="py-2.5 px-3 text-right text-emerald-700">{row.t1TrailExits}</td>
                  <td className="py-2.5 px-3 text-right text-red-700">{row.slHits}</td>
                  <td className="py-2.5 px-3 text-right text-slate-600">{row.eodExits}</td>
                  <td className="py-2.5 px-3 text-right text-slate-800">
                    {row.winRatePct.toFixed(1)}%
                  </td>
                  <td className={`py-2.5 px-3 text-right font-medium ${pnlTone(row.avgNetPct)}`}>
                    {fmtPct(row.avgNetPct)}
                  </td>
                  <td className={`py-2.5 px-4 text-right font-semibold ${pnlTone(row.totalNetRs)}`}>
                    {fmtRs(row.totalNetRs, true)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ClosedTradeRow({
  tr,
  onOpenChart,
}: {
  tr: PaperClosedTrade;
  onOpenChart: (exch: string, token: string) => void;
}) {
  return (
    <tr className="border-b border-slate-100 last:border-b-0 hover:bg-slate-50/70 transition-colors text-xs align-top">
      <td className="py-3 px-4">
        <div className="font-semibold text-slate-900">{tr.optionSymbol}</div>
        <div className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
          {tr.openedIstDay} · {tr.openedAtIst} → {tr.closedAtIst} ({tr.holdMinutes}m)
        </div>
      </td>

      <td className="py-3 px-3">
        <div className="text-slate-900 font-medium">{tr.levelLabel}</div>
        <div className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
          {levelKindLabel(tr.levelKind)} · R:R{' '}
          {tr.playbookRR !== null ? `1:${tr.playbookRR.toFixed(2)}` : '—'}
        </div>
      </td>

      <td className="py-3 px-3 tabular-nums">
        <div className="text-slate-800">
          {fmtPrice(tr.entryUnderlying)} → {fmtPrice(tr.exitUnderlying)}
        </div>
        <div className={`text-[11px] mt-0.5 ${pnlTone(tr.underlyingMovePct)}`}>
          Spot {fmtPct(tr.underlyingMovePct, 2)}
        </div>
      </td>

      <td className="py-3 px-3 tabular-nums">
        <div className={tr.t1Hit ? 'text-emerald-700 font-medium' : 'text-slate-500'}>
          {tr.t1Hit ? `Hit @ ${tr.t1HitAtIst}` : 'Missed'}
        </div>
        {tr.slMovedToT1 && (
          <div className="text-[11px] text-slate-500 mt-0.5">
            SL {fmtPrice(tr.initialUnderlyingSl)} → {fmtPrice(tr.underlyingSl)}
          </div>
        )}
      </td>

      <td className="py-3 px-3">
        <div
          className={`font-medium ${
            tr.exitReason === 'TARGET_2' || tr.exitReason === 'TARGET_1' || tr.exitReason === 'TARGET_1_SL'
              ? 'text-emerald-700'
              : tr.exitReason === 'UNDERLYING_SL'
                ? 'text-red-700'
                : 'text-slate-700'
          }`}
        >
          {tr.exitReasonLabel}
        </div>
        <div className="text-[11px] text-slate-400 mt-0.5 tabular-nums">
          Opt {fmtPrice(tr.entryOptionPrice)} → {fmtPrice(tr.exitOptionPrice)}
        </div>
      </td>

      <td className="py-3 px-3 text-right tabular-nums">
        <div className="text-slate-700">{fmtRs(tr.grossPnlRs, true)}</div>
        <div className="text-[11px] text-slate-400 mt-0.5">Fees {fmtRs(tr.chargesRs)}</div>
      </td>

      <td className="py-3 px-4 text-right tabular-nums">
        <div className={`font-semibold ${pnlTone(tr.netPnlRs)}`}>
          {fmtRs(tr.netPnlRs, true)}
        </div>
        <div className={`text-[11px] font-medium mt-0.5 ${pnlTone(tr.netPnlPct)}`}>
          {fmtPct(tr.netPnlPct)}
        </div>
      </td>

      <td className="py-3 px-3 text-right whitespace-nowrap">
        <button
          type="button"
          onClick={() => onOpenChart(tr.exch_seg, tr.token)}
          className="text-xs font-medium text-slate-600 hover:text-slate-900 inline-flex items-center gap-1 cursor-pointer"
        >
          <LineChart className="w-3.5 h-3.5" />
          Chart
        </button>
      </td>
    </tr>
  );
}

export function PaperTradingTab({
  paper,
  loading,
  error,
  onScanNow,
  onClosePosition,
  onCloseAll,
  onClearAll,
  onTestTelegram,
  onOpenChart,
}: PaperTradingTabProps) {
  const [subTab, setSubTab] = useState<StudySubTab>('live');
  const [confirmClear, setConfirmClear] = useState(false);

  const stats = paper?.stats;
  const positions = paper?.positions ?? [];
  const trades = paper?.trades ?? [];
  const levelBreakdown = paper?.levelBreakdown ?? [];
  const logs = paper?.logs ?? [];
  const telegram = paper?.telegram;

  const unrealizedNetSum = positions.reduce((sum, p) => sum + p.unrealizedNetRs, 0);

  return (
    <div className="space-y-5">
      {/* Unboxed heading & continuous status bar */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-xl font-bold tracking-tight text-slate-900">Level Study</h1>
          <p className="text-xs sm:text-sm text-slate-500">
            Continuous real Angel One options tracker (stocks + NIFTY/BANKNIFTY) — Playbook SL/T1/T2, moves SL to T1 to let winners run.
          </p>
          {paper && (
            <div className="pt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600 tabular-nums">
              <span className={paper.marketOpen ? 'text-emerald-700 font-medium' : 'text-slate-600 font-medium'}>
                {paper.marketOpen ? 'Continuous Live' : 'Waiting 09:15 IST'}
              </span>
              <span>Options: {paper.optionsCatalogCount.toLocaleString('en-IN')} contracts</span>
              <span
                className={
                  paper.angelQuoteStatus === 'UNAVAILABLE'
                    ? 'text-red-700'
                    : paper.angelQuoteStatus === 'OK'
                      ? 'text-emerald-700'
                      : 'text-slate-500'
                }
              >
                Angel One Quotes: {paper.angelQuoteStatus === 'OK' ? 'Live' : paper.angelQuoteStatus === 'UNAVAILABLE' ? 'Unavailable' : 'Idle'}
              </span>
              {paper.lastEvalIst && <span>Last tick {paper.lastEvalIst} IST</span>}
              {telegram?.configured ? (
                <span className="inline-flex items-center gap-1.5 text-emerald-700">
                  <Bell className="w-3.5 h-3.5" />
                  Telegram: Connected
                  {telegram.lastSentAtIso && (
                    <span className="text-slate-400">
                      (sent {formatIsoIstShort(telegram.lastSentAtIso)})
                    </span>
                  )}
                  <button
                    type="button"
                    disabled={loading}
                    onClick={onTestTelegram}
                    className="ml-1 text-slate-900 underline underline-offset-2 hover:text-slate-600 disabled:opacity-40 cursor-pointer"
                  >
                    Test Alert
                  </button>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-amber-800">
                  <Bell className="w-3.5 h-3.5" />
                  Telegram: Add <span className="font-mono font-medium">TELEGRAM_BOT_TOKEN</span> &amp;{' '}
                  <span className="font-mono font-medium">TELEGRAM_CHAT_ID</span> in Secrets
                </span>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={loading}
            onClick={onScanNow}
            className="px-3 py-1.5 text-xs font-medium bg-white border border-slate-200 text-slate-800 rounded-lg hover:bg-slate-50 disabled:opacity-40 inline-flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Scan Now
          </button>

          {confirmClear ? (
            <div className="inline-flex items-center gap-1.5 bg-red-50 border border-red-200 rounded-lg px-2.5 py-1">
              <span className="text-xs text-red-900 font-medium">Clear all data?</span>
              <button
                type="button"
                disabled={loading}
                onClick={() => {
                  setConfirmClear(false);
                  onClearAll();
                }}
                className="text-xs font-semibold text-red-700 hover:text-red-900 underline underline-offset-2 cursor-pointer"
              >
                Confirm
              </button>
              <button
                type="button"
                onClick={() => setConfirmClear(false)}
                className="text-xs font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={loading || (positions.length === 0 && trades.length === 0)}
              onClick={() => setConfirmClear(true)}
              className="px-3 py-1.5 text-xs font-medium bg-white border border-slate-200 text-slate-700 rounded-lg hover:bg-slate-50 hover:text-red-700 disabled:opacity-40 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Clear Data
            </button>
          )}
        </div>
      </div>

      {/* Inline error / quote warning banners */}
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-2.5 text-xs text-red-800 flex items-start gap-2">
          <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}
      {!error && paper?.angelQuoteStatus === 'UNAVAILABLE' && paper.lastQuoteError && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-2.5 text-xs text-amber-900 flex items-start gap-2">
          <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <span>Angel One quote feed: {paper.lastQuoteError}</span>
        </div>
      )}
      {!error && telegram?.lastError && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-2.5 text-xs text-amber-900 flex items-start gap-2">
          <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <span>Telegram alert error: {telegram.lastError}</span>
        </div>
      )}

      {/* 4-cell KPI strip (strictly zero equity/capital wallet metrics) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-lg divide-y lg:divide-y-0 divide-x-0 lg:divide-x divide-slate-200 overflow-hidden">
        <div className="p-4 border-r border-slate-200 lg:border-r-0">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">
            Open Signals
          </div>
          <div className="text-2xl font-bold text-slate-900 tabular-nums mt-1">
            {stats?.openCount ?? 0}
          </div>
          <div className="text-xs text-slate-500 mt-1 tabular-nums">
            Open MTM: <span className={`font-medium ${pnlTone(unrealizedNetSum)}`}>{fmtRs(unrealizedNetSum, true)}</span>
          </div>
        </div>

        <div className="p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">
            Closed
          </div>
          <div className="text-2xl font-bold text-slate-900 tabular-nums mt-1">
            {stats?.closedCount ?? 0}
          </div>
          <div className="text-xs text-slate-500 mt-1 tabular-nums">
            T1 Trail: {stats?.t1TrailCount ?? 0} · T2: {stats?.t2HitsTotal ?? 0} · SL: {stats?.slHitsTotal ?? 0}
          </div>
        </div>

        <div className="p-4 border-r border-slate-200 lg:border-r-0">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">
            T1 Hit Rate
          </div>
          <div className="text-2xl font-bold text-emerald-700 tabular-nums mt-1">
            {stats ? `${stats.t1HitRatePct.toFixed(1)}%` : '0.0%'}
          </div>
          <div className="text-xs text-slate-500 mt-1 tabular-nums">
            Win Rate: {stats ? `${stats.winRatePct.toFixed(1)}%` : '0.0%'}
            {stats?.profitFactor !== null && stats?.profitFactor !== undefined
              ? ` · PF ${stats.profitFactor.toFixed(2)}`
              : ''}
          </div>
        </div>

        <div className="p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">
            Net P&amp;L (Option)
          </div>
          <div className={`text-2xl font-bold tabular-nums mt-1 ${pnlTone(stats?.totalNetRs ?? 0)}`}>
            {fmtRs(stats?.totalNetRs ?? 0, true)}
            <span className="text-sm font-medium ml-1.5">
              ({fmtPct(stats?.avgNetPct ?? 0)})
            </span>
          </div>
          <div className="text-xs text-slate-500 mt-1 tabular-nums">
            Gross {fmtRs(stats?.totalGrossRs ?? 0, true)} · Fees {fmtRs(stats?.totalChargesRs ?? 0)}
          </div>
        </div>
      </div>

      {/* Sub-navigation tabs */}
      <div className="flex items-center justify-between border-b border-slate-200 gap-4">
        <div className="flex items-center gap-6 text-sm font-medium">
          {[
            { id: 'live' as const, label: `Live (${positions.length})` },
            { id: 'results' as const, label: `Results (${trades.length})` },
            { id: 'activity' as const, label: `Activity (${logs.length})` },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id)}
              className={`pb-2.5 border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                subTab === t.id
                  ? 'border-slate-900 text-slate-900'
                  : 'border-transparent text-slate-500 hover:text-slate-900'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {subTab === 'live' && positions.length > 0 && (
          <button
            type="button"
            disabled={loading}
            onClick={onCloseAll}
            className="mb-2 text-xs font-medium text-red-700 hover:text-red-900 disabled:opacity-40 cursor-pointer whitespace-nowrap"
          >
            Close All Open ({positions.length})
          </button>
        )}
      </div>

      {/* LIVE tab */}
      {subTab === 'live' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          {positions.length === 0 ? (
            <div className="px-6 py-12 text-center space-y-1.5">
              <p className="text-sm font-medium text-slate-900">No open study positions right now</p>
              <p className="text-xs text-slate-500 max-w-md mx-auto">
                During NSE hours (09:15–15:20 IST), every Touching Watch Long (CE) and Watch Short (PE) Playbook setup opens automatically on real Angel One Ask quotes (spread ≤ 5%). You can also trigger one directly from the Playbook tab.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-medium text-slate-500 uppercase tracking-wide">
                    <th className="py-2.5 px-4">Contract</th>
                    <th className="py-2.5 px-4">Playbook Zone</th>
                    <th className="py-2.5 px-4">Underlying vs SL / T1 / T2</th>
                    <th className="py-2.5 px-4">Angel One Quote</th>
                    <th className="py-2.5 px-4 text-right">Option Net P&amp;L</th>
                    <th className="py-2.5 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {positions.map((pos) => (
                    <PositionRow
                      key={pos.id}
                      pos={pos}
                      loading={loading}
                      onClose={onClosePosition}
                      onOpenChart={onOpenChart}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* RESULTS tab */}
      {subTab === 'results' && (
        <div className="space-y-4">
          <LevelBreakdownTable rows={levelBreakdown} />

          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
              <h3 className="text-xs font-semibold text-slate-900 uppercase tracking-wide">
                Closed Trades Journal
              </h3>
              <span className="text-[11px] text-slate-500 tabular-nums">
                {trades.length} total
              </span>
            </div>
            {trades.length === 0 ? (
              <div className="px-6 py-10 text-center text-xs text-slate-500">
                No closed trades yet. Completed T1/T2/SL and manual exits will be recorded here with real Angel One fills and NSE charges.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-medium text-slate-500 uppercase tracking-wide">
                      <th className="py-2.5 px-4">Contract</th>
                      <th className="py-2.5 px-3">Playbook Zone</th>
                      <th className="py-2.5 px-3">Underlying</th>
                      <th className="py-2.5 px-3">T1 Milestone</th>
                      <th className="py-2.5 px-3">Final Exit</th>
                      <th className="py-2.5 px-3 text-right">Gross / Fees</th>
                      <th className="py-2.5 px-4 text-right">Net P&amp;L</th>
                      <th className="py-2.5 px-3 text-right">Chart</th>
                    </tr>
                  </thead>
                  <tbody>
                    {trades.map((tr) => (
                      <ClosedTradeRow key={tr.id} tr={tr} onOpenChart={onOpenChart} />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ACTIVITY tab */}
      {subTab === 'activity' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          {logs.length === 0 ? (
            <div className="px-6 py-10 text-center text-xs text-slate-500">
              No activity logged yet.
            </div>
          ) : (
            <ul className="divide-y divide-slate-100">
              {logs.map((entry) => (
                <li key={entry.id} className="px-4 py-2.5 flex items-start gap-3 text-xs">
                  <span className="text-[11px] text-slate-400 tabular-nums shrink-0 mt-0.5">
                    {entry.timeIst}
                  </span>
                  <span
                    className={`w-14 shrink-0 font-semibold uppercase tracking-wide text-[10px] mt-0.5 ${
                      entry.kind === 'ENTRY'
                        ? 'text-slate-900'
                        : entry.kind === 'T1'
                          ? 'text-emerald-700'
                          : entry.kind === 'EXIT'
                            ? 'text-blue-700'
                            : entry.kind === 'SKIP'
                              ? 'text-amber-700'
                              : 'text-slate-500'
                    }`}
                  >
                    {entry.kind}
                  </span>
                  <span className="text-slate-700 leading-relaxed">{entry.message}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
