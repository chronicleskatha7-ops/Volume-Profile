import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type {
  PaperReplayResponse,
  PaperStateResponse,
  PaperTrade,
} from '../types.ts';
import { formatCvdValue } from '../lib/cvd.ts';

interface PaperTradingTabProps {
  state: PaperStateResponse | null;
  loading: boolean;
  replay: PaperReplayResponse | null;
  replaying: boolean;
  onToggleEnabled: (enabled: boolean) => void;
  onCloseTrade: (id: string) => void;
  onRunReplay: () => void;
  onOpenChart: (exchange: string, token: string) => void;
}

type ViewSection = 'live' | 'replay' | 'history';

function fmtRs(n: number): string {
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtSignedRs(n: number): string {
  const sign = n > 0 ? '+' : n < 0 ? '-' : '';
  return `${sign}₹${fmtRs(Math.abs(n))}`;
}

function fmtSignedR(n: number): string {
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toFixed(2)}R`;
}

function exitLabel(reason: PaperTrade['exitReason']): string {
  switch (reason) {
    case 'TARGET_2':
      return 'Target 2 (3R)';
    case 'TRAIL_SL_AT_T1':
      return 'Trail SL at T1 (1.5R)';
    case 'INITIAL_SL':
      return 'Initial SL';
    case 'EOD_SQUAREOFF':
      return 'EOD 15:15';
    case 'MANUAL_CLOSE':
      return 'Manual Close';
    default:
      return '—';
  }
}

function TradeTable({
  trades,
  showClose,
  onCloseTrade,
  onOpenChart,
}: {
  trades: PaperTrade[];
  showClose: boolean;
  onCloseTrade?: (id: string) => void;
  onOpenChart: (exchange: string, token: string) => void;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left border-collapse">
        <thead>
          <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-medium text-slate-500">
            <th className="py-2.5 px-4 whitespace-nowrap">Stock</th>
            <th className="py-2.5 px-3 whitespace-nowrap">Side / Phase</th>
            <th className="py-2.5 px-3 whitespace-nowrap">Time (IST)</th>
            <th className="py-2.5 px-3 text-right whitespace-nowrap">Entry</th>
            <th className="py-2.5 px-3 text-right whitespace-nowrap">SL (Active)</th>
            <th className="py-2.5 px-3 text-right whitespace-nowrap">T1 / T2</th>
            <th className="py-2.5 px-3 text-right whitespace-nowrap">RVOL · CVD</th>
            <th className="py-2.5 px-3 whitespace-nowrap">VP POC (D-2→D-1→D0)</th>
            <th className="py-2.5 px-3 text-right whitespace-nowrap">P&amp;L (R)</th>
            <th className="py-2.5 px-4 text-right whitespace-nowrap">Action</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 text-xs">
          {trades.map((t) => {
            const isOpen = t.status === 'OPEN';
            const pnl = isOpen ? t.unrealizedPnlRs : (t.realizedPnlRs ?? 0);
            const rVal = isOpen ? t.unrealizedR : (t.realizedR ?? 0);
            const isBuy = t.side === 'BUY';

            return (
              <tr key={t.id} className="hover:bg-slate-50/90 transition-colors">
                <td className="py-2.5 px-4 whitespace-nowrap">
                  <div className="font-semibold text-slate-900">{t.name}</div>
                  <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                    {t.symbol} · Qty {t.qty.toLocaleString('en-IN')}
                  </div>
                </td>

                <td className="py-2.5 px-3 whitespace-nowrap">
                  <div className={`font-semibold ${isBuy ? 'text-emerald-700' : 'text-red-700'}`}>
                    {t.side}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {t.phase === 'T1_HIT_TRAILING'
                      ? 'T1 hit · SL trailed'
                      : t.status === 'CLOSED'
                        ? exitLabel(t.exitReason)
                        : 'Open · Initial SL'}
                  </div>
                </td>

                <td className="py-2.5 px-3 whitespace-nowrap font-mono tabular-nums">
                  <div className="text-slate-900">{t.openedBarTimeIst}</div>
                  <div className="text-[11px] text-slate-500">
                    {t.exitTimeIst ? `Exit ${t.exitTimeIst.slice(0, 5)}` : t.t1HitTimeIst ? `T1 ${t.t1HitTimeIst.slice(0, 5)}` : t.dayDate}
                  </div>
                </td>

                <td className="py-2.5 px-3 text-right whitespace-nowrap font-mono tabular-nums">
                  <div className="text-slate-900">₹{fmtRs(t.entryPrice)}</div>
                  <div className="text-[11px] text-slate-500">
                    {isOpen ? `LTP ₹${fmtRs(t.lastPrice)}` : `Exit ₹${fmtRs(t.exitPrice ?? t.lastPrice)}`}
                  </div>
                </td>

                <td className="py-2.5 px-3 text-right whitespace-nowrap font-mono tabular-nums">
                  <div className={t.phase === 'T1_HIT_TRAILING' ? 'font-semibold text-emerald-700' : 'text-slate-900'}>
                    ₹{fmtRs(t.currentSl)}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    Init ₹{fmtRs(t.initialSl)}
                  </div>
                </td>

                <td className="py-2.5 px-3 text-right whitespace-nowrap font-mono tabular-nums">
                  <div className="text-slate-900">₹{fmtRs(t.target1)}</div>
                  <div className="text-[11px] text-slate-500">T2 ₹{fmtRs(t.target2)}</div>
                </td>

                <td className="py-2.5 px-3 text-right whitespace-nowrap font-mono tabular-nums">
                  <div className="text-slate-900">
                    {t.rvol5m.toFixed(2)}× <span className="text-[10px] text-slate-400">{t.rvolSource === 'TODAY_AVG' ? 'day' : '30d'}</span>
                  </div>
                  <div className={`text-[11px] ${t.cvdAtEntry >= 0 ? 'text-emerald-700' : 'text-red-700'}`}>
                    {formatCvdValue(t.cvdAtEntry)}
                  </div>
                </td>

                <td className="py-2.5 px-3 whitespace-nowrap font-mono tabular-nums text-[11px] text-slate-600">
                  {fmtRs(t.vpPrev2.poc)} → {fmtRs(t.vpPrev1.poc)} → <span className="font-semibold text-slate-900">{fmtRs(t.vpToday.poc)}</span>
                </td>

                <td className="py-2.5 px-3 text-right whitespace-nowrap font-mono tabular-nums">
                  <div className={`font-semibold ${pnl > 0 ? 'text-emerald-700' : pnl < 0 ? 'text-red-700' : 'text-slate-700'}`}>
                    {fmtSignedRs(pnl)}
                  </div>
                  <div className="text-[11px] text-slate-500">{fmtSignedR(rVal)}</div>
                </td>

                <td className="py-2.5 px-4 text-right whitespace-nowrap">
                  <div className="inline-flex items-center gap-1.5">
                    {showClose && isOpen && onCloseTrade && (
                      <button
                        type="button"
                        onClick={() => onCloseTrade(t.id)}
                        className="px-2.5 py-1.5 text-xs font-medium text-red-700 border border-red-200 rounded-md hover:border-red-400 transition-colors cursor-pointer"
                      >
                        Close
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onOpenChart(t.exch_seg, t.token)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-md hover:border-slate-400 hover:text-slate-900 transition-colors cursor-pointer"
                    >
                      Open
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function PaperTradingTab({
  state,
  loading,
  replay,
  replaying,
  onToggleEnabled,
  onCloseTrade,
  onRunReplay,
  onOpenChart,
}: PaperTradingTabProps) {
  const [section, setSection] = useState<ViewSection>('live');

  const summary = section === 'replay' && replay ? replay.summary : state?.summary;

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight text-slate-900">
            Paper Trading
          </h1>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 tabular-nums">
            <span>VP bias (D-2 &amp; D-1)</span>
            <span aria-hidden="true">·</span>
            <span>09:15–09:20 breakout close</span>
            <span aria-hidden="true">·</span>
            <span>RVOL ≥ {state?.rules.rvolMin ?? 1.5}× (30d slot avg)</span>
            <span aria-hidden="true">·</span>
            <span>New session CVD extreme</span>
            {state && (
              <>
                <span aria-hidden="true">·</span>
                <span className={state.marketOpen ? 'text-emerald-700 font-medium' : 'text-amber-700 font-medium'}>
                  {state.marketOpen ? `Live NSE · ${state.istTime} IST` : `Market closed (${state.istDay})`}
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => onToggleEnabled(!(state?.enabled ?? true))}
            className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              state?.enabled
                ? 'bg-slate-900 border-slate-900 text-white hover:bg-slate-800'
                : 'bg-white border-slate-200 text-slate-700 hover:border-slate-300'
            }`}
          >
            {state?.enabled ? 'Auto-Entry On' : 'Auto-Entry Paused'}
          </button>

          <button
            type="button"
            onClick={() => {
              setSection('replay');
              onRunReplay();
            }}
            disabled={replaying}
            className="px-3 py-1.5 text-xs font-medium bg-white border border-slate-200 rounded-lg text-slate-700 hover:border-slate-300 hover:text-slate-900 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {replaying ? 'Replaying...' : 'Replay Latest Session'}
          </button>
        </div>
      </div>

      {/* 4-cell KPI summary strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-lg divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="px-4 py-3.5 space-y-1">
          <div className="text-xs text-slate-500">
            {section === 'replay' && replay ? `Replay Net P&L (${replay.sessionDate})` : 'Net P&L Today'}
          </div>
          <div
            className={`text-2xl font-semibold font-mono tabular-nums ${
              (summary?.netPnlRs ?? 0) > 0
                ? 'text-emerald-700'
                : (summary?.netPnlRs ?? 0) < 0
                  ? 'text-red-700'
                  : 'text-slate-900'
            }`}
          >
            {summary ? fmtSignedRs(summary.netPnlRs) : '—'}
          </div>
          <div className="text-xs text-slate-500 tabular-nums">
            {summary ? `${fmtSignedR(summary.netR)} · Risk ₹${(state?.rules.riskPerTradeRs ?? 10000).toLocaleString('en-IN')}/trade` : 'Loading'}
          </div>
        </div>

        <div className="px-4 py-3.5 space-y-1">
          <div className="text-xs text-slate-500">Trades</div>
          <div className="text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            {summary ? summary.totalTrades : '—'}
          </div>
          <div className="text-xs text-slate-500 tabular-nums">
            {summary ? `${summary.openCount} open · ${summary.closedCount} closed` : 'Waiting'}
          </div>
        </div>

        <div className="px-4 py-3.5 space-y-1">
          <div className="text-xs text-slate-500">Trailing Winners (SL at T1)</div>
          <div className="text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            {summary ? summary.t1TrailingCount : '—'}
          </div>
          <div className="text-xs text-slate-500 tabular-nums">
            T1 1:1.5R → trail SL to T1 → T2 1:3R
          </div>
        </div>

        <div className="px-4 py-3.5 space-y-1">
          <div className="text-xs text-slate-500">Win Rate</div>
          <div className="text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            {summary && summary.closedCount > 0 ? `${summary.winRatePct.toFixed(0)}%` : '—'}
          </div>
          <div className="text-xs text-slate-500 tabular-nums">
            {summary ? `${summary.wins}W · ${summary.losses}L · ${state?.baselineCount ?? 0} baselines` : 'Loading baselines'}
          </div>
        </div>
      </div>

      {/* View switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
          {([
            { id: 'live', label: `Live Today (${(state?.openTrades.length ?? 0) + (state?.closedTrades.length ?? 0)})` },
            { id: 'replay', label: replay ? `Replay ${replay.sessionDate} (${replay.trades.length})` : 'Latest Session Replay' },
            { id: 'history', label: `History (${state?.historyTrades.length ?? 0})` },
          ] as const).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => {
                setSection(opt.id);
                if (opt.id === 'replay' && !replay && !replaying) {
                  onRunReplay();
                }
              }}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                section === opt.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="text-xs text-slate-500 tabular-nums">
          Window {state?.rules.entryWindowIst ?? '09:20–14:30'} IST · Square-off {state?.rules.eodSquareOffIst ?? '15:15'} IST · Telegram alerts: divergences only
        </div>
      </div>

      {/* LIVE VIEW */}
      {section === 'live' && (
        <div className="space-y-5">
          {/* Open Positions */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900">Open Positions</h2>
              <span className="text-xs text-slate-500 tabular-nums">{state?.openTrades.length ?? 0} active</span>
            </div>
            {!state && loading ? (
              <div className="p-6 space-y-3">
                {[0, 1].map((i) => <div key={i} className="h-10 bg-slate-100 rounded animate-pulse" />)}
              </div>
            ) : (state?.openTrades.length ?? 0) === 0 ? (
              <div className="px-6 py-10 text-center space-y-2">
                <div className="text-sm font-medium text-slate-900">No open paper positions right now</div>
                <p className="text-xs text-slate-500 max-w-md mx-auto leading-relaxed">
                  Entries trigger automatically across all 220 futures on closed 5m bars between 09:20 and 14:30 IST whenever VP bias, 9:20 breakout + 1.5× slot RVOL, and new session CVD extreme all align.
                </p>
                {!state?.marketOpen && (
                  <button
                    type="button"
                    onClick={() => {
                      setSection('replay');
                      onRunReplay();
                    }}
                    className="mt-1 px-4 py-2 text-xs font-semibold bg-slate-900 text-white rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
                  >
                    Replay Latest Session
                  </button>
                )}
              </div>
            ) : (
              <TradeTable
                trades={state?.openTrades ?? []}
                showClose
                onCloseTrade={onCloseTrade}
                onOpenChart={onOpenChart}
              />
            )}
          </div>

          {/* Closed Today */}
          {(state?.closedTrades.length ?? 0) > 0 && (
            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900">Closed Today</h2>
                <span className="text-xs text-slate-500 tabular-nums">{state?.closedTrades.length ?? 0} trades</span>
              </div>
              <TradeTable trades={state?.closedTrades ?? []} showClose={false} onOpenChart={onOpenChart} />
            </div>
          )}

          {/* 3-Condition Readiness Watchlist */}
          {(state?.watchlist.length ?? 0) > 0 && (
            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900">Live Setup Readiness (2+ Conditions Met)</h2>
                <span className="text-xs text-slate-500 tabular-nums">{state?.watchlist.length ?? 0} forming</span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-medium text-slate-500">
                      <th className="py-2.5 px-4">Stock</th>
                      <th className="py-2.5 px-3">Bias</th>
                      <th className="py-2.5 px-3 text-center">VP (D-2 &amp; D-1)</th>
                      <th className="py-2.5 px-3 text-center">9:20 Break</th>
                      <th className="py-2.5 px-3 text-center">RVOL ≥ 1.5×</th>
                      <th className="py-2.5 px-3 text-center">New CVD Ext</th>
                      <th className="py-2.5 px-3">Status</th>
                      <th className="py-2.5 px-4 text-right">Chart</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {state?.watchlist.map((w) => (
                      <tr key={`${w.exch_seg}:${w.token}`} className="hover:bg-slate-50/90">
                        <td className="py-2.5 px-4 whitespace-nowrap font-semibold text-slate-900">{w.name}</td>
                        <td className={`py-2.5 px-3 font-semibold ${w.bias === 'BUY' ? 'text-emerald-700' : 'text-red-700'}`}>
                          {w.bias ?? '—'}
                        </td>
                        <td className={`py-2.5 px-3 text-center font-medium ${w.vpAligned ? 'text-emerald-700' : 'text-slate-400'}`}>
                          {w.vpAligned ? 'Yes' : 'No'}
                        </td>
                        <td className={`py-2.5 px-3 text-center font-medium ${w.breakoutAligned ? 'text-emerald-700' : 'text-slate-400'}`}>
                          {w.breakoutAligned ? 'Yes' : 'No'}
                        </td>
                        <td className={`py-2.5 px-3 text-center font-mono tabular-nums ${w.rvolAligned ? 'text-emerald-700 font-medium' : 'text-slate-400'}`}>
                          {w.rvol5m !== null ? `${w.rvol5m.toFixed(2)}×` : '—'}
                        </td>
                        <td className={`py-2.5 px-3 text-center font-medium ${w.cvdAligned ? 'text-emerald-700' : 'text-slate-400'}`}>
                          {w.cvdAligned ? 'Yes' : 'No'}
                        </td>
                        <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap">{w.reason}</td>
                        <td className="py-2.5 px-4 text-right">
                          <button
                            type="button"
                            onClick={() => onOpenChart(w.exch_seg, w.token)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-md hover:border-slate-400 cursor-pointer"
                          >
                            Open
                            <ChevronRight className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* REPLAY VIEW (Off-hours bar-by-bar simulation of latest completed session) */}
      {section === 'replay' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">
              {replay ? `Latest Session Replay — ${replay.sessionDate}` : 'Latest Session Replay'}
            </h2>
            <span className="text-xs text-slate-500 tabular-nums">
              {replay ? `${replay.totalScanned} futures tested bar-by-bar · No Telegram alerts sent` : 'Simulating exact 3 rules'}
            </span>
          </div>
          {replaying ? (
            <div className="p-6 space-y-3">
              {[0, 1, 2, 3].map((i) => <div key={i} className="h-10 bg-slate-100 rounded animate-pulse" />)}
            </div>
          ) : !replay || replay.trades.length === 0 ? (
            <div className="px-6 py-12 text-center text-xs text-slate-500">
              No trades aligned all 3 rules in {replay?.sessionDate ?? 'the latest session'}.
            </div>
          ) : (
            <TradeTable trades={replay.trades} showClose={false} onOpenChart={onOpenChart} />
          )}
        </div>
      )}

      {/* HISTORY VIEW */}
      {section === 'history' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Trade History</h2>
            <span className="text-xs text-slate-500 tabular-nums">{state?.historyTrades.length ?? 0} recent trades</span>
          </div>
          {(state?.historyTrades.length ?? 0) === 0 ? (
            <div className="px-6 py-12 text-center text-xs text-slate-500">
              Completed live paper trades will appear here automatically.
            </div>
          ) : (
            <TradeTable trades={state?.historyTrades ?? []} showClose={false} onOpenChart={onOpenChart} />
          )}
        </div>
      )}

      {/* Concise transparent methodology note */}
      <p className="text-xs text-slate-500 leading-relaxed">
        Entry executes at the closing price of the confirming 5m breakout candle (`09:20–14:30 IST`). Initial SL is that breakout candle&apos;s low (Buy) or high (Sell); hitting Target 1 (`1:1.5R`) moves SL directly to Target 1 and lets winners run to Target 2 (`1:3R`). CVD uses the Chart tab&apos;s `close_prev` 1m polarity proxy.
      </p>
    </div>
  );
}
