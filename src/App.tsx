import { useCallback, useEffect, useState } from 'react';
import { AlertCircle } from 'lucide-react';
import { TradingChartTab } from './components/TradingChartTab.tsx';
import { TickDeltaPanel } from './components/TickDeltaPanel.tsx';
import { OrbScannerView } from './components/OrbScannerView.tsx';
import { TelegramAlertsPanel } from './components/TelegramAlertsPanel.tsx';
import type { HealthResponse, LiveEngineSnapshot } from './types.ts';

type ViewMode = 'chart' | 'orb';

export default function App() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [liveSnapshot, setLiveSnapshot] = useState<LiveEngineSnapshot | null>(null);
  const [syncingLive, setSyncingLive] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [showTickDelta, setShowTickDelta] = useState(false);
  const [showTelegram, setShowTelegram] = useState(false);
  const [view, setView] = useState<ViewMode>('chart');

  const fetchHealth = useCallback(async () => {
    try {
      const res = await fetch('/api/health');
      if (res.ok) {
        setHealth((await res.json()) as HealthResponse);
      }
    } catch {
      // preserve prior state
    }
  }, []);

  useEffect(() => {
    void fetchHealth();
  }, [fetchHealth]);

  useEffect(() => {
    if (health?.angel.configured) return;
    const timer = setInterval(() => {
      void fetchHealth();
    }, 20_000);
    return () => clearInterval(timer);
  }, [health?.angel.configured, fetchHealth]);

  useEffect(() => {
    let lastLiveMsgMs = 0;
    let fallbackInFlight = false;

    const applyLiveSnap = (snap: LiveEngineSnapshot) => {
      lastLiveMsgMs = Date.now();
      setLiveSnapshot(snap);
      if (snap.health === 'ERROR') {
        setSyncError(snap.lastError);
      } else {
        setSyncError(null);
      }
    };

    const es = new EventSource('/api/live/stream');
    es.onmessage = (evt) => {
      try {
        applyLiveSnap(JSON.parse(evt.data) as LiveEngineSnapshot);
      } catch {
        // ignore keep-alive frames
      }
    };

    const pullState = async () => {
      if (fallbackInFlight) return;
      fallbackInFlight = true;
      try {
        const res = await fetch('/api/live/state', { cache: 'no-store' });
        if (res.ok) {
          applyLiveSnap((await res.json()) as LiveEngineSnapshot);
        }
      } catch {
        // ignore transient network errors
      } finally {
        fallbackInFlight = false;
      }
    };

    const stallGuard = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastLiveMsgMs > 6_000) {
        void pullState();
      }
    }, 3_000);

    const resyncOnWake = () => {
      if (document.visibilityState === 'visible') {
        void pullState();
        void fetchHealth();
      }
    };

    document.addEventListener('visibilitychange', resyncOnWake);
    window.addEventListener('online', resyncOnWake);
    return () => {
      clearInterval(stallGuard);
      document.removeEventListener('visibilitychange', resyncOnWake);
      window.removeEventListener('online', resyncOnWake);
      es.close();
    };
  }, [fetchHealth]);

  const handleSyncLive = useCallback(async () => {
    setSyncingLive(true);
    setSyncError(null);
    try {
      const res = await fetch('/api/live/sync-now', { method: 'POST' });
      const payload = (await res.json()) as LiveEngineSnapshot & { error?: string };
      if (!res.ok) {
        setSyncError(payload.error || 'Unable to sync NIFTY with Angel One.');
        return;
      }
      setLiveSnapshot(payload);
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Network error syncing NIFTY.');
    } finally {
      setSyncingLive(false);
    }
  }, []);

  const credentialsReady = Boolean(health?.angel.configured);
  const activeSymbol = liveSnapshot?.instrument?.symbol ?? 'NIFTY1!';

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      <header className="bg-white border-b border-slate-200 sticky top-0 z-20">
        <div className="px-3 sm:px-4 h-12 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <span className="text-sm font-bold tracking-tight text-slate-900 whitespace-nowrap">
              ProfileCheck
            </span>
            <span className="text-xs font-mono font-semibold text-slate-600 truncate hidden sm:inline">
              {activeSymbol}
            </span>
            <nav className="inline-flex items-center bg-slate-100 border border-slate-200 rounded-md p-0.5 shrink-0" aria-label="Primary view">
              <button
                type="button"
                onClick={() => setView('chart')}
                className={`px-2.5 py-1 text-xs font-semibold rounded transition-colors cursor-pointer whitespace-nowrap ${
                  view === 'chart'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Chart
              </button>
              <button
                type="button"
                onClick={() => setView('orb')}
                className={`px-2.5 py-1 text-xs font-semibold rounded transition-colors cursor-pointer whitespace-nowrap ${
                  view === 'orb'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                ORB Scanner
              </button>
            </nav>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowTelegram((v) => !v)}
              className={`px-3 py-1.5 text-xs font-semibold rounded-md border transition-colors whitespace-nowrap cursor-pointer ${
                showTelegram
                  ? 'bg-sky-50 border-sky-300 text-sky-900'
                  : 'bg-white border-slate-200 text-slate-700 hover:text-slate-900 hover:bg-slate-50'
              }`}
            >
              Telegram
            </button>
            <button
              type="button"
              onClick={() => setShowTickDelta((v) => !v)}
              className={`px-3 py-1.5 text-xs font-semibold rounded-md border transition-colors whitespace-nowrap cursor-pointer ${
                showTickDelta
                  ? 'bg-teal-50 border-teal-300 text-teal-900'
                  : 'bg-white border-slate-200 text-slate-700 hover:text-slate-900 hover:bg-slate-50'
              }`}
            >
              Tick Δ
            </button>
            <button
              type="button"
              onClick={() => { void handleSyncLive(); }}
              disabled={syncingLive}
              className="px-3.5 py-1.5 text-xs font-semibold bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-40 transition-colors whitespace-nowrap cursor-pointer"
            >
              {syncingLive ? 'Syncing...' : 'Sync Live'}
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 w-full px-3 sm:px-4 py-2.5 space-y-2">
        {health && !credentialsReady && (
          <div className="bg-amber-50/70 border border-amber-200 rounded-lg px-3.5 py-2 flex items-center gap-2 text-xs text-amber-900">
            <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>
              Add <span className="font-mono font-medium">{health.angel.missingKeys.join(', ')}</span> in AI Studio Secrets to enable live Angel One SmartAPI syncing for NIFTY.
            </span>
          </div>
        )}

        {syncError && (
          <div className="bg-red-50 border border-red-200 rounded-lg px-3.5 py-2 text-xs text-red-800 flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
            <span>{syncError}</span>
          </div>
        )}

        <div className="flex flex-col lg:flex-row gap-2.5 items-stretch">
          <div className="flex-1 min-w-0">
            {view === 'chart' ? (
              <TradingChartTab liveSnapshot={liveSnapshot} />
            ) : (
              <OrbScannerView />
            )}
          </div>
          {showTickDelta && (
            <TickDeltaPanel onClose={() => setShowTickDelta(false)} />
          )}
          {showTelegram && (
            <TelegramAlertsPanel onClose={() => setShowTelegram(false)} />
          )}
        </div>
      </main>
    </div>
  );
}
