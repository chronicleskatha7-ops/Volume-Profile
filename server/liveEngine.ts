import { EventEmitter } from 'node:events';
import { scripMaster, type InstrumentRecord } from './scripMaster.ts';
import { angelClient, AngelApiError, type AngelExchange, type CandleBar } from './angelClient.ts';
import { computeNakedPocs, type NakedPocScanResult } from './nakedPoc.ts';
import { computeVolumeProfile, type VolumeProfileConfig } from './volumeProfile.ts';
import { profileStore, type ContractStoreFile, type StoreSummary, type StoredSessionRecord } from './profileStore.ts';
import { angelWs, type SmartWsTick, type WsConnectionState } from './angelWs.ts';

export type MarketPhase = 'PRE_OPEN' | 'LIVE' | 'POST_CLOSE' | 'CLOSED_WEEKEND' | 'CLOSED_OVERNIGHT';
export type FeedMode = 'WEBSOCKET' | 'REST_FALLBACK' | 'IDLE';
export type EngineHealth =
  | 'BOOTING'
  | 'READY_IDLE'
  | 'LIVE_SYNCED'
  | 'DEGRADED'
  | 'STALE'
  | 'HOLIDAY_OR_NO_DATA'
  | 'CREDENTIALS_MISSING'
  | 'ERROR';

// Frozen Volume Profile rules verified against TradingView (SBIN & RELIANCE futures)
export const FROZEN_VP_SETTINGS = {
  rowsLayout: 'number_of_rows' as const,
  rowSize: 500,
  valueAreaPct: 70,
  vaExpansion: 'two_row' as const,
  pocTieBreak: 'center' as const,
  snapToTick: true,
  lookbackSessions: 30,
  confluenceTolerancePct: 0.15,
  fromTime: '09:15',
  toTime: '15:45',
};

const VP_CONFIG_KEY = [
  FROZEN_VP_SETTINGS.rowsLayout,
  FROZEN_VP_SETTINGS.rowSize,
  FROZEN_VP_SETTINGS.valueAreaPct,
  FROZEN_VP_SETTINGS.vaExpansion,
  FROZEN_VP_SETTINGS.pocTieBreak,
  `snap:${FROZEN_VP_SETTINGS.snapToTick}`,
  `${FROZEN_VP_SETTINGS.fromTime}-${FROZEN_VP_SETTINGS.toTime}`,
  'v1',
].join('|');

const LIVE_RECOMPUTE_THROTTLE_MS = 2_500;
const WS_FALLBACK_AFTER_FAILURES = 2;
const WS_STALE_TICK_MS = 75_000;

export interface LiveFetchMeta {
  fromDate: string;
  toDate: string;
  fromTime: string;
  toTime: string;
  chunkCount: number;
  totalRawBars: number;
  totalValidBars: number;
  droppedInvalidCount: number;
  droppedDuplicateCount: number;
  note: string | null;
}

export interface LiveCacheStats {
  cachedSessionsCount: number;
  fetchedSessionsThisBoot: number;
  checkedHolidayCount: number;
  lastSavedAtIso: string | null;
  storeFile: string | null;
}

export interface LiveEngineSnapshot {
  version: number;
  health: EngineHealth;
  marketPhase: MarketPhase;
  feedMode: FeedMode;
  wsState: WsConnectionState;
  wsReconnectCount: number;
  lastTickIst: string | null;
  ticksReceivedToday: number;
  liveLtp: number | null;
  liveAtp: number | null;
  cacheStats: LiveCacheStats;
  istDay: string;
  istTime: string;
  weekdayIst: string;
  instrument: InstrumentRecord | null;
  baselineLoadedForDay: string | null;
  baselinePriorSessionsCount: number;
  lastSyncedAtIso: string | null;
  lastSyncedIst: string | null;
  lastBarDate: string | null;
  lastBarTimeIst: string | null;
  nextSyncAtIso: string | null;
  nextSyncInSec: number | null;
  todayBarsCount: number;
  todayMissingMinutes: string[];
  consecutiveFailures: number;
  lastError: string | null;
  postCloseReconciledDay: string | null;
  fetchMeta: LiveFetchMeta | null;
  scan: NakedPocScanResult | null;
  frozenSettings: typeof FROZEN_VP_SETTINGS;
  events: Array<{ timeIst: string; level: 'info' | 'warn' | 'error'; message: string }>;
}

const IST_OFFSET_MS = 330 * 60 * 1000; // Asia/Kolkata is fixed UTC+05:30 (no DST)
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function getIstParts(now = new Date()) {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const hour = ist.getUTCHours();
  const minute = ist.getUTCMinutes();
  const second = ist.getUTCSeconds();
  const dayOfWeek = ist.getUTCDay();
  const weekday = WEEKDAY_NAMES[dayOfWeek];
  const istDay = `${ist.getUTCFullYear()}-${pad2(ist.getUTCMonth() + 1)}-${pad2(ist.getUTCDate())}`;
  const istTime = `${pad2(hour)}:${pad2(minute)}:${pad2(second)}`;

  return {
    istDay,
    istTime,
    weekday,
    hour,
    minute,
    second,
    minuteOfDay: hour * 60 + minute,
    isWeekend: dayOfWeek === 0 || dayOfWeek === 6,
  };
}

function formatIstFromEpoch(epochMs: number): { date: string; hhmm: string; hhmmss: string; minuteOfDay: number } {
  const ist = new Date(epochMs + IST_OFFSET_MS);
  const hour = ist.getUTCHours();
  const minute = ist.getUTCMinutes();
  const second = ist.getUTCSeconds();
  return {
    date: `${ist.getUTCFullYear()}-${pad2(ist.getUTCMonth() + 1)}-${pad2(ist.getUTCDate())}`,
    hhmm: `${pad2(hour)}:${pad2(minute)}`,
    hhmmss: `${pad2(hour)}:${pad2(minute)}:${pad2(second)}`,
    minuteOfDay: hour * 60 + minute,
  };
}

