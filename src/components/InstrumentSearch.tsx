import { useEffect, useState } from 'react';
import { Search, Loader2 } from 'lucide-react';
import type { InstrumentRecord } from '../types.ts';

interface InstrumentSearchProps {
  selected: InstrumentRecord | null;
  onSelect: (rec: InstrumentRecord) => void;
}

function toContinuousSymbol(rec: { name?: string; symbol: string }): string {
  const base = (rec.name || rec.symbol).trim().toUpperCase();
  return base ? `${base}1!` : rec.symbol;
}

export function InstrumentSearch({ selected, onSelect }: InstrumentSearchProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<InstrumentRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(async () => {
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({
          q: query.trim(),
          seg: 'NFO_FUT',
          limit: '30',
        });
        const res = await fetch(`/api/instruments/search?${params.toString()}`);
        const data = (await res.json()) as { results?: InstrumentRecord[]; error?: string };
        if (!res.ok) {
          throw new Error(data.error || 'Failed to search front-month futures.');
        }
        if (!cancelled) {
          setResults(data.results || []);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Unable to search futures.');
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }, 180);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query]);

  return (
    <div className="space-y-2">
      <div className="relative">
        <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          type="text"
          value={query}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          placeholder="Search continuous futures (e.g. JSWSTEEL1!, SBIN, CIPLA)"
          className="w-full h-10 pl-9 pr-9 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-500"
        />
        {loading && (
          <Loader2 className="w-4 h-4 text-slate-400 animate-spin absolute right-3 top-1/2 -translate-y-1/2" />
        )}

        {open && (
          <div className="absolute z-30 left-0 right-0 mt-1.5 max-h-72 overflow-y-auto bg-white border border-slate-200 rounded-lg shadow-lg">
            {error ? (
              <div className="px-3.5 py-3 text-xs text-red-700">{error}</div>
            ) : results.length === 0 ? (
              <div className="px-3.5 py-3 text-xs text-slate-500">
                {loading ? 'Loading front-month futures...' : 'No matching NFO futures found.'}
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {results.map((rec) => {
                  const isSel = selected?.token === rec.token && selected?.exch_seg === rec.exch_seg;
                  const tvSym = toContinuousSymbol(rec);
                  return (
                    <button
                      key={`${rec.exch_seg}-${rec.token}`}
                      type="button"
                      onClick={() => {
                        onSelect(rec);
                        setQuery(tvSym);
                        setOpen(false);
                      }}
                      className={`w-full text-left px-3.5 py-2.5 hover:bg-slate-50 transition-colors cursor-pointer ${
                        isSel ? 'bg-slate-50' : ''
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold text-slate-900 font-mono truncate">
                          {tvSym}
                        </span>
                        <span className="text-[11px] text-slate-500 font-mono tabular-nums shrink-0">
                          {rec.symbol}
                        </span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-slate-500 font-mono tabular-nums">
                        {rec.expiry && <span>Roll {rec.expiry}</span>}
                        {rec.expiry && <span aria-hidden="true">·</span>}
                        <span>Lot {rec.lotsize}</span>
                        <span aria-hidden="true">·</span>
                        <span>Tick ₹{rec.tickSize.toFixed(2)}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {open && (
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="text-xs text-slate-500 hover:text-slate-800 cursor-pointer"
        >
          Close dropdown
        </button>
      )}

      {selected && (
        <div className="text-xs text-slate-600 font-mono tabular-nums flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="font-semibold text-slate-900">{toContinuousSymbol(selected)}</span>
          <span aria-hidden="true">·</span>
          <span>Feed: {selected.symbol}</span>
          <span aria-hidden="true">·</span>
          <span>Tick ₹{selected.tickSize.toFixed(2)}</span>
          <span aria-hidden="true">·</span>
          <span>Lot {selected.lotsize}</span>
          {selected.expiry && (
            <>
              <span aria-hidden="true">·</span>
              <span>Exp {selected.expiry}</span>
            </>
          )}
        </div>
      )}
    </div>
  );
}
