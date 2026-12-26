import { useEffect, useState } from 'react';
import { Loader2, AlertCircle } from 'lucide-react';
import type { InstrumentRecord, NakedPocScanResponse } from '../types.ts';

interface NakedPocPanelProps {
  selectedInstrument: InstrumentRecord | null;
  syncedData?: NakedPocScanResponse | null;
  fromTime: string;
  toTime: string;
  rowsLayout: 'number_of_rows' | 'ticks_per_row';
  rowSize: string;
  valueAreaPct: string;
  vaExpansion: 'two_row' | 'one_row';
  pocTieBreak: 'center' | 'higher' | 'lower';
  snapToTick: boolean;
  asOfDate: string;
}

function fmtPrice(n: number): string {
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtVol(v: number): string {
  return Math.round(v).toLocaleString('en-IN');
}

export function NakedPocPanel({
  selectedInstrument,
  syncedData,
  fromTime,
  toTime,
  rowsLayout,
  rowSize,
  valueAreaPct,
  vaExpansion,
  pocTieBreak,
  snapToTick,
  asOfDate,
}: NakedPocPanelProps) {
  const [lookbackSessions, setLookbackSessions] = useState('30');
  const [confluenceTolPct, setConfluenceTolPct] = useState('0.15');
  const [scanning, setScanning] = useState(false);
  const [data, setData] = useState<NakedPocScanResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isFutures = selectedInstrument?.category === 'FUT';

  // Keep panel strictly synced to the currently selected instrument (never show stale levels from a prior stock)
  useEffect(() => {
    setError(null);
    if (
      syncedData &&
      selectedInstrument &&
      syncedData.instrument.exch_seg === selectedInstrument.exch_seg &&
      syncedData.instrument.token === selectedInstrument.token
    ) {
      setData(syncedData);
    } else if (
      data &&
      (!selectedInstrument ||
        data.instrument.exch_seg !== selectedInstrument.exch_seg ||
        data.instrument.token !== selectedInstrument.token)
    ) {
      setData(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedInstrument?.exch_seg, selectedInstrument?.token, syncedData]);

  const handleScan = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!selectedInstrument) {
      setError('Select a futures contract (e.g., NFO Futures) in the Instrument Search above first.');
      return;
    }
    if (!isFutures) {
      setError('Naked POC scanning is restricted to contract-specific futures instruments (NFO / BFO FUT).');
      return;
    }

    setScanning(true);
    setError(null);
    try {
      const res = await fetch('/api/naked-poc/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          exchange: selectedInstrument.exch_seg,
          token: selectedInstrument.token,
          asOfDate,
          fromTime,
          toTime,
          lookbackSessions: Number(lookbackSessions),
          confluenceTolerancePct: Number(confluenceTolPct),
          rowsLayout,
          rowSize: Number(rowSize),
          valueAreaPct: Number(valueAreaPct),
          vaExpansion,
          pocTieBreak,
          snapToTick,
        }),
      });

      const payload = (await res.json()) as NakedPocScanResponse & { error?: string };
      if (!res.ok) {
        setError(payload.error || 'Failed to scan Naked POCs.');
        return;
      }
      setData(payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error scanning Naked POCs.');
    } finally {
      setScanning(false);
    }
  };

  return (
    <div className="space-y-6">
      <form
        onSubmit={handleScan}
        className="bg-white border border-slate-200 rounded-lg p-4 sm:p-5 space-y-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Contract-Specific Futures Naked POC Scanner
            </h2>
            <p className="text-xs text-slate-500 mt-1">
              Strict wick-based mitigation (Low ≤ nPOC ≤ High) · Gap-through stays active · Individual levels never merged · Yesterday&apos;s POC active at 09:15 with independent first-touch capture.
            </p>
          </div>
          <div className="text-xs font-mono tabular-nums text-slate-600">
            {selectedInstrument ? (
              <span>
                {selectedInstrument.symbol} · {selectedInstrument.exch_seg} · Tick ₹
                {selectedInstrument.tickSize.toFixed(2)}
              </span>
            ) : (
              <span className="font-sans text-amber-700">No futures contract selected</span>
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 items-end pt-3 border-t border-slate-100">
          <div className="space-y-1.5">
            <label htmlFor="npoc-lookback" className="block text-xs font-medium text-slate-700">
              Lookback sessions
            </label>
            <input
              id="npoc-lookback"
              type="number"
              min={1}
              max={60}
              value={lookbackSessions}
              onChange={(e) => setLookbackSessions(e.target.value)}
              className="w-full h-10 px-3 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:border-slate-500"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="npoc-tol" className="block text-xs font-medium text-slate-700">
              Confluence zone %
            </label>
            <input
              id="npoc-tol"
              type="number"
              step="0.01"
              min={0.01}
              max={2}
              value={confluenceTolPct}
              onChange={(e) => setConfluenceTolPct(e.target.value)}
              className="w-full h-10 px-3 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:border-slate-500"
            />
          </div>

          <div className="col-span-2 flex justify-start sm:justify-end">
            <button
              type="submit"
              disabled={scanning || !isFutures}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold bg-slate-900 text-white rounded-lg hover:bg-slate-800 disabled:opacity-40 transition-colors whitespace-nowrap cursor-pointer"
            >
              {scanning && <Loader2 className="w-4 h-4 animate-spin" />}
              {scanning ? 'Scanning Sessions...' : 'Scan Naked POCs'}
            </button>
          </div>
        </div>
      </form>

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-sm text-red-800 flex items-start gap-2.5">
          <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {!data ? (
        <div className="bg-white border border-slate-200 rounded-lg px-6 py-12 text-center space-y-2">
          <h3 className="text-sm font-semibold text-slate-900">Ready to scan futures sessions</h3>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Select an active futures contract (such as NFO Futures) above and click Scan Naked POCs to inspect all active levels, gap-through events, first-touch mitigation bars, and confluence zones.
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          {data.fetchMeta.note && (
            <div className="bg-amber-50/70 border border-amber-200 rounded-lg px-4 py-2.5 text-xs text-amber-900">
              {data.fetchMeta.note}
            </div>
          )}

          {/* KPI strip */}
          <div className="grid grid-cols-2 md:grid-cols-5 bg-white border border-slate-200 rounded-lg divide-y md:divide-y-0 md:divide-x divide-slate-200">
            <div className="px-4 py-3.5">
              <div className="text-xs text-slate-500">Active Naked POCs</div>
              <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-amber-700">
                {data.scan.activeNakedPocs.length}
              </div>
            </div>
            <div className="px-4 py-3.5">
              <div className="text-xs text-slate-500">Mitigated</div>
              <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-slate-700">
                {data.scan.mitigatedPocs.length}
              </div>
            </div>
            <div className="px-4 py-3.5">
              <div className="text-xs text-slate-500">Confluence Zones</div>
              <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-slate-900">
                {data.scan.confluenceZones.length}
              </div>
            </div>
            <div className="px-4 py-3.5">
              <div className="text-xs text-slate-500">Sessions Analyzed</div>
              <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-slate-900">
                {data.scan.sessionsAnalyzed}
              </div>
              <div className="text-[11px] font-mono tabular-nums text-slate-500">
                {data.scan.priorSessionsCount} prior + latest
              </div>
            </div>
            <div className="px-4 py-3.5 col-span-2 md:col-span-1">
              <div className="text-xs text-slate-500">Latest Close ({data.scan.latestSessionDate})</div>
              <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-slate-900">
                ₹{fmtPrice(data.scan.latestSessionClose)}
              </div>
            </div>
          </div>

          {/* Confluence Zones (read-only overlay) */}
          {data.scan.confluenceZones.length > 0 && (
            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-100">
                <h3 className="text-sm font-semibold text-slate-900">
                  Confluence Zones (Display Only · Levels Tracked Separately)
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Nearby active Naked POCs and previous-session VAH / VAL within {data.scan.confluenceTolerancePct}% proximity.
                </p>
              </div>
              <div className="divide-y divide-slate-100">
                {data.scan.confluenceZones.map((zone) => (
                  <div key={zone.id} className="px-4 py-3 flex flex-wrap items-baseline justify-between gap-3 text-xs">
                    <div className="font-mono tabular-nums font-semibold text-slate-900">
                      ₹{fmtPrice(zone.low)} – ₹{fmtPrice(zone.high)}
                      <span className="ml-2 font-normal text-slate-500">
                        ({zone.widthPct.toFixed(3)}% · {zone.memberCount} levels)
                      </span>
                    </div>
                    <div className="font-mono tabular-nums text-slate-600 flex flex-wrap items-center gap-x-2.5 gap-y-1">
                      {zone.members.map((m) => (
                        <span key={m.id}>
                          {m.label} ₹{fmtPrice(m.price)}
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Active Naked POCs */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-100">
              <h3 className="text-sm font-semibold text-slate-900">Active Naked POCs</h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Every level has not yet been touched by any subsequent candle&apos;s [Low, High] range.
              </p>
            </div>
            {data.scan.activeNakedPocs.length === 0 ? (
              <div className="px-4 py-6 text-xs text-slate-500">
                No unmitigated Naked POCs remain in this {data.scan.priorSessionsCount}-session window.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs border-collapse min-w-[680px]">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500 font-medium">
                      <th className="text-left px-4 py-2.5">Origin Date</th>
                      <th className="text-right px-4 py-2.5">nPOC Price</th>
                      <th className="text-right px-4 py-2.5">Bin Range</th>
                      <th className="text-right px-4 py-2.5">Distance</th>
                      <th className="text-right px-4 py-2.5">Age (Sessions)</th>
                      <th className="text-right px-4 py-2.5">Gap-Throughs</th>
                      <th className="text-left px-4 py-2.5">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                    {data.scan.activeNakedPocs.map((p) => (
                      <tr key={p.id} className="hover:bg-slate-50/70">
                        <td className="px-4 py-2.5 text-slate-900">{p.originDate}</td>
                        <td className="px-4 py-2.5 text-right font-semibold text-amber-700">
                          ₹{fmtPrice(p.poc)}
                        </td>
                        <td className="px-4 py-2.5 text-right text-slate-600">
                          {fmtPrice(p.pocLow)}–{fmtPrice(p.pocHigh)}
                        </td>
                        <td className="px-4 py-2.5 text-right text-slate-700">
                          {p.distanceFromClose >= 0 ? '+' : ''}
                          {p.distanceFromClose.toFixed(2)} ({p.distancePct >= 0 ? '+' : ''}
                          {p.distancePct.toFixed(2)}%)
                        </td>
                        <td className="px-4 py-2.5 text-right text-slate-700">{p.sessionsAge}</td>
                        <td className="px-4 py-2.5 text-right text-slate-700">
                          {p.gapThroughEvents.length}
                        </td>
                        <td className="px-4 py-2.5 font-sans text-slate-600">
                          {p.isPreviousDayPoc ? 'PD-POC (active 09:15)' : p.gapThroughEvents.length > 0 ? 'Gapped (kept active)' : 'Unvisited'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Mitigated POCs & Independent First-Touch Events */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-100">
              <h3 className="text-sm font-semibold text-slate-900">
                Mitigated POCs &amp; First-Touch Log
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                First-touch candles are captured independently from Naked status retirement for Pin Bar evaluation.
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs border-collapse min-w-[740px]">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500 font-medium">
                    <th className="text-left px-4 py-2.5">Origin Date</th>
                    <th className="text-right px-4 py-2.5">POC</th>
                    <th className="text-left px-4 py-2.5">First Touch (IST)</th>
                    <th className="text-right px-4 py-2.5">Touch Candle L–H</th>
                    <th className="text-right px-4 py-2.5">Touch O→C</th>
                    <th className="text-left px-4 py-2.5">Pin Bar Eval</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                  {data.scan.mitigatedPocs.map((p) => (
                    <tr key={p.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2.5 text-slate-900">{p.originDate}</td>
                      <td className="px-4 py-2.5 text-right text-slate-700">₹{fmtPrice(p.poc)}</td>
                      <td className="px-4 py-2.5 text-slate-700">
                        {p.mitigatedDate} · {p.mitigatedTimeIst}
                      </td>
                      <td className="px-4 py-2.5 text-right text-slate-600">
                        {p.firstTouchEvent
                          ? `${fmtPrice(p.firstTouchEvent.low)}–${fmtPrice(p.firstTouchEvent.high)}`
                          : '—'}
                      </td>
                      <td className="px-4 py-2.5 text-right text-slate-600">
                        {p.firstTouchEvent
                          ? `${fmtPrice(p.firstTouchEvent.open)}→${fmtPrice(p.firstTouchEvent.close)}`
                          : '—'}
                      </td>
                      <td className="px-4 py-2.5 font-sans text-slate-500">
                        {p.firstTouchEvent?.isPreviousDayPocOnTouch ? 'PD-POC touch · Pending rules' : 'Captured · Pending rules'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Daily Session Profile Ledger */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-100">
              <h3 className="text-sm font-semibold text-slate-900">
                Session Volume Profiles ({data.scan.sessions.length} trading days)
              </h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs border-collapse min-w-[760px]">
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
                  {data.scan.sessions.map((s) => (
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
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