function shiftCalendarDate(dateIso: string, deltaDays: number): string {
  const [y, m, d] = dateIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function computeMarketPhase(ist: ReturnType<typeof getIstParts>): MarketPhase {
  if (ist.isWeekend) return 'CLOSED_WEEKEND';
  if (ist.minuteOfDay >= 9 * 60 && ist.minuteOfDay < 9 * 60 + 15) return 'PRE_OPEN';
  if (ist.minuteOfDay >= 9 * 60 + 15 && ist.minuteOfDay <= 15 * 60 + 44) return 'LIVE';
  if (ist.minuteOfDay >= 15 * 60 + 45) return 'POST_CLOSE';
  return 'CLOSED_OVERNIGHT';
}

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

class LiveVolumeProfileEngine extends EventEmitter {
  private started = false;
  private tickTimer: NodeJS.Timeout | null = null;
  private liveRecomputeTimer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private switchGeneration = 0;
  private wsListenersBound = false;

  private version = 0;
  private health: EngineHealth = 'BOOTING';
  private instrument: InstrumentRecord | null = null;
  private preferredExchange: AngelExchange = 'NFO';
  private preferredName = 'SBIN';
  private preferredToken: string | null = null;
  private preWarmedForDay: string | null = null;

  // Persisted disk store + in-memory finalized sessions
  private contractStore: ContractStoreFile | null = null;
  private priorSessions: Array<{ date: string; bars: CandleBar[] }> = [];
  private todayBars: CandleBar[] = [];
  private baselineLoadedForDay: string | null = null;
  private baselineMeta: LiveFetchMeta | null = null;
  private cacheStats: LiveCacheStats = {
    cachedSessionsCount: 0,
    fetchedSessionsThisBoot: 0,
    checkedHolidayCount: 0,
    lastSavedAtIso: null,
    storeFile: null,
  };

  // Real-time WebSocket tick tracking
  private wsState: WsConnectionState = 'PAUSED_CLOSED';
  private tickStateDay: string | null = null;
  private lastTickAtMs: number | null = null;
  private lastTickIst: string | null = null;
  private ticksReceivedToday = 0;
  private liveLtp: number | null = null;
  private liveAtp: number | null = null;
  private lastCumulativeDayVol: number | null = null;
  private wsVolDivisor: number | null = null;
  private lastAnomalyReconcileAtMs = 0;
  private lastRecomputeAtMs = 0;

  private scan: NakedPocScanResult | null = null;
  private lastSyncedAtIso: string | null = null;
  private lastSyncedIst: string | null = null;
  private todayBarsCount = 0;
  private todayMissingMinutes: string[] = [];
  private postCloseReconciledDay: string | null = null;
  private zeroLiveBarsCount = 0;
  private lastCheckedZeroMinute = -1;
  private consecutiveFailures = 0;
  private lastError: string | null = null;
  private nextSyncAtMs: number | null = null;
  private events: Array<{ timeIst: string; level: 'info' | 'warn' | 'error'; message: string }> = [];

  private pushEvent(level: 'info' | 'warn' | 'error', message: string) {
    const { istTime } = getIstParts();
    this.events.unshift({ timeIst: istTime, level, message });
    if (this.events.length > 35) {
      this.events.length = 35;
    }
  }

  private emitUpdate() {
    this.version++;
    this.emit('update', this.getSnapshot());
  }

  private bindWsListeners() {
    if (this.wsListenersBound) return;
    this.wsListenersBound = true;

    angelWs.on('status', (state: WsConnectionState) => {
      this.wsState = state;
      if (state !== 'CONNECTED') {
        // Reset cumulative volume baseline so reconnect never double-counts across REST backfill
        this.lastCumulativeDayVol = null;
        this.wsVolDivisor = null;
      }
      this.emitUpdate();
    });

    angelWs.on('log', (level: 'info' | 'warn' | 'error', message: string) => {
      this.pushEvent(level, message);
      this.emitUpdate();
    });

    angelWs.on('reconnected', () => {
      this.lastCumulativeDayVol = null;
      this.wsVolDivisor = null;
      this.pushEvent('info', 'WebSocket reconnected — running REST gap reconciliation for today.');
      this.emitUpdate();
      void this.runOnceSafe('ws_reconnect_reconcile');
    });

    angelWs.on('tick', (tick: SmartWsTick) => {
      this.handleWsTick(tick);
    });
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.bindWsListeners();

    const saved = profileStore.loadEngineState();
    if (saved) {
      this.preferredExchange = (saved.preferredExchange as AngelExchange) || 'NFO';
      this.preferredName = saved.preferredName || 'SBIN';
      this.preferredToken = saved.lastToken || null;
      this.pushEvent('info', `Resumed saved futures preference: ${this.preferredName} (${this.preferredExchange}).`);
    } else {
      this.pushEvent('info', 'Automated Volume Profile engine started (auto-resolving nearest active futures contract).');
    }

    // Initial boot run (deferred slightly after port binding)
    void this.runOnceSafe('startup');

    // Scheduler loop aligned to IST market hours & fallback checks
    this.tickTimer = setInterval(() => {
      this.onSchedulerTick();
    }, 5_000);
  }

  stop() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.liveRecomputeTimer) {
      clearTimeout(this.liveRecomputeTimer);
      this.liveRecomputeTimer = null;
    }
    angelWs.disconnect('PAUSED_CLOSED');
    this.started = false;
  }

  getCacheSummaries(): StoreSummary[] {
    return profileStore.listStoredSummaries();
  }

  private computeFeedMode(phase: MarketPhase): FeedMode {
    if (phase !== 'LIVE') return 'IDLE';
    if (this.wsState === 'CONNECTED') {
      if (this.lastTickAtMs !== null && Date.now() - this.lastTickAtMs > WS_STALE_TICK_MS) {
        return 'REST_FALLBACK';
      }
      return 'WEBSOCKET';
    }
    if (
      this.wsState === 'DISCONNECTED' ||
      angelWs.getFailureCount() >= WS_FALLBACK_AFTER_FAILURES
    ) {
      return 'REST_FALLBACK';
    }
    return this.wsState === 'CONNECTING' ? 'WEBSOCKET' : 'IDLE';
  }

  getSnapshot(): LiveEngineSnapshot {
    const ist = getIstParts();
    const marketPhase = computeMarketPhase(ist);
    const feedMode = this.computeFeedMode(marketPhase);
    const lastBarDate = this.scan?.latestSessionDate ?? null;
    const latestBars = this.scan?.latestSessionBars ?? [];
    const lastBarTimeIst = latestBars.length > 0 ? latestBars[latestBars.length - 1].timeIst : null;

    // Detect stale live feed if latest bar lags > 4 minutes behind IST during LIVE hours
    let derivedHealth = this.health;
    if (
      derivedHealth === 'LIVE_SYNCED' &&
      marketPhase === 'LIVE' &&
      lastBarDate === ist.istDay &&
      lastBarTimeIst
    ) {
      const lagMin = ist.minuteOfDay - parseMinutes(lastBarTimeIst);
      if (lagMin > 4) {
        derivedHealth = 'STALE';
      }
    }

    const nextSyncInSec =
      this.nextSyncAtMs !== null ? Math.max(0, Math.ceil((this.nextSyncAtMs - Date.now()) / 1000)) : null;

    return {
      version: this.version,
      health: derivedHealth,
      marketPhase,
      feedMode,
      wsState: this.wsState,
      wsReconnectCount: angelWs.getReconnectCount(),
      lastTickIst: this.lastTickIst,
      ticksReceivedToday: this.tickStateDay === ist.istDay ? this.ticksReceivedToday : 0,
      liveLtp: this.liveLtp,
      liveAtp: this.liveAtp,
      cacheStats: { ...this.cacheStats },
      istDay: ist.istDay,
      istTime: ist.istTime,
      weekdayIst: ist.weekday,
      instrument: this.instrument,
      baselineLoadedForDay: this.baselineLoadedForDay,
      baselinePriorSessionsCount: this.priorSessions.length,
      lastSyncedAtIso: this.lastSyncedAtIso,
      lastSyncedIst: this.lastSyncedIst,
      lastBarDate,
      lastBarTimeIst,
      nextSyncAtIso: this.nextSyncAtMs ? new Date(this.nextSyncAtMs).toISOString() : null,
      nextSyncInSec,
      todayBarsCount: this.todayBarsCount,
      todayMissingMinutes: this.todayMissingMinutes.slice(0, 20),
      consecutiveFailures: this.consecutiveFailures,
      lastError: this.lastError,
      postCloseReconciledDay: this.postCloseReconciledDay,
      fetchMeta: this.baselineMeta,
      scan: this.scan,
      frozenSettings: FROZEN_VP_SETTINGS,
      events: this.events,
    };
  }

  getChartHistory() {
    if (!this.instrument || !this.scan) {
      return null;
    }

    const ist = getIstParts();
    const tickSize = this.instrument.tickSize > 0 ? this.instrument.tickSize : 0.05;
    const vpConfig: VolumeProfileConfig = {
      rowsLayout: FROZEN_VP_SETTINGS.rowsLayout,
      rowSize: FROZEN_VP_SETTINGS.rowSize,
      valueAreaPct: FROZEN_VP_SETTINGS.valueAreaPct,
      vaExpansion: FROZEN_VP_SETTINGS.vaExpansion,
      pocTieBreak: FROZEN_VP_SETTINGS.pocTieBreak,
      tickSize,
      snapToTick: FROZEN_VP_SETTINGS.snapToTick,
    };

    const rawByDate = new Map<string, CandleBar[]>();
    for (const s of this.priorSessions) {
      if (s.bars.length > 0) rawByDate.set(s.date, s.bars);
    }
    if (this.todayBars.length > 0) {
      rawByDate.set(ist.istDay, this.todayBars);
    } else if (this.scan.latestSessionBars.length > 0) {
      rawByDate.set(this.scan.latestSessionDate, this.scan.latestSessionBars);
    }

    const orderedDates = Array.from(rawByDate.keys())
      .sort((a, b) => a.localeCompare(b))
      .slice(-(FROZEN_VP_SETTINGS.lookbackSessions + 1));

    const statusByDate = new Map<string, 'ACTIVE' | 'MITIGATED' | 'CURRENT_SESSION'>();
    for (const row of this.scan.sessions) {
      statusByDate.set(row.date, row.pocStatus);
    }

    const sessions = orderedDates.map((date) => {
      const bars = rawByDate.get(date)!;
      const isLatest = date === this.scan!.latestSessionDate;
      const stored = this.contractStore?.sessions[date];

      let bins = isLatest
        ? this.scan!.latestProfileBins
        : stored?.finalized && Array.isArray(stored.bins) && stored.bins.length > 0
          ? stored.bins
          : null;
      let summary = isLatest
        ? this.scan!.latestProfileSummary
        : stored?.finalized && stored.summary
          ? stored.summary
          : null;

      if (!bins || !summary) {
        const computed = computeVolumeProfile(bars, vpConfig);
        bins = computed.bins;
        summary = computed.summary;
      }

      return {
        date,
        bars,
        bins,
        summary,
        pocStatus: statusByDate.get(date) ?? (isLatest ? 'CURRENT_SESSION' : 'MITIGATED'),
      };
    });

    return {
      instrument: this.instrument,
      latestSessionDate: this.scan.latestSessionDate,
      previousDayDate: this.scan.previousDayDate,
      previousDayVah: this.scan.previousDayVah,
      previousDayPoc: this.scan.previousDayPoc,
      previousDayVal: this.scan.previousDayVal,
      confluenceZones: this.scan.confluenceZones,
      nakedPocs: this.scan.allPocs.map((p) => ({
        id: p.id,
        originDate: p.originDate,
        poc: p.poc,
        pocLow: p.pocLow,
        pocHigh: p.pocHigh,
        status: p.status,
        isPreviousDayPoc: p.isPreviousDayPoc,
        sessionsAge: p.sessionsAge,
        mitigatedDate: p.mitigatedDate,
        mitigatedTimeIst: p.mitigatedTimeIst,
        gapCount: p.gapThroughEvents.length,
      })),
      sessions,
      updatedAtIso: new Date().toISOString(),
    };
  }

  private scheduleNextSync(delayMs: number) {
    this.nextSyncAtMs = Date.now() + delayMs;
  }

  private resetLiveTickState(istDay: string) {
    this.tickStateDay = istDay;
    this.lastTickAtMs = null;
    this.lastTickIst = null;
    this.ticksReceivedToday = 0;
    this.liveLtp = null;
    this.liveAtp = null;
    this.lastCumulativeDayVol = null;
    this.wsVolDivisor = null;
    this.lastAnomalyReconcileAtMs = 0;
  }

  private ensureWsStateForPhase(phase: MarketPhase) {
    if (!this.instrument || !angelClient.getStatus().configured) {
      if (this.wsState !== 'PAUSED_CLOSED') {
        angelWs.disconnect('PAUSED_CLOSED');
      }
      return;
    }

    const ist = getIstParts();
    // Pre-arm SmartWebSocket V2 starting at 09:14:00 IST so opening 09:15:00 ticks are never missed
    const isArmWindow = !ist.isWeekend && ist.minuteOfDay >= 9 * 60 + 14 && ist.minuteOfDay <= 15 * 60 + 44;

    if ((phase === 'LIVE' || isArmWindow) && this.health !== 'HOLIDAY_OR_NO_DATA') {
      angelWs.connect({
        exchange: this.instrument.exch_seg as AngelExchange,
        token: this.instrument.token,
        symbol: this.instrument.symbol,
      });
    } else if (this.wsState !== 'PAUSED_CLOSED') {
      angelWs.disconnect('PAUSED_CLOSED');
    }
  }

  private handleWsTick(tick: SmartWsTick) {
    if (!this.instrument || tick.token !== this.instrument.token) return;
    if (!this.baselineLoadedForDay) return;

    const ist = getIstParts();
    const tickIst = formatIstFromEpoch(tick.exchangeTimestampMs);
    if (tickIst.date !== ist.istDay) return;

    const startMin = parseMinutes(FROZEN_VP_SETTINGS.fromTime);
    const endMin = parseMinutes('15:44');
    if (tickIst.minuteOfDay < startMin || tickIst.minuteOfDay > endMin) return;

    if (this.tickStateDay !== ist.istDay) {
      this.resetLiveTickState(ist.istDay);
    }

    this.lastTickAtMs = Date.now();
    this.lastTickIst = tickIst.hhmmss;
    this.ticksReceivedToday++;
    this.liveLtp = tick.ltp;
    if (tick.atp > 0) {
      this.liveAtp = tick.atp;
    }

    // Compute incremental volume in LOTS matching Angel One REST getCandleData units.
    // SmartWebSocket V2 Quote mode reports NFO/BFO futures volumeForDay in SHARES (lots * lotsize),
    // whereas historical REST 1-minute candles report volume in LOTS.
    let deltaVol = 0;
    if (tick.volumeForDay > 0) {
      if (this.lastCumulativeDayVol === null) {
        this.lastCumulativeDayVol = tick.volumeForDay;
        const lotsize = this.instrument.lotsize > 1 ? this.instrument.lotsize : 1;
        if (this.instrument.category === 'FUT' && lotsize > 1) {
          let restLotsSum = 0;
          for (let i = 0; i < this.todayBars.length; i++) {
            restLotsSum += this.todayBars[i].volume;
          }
          if (restLotsSum > 0 && tick.volumeForDay >= restLotsSum * lotsize * 0.5) {
            this.wsVolDivisor = lotsize;
          } else if (this.instrument.exch_seg === 'NFO' || this.instrument.exch_seg === 'BFO') {
            this.wsVolDivisor = lotsize;
          } else {
            this.wsVolDivisor = 1;
          }
        } else {
          this.wsVolDivisor = 1;
        }
      } else if (tick.volumeForDay >= this.lastCumulativeDayVol) {
        const rawDelta = tick.volumeForDay - this.lastCumulativeDayVol;
        const divisor = this.wsVolDivisor && this.wsVolDivisor > 0 ? this.wsVolDivisor : 1;
        deltaVol = rawDelta / divisor;
        this.lastCumulativeDayVol = tick.volumeForDay;
      } else {
        // Day reset or counter anomaly: re-anchor without adding negative volume
        this.lastCumulativeDayVol = tick.volumeForDay;
      }
    }

    // Aggregate tick into 1-minute IST candle bucket
    const bucketEpochMs = Math.floor(tick.exchangeTimestampMs / 60_000) * 60_000;
    const lastBar = this.todayBars.length > 0 ? this.todayBars[this.todayBars.length - 1] : null;
    let isNewMinute = false;

    if (lastBar && bucketEpochMs < lastBar.epochMs) {
      // Ignore stale tick belonging to an already-closed bar
      return;
    }

    if (lastBar && bucketEpochMs === lastBar.epochMs) {
      lastBar.high = Math.max(lastBar.high, tick.ltp);
      lastBar.low = Math.min(lastBar.low, tick.ltp);
      lastBar.close = tick.ltp;
      if (deltaVol > 0) {
        lastBar.volume += deltaVol;
      }
    } else {
      isNewMinute = true;
      const isoOffset = `${tickIst.date}T${tickIst.hhmm}:00+05:30`;
      this.todayBars.push({
        timestamp: isoOffset,
        timeIst: tickIst.hhmm,
        epochMs: bucketEpochMs,
        open: tick.ltp,
        high: tick.ltp,
        low: tick.ltp,
        close: tick.ltp,
        volume: deltaVol,
      });
    }

    this.todayBarsCount = this.todayBars.length;
    this.zeroLiveBarsCount = 0;

    // Self-healing volume sanity guard: if a live bar ever spikes >25x session median AND >500 lots
    // (unit flip or counter jump), automatically reconcile with authoritative Angel One REST candles.
    const activeBar = this.todayBars[this.todayBars.length - 1];
    if (
      activeBar &&
      deltaVol > 0 &&
      activeBar.volume > 500 &&
      this.todayBars.length >= 15 &&
      !this.inFlight &&
      Date.now() - this.lastAnomalyReconcileAtMs > 120_000
    ) {
      const sample = this.todayBars.slice(0, -1).map((b) => b.volume).filter((v) => v > 0).sort((a, b) => a - b);
      const median = sample.length > 0 ? sample[Math.floor(sample.length / 2)] : 0;
      if (median > 0 && activeBar.volume > median * 25) {
        this.lastAnomalyReconcileAtMs = Date.now();
        this.pushEvent('warn', `Detected volume spike (${Math.round(activeBar.volume)} vs median ${Math.round(median)} lots) — auto-reconciling with REST candles.`);
        void this.runOnceSafe('ws_reconnect_reconcile');
      }
    }

    if (isNewMinute) {
      this.flushLiveRecompute(true);
    } else {
      this.scheduleLiveRecompute();
    }
  }

  private scheduleLiveRecompute() {
    if (this.liveRecomputeTimer) return;
    const elapsed = Date.now() - this.lastRecomputeAtMs;
    const delay = elapsed >= LIVE_RECOMPUTE_THROTTLE_MS ? 150 : LIVE_RECOMPUTE_THROTTLE_MS - elapsed;
    this.liveRecomputeTimer = setTimeout(() => {
      this.liveRecomputeTimer = null;
      this.flushLiveRecompute(false);
    }, delay);
  }

  private flushLiveRecompute(forceFull = false) {
    if (!this.instrument || this.todayBars.length === 0) return;
    const ist = getIstParts();
    const vpConfig = this.buildVpConfig();

    const lastBar = this.todayBars[this.todayBars.length - 1];
    const currentHigh = Math.max(this.scan?.latestSessionHigh ?? -Infinity, lastBar.high);
    const currentLow = Math.min(this.scan?.latestSessionLow ?? Infinity, lastBar.low);
    const crossedActiveNpoc = Boolean(
      this.scan?.activeNakedPocs?.some((p) => currentLow <= p.poc && p.poc <= currentHigh),
    );

    const canFastPatch =
      !forceFull &&
      this.scan !== null &&
      this.scan.latestSessionDate === ist.istDay &&
      !crossedActiveNpoc;

    if (canFastPatch && this.scan) {
      const todayProfile = computeVolumeProfile(this.todayBars, vpConfig);
      this.scan.latestSessionBars = [...this.todayBars];
      this.scan.latestSessionClose = lastBar.close;
      this.scan.latestSessionHigh = todayProfile.summary.profileHigh;
      this.scan.latestSessionLow = todayProfile.summary.profileLow;
      this.scan.latestProfileSummary = todayProfile.summary;
      this.scan.latestProfileBins = todayProfile.bins;
      const firstRow = this.scan.sessions[0];
      if (firstRow && firstRow.date === ist.istDay) {
        firstRow.barCount = this.todayBars.length;
        firstRow.lastBarIst = lastBar.timeIst;
        firstRow.profileLow = todayProfile.summary.profileLow;
        firstRow.profileHigh = todayProfile.summary.profileHigh;
        firstRow.vah = todayProfile.summary.vah;
        firstRow.poc = todayProfile.summary.poc;
        firstRow.val = todayProfile.summary.val;
        firstRow.totalVolume = todayProfile.summary.totalVolume;
        firstRow.vaActualPct = todayProfile.summary.vaActualPct;
        firstRow.binCount = todayProfile.summary.binCount;
      }
    } else {
      this.scan = computeNakedPocs({
        symbol: this.instrument.symbol,
        allSessions: [...this.priorSessions, { date: ist.istDay, bars: this.todayBars }],
        lookbackSessions: FROZEN_VP_SETTINGS.lookbackSessions,
        confluenceTolerancePct: FROZEN_VP_SETTINGS.confluenceTolerancePct,
        vpConfig,
      });
    }

    this.lastRecomputeAtMs = Date.now();
    this.lastSyncedAtIso = new Date().toISOString();
    this.lastSyncedIst = ist.istTime;
    this.health = 'LIVE_SYNCED';
    this.lastError = null;
    this.consecutiveFailures = 0;
    this.emitUpdate();
  }

  private onSchedulerTick() {
    const ist = getIstParts();
    const phase = computeMarketPhase(ist);

    // Ensure WebSocket connects at market open and disconnects cleanly after close
    this.ensureWsStateForPhase(phase);

    if (this.inFlight) return;

    // Wait for backoff/schedule timer
    if (this.nextSyncAtMs !== null && Date.now() < this.nextSyncAtMs) {
      return;
    }

    // Dynamic secret detection
    if (!angelClient.getStatus().configured) {
      if (this.health !== 'CREDENTIALS_MISSING') {
        this.health = 'CREDENTIALS_MISSING';
        this.lastError = 'Angel One SmartAPI secrets are not configured.';
        this.emitUpdate();
      }
      this.scheduleNextSync(15_000);
      return;
    }

    // Daily baseline load once per IST trading day (uses persistent disk cache first!)
    const needsDailyBaseline =
      !this.instrument ||
      this.baselineLoadedForDay !== ist.istDay ||
      this.priorSessions.length === 0;

    if (needsDailyBaseline) {
      if (phase === 'CLOSED_OVERNIGHT' && ist.minuteOfDay < 8 * 60 + 45 && this.scan) {
        this.scheduleNextSync(60_000);
        return;
      }
      void this.runOnceSafe('daily_baseline');
      return;
    }

    if (phase === 'LIVE') {
      if (this.health === 'HOLIDAY_OR_NO_DATA') {
        void this.runOnceSafe('holiday_recheck');
        return;
      }

      const feedMode = this.computeFeedMode(phase);
      if (feedMode === 'WEBSOCKET' && this.wsState === 'CONNECTED') {
        // When WebSocket is healthy and streaming, DO NOT poll REST every minute!
        this.scheduleNextSync(15_000);
        return;
      }

      // Automatic REST fallback only when WS is disconnected or stale
      if (ist.second >= 3) {
        void this.runOnceSafe('rest_fallback_minute');
      }
      return;
    }

    // Wait until 15:47 IST after close so Angel One settles the final 15:44 bar before locking cache
    if (
      phase === 'POST_CLOSE' &&
      ist.minuteOfDay >= 15 * 60 + 47 &&
      this.postCloseReconciledDay !== ist.istDay &&
      this.health !== 'HOLIDAY_OR_NO_DATA'
    ) {
      void this.runOnceSafe('post_close_reconcile');
      return;
    }

    if (phase === 'PRE_OPEN') {
      // Pre-warm Angel One session + feedToken once per day ahead of 09:14 WS arm
      if (this.preWarmedForDay !== ist.istDay && ist.minuteOfDay >= 9 * 60) {
        this.preWarmedForDay = ist.istDay;
        angelClient.getStreamCredentials(false).then(
          () => {
            this.pushEvent('info', 'Daily Angel One session & feedToken pre-authenticated ahead of 09:15 open.');
            this.emitUpdate();
          },
          (err) => {
            this.preWarmedForDay = null;
            this.pushEvent('warn', `Pre-open auth retry queued: ${err instanceof Error ? err.message : 'Unknown error'}`);
            this.emitUpdate();
          },
        );
      }
      this.health = 'READY_IDLE';
      this.scheduleNextSync(10_000);
      return;
    }

    if (this.health !== 'READY_IDLE' && this.health !== 'HOLIDAY_OR_NO_DATA') {
      this.health = 'READY_IDLE';
      this.emitUpdate();
    }
    this.scheduleNextSync(60_000);
  }

  async setContract(exchange: string, token: string): Promise<LiveEngineSnapshot> {
    await scripMaster.ensureLoaded(false);
    const rec = scripMaster.getByExchangeToken(exchange, token);
    if (!rec) {
      throw new Error(`Instrument ${exchange}:${token} not found in live Angel One Scrip Master.`);
    }
    if (rec.category !== 'FUT') {
      throw new Error('Automated Volume Profile desk only tracks futures contracts (NFO / BFO FUT).');
    }

    angelWs.disconnect('PAUSED_CLOSED');
    this.switchGeneration++;
    const myGen = this.switchGeneration;
    this.instrument = rec;
    this.preferredExchange = rec.exch_seg as AngelExchange;
    this.preferredName = rec.name;
    this.preferredToken = rec.token;
    this.contractStore = null;
    this.priorSessions = [];
    this.todayBars = [];
    this.baselineLoadedForDay = null;
    this.baselineMeta = null;
    this.scan = null;
    this.health = 'BOOTING';
    this.lastError = null;
    this.postCloseReconciledDay = null;
    this.zeroLiveBarsCount = 0;
    this.lastCheckedZeroMinute = -1;
    this.resetLiveTickState(getIstParts().istDay);

    try {
      profileStore.saveEngineState({
        preferredExchange: rec.exch_seg,
        preferredName: rec.name,
        lastSymbol: rec.symbol,
        lastToken: rec.token,
      });
    } catch {
      // non-fatal persistence warning
    }

    this.pushEvent('info', `Switched & saved tracked contract: ${rec.symbol} (${rec.exch_seg} token ${rec.token}).`);

    // Immediately hydrate full 1m disk cache synchronously if available (e.g. SBIN1! -> <25ms)
    const cachedStore = profileStore.loadContract(rec.exch_seg, rec.token, VP_CONFIG_KEY);
    const ist = getIstParts();
    if (cachedStore && cachedStore.contract.tickSize === rec.tickSize) {
      const prior = Object.values(cachedStore.sessions)
        .filter((s) => s.date < ist.istDay)
        .sort((a, b) => a.date.localeCompare(b.date))
        .map((s) => ({ date: s.date, bars: s.bars }));
      if (prior.length > 0) {
        this.contractStore = cachedStore;
        this.priorSessions = prior;
        const vpConfig = this.buildVpConfig();
        const cachedScan = computeNakedPocs({
          symbol: rec.symbol,
          allSessions: prior,
          lookbackSessions: FROZEN_VP_SETTINGS.lookbackSessions,
          confluenceTolerancePct: FROZEN_VP_SETTINGS.confluenceTolerancePct,
          vpConfig,
        });
        this.scan = cachedScan;
        const cachedToday = cachedStore.sessions[ist.istDay];
        if (cachedToday?.finalized && cachedToday.bars.length > 0) {
          this.todayBars = cachedToday.bars;
          this.todayBarsCount = cachedToday.bars.length;
        }
        if (cachedScan.latestSessionClose > 0) {
          this.liveLtp = cachedScan.latestSessionClose;
        }
        this.updateCacheStatsFromStore(cachedStore, 0);
        this.health = 'READY_IDLE';
        this.emit('scan_ready', { instrument: rec, scan: cachedScan });
      }
    }

    this.emitUpdate();

    // Fetch/reconcile full 1m intraday candles in the background so switching NEVER stalls the UI
    void (async () => {
      if (this.inFlight) {
        await this.inFlight.catch(() => {});
      }
      if (myGen === this.switchGeneration) {
        await this.runOnceSafe('contract_switch');
      }
    })();

    return this.getSnapshot();
  }

  async forceSyncNow(): Promise<LiveEngineSnapshot> {
    this.nextSyncAtMs = null;
    await this.runOnceSafe('manual_sync');
    return this.getSnapshot();
  }

  private async runOnceSafe(reason: string): Promise<void> {
    if (this.inFlight) {
      return this.inFlight;
    }
    this.inFlight = this.executeSync(reason).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private buildVpConfig(): VolumeProfileConfig {
    const tickSize = this.instrument && this.instrument.tickSize > 0 ? this.instrument.tickSize : 0.05;
    return {
      rowsLayout: FROZEN_VP_SETTINGS.rowsLayout,
      rowSize: FROZEN_VP_SETTINGS.rowSize,
      valueAreaPct: FROZEN_VP_SETTINGS.valueAreaPct,
      vaExpansion: FROZEN_VP_SETTINGS.vaExpansion,
      pocTieBreak: FROZEN_VP_SETTINGS.pocTieBreak,
      tickSize,
      snapToTick: FROZEN_VP_SETTINGS.snapToTick,
    };
  }

  private computeNextLiveDelayMs(): number {
    const ist = getIstParts();
    const secToNext = 60 - ist.second + 4;
    return Math.max(10_000, secToNext * 1000);
  }

  private updateCacheStatsFromStore(store: ContractStoreFile, fetchedSessionsThisBoot: number) {
    const summary = profileStore.summarize(store);
    this.cacheStats = {
      cachedSessionsCount: summary.finalizedSessionsCount,
      fetchedSessionsThisBoot,
      checkedHolidayCount: summary.checkedHolidayCount,
      lastSavedAtIso: summary.lastSavedAtIso,
      storeFile: summary.storeFile,
    };
  }

  private persistStore(store: ContractStoreFile, scan: NakedPocScanResult | null, fetchedSessionsThisBoot: number) {
    if (scan) {
      store.lastNakedPocState = {
        updatedAtIso: new Date().toISOString(),
        latestSessionDate: scan.latestSessionDate,
        activeCount: scan.activeNakedPocs.length,
        mitigatedCount: scan.mitigatedPocs.length,
      };
    }
    profileStore.saveContract(store);
    this.updateCacheStatsFromStore(store, fetchedSessionsThisBoot);
  }

  private async executeSync(reason: string): Promise<void> {
    const ist = getIstParts();
    const phase = computeMarketPhase(ist);

    try {
      await scripMaster.ensureLoaded(false);

      // Compute UTC start of current IST day for automatic expiry rollover detection
      const [iy, im, id] = ist.istDay.split('-').map(Number);
      const todayUtcMs = Date.UTC(iy, im - 1, id);

      // Check if existing instrument expired and must auto-roll to next active futures contract
      if (this.instrument && this.instrument.expirySortKey < todayUtcMs) {
        const rolled = scripMaster.getNearestActiveFuture(this.preferredName, this.preferredExchange, ist.istDay);
        if (rolled && rolled.token !== this.instrument.token) {
          const oldSymbol = this.instrument.symbol;
          angelWs.disconnect('PAUSED_CLOSED');
          this.instrument = rolled;
          this.preferredToken = rolled.token;
          this.contractStore = null;
          this.priorSessions = [];
          this.todayBars = [];
          this.baselineLoadedForDay = null;
          this.baselineMeta = null;
          this.scan = null;
          this.health = 'BOOTING';
          this.postCloseReconciledDay = null;
          this.resetLiveTickState(ist.istDay);
          try {
            profileStore.saveEngineState({
              preferredExchange: rolled.exch_seg,
              preferredName: rolled.name,
              lastSymbol: rolled.symbol,
              lastToken: rolled.token,
            });
          } catch {
            // non-fatal
          }
          this.pushEvent('info', `Auto-rolled expired contract ${oldSymbol} → ${rolled.symbol} (no cross-expiry mixing).`);
        }
      }

      if (!this.instrument) {
        // Prefer saved exact token if still active, else pick nearest active expiry automatically
        const savedRec = this.preferredToken
          ? scripMaster.getByExchangeToken(this.preferredExchange, this.preferredToken)
          : null;
        const found =
          (savedRec && savedRec.category === 'FUT' && savedRec.expirySortKey >= todayUtcMs ? savedRec : null) ||
          scripMaster.getNearestActiveFuture(this.preferredName, this.preferredExchange, ist.istDay) ||
          scripMaster.search(this.preferredName, `${this.preferredExchange}_FUT`, 1)[0];

        if (!found) {
          throw new Error(`No active ${this.preferredExchange} Futures contract found for ${this.preferredName}.`);
        }
        this.instrument = found;
        this.preferredToken = found.token;
        try {
          profileStore.saveEngineState({
            preferredExchange: found.exch_seg,
            preferredName: found.name,
            lastSymbol: found.symbol,
            lastToken: found.token,
          });
        } catch {
          // non-fatal
        }
        this.pushEvent('info', `Resolved active futures contract ${found.symbol} (token ${found.token}, tick ₹${found.tickSize.toFixed(2)}).`);
      }

      if (!angelClient.getStatus().configured) {
        this.health = 'CREDENTIALS_MISSING';
        this.lastError = 'Angel One SmartAPI secrets are not configured.';
        this.scheduleNextSync(20_000);
        this.emitUpdate();
        return;
      }

      const inst = this.instrument;
      const vpConfig = this.buildVpConfig();
      const needBaseline =
        reason === 'daily_baseline' ||
        reason === 'contract_switch' ||
        reason === 'startup' ||
        this.baselineLoadedForDay !== ist.istDay ||
        this.priorSessions.length === 0 ||
        !this.contractStore;

      if (needBaseline) {
        if (this.tickStateDay !== ist.istDay) {
          this.resetLiveTickState(ist.istDay);
        }

        const fromDate = shiftCalendarDate(
          ist.istDay,
          -Math.max(55, Math.ceil(FROZEN_VP_SETTINGS.lookbackSessions * 1.9)),
        );

        // 1. Load persistent disk cache first so we do NOT re-fetch or re-calculate finalized days
        let store = profileStore.loadContract(inst.exch_seg, inst.token, VP_CONFIG_KEY);
        if (store && store.contract.tickSize !== inst.tickSize) {
          this.pushEvent('warn', `Exchange tick size changed for ${inst.symbol}; refreshing stored profiles.`);
          store = null;
        }
        const loadedFromDisk = Boolean(store);
        if (!store) {
          store = {
            version: 1,
            configKey: VP_CONFIG_KEY,
            contract: {
              exch_seg: inst.exch_seg,
              token: inst.token,
              symbol: inst.symbol,
              tickSize: inst.tickSize,
              lotsize: inst.lotsize,
              expiry: inst.expiry,
            },
            sessions: {},
            checkedHolidayDates: [],
            lastNakedPocState: null,
            updatedAtIso: new Date().toISOString(),
          };
        }

        const knownDates = new Set<string>([
          ...Object.keys(store.sessions),
          ...store.checkedHolidayDates,
        ]);

        // 1b. Hydrate cached disk sessions IMMEDIATELY so Chart & VP stay live even if Angel One REST times out
        this.contractStore = store;
        this.priorSessions = Object.values(store.sessions)
          .filter((s) => s.date < ist.istDay)
          .sort((a, b) => a.date.localeCompare(b.date))
          .map((s) => ({ date: s.date, bars: s.bars }));
        this.updateCacheStatsFromStore(store, 0);

        if (this.priorSessions.length > 0 && !this.scan) {
          const cachedScan = computeNakedPocs({
            symbol: inst.symbol,
            allSessions: this.priorSessions,
            lookbackSessions: FROZEN_VP_SETTINGS.lookbackSessions,
            confluenceTolerancePct: FROZEN_VP_SETTINGS.confluenceTolerancePct,
            vpConfig,
          });
          this.scan = cachedScan;
          const cachedToday = store.sessions[ist.istDay];
          if (cachedToday?.finalized && cachedToday.bars.length > 0) {
            this.todayBars = cachedToday.bars;
            this.todayBarsCount = cachedToday.bars.length;
          }
          if (cachedScan.latestSessionClose > 0) {
            this.liveLtp = cachedScan.latestSessionClose;
          }
          this.health = 'READY_IDLE';
          this.emit('scan_ready', { instrument: inst, scan: cachedScan });
          this.emitUpdate();
        }

        const missingRanges = profileStore.computeMissingPastDateRanges(
          fromDate,
          ist.istDay,
          knownDates,
          ist.istDay,
        );

        let totalChunks = 0;
        let totalRawBars = 0;
        let totalDroppedInvalid = 0;
        let totalDroppedDuplicate = 0;
        let fetchedSessionsThisBoot = 0;
        let storeDirty = false;
        let remoteGapError: string | null = null;

        // 2. Fetch ONLY missing past date gaps from Angel One REST (non-fatal if cached sessions already exist)
        try {
          for (const range of missingRanges) {
            const rangeData = await angelClient.fetchOneMinuteCandlesRange({
              exchange: inst.exch_seg as 'NFO' | 'BFO',
              symboltoken: inst.token,
              fromDate: range.from,
              toDate: range.to,
              fromTime: FROZEN_VP_SETTINGS.fromTime,
              toTime: FROZEN_VP_SETTINGS.toTime,
            });
            totalChunks += rangeData.chunkCount;
            totalRawBars += rangeData.totalRawBars;
            totalDroppedInvalid += rangeData.droppedInvalidCount;
            totalDroppedDuplicate += rangeData.droppedDuplicateCount;

            const returnedDates = new Set<string>();
            for (const s of rangeData.sessions) {
              if (s.date >= ist.istDay || s.bars.length === 0) continue;
              returnedDates.add(s.date);
              if (!store.sessions[s.date]) {
                const profile = computeVolumeProfile(s.bars, vpConfig);
                const rec: StoredSessionRecord = {
                  date: s.date,
                  bars: s.bars,
                  summary: profile.summary,
                  bins: profile.bins,
                  finalized: true,
                  savedAtIso: new Date().toISOString(),
                };
                store.sessions[s.date] = rec;
                fetchedSessionsThisBoot++;
                storeDirty = true;
              }
            }

            // Mark verified past empty dates (weekends/holidays) so restarts never re-query them
            let d = range.from;
            while (d <= range.to && d < ist.istDay) {
              if (!returnedDates.has(d)) {
                store.checkedHolidayDates.push(d);
                storeDirty = true;
              }
              d = shiftCalendarDate(d, 1);
            }
          }
        } catch (gapErr) {
          if (this.priorSessions.length === 0) {
            throw gapErr;
          }
          remoteGapError =
            gapErr instanceof Error ? gapErr.message : 'Angel One historical fetch timed out.';
        }

        // 3. Seed today's session via 1 lightweight REST call during LIVE or unfinalized POST_CLOSE
        let todayBars: CandleBar[] = [];
        const todayAlreadyFinalized = Boolean(store.sessions[ist.istDay]?.finalized);
        if (!remoteGapError && (phase === 'LIVE' || (phase === 'POST_CLOSE' && !todayAlreadyFinalized))) {
          const todayData = await angelClient.fetchOneMinuteCandles({
            exchange: inst.exch_seg as 'NFO' | 'BFO',
            symboltoken: inst.token,
            date: ist.istDay,
            fromTime: FROZEN_VP_SETTINGS.fromTime,
            toTime: FROZEN_VP_SETTINGS.toTime,
          });
          totalChunks += 1;
          totalRawBars += todayData.quality.rawCount;
          totalDroppedInvalid += todayData.quality.droppedInvalidCount;
          totalDroppedDuplicate += todayData.quality.droppedDuplicateCount;
          todayBars = todayData.bars;
          this.todayMissingMinutes = todayData.quality.missingMinutes.filter((m) => m !== '15:45');

          // Only lock & finalize today on startup if past the 15:47 IST settling window
          if (phase === 'POST_CLOSE' && ist.minuteOfDay >= 15 * 60 + 47 && todayBars.length > 0) {
            const profile = computeVolumeProfile(todayBars, vpConfig);
            store.sessions[ist.istDay] = {
              date: ist.istDay,
              bars: todayBars,
              summary: profile.summary,
              bins: profile.bins,
              finalized: true,
              savedAtIso: new Date().toISOString(),
            };
            fetchedSessionsThisBoot++;
            this.postCloseReconciledDay = ist.istDay;
            storeDirty = true;
          }
        } else if (todayAlreadyFinalized) {
          todayBars = store.sessions[ist.istDay].bars;
          this.postCloseReconciledDay = ist.istDay;
        }

        this.contractStore = store;
        this.priorSessions = Object.values(store.sessions)
          .filter((s) => s.date < ist.istDay)
          .sort((a, b) => a.date.localeCompare(b.date))
          .map((s) => ({ date: s.date, bars: s.bars }));
        this.todayBars = todayBars;

        const combinedSessions =
          this.todayBars.length > 0
            ? [...this.priorSessions, { date: ist.istDay, bars: this.todayBars }]
            : [...this.priorSessions];

        if (combinedSessions.length === 0) {
          throw new Error(`No cached or Angel One trading sessions available for ${inst.symbol}.`);
        }

        if (remoteGapError) {
          this.consecutiveFailures++;
          this.lastError = null;
          this.health = phase === 'LIVE' ? 'DEGRADED' : 'READY_IDLE';
          const retryMs = phase === 'LIVE' ? 60_000 : 5 * 60_000;
          this.scheduleNextSync(retryMs);
          this.pushEvent(
            'warn',
            `Using ${this.priorSessions.length} cached sessions for ${inst.symbol} (remote sync timed out: ${remoteGapError}). Auto-retrying in ${Math.round(retryMs / 60_000)}m.`,
          );
          this.emitUpdate();
          return;
        }

        const scan = computeNakedPocs({
          symbol: inst.symbol,
          allSessions: combinedSessions,
          lookbackSessions: FROZEN_VP_SETTINGS.lookbackSessions,
          confluenceTolerancePct: FROZEN_VP_SETTINGS.confluenceTolerancePct,
          vpConfig,
        });

        this.scan = scan;
        this.baselineLoadedForDay = ist.istDay;
        this.todayBarsCount = this.todayBars.length;
        if (this.todayBars.length > 0) {
          this.liveLtp = this.todayBars[this.todayBars.length - 1].close;
        }

        // Persist store atomically whenever new finalized days, holidays, or naked POC summary changed
        if (storeDirty || !store.lastNakedPocState || store.lastNakedPocState.latestSessionDate !== scan.latestSessionDate) {
          this.persistStore(store, scan, fetchedSessionsThisBoot);
        } else {
          this.updateCacheStatsFromStore(store, fetchedSessionsThisBoot);
        }

        const totalValidBars = combinedSessions.reduce((acc, s) => acc + s.bars.length, 0);
        this.baselineMeta = {
          fromDate,
          toDate: ist.istDay,
          fromTime: FROZEN_VP_SETTINGS.fromTime,
          toTime: FROZEN_VP_SETTINGS.toTime,
          chunkCount: totalChunks,
          totalRawBars: totalRawBars > 0 ? totalRawBars : totalValidBars,
          totalValidBars,
          droppedInvalidCount: totalDroppedInvalid,
          droppedDuplicateCount: totalDroppedDuplicate,
          note:
            scan.priorSessionsCount < FROZEN_VP_SETTINGS.lookbackSessions
              ? `Contract ${inst.symbol} has ${scan.priorSessionsCount} prior active sessions in this lookback window.`
              : null,
        };

        this.lastSyncedAtIso = new Date().toISOString();
        this.lastSyncedIst = ist.istTime;
        this.consecutiveFailures = 0;
        this.lastError = null;
        this.zeroLiveBarsCount = 0;

        if (phase === 'POST_CLOSE') {
          this.health = 'READY_IDLE';
          this.scheduleNextSync(5 * 60_000);
        } else if (phase === 'LIVE') {
          this.health = this.todayBarsCount > 0 ? 'LIVE_SYNCED' : 'READY_IDLE';
          this.ensureWsStateForPhase(phase);
          this.scheduleNextSync(15_000);
        } else {
          this.health = 'READY_IDLE';
          this.scheduleNextSync(60_000);
        }

        const cacheLabel = loadedFromDisk
          ? fetchedSessionsThisBoot === 0
            ? `Loaded ${this.cacheStats.cachedSessionsCount} finalized sessions from persistent cache (0 historical fetches)`
            : `Loaded cache + fetched ${fetchedSessionsThisBoot} new finalized session(s)`
          : `Built & saved ${this.cacheStats.cachedSessionsCount} finalized sessions to persistent cache`;

        this.pushEvent(
          'info',
          `${cacheLabel} for ${inst.symbol} · ${scan.activeNakedPocs.length} active Naked POCs.`,
        );
        this.emit('scan_ready', { instrument: inst, scan });
        this.emitUpdate();
        return;
      }

      // Incremental single-day REST call (only on manual_sync, ws_reconnect_reconcile, post_close_reconcile, or rest_fallback_minute)
      const todayData = await angelClient.fetchOneMinuteCandles({
        exchange: inst.exch_seg as 'NFO' | 'BFO',
        symboltoken: inst.token,
        date: ist.istDay,
        fromTime: FROZEN_VP_SETTINGS.fromTime,
        toTime: FROZEN_VP_SETTINGS.toTime,
      });

      this.todayBars = todayData.bars;
      this.todayBarsCount = todayData.bars.length;
      this.todayMissingMinutes = todayData.quality.missingMinutes.filter((m) => m !== '15:45');
      this.lastCumulativeDayVol = null; // Re-anchor WS volume delta after authoritative REST sync
      this.wsVolDivisor = null;
      this.lastSyncedAtIso = new Date().toISOString();
      this.lastSyncedIst = ist.istTime;
      this.consecutiveFailures = 0;
      this.lastError = null;

      if (todayData.bars.length === 0) {
        if (phase === 'LIVE' && ist.minuteOfDay >= 9 * 60 + 18) {
          if (this.lastCheckedZeroMinute !== ist.minuteOfDay) {
            this.lastCheckedZeroMinute = ist.minuteOfDay;
            this.zeroLiveBarsCount++;
          }
          if (this.zeroLiveBarsCount >= 3) {
            this.health = 'HOLIDAY_OR_NO_DATA';
            angelWs.disconnect('PAUSED_CLOSED');
            this.pushEvent('warn', `No trades received on ${ist.istDay} after market open (likely holiday). Backing off to 10-minute checks.`);
            this.scheduleNextSync(10 * 60_000);
            this.emitUpdate();
            return;
          }
        }
        this.health = 'READY_IDLE';
        this.scheduleNextSync(this.computeNextLiveDelayMs());
        this.emitUpdate();
        return;
      }

      this.zeroLiveBarsCount = 0;
      this.liveLtp = todayData.bars[todayData.bars.length - 1].close;

      const scan = computeNakedPocs({
        symbol: inst.symbol,
        allSessions: [...this.priorSessions, { date: ist.istDay, bars: todayData.bars }],
        lookbackSessions: FROZEN_VP_SETTINGS.lookbackSessions,
        confluenceTolerancePct: FROZEN_VP_SETTINGS.confluenceTolerancePct,
        vpConfig,
      });
      this.scan = scan;

      if (reason === 'post_close_reconcile' || (phase === 'POST_CLOSE' && reason === 'manual_sync')) {
        angelWs.disconnect('PAUSED_CLOSED');
        const lastBarTime = todayData.bars[todayData.bars.length - 1]?.timeIst ?? '00:00';
        const settled = lastBarTime >= '15:44' || ist.minuteOfDay >= 15 * 60 + 50 || reason === 'manual_sync';

        if (!settled) {
          this.health = 'READY_IDLE';
          this.pushEvent(
            'info',
            `Waiting for final 15:44 bar before locking ${ist.istDay} (latest bar ${lastBarTime} IST). Retrying in 45s.`,
          );
          this.scheduleNextSync(45_000);
          this.emitUpdate();
          return;
        }

        if (this.contractStore) {
          const profile = computeVolumeProfile(todayData.bars, vpConfig);
          this.contractStore.sessions[ist.istDay] = {
            date: ist.istDay,
            bars: todayData.bars,
            summary: profile.summary,
            bins: profile.bins,
            finalized: true,
            savedAtIso: new Date().toISOString(),
          };
          this.persistStore(this.contractStore, scan, this.cacheStats.fetchedSessionsThisBoot + 1);
        }
        this.postCloseReconciledDay = ist.istDay;
        this.health = 'READY_IDLE';
        this.pushEvent(
          'info',
          `Post-close locked & saved ${ist.istDay} (${todayData.bars.length} bars through ${lastBarTime} · VAH ₹${scan.latestProfileSummary.vah.toFixed(2)} · POC ₹${scan.latestProfileSummary.poc.toFixed(2)} · VAL ₹${scan.latestProfileSummary.val.toFixed(2)}).`,
        );
        this.scheduleNextSync(5 * 60_000);
      } else {
        this.health = phase === 'LIVE' ? 'LIVE_SYNCED' : 'READY_IDLE';
        if (reason === 'ws_reconnect_reconcile') {
          this.pushEvent('info', `Gap reconciliation complete for ${ist.istDay} (${todayData.bars.length} official bars).`);
        } else if (reason === 'holiday_recheck') {
          this.pushEvent('info', `Live trading detected on ${ist.istDay} — resuming SmartWebSocket V2 stream.`);
          this.ensureWsStateForPhase(phase);
        }
        this.scheduleNextSync(this.computeNextLiveDelayMs());
      }
      this.emitUpdate();
    } catch (err) {
      this.consecutiveFailures++;
      const msg =
        err instanceof AngelApiError
          ? `${err.errorCode}: ${err.message}`
          : err instanceof Error
            ? err.message
            : 'Unexpected sync error.';
      this.lastError = msg;
      this.health = err instanceof AngelApiError && err.errorCode === 'CREDENTIALS_MISSING' ? 'CREDENTIALS_MISSING' : 'DEGRADED';
      const backoffSec = Math.min(60, 5 * 2 ** Math.min(this.consecutiveFailures - 1, 3));
      this.scheduleNextSync(backoffSec * 1000);
      this.pushEvent('error', `Sync failed (${msg}). Retrying in ${backoffSec}s.`);
      this.emitUpdate();
    }
  }
}

export const liveEngine = new LiveVolumeProfileEngine();
