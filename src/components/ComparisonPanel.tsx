import { useState } from 'react';
import type { AnalyzeResponse } from '../types.ts';

interface ComparisonPanelProps {
  data: AnalyzeResponse;
}

function fmt(n: number): string {
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function parseInput(val: string): number | null {
  const cleaned = val.replace(/,/g, '').trim();
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function ComparisonPanel({ data }: ComparisonPanelProps) {
  const [tvVah, setTvVah] = useState('');
  const [tvPoc, setTvPoc] = useState('');
  const [tvVal, setTvVal] = useState('');
  const [tvHigh, setTvHigh] = useState('');
  const [tvLow, setTvLow] = useState('');

  const { summary } = data.profile;
  const tick = summary.tickSizeUsed || 0.05;

  const rows = [
    { label: 'Range High', angel: summary.profileHigh, tv: parseInput(tvHigh), setter: setTvHigh, color: 'text-slate-900' },
    { label: 'VAH (Red)', angel: summary.vah, tv: parseInput(tvVah), setter: setTvVah, color: 'text-red-700' },
    { label: 'POC (Yellow)', angel: summary.poc, tv: parseInput(tvPoc), setter: setTvPoc, color: 'text-amber-700' },
    { label: 'VAL (Green)', angel: summary.val, tv: parseInput(tvVal), setter: setTvVal, color: 'text-emerald-700' },
    { label: 'Range Low', angel: summary.profileLow, tv: parseInput(tvLow), setter: setTvLow, color: 'text-slate-900' },
  ];

  return (
    <div className="space-y-6">
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100">
          <h3 className="text-sm font-semibold text-slate-900">Compare Against TradingView Levels</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Enter your exact TradingView FRVP values for {data.instrument.symbol} ({data.request.date}) to measure rupee and tick difference.
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm border-collapse min-w-[540px]">
            <thead>
              <tr className="border-b border-slate-200 text-xs text-slate-500 font-medium">
                <th className="text-left px-4 py-2.5">Level</th>
                <th className="text-right px-4 py-2.5">Angel One Computed</th>
                <th className="text-right px-4 py-2.5">TradingView Value</th>
                <th className="text-right px-4 py-2.5">₹ Diff</th>
                <th className="text-right px-4 py-2.5">Tick Diff</th>
                <th className="text-left px-4 py-2.5">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-mono tabular-nums text-xs">
              {rows.map((r) => {
                const diff = r.tv !== null ? r.angel - r.tv : null;
                const ticks = diff !== null ? diff / tick : null;
                const absTicks = ticks !== null ? Math.abs(ticks) : null;
                const status =
                  absTicks === null
                    ? 'Enter TV value'
                    : absTicks < 0.01
                      ? 'Exact Match'
                      : absTicks <= 2
                        ? 'Within 2 ticks'
                        : 'Divergence';
                const statusColor =
                  absTicks === null
                    ? 'text-slate-400'
                    : absTicks < 0.01
                      ? 'text-emerald-700 font-semibold'
                      : absTicks <= 2
                        ? 'text-amber-700 font-medium'
                        : 'text-red-700 font-medium';

                return (
                  <tr key={r.label} className="hover:bg-slate-50/70">
                    <td className={`px-4 py-2.5 font-sans font-medium ${r.color}`}>{r.label}</td>
                    <td className="px-4 py-2.5 text-right text-slate-900">{fmt(r.angel)}</td>
                    <td className="px-4 py-2 text-right">
                      <input
                        type="text"
                        inputMode="decimal"
                        value={
                          r.label === 'Range High'
                            ? tvHigh
                            : r.label === 'VAH (Red)'
                              ? tvVah
                              : r.label === 'POC (Yellow)'
                                ? tvPoc
                                : r.label === 'VAL (Green)'
                                  ? tvVal
                                  : tvLow
                        }
                        onChange={(e) => r.setter(e.target.value)}
                        placeholder="0.00"
                        className="w-28 h-8 px-2 text-right bg-slate-50 border border-slate-200 rounded text-xs text-slate-900 focus:outline-none focus:bg-white focus:border-slate-500"
                      />
                    </td>
                    <td className="px-4 py-2.5 text-right text-slate-700">
                      {diff !== null ? `${diff >= 0 ? '+' : ''}${diff.toFixed(2)}` : '—'}
                    </td>
                    <td className="px-4 py-2.5 text-right text-slate-700">
                      {ticks !== null ? `${ticks >= 0 ? '+' : ''}${ticks.toFixed(1)}` : '—'}
                    </td>
                    <td className={`px-4 py-2.5 font-sans ${statusColor}`}>{status}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Mode sensitivity table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100">
          <h3 className="text-sm font-semibold text-slate-900">Calculation Rule Sensitivity</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Compare how mintick snapping and 2-row vs 1-row Value Area expansion affect the same Angel One 1-minute candles.
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm border-collapse min-w-[560px]">
            <thead>
              <tr className="border-b border-slate-200 text-xs text-slate-500 font-medium">
                <th className="text-left px-4 py-2.5">Rule Variant</th>
                <th className="text-right px-4 py-2.5">Bins</th>
                <th className="text-right px-4 py-2.5">Row Height</th>
                <th className="text-right px-4 py-2.5">VAH</th>
                <th className="text-right px-4 py-2.5">POC</th>
                <th className="text-right px-4 py-2.5">VAL</th>
                <th className="text-right px-4 py-2.5">VA Covered</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-mono tabular-nums text-xs">
              {data.variants.map((v) => (
                <tr key={v.id} className="hover:bg-slate-50/70">
                  <td className="px-4 py-2.5 font-sans">
                    <div className="font-medium text-slate-900">{v.label}</div>
                    <div className="text-[11px] text-slate-500">{v.note}</div>
                  </td>
                  <td className="px-4 py-2.5 text-right text-slate-700">{v.binCount}</td>
                  <td className="px-4 py-2.5 text-right text-slate-700">₹{v.rowHeight.toFixed(4)}</td>
                  <td className="px-4 py-2.5 text-right text-red-700">{fmt(v.vah)}</td>
                  <td className="px-4 py-2.5 text-right text-amber-700">{fmt(v.poc)}</td>
                  <td className="px-4 py-2.5 text-right text-emerald-700">{fmt(v.val)}</td>
                  <td className="px-4 py-2.5 text-right text-slate-700">{v.vaActualPct.toFixed(2)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
