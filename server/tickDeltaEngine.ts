import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { angelClient, type AngelExchange } from './angelClient.ts';
import { liveEngine, type LiveEngineSnapshot } from './liveEngine.ts';
import type { InstrumentRecord } from './scripMaster.ts';

const SMART_WS_URL = 'wss://smartapisocket.angelone.in/smart-stream';
const HEARTBEAT_INTERVAL_MS = 10_000;
const STALE_CONNECTION_MS = 30_000;
const BACKOFF_STEPS_MS = [2_000, 5_000, 10_000, 20_000, 30_000];
const IST_OFFSET_MS = 330 * 60 * 1000;
const RAW_BIN_STEP = 0.5;
const TICKS_DIR = path.resolve(process.cwd(), 'data', 'ticks');
const SUMMARY_SAVE_INTERVAL_MS = 10_000;
const NDJSON_FLUSH_INTERVAL_MS = 2_000;
const SSE_THROTTLE_MS = 1_200;

export type TickDeltaWsState = 'CONNECTED' | 'CONNECTING' | 'DISCONNECTED' | 'PAUSED_CLOSED';
export type TickDeltaTimeframe = 1 | 5 | 15;
export type TickClassifyMethod = 'QUOTE_BUY' | 'QUOTE_SELL' | 'TICK_BUY' | 'TICK_SELL' | 'UNCLASSIFIED';

export interface DepthLevel {
  price: number;
  qty: number;
  orders: number;
}

export interface SnapQuotePacket {
  subscriptionMode: number;
  exchangeType: number;
  token: string;
  sequenceNumber: number;
  exchangeTimestampMs: number;
  ltp: number;
  ltq: number;
  atp: number;
  volumeForDay: number;
  openInterest: number | null;
  bestBid: number | null;
  bestBidQty: number;
  bestAsk: number | null;
  bestAskQty: number;
  totalBidQty: number;
  totalAskQty: number;
  depthImbalancePct: number | null;
  buyDepth: DepthLevel[];
  sellDepth: DepthLevel[];
  orientationSwapped: boolean;
}

export interface TickEdgeMetrics {
  wsState: TickDeltaWsState;
  hasData: boolean;
  packetCount: number;
  lastPacketIst: string | null;
  lastLtp: number | null;
  lastBid: number | null;
  lastAsk: number | null;
  netDeltaLots: number;
  cumulativeCvdLots: number;
  delta15mLots: number;
  quotePct: number;
  gapCount: number;
  totalGapSec: number;
  openInterest: number | null;
  oiOpen: number | null;
  oiChange: number | null;
  oiChangePct: number | null;
  oiChange15m: number | null;
  totalBidQty: number;
  totalAskQty: number;
  depthImbalancePct: number | null;
  deltaPocPrice: number | null;
}

export interface OptionLiveTick {
  token: string;
  ltp: number;
  bestBid: number;
  bestAsk: number;
  spreadPct: number;
  tsMs: number;
  istDay: string;
  istTime: string;
}

export interface FutLiveTick {
  token: string;
  ltp: number;
  tsMs: number;
  istDay: string;
  istTime: string;
}

export interface TickGapRecord {
  startIst: string;
  endIst: string;
  durationSec: number;
  skippedVolLots: number;
  reason: 'WS_DISCONNECT' | 'RESTART';
}

interface RawPriceBin {
  buyLots: number;
  sellLots: number;
  unclassifiedLots: number;
  packets: number;
}

interface TickBar1m {
  minuteIst: string;
  epochMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  cvdOpen: number;
  cvdHigh: number;
  cvdLow: number;
  cvdClose: number;
  deltaLots: number;
  buyLots: number;
  sellLots: number;
  unclassifiedLots: number;
  packets: number;
}

interface PersistedTickSummary {
  version: 1;
  source: 'SNAP_QUOTE_MODE3_ESTIMATE';
  date: string;
  symbol: string;
  token: string;
  exchSeg: string;
  lotsize: number;
  packetCount: number;
  lastPacketEpochMs: number | null;
  lastPacketIst: string | null;
  lastDayVolShares: number | null;
  lastLtp: number | null;
  lastBid: number | null;
  lastAsk: number | null;
  lastSign: number;
  cumulativeCvdLots: number;
  quoteClassifiedLots: number;
  tickClassifiedLots: number;
  unclassifiedLots: number;
  skippedGapLots: number;
  orientationSwappedCount: number;
  gaps: TickGapRecord[];
  binsRaw: Record<string, RawPriceBin>;
  bars1m: TickBar1m[];
  updatedAtIso: string;
}

export interface TickDeltaPriceBinView {
  price: number;
  low: number;
  high: number;
  buyLots: number;
  sellLots: number;
  unclassifiedLots: number;
  netDeltaLots: number;
  totalLots: number;
  packets: number;
  isDeltaPoc: boolean;
}

export interface TickDeltaChartProfile {
  date: string;
  binStep: number;
  packetCount: number;
  netDeltaLots: number;
  deltaPocPrice: number | null;
  deltaPocNetLots: number;
  quotePct: number;
  bins: Array<{
    low: number;
    high: number;
    buyLots: number;
    sellLots: number;
    netDeltaLots: number;
    totalLots: number;
  }>;
}

export interface TickDeltaBarView {
  minuteIst: string;
  epochMs: number;
  chartTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  cvdOpen: number;
  cvdHigh: number;
  cvdLow: number;
  cvdClose: number;
  deltaLots: number;
  buyLots: number;
  sellLots: number;
  unclassifiedLots: number;
  packets: number;
}

export interface TickDeltaSnapshotView {
  mode: 'SNAP_QUOTE_MODE3_ESTIMATE';
  label: string;
  wsState: TickDeltaWsState;
  marketPhase: string;
  istDay: string;
  selectedDate: string | null;
  isLiveToday: boolean;
  availableDates: string[];
  symbol: string | null;
  token: string | null;
  lotsize: number;
  binStep: number;
  timeframe: TickDeltaTimeframe;
  hasData: boolean;
  packetCount: number;
  lastPacketIst: string | null;
  lastLtp: number | null;
  lastBid: number | null;
  lastAsk: number | null;
  lastDeltaLots: number;
  lastMethod: TickClassifyMethod | null;
  totalBuyLots: number;
  totalSellLots: number;
  totalUnclassifiedLots: number;
  netDeltaLots: number;
  cumulativeCvdLots: number;
  deltaPocPrice: number | null;
  deltaPocNetLots: number;
  quality: {
    quoteClassifiedLots: number;
    tickClassifiedLots: number;
    unclassifiedLots: number;
    skippedGapLots: number;
    quotePct: number;
    tickPct: number;
    unclassifiedPct: number;
    gapCount: number;
    totalGapSec: number;
    orientationSwappedCount: number;
  };
  gaps: TickGapRecord[];
  bins: TickDeltaPriceBinView[];
  bars: TickDeltaBarView[];
  updatedAtIso: string;
}

