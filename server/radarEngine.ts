import { EventEmitter } from 'node:events';
import { scripMaster, type InstrumentRecord } from './scripMaster.ts';
import { angelClient, type AngelExchange } from './angelClient.ts';
import { computeNakedPocs } from './nakedPoc.ts';
import { computeVolumeProfile } from './volumeProfile.ts';
import { profileStore, type StoredSessionRecord } from './profileStore.ts';
import { FROZEN_VP_SETTINGS } from './liveEngine.ts';
import { angelWs, type SmartWsTick, type WsConnectionState } from './angelWs.ts';
import {
  radarStore,
  type RadarIndexFile,
  type RadarSessionSummary,
  type RadarSessionsFile,
  type RadarStoredEntry,
} from './radarStore.ts';

export type RadarLevelKind = 'NPOC' | 'PD_VAH' | 'PD_POC' | 'PD_VAL' | 'CONFLUENCE';
export type RadarBucket = 'TOUCHING' | 'APPROACHING' | 'RADAR' | 'AWAY';
export type RadarIndexState = 'idle' | 'waiting_auth' | 'indexing' | 'ready' | 'paused' | 'error';

export interface RadarNearestLevel {
  id: string;
  kind: RadarLevelKind;
  label: string;
  price: number;
  distanceRs: number;
  distancePct: number;
  absDistancePct: number;
  direction: 'BELOW_PRICE' | 'ABOVE_PRICE' | 'AT_LEVEL';
  originDate?: string;
  sessionsAge?: number;
  gapCount?: number;
  confluenceCount?: number;
  zoneLow?: number;
  zoneHigh?: number;
  zoneLabels?: string[];
}

export interface RadarStockRow {
  exch_seg: string;
  token: string;
  symbol: string;
  name: string;
  expiry: string;
  refPrice: number;
  latestSessionDate: string;
  previousDayDate: string | null;
  isStale: boolean;
  isLiveTick: boolean;
  lastTickIst: string | null;
  moveFromPrevClosePct: number;
  approachTrend: 'TOWARD_LEVEL' | 'AWAY_FROM_LEVEL' | 'FLAT';
  bucket: RadarBucket;
  touchedToday: boolean;
  touchedLevelLabels: string[];
  nearestLevel: RadarNearestLevel | null;
  nearestNpoc: RadarNearestLevel | null;
  nearestConfluence: RadarNearestLevel | null;
  nearestPd: RadarNearestLevel | null;
  activeNpocCount: number;
  confluenceCount: number;
  priorSessionsCount: number;
}

export interface RadarProgress {
  state: RadarIndexState;
  universeCount: number;
  indexedCount: number;
  pendingCount: number;
  reusedFromCacheCount: number;
  errorsCount: number;
  currentSymbol: string | null;
  lastSavedSymbol: string | null;
  lastSavedAtIso: string | null;
  etaSec: number | null;
  lastCompletedAtIso: string | null;
  lastError: string | null;
}

export interface RadarSnapshot {
  version: number;
  istDay: string;
  istTime: string;
  marketOpen: boolean;
  wsState: WsConnectionState;
  subscribedTokensCount: number;
  totalTicksToday: number;
  expectedPrevDay: string;
  verifiedCount: number;
  staleCount: number;
  progress: RadarProgress;
  counts: {
    touching: number;
    approaching: number;
    radar: number;
    away: number;
    touchedToday: number;
    stale: number;
  };
  items: RadarStockRow[];
  updatedAtIso: string;
}

// Raw 30-session candle cache key (shared with liveEngine/profileStore — never invalidate raw bars unnecessarily)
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

// Radar index schema key (bump r-suffix to auto-invalidate stale pre-fix disk & Firestore backups)
const RADAR_CONFIG_KEY = `${VP_CONFIG_KEY}|r2`;

const TOUCHING_PCT = 0.05;
const APPROACHING_PCT = 0.35;
const RADAR_PCT = 0.75;
const CHECKPOINT_EVERY = 1;
const EMIT_THROTTLE_MS = 2_500;
const AVG_SEC_PER_STOCK_INDEX = 2.8;
const INTER_STOCK_DELAY_MS = 150;
const THROTTLE_COOLDOWN_MS = 5_000;
const MAX_THROTTLE_COOLDOWN_MS = 15_000;

const IST_OFFSET_MS = 330 * 60 * 1000; // Asia/Kolkata is fixed UTC+05:30 (no DST)
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

interface LiveTickOverlay {
  dayDate: string;
  ltp: number;
  prevLtp: number;
  dayHigh: number;
  dayLow: number;
  lastTickIst: string;
  touchedIds: Set<string>;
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
  const minuteOfDay = hour * 60 + minute;
  const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

  return {
    istDay,
    istTime,
    weekday,
    minuteOfDay,
    isWeekend,
    isLiveMarket: !isWeekend && minuteOfDay >= 9 * 60 + 15 && minuteOfDay <= 15 * 60 + 44,
    isPostCloseSettle: !isWeekend && minuteOfDay >= 15 * 60 + 47,
  };
}

