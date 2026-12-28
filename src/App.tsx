import { useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import { AlertCircle } from 'lucide-react';
import { auth, googleProvider } from './firebase.ts';
import {
  ensureUserDoc,
  loadRadarFromCloud,
  saveRadarDiffToCloud,
} from './services/radarCloudSync.ts';
import { SetupPanel } from './components/SetupPanel.tsx';
import { RadarDashboard } from './components/RadarDashboard.tsx';
import { TradingChartTab } from './components/TradingChartTab.tsx';
import { PlaybookTab } from './components/PlaybookTab.tsx';
import { CvdDivergenceTab } from './components/CvdDivergenceTab.tsx';
import { PaperTradingTab } from './components/PaperTradingTab.tsx';
import type {
  CvdDivergenceMode,
  CvdDivergencePolarity,
  CvdDivergenceResponse,
  HealthResponse,
  InstrumentRecord,
  LiveEngineSnapshot,
  PaperReplayResponse,
  PaperStateResponse,
  PlaybookBoardResponse,
  RadarCloudStatus,
  RadarSnapshot,
  RadarStoredEntry,
} from './types.ts';

type ActiveTab = 'radar' | 'playbook' | 'cvd' | 'paper' | 'chart' | 'setup';

function todayIstIso(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export default function App() {
  const [tab, setTab] = useState<ActiveTab>('radar');
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [refreshingScrip, setRefreshingScrip] = useState(false);

  const [selectedInstrument, setSelectedInstrument] = useState<InstrumentRecord | null>(null);
  const openReqIdRef = useRef(0);
  const tabRef = useRef<ActiveTab>(tab);
  tabRef.current = tab;

  // Automated backend-pushed live snapshot & continuous front-month proximity radar (via SSE)
  const [liveSnapshot, setLiveSnapshot] = useState<LiveEngineSnapshot | null>(null);
  const [radarSnapshot, setRadarSnapshot] = useState<RadarSnapshot | null>(null);
  const [radarActionPending, setRadarActionPending] = useState(false);
  const [syncingLive, setSyncingLive] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [playbookBoard, setPlaybookBoard] = useState<PlaybookBoardResponse | null>(null);
  const [playbookLoading, setPlaybookLoading] = useState(false);
  const [cvdData, setCvdData] = useState<CvdDivergenceResponse | null>(null);
  const [cvdLoading, setCvdLoading] = useState(false);
  const [cvdPolarity, setCvdPolarity] = useState<CvdDivergencePolarity>('close_prev');
  const [cvdMinBars, setCvdMinBars] = useState<3 | 6 | 9>(6);
  const [cvdMode, setCvdMode] = useState<CvdDivergenceMode>('auto');
  const [paperState, setPaperState] = useState<PaperStateResponse | null>(null);
  const [paperLoading, setPaperLoading] = useState(false);
  const [paperReplay, setPaperReplay] = useState<PaperReplayResponse | null>(null);
  const [paperReplaying, setPaperReplaying] = useState(false);
  const [testingTelegram, setTestingTelegram] = useState(false);
  const [telegramSetupMsg, setTelegramSetupMsg] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  // Firestore cloud backup state for compact Radar index
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [cloudStatus, setCloudStatus] = useState<RadarCloudStatus>({
    authReady: false,
    signedIn: false,
    userName: null,
    syncState: 'idle',
    cloudCount: null,
    lastSyncedIst: null,
    error: null,
  });
  const lastSyncedSavedAtRef = useRef<Map<string, string>>(new Map());
  const cloudHydratedUidRef = useRef<string | null>(null);
  const cloudSyncInFlightRef = useRef(false);
  const lastBackedUpCountRef = useRef(0);
  const firebaseUserRef = useRef<User | null>(null);
  firebaseUserRef.current = firebaseUser;

  const fetchHealth = useCallback(async () => {
    try {
      const res = await fetch('/api/health');
      if (res.ok) {
        const data = (await res.json()) as HealthResponse;
        setHealth(data);
      }
    } catch {
      // preserve prior state
    }
  }, []);

  useEffect(() => {
    fetchHealth();
    const timer = setInterval(fetchHealth, 20_000);
    return () => clearInterval(timer);
  }, [fetchHealth]);

  // Subscribe to server-side automated Volume Profile SSE stream (zero manual polling needed)
  useEffect(() => {
    let lastLiveMsgMs = 0;
    let lastRadarMsgMs = 0;
    let fallbackInFlight = false;

    const es = new EventSource('/api/live/stream');
    const applyLiveSnap = (snap: LiveEngineSnapshot) => {
      lastLiveMsgMs = Date.now();
      setLiveSnapshot(snap);
      if (snap.instrument) {
        setSelectedInstrument((prev) => {
          if (!prev) return snap.instrument;
          // Auto-keep synced whenever backend rolls/switches front-month contract
          if (tabRef.current === 'radar' || tabRef.current === 'chart') return snap.instrument;
          return prev;
        });
      }
      if (snap.health === 'ERROR') {
        setSyncError(snap.lastError);
      } else {
        setSyncError(null);
      }
    };

    es.onmessage = (evt) => {
      try {
        applyLiveSnap(JSON.parse(evt.data) as LiveEngineSnapshot);
      } catch {
        // ignore malformed keep-alive frames
      }
    };
    es.onerror = () => {
      // Browser EventSource automatically reconnects with backoff
    };

    const radarEs = new EventSource('/api/radar/stream');
    radarEs.onmessage = (evt) => {
      try {
        lastRadarMsgMs = Date.now();
        const snap = JSON.parse(evt.data) as RadarSnapshot;
        setRadarSnapshot(snap);
      } catch {
        // ignore keep-alive frames
      }
    };

    const pullState = async (needLive: boolean, needRadar: boolean) => {
      if (fallbackInFlight) return;
      fallbackInFlight = true;
      try {
        const jobs: Promise<void>[] = [];
        if (needLive) {
          jobs.push(
            fetch('/api/live/state', { cache: 'no-store' })
              .then((r) => (r.ok ? r.json() : null))
              .then((snap: LiveEngineSnapshot | null) => {
                if (snap) applyLiveSnap(snap);
              })
              .catch(() => {}),
          );
        }
        if (needRadar) {
          jobs.push(
            fetch('/api/radar/state', { cache: 'no-store' })
              .then((r) => (r.ok ? r.json() : null))
              .then((snap: RadarSnapshot | null) => {
                if (snap) {
                  lastRadarMsgMs = Date.now();
                  setRadarSnapshot(snap);
                }
              })
              .catch(() => {}),
          );
        }
        await Promise.all(jobs);
      } finally {
        fallbackInFlight = false;
      }
    };

    // Safety net: if a reverse proxy buffers or stalls SSE frames, keep updating smoothly every ~3s
    const stallGuard = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      const liveStale = now - lastLiveMsgMs > 6_000;
      const radarStale = now - lastRadarMsgMs > 6_000;
      if (liveStale || radarStale) {
        void pullState(liveStale, radarStale);
      }
    }, 3_000);

    const resyncOnWake = () => {
      if (document.visibilityState === 'visible') {
        void pullState(true, true);
        fetchHealth();
      }
    };

    document.addEventListener('visibilitychange', resyncOnWake);
    window.addEventListener('online', resyncOnWake);
    return () => {
      clearInterval(stallGuard);
      document.removeEventListener('visibilitychange', resyncOnWake);
      window.removeEventListener('online', resyncOnWake);
      es.close();
      radarEs.close();
    };
  }, [fetchHealth]);

  // Keep latest liveSnapshot.instrument reflected initially
  useEffect(() => {
    if (liveSnapshot?.instrument && !selectedInstrument) {
      setSelectedInstrument(liveSnapshot.instrument);
    }
  }, [liveSnapshot?.instrument, selectedInstrument]);

  const formatNowIstShort = () =>
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date()) + ' IST';

  const extractShortError = (err: unknown, fallback: string): string => {
    const raw = err instanceof Error ? err.message : fallback;
    try {
      const parsed = JSON.parse(raw) as { error?: string };
      if (parsed && typeof parsed.error === 'string') return parsed.error.slice(0, 120);
    } catch {
      // plain error string
    }
    return raw.slice(0, 120);
  };

  const syncRadarToCloud = useCallback(async (userOverride?: User | null) => {
    const activeUser = userOverride ?? firebaseUserRef.current;
    if (!activeUser || cloudSyncInFlightRef.current) return;
    cloudSyncInFlightRef.current = true;
    setCloudStatus((prev) => ({
      ...prev,
      syncState: 'syncing',
      error: null,
    }));
    try {
      await ensureUserDoc(activeUser);
      const exportRes = await fetch('/api/radar/export');
      if (!exportRes.ok) {
        throw new Error('Could not export local Radar entries.');
      }
      const payload = (await exportRes.json()) as {
        configKey: string;
        count: number;
        entries: RadarStoredEntry[];
      };
      const result = await saveRadarDiffToCloud({
        uid: activeUser.uid,
        user: activeUser,
        configKey: payload.configKey,
        istDay: todayIstIso(),
        allEntries: payload.entries,
        lastSyncedSavedAt: lastSyncedSavedAtRef.current,
      });
      lastBackedUpCountRef.current = result.total;
      cloudHydratedUidRef.current = activeUser.uid;
      setCloudStatus((prev) => ({
        ...prev,
        syncState: 'synced',
        cloudCount: result.total,
        lastSyncedIst: formatNowIstShort(),
        error: null,
      }));
    } catch (err) {
      setCloudStatus((prev) => ({
        ...prev,
        syncState: 'error',
        error: extractShortError(err, 'Cloud backup failed.'),
      }));
    } finally {
      cloudSyncInFlightRef.current = false;
    }
  }, []);

  // Auth readiness gate + one-time Firestore Radar restore on sign-in (with auto-retry on transient offline)
  useEffect(() => {
    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryCount = 0;
    const MAX_AUTO_RETRIES = 2;

    const clearRetry = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const runHydrate = async (u: User) => {
      if (disposed || cloudHydratedUidRef.current === u.uid) return;
      cloudHydratedUidRef.current = u.uid;
      setCloudStatus((prev) => ({ ...prev, syncState: 'hydrating', error: null }));
      try {
        await ensureUserDoc(u);
        const { entries } = await loadRadarFromCloud(u.uid, u);
        if (disposed) return;
        const syncedMap = new Map<string, string>();
        for (const e of entries) {
          if (e.token && e.savedAtIso) syncedMap.set(e.token, e.savedAtIso);
        }
        lastSyncedSavedAtRef.current = syncedMap;
        retryCount = 0;

        if (entries.length > 0) {
          const hydrateRes = await fetch('/api/radar/hydrate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ entries }),
          });
          if (hydrateRes.ok) {
            const snapRes = await fetch('/api/radar/state');
            if (snapRes.ok && !disposed) {
              setRadarSnapshot((await snapRes.json()) as RadarSnapshot);
            }
          }
        }

        if (disposed) return;
        setCloudStatus((prev) => ({
          ...prev,
          syncState: 'synced',
          cloudCount: entries.length,
          lastSyncedIst: formatNowIstShort(),
          error: null,
        }));

        // Push any newer local stocks immediately into Firestore
        await syncRadarToCloud(u);
      } catch (err) {
        if (disposed) return;
        cloudHydratedUidRef.current = null;
        const shortMsg = extractShortError(
          err,
          'Firestore is temporarily unreachable. Click Backup Now to retry.',
        );
        const isOfflineMsg =
          shortMsg.toLowerCase().includes('offline') ||
          shortMsg.toLowerCase().includes('unavailable') ||
          shortMsg.toLowerCase().includes('could not reach') ||
          shortMsg.toLowerCase().includes('timed out') ||
          shortMsg.toLowerCase().includes('timeout') ||
          shortMsg.toLowerCase().includes('abort');

        if (isOfflineMsg && retryCount < MAX_AUTO_RETRIES) {
          const delayMs = retryCount === 0 ? 4_000 : 10_000;
          retryCount += 1;
          setCloudStatus((prev) => ({
            ...prev,
            syncState: 'error',
            error: 'Cloud temporarily offline — local Radar is live, retrying automatically…',
          }));
          clearRetry();
          retryTimer = setTimeout(() => {
            if (!disposed && firebaseUserRef.current?.uid === u.uid) {
              void runHydrate(u);
            }
          }, delayMs);
        } else {
          setCloudStatus((prev) => ({
            ...prev,
            syncState: 'error',
            error: shortMsg,
          }));
        }
      }
    };

    const handleOnline = () => {
      const u = firebaseUserRef.current;
      if (u && cloudHydratedUidRef.current !== u.uid) {
        retryCount = 0;
        clearRetry();
        void runHydrate(u);
      }
    };

    window.addEventListener('online', handleOnline);

    const unsub = onAuthStateChanged(auth, (u) => {
      setFirebaseUser(u);
      setAuthReady(true);
      clearRetry();
      retryCount = 0;
      if (!u) {
        cloudHydratedUidRef.current = null;
        lastSyncedSavedAtRef.current.clear();
        lastBackedUpCountRef.current = 0;
        setCloudStatus({
          authReady: true,
          signedIn: false,
          userName: null,
          syncState: 'idle',
          cloudCount: null,
          lastSyncedIst: null,
          error: null,
        });
        return;
      }

      setCloudStatus((prev) => ({
        ...prev,
        authReady: true,
        signedIn: true,
        userName: u.displayName || u.email || 'Account',
        error: null,
      }));

      void runHydrate(u);
    });

    return () => {
      disposed = true;
      clearRetry();
      window.removeEventListener('online', handleOnline);
      unsub();
    };
  }, [syncRadarToCloud]);

  // Incrementally back up newly indexed Radar stocks (every 10 new stocks, or immediately on ready/paused)
  useEffect(() => {
    if (!authReady || !firebaseUser || !radarSnapshot || cloudHydratedUidRef.current !== firebaseUser.uid) {
      return;
    }
    const count = radarSnapshot.progress.indexedCount;
    const state = radarSnapshot.progress.state;
    const delta = count - lastBackedUpCountRef.current;
    const shouldBackup =
      (state === 'ready' && count > 0 && delta !== 0) ||
      (state === 'paused' && delta > 0) ||
      delta >= 10;

    if (!shouldBackup) return;
    const timer = setTimeout(() => {
      void syncRadarToCloud();
    }, state === 'ready' ? 400 : 1_800);
    return () => clearTimeout(timer);
  }, [
    authReady,
    firebaseUser,
    radarSnapshot?.progress.indexedCount,
    radarSnapshot?.progress.state,
    radarSnapshot,
    syncRadarToCloud,
  ]);

  const handleSignInCloud = useCallback(async () => {
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setCloudStatus((prev) => ({
        ...prev,
        syncState: 'error',
        error: err instanceof Error ? err.message.slice(0, 120) : 'Google sign-in cancelled.',
      }));
    }
  }, []);

  const handleSignOutCloud = useCallback(async () => {
    await signOut(auth);
  }, []);

  const triggerBackendSyncNow = useCallback(async () => {
    setSyncingLive(true);
    setSyncError(null);
    try {
      const res = await fetch('/api/live/sync-now', { method: 'POST' });
      const payload = (await res.json()) as LiveEngineSnapshot & { error?: string };
      if (!res.ok) {
        setSyncError(payload.error || 'Unable to reconcile with Angel One.');
        return;
      }
      setLiveSnapshot(payload);
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Network error triggering sync.');
    } finally {
      setSyncingLive(false);
    }
  }, []);

  const handleRefreshScripMaster = async () => {
    setRefreshingScrip(true);
    try {
      await fetch('/api/scrip-master/refresh', { method: 'POST' });
      await fetchHealth();
    } finally {
      setRefreshingScrip(false);
    }
  };

  const handleTestTelegramFromSetup = useCallback(async () => {
    setTestingTelegram(true);
    setTelegramSetupMsg(null);
    try {
      const res = await fetch('/api/telegram/test', { method: 'POST' });
      const payload = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setTelegramSetupMsg({
          tone: 'error',
          text: payload.error || 'Telegram rejected the test alert.',
        });
        return;
      }
      await fetchHealth();
      setTelegramSetupMsg({
        tone: 'ok',
        text: 'Test alert sent successfully to your Telegram chat.',
      });
    } catch (err) {
      setTelegramSetupMsg({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Network error sending test alert.',
      });
    } finally {
      setTestingTelegram(false);
    }
  }, [fetchHealth]);

  const handleRadarAction = useCallback(async (action: 'start' | 'pause' | 'rebuild') => {
    setRadarActionPending(true);
    try {
      const res = await fetch('/api/radar/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (res.ok) {
        const snap = (await res.json()) as RadarSnapshot;
        setRadarSnapshot(snap);
      }
    } finally {
      setRadarActionPending(false);
    }
  }, []);

  const handleOpenFromRadar = useCallback(async (exchange: string, token: string) => {
    const reqId = ++openReqIdRef.current;
    const matchRow = radarSnapshot?.items.find(
      (r) => r.exch_seg === exchange && r.token === token,
    );
    if (matchRow) {
      setSelectedInstrument({
        token: matchRow.token,
        symbol: matchRow.symbol,
        name: matchRow.name,
        expiry: matchRow.expiry,
        expirySortKey: 0,
        lotsize: 1,
        instrumenttype: matchRow.name.toUpperCase() === 'NIFTY' || matchRow.name.toUpperCase() === 'BANKNIFTY' ? 'FUTIDX' : 'FUTSTK',
        exch_seg: matchRow.exch_seg,
        rawTickSizePaise: 5,
        tickSize: 0.05,
        freezeQty: 0,
        category: 'FUT',
      });
    }
    setTab('chart');
    setSyncingLive(true);
    setSyncError(null);
    try {
      const res = await fetch('/api/live/contract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ exchange, token }),
      });
      const payload = (await res.json()) as LiveEngineSnapshot & { error?: string };
      if (reqId !== openReqIdRef.current) return;
      if (!res.ok) {
        setSyncError(payload.error || 'Unable to load selected futures contract.');
        return;
      }
      setLiveSnapshot(payload);
      if (payload.instrument) {
        setSelectedInstrument(payload.instrument);
      }
    } catch (err) {
      if (reqId !== openReqIdRef.current) return;
      setSyncError(err instanceof Error ? err.message : 'Network error loading contract.');
    } finally {
      if (reqId === openReqIdRef.current) {
        setSyncingLive(false);
      }
    }
  }, [radarSnapshot]);

  const fetchPlaybookBoard = useCallback(async (force = false) => {
    setPlaybookLoading(true);
    try {
      const res = force
        ? await fetch('/api/playbook/refresh', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ force: true }),
          })
        : await fetch('/api/playbook/board', { cache: 'no-store' });
      if (res.ok) {
        const data = (await res.json()) as PlaybookBoardResponse;
        setPlaybookBoard(data);
      }
    } catch {
      // keep previous board visible
    } finally {
      setPlaybookLoading(false);
    }
  }, []);

  useEffect(() => {
    if (tab !== 'playbook') return;
    void fetchPlaybookBoard(false);
    const intervalMs = playbookBoard?.state === 'scanning' ? 2_500 : 8_000;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchPlaybookBoard(false);
      }
    }, intervalMs);
    return () => clearInterval(timer);
  }, [tab, playbookBoard?.state, fetchPlaybookBoard]);

  const fetchCvdDivergences = useCallback(async (opts?: {
    polarity?: CvdDivergencePolarity;
    minBars?: 3 | 6 | 9;
    mode?: CvdDivergenceMode;
  }) => {
    setCvdLoading(true);
    try {
      const p = opts?.polarity ?? cvdPolarity;
      const b = opts?.minBars ?? cvdMinBars;
      const m = opts?.mode ?? cvdMode;
      const res = await fetch(
        `/api/cvd/divergences?polarity=${encodeURIComponent(p)}&minBars=${b}&mode=${encodeURIComponent(m)}`,
        { cache: 'no-store' },
      );
      if (res.ok) {
        const payload = (await res.json()) as CvdDivergenceResponse;
        setCvdData(payload);
      }
    } catch {
      // keep previous data visible
    } finally {
      setCvdLoading(false);
    }
  }, [cvdPolarity, cvdMinBars, cvdMode]);

  useEffect(() => {
    if (tab !== 'cvd') return;
    void fetchCvdDivergences();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchCvdDivergences();
      }
    }, 4_000);
    return () => clearInterval(timer);
  }, [tab, fetchCvdDivergences]);

  const fetchPaperState = useCallback(async () => {
    setPaperLoading(true);
    try {
      const res = await fetch('/api/paper/state', { cache: 'no-store' });
      if (res.ok) {
        setPaperState((await res.json()) as PaperStateResponse);
      }
    } catch {
      // keep prior state visible
    } finally {
      setPaperLoading(false);
    }
  }, []);

  const handleTogglePaper = useCallback(async (enabled: boolean) => {
    const res = await fetch('/api/paper/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    if (res.ok) {
      setPaperState((await res.json()) as PaperStateResponse);
    }
  }, []);

  const handleClosePaperTrade = useCallback(async (id: string) => {
    const res = await fetch('/api/paper/close', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    if (res.ok) {
      setPaperState((await res.json()) as PaperStateResponse);
    }
  }, []);

  const handleRunPaperReplay = useCallback(async () => {
    setPaperReplaying(true);
    try {
      const res = await fetch('/api/paper/replay-latest', { method: 'POST' });
      if (res.ok) {
        setPaperReplay((await res.json()) as PaperReplayResponse);
      }
    } finally {
      setPaperReplaying(false);
    }
  }, []);

  useEffect(() => {
    if (tab !== 'paper') return;
    void fetchPaperState();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchPaperState();
      }
    }, 3_000);
    return () => clearInterval(timer);
  }, [tab, fetchPaperState]);

  const handlePrimaryAction = () => {
    if (tab === 'radar') {
      const st = radarSnapshot?.progress.state;
      if (st === 'indexing') {
        handleRadarAction('pause');
      } else if (st === 'paused' || (radarSnapshot && radarSnapshot.progress.pendingCount > 0)) {
        handleRadarAction('start');
      } else {
        handleRadarAction('rebuild');
      }
    } else if (tab === 'playbook') {
      void fetchPlaybookBoard(false);
    } else if (tab === 'cvd') {
      void fetchCvdDivergences();
    } else if (tab === 'paper') {
      void fetchPaperState();
    } else if (tab === 'chart') {
      triggerBackendSyncNow();
    } else {
      setTab('radar');
    }
  };

  const credentialsReady = Boolean(health?.angel.configured);

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      {/* Three-zone top bar */}
      <header className="bg-white border-b border-slate-200 sticky top-0 z-20">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-6">
          <button
            type="button"
            onClick={() => setTab('radar')}
            className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 cursor-pointer"
          >
            ProfileCheck
          </button>

          <nav className="flex items-center gap-5 sm:gap-8 text-sm font-medium overflow-x-auto">
            {[
              { id: 'radar' as const, label: 'Radar' },
              { id: 'playbook' as const, label: 'Playbook' },
              { id: 'cvd' as const, label: 'CVD' },
              { id: 'paper' as const, label: 'Paper' },
              { id: 'chart' as const, label: 'Chart' },
              { id: 'setup' as const, label: 'Setup' },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`py-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer border-b-2 ${
                  tab === item.id
                    ? 'border-slate-900 text-slate-900'
                    : 'border-transparent text-slate-500 hover:text-slate-900'
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>

          <button
            type="button"
            onClick={handlePrimaryAction}
            disabled={syncingLive || radarActionPending || (tab === 'playbook' && playbookLoading) || (tab === 'cvd' && cvdLoading)}
            className="px-4 py-2 text-xs font-semibold bg-slate-900 text-white rounded-lg hover:bg-slate-800 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {tab === 'radar'
              ? radarSnapshot?.progress.state === 'indexing'
                ? 'Pause Index'
                : radarSnapshot?.progress.state === 'paused' || (radarSnapshot && radarSnapshot.progress.pendingCount > 0)
                  ? 'Resume Index'
                  : 'Refresh Levels'
              : tab === 'playbook'
                ? playbookLoading
                  ? 'Updating...'
                  : 'Refresh Scan'
                : tab === 'cvd'
                  ? cvdLoading
                    ? 'Scanning...'
                    : 'Refresh CVD'
                  : tab === 'paper'
                    ? paperLoading
                      ? 'Updating...'
                      : 'Refresh Paper'
                    : tab === 'chart'
                      ? syncingLive
                        ? 'Syncing...'
                        : 'Sync Live'
                      : 'Open Radar'}
          </button>
        </div>
      </header>

      <main className={`flex-1 w-full mx-auto ${tab === 'chart' ? 'max-w-none px-3 sm:px-4 py-3' : 'max-w-[1440px] px-4 sm:px-6 py-5 space-y-5'}`}>
        {/* Missing secrets banner */}
        {health && !credentialsReady && tab !== 'setup' && (
          <div className="bg-amber-50/70 border border-amber-200 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2.5 text-xs sm:text-sm text-amber-900">
              <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <span>
                Add <span className="font-mono font-medium">{health.angel.missingKeys.join(', ')}</span> in AI Studio Secrets to enable live Angel One SmartAPI syncing.
              </span>
            </div>
            <button
              type="button"
              onClick={() => setTab('setup')}
              className="text-xs font-semibold text-amber-900 underline underline-offset-4 cursor-pointer whitespace-nowrap"
            >
              Open Setup
            </button>
          </div>
        )}

        {/* RADAR: One-glance 220-stock Proximity Scanner */}
        {tab === 'radar' && (
          <RadarDashboard
            radar={radarSnapshot}
            onSelectStock={handleOpenFromRadar}
            onRadarAction={handleRadarAction}
            actionPending={radarActionPending}
            cloudStatus={cloudStatus}
            onSignInCloud={handleSignInCloud}
            onSignOutCloud={handleSignOutCloud}
            onSyncCloudNow={() => { void syncRadarToCloud(); }}
          />
        )}

        {/* PLAYBOOK: Simplified 30-day Zone Action Queue + Next Steps Prep Card */}
        {tab === 'playbook' && (
          <PlaybookTab
            board={playbookBoard}
            loading={playbookLoading}
            onRefresh={(force) => { void fetchPlaybookBoard(force); }}
            onOpenChart={handleOpenFromRadar}
          />
        )}

        {/* CVD DIVERGENCE: 5m Absorption & Exhaustion Scanner */}
        {tab === 'cvd' && (
          <CvdDivergenceTab
            data={cvdData}
            loading={cvdLoading}
            polarity={cvdPolarity}
            minBars={cvdMinBars}
            mode={cvdMode}
            onChangePolarity={(p) => {
              setCvdPolarity(p);
            }}
            onChangeMinBars={(m) => {
              setCvdMinBars(m);
            }}
            onChangeMode={(m) => {
              setCvdMode(m);
            }}
            onRefresh={() => { void fetchCvdDivergences(); }}
            onOpenChart={handleOpenFromRadar}
          />
        )}

        {/* PAPER: Automated 3-rule strategy (VP bias + 9:20 breakout + CVD extreme) */}
        {tab === 'paper' && (
          <PaperTradingTab
            state={paperState}
            loading={paperLoading}
            replay={paperReplay}
            replaying={paperReplaying}
            onToggleEnabled={(en) => { void handleTogglePaper(en); }}
            onCloseTrade={(id) => { void handleClosePaperTrade(id); }}
            onRunReplay={() => { void handleRunPaperReplay(); }}
            onOpenChart={handleOpenFromRadar}
          />
        )}

        {/* CHART: Full-screen TradingView-style 30-day Volume Profile + Naked POCs + CVD 1D */}
        {tab === 'chart' && (
          <div className="space-y-2.5">
            {syncError && (
              <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-2.5 text-xs text-red-800 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                <span>{syncError}</span>
              </div>
            )}
            <TradingChartTab
              liveSnapshot={liveSnapshot}
              selectedInstrument={selectedInstrument}
              switchingContract={syncingLive}
              onSwitchContract={async (rec) => {
                setSelectedInstrument(rec);
                setSyncingLive(true);
                setSyncError(null);
                try {
                  const res = await fetch('/api/live/contract', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ exchange: rec.exch_seg, token: rec.token }),
                  });
                  const payload = (await res.json()) as LiveEngineSnapshot & { error?: string };
                  if (!res.ok) {
                    throw new Error(payload.error || 'Unable to switch futures contract.');
                  }
                  setLiveSnapshot(payload);
                } finally {
                  setSyncingLive(false);
                }
              }}
            />
          </div>
        )}

        {/* SETUP TAB */}
        {tab === 'setup' && (
          <SetupPanel
            health={health}
            refreshing={refreshingScrip}
            testingTelegram={testingTelegram}
            telegramMessage={telegramSetupMsg}
            onRefreshScripMaster={handleRefreshScripMaster}
            onTestTelegram={() => { void handleTestTelegramFromSetup(); }}
          />
        )}
      </main>
    </div>
  );
}