const EXCHANGE_TYPE_MAP: Record<AngelExchange, number> = {
  NSE: 1,
  NFO: 2,
  BSE: 3,
  BFO: 4,
  MCX: 5,
  CDS: 13,
};

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function getIstParts(now = new Date()) {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const hour = ist.getUTCHours();
  const minute = ist.getUTCMinutes();
  const second = ist.getUTCSeconds();
  const dayOfWeek = ist.getUTCDay();
  return {
    istDay: `${ist.getUTCFullYear()}-${pad2(ist.getUTCMonth() + 1)}-${pad2(ist.getUTCDate())}`,
    istTime: `${pad2(hour)}:${pad2(minute)}:${pad2(second)}`,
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

function bucketChartTimeIst(dateIso: string, hhmm: string): number {
  const [y, m, d] = dateIso.split('-').map(Number);
  const [h, min] = hhmm.split(':').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d, h, min, 0) / 1000);
}

/**
 * Parses an Angel One SmartWebSocket V2 binary SnapQuote (mode 3) packet.
 * Core quote fields match SmartAPI V2 offsets 0..74; Best-5 depth occupies 147..346
 * (10 x 20-byte records: flag UInt16LE, qty Int64LE, price Int64LE/100, orders UInt16LE).
 * Defensively validates buyMax <= sellMin so SDK (0=Buy) and docs (1=Buy) never invert.
 */
export function parseSmartWsSnapQuotePacket(buffer: Buffer): SnapQuotePacket | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 75) {
    return null;
  }

  const subscriptionMode = buffer.readUInt8(0);
  if (subscriptionMode !== 3) {
    return null;
  }

  const exchangeType = buffer.readUInt8(1);
  const token = buffer
    .subarray(2, 27)
    .toString('utf8')
    .replace(/\0.*$/g, '')
    .trim();
  if (!token) return null;

  const sequenceNumber = Number(buffer.readBigInt64LE(27));
  const rawTimestamp = Number(buffer.readBigInt64LE(35));
  const rawLtp = Number(buffer.readBigInt64LE(43));
  const ltq = Number(buffer.readBigInt64LE(51));
  const rawAtp = Number(buffer.readBigInt64LE(59));
  const volumeForDay = Number(buffer.readBigInt64LE(67));

  if (
    !Number.isFinite(rawTimestamp) ||
    rawTimestamp <= 0 ||
    !Number.isFinite(rawLtp) ||
    rawLtp <= 0 ||
    !Number.isFinite(ltq) ||
    ltq < 0 ||
    !Number.isFinite(rawAtp) ||
    !Number.isFinite(volumeForDay) ||
    volumeForDay < 0
  ) {
    return null;
  }

  const exchangeTimestampMs = rawTimestamp < 1_000_000_000_000 ? rawTimestamp * 1000 : rawTimestamp;
  const ltp = rawLtp / 100;
  const atp = rawAtp > 0 ? rawAtp / 100 : 0;

  let group0: DepthLevel[] = [];
  let group1: DepthLevel[] = [];

  if (buffer.length >= 347) {
    for (let i = 0; i < 10; i++) {
      const base = 147 + i * 20;
      const flag = buffer.readUInt16LE(base);
      const qty = Number(buffer.readBigInt64LE(base + 2));
      const rawPrice = Number(buffer.readBigInt64LE(base + 10));
      const orders = buffer.readUInt16LE(base + 18);
      if (!Number.isFinite(qty) || !Number.isFinite(rawPrice) || rawPrice <= 0 || qty < 0) {
        continue;
      }
      const entry: DepthLevel = {
        price: rawPrice / 100,
        qty,
        orders: Number.isFinite(orders) ? orders : 0,
      };
      if (flag === 0) {
        group0.push(entry);
      } else {
        group1.push(entry);
      }
    }
  }

  // Angel One smartWebSocketV2.py uses flag 0 = Buy, while docs page says 1 = Buy.
  // Verify by real order-book invariant: bestBid (max buy) <= bestAsk (min sell).
  let buyDepth = group0;
  let sellDepth = group1;
  let orientationSwapped = false;

  if (group0.length > 0 && group1.length > 0) {
    const max0 = Math.max(...group0.map((d) => d.price));
    const min0 = Math.min(...group0.map((d) => d.price));
    const max1 = Math.max(...group1.map((d) => d.price));
    const min1 = Math.min(...group1.map((d) => d.price));
    if (min0 > max1 && max1 <= min0) {
      buyDepth = group1;
      sellDepth = group0;
      orientationSwapped = true;
    } else if (max0 > min1 && min1 < max0) {
      // Ambiguous crossed book; prefer non-inverted ordering if swap resolves it
      if (max1 <= min0) {
        buyDepth = group1;
        sellDepth = group0;
        orientationSwapped = true;
      }
    }
  }

  buyDepth.sort((a, b) => b.price - a.price);
  sellDepth.sort((a, b) => a.price - b.price);

  const bestBidLevel = buyDepth[0] ?? null;
  const bestAskLevel = sellDepth[0] ?? null;
  const totalBidQty = buyDepth.reduce((acc, d) => acc + d.qty, 0);
  const totalAskQty = sellDepth.reduce((acc, d) => acc + d.qty, 0);
  const totalDepth = totalBidQty + totalAskQty;
  const depthImbalancePct = totalDepth > 0 ? roundTo((totalBidQty / totalDepth) * 100, 1) : null;

  let openInterest: number | null = null;
  if (buffer.length >= 139) {
    const rawOi = Number(buffer.readBigInt64LE(131));
    if (Number.isFinite(rawOi) && rawOi >= 0) {
      openInterest = rawOi;
    }
  }

  return {
    subscriptionMode,
    exchangeType,
    token,
    sequenceNumber: Number.isFinite(sequenceNumber) ? sequenceNumber : 0,
    exchangeTimestampMs,
    ltp,
    ltq,
    atp,
    volumeForDay,
    openInterest,
    bestBid: bestBidLevel ? bestBidLevel.price : null,
    bestBidQty: bestBidLevel ? bestBidLevel.qty : 0,
    bestAsk: bestAskLevel ? bestAskLevel.price : null,
    bestAskQty: bestAskLevel ? bestAskLevel.qty : 0,
    totalBidQty,
    totalAskQty,
    depthImbalancePct,
    buyDepth,
    sellDepth,
    orientationSwapped,
  };
}

function createEmptySummary(inst: InstrumentRecord, date: string): PersistedTickSummary {
  return {
    version: 1,
    source: 'SNAP_QUOTE_MODE3_ESTIMATE',
    date,
    symbol: inst.symbol,
    token: inst.token,
    exchSeg: inst.exch_seg,
    lotsize: inst.lotsize > 0 ? inst.lotsize : 1,
    packetCount: 0,
    lastPacketEpochMs: null,
    lastPacketIst: null,
    lastDayVolShares: null,
    lastLtp: null,
    lastBid: null,
    lastAsk: null,
    lastSign: 0,
    cumulativeCvdLots: 0,
    quoteClassifiedLots: 0,
    tickClassifiedLots: 0,
    unclassifiedLots: 0,
    skippedGapLots: 0,
    orientationSwappedCount: 0,
    gaps: [],
    binsRaw: {},
    bars1m: [],
    updatedAtIso: new Date().toISOString(),
  };
}