function formatTickIst(epochMs: number): { date: string; hhmmss: string } {
  const ist = new Date(epochMs + IST_OFFSET_MS);
  return {
    date: `${ist.getUTCFullYear()}-${pad2(ist.getUTCMonth() + 1)}-${pad2(ist.getUTCDate())}`,
    hhmmss: `${pad2(ist.getUTCHours())}:${pad2(ist.getUTCMinutes())}:${pad2(ist.getUTCSeconds())}`,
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

const NSE_HOLIDAYS = new Set<string>([
  '2025-12-25',
  '2026-01-26',
  '2026-03-03',
  '2026-03-26',
  '2026-03-31',
  '2026-04-03',
  '2026-04-14',
  '2026-05-01',
  '2026-05-28',
  '2026-06-26',
  '2026-09-14',
  '2026-10-02',
  '2026-10-20',
  '2026-11-10',
  '2026-11-24',
  '2026-12-25',
]);

function isNonTradingDate(dateIso: string): boolean {
  const [y, m, d] = dateIso.split('-').map(Number);
  const day = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return day === 0 || day === 6 || NSE_HOLIDAYS.has(dateIso);
}

function previousTradingDate(dateIso: string): string {
  let cursor = shiftCalendarDate(dateIso, -1);
  while (isNonTradingDate(cursor)) {
    cursor = shiftCalendarDate(cursor, -1);
  }
  return cursor;
}

function buildLevelCandidate(
  refPrice: number,
  level: {
    id: string;
    kind: RadarLevelKind;
    label: string;
    price: number;
    originDate?: string;
    sessionsAge?: number;
    gapCount?: number;
    confluenceCount?: number;
    zoneLow?: number;
    zoneHigh?: number;
    zoneLabels?: string[];
  },
): RadarNearestLevel {
  const distanceRs = level.price - refPrice;
  const distancePct = refPrice > 0 ? (distanceRs / refPrice) * 100 : 0;
  const absDistancePct = Math.abs(distancePct);
  const direction =
    absDistancePct <= 0.01 ? 'AT_LEVEL' : distanceRs > 0 ? 'ABOVE_PRICE' : 'BELOW_PRICE';

  return {
    ...level,
    distanceRs,
    distancePct,
    absDistancePct,
    direction,
  };
}

function pickNearest(list: RadarNearestLevel[]): RadarNearestLevel | null {
  if (list.length === 0) return null;
  let best = list[0];
  for (let i = 1; i < list.length; i++) {
    if (list[i].absDistancePct < best.absDistancePct) {
      best = list[i];
    }
  }
  return best;
}

class FuturesProximityRadarEngine extends EventEmitter {
  private started = false;
  private schedulerTimer: NodeJS.Timeout | null = null;
  private emitTimer: NodeJS.Timeout | null = null;
  private lastEmitAtMs = 0;
  private wsListenersBound = false;

  private indexFile: RadarIndexFile = {
    version: 1,
    configKey: RADAR_CONFIG_KEY,
    entries: {},
    updatedAtIso: new Date().toISOString(),
  };

  private universe: InstrumentRecord[] = [];
  private liveTicks = new Map<string, LiveTickOverlay>();
  private tickDay: string | null = null;
  private totalTicksToday = 0;
  private wsState: WsConnectionState = 'PAUSED_CLOSED';

  private indexLoaded = false;
  private indexingActive = false;
  private pausedByUser = false;
  private stopRequested = false;
  private version = 0;
  private postCloseRefreshedDay: string | null = null;
  private lastBootIstDay: string | null = null;
  private observedDay: string | null = null;
  private observedLatestByToken = new Map<string, string>();
  private postCloseCheckedTokens = new Map<string, string>(); // token -> istDay when fetched post-close (>=15:47 IST)
  private backfillActive = false;
  private backfillCooldownUntilMs = 0;
  private sessionsFile: RadarSessionsFile = {
    version: 1,
    configKey: VP_CONFIG_KEY,
    byToken: {},
    updatedAtIso: new Date().toISOString(),
  };
  private sessionsDirty = false;

  private progress: RadarProgress = {
    state: 'idle',
    universeCount: 0,
    indexedCount: 0,
    pendingCount: 0,
    reusedFromCacheCount: 0,
    errorsCount: 0,
    currentSymbol: null,
    lastSavedSymbol: null,
    lastSavedAtIso: null,
    etaSec: null,
    lastCompletedAtIso: null,
    lastError: null,
  };

  private bindWsListeners() {
    if (this.wsListenersBound) return;
    this.wsListenersBound = true;
    this.wsState = angelWs.getState();

    angelWs.on('status', (state: WsConnectionState) => {
      this.wsState = state;
      this.scheduleEmit();
    });

    angelWs.on('tick', (tick: SmartWsTick) => {
      this.handleTick(tick);
    });
  }

  private dedupeEntriesByName(): number {
    const activeTokens = new Set(this.universe.map((r) => r.token));
    const bestByName = new Map<string, RadarStoredEntry>();
    let removed = 0;

    for (const entry of Object.values(this.indexFile.entries)) {
      const key = String(entry.name || entry.symbol || '').trim().toUpperCase();
      if (!key) continue;
      const prev = bestByName.get(key);
      if (!prev) {
        bestByName.set(key, entry);
        continue;
      }

      const curInUniv = activeTokens.has(entry.token);
      const prevInUniv = activeTokens.has(prev.token);
      let keepCurrent = false;
      if (curInUniv !== prevInUniv) {
        keepCurrent = curInUniv;
      } else if (entry.latestSessionDate !== prev.latestSessionDate) {
        keepCurrent = String(entry.latestSessionDate || '') > String(prev.latestSessionDate || '');
      } else if (entry.previousDayDate !== prev.previousDayDate) {
        keepCurrent = String(entry.previousDayDate || '') > String(prev.previousDayDate || '');
      } else {
        keepCurrent = String(entry.savedAtIso || '') > String(prev.savedAtIso || '');
      }

      if (keepCurrent) {
        delete this.indexFile.entries[prev.token];
        bestByName.set(key, entry);
      } else {
        delete this.indexFile.entries[entry.token];
      }
      removed++;
    }
    return removed;
  }

  private syncProgressCounts() {
    const total = Object.keys(this.indexFile.entries).length;
    this.progress.indexedCount = total;
    if (this.universe.length > 0) {
      this.progress.universeCount = this.universe.length;
      this.progress.pendingCount = Math.max(0, this.universe.length - total);
    } else {
      this.progress.universeCount = total;
      this.progress.pendingCount = 0;
    }
  }

  private ensureIndexLoaded() {
    if (this.indexLoaded) return;
    this.indexFile = radarStore.load(RADAR_CONFIG_KEY);
    this.sessionsFile = radarStore.loadSessions(VP_CONFIG_KEY);
    this.indexLoaded = true;
    const removed = this.dedupeEntriesByName();
    if (removed > 0) {
      try {
        radarStore.save(this.indexFile);
      } catch {
        // non-fatal
      }
    }
    this.syncProgressCounts();
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.bindWsListeners();

    this.ensureIndexLoaded();

    // Give liveEngine a gentle head start so Overview renders instantaneously on boot
    setTimeout(() => {
      if (this.started) {
        void this.bootstrapAndRun(false);
      }
    }, 3_500);

    // Check daily post-close refresh & universe updates every 30s
    this.schedulerTimer = setInterval(() => {
      this.onTickSchedule();
    }, 30_000);
  }

  stop() {
    this.stopRequested = true;
    this.started = false;
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    if (this.indexLoaded) {
      try {
        radarStore.save(this.indexFile);
        if (this.sessionsDirty) {
          radarStore.saveSessions(this.sessionsFile);
          this.sessionsDirty = false;
        }
      } catch {
        // ignore teardown save error
      }
    }
  }

  handleAction(action: 'start' | 'pause' | 'rebuild'): RadarSnapshot {
    if (action === 'pause') {
      this.pausedByUser = true;
      this.stopRequested = true;
      if (this.indexingActive) {
        this.progress.state = 'paused';
      }
      this.flushEmit();
      return this.getSnapshot();
    }

    if (action === 'start') {
      this.pausedByUser = false;
      this.stopRequested = false;
      if (!this.indexingActive) {
        void this.bootstrapAndRun(false);
      }
      return this.getSnapshot();
    }

    if (action === 'rebuild') {
      this.pausedByUser = false;
      this.stopRequested = false;
      void this.bootstrapAndRun(true);
      return this.getSnapshot();
    }

    return this.getSnapshot();
  }

  private onTickSchedule() {
    if (this.pausedByUser || this.indexingActive) return;
    const ist = getIstParts();

    if (!angelClient.getStatus().configured) {
      return;
    }

    // Automatic midnight/day rollover: reload universe, prune expired contracts, update expectedPrevDay
    if (this.lastBootIstDay !== null && this.lastBootIstDay !== ist.istDay) {
      this.lastBootIstDay = ist.istDay;
      this.liveTicks.clear();
      this.totalTicksToday = 0;
      this.tickDay = ist.istDay;
      this.observedDay = ist.istDay;
      this.observedLatestByToken.clear();
      this.postCloseCheckedTokens.clear();
      void this.bootstrapAndRun(false);
      return;
    }

    // Daily automatic post-close radar refresh (once after 15:47 IST on weekdays)
    if (ist.isPostCloseSettle && this.postCloseRefreshedDay !== ist.istDay) {
      this.postCloseRefreshedDay = ist.istDay;
      void this.bootstrapAndRun(false);
      return;
    }

    // Retry if previous run had unindexed symbols
    if (this.progress.pendingCount > 0 && !ist.isLiveMarket) {
      void this.bootstrapAndRun(false);
      return;
    }

    // Automatically backfill missing 1-minute candle caches across all 210 stocks
    if (
      this.progress.pendingCount === 0 &&
      !this.backfillActive &&
      Date.now() >= this.backfillCooldownUntilMs
    ) {
      void this.backfillMissingFullCandles();
    }
  }

  private handleTick(tick: SmartWsTick) {
    const entry = this.indexFile.entries[tick.token];
    if (!entry) return;

    const ist = getIstParts();
    if (this.tickDay !== ist.istDay) {
      this.tickDay = ist.istDay;
      this.liveTicks.clear();
      this.totalTicksToday = 0;
    }

    const tickTime = formatTickIst(tick.exchangeTimestampMs);
    if (tickTime.date !== ist.istDay) return;

    this.totalTicksToday++;
    let ov = this.liveTicks.get(tick.token);
    if (!ov || ov.dayDate !== ist.istDay) {
      ov = {
        dayDate: ist.istDay,
        ltp: tick.ltp,
        prevLtp: entry.latestClose,
        dayHigh: tick.ltp,
        dayLow: tick.ltp,
        lastTickIst: tickTime.hhmmss,
        touchedIds: new Set<string>(),
      };
      this.liveTicks.set(tick.token, ov);
    } else {
      if (tick.ltp !== ov.ltp) {
        ov.prevLtp = ov.ltp;
        ov.ltp = tick.ltp;
      }
      if (tick.ltp > ov.dayHigh) ov.dayHigh = tick.ltp;
      if (tick.ltp < ov.dayLow) ov.dayLow = tick.ltp;
      ov.lastTickIst = tickTime.hhmmss;
    }

    // Strict wick-based live touch detection across active nPOCs & PD levels
    for (const p of entry.activeNakedPocs) {
      if (ov.dayLow <= p.poc && p.poc <= ov.dayHigh) {
        ov.touchedIds.add(p.id);
      }
    }
    if (entry.previousDayPoc !== null && ov.dayLow <= entry.previousDayPoc && entry.previousDayPoc <= ov.dayHigh) {
      ov.touchedIds.add('PD_POC');
    }
    if (entry.previousDayVah !== null && ov.dayLow <= entry.previousDayVah && entry.previousDayVah <= ov.dayHigh) {
      ov.touchedIds.add('PD_VAH');
    }
    if (entry.previousDayVal !== null && ov.dayLow <= entry.previousDayVal && entry.previousDayVal <= ov.dayHigh) {
      ov.touchedIds.add('PD_VAL');
    }

    this.scheduleEmit();
  }

  private scheduleEmit() {
    if (this.emitTimer) return;
    const elapsed = Date.now() - this.lastEmitAtMs;
    const delay = elapsed >= EMIT_THROTTLE_MS ? 120 : EMIT_THROTTLE_MS - elapsed;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.flushEmit();
    }, delay);
  }

  private flushEmit() {
    this.lastEmitAtMs = Date.now();
    this.version++;
    this.emit('update', this.getSnapshot());
  }

  private syncWebSocketUniverse() {
    if (this.universe.length > 0) {
      const targets = this.universe.map((r) => ({
        exchange: r.exch_seg as AngelExchange,
        token: r.token,
        symbol: r.symbol,
      }));
      angelWs.setAdditionalTargets(targets);
      return;
    }
    const cachedEntries = Object.values(this.indexFile.entries);
    if (cachedEntries.length === 0) return;
    angelWs.setAdditionalTargets(
      cachedEntries.map((r) => ({
        exchange: r.exch_seg as AngelExchange,
        token: r.token,
        symbol: r.symbol,
      })),
    );
  }

  private recordObservedLatestDate(token: string, istDay: string, latestDate: string) {
    if (!token || !latestDate) return;
    if (this.observedDay !== istDay) {
      this.observedDay = istDay;
      this.observedLatestByToken.clear();
      this.postCloseCheckedTokens.clear();
    }
    this.observedLatestByToken.set(token, latestDate);
  }

  private getExpectedLatestSessionDate(ist: ReturnType<typeof getIstParts>): string {
    const calendarExpected =
      ist.isPostCloseSettle && !NSE_HOLIDAYS.has(ist.istDay)
        ? ist.istDay
        : previousTradingDate(ist.istDay);

    // Exchange holiday consensus guard (for any unannounced/future NSE holidays):
    // If >= 5 DISTINCT tokens freshly fetched today report the same latest completed session < calendarExpected,
    // treat that session as the real latest completed trading day across the universe.
    if (this.observedDay === ist.istDay && this.observedLatestByToken.size > 0) {
      const counts = new Map<string, number>();
      for (const dt of this.observedLatestByToken.values()) {
        counts.set(dt, (counts.get(dt) || 0) + 1);
      }
      const calCount = counts.get(calendarExpected) || 0;
      if (calCount === 0) {
        let bestDate = '';
        let bestCount = 0;
        for (const [dt, cnt] of counts.entries()) {
          if (dt < calendarExpected && (cnt > bestCount || (cnt === bestCount && dt > bestDate))) {
            bestDate = dt;
            bestCount = cnt;
          }
        }
        if (bestCount >= 5 && bestDate) {
          return bestDate;
        }
      }
    }

    return calendarExpected;
  }

  private getExpectedPrevDay(ist: ReturnType<typeof getIstParts>): string {
    const expectedLatest = this.getExpectedLatestSessionDate(ist);
    return ist.isPostCloseSettle && expectedLatest === ist.istDay
      ? previousTradingDate(expectedLatest)
      : expectedLatest;
  }

  private isEntryVerified(
    entry: RadarStoredEntry,
    ist: ReturnType<typeof getIstParts>,
    expectedLatest: string,
  ): boolean {
    if (entry.configKey !== RADAR_CONFIG_KEY) return false;

    if (ist.isPostCloseSettle) {
      if (entry.latestSessionDate && entry.latestSessionDate >= expectedLatest) {
        return true;
      }
      // Holiday safety: only accept an earlier session if THIS token was actually queried against toDate=today after 15:47 IST
      return this.postCloseCheckedTokens.get(entry.token) === ist.istDay;
    }

    if (entry.previousDayDate && entry.previousDayDate >= expectedLatest) {
      return true;
    }
    // Holiday safety: avoid infinite refetch if yesterday was an exchange holiday before consensus reaches 5
    return entry.indexedForDay === ist.istDay && Boolean(entry.previousDayDate && entry.previousDayDate === entry.latestSessionDate);
  }

  private isEntryFresh(entry: RadarStoredEntry | undefined, inst: InstrumentRecord, ist: ReturnType<typeof getIstParts>): boolean {
    if (!entry) return false;
    if (entry.token !== inst.token || entry.configKey !== RADAR_CONFIG_KEY) return false;
    if (entry.tickSize !== inst.tickSize) return false;
    return this.isEntryVerified(entry, ist, this.getExpectedLatestSessionDate(ist));
  }

  private buildConfluenceFromMembers(
    activeNakedPocs: Array<{ originDate: string; poc: number }>,
    prevDate: string | null,
    prevVah: number | null,
    prevVal: number | null,
    tolerancePct: number,
  ): RadarStoredEntry['confluenceZones'] {
    const members: Array<{ originDate: string; price: number; label: string }> = [];
    for (const p of activeNakedPocs) {
      members.push({
        originDate: p.originDate,
        price: p.poc,
        label: `nPOC (${p.originDate})`,
      });
    }
    if (prevDate && prevVah !== null) {
      members.push({ originDate: prevDate, price: prevVah, label: `PD-VAH (${prevDate})` });
    }
    if (prevDate && prevVal !== null) {
      members.push({ originDate: prevDate, price: prevVal, label: `PD-VAL (${prevDate})` });
    }
    if (members.length < 2) return [];

    members.sort((a, b) => a.price - b.price);
    const zones: RadarStoredEntry['confluenceZones'] = [];
    let cluster = [members[0]];

    const flushCluster = () => {
      if (cluster.length < 2) return;
      const low = cluster[0].price;
      const high = cluster[cluster.length - 1].price;
      const center = (low + high) / 2;
      const widthPct = center > 0 ? ((high - low) / center) * 100 : 0;
      zones.push({
        id: `zone:${low.toFixed(2)}:${high.toFixed(2)}:${cluster.length}`,
        low,
        high,
        center,
        widthPct,
        memberCount: cluster.length,
        labels: cluster.map((m) => m.label),
      });
    };

    for (let i = 1; i < members.length; i++) {
      const prev = cluster[cluster.length - 1];
      const curr = members[i];
      const pctDiff = prev.price > 0 ? ((curr.price - prev.price) / prev.price) * 100 : 999;
      if (pctDiff <= tolerancePct) {
        cluster.push(curr);
      } else {
        flushCluster();
        cluster = [curr];
      }
    }
    flushCluster();
    return zones;
  }

  private buildRadarEntryFromScan(
    inst: InstrumentRecord,
    scan: ReturnType<typeof computeNakedPocs>,
    istDay: string,
    savedAtIso: string,
  ): RadarStoredEntry {
    // CRITICAL: When scan.allSessions ends on the last completed trading day (scan.latestSessionDate < istDay),
    // computeNakedPocs() sets scan.previousDay* to TWO trading days ago. Promote scan.latestSessionDate's row
    // so Radar PD-VAH / PD-POC / PD-VAL and Confluence Zones always represent yesterday's actual completed session.
    const latestIsPriorDay = scan.latestSessionDate < istDay;
    const latestRow = scan.sessions.find((s) => s.date === scan.latestSessionDate) ?? scan.sessions[0];
    const useLatestAsPrevDay = latestIsPriorDay && Boolean(latestRow);

    const previousDayDate = useLatestAsPrevDay ? latestRow!.date : scan.previousDayDate;
    const previousDayVah = useLatestAsPrevDay ? latestRow!.vah : scan.previousDayVah;
    const previousDayPoc = useLatestAsPrevDay ? latestRow!.poc : scan.previousDayPoc;
    const previousDayVal = useLatestAsPrevDay ? latestRow!.val : scan.previousDayVal;

    const confluenceZones = useLatestAsPrevDay
      ? this.buildConfluenceFromMembers(
          scan.activeNakedPocs,
          previousDayDate,
          previousDayVah,
          previousDayVal,
          scan.confluenceTolerancePct,
        )
      : scan.confluenceZones.map((z) => ({
          id: z.id,
          low: z.low,
          high: z.high,
          center: z.center,
          widthPct: z.widthPct,
          memberCount: z.memberCount,
          labels: z.members.map((m) => m.label),
        }));

    this.recordObservedLatestDate(inst.token, istDay, scan.latestSessionDate);

    return {
      exch_seg: inst.exch_seg,
      token: inst.token,
      symbol: inst.symbol,
      name: inst.name,
      expiry: inst.expiry,
      tickSize: inst.tickSize > 0 ? inst.tickSize : 0.05,
      lotsize: inst.lotsize,
      configKey: RADAR_CONFIG_KEY,
      indexedForDay: istDay,
      latestSessionDate: scan.latestSessionDate,
      latestClose: scan.latestSessionClose,
      latestHigh: scan.latestSessionHigh,
      latestLow: scan.latestSessionLow,
      priorSessionsCount: scan.priorSessionsCount,
      previousDayDate,
      previousDayVah,
      previousDayPoc,
      previousDayVal,
      activeNakedPocs: scan.activeNakedPocs.map((p) => ({
        id: p.id,
        originDate: p.originDate,
        poc: p.poc,
        sessionsAge: p.sessionsAge,
        gapCount: p.gapThroughEvents.length,
      })),
      confluenceZones,
      savedAtIso,
    };
  }

  private storeTokenSessionsFromFullScan(
    inst: InstrumentRecord,
    sessions: Array<{ date: string; bars: import('./angelClient.ts').CandleBar[] }>,
    scan: ReturnType<typeof computeNakedPocs>,
    istDay: string,
  ): void {
    const ist = getIstParts();
    const allowToday = ist.isPostCloseSettle;
    const barsByDate = new Map<string, import('./angelClient.ts').CandleBar[]>();
    for (const s of sessions) {
      if (s.bars.length > 0) {
        barsByDate.set(s.date, s.bars);
      }
    }

    const mergedMap = new Map<string, RadarSessionSummary>();
    const existing = this.sessionsFile.byToken[inst.token];
    const tickSize = inst.tickSize > 0 ? inst.tickSize : 0.05;
    if (existing && existing.configKey === VP_CONFIG_KEY && existing.tickSize === tickSize) {
      for (const s of existing.sessions) {
        if (allowToday ? s.date <= istDay : s.date < istDay) {
          mergedMap.set(s.date, s);
        }
      }
    }

    for (const row of scan.sessions) {
      if (!(allowToday ? row.date <= istDay : row.date < istDay)) continue;
      const bars = barsByDate.get(row.date);
      if (!bars || bars.length === 0) continue;
      mergedMap.set(row.date, {
        date: row.date,
        open: bars[0].open,
        high: row.profileHigh,
        low: row.profileLow,
        close: bars[bars.length - 1].close,
        vah: row.vah,
        poc: row.poc,
        val: row.val,
      });
    }

    const mergedList = Array.from(mergedMap.values())
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-35);

    if (mergedList.length === 0) return;

    this.sessionsFile.byToken[inst.token] = {
      token: inst.token,
      symbol: inst.symbol,
      tickSize,
      configKey: VP_CONFIG_KEY,
      sessions: mergedList,
      updatedAtIso: new Date().toISOString(),
    };
    this.sessionsDirty = true;
  }

  private buildRadarEntryFromSummaries(
    inst: InstrumentRecord,
    summaries: RadarSessionSummary[],
    istDay: string,
    savedAtIso: string,
  ): RadarStoredEntry {
    const sorted = [...summaries].sort((a, b) => a.date.localeCompare(b.date));
    const sliceCount = Math.max(1, Math.min(FROZEN_VP_SETTINGS.lookbackSessions + 1, sorted.length));
    const windowSummaries = sorted.slice(sorted.length - sliceCount);
    const latestIdx = windowSummaries.length - 1;
    const latest = windowSummaries[latestIdx];

    const activeNakedPocs: RadarStoredEntry['activeNakedPocs'] = [];

    for (let i = 0; i < latestIdx; i++) {
      const origin = windowSummaries[i];
      const nPocPrice = origin.poc;
      let active = true;
      let gapCount = 0;
      let prevSessionClose = origin.close;

      for (let j = i + 1; j <= latestIdx; j++) {
        const next = windowSummaries[j];

        if (active) {
          if (
            (prevSessionClose < nPocPrice && next.open > nPocPrice) ||
            (prevSessionClose > nPocPrice && next.open < nPocPrice)
          ) {
            gapCount++;
          }
          if (next.low <= nPocPrice && nPocPrice <= next.high) {
            active = false;
          }
        }

        prevSessionClose = next.close;
      }

      if (active) {
        activeNakedPocs.push({
          id: `${inst.symbol}:${origin.date}`,
          originDate: origin.date,
          poc: nPocPrice,
          sessionsAge: latestIdx - i,
          gapCount,
        });
      }
    }

    activeNakedPocs.sort((a, b) => b.poc - a.poc);

    // Match buildRadarEntryFromScan: when latest finalized session is before istDay, promote it
    // as PD-VAH/PD-POC/PD-VAL; post-close (latest.date === istDay), use the prior session.
    const latestIsPriorDay = latest.date < istDay;
    const prevSource = latestIsPriorDay ? latest : latestIdx >= 1 ? windowSummaries[latestIdx - 1] : null;
    const previousDayDate = prevSource ? prevSource.date : null;
    const previousDayVah = prevSource ? prevSource.vah : null;
    const previousDayPoc = prevSource ? prevSource.poc : null;
    const previousDayVal = prevSource ? prevSource.val : null;

    const confluenceZones = this.buildConfluenceFromMembers(
      activeNakedPocs,
      previousDayDate,
      previousDayVah,
      previousDayVal,
      FROZEN_VP_SETTINGS.confluenceTolerancePct,
    );

    this.recordObservedLatestDate(inst.token, istDay, latest.date);

    return {
      exch_seg: inst.exch_seg,
      token: inst.token,
      symbol: inst.symbol,
      name: inst.name,
      expiry: inst.expiry,
      tickSize: inst.tickSize > 0 ? inst.tickSize : 0.05,
      lotsize: inst.lotsize,
      configKey: RADAR_CONFIG_KEY,
      indexedForDay: istDay,
      latestSessionDate: latest.date,
      latestClose: latest.close,
      latestHigh: latest.high,
      latestLow: latest.low,
      priorSessionsCount: latestIdx,
      previousDayDate,
      previousDayVah,
      previousDayPoc,
      previousDayVal,
      activeNakedPocs,
      confluenceZones,
      savedAtIso,
    };
  }

  getRawEntries(): { configKey: string; entries: RadarStoredEntry[] } {
    this.ensureIndexLoaded();
    return {
      configKey: RADAR_CONFIG_KEY,
      entries: Object.values(this.indexFile.entries),
    };
  }

  hydrateEntries(incoming: RadarStoredEntry[]): { merged: number; total: number } {
    this.ensureIndexLoaded();
    let merged = 0;
    for (const raw of incoming) {
      if (
        !raw ||
        typeof raw.token !== 'string' ||
        typeof raw.symbol !== 'string' ||
        !Number.isFinite(raw.latestClose) ||
        raw.latestClose <= 0 ||
        !Array.isArray(raw.activeNakedPocs) ||
        !Array.isArray(raw.confluenceZones)
      ) {
        continue;
      }
      if (raw.configKey !== RADAR_CONFIG_KEY) continue;
      const existing = this.indexFile.entries[raw.token];
      const rawLatest = String(raw.latestSessionDate || '');
      const existingLatest = String(existing?.latestSessionDate || '');
      const rawPrev = String(raw.previousDayDate || '');
      const existingPrev = String(existing?.previousDayDate || '');
      const shouldReplace =
        !existing ||
        rawLatest > existingLatest ||
        (rawLatest === existingLatest && rawPrev > existingPrev) ||
        (rawLatest === existingLatest &&
          rawPrev === existingPrev &&
          String(raw.savedAtIso || '') > String(existing.savedAtIso || ''));
      if (shouldReplace) {
        this.indexFile.entries[raw.token] = { ...raw, configKey: RADAR_CONFIG_KEY };
        merged++;
      }
    }

    const deduped = this.dedupeEntriesByName();
    const total = Object.keys(this.indexFile.entries).length;
    if (merged > 0 || deduped > 0) {
      try {
        radarStore.save(this.indexFile);
      } catch {
        // non-fatal disk backup error
      }
      this.syncProgressCounts();
      this.progress.reusedFromCacheCount = Math.max(this.progress.reusedFromCacheCount, total);
      if (this.universe.length === 0) {
        this.syncWebSocketUniverse();
      }
      const last = incoming[incoming.length - 1];
      if (last) {
        this.progress.lastSavedSymbol = last.name || last.symbol;
        this.progress.lastSavedAtIso = last.savedAtIso || new Date().toISOString();
      }
      this.flushEmit();
    }
    return { merged, total };
  }

  upsertFromScan(inst: InstrumentRecord, scan: ReturnType<typeof computeNakedPocs>) {
    if (!inst || inst.category !== 'FUT' || !scan) return;
    this.ensureIndexLoaded();
    const ist = getIstParts();
    const entry = this.buildRadarEntryFromScan(inst, scan, ist.istDay, new Date().toISOString());

    this.indexFile.entries[inst.token] = entry;
    this.dedupeEntriesByName();
    this.syncProgressCounts();
    this.progress.lastSavedSymbol = inst.name || inst.symbol;
    this.progress.lastSavedAtIso = entry.savedAtIso;
    try {
      radarStore.save(this.indexFile);
    } catch {
      // non-fatal
    }
    this.scheduleEmit();
  }

  private async bootstrapAndRun(forceRebuild: boolean): Promise<void> {
    if (this.indexingActive) return;
    this.indexingActive = true;
    this.stopRequested = false;

    this.ensureIndexLoaded();

    try {
      await scripMaster.ensureLoaded(false);
      const ist = getIstParts();
      this.lastBootIstDay = ist.istDay;
      this.universe = scripMaster.getAllNearestActiveStockFutures('NFO', ist.istDay);
      this.progress.universeCount = this.universe.length;

      // Immediately subscribe all active FUTSTK tokens onto the single shared WebSocket V2 connection
      this.syncWebSocketUniverse();

      // Drop stale expired tokens not in the current active universe
      const activeTokens = new Set(this.universe.map((r) => r.token));
      let pruned = false;
      for (const token of Object.keys(this.indexFile.entries)) {
        if (!activeTokens.has(token)) {
          delete this.indexFile.entries[token];
          pruned = true;
        }
      }
      for (const token of Object.keys(this.sessionsFile.byToken)) {
        if (!activeTokens.has(token)) {
          delete this.sessionsFile.byToken[token];
          this.sessionsDirty = true;
        }
      }

      // Immediately ingest ANY already-cached full contract files (e.g. SBIN, APLAPOLLO) with 0 REST calls
      for (const inst of this.universe) {
        if (!forceRebuild && this.isEntryFresh(this.indexFile.entries[inst.token], inst, ist)) continue;
        const cachedFull = profileStore.loadContract(inst.exch_seg, inst.token, VP_CONFIG_KEY);
        if (!cachedFull || cachedFull.contract.tickSize !== inst.tickSize) continue;
        const cachedList = Object.values(cachedFull.sessions)
          .filter((s) => s.bars.length > 0 && (!ist.isPostCloseSettle ? s.date < ist.istDay : s.date <= ist.istDay))
          .sort((a, b) => a.date.localeCompare(b.date));
        const lastCachedDate = cachedList[cachedList.length - 1]?.date ?? '';
        const expectedDate = ist.isPostCloseSettle && !NSE_HOLIDAYS.has(ist.istDay) ? ist.istDay : previousTradingDate(ist.istDay);
        if (cachedList.length > 0 && lastCachedDate >= expectedDate) {
          const scan = computeNakedPocs({
            symbol: inst.symbol,
            allSessions: cachedList.map((s) => ({ date: s.date, bars: s.bars })),
            lookbackSessions: FROZEN_VP_SETTINGS.lookbackSessions,
            confluenceTolerancePct: FROZEN_VP_SETTINGS.confluenceTolerancePct,
            vpConfig: {
              rowsLayout: FROZEN_VP_SETTINGS.rowsLayout,
              rowSize: FROZEN_VP_SETTINGS.rowSize,
              valueAreaPct: FROZEN_VP_SETTINGS.valueAreaPct,
              vaExpansion: FROZEN_VP_SETTINGS.vaExpansion,
              pocTieBreak: FROZEN_VP_SETTINGS.pocTieBreak,
              tickSize: inst.tickSize > 0 ? inst.tickSize : 0.05,
              snapToTick: FROZEN_VP_SETTINGS.snapToTick,
            },
          });
          this.upsertFromScan(inst, scan);
          this.storeTokenSessionsFromFullScan(inst, cachedList, scan, ist.istDay);
          pruned = false;
        }
      }
      if (pruned) {
        radarStore.save(this.indexFile);
      }
      if (this.sessionsDirty) {
        radarStore.saveSessions(this.sessionsFile);
        this.sessionsDirty = false;
      }

      if (!angelClient.getStatus().configured) {
        this.progress.state = 'waiting_auth';
        this.progress.indexedCount = Object.keys(this.indexFile.entries).length;
        this.progress.pendingCount = Math.max(0, this.universe.length - this.progress.indexedCount);
        this.progress.lastError = 'Angel One credentials are not configured.';
        this.flushEmit();
        return;
      }

      const pending: InstrumentRecord[] = [];
      let reusedFromDisk = 0;

      for (const inst of this.universe) {
        const existing = this.indexFile.entries[inst.token];
        if (!forceRebuild && this.isEntryFresh(existing, inst, ist)) {
          reusedFromDisk++;
          continue;
        }
        pending.push(inst);
      }

      this.progress.indexedCount = reusedFromDisk;
      this.progress.pendingCount = pending.length;
      this.progress.reusedFromCacheCount = reusedFromDisk;
      this.progress.errorsCount = 0;
      this.progress.lastError = null;

      if (pending.length === 0) {
        this.progress.state = 'ready';
        this.progress.currentSymbol = null;
        this.progress.etaSec = 0;
        this.progress.lastCompletedAtIso = new Date().toISOString();
        this.flushEmit();
        void this.backfillMissingFullCandles();
        return;
      }

      this.progress.state = 'indexing';
      this.progress.etaSec = Math.round(pending.length * AVG_SEC_PER_STOCK_INDEX);
      this.flushEmit();

      const fromDate = shiftCalendarDate(
        ist.istDay,
        -Math.max(55, Math.ceil(FROZEN_VP_SETTINGS.lookbackSessions * 1.9)),
      );
      const retryQueue: InstrumentRecord[] = [];
      let completedSinceSave = 0;
      let processed = 0;
      let consecutiveThrottles = 0;
      let emaSecPerStock = AVG_SEC_PER_STOCK_INDEX;

      const processOne = async (inst: InstrumentRecord, isRetry: boolean): Promise<'ok' | 'cancelled' | 'error'> => {
        if (this.stopRequested || !this.started) {
          return 'cancelled';
        }
        const nowIst = getIstParts();
        // Skip instantly if Firestore cloud hydration or Overview already populated this contract
        if (!forceRebuild && this.isEntryFresh(this.indexFile.entries[inst.token], inst, nowIst)) {
          return 'ok';
        }

        this.progress.currentSymbol = inst.symbol;
        try {
          const toDate = nowIst.isPostCloseSettle && !NSE_HOLIDAYS.has(nowIst.istDay) ? nowIst.istDay : previousTradingDate(nowIst.istDay);
          const tickSize = inst.tickSize > 0 ? inst.tickSize : 0.05;
          const vpConfig = {
            rowsLayout: FROZEN_VP_SETTINGS.rowsLayout,
            rowSize: FROZEN_VP_SETTINGS.rowSize,
            valueAreaPct: FROZEN_VP_SETTINGS.valueAreaPct,
            vaExpansion: FROZEN_VP_SETTINGS.vaExpansion,
            pocTieBreak: FROZEN_VP_SETTINGS.pocTieBreak,
            tickSize,
            snapToTick: FROZEN_VP_SETTINGS.snapToTick,
          };

          // Incremental path: reuse already-computed finalized daily Volume Profile summaries!
          // Only fetch & compute brand-new missing day(s) instead of re-downloading all 30 sessions.
          const existingCache = this.sessionsFile.byToken[inst.token];
          const canDeltaFetch =
            !forceRebuild &&
            existingCache &&
            existingCache.tickSize === tickSize &&
            existingCache.configKey === VP_CONFIG_KEY &&
            existingCache.sessions.length > 0;

          if (canDeltaFetch) {
            const lastStoredDate = existingCache.sessions[existingCache.sessions.length - 1].date;
            const mergedMap = new Map<string, RadarSessionSummary>();
            for (const s of existingCache.sessions) {
              mergedMap.set(s.date, s);
            }

            if (lastStoredDate < toDate) {
              while (angelClient.hasHighPriorityWork() && !this.stopRequested) {
                await new Promise((r) => setTimeout(r, 800));
              }
              const deltaFrom = shiftCalendarDate(lastStoredDate, 1);
              const rangeData = await angelClient.fetchOneMinuteCandlesRange({
                exchange: inst.exch_seg as AngelExchange,
                symboltoken: inst.token,
                fromDate: deltaFrom,
                toDate,
                fromTime: FROZEN_VP_SETTINGS.fromTime,
                toTime: FROZEN_VP_SETTINGS.toTime,
                chunkSpanDays: 29,
                priority: 'background',
                shouldCancel: () => this.stopRequested || !this.started,
              });
              for (const sess of rangeData.sessions) {
                if (sess.bars.length === 0 || sess.date > toDate) continue;
                const prof = computeVolumeProfile(sess.bars, vpConfig);
                mergedMap.set(sess.date, {
                  date: sess.date,
                  open: sess.bars[0].open,
                  high: prof.summary.profileHigh,
                  low: prof.summary.profileLow,
                  close: sess.bars[sess.bars.length - 1].close,
                  vah: prof.summary.vah,
                  poc: prof.summary.poc,
                  val: prof.summary.val,
                });
              }
              this.mergeSessionsIntoProfileStore(inst, rangeData.sessions, toDate, vpConfig);
            }

            const mergedList = Array.from(mergedMap.values())
              .sort((a, b) => a.date.localeCompare(b.date))
              .slice(-35);

            this.sessionsFile.byToken[inst.token] = {
              token: inst.token,
              symbol: inst.symbol,
              tickSize,
              configKey: VP_CONFIG_KEY,
              sessions: mergedList,
              updatedAtIso: new Date().toISOString(),
            };
            this.sessionsDirty = true;

            const savedAtIso = new Date().toISOString();
            const entry = this.buildRadarEntryFromSummaries(inst, mergedList, nowIst.istDay, savedAtIso);
            if (nowIst.isPostCloseSettle && toDate === nowIst.istDay) {
              this.postCloseCheckedTokens.set(inst.token, nowIst.istDay);
            }
            this.indexFile.entries[inst.token] = entry;
            this.progress.lastSavedSymbol = inst.name || inst.symbol;
            this.progress.lastSavedAtIso = savedAtIso;
            this.progress.lastError = null;
            this.progress.reusedFromCacheCount++;
            consecutiveThrottles = 0;
            completedSinceSave++;
            return 'ok';
          }

          // Bonus reuse: if full single-stock profileStore already cached this contract, avoid REST fetch!
          let sessions: Array<{ date: string; bars: import('./angelClient.ts').CandleBar[] }> | null = null;
          const cachedFull = profileStore.loadContract(inst.exch_seg, inst.token, VP_CONFIG_KEY);
          if (cachedFull && cachedFull.contract.tickSize === inst.tickSize) {
            const cachedList = Object.values(cachedFull.sessions)
              .filter((s) => s.bars.length > 0 && (!nowIst.isPostCloseSettle ? s.date < nowIst.istDay : s.date <= nowIst.istDay))
              .sort((a, b) => a.date.localeCompare(b.date));
            const lastCachedDate = cachedList[cachedList.length - 1]?.date ?? '';
            const expectedDate = nowIst.isPostCloseSettle && !NSE_HOLIDAYS.has(nowIst.istDay) ? nowIst.istDay : previousTradingDate(nowIst.istDay);
            if (cachedList.length > 0 && lastCachedDate >= expectedDate) {
              sessions = cachedList.map((s) => ({ date: s.date, bars: s.bars }));
              this.progress.reusedFromCacheCount++;
            }
          }

          if (!sessions) {
            // Yield cleanly whenever user-initiated requests are waiting in the high-priority queue
            while (angelClient.hasHighPriorityWork() && !this.stopRequested) {
              await new Promise((r) => setTimeout(r, 800));
            }
            const rangeData = await angelClient.fetchOneMinuteCandlesRange({
              exchange: inst.exch_seg as AngelExchange,
              symboltoken: inst.token,
              fromDate,
              toDate,
              fromTime: FROZEN_VP_SETTINGS.fromTime,
              toTime: FROZEN_VP_SETTINGS.toTime,
              chunkSpanDays: 29,
              priority: 'background',
              shouldCancel: () => this.stopRequested || !this.started,
            });
            sessions = rangeData.sessions;
          }

          if (sessions.length > 0) {
            const scan = computeNakedPocs({
              symbol: inst.symbol,
              allSessions: sessions,
              lookbackSessions: FROZEN_VP_SETTINGS.lookbackSessions,
              confluenceTolerancePct: FROZEN_VP_SETTINGS.confluenceTolerancePct,
              vpConfig,
            });

            this.storeTokenSessionsFromFullScan(inst, sessions, scan, nowIst.istDay);
            this.mergeSessionsIntoProfileStore(inst, sessions, toDate, vpConfig, scan.latestSessionDate, scan.activeNakedPocs.length, scan.mitigatedPocs.length);

            const savedAtIso = new Date().toISOString();
            const entry = this.buildRadarEntryFromScan(inst, scan, nowIst.istDay, savedAtIso);
            if (nowIst.isPostCloseSettle && toDate === nowIst.istDay) {
              this.postCloseCheckedTokens.set(inst.token, nowIst.istDay);
            }

            this.indexFile.entries[inst.token] = entry;
            this.progress.lastSavedSymbol = inst.name || inst.symbol;
            this.progress.lastSavedAtIso = savedAtIso;
            this.progress.lastError = null;
            consecutiveThrottles = 0;
            completedSinceSave++;
          }
          return 'ok';
        } catch (err) {
          const code = (err as { errorCode?: string })?.errorCode;
          if (code === 'CANCELLED' || this.stopRequested || !this.started) {
            return 'cancelled';
          }
          const msg = err instanceof Error ? err.message : 'Fetch error';
          const isThrottled = msg.includes('403') || msg.includes('429') || msg.includes('AB1004') || msg.includes('timeout');
          if (!isRetry && isThrottled) {
            consecutiveThrottles++;
            const waitMs = Math.min(MAX_THROTTLE_COOLDOWN_MS, THROTTLE_COOLDOWN_MS * consecutiveThrottles);
            retryQueue.push(inst);
            this.progress.lastError = `${inst.symbol} rate-limited — retrying after ${Math.round(waitMs / 1000)}s cooldown.`;
            this.flushEmit();
            await new Promise((r) => setTimeout(r, waitMs));
          } else {
            this.progress.errorsCount++;
            this.progress.lastError = `${inst.symbol}: ${msg}`;
            if (isThrottled) {
              consecutiveThrottles++;
              const waitMs = Math.min(MAX_THROTTLE_COOLDOWN_MS, THROTTLE_COOLDOWN_MS * consecutiveThrottles);
              this.flushEmit();
              await new Promise((r) => setTimeout(r, waitMs));
            }
          }
          return 'error';
        }
      };

      for (const inst of pending) {
        const stockStartMs = Date.now();
        const result = await processOne(inst, false);
        if (result === 'cancelled') {
          this.progress.state = 'paused';
          this.progress.currentSymbol = null;
          this.progress.etaSec = null;
          radarStore.save(this.indexFile);
          if (this.sessionsDirty) {
            radarStore.saveSessions(this.sessionsFile);
            this.sessionsDirty = false;
          }
          this.flushEmit();
          return;
        }

        processed++;
        if (result === 'ok') {
          const stockSec = Math.max(1.0, Math.min(8.0, (Date.now() - stockStartMs) / 1000));
          emaSecPerStock = emaSecPerStock * 0.75 + stockSec * 0.25;
        }
        const remaining = pending.length - processed + retryQueue.length;
        this.progress.indexedCount = Object.keys(this.indexFile.entries).length;
        this.progress.pendingCount = remaining;
        this.progress.etaSec = Math.max(0, Math.round(remaining * emaSecPerStock));

        if (completedSinceSave >= CHECKPOINT_EVERY) {
          radarStore.save(this.indexFile);
          if (this.sessionsDirty) {
            radarStore.saveSessions(this.sessionsFile);
            this.sessionsDirty = false;
          }
          completedSinceSave = 0;
        }

        this.scheduleEmit();
        if (remaining > 0 && !this.stopRequested) {
          await new Promise((r) => setTimeout(r, INTER_STOCK_DELAY_MS));
        }
      }

      // Single clean retry pass for any stocks temporarily throttled during the main pass
      for (let i = 0; i < retryQueue.length; i++) {
        const inst = retryQueue[i];
        const stockStartMs = Date.now();
        const result = await processOne(inst, true);
        if (result === 'cancelled') {
          this.progress.state = 'paused';
          this.progress.currentSymbol = null;
          this.progress.etaSec = null;
          radarStore.save(this.indexFile);
          if (this.sessionsDirty) {
            radarStore.saveSessions(this.sessionsFile);
            this.sessionsDirty = false;
          }
          this.flushEmit();
          return;
        }
        if (result === 'ok') {
          const stockSec = Math.max(1.0, Math.min(8.0, (Date.now() - stockStartMs) / 1000));
          emaSecPerStock = emaSecPerStock * 0.75 + stockSec * 0.25;
        }
        const remaining = Math.max(0, retryQueue.length - (i + 1));
        this.progress.indexedCount = Object.keys(this.indexFile.entries).length;
        this.progress.pendingCount = remaining;
        this.progress.etaSec = Math.max(0, Math.round(remaining * emaSecPerStock));
        if (completedSinceSave >= CHECKPOINT_EVERY) {
          radarStore.save(this.indexFile);
          if (this.sessionsDirty) {
            radarStore.saveSessions(this.sessionsFile);
            this.sessionsDirty = false;
          }
          completedSinceSave = 0;
        }
        this.scheduleEmit();
        if (remaining > 0 && !this.stopRequested) {
          await new Promise((r) => setTimeout(r, INTER_STOCK_DELAY_MS));
        }
      }

      if (completedSinceSave > 0) {
        radarStore.save(this.indexFile);
      }
      if (this.sessionsDirty) {
        radarStore.saveSessions(this.sessionsFile);
        this.sessionsDirty = false;
      }

      this.progress.state = 'ready';
      this.progress.currentSymbol = null;
      this.progress.etaSec = 0;
      this.progress.lastCompletedAtIso = new Date().toISOString();
      this.flushEmit();
    } catch (err) {
      const cachedCount = Object.keys(this.indexFile.entries).length;
      if (this.universe.length === 0 && cachedCount > 0) {
        this.progress.universeCount = cachedCount;
        this.progress.indexedCount = cachedCount;
        this.progress.pendingCount = 0;
        this.syncWebSocketUniverse();
      }
      this.progress.state = cachedCount > 0 ? 'ready' : 'error';
      this.progress.currentSymbol = null;
      this.progress.lastError = err instanceof Error ? err.message : 'Unexpected radar indexing error.';
      this.flushEmit();
    } finally {
      this.indexingActive = false;
    }
  }

  getSnapshot(): RadarSnapshot {
    const ist = getIstParts();

    // Midnight rollover hygiene: never show yesterday's live ticks or touch events
    if (this.tickDay !== null && this.tickDay !== ist.istDay) {
      this.tickDay = ist.istDay;
      this.liveTicks.clear();
      this.totalTicksToday = 0;
    }

    const expectedLatestDate = this.getExpectedLatestSessionDate(ist);
    const expectedPrevDay = this.getExpectedPrevDay(ist);
    const items: RadarStockRow[] = [];
    const counts = {
      touching: 0,
      approaching: 0,
      radar: 0,
      away: 0,
      touchedToday: 0,
      stale: 0,
    };
    let verifiedCount = 0;

    for (const entry of Object.values(this.indexFile.entries)) {
      const ov = this.liveTicks.get(entry.token);
      const isLiveTick = Boolean(ov && ov.dayDate === ist.istDay);
      const refPrice = isLiveTick && ov ? ov.ltp : entry.latestClose;
      if (!Number.isFinite(refPrice) || refPrice <= 0) continue;

      const isVerified = this.isEntryVerified(entry, ist, expectedLatestDate);
      const isStale = !isVerified;

      if (isStale) {
        counts.stale++;
      } else {
        verifiedCount++;
      }

      const allLevels: RadarNearestLevel[] = [];
      const npocLevels: RadarNearestLevel[] = [];
      const confLevels: RadarNearestLevel[] = [];
      const pdLevels: RadarNearestLevel[] = [];
      const touchedLevelLabels: string[] = [];

      for (const p of entry.activeNakedPocs) {
        const lvl = buildLevelCandidate(refPrice, {
          id: p.id,
          kind: 'NPOC',
          label: 'nPOC',
          price: p.poc,
          originDate: p.originDate,
          sessionsAge: p.sessionsAge,
          gapCount: p.gapCount,
        });
        allLevels.push(lvl);
        npocLevels.push(lvl);
        if (!isStale && isLiveTick && ov?.touchedIds.has(p.id)) {
          touchedLevelLabels.push(`nPOC ${p.poc.toFixed(2)}`);
        }
      }

      if (entry.previousDayVah !== null) {
        const lvl = buildLevelCandidate(refPrice, {
          id: 'PD_VAH',
          kind: 'PD_VAH',
          label: 'PD-VAH',
          price: entry.previousDayVah,
          originDate: entry.previousDayDate || undefined,
        });
        allLevels.push(lvl);
        pdLevels.push(lvl);
        if (!isStale && isLiveTick && ov?.touchedIds.has('PD_VAH')) touchedLevelLabels.push('PD-VAH');
      }

      if (entry.previousDayPoc !== null) {
        const lvl = buildLevelCandidate(refPrice, {
          id: 'PD_POC',
          kind: 'PD_POC',
          label: 'PD-POC',
          price: entry.previousDayPoc,
          originDate: entry.previousDayDate || undefined,
        });
        allLevels.push(lvl);
        pdLevels.push(lvl);
        if (!isStale && isLiveTick && ov?.touchedIds.has('PD_POC')) touchedLevelLabels.push('PD-POC');
      }

      if (entry.previousDayVal !== null) {
        const lvl = buildLevelCandidate(refPrice, {
          id: 'PD_VAL',
          kind: 'PD_VAL',
          label: 'PD-VAL',
          price: entry.previousDayVal,
          originDate: entry.previousDayDate || undefined,
        });
        allLevels.push(lvl);
        pdLevels.push(lvl);
        if (!isStale && isLiveTick && ov?.touchedIds.has('PD_VAL')) touchedLevelLabels.push('PD-VAL');
      }

      for (const z of entry.confluenceZones) {
        const targetPrice =
          refPrice >= z.low && refPrice <= z.high
            ? refPrice
            : Math.abs(refPrice - z.low) <= Math.abs(refPrice - z.high)
              ? z.low
              : z.high;
        const lvl = buildLevelCandidate(refPrice, {
          id: z.id,
          kind: 'CONFLUENCE',
          label: `${z.memberCount}x Zone`,
          price: targetPrice,
          confluenceCount: z.memberCount,
          zoneLow: z.low,
          zoneHigh: z.high,
          zoneLabels: z.labels,
        });
        allLevels.push(lvl);
        confLevels.push(lvl);
      }

      const nearestLevel = pickNearest(allLevels);
      const nearestNpoc = pickNearest(npocLevels);
      const nearestConfluence = pickNearest(confLevels);
      const nearestPd = pickNearest(pdLevels);
      const touchedToday = !isStale && touchedLevelLabels.length > 0;
      const absPct = nearestLevel ? nearestLevel.absDistancePct : 999;

      // Never promote stale prior-day entries into actionable Touching/Approaching/Radar buckets
      let bucket: RadarBucket = 'AWAY';
      if (!isStale) {
        if (touchedToday || absPct <= TOUCHING_PCT) {
          bucket = 'TOUCHING';
          counts.touching++;
        } else if (absPct <= APPROACHING_PCT) {
          bucket = 'APPROACHING';
          counts.approaching++;
        } else if (absPct <= RADAR_PCT) {
          bucket = 'RADAR';
          counts.radar++;
        } else {
          counts.away++;
        }
        if (touchedToday) counts.touchedToday++;
      }

      let approachTrend: RadarStockRow['approachTrend'] = 'FLAT';
      if (isLiveTick && ov && nearestLevel && ov.ltp !== ov.prevLtp) {
        const prevDist = Math.abs(nearestLevel.price - ov.prevLtp);
        const currDist = Math.abs(nearestLevel.price - ov.ltp);
        if (currDist < prevDist) approachTrend = 'TOWARD_LEVEL';
        else if (currDist > prevDist) approachTrend = 'AWAY_FROM_LEVEL';
      }

      const moveFromPrevClosePct =
        isLiveTick && ov && entry.latestClose > 0
          ? ((ov.ltp - entry.latestClose) / entry.latestClose) * 100
          : 0;

      items.push({
        exch_seg: entry.exch_seg,
        token: entry.token,
        symbol: entry.symbol,
        name: entry.name,
        expiry: entry.expiry,
        refPrice,
        latestSessionDate: entry.latestSessionDate,
        previousDayDate: entry.previousDayDate,
        isStale,
        isLiveTick,
        lastTickIst: isLiveTick && ov ? ov.lastTickIst : null,
        moveFromPrevClosePct,
        approachTrend,
        bucket,
        touchedToday,
        touchedLevelLabels,
        nearestLevel,
        nearestNpoc,
        nearestConfluence,
        nearestPd,
        activeNpocCount: entry.activeNakedPocs.length,
        confluenceCount: entry.confluenceZones.length,
        priorSessionsCount: entry.priorSessionsCount,
      });
    }

    // Sort verified actionable closest levels first; keep any stale rows at the bottom
    items.sort((a, b) => {
      if (a.isStale !== b.isStale) return a.isStale ? 1 : -1;
      if (a.touchedToday !== b.touchedToday) return a.touchedToday ? -1 : 1;
      const ad = a.nearestLevel?.absDistancePct ?? 999;
      const bd = b.nearestLevel?.absDistancePct ?? 999;
      if (ad !== bd) return ad - bd;
      return a.name.localeCompare(b.name);
    });

    const indexedCount = items.length;
    const safeUniverseCount =
      this.universe.length > 0 ? this.universe.length : Math.max(this.progress.universeCount, indexedCount);
    const safePendingCount = Math.max(0, safeUniverseCount - indexedCount);

    return {
      version: this.version,
      istDay: ist.istDay,
      istTime: ist.istTime,
      marketOpen: ist.isLiveMarket,
      wsState: angelWs.getState(),
      subscribedTokensCount: angelWs.getSubscribedTokenCount(),
      totalTicksToday: this.totalTicksToday,
      expectedPrevDay,
      verifiedCount,
      staleCount: counts.stale,
      progress: {
        ...this.progress,
        indexedCount,
        universeCount: safeUniverseCount,
        pendingCount: safePendingCount,
      },
      counts,
      items,
      updatedAtIso: new Date().toISOString(),
    };
  }

  getCachedContractSummary(token: string) {
    this.ensureIndexLoaded();
    const entry = this.indexFile.entries[token] ?? null;
    const sessionCache = this.sessionsFile.byToken[token] ?? null;
    return {
      entry,
      sessions: sessionCache?.sessions ? [...sessionCache.sessions] : [],
    };
  }

  /**
   * Saves full 1-minute OHLCV candles + frozen Volume Profile summaries/bins into
   * profileStore (`data/store/NFO_<token>.json`) so opening ANY stock in the Chart tab
   * loads full 1m/3m/5m/15m/30m/1h + CVD 1D instantaneously from disk.
   */
  private mergeSessionsIntoProfileStore(
    inst: InstrumentRecord,
    sessions: Array<{ date: string; bars: import('./angelClient.ts').CandleBar[] }>,
    maxDate: string,
    vpConfig: import('./volumeProfile.ts').VolumeProfileConfig,
    latestDateOverride?: string,
    activeCount?: number,
    mitigatedCount?: number,
  ): void {
    try {
      const existing = profileStore.loadContract(inst.exch_seg, inst.token, VP_CONFIG_KEY);
      const storeSessions: Record<string, StoredSessionRecord> =
        existing && existing.contract.tickSize === inst.tickSize ? { ...existing.sessions } : {};

      const nowIso = new Date().toISOString();
      let changed = false;
      for (const s of sessions) {
        if (!s.bars?.length || s.date > maxDate) continue;
        if (storeSessions[s.date]?.finalized) continue;
        const prof = computeVolumeProfile(s.bars, vpConfig);
        storeSessions[s.date] = {
          date: s.date,
          bars: s.bars,
          summary: prof.summary,
          bins: prof.bins,
          finalized: true,
          savedAtIso: nowIso,
        };
        changed = true;
      }

      if (!changed && existing) return;

      // Retain the latest 35 finalized sessions per contract to keep disk footprint bounded (~3MB/stock)
      const keepDates = Object.keys(storeSessions).sort((a, b) => a.localeCompare(b)).slice(-35);
      const trimmed: Record<string, StoredSessionRecord> = {};
      for (const d of keepDates) trimmed[d] = storeSessions[d];

      const latestDate = latestDateOverride ?? keepDates[keepDates.length - 1] ?? null;
      profileStore.saveContract({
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
        sessions: trimmed,
        checkedHolidayDates: existing?.checkedHolidayDates ?? [],
        lastNakedPocState: latestDate
          ? {
              updatedAtIso: nowIso,
              latestSessionDate: latestDate,
              activeCount: activeCount ?? existing?.lastNakedPocState?.activeCount ?? 0,
              mitigatedCount: mitigatedCount ?? existing?.lastNakedPocState?.mitigatedCount ?? 0,
            }
          : existing?.lastNakedPocState ?? null,
        updatedAtIso: nowIso,
      });
    } catch {
      // non-fatal disk persistence warning
    }
  }

  /**
   * Quietly downloads and caches full 1-minute candles for any Radar stocks missing
   * `data/store/NFO_<token>.json`, without affecting verified Radar counts. Stops
   * cleanly after 2 consecutive remote failures and backs off for 5 minutes.
   */
  private async backfillMissingFullCandles(): Promise<void> {
    if (this.backfillActive || this.pausedByUser || this.indexingActive || !this.started) return;
    if (Date.now() < this.backfillCooldownUntilMs) return;
    if (!angelClient.getStatus().configured) return;

    const missing = this.universe.filter((inst) => !profileStore.hasContract(inst.exch_seg, inst.token));
    if (missing.length === 0) return;

    this.backfillActive = true;
    try {
      const ist = getIstParts();
      const fromDate = shiftCalendarDate(
        ist.istDay,
        -Math.max(55, Math.ceil(FROZEN_VP_SETTINGS.lookbackSessions * 1.9)),
      );
      const toDate =
        ist.isPostCloseSettle && !NSE_HOLIDAYS.has(ist.istDay)
          ? ist.istDay
          : previousTradingDate(ist.istDay);

      let consecutiveFailures = 0;
      for (const inst of missing) {
        if (this.pausedByUser || this.stopRequested || !this.started || this.indexingActive) break;
        if (profileStore.hasContract(inst.exch_seg, inst.token)) continue;
        while (angelClient.hasHighPriorityWork() && !this.stopRequested) {
          await new Promise((r) => setTimeout(r, 800));
        }
        try {
          const rangeData = await angelClient.fetchOneMinuteCandlesRange({
            exchange: inst.exch_seg as AngelExchange,
            symboltoken: inst.token,
            fromDate,
            toDate,
            fromTime: FROZEN_VP_SETTINGS.fromTime,
            toTime: FROZEN_VP_SETTINGS.toTime,
            chunkSpanDays: 29,
            priority: 'background',
            shouldCancel: () => this.stopRequested || !this.started,
          });
          if (rangeData.sessions.length > 0) {
            const tickSize = inst.tickSize > 0 ? inst.tickSize : 0.05;
            const vpConfig = {
              rowsLayout: FROZEN_VP_SETTINGS.rowsLayout,
              rowSize: FROZEN_VP_SETTINGS.rowSize,
              valueAreaPct: FROZEN_VP_SETTINGS.valueAreaPct,
              vaExpansion: FROZEN_VP_SETTINGS.vaExpansion,
              pocTieBreak: FROZEN_VP_SETTINGS.pocTieBreak,
              tickSize,
              snapToTick: FROZEN_VP_SETTINGS.snapToTick,
            };
            this.mergeSessionsIntoProfileStore(inst, rangeData.sessions, toDate, vpConfig);
          }
          consecutiveFailures = 0;
          await new Promise((r) => setTimeout(r, INTER_STOCK_DELAY_MS));
        } catch {
          consecutiveFailures++;
          if (consecutiveFailures >= 2) {
            this.backfillCooldownUntilMs = Date.now() + 5 * 60_000;
            break;
          }
        }
      }
    } finally {
      this.backfillActive = false;
    }
  }
}

export const radarEngine = new FuturesProximityRadarEngine();
