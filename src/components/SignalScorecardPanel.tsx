import { useMemo, useState } from 'react';
import { AlertTriangle, RotateCcw, X } from 'lucide-react';
import {
  DEFAULT_ABSORPTION_CONFIG,
  type AbsorptionConfig,
  type AbsorptionScorecard,
  type AbsorptionSignal,
  type BucketStats,
} from '../lib/absorptionEngine.ts';
import { formatCvdValue } from '../lib/cvd.ts';

interface SignalScorecardPanelProps {
  symbol: string;
  sessionsCount: number;
  timeframe: number;
  signals: AbsorptionSignal[];
  scorecard: AbsorptionScorecard;
  selectedSignalId: string | null;
  config: AbsorptionConfig;
  onConfigChange: (next: AbsorptionConfig) => void;
  onSelectSignal: (sig: AbsorptionSignal) => void;
  onClose: () => void;
}

type PanelTab = 'signals' | 'scorecard' | 'tune';
type SignalFilter = 'confirmed' | 'high' | 'all';

function fmtPrice(p: number): string {
  return p.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtR(r: number): string {
  return `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`;
}

function badgeForKind(sig: AbsorptionSignal): { text: string; cls: string } {
  const arrow = sig.direction === 'BULL' ? '▲' : '▼';
  const base = sig.kind === 'BOTH' ? 'AE' : sig.kind === 'ABS' ? 'A' : 'E';
  const cls =
    sig.direction === 'BULL'
      ? 'bg-teal-50 text-teal-800 border-teal-200'
      : 'bg-rose-50 text-rose-800 border-rose-200';
  return { text: `${base}${arrow}`, cls };
}

function outcomeBadge(outcome: string | null | undefined, r?: number): { text: string; cls: string } {
  if (!outcome) return { text: '—', cls: 'text-slate-400' };
  if (outcome === 'WIN') return { text: r !== undefined ? fmtR(r) : 'WIN', cls: 'text-emerald-700 font-semibold' };
  if (outcome === 'TRAIL') {
    const val = r ?? 0;
    return {
      text: r !== undefined ? `TR ${fmtR(r)}` : 'TRAIL',
      cls: val > 0.05 ? 'text-emerald-700 font-semibold' : 'text-amber-700 font-medium',
    };
  }
  if (outcome === 'LOSS') return { text: r !== undefined ? fmtR(r) : 'LOSS', cls: 'text-rose-700 font-semibold' };
  if (outcome === 'EOD') {
    return {
      text: r !== undefined ? `EOD ${fmtR(r)}` : 'EOD',
      cls: (r ?? 0) >= 0 ? 'text-teal-700 font-medium' : 'text-amber-700 font-medium',
    };
  }
  return { text: 'OPEN', cls: 'text-slate-500' };
}

function BucketRow({ row, highlight }: { row: BucketStats; highlight?: boolean }) {
  return (
    <tr className={`border-b border-slate-100 text-[11px] font-mono tabular-nums ${highlight ? 'bg-slate-50 font-medium' : ''}`}>
      <td className="py-1.5 pr-2 font-sans text-slate-700 whitespace-nowrap">{row.label}</td>
      <td className="py-1.5 px-1 text-right text-slate-600">{row.resolved}</td>
      <td className="py-1.5 px-1 text-right text-slate-700">
        {row.wins + row.losses > 0 ? `${row.winRatePct.toFixed(0)}%` : '—'}
      </td>
      <td className={`py-1.5 px-1 text-right font-semibold ${row.avgR > 0 ? 'text-emerald-700' : row.avgR < 0 ? 'text-rose-700' : 'text-slate-500'}`}>
        {row.resolved > 0 ? fmtR(row.avgR) : '—'}
      </td>
      <td className={`py-1.5 pl-1 text-right ${row.totalR > 0 ? 'text-emerald-700' : row.totalR < 0 ? 'text-rose-700' : 'text-slate-500'}`}>
        {row.resolved > 0 ? fmtR(row.totalR) : '—'}
      </td>
    </tr>
  );
}

export function SignalScorecardPanel({
  symbol,
  sessionsCount,
  timeframe,
  signals,
  scorecard,
  selectedSignalId,
  config,
  onConfigChange,
  onSelectSignal,
  onClose,
}: SignalScorecardPanelProps) {
  const [panelTab, setPanelTab] = useState<PanelTab>('signals');
  const [filter, setFilter] = useState<SignalFilter>('confirmed');

  const selectedSignal = useMemo(
    () => signals.find((s) => s.id === selectedSignalId) ?? null,
    [signals, selectedSignalId],
  );

  const filteredSignals = useMemo(() => {
    const rev = [...signals].reverse();
    if (filter === 'confirmed') return rev.filter((s) => s.status === 'CONFIRMED');
    if (filter === 'high') return rev.filter((s) => s.status === 'CONFIRMED' && s.score >= 70);
    return rev;
  }, [signals, filter]);

  const updateField = <K extends keyof AbsorptionConfig>(key: K, val: AbsorptionConfig[K]) => {
    onConfigChange({ ...config, [key]: val });
  };

  return (
    <div className="w-full lg:w-[340px] shrink-0 bg-white border border-slate-200 rounded-lg flex flex-col min-h-[280px] max-h-full overflow-hidden">
      {/* Header */}
      <div className="px-3 py-2 border-b border-slate-200 flex items-center justify-between gap-2 bg-slate-50/70">
        <div className="min-w-0">
          <div className="text-xs font-semibold text-slate-900 truncate">
            4-Gate ABS / EXH Confluence
          </div>
          <div className="text-[10.5px] font-mono text-slate-500 truncate">
            {symbol} · {timeframe === 60 ? '1h' : `${timeframe}m`} · {sessionsCount}d replay
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          title="Close panel"
          className="p-1 text-slate-400 hover:text-slate-700 rounded hover:bg-slate-200/60 cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Sub-navigation */}
      <div className="px-2 pt-2 pb-1.5 border-b border-slate-100 flex items-center gap-1">
        {(
          [
            { id: 'signals', label: `Signals (${scorecard.confirmedCount})` },
            { id: 'scorecard', label: 'Scorecard' },
            { id: 'tune', label: 'Tune' },
          ] as const
        ).map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setPanelTab(t.id)}
            className={`flex-1 py-1 px-2 text-[11px] font-medium rounded cursor-pointer whitespace-nowrap ${
              panelTab === t.id
                ? 'bg-slate-900 text-white'
                : 'bg-slate-100 text-slate-600 hover:text-slate-900'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Tab Body */}
      <div className="flex-1 min-h-0 overflow-y-auto p-2.5 space-y-2.5">
        {panelTab === 'signals' && (
          <>
            {/* Compact KPI Strip */}
            <div className="grid grid-cols-3 gap-1.5 text-center">
              <div className="bg-slate-50 border border-slate-100 rounded px-1.5 py-1">
                <div className="text-[10px] text-slate-500">Confirmed</div>
                <div className="text-xs font-mono font-semibold text-slate-900 tabular-nums">
                  {scorecard.confirmedCount}/{scorecard.totalSetups}
                </div>
              </div>
              <div className="bg-slate-50 border border-slate-100 rounded px-1.5 py-1">
                <div className="text-[10px] text-slate-500">Win Rate</div>
                <div className="text-xs font-mono font-semibold text-slate-900 tabular-nums">
                  {scorecard.gate4All.wins + scorecard.gate4All.losses > 0
                    ? `${scorecard.gate4All.winRatePct.toFixed(0)}%`
                    : '—'}
                </div>
              </div>
              <div className="bg-slate-50 border border-slate-100 rounded px-1.5 py-1">
                <div className="text-[10px] text-slate-500">Expectancy</div>
                <div
                  className={`text-xs font-mono font-semibold tabular-nums ${
                    scorecard.gate4All.avgR > 0
                      ? 'text-emerald-700'
                      : scorecard.gate4All.avgR < 0
                        ? 'text-rose-700'
                        : 'text-slate-600'
                  }`}
                >
                  {scorecard.gate4All.resolved > 0 ? fmtR(scorecard.gate4All.avgR) : '—'}
                </div>
              </div>
            </div>

            {/* Selected Signal Inspector */}
            {selectedSignal && (
              <div className="border border-slate-200 bg-slate-50/60 rounded-md p-2.5 space-y-2 text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className={`px-1.5 py-0.5 border rounded font-mono font-semibold text-[10.5px] ${badgeForKind(selectedSignal).cls}`}>
                      {badgeForKind(selectedSignal).text}
                    </span>
                    <span className="font-mono font-semibold text-slate-900 truncate">
                      {selectedSignal.sessionDate.slice(5)} {selectedSignal.setupTimeIst}
                    </span>
                    {selectedSignal.isSequenceUpgrade && (
                      <span className="text-[9.5px] font-semibold text-amber-800 bg-amber-100 px-1 rounded">
                        SEQ
                      </span>
                    )}
                  </div>
                  <span className="font-mono font-semibold text-slate-800 tabular-nums shrink-0">
                    Score {selectedSignal.score}
                  </span>
                </div>

                {selectedSignal.lowConfidence && selectedSignal.lowConfidenceNote && (
                  <div className="flex items-start gap-1.5 bg-amber-50 border border-amber-200 rounded px-2 py-1 text-[10.5px] text-amber-900">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600" />
                    <span>Low-conf CVD: {selectedSignal.lowConfidenceNote}</span>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-x-2 gap-y-1 font-mono tabular-nums text-[10.5px]">
                  <div>
                    <span className="font-sans text-slate-500">Level:</span>{' '}
                    <span className="text-slate-900 font-medium">{selectedSignal.level.label}</span>
                  </div>
                  <div className="text-right text-slate-700">₹{fmtPrice(selectedSignal.level.price)}</div>
                  <div>
                    <span className="font-sans text-slate-500">RVol:</span>{' '}
                    <span className="text-slate-900">{selectedSignal.rvol.toFixed(1)}×</span>
                  </div>
                  <div className="text-right">
                    <span className="font-sans text-slate-500">ΔCVD:</span>{' '}
                    <span className={selectedSignal.cvdDelta >= 0 ? 'text-teal-700' : 'text-rose-700'}>
                      {selectedSignal.cvdDelta >= 0 ? '+' : ''}
                      {formatCvdValue(selectedSignal.cvdDelta)}
                    </span>
                  </div>
                  <div>
                    <span className="font-sans text-slate-500">Body:</span> {selectedSignal.bodyPct}%
                  </div>
                  <div className="text-right">
                    <span className="font-sans text-slate-500">Rej Wick:</span> {selectedSignal.rejectionWickPct}%
                  </div>
                </div>

                {selectedSignal.status === 'CONFIRMED' && selectedSignal.entryPrice !== null && selectedSignal.stopPrice !== null && selectedSignal.targetPrice !== null && (
                  <div className="border-t border-slate-200 pt-1.5 grid grid-cols-2 gap-x-2 gap-y-0.5 font-mono tabular-nums text-[10.5px]">
                    <div className="text-slate-600">
                      Trigger: <span className="text-slate-900 font-semibold">{selectedSignal.triggerTimeIst}</span>
                    </div>
                    <div className="text-right">
                      <span className={outcomeBadge(selectedSignal.outcome?.outcome, selectedSignal.outcome?.rMultiple).cls}>
                        {outcomeBadge(selectedSignal.outcome?.outcome, selectedSignal.outcome?.rMultiple).text}
                      </span>
                    </div>
                    <div className="text-slate-700">Entry ₹{fmtPrice(selectedSignal.entryPrice)}</div>
                    <div className="text-right text-rose-700">Init SL ₹{fmtPrice(selectedSignal.stopPrice)}</div>
                    {config.exitMode === 'fixed_r' ? (
                      <div className="text-emerald-700">Tgt ₹{fmtPrice(selectedSignal.targetPrice)}</div>
                    ) : (
                      <div className="text-amber-700">
                        Exit {selectedSignal.outcome?.exitPrice ? `₹${fmtPrice(selectedSignal.outcome.exitPrice)}` : '—'}
                      </div>
                    )}
                    <div className="text-right text-slate-500">
                      MFE {selectedSignal.outcome ? `+${selectedSignal.outcome.maxFavorableR.toFixed(1)}R` : '—'}
                    </div>
                  </div>
                )}

                {selectedSignal.status !== 'CONFIRMED' && (
                  <div className="border-t border-slate-200 pt-1 text-[10.5px] text-slate-600">
                    Gate 4 status: <span className="font-semibold text-slate-800">{selectedSignal.status}</span> (no trigger entry taken)
                  </div>
                )}

                <ul className="border-t border-slate-200 pt-1.5 space-y-0.5 text-[10.5px] text-slate-600 list-disc pl-3.5">
                  {selectedSignal.reasons.map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              </div>
            )}

            {/* Filter Toggle */}
            <div className="flex items-center p-0.5 bg-slate-100 rounded text-[10.5px]">
              {(
                [
                  { id: 'confirmed', label: 'Confirmed' },
                  { id: 'high', label: 'Score 70+' },
                  { id: 'all', label: 'All Setups' },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setFilter(f.id)}
                  className={`flex-1 py-1 font-medium rounded cursor-pointer ${
                    filter === f.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>

            {/* Signal List */}
            {filteredSignals.length === 0 ? (
              <div className="text-center py-6 text-xs text-slate-500">
                No setups matched the current filters. Try lowering Min Score or RVol under Tune.
              </div>
            ) : (
              <div className="divide-y divide-slate-100 border border-slate-200 rounded-md overflow-hidden">
                {filteredSignals.map((sig) => {
                  const badge = badgeForKind(sig);
                  const out =
                    sig.status === 'CONFIRMED'
                      ? outcomeBadge(sig.outcome?.outcome, sig.outcome?.rMultiple)
                      : { text: sig.status, cls: 'text-slate-400 text-[10px]' };
                  const isSel = sig.id === selectedSignalId;
                  return (
                    <button
                      key={sig.id}
                      type="button"
                      onClick={() => onSelectSignal(sig)}
                      className={`w-full text-left px-2.5 py-2 flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                        isSel ? 'bg-amber-50/70' : 'hover:bg-slate-50'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className={`px-1 py-0.25 border rounded font-mono font-semibold text-[10px] ${badge.cls}`}>
                            {badge.text}
                          </span>
                          <span className="font-mono text-[11px] font-medium text-slate-900">
                            {sig.sessionDate.slice(5)} {sig.setupTimeIst}
                          </span>
                          {sig.lowConfidence && (
                            <AlertTriangle className="w-3 h-3 text-amber-500 shrink-0" />
                          )}
                        </div>
                        <div className="text-[10.5px] text-slate-500 truncate mt-0.5">
                          {sig.level.label} · {sig.rvol.toFixed(1)}× · S{sig.score}
                        </div>
                      </div>
                      <div className={`font-mono text-[11px] tabular-nums shrink-0 ${out.cls}`}>
                        {out.text}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}

        {panelTab === 'scorecard' && (
          <div className="space-y-3">
            <div>
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <span className="text-[11px] font-semibold text-slate-800">Active Exit Rule</span>
                <div className="flex items-center p-0.5 bg-slate-100 rounded text-[10px]">
                  {(
                    [
                      { id: 'fixed_r', label: 'Fixed R' },
                      { id: 'trail_r', label: 'Trail R' },
                      { id: 'trail_swing', label: 'Swing SL' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => updateField('exitMode', m.id)}
                      className={`px-1.5 py-0.5 font-medium rounded cursor-pointer whitespace-nowrap ${
                        config.exitMode === m.id ? 'bg-slate-900 text-white' : 'text-slate-600'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>
              <table className="w-full border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-[10px] uppercase tracking-wider text-slate-500">
                    <th className="py-1 pr-2 text-left font-medium">Exit Mode</th>
                    <th className="py-1 px-1 text-right font-medium">N</th>
                    <th className="py-1 px-1 text-right font-medium">Win%</th>
                    <th className="py-1 px-1 text-right font-medium">Avg R</th>
                    <th className="py-1 pl-1 text-right font-medium">Sum R</th>
                  </tr>
                </thead>
                <tbody>
                  <BucketRow row={scorecard.exitComparison.fixedR} highlight={config.exitMode === 'fixed_r'} />
                  <BucketRow row={scorecard.exitComparison.trailR} highlight={config.exitMode === 'trail_r'} />
                  <BucketRow row={scorecard.exitComparison.trailSwing} highlight={config.exitMode === 'trail_swing'} />
                </tbody>
              </table>
            </div>

            <div>
              <div className="text-[11px] font-semibold text-slate-800 mb-1">
                Gate 4 Trigger vs. Immediate Entry
              </div>
              <table className="w-full border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-[10px] uppercase tracking-wider text-slate-500">
                    <th className="py-1 pr-2 text-left font-medium">Mode</th>
                    <th className="py-1 px-1 text-right font-medium">N</th>
                    <th className="py-1 px-1 text-right font-medium">Win%</th>
                    <th className="py-1 px-1 text-right font-medium">Avg R</th>
                    <th className="py-1 pl-1 text-right font-medium">Sum R</th>
                  </tr>
                </thead>
                <tbody>
                  <BucketRow row={scorecard.gate4All} highlight />
                  <BucketRow row={scorecard.highScore70} />
                  <BucketRow row={scorecard.immediateAll} />
                </tbody>
              </table>
              <div className="mt-1.5 text-[10.5px] font-mono text-slate-500 flex flex-wrap gap-x-2">
                <span>Invalidated: {scorecard.invalidatedCount}</span>
                <span>Expired: {scorecard.expiredCount}</span>
                <span>PF: {scorecard.gate4All.profitFactor ?? '—'}</span>
              </div>
            </div>

            <div>
              <div className="text-[11px] font-semibold text-slate-800 mb-1">
                By Setup Type (Gate 4)
              </div>
              <table className="w-full border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-[10px] uppercase tracking-wider text-slate-500">
                    <th className="py-1 pr-2 text-left font-medium">Type</th>
                    <th className="py-1 px-1 text-right font-medium">N</th>
                    <th className="py-1 px-1 text-right font-medium">Win%</th>
                    <th className="py-1 px-1 text-right font-medium">Avg R</th>
                    <th className="py-1 pl-1 text-right font-medium">Sum R</th>
                  </tr>
                </thead>
                <tbody>
                  <BucketRow row={scorecard.byKind.abs} />
                  <BucketRow row={scorecard.byKind.exh} />
                  <BucketRow row={scorecard.byKind.both} />
                </tbody>
              </table>
            </div>

            <div>
              <div className="text-[11px] font-semibold text-slate-800 mb-1">
                By Level Type (Gate 4)
              </div>
              <table className="w-full border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-[10px] uppercase tracking-wider text-slate-500">
                    <th className="py-1 pr-2 text-left font-medium">Level</th>
                    <th className="py-1 px-1 text-right font-medium">N</th>
                    <th className="py-1 px-1 text-right font-medium">Win%</th>
                    <th className="py-1 px-1 text-right font-medium">Avg R</th>
                    <th className="py-1 pl-1 text-right font-medium">Sum R</th>
                  </tr>
                </thead>
                <tbody>
                  <BucketRow row={scorecard.byLevel.confluence} />
                  <BucketRow row={scorecard.byLevel.npoc} />
                  <BucketRow row={scorecard.byLevel.pd} />
                </tbody>
              </table>
            </div>

            <div className="bg-slate-50 border border-slate-200 rounded px-2.5 py-2 text-[10.5px] text-slate-600 leading-relaxed">
              Lookahead-free replay using prior days&apos; levels. Stop starts 2 ticks past the sweep wick; trailing modes move to breakeven at {config.breakevenAtR.toFixed(1)}R and only ratchet tighter after each closed bar. Excludes brokerage/slippage and 09:15–09:19 / 15:40–15:44 IST.
            </div>
          </div>
        )}

        {panelTab === 'tune' && (
          <div className="space-y-3 text-[11px]">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-slate-800">Detector Thresholds</span>
              <button
                type="button"
                onClick={() => onConfigChange(DEFAULT_ABSORPTION_CONFIG)}
                className="flex items-center gap-1 text-[10.5px] text-slate-500 hover:text-slate-900 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" /> Reset
              </button>
            </div>

            {[
              { label: 'Level Tolerance', key: 'levelTolPct' as const, min: 0.05, max: 0.35, step: 0.01, fmt: (v: number) => `${v.toFixed(2)}%` },
              { label: 'ABS Min Rel Volume', key: 'absMinRvol' as const, min: 1.0, max: 3.5, step: 0.1, fmt: (v: number) => `${v.toFixed(1)}×` },
              { label: 'ABS Max Body %', key: 'absMaxBodyPct' as const, min: 15, max: 65, step: 5, fmt: (v: number) => `${v}%` },
              { label: 'ABS Min Wick %', key: 'absMinWickPct' as const, min: 25, max: 75, step: 5, fmt: (v: number) => `${v}%` },
              { label: 'EXH Max Vol Ratio', key: 'exhMaxRvolRatio' as const, min: 0.4, max: 1.1, step: 0.05, fmt: (v: number) => `${v.toFixed(2)}×` },
              { label: 'Min Evidence Score', key: 'minScore' as const, min: 35, max: 85, step: 5, fmt: (v: number) => `${v}` },
              { label: 'Gate 4 Max Wait Bars', key: 'triggerMaxBars' as const, min: 1, max: 5, step: 1, fmt: (v: number) => `${v} bars` },
              { label: 'Fixed Target R', key: 'targetR' as const, min: 1.0, max: 5.0, step: 0.5, fmt: (v: number) => `${v.toFixed(1)}R` },
              { label: 'Move to BE at (R)', key: 'breakevenAtR' as const, min: 0.5, max: 2.5, step: 0.25, fmt: (v: number) => `${v.toFixed(2)}R` },
              { label: 'Trail Distance (R)', key: 'trailDistanceR' as const, min: 0.5, max: 2.5, step: 0.25, fmt: (v: number) => `${v.toFixed(2)}R` },
              { label: 'Swing Trail Lookback', key: 'trailSwingBars' as const, min: 2, max: 8, step: 1, fmt: (v: number) => `${v} bars` },
            ].map((s) => (
              <div key={s.key} className="space-y-0.5">
                <div className="flex items-center justify-between text-slate-700">
                  <span>{s.label}</span>
                  <span className="font-mono font-semibold tabular-nums">{s.fmt(config[s.key])}</span>
                </div>
                <input
                  type="range"
                  min={s.min}
                  max={s.max}
                  step={s.step}
                  value={config[s.key]}
                  onChange={(e) => updateField(s.key, Number(e.target.value))}
                  className="w-full accent-slate-900 cursor-pointer"
                />
              </div>
            ))}

            <div className="border-t border-slate-100 pt-2 space-y-1.5">
              <div className="font-semibold text-slate-800">Qualifying Levels</div>
              {(
                [
                  { key: 'includeConfluence', label: 'Confluence Zones' },
                  { key: 'includeNpoc', label: 'Active Naked POCs' },
                  { key: 'includePd', label: 'Prior Day VAH / POC / VAL' },
                  { key: 'skipOpenClose', label: 'Skip 09:15–09:19 & 15:40–15:44' },
                ] as const
              ).map((chk) => (
                <label key={chk.key} className="flex items-center gap-2 text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={config[chk.key]}
                    onChange={(e) => updateField(chk.key, e.target.checked)}
                    className="rounded border-slate-300 accent-slate-900"
                  />
                  <span>{chk.label}</span>
                </label>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