function summaryFilePath(token: string, date: string): string {
  return path.join(TICKS_DIR, `NIFTY_${token}_${date}.summary.json`);
}

function ndjsonFilePath(token: string, date: string): string {
  return path.join(TICKS_DIR, `NIFTY_${token}_${date}.ndjson`);
}

function roundTo(val: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(val * f) / f;
}

class TickDeltaEngine extends EventEmitter {
  private started = false;
  private shouldRun = false;
  private connectInFlight = false;
  private forceReloginNext = false;
  private ws: WebSocket | null = null;
  private wsState: TickDeltaWsState = 'PAUSED_CLOSED';
  private consecutiveFailures = 0;
  private lastMessageAtMs = 0;
  private lastPacketSeq: { ts: number; seq: number } | null = null;

  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private schedulerTimer: NodeJS.Timeout | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private emitTimer: NodeJS.Timeout | null = null;

  private activeInst: InstrumentRecord | null = null;
  private summary: PersistedTickSummary | null = null;
  private summaryDirty = false;
  private ndjsonBuffer: string[] = [];
  private lastEmitAtMs = 0;

  // Previous snapshot quote state (kept in memory; cleared on reconnect so reconnect jumps are skipped)
  private prevBid: number | null = null;
  private prevAsk: number | null = null;
  private prevLtp: number | null = null;
  private prevDayVolShares: number | null = null;
  private awaitingPostGapAnchor = false;
  private pendingGapStartEpochMs: number | null = null;
  private pendingGapReason: 'WS_DISCONNECT' | 'RESTART' | null = null;

  private lastDeltaLots = 0;
  private lastMethod: TickClassifyMethod | null = null;
  private lastOi: number | null = null;
  private oiOpen: number | null = null;
  private oiHistory: Array<{ ts: number; oi: number }> = [];
  private lastTotalBidQty = 0;
  private lastTotalAskQty = 0;
  private lastDepthImbalancePct: number | null = null;
  private trackedOptionToken: string | null = null;
  private liveUpdateHandler: ((snap: LiveEngineSnapshot) => void) | null = null;

  /**
   * Subscribes/unsubscribes a single active NIFTY option token (e.g. open paper trade)
   * on the existing Mode 3 SnapQuote socket without affecting futures delta/CVD state.
   */
  setTrackedOptionToken(token: string | null) {
    const clean = token ? token.trim() : null;
    if (clean === this.trackedOptionToken) return;
    const prev = this.trackedOptionToken;
    this.trackedOptionToken = clean;

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (prev) {
        try {
          this.ws.send(
            JSON.stringify({
              correlationID: `opt_unsub_${prev}_${Date.now()}`,
              action: 0,
              params: {
                mode: 3,
                tokenList: [{ exchangeType: EXCHANGE_TYPE_MAP.NFO, tokens: [prev] }],
              },
            }),
          );
        } catch {
          // ignore send error on closing socket
        }
      }
      if (clean) {
        try {
          this.ws.send(
            JSON.stringify({
              correlationID: `opt_sub_${clean}_${Date.now()}`,
              action: 1,
              params: {
                mode: 3,
                tokenList: [{ exchangeType: EXCHANGE_TYPE_MAP.NFO, tokens: [clean] }],
              },
            }),
          );
        } catch {
          // will auto-subscribe on reconnect
        }
      }
    }
  }

  getTrackedOptionToken(): string | null {
    return this.trackedOptionToken;
  }

  isWsConnected(): boolean {
    return this.wsState === 'CONNECTED';
  }

  private ensureDir() {
    if (!fs.existsSync(TICKS_DIR)) {
      fs.mkdirSync(TICKS_DIR, { recursive: true });
    }
  }

  start() {
    if (this.started) return;
    this.started = true;

    this.liveUpdateHandler = (snap: LiveEngineSnapshot) => {
      this.onLiveSnapshot(snap);
    };
    liveEngine.on('update', this.liveUpdateHandler);
    this.onLiveSnapshot(liveEngine.getSnapshot());

    this.schedulerTimer = setInterval(() => {
      this.onSchedulerTick();
    }, 5_000);

    this.saveTimer = setInterval(() => {
      this.persistSummaryIfDirty();
    }, SUMMARY_SAVE_INTERVAL_MS);

    this.flushTimer = setInterval(() => {
      this.flushNdjsonBuffer();
    }, NDJSON_FLUSH_INTERVAL_MS);
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    if (this.liveUpdateHandler) {
      liveEngine.off('update', this.liveUpdateHandler);
      this.liveUpdateHandler = null;
    }
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    if (this.saveTimer) {
      clearInterval(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    this.disconnect('PAUSED_CLOSED');
    this.flushNdjsonBuffer();
    this.persistSummaryIfDirty(true);
  }

  private onLiveSnapshot(snap: LiveEngineSnapshot) {
    const inst = snap.instrument;
    if (!inst || inst.exch_seg !== 'NFO' || inst.name.toUpperCase() !== 'NIFTY') return;

    const changed = !this.activeInst || this.activeInst.token !== inst.token;
    if (changed) {
      this.flushNdjsonBuffer();
      this.persistSummaryIfDirty(true);
      this.activeInst = inst;
      this.loadOrInitTodaySummary(inst, getIstParts().istDay);
      this.lastPacketSeq = null;
      this.resetLiveFlowMetrics();
      this.disconnect('PAUSED_CLOSED');
      this.scheduleEmit(true);
    }

    this.onSchedulerTick();
  }

  private resetLiveFlowMetrics() {
    this.lastDeltaLots = 0;
    this.lastMethod = null;
    this.lastOi = null;
    this.oiOpen = null;
    this.oiHistory = [];
    this.lastTotalBidQty = 0;
    this.lastTotalAskQty = 0;
    this.lastDepthImbalancePct = null;
  }

  private loadOrInitTodaySummary(inst: InstrumentRecord, istDay: string) {
    const file = summaryFilePath(inst.token, istDay);
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as PersistedTickSummary;
        if (parsed && parsed.token === inst.token && parsed.date === istDay && parsed.binsRaw && Array.isArray(parsed.bars1m)) {
          this.summary = parsed;
          if (parsed.lastPacketEpochMs !== null) {
            this.awaitingPostGapAnchor = true;
            this.pendingGapStartEpochMs = parsed.lastPacketEpochMs;
            this.pendingGapReason = 'RESTART';
            this.prevDayVolShares = parsed.lastDayVolShares;
          } else {
            this.awaitingPostGapAnchor = false;
            this.prevDayVolShares = null;
          }
          this.prevBid = null;
          this.prevAsk = null;
          this.prevLtp = parsed.lastLtp;
          return;
        }
      } catch {
        // Fall through to clean init if file unreadable
      }
    }
    this.summary = createEmptySummary(inst, istDay);
    this.prevBid = null;
    this.prevAsk = null;
    this.prevLtp = null;
    this.prevDayVolShares = null;
    this.awaitingPostGapAnchor = false;
    this.pendingGapStartEpochMs = null;
    this.pendingGapReason = null;
  }

  private onSchedulerTick() {
    if (!this.activeInst) return;
    const ist = getIstParts();

    if (this.summary && this.summary.date !== ist.istDay) {
      this.flushNdjsonBuffer();
      this.persistSummaryIfDirty(true);
      this.loadOrInitTodaySummary(this.activeInst, ist.istDay);
      this.lastPacketSeq = null;
      this.resetLiveFlowMetrics();
      this.scheduleEmit(true);
    }

    if (!angelClient.getStatus().configured) {
      if (this.wsState !== 'PAUSED_CLOSED') {
        this.disconnect('PAUSED_CLOSED');
      }
      return;
    }

    const isArmWindow = !ist.isWeekend && ist.minuteOfDay >= 9 * 60 + 14 && ist.minuteOfDay <= 15 * 60 + 44;
    if (isArmWindow) {
      this.connect();
    } else if (this.wsState !== 'PAUSED_CLOSED') {
      this.disconnect('PAUSED_CLOSED');
    }
  }

  private setState(next: TickDeltaWsState) {
    if (this.wsState !== next) {
      this.wsState = next;
      this.scheduleEmit(true);
    }
  }

  private clearTimers() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private connect() {
    if (!this.activeInst) return;
    if (this.shouldRun && (this.wsState === 'CONNECTED' || this.wsState === 'CONNECTING')) {
      return;
    }
    this.shouldRun = true;
    this.consecutiveFailures = 0;
    void this.openSocket();
  }

  private disconnect(finalState: TickDeltaWsState = 'PAUSED_CLOSED') {
    this.shouldRun = false;
    this.connectInFlight = false;
    this.clearTimers();

    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      try {
        sock.removeAllListeners();
        if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
          sock.close(1000, 'Client disconnect');
        }
      } catch {
        try {
          sock.terminate();
        } catch {
          // ignore
        }
      }
    }

    this.setState(finalState);
  }

  private scheduleReconnect(reason: string) {
    if (!this.shouldRun || !this.activeInst) return;
    if (this.reconnectTimer) return;

    if (this.summary?.lastPacketEpochMs !== null && this.summary?.lastPacketEpochMs !== undefined) {
      this.awaitingPostGapAnchor = true;
      this.pendingGapStartEpochMs = this.pendingGapStartEpochMs ?? this.summary.lastPacketEpochMs;
      this.pendingGapReason = this.pendingGapReason ?? 'WS_DISCONNECT';
      this.prevDayVolShares = this.prevDayVolShares ?? this.summary.lastDayVolShares;
    }
    this.prevBid = null;
    this.prevAsk = null;

    const delayMs = BACKOFF_STEPS_MS[Math.min(this.consecutiveFailures, BACKOFF_STEPS_MS.length - 1)];
    this.consecutiveFailures++;
    this.setState('DISCONNECTED');

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.shouldRun && this.activeInst) {
        void this.openSocket();
      }
    }, delayMs);
    void reason;
  }

  private async openSocket() {
    const inst = this.activeInst;
    if (!this.shouldRun || !inst || this.connectInFlight) return;
    this.connectInFlight = true;
    this.setState('CONNECTING');

    const forceRelogin = this.forceReloginNext;
    this.forceReloginNext = false;

    try {
      const creds = await angelClient.getStreamCredentials(forceRelogin);
      if (!this.shouldRun || this.activeInst?.token !== inst.token) {
        this.connectInFlight = false;
        return;
      }

      const exType = EXCHANGE_TYPE_MAP[inst.exch_seg as AngelExchange];
      if (!exType) {
        this.connectInFlight = false;
        return;
      }

      const sock = new WebSocket(SMART_WS_URL, {
        headers: {
          Authorization: `Bearer ${creds.jwtToken}`,
          'x-api-key': creds.apiKey,
          'x-client-code': creds.clientCode,
          'x-feed-token': creds.feedToken,
        },
        handshakeTimeout: 15_000,
      });

      this.ws = sock;
      this.connectInFlight = false;

      sock.on('open', () => {
        if (this.ws !== sock || !this.shouldRun) return;
        this.lastMessageAtMs = Date.now();
        this.consecutiveFailures = 0;
        this.setState('CONNECTED');

        sock.send(
          JSON.stringify({
            correlationID: `td_${inst.token}_${Date.now()}`,
            action: 1,
            params: {
              mode: 3, // SnapQuote: quote + best-5 bid/ask depth
              tokenList: [{ exchangeType: exType, tokens: [inst.token] }],
            },
          }),
        );

        if (this.trackedOptionToken) {
          sock.send(
            JSON.stringify({
              correlationID: `opt_sub_${this.trackedOptionToken}_${Date.now()}`,
              action: 1,
              params: {
                mode: 3,
                tokenList: [{ exchangeType: EXCHANGE_TYPE_MAP.NFO, tokens: [this.trackedOptionToken] }],
              },
            }),
          );
        }

        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => {
          if (this.ws !== sock || sock.readyState !== WebSocket.OPEN) return;
          if (Date.now() - this.lastMessageAtMs > STALE_CONNECTION_MS) {
            try {
              sock.terminate();
            } catch {
              // ignore
            }
            return;
          }
          try {
            sock.send('ping');
          } catch {
            // handled by close
          }
        }, HEARTBEAT_INTERVAL_MS);
      });

      sock.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
        if (this.ws !== sock) return;
        this.lastMessageAtMs = Date.now();
        if (!isBinary) return;

        const buf = Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(data);

        const pkt = parseSmartWsSnapQuotePacket(buf);
        if (!pkt) return;

        // Route active option-trade tick directly & return BEFORE touching futures delta state
        if (this.trackedOptionToken && pkt.token === this.trackedOptionToken) {
          const tickIst = formatIstFromEpoch(pkt.exchangeTimestampMs);
          const bestBid = pkt.bestBid && pkt.bestBid > 0 ? pkt.bestBid : pkt.ltp;
          const bestAsk = pkt.bestAsk && pkt.bestAsk > 0 ? pkt.bestAsk : pkt.ltp;
          const spreadPct = pkt.ltp > 0 && bestAsk >= bestBid ? roundTo(((bestAsk - bestBid) / pkt.ltp) * 100, 2) : 0;
          const optTick: OptionLiveTick = {
            token: pkt.token,
            ltp: pkt.ltp,
            bestBid,
            bestAsk,
            spreadPct,
            tsMs: pkt.exchangeTimestampMs,
            istDay: tickIst.date,
            istTime: tickIst.hhmmss,
          };
          this.emit('optionTick', optTick);
          return;
        }

        if (pkt.token !== inst.token) return;

        if (this.lastPacketSeq) {
          if (pkt.exchangeTimestampMs < this.lastPacketSeq.ts) return;
          if (
            pkt.exchangeTimestampMs === this.lastPacketSeq.ts &&
            pkt.sequenceNumber > 0 &&
            pkt.sequenceNumber <= this.lastPacketSeq.seq
          ) {
            return;
          }
        }
        this.lastPacketSeq = { ts: pkt.exchangeTimestampMs, seq: pkt.sequenceNumber };
        this.handlePacket(pkt);
      });

      sock.on('unexpected-response', (_req, res) => {
        if (this.ws !== sock) return;
        const code = res.statusCode ?? 0;
        if (code === 401 || code === 403) {
          this.forceReloginNext = true;
        }
        this.clearTimers();
        this.ws = null;
        this.scheduleReconnect(`HTTP ${code}`);
      });

      sock.on('error', () => {
        // close event drives reconnection
      });

      sock.on('close', (code) => {
        if (this.ws !== sock) return;
        this.clearTimers();
        this.ws = null;
        if (code === 1008 || code === 4001 || code === 4401) {
          this.forceReloginNext = true;
        }
        if (this.shouldRun) {
          this.scheduleReconnect(`code ${code}`);
        } else {
          this.setState('PAUSED_CLOSED');
        }
      });
    } catch (err) {
      this.connectInFlight = false;
      this.scheduleReconnect(err instanceof Error ? err.message : 'stream error');
    }
  }

  private handlePacket(pkt: SnapQuotePacket) {
    const inst = this.activeInst;
    if (!inst) return;
    const ist = getIstParts();
    const tickIst = formatIstFromEpoch(pkt.exchangeTimestampMs);
    if (tickIst.date !== ist.istDay) return;
    if (tickIst.minuteOfDay < 9 * 60 + 15 || tickIst.minuteOfDay > 15 * 60 + 44) return;

    if (!this.summary || this.summary.date !== ist.istDay) {
      this.loadOrInitTodaySummary(inst, ist.istDay);
    }
    const s = this.summary!;
    const lotsize = inst.lotsize > 0 ? inst.lotsize : 1;

    if (pkt.orientationSwapped) {
      s.orientationSwappedCount++;
    }
    this.lastTotalBidQty = pkt.totalBidQty;
    this.lastTotalAskQty = pkt.totalAskQty;
    this.lastDepthImbalancePct = pkt.depthImbalancePct;
    if (pkt.openInterest !== null && pkt.openInterest > 0) {
      if (this.oiOpen === null) this.oiOpen = pkt.openInterest;
      this.lastOi = pkt.openInterest;
      const lastH = this.oiHistory[this.oiHistory.length - 1];
      if (!lastH || pkt.exchangeTimestampMs - lastH.ts >= 30_000) {
        this.oiHistory.push({ ts: pkt.exchangeTimestampMs, oi: pkt.openInterest });
        const cutoff = pkt.exchangeTimestampMs - 45 * 60_000;
        while (this.oiHistory.length > 0 && this.oiHistory[0].ts < cutoff) {
          this.oiHistory.shift();
        }
      }
    }

    // Handle post-disconnect / restart anchor without fabricating a giant fake delta spike
    let deltaShares = 0;
    let deltaLots = 0;
    let method: TickClassifyMethod = 'UNCLASSIFIED';
    let sign = 0;

    if (this.awaitingPostGapAnchor) {
      const gapStartMs = this.pendingGapStartEpochMs ?? pkt.exchangeTimestampMs;
      const skippedShares =
        this.prevDayVolShares !== null && pkt.volumeForDay > this.prevDayVolShares
          ? pkt.volumeForDay - this.prevDayVolShares
          : 0;
      const skippedLots = skippedShares / lotsize;
      const durationSec = Math.max(0, Math.round((pkt.exchangeTimestampMs - gapStartMs) / 1000));
      if (durationSec >= 2 || skippedLots > 0) {
        s.gaps.push({
          startIst: formatIstFromEpoch(gapStartMs).hhmmss,
          endIst: tickIst.hhmmss,
          durationSec,
          skippedVolLots: roundTo(skippedLots, 2),
          reason: this.pendingGapReason ?? 'WS_DISCONNECT',
        });
        if (s.gaps.length > 50) s.gaps.shift();
        s.skippedGapLots = roundTo(s.skippedGapLots + skippedLots, 2);
      }
      this.awaitingPostGapAnchor = false;
      this.pendingGapStartEpochMs = null;
      this.pendingGapReason = null;
      this.prevDayVolShares = pkt.volumeForDay;
      this.prevBid = pkt.bestBid;
      this.prevAsk = pkt.bestAsk;
      this.prevLtp = pkt.ltp;
      s.lastDayVolShares = pkt.volumeForDay;
      s.lastPacketEpochMs = pkt.exchangeTimestampMs;
      s.lastPacketIst = tickIst.hhmmss;
      s.lastLtp = pkt.ltp;
      s.lastBid = pkt.bestBid;
      s.lastAsk = pkt.bestAsk;
      this.summaryDirty = true;
      this.scheduleEmit(false);
      return;
    }

    if (this.prevDayVolShares === null) {
      // Very first packet of the session — anchor cumulative volume
      this.prevDayVolShares = pkt.volumeForDay;
    } else if (pkt.volumeForDay >= this.prevDayVolShares) {
      deltaShares = pkt.volumeForDay - this.prevDayVolShares;
      this.prevDayVolShares = pkt.volumeForDay;
    } else {
      // Counter reset anomaly — re-anchor without negative delta
      this.prevDayVolShares = pkt.volumeForDay;
    }

    // SmartWebSocket V2 reports NFO futures volumeForDay in shares; convert to lots
    deltaLots = deltaShares > 0 ? deltaShares / lotsize : 0;

    // Lee-Ready / Quote Rule using PREVIOUS snapshot's best bid/ask, with Tick Rule fallback
    if (deltaLots > 0) {
      if (this.prevBid !== null && this.prevAsk !== null && this.prevAsk > this.prevBid) {
        if (pkt.ltp >= this.prevAsk) {
          method = 'QUOTE_BUY';
          sign = 1;
        } else if (pkt.ltp <= this.prevBid) {
          method = 'QUOTE_SELL';
          sign = -1;
        } else {
          const mid = (this.prevBid + this.prevAsk) / 2;
          if (pkt.ltp > mid) {
            method = 'QUOTE_BUY';
            sign = 1;
          } else if (pkt.ltp < mid) {
            method = 'QUOTE_SELL';
            sign = -1;
          }
        }
      }

      if (sign === 0) {
        if (this.prevLtp !== null && pkt.ltp > this.prevLtp) {
          method = 'TICK_BUY';
          sign = 1;
        } else if (this.prevLtp !== null && pkt.ltp < this.prevLtp) {
          method = 'TICK_SELL';
          sign = -1;
        } else if (s.lastSign !== 0) {
          method = s.lastSign > 0 ? 'TICK_BUY' : 'TICK_SELL';
          sign = s.lastSign;
        } else {
          method = 'UNCLASSIFIED';
          sign = 0;
        }
      }

      if (sign !== 0) {
        s.lastSign = sign;
      }
    }

    // Record raw snapshot before advancing prev quotes
    this.ndjsonBuffer.push(
      JSON.stringify({
        ts: pkt.exchangeTimestampMs,
        ist: tickIst.hhmmss,
        ltp: pkt.ltp,
        ltq: pkt.ltq,
        bid: pkt.bestBid,
        ask: pkt.bestAsk,
        bQty: pkt.bestBidQty,
        aQty: pkt.bestAskQty,
        vDay: pkt.volumeForDay,
        dLots: roundTo(deltaLots, 2),
        m: method,
      }),
    );

    // Advance state
    this.prevBid = pkt.bestBid;
    this.prevAsk = pkt.bestAsk;
    this.prevLtp = pkt.ltp;

    s.packetCount++;
    s.lastPacketEpochMs = pkt.exchangeTimestampMs;
    s.lastPacketIst = tickIst.hhmmss;
    s.lastDayVolShares = pkt.volumeForDay;
    s.lastLtp = pkt.ltp;
    s.lastBid = pkt.bestBid;
    s.lastAsk = pkt.bestAsk;
    s.updatedAtIso = new Date().toISOString();

    const signedDelta = sign * deltaLots;
    this.lastDeltaLots = roundTo(signedDelta, 2);
    this.lastMethod = deltaLots > 0 ? method : this.lastMethod;

    if (deltaLots > 0) {
      if (method === 'QUOTE_BUY' || method === 'QUOTE_SELL') {
        s.quoteClassifiedLots = roundTo(s.quoteClassifiedLots + deltaLots, 2);
      } else if (method === 'TICK_BUY' || method === 'TICK_SELL') {
        s.tickClassifiedLots = roundTo(s.tickClassifiedLots + deltaLots, 2);
      } else {
        s.unclassifiedLots = roundTo(s.unclassifiedLots + deltaLots, 2);
      }
      s.cumulativeCvdLots = roundTo(s.cumulativeCvdLots + signedDelta, 2);

      // Update 0.5-pt fine price delta bin
      const key = (Math.round(pkt.ltp / RAW_BIN_STEP) * RAW_BIN_STEP).toFixed(1);
      let bin = s.binsRaw[key];
      if (!bin) {
        bin = { buyLots: 0, sellLots: 0, unclassifiedLots: 0, packets: 0 };
        s.binsRaw[key] = bin;
      }
      if (sign > 0) bin.buyLots = roundTo(bin.buyLots + deltaLots, 2);
      else if (sign < 0) bin.sellLots = roundTo(bin.sellLots + deltaLots, 2);
      else bin.unclassifiedLots = roundTo(bin.unclassifiedLots + deltaLots, 2);
      bin.packets++;
    }

    // Update 1-minute tick-CVD OHLC bar
    const bucketMs = Math.floor(pkt.exchangeTimestampMs / 60_000) * 60_000;
    const lastBar = s.bars1m.length > 0 ? s.bars1m[s.bars1m.length - 1] : null;
    if (lastBar && lastBar.epochMs === bucketMs) {
      lastBar.high = Math.max(lastBar.high, pkt.ltp);
      lastBar.low = Math.min(lastBar.low, pkt.ltp);
      lastBar.close = pkt.ltp;
      lastBar.cvdHigh = Math.max(lastBar.cvdHigh, s.cumulativeCvdLots);
      lastBar.cvdLow = Math.min(lastBar.cvdLow, s.cumulativeCvdLots);
      lastBar.cvdClose = s.cumulativeCvdLots;
      if (deltaLots > 0) {
        lastBar.deltaLots = roundTo(lastBar.deltaLots + signedDelta, 2);
        if (sign > 0) lastBar.buyLots = roundTo(lastBar.buyLots + deltaLots, 2);
        else if (sign < 0) lastBar.sellLots = roundTo(lastBar.sellLots + deltaLots, 2);
        else lastBar.unclassifiedLots = roundTo(lastBar.unclassifiedLots + deltaLots, 2);
      }
      lastBar.packets++;
    } else if (!lastBar || bucketMs > lastBar.epochMs) {
      const openCvd = lastBar ? lastBar.cvdClose : s.cumulativeCvdLots - signedDelta;
      s.bars1m.push({
        minuteIst: tickIst.hhmm,
        epochMs: bucketMs,
        open: pkt.ltp,
        high: pkt.ltp,
        low: pkt.ltp,
        close: pkt.ltp,
        cvdOpen: openCvd,
        cvdHigh: Math.max(openCvd, s.cumulativeCvdLots),
        cvdLow: Math.min(openCvd, s.cumulativeCvdLots),
        cvdClose: s.cumulativeCvdLots,
        deltaLots: roundTo(signedDelta, 2),
        buyLots: sign > 0 ? roundTo(deltaLots, 2) : 0,
        sellLots: sign < 0 ? roundTo(deltaLots, 2) : 0,
        unclassifiedLots: sign === 0 ? roundTo(deltaLots, 2) : 0,
        packets: 1,
      });
    }

    this.summaryDirty = true;
    this.scheduleEmit(false);

    const futTick: FutLiveTick = {
      token: pkt.token,
      ltp: pkt.ltp,
      tsMs: pkt.exchangeTimestampMs,
      istDay: tickIst.date,
      istTime: tickIst.hhmmss,
    };
    this.emit('futTick', futTick);
  }

  private flushNdjsonBuffer() {
    if (this.ndjsonBuffer.length === 0 || !this.summary) return;
    try {
      this.ensureDir();
      const file = ndjsonFilePath(this.summary.token, this.summary.date);
      const chunk = this.ndjsonBuffer.join('\n') + '\n';
      this.ndjsonBuffer = [];
      fs.appendFileSync(file, chunk, 'utf8');
    } catch {
      // keep non-fatal so UI keeps running
    }
  }

  private persistSummaryIfDirty(force = false) {
    if (!this.summary || (!this.summaryDirty && !force)) return;
    try {
      this.ensureDir();
      const file = summaryFilePath(this.summary.token, this.summary.date);
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.summary), 'utf8');
      fs.renameSync(tmp, file);
      this.summaryDirty = false;
    } catch {
      // non-fatal
    }
  }

  private scheduleEmit(immediate: boolean) {
    if (immediate) {
      if (this.emitTimer) {
        clearTimeout(this.emitTimer);
        this.emitTimer = null;
      }
      this.lastEmitAtMs = Date.now();
      this.emit('update', this.getSnapshotView());
      return;
    }
    if (this.emitTimer) return;
    const elapsed = Date.now() - this.lastEmitAtMs;
    const delay = elapsed >= SSE_THROTTLE_MS ? 120 : SSE_THROTTLE_MS - elapsed;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.lastEmitAtMs = Date.now();
      this.emit('update', this.getSnapshotView());
    }, delay);
  }

  getEdgeMetrics(): TickEdgeMetrics {
    const view = this.getSnapshotView({ binStep: 5, timeframe: 5 });
    const nowRef = this.summary?.lastPacketEpochMs ?? Date.now();
    const target15m = nowRef - 15 * 60_000;
    let oi15mRef: number | null = null;
    for (let i = this.oiHistory.length - 1; i >= 0; i--) {
      if (this.oiHistory[i].ts <= target15m) {
        oi15mRef = this.oiHistory[i].oi;
        break;
      }
    }
    const oiChange = this.lastOi !== null && this.oiOpen !== null ? this.lastOi - this.oiOpen : null;
    const oiChangePct = oiChange !== null && this.oiOpen ? roundTo((oiChange / this.oiOpen) * 100, 2) : null;
    const oiChange15m = this.lastOi !== null && oi15mRef !== null ? this.lastOi - oi15mRef : null;

    const bars = view.bars;
    const delta15mLots = bars.slice(-3).reduce((acc, b) => acc + b.deltaLots, 0);

    return {
      wsState: view.wsState,
      hasData: view.hasData,
      packetCount: view.packetCount,
      lastPacketIst: view.lastPacketIst,
      lastLtp: view.lastLtp,
      lastBid: view.lastBid,
      lastAsk: view.lastAsk,
      netDeltaLots: view.netDeltaLots,
      cumulativeCvdLots: view.cumulativeCvdLots,
      delta15mLots: roundTo(delta15mLots, 2),
      quotePct: view.quality.quotePct,
      gapCount: view.quality.gapCount,
      totalGapSec: view.quality.totalGapSec,
      openInterest: view.isLiveToday ? this.lastOi : null,
      oiOpen: view.isLiveToday ? this.oiOpen : null,
      oiChange: view.isLiveToday ? oiChange : null,
      oiChangePct: view.isLiveToday ? oiChangePct : null,
      oiChange15m: view.isLiveToday ? oiChange15m : null,
      totalBidQty: view.isLiveToday ? this.lastTotalBidQty : 0,
      totalAskQty: view.isLiveToday ? this.lastTotalAskQty : 0,
      depthImbalancePct: view.isLiveToday ? this.lastDepthImbalancePct : null,
      deltaPocPrice: view.deltaPocPrice,
    };
  }

  listAvailableDates(): string[] {
    if (!fs.existsSync(TICKS_DIR)) return [];
    const tokenFilter = this.activeInst?.token ?? null;
    const dates = new Set<string>();
    try {
      for (const name of fs.readdirSync(TICKS_DIR)) {
        const m = /^NIFTY_(\d+)_(\d{4}-\d{2}-\d{2})\.summary\.json$/.exec(name);
        if (!m) continue;
        if (tokenFilter && m[1] !== tokenFilter) continue;
        dates.add(m[2]);
      }
    } catch {
      return [];
    }
    return Array.from(dates).sort((a, b) => b.localeCompare(a));
  }

  private loadSummaryForDate(date: string): PersistedTickSummary | null {
    if (this.summary && this.summary.date === date) return this.summary;
    const token = this.activeInst?.token;
    if (token) {
      const p = summaryFilePath(token, date);
      if (fs.existsSync(p)) {
        try {
          return JSON.parse(fs.readFileSync(p, 'utf8')) as PersistedTickSummary;
        } catch {
          return null;
        }
      }
    }
    // Fallback: match any NIFTY summary for that date
    if (!fs.existsSync(TICKS_DIR)) return null;
    try {
      for (const name of fs.readdirSync(TICKS_DIR)) {
        if (name.endsWith(`_${date}.summary.json`) && name.startsWith('NIFTY_')) {
          return JSON.parse(fs.readFileSync(path.join(TICKS_DIR, name), 'utf8')) as PersistedTickSummary;
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  getSnapshotView(opts?: { date?: string; binStep?: number; timeframe?: TickDeltaTimeframe }): TickDeltaSnapshotView {
    const ist = getIstParts();
    const marketPhase = liveEngine.getSnapshot().marketPhase;
    const binStep = opts?.binStep && [1, 2, 5, 10].includes(opts.binStep) ? opts.binStep : 5;
    const timeframe: TickDeltaTimeframe = opts?.timeframe === 1 || opts?.timeframe === 15 ? opts.timeframe : 5;

    const availableDates = this.listAvailableDates();
    const targetDate = opts?.date && /^\d{4}-\d{2}-\d{2}$/.test(opts.date)
      ? opts.date
      : this.summary?.packetCount
        ? this.summary.date
        : availableDates[0] ?? ist.istDay;

    const s = this.loadSummaryForDate(targetDate);
    const isLiveToday = Boolean(s && this.summary && s.date === ist.istDay && s.token === this.summary.token);

    if (!s || s.packetCount === 0) {
      return {
        mode: 'SNAP_QUOTE_MODE3_ESTIMATE',
        label: 'Estimated Live Tick Δ (SnapQuote Mode 3)',
        wsState: this.wsState,
        marketPhase,
        istDay: ist.istDay,
        selectedDate: targetDate,
        isLiveToday: targetDate === ist.istDay,
        availableDates,
        symbol: this.activeInst?.symbol ?? null,
        token: this.activeInst?.token ?? null,
        lotsize: this.activeInst?.lotsize ?? 1,
        binStep,
        timeframe,
        hasData: false,
        packetCount: 0,
        lastPacketIst: null,
        lastLtp: null,
        lastBid: null,
        lastAsk: null,
        lastDeltaLots: 0,
        lastMethod: null,
        totalBuyLots: 0,
        totalSellLots: 0,
        totalUnclassifiedLots: 0,
        netDeltaLots: 0,
        cumulativeCvdLots: 0,
        deltaPocPrice: null,
        deltaPocNetLots: 0,
        quality: {
          quoteClassifiedLots: 0,
          tickClassifiedLots: 0,
          unclassifiedLots: 0,
          skippedGapLots: 0,
          quotePct: 0,
          tickPct: 0,
          unclassifiedPct: 0,
          gapCount: 0,
          totalGapSec: 0,
          orientationSwappedCount: 0,
        },
        gaps: [],
        bins: [],
        bars: [],
        updatedAtIso: new Date().toISOString(),
      };
    }

    // Re-bin fine 0.5-pt map to requested binStep (descending price order for display)
    const grouped = new Map<number, { buy: number; sell: number; uncl: number; packets: number }>();
    let totalBuyLots = 0;
    let totalSellLots = 0;
    let totalUnclassifiedLots = 0;

    for (const [priceStr, raw] of Object.entries(s.binsRaw)) {
      const p = Number(priceStr);
      if (!Number.isFinite(p)) continue;
      const bucket = Math.floor(p / binStep) * binStep;
      let agg = grouped.get(bucket);
      if (!agg) {
        agg = { buy: 0, sell: 0, uncl: 0, packets: 0 };
        grouped.set(bucket, agg);
      }
      agg.buy += raw.buyLots;
      agg.sell += raw.sellLots;
      agg.uncl += raw.unclassifiedLots;
      agg.packets += raw.packets;
      totalBuyLots += raw.buyLots;
      totalSellLots += raw.sellLots;
      totalUnclassifiedLots += raw.unclassifiedLots;
    }

    let deltaPocPrice: number | null = null;
    let deltaPocAbs = -1;
    let deltaPocNetLots = 0;

    const bins: TickDeltaPriceBinView[] = Array.from(grouped.entries())
      .map(([low, agg]) => {
        const net = roundTo(agg.buy - agg.sell, 2);
        const total = roundTo(agg.buy + agg.sell + agg.uncl, 2);
        const price = roundTo(low + binStep / 2, 2);
        if (Math.abs(net) > deltaPocAbs) {
          deltaPocAbs = Math.abs(net);
          deltaPocPrice = price;
          deltaPocNetLots = net;
        }
        return {
          price,
          low: roundTo(low, 2),
          high: roundTo(low + binStep, 2),
          buyLots: roundTo(agg.buy, 2),
          sellLots: roundTo(agg.sell, 2),
          unclassifiedLots: roundTo(agg.uncl, 2),
          netDeltaLots: net,
          totalLots: total,
          packets: agg.packets,
          isDeltaPoc: false,
        };
      })
      .sort((a, b) => b.price - a.price);

    if (deltaPocPrice !== null) {
      for (const b of bins) {
        if (b.price === deltaPocPrice) {
          b.isDeltaPoc = true;
          break;
        }
      }
    }

    // Aggregate 1m tick bars to requested timeframe
    const bars: TickDeltaBarView[] = [];
    if (timeframe === 1) {
      for (const b of s.bars1m) {
        bars.push({
          ...b,
          chartTime: bucketChartTimeIst(s.date, b.minuteIst),
        });
      }
    } else {
      const openMin = 9 * 60 + 15;
      let cur: TickDeltaBarView | null = null;
      let curStart = -1;
      for (const b of s.bars1m) {
        const [h, m] = b.minuteIst.split(':').map(Number);
        const mod = h * 60 + m;
        const bucketStart = openMin + Math.floor((mod - openMin) / timeframe) * timeframe;
        if (bucketStart !== curStart || !cur) {
          const bh = Math.floor(bucketStart / 60);
          const bm = bucketStart % 60;
          const label = `${pad2(bh)}:${pad2(bm)}`;
          curStart = bucketStart;
          cur = {
            minuteIst: label,
            epochMs: b.epochMs,
            chartTime: bucketChartTimeIst(s.date, label),
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
            cvdOpen: b.cvdOpen,
            cvdHigh: b.cvdHigh,
            cvdLow: b.cvdLow,
            cvdClose: b.cvdClose,
            deltaLots: b.deltaLots,
            buyLots: b.buyLots,
            sellLots: b.sellLots,
            unclassifiedLots: b.unclassifiedLots,
            packets: b.packets,
          };
          bars.push(cur);
        } else {
          cur.high = Math.max(cur.high, b.high);
          cur.low = Math.min(cur.low, b.low);
          cur.close = b.close;
          cur.cvdHigh = Math.max(cur.cvdHigh, b.cvdHigh);
          cur.cvdLow = Math.min(cur.cvdLow, b.cvdLow);
          cur.cvdClose = b.cvdClose;
          cur.deltaLots = roundTo(cur.deltaLots + b.deltaLots, 2);
          cur.buyLots = roundTo(cur.buyLots + b.buyLots, 2);
          cur.sellLots = roundTo(cur.sellLots + b.sellLots, 2);
          cur.unclassifiedLots = roundTo(cur.unclassifiedLots + b.unclassifiedLots, 2);
          cur.packets += b.packets;
        }
      }
    }

    const totalClassified = s.quoteClassifiedLots + s.tickClassifiedLots + s.unclassifiedLots;
    const quotePct = totalClassified > 0 ? roundTo((s.quoteClassifiedLots / totalClassified) * 100, 1) : 0;
    const tickPct = totalClassified > 0 ? roundTo((s.tickClassifiedLots / totalClassified) * 100, 1) : 0;
    const unclassifiedPct = totalClassified > 0 ? roundTo((s.unclassifiedLots / totalClassified) * 100, 1) : 0;
    const totalGapSec = s.gaps.reduce((acc, g) => acc + g.durationSec, 0);

    return {
      mode: 'SNAP_QUOTE_MODE3_ESTIMATE',
      label: 'Estimated Live Tick Δ (SnapQuote Mode 3)',
      wsState: this.wsState,
      marketPhase,
      istDay: ist.istDay,
      selectedDate: s.date,
      isLiveToday,
      availableDates,
      symbol: s.symbol,
      token: s.token,
      lotsize: s.lotsize,
      binStep,
      timeframe,
      hasData: true,
      packetCount: s.packetCount,
      lastPacketIst: s.lastPacketIst,
      lastLtp: s.lastLtp,
      lastBid: s.lastBid,
      lastAsk: s.lastAsk,
      lastDeltaLots: isLiveToday ? this.lastDeltaLots : 0,
      lastMethod: isLiveToday ? this.lastMethod : null,
      totalBuyLots: roundTo(totalBuyLots, 2),
      totalSellLots: roundTo(totalSellLots, 2),
      totalUnclassifiedLots: roundTo(totalUnclassifiedLots, 2),
      netDeltaLots: roundTo(totalBuyLots - totalSellLots, 2),
      cumulativeCvdLots: s.cumulativeCvdLots,
      deltaPocPrice,
      deltaPocNetLots,
      quality: {
        quoteClassifiedLots: s.quoteClassifiedLots,
        tickClassifiedLots: s.tickClassifiedLots,
        unclassifiedLots: s.unclassifiedLots,
        skippedGapLots: s.skippedGapLots,
        quotePct,
        tickPct,
        unclassifiedPct,
        gapCount: s.gaps.length,
        totalGapSec,
        orientationSwappedCount: s.orientationSwappedCount,
      },
      gaps: s.gaps,
      bins,
      bars,
      updatedAtIso: s.updatedAtIso,
    };
  }

  getChartDeltaProfiles(binStep = 5): {
    dates: string[];
    profiles: Record<string, TickDeltaChartProfile>;
  } {
    const safeStep = [1, 2, 5, 10].includes(binStep) ? binStep : 5;
    const dates = this.listAvailableDates().slice(0, 35);
    const profiles: Record<string, TickDeltaChartProfile> = {};
    for (const date of dates) {
      const snap = this.getSnapshotView({ date, binStep: safeStep, timeframe: 5 });
      if (!snap.hasData || snap.packetCount <= 0 || snap.bins.length === 0) continue;
      profiles[date] = {
        date,
        binStep: snap.binStep,
        packetCount: snap.packetCount,
        netDeltaLots: snap.netDeltaLots,
        deltaPocPrice: snap.deltaPocPrice,
        deltaPocNetLots: snap.deltaPocNetLots,
        quotePct: snap.quality.quotePct,
        bins: snap.bins.map((b) => ({
          low: b.low,
          high: b.high,
          buyLots: b.buyLots,
          sellLots: b.sellLots,
          netDeltaLots: b.netDeltaLots,
          totalLots: b.totalLots,
        })),
      };
    }
    return { dates: Object.keys(profiles), profiles };
  }
}

export const tickDeltaEngine = new TickDeltaEngine();
