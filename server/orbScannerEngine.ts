import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { angelClient, type CandleBar } from './angelClient.ts';
import { angelWs, type SmartWsTarget, type SmartWsTick, type WsConnectionState } from './angelWs.ts';
import { foUniverse, type FoFutureRecord, type FoOptionRecord, type FoUniverseStatus } from './foUniverse.ts';
import { computeVolumeProfile } from './volumeProfile.ts';

const STATE_FILE = path.resolve(process.cwd(), 'data', 'store', 'orb-scanner-paper.json');
const BARS_CACHE_FILE = path.resolve(process.cwd(), 'data', 'store', 'orb-scanner-bars.json');
const VP_CACHE_FILE = path.resolve(process.cwd(), 'data', 'store', 'orb-scanner-vp-cache.json');
const IST_OFFSET_MS = 330 * 60 * 1000;
const ORB_START_MIN = 9 * 60 + 15; // 09:15 IST
const EOD_EXIT_MIN = 15 * 60 + 15; // 15:15 IST hard square-off
const MAX_ENTRY_MIN = 14 * 60 + 50; // Stop fresh entries after 14:50 IST
const MAX_CLOSED_TRADES = 1500;
const HEARTBEAT_INTERVAL_MS = 20_000;
const STALE_WS_MS = 45_000;
const REST_QUOTE_INTERVAL_MS = 20_000;

export type ScannerStage =
  | 'WAITING_DATA'
  | 'ORB_FORMING'
  | 'SCANNING'
  | 'WATCH_CE'
  | 'WATCH_PE'
  | 'TRIGGERED'
  | 'IN_TRADE'
  | 'EXPIRED'
  | 'SKIPPED';

export interface OrbScannerConfig {
  autoEnabled: boolean;
  startingCapitalRs: number;
  lotsPerTrade: number;
  dailyLossLimitRs: number;
  slBufferAtrMult: number;   // default 0.35 × ATR buffer beyond entry candle Low/High
  breakevenTriggerR: number; // default 1.0R — lock profit + arm trailing only after this move
  breakevenLockR: number;    // default +0.25R cushion to absorb option spread/theta/charges
  trailAtrMult: number;      // default 1.5 × ATR (engaged ONLY after breakeven lock)
  slModelVersion?: number;   // migration marker for data-backed SL defaults
  maxSpreadPct: number;      // default 2.5%
  slippagePerUnitRs: number; // forced 0 (real Ask/Bid fills)
  orbMinutes: number;        // default 30 (5–120, multiple of 5)
  maxWatchCandles: number;   // default 6 (1–30 × 5m candles)
  vwapFilterEnabled: boolean; // default true (above VWAP = CE only, below = PE only)
  vpShiftFilterEnabled: boolean; // default true (2-day VP shifting UP = CE only, DOWN = PE only)
  includeIndices: boolean;
  includeStocks: boolean;
  allowAfterCutoff: boolean;
}

export type VpShiftDirection = 'UP' | 'DOWN' | 'FLAT';

export interface SymbolVpShift {
  d1Date: string;
  d1Poc: number;
  d1Vah: number;
  d1Val: number;
  d2Date: string;
  d2Poc: number;
  d2Vah: number;
  d2Val: number;
  shift: VpShiftDirection;
  pocShiftPct: number;
}

export interface FiveMinBar {
  slotMin: number; // e.g. 555 for 09:15
  timeIst: string; // HH:mm
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closed: boolean;
}

export interface OrbChargeBreakdown {
  brokerageRs: number;
  sttRs: number;
  exchangeTxnRs: number;
  sebiFeeRs: number;
  stampDutyRs: number;
  gstRs: number;
  totalChargesRs: number;
}

export interface ScannerRowView {
  name: string;
  futSymbol: string;
  futToken: string;
  instrumenttype: 'FUTIDX' | 'FUTSTK';
  expiry: string;
  lotsize: number;
  stage: ScannerStage;
  ltp: number;
  dayChangePct: number;
  orbHigh: number | null;
  orbLow: number | null;
  orbRangePct: number | null;
  vwap: number | null;
  vwapBias: 'ABOVE' | 'BELOW' | null;
  vpShift: SymbolVpShift | null;
  atr5m: number | null;
  barsCount: number;
  watchSide: 'CE' | 'PE' | null;
  watchLevel: number | null;
  breakoutTimeIst: string | null;
  candlesWaited: number;
  maxWatchCandles: number;
  atmStrike: number | null;
  atmCeSymbol: string | null;
  atmPeSymbol: string | null;
  lastSignalTimeIst: string | null;
  lastNote: string;
  feedSource: 'WS' | 'REST' | 'NONE';
}

export interface OrbOpenPosition {
  id: string;
  istDay: string;
  name: string;
  instrumenttype: 'FUTIDX' | 'FUTSTK';
  futSymbol: string;
  futToken: string;
  action: 'BUY_CE' | 'BUY_PE';
  optionSymbol: string;
  optionToken: string;
  strike: number;
  expiry: string;
  lotsize: number;
  lots: number;
  qty: number;
  entryTsIso: string;
  entryTimeIst: string;
  rawEntryAsk: number;
  avgEntryPrice: number;
  entrySpreadPct: number;
  capitalDeployedRs: number;
  // Underlying ORB/retest/SL/trailing ATR state
  orbHigh: number;
  orbLow: number;
  retestCandleTimeIst: string;
  retestCandleLow: number;
  retestCandleHigh: number;
  futEntry: number;
  initialFutSl: number;
  activeTrailSl: number;
  peakFutPrice: number;
  atrAtEntry: number;
  currentAtr: number;
  beLocked?: boolean;
  tslActive: boolean;
  // Live quotes & P&L
  currentFutLtp: number;
  currentOptLtp: number;
  currentOptBid: number;
  currentOptAsk: number;
  unrealizedGrossRs: number;
  estExitChargesRs: number;
  unrealizedNetRs: number;
  mfeRs: number;
  maeRs: number;
  feedSource: 'WS' | 'REST';
  lastUpdatedIst: string;
}

export interface OrbClosedTrade {
  id: string;
  istDay: string;
  name: string;
  instrumenttype: 'FUTIDX' | 'FUTSTK';
  futSymbol: string;
  action: 'BUY_CE' | 'BUY_PE';
  optionSymbol: string;
  strike: number;
  expiry: string;
  lotsize: number;
  lots: number;
  qty: number;
  entryTsIso: string;
  entryTimeIst: string;
  exitTsIso: string;
  exitTimeIst: string;
  holdMinutes: number;
  avgEntryPrice: number;
  avgExitPrice: number;
  orbHigh: number;
  orbLow: number;
  futEntry: number;
  futExit: number;
  initialFutSl: number;
  finalTrailSl: number;
  peakFutPrice: number;
  atrAtEntry: number;
  exitReason: 'INITIAL_SL' | 'BREAKEVEN' | 'TRAIL_ATR' | 'EOD' | 'MANUAL' | 'ROLLOVER';
  exitLabel: string;
  grossPnlRs: number;
  charges: OrbChargeBreakdown;
  netPnlRs: number;
  returnPctOnCapital: number;
  mfeRs: number;
  maeRs: number;
}

export interface OrbEquityPoint {
  tsIso: string;
  label: string;
  equityRs: number;
  netPnlRs: number;
}

export interface OrbBucketStat {
  key: string;
  label: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netPnlRs: number;
  avgPnlRs: number;
}

export interface OrbAnalytics {
  totalTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  grossPnlRs: number;
  totalChargesRs: number;
  netPnlRs: number;
  returnPct: number;
  profitFactor: number | null;
  expectancyRs: number;
  avgWinRs: number;
  avgLossRs: number;
  bestTradeRs: number;
  worstTradeRs: number;
  avgHoldMinutes: number;
  maxDrawdownRs: number;
  maxDrawdownPct: number;
  bySide: OrbBucketStat[];
  byCategory: OrbBucketStat[];
  byExitReason: OrbBucketStat[];
  equityCurve: OrbEquityPoint[];
}

export interface OrbEventLog {
  id: string;
  istTime: string;
  name: string;
  kind: 'WATCH' | 'ENTRY' | 'EXIT' | 'SKIP' | 'EXPIRE' | 'INFO';
  message: string;
}

export interface OrbScannerSnapshot {
  config: OrbScannerConfig;
  universe: FoUniverseStatus;
  wsState: 'DISCONNECTED' | 'CONNECTING' | 'CONNECTED' | 'ERROR';
  marketPhase: 'PRE_MARKET' | 'LIVE' | 'POST_CLOSE' | 'WEEKEND';
  istDay: string;
  updatedIst: string;
  updatedAtIso: string;
  backfill: {
    running: boolean;
    done: number;
    total: number;
    lastCompletedIst: string | null;
    error: string | null;
  };
  vpSync: {
    running: boolean;
    done: number;
    total: number;
    lastCompletedIst: string | null;
    error: string | null;
  };
  summary: {
    totalSymbols: number;
    orbFormingCount: number;
    scanningCount: number;
    watchCount: number;
    inTradeCount: number;
    triggeredCount: number;
    expiredCount: number;
    skippedCount: number;
    startingCapitalRs: number;
    cashBalanceRs: number;
    capitalDeployedRs: number;
    unrealizedNetRs: number;
    realizedNetPnlRs: number;
    equityRs: number;
    todayTrades: number;
    todayWins: number;
    todayLosses: number;
    todayNetPnlRs: number;
    dailyLocked: boolean;
    dailyLockReason: string | null;
  };
  openPositions: OrbOpenPosition[];
  rows: ScannerRowView[];
  closedTrades: OrbClosedTrade[];
  analytics: OrbAnalytics;
  events: OrbEventLog[];
}

interface SymbolRuntimeState {
  fut: FoFutureRecord;
  istDay: string;
  ltp: number;
  prevClose: number;
  lastFeed: 'WS' | 'REST' | 'NONE';
  orbHigh: number | null;
  orbLow: number | null;
  orbFinalized: boolean;
  atr14: number | null;
  bars: FiveMinBar[];
  currentBar: FiveMinBar | null;
  stage: ScannerStage;
  watchSide: 'CE' | 'PE' | null;
  watchLevel: number | null;
  breakoutTimeIst: string | null;
  breakoutSlotMin: number | null;
  candlesWaited: number;
  tradedToday: boolean;
  lastSignalTimeIst: string | null;
  lastNote: string;
  lastTickMs: number;
  lastCumVol: number;
  angelVwap: number | null; // Official Angel One exchange VWAP (ATP / avgPrice)
  vpShift: SymbolVpShift | null; // Last 2 completed trading days Volume Profile migration
}

interface PersistedState {
  version: number;
  config: OrbScannerConfig;
  createdAtIso: string;
  openPositions: OrbOpenPosition[];
  closedTrades: OrbClosedTrade[];
}

const DEFAULT_CONFIG: OrbScannerConfig = {
  autoEnabled: true,
  startingCapitalRs: 200_000,
  lotsPerTrade: 1,
  dailyLossLimitRs: 10_000,
  slBufferAtrMult: 0.35,
  breakevenTriggerR: 1.0,
  breakevenLockR: 0.25,
  trailAtrMult: 1.5,
  slModelVersion: 2,
  maxSpreadPct: 2.5,
  slippagePerUnitRs: 0,
  orbMinutes: 30,
  maxWatchCandles: 6,
  vwapFilterEnabled: true,
  vpShiftFilterEnabled: true,
  includeIndices: true,
  includeStocks: true,
  allowAfterCutoff: false,
};

function normalizeOrbMinutes(val: number): number {
  if (!Number.isFinite(val)) return 30;
  const snapped = Math.round(val / 5) * 5;
  return Math.max(5, Math.min(120, snapped));
}

function normalizeWatchCandles(val: number): number {
  if (!Number.isFinite(val)) return 6;
  return Math.max(1, Math.min(30, Math.round(val)));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function shiftDateIso(dateIso: string, deltaDays: number): string {
  const [y, m, d] = dateIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

export function computeTwoDayVpShift(
  d1Date: string,
  d1Bars: CandleBar[],
  d2Date: string,
  d2Bars: CandleBar[],
  tickSize: number,
): SymbolVpShift | null {
  if (d1Bars.length === 0 || d2Bars.length === 0) return null;
  const vpConfig = {
    rowsLayout: 'number_of_rows' as const,
    rowSize: 100,
    valueAreaPct: 70,
    vaExpansion: 'two_row' as const,
    pocTieBreak: 'center' as const,
    tickSize: tickSize > 0 ? tickSize : 0.05,
    snapToTick: true,
  };
  const vp1 = computeVolumeProfile(d1Bars, vpConfig).summary;
  const vp2 = computeVolumeProfile(d2Bars, vpConfig).summary;
  const pocShiftPct = vp1.poc > 0 ? round2(((vp2.poc - vp1.poc) / vp1.poc) * 100) : 0;

  let shift: VpShiftDirection = 'FLAT';
  if (vp2.poc > vp1.poc && vp2.vah >= vp1.vah && vp2.val >= vp1.val && (vp2.vah > vp1.vah || vp2.val > vp1.val)) {
    shift = 'UP';
  } else if (vp2.poc < vp1.poc && vp2.vah <= vp1.vah && vp2.val <= vp1.val && (vp2.vah < vp1.vah || vp2.val < vp1.val)) {
    shift = 'DOWN';
  }

  return {
    d1Date,
    d1Poc: round2(vp1.poc),
    d1Vah: round2(vp1.vah),
    d1Val: round2(vp1.val),
    d2Date,
    d2Poc: round2(vp2.poc),
    d2Vah: round2(vp2.vah),
    d2Val: round2(vp2.val),
    shift,
    pocShiftPct,
  };
}

/**
 * Computes intraday futures VWAP from 09:15 IST using typical price (H+L+C)/3 × volume.
 * Falls back to equal-weighted typical price when all volumes are 0.
 */
function computeSessionVwap(bars: FiveMinBar[], currentBar?: FiveMinBar | null): number | null {
  let pvSum = 0;
  let volSum = 0;
  let tpSum = 0;
  let count = 0;

  const accumulate = (b: FiveMinBar) => {
    if (b.slotMin < ORB_START_MIN) return;
    const tp = (b.high + b.low + b.close) / 3;
    if (!Number.isFinite(tp) || tp <= 0) return;
    const v = Number.isFinite(b.volume) && b.volume > 0 ? b.volume : 0;
    pvSum += tp * v;
    volSum += v;
    tpSum += tp;
    count++;
  };

  for (const b of bars) accumulate(b);
  if (currentBar && !bars.some((b) => b.slotMin === currentBar.slotMin)) {
    accumulate(currentBar);
  }

  if (count === 0) return null;
  if (volSum > 0) return round2(pvSum / volSum);
  return round2(tpSum / count);
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function getIstParts(ms = Date.now()) {
  const ist = new Date(ms + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const m = pad2(ist.getUTCMonth() + 1);
  const d = pad2(ist.getUTCDate());
  const hh = ist.getUTCHours();
  const mm = ist.getUTCMinutes();
  const ss = ist.getUTCSeconds();
  const dow = ist.getUTCDay();
  return {
    istDay: `${y}-${m}-${d}`,
    istTime: `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`,
    hhmm: `${pad2(hh)}:${pad2(mm)}`,
    minuteOfDay: hh * 60 + mm,
    dow,
  };
}

function formatSlotMin(slotMin: number): string {
  return `${pad2(Math.floor(slotMin / 60))}:${pad2(slotMin % 60)}`;
}

function minuteOfDayFromIst(istTime: string): number {
  const [h, m] = istTime.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 0;
  return h * 60 + m;
}

function getMarketPhase(ms = Date.now()): 'PRE_MARKET' | 'LIVE' | 'POST_CLOSE' | 'WEEKEND' {
  const { dow, minuteOfDay } = getIstParts(ms);
  if (dow === 0 || dow === 6) return 'WEEKEND';
  if (minuteOfDay < ORB_START_MIN) return 'PRE_MARKET';
  if (minuteOfDay <= 15 * 60 + 30) return 'LIVE';
  return 'POST_CLOSE';
}

function computeOptionCharges(buyTurnover: number, sellTurnover: number, orderCount: number): OrbChargeBreakdown {
  const totalTurnover = Math.max(0, buyTurnover + sellTurnover);
  const brokerageRs = orderCount * 20;
  const sttRs = sellTurnover * 0.001; // 0.1% sell side (NSE Options)
  const exchangeTxnRs = totalTurnover * 0.0003503; // 0.03503% NSE Options
  const sebiFeeRs = totalTurnover * 0.000001; // ₹10 / Cr
  const stampDutyRs = buyTurnover * 0.00003; // 0.003% buy side
  const gstRs = (brokerageRs + exchangeTxnRs + sebiFeeRs) * 0.18;
  const totalChargesRs = brokerageRs + sttRs + exchangeTxnRs + sebiFeeRs + stampDutyRs + gstRs;
  return {
    brokerageRs: round2(brokerageRs),
    sttRs: round2(sttRs),
    exchangeTxnRs: round2(exchangeTxnRs),
    sebiFeeRs: round2(sebiFeeRs),
    stampDutyRs: round2(stampDutyRs),
    gstRs: round2(gstRs),
    totalChargesRs: round2(totalChargesRs),
  };
}

function computeWilderAtr14(bars: FiveMinBar[]): number | null {
  if (bars.length === 0) return null;
  const trs: number[] = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (i === 0) {
      trs.push(Math.max(0.05, b.high - b.low));
    } else {
      const pc = bars[i - 1].close;
      trs.push(Math.max(0.05, b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc)));
    }
  }
  const period = 14;
  if (trs.length < period) {
    const sum = trs.reduce((a, v) => a + v, 0);
    return round2(sum / trs.length);
  }
  let atr = trs.slice(0, period).reduce((a, v) => a + v, 0) / period;
  for (let i = period; i < trs.length; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
  }
  return round2(atr);
}

function aggregateOneMinToFiveMin(oneMinBars: CandleBar[]): FiveMinBar[] {
  const map = new Map<number, FiveMinBar>();
  for (const b of oneMinBars) {
    const m = minuteOfDayFromIst(b.timeIst);
    if (m < ORB_START_MIN || m > 15 * 60 + 29) continue;
    const slot = Math.floor(m / 5) * 5;
    const existing = map.get(slot);
    if (!existing) {
      map.set(slot, {
        slotMin: slot,
        timeIst: formatSlotMin(slot),
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
        closed: true,
      });
    } else {
      if (b.high > existing.high) existing.high = b.high;
      if (b.low < existing.low) existing.low = b.low;
      existing.close = b.close;
      existing.volume += b.volume;
    }
  }
  return Array.from(map.values()).sort((a, b) => a.slotMin - b.slotMin);
}

function parseSmartWsPacket(buf: Buffer): {
  token: string;
  ltp: number;
  bestBid: number;
  bestAsk: number;
  volumeForDay: number;
} | null {
  if (buf.length < 51) return null;
  const subMode = buf.readUInt8(0);
  const rawToken = buf.subarray(2, 27);
  const nullIdx = rawToken.indexOf(0);
  const token = rawToken.subarray(0, nullIdx >= 0 ? nullIdx : 25).toString('utf8').trim();
  if (!token) return null;

  const ltpPaise = buf.readInt32LE(43);
  const ltp = ltpPaise > 0 ? ltpPaise / 100 : 0;
  if (ltp <= 0) return null;

  let volumeForDay = 0;
  if ((subMode === 2 || subMode === 3) && buf.length >= 75) {
    const vol = Number(buf.readBigInt64LE(67));
    if (Number.isFinite(vol) && vol >= 0) volumeForDay = vol;
  }

  let bestBid = 0;
  let bestAsk = 0;
  if (subMode === 3 && buf.length >= 347) {
    let buyMax = 0;
    let sellMin = Infinity;
    for (let i = 0; i < 5; i++) {
      const off = 147 + i * 20;
      const flag = buf.readInt16LE(off);
      const price = Number(buf.readBigInt64LE(off + 10)) / 100;
      if (price <= 0) continue;
      if (flag === 0) {
        if (price > buyMax) buyMax = price;
      } else {
        if (price < sellMin) sellMin = price;
      }
    }
    for (let i = 5; i < 10; i++) {
      const off = 147 + i * 20;
      const flag = buf.readInt16LE(off);
      const price = Number(buf.readBigInt64LE(off + 10)) / 100;
      if (price <= 0) continue;
      if (flag === 0) {
        if (price > buyMax) buyMax = price;
      } else {
        if (price < sellMin) sellMin = price;
      }
    }
    bestBid = buyMax > 0 ? buyMax : 0;
    bestAsk = Number.isFinite(sellMin) && sellMin > 0 ? sellMin : 0;
    if (bestBid > 0 && bestAsk > 0 && bestBid > bestAsk) {
      const tmp = bestBid;
      bestBid = bestAsk;
      bestAsk = tmp;
    }
  }

  return { token, ltp, bestBid, bestAsk, volumeForDay };
}

function buildBuckets(
  trades: OrbClosedTrade[],
  keyFn: (t: OrbClosedTrade) => { key: string; label: string },
): OrbBucketStat[] {
  const map = new Map<string, { label: string; trades: number; wins: number; losses: number; net: number }>();
  for (const t of trades) {
    const { key, label } = keyFn(t);
    const cur = map.get(key) ?? { label, trades: 0, wins: 0, losses: 0, net: 0 };
    cur.trades++;
    if (t.netPnlRs > 0) cur.wins++;
    else if (t.netPnlRs < 0) cur.losses++;
    cur.net += t.netPnlRs;
    map.set(key, cur);
  }
  return Array.from(map.entries())
    .map(([key, v]) => ({
      key,
      label: v.label,
      trades: v.trades,
      wins: v.wins,
      losses: v.losses,
      winRatePct: v.trades > 0 ? round2((v.wins / v.trades) * 100) : 0,
      netPnlRs: Math.round(v.net),
      avgPnlRs: v.trades > 0 ? Math.round(v.net / v.trades) : 0,
    }))
    .sort((a, b) => b.netPnlRs - a.netPnlRs);
}

class OrbScannerEngine extends EventEmitter {
  private config: OrbScannerConfig = { ...DEFAULT_CONFIG };
  private createdAtIso = new Date().toISOString();
  private states = new Map<string, SymbolRuntimeState>(); // key = futToken
  private openPositions: OrbOpenPosition[] = [];
  private closedTrades: OrbClosedTrade[] = [];
  private events: OrbEventLog[] = [];
  private pendingEntryTokens = new Set<string>();
  private subscribedOptTokens = new Set<string>();

  private wsState: 'DISCONNECTED' | 'CONNECTING' | 'CONNECTED' | 'ERROR' = 'DISCONNECTED';
  private restPollTimer: NodeJS.Timeout | null = null;
  private clockTimer: NodeJS.Timeout | null = null;
  private barsSaveTimer: NodeJS.Timeout | null = null;
  private barsDirty = false;
  private shouldRun = false;
  private started = false;
  private currentIstDay = '';
  private lastSnapshotEmitMs = 0;
  private onSharedTickBound: (tick: SmartWsTick) => void;
  private onSharedStatusBound: (state: WsConnectionState) => void;

  private backfill = {
    running: false,
    done: 0,
    total: 0,
    lastCompletedIst: null as string | null,
    error: null as string | null,
  };
  private lastBackfillAttemptDay = '';
  private vpSync = {
    running: false,
    done: 0,
    total: 0,
    lastCompletedIst: null as string | null,
    error: null as string | null,
  };
  private lastVpSyncDay = '';
  private vpCacheByToken = new Map<string, SymbolVpShift>();

  constructor() {
    super();
    this.onSharedTickBound = (tick) => {
      if (!this.shouldRun || tick.ltp <= 0) return;
      const ist = getIstParts(tick.exchangeTimestampMs || Date.now());
      this.handleLiveTick(
        tick.token,
        tick.ltp,
        0,
        0,
        tick.volumeForDay,
        Date.now(),
        ist.istDay,
        ist.istTime,
        'WS',
        tick.atp,
      );
    };
    this.onSharedStatusBound = (state) => {
      this.syncWsStateFromShared(state);
    };
    this.loadFromDisk();
  }

  private loadFromDisk() {
    try {
      if (!fs.existsSync(STATE_FILE)) return;
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as Partial<PersistedState>;
      if (raw.config) {
        const legacy = raw.config as Partial<OrbScannerConfig> & Record<string, unknown>;
        const upgradeSl = (legacy.slModelVersion ?? 0) < 2;
        const { maxOpenPositions: _dropMaxPos, maxTradesPerDay: _dropMaxTrades, ...cleanRaw } = legacy;
        void _dropMaxPos;
        void _dropMaxTrades;
        this.config = {
          ...DEFAULT_CONFIG,
          ...cleanRaw,
          slBufferAtrMult: upgradeSl ? DEFAULT_CONFIG.slBufferAtrMult : (legacy.slBufferAtrMult ?? DEFAULT_CONFIG.slBufferAtrMult),
          breakevenTriggerR: upgradeSl ? DEFAULT_CONFIG.breakevenTriggerR : (legacy.breakevenTriggerR ?? DEFAULT_CONFIG.breakevenTriggerR),
          breakevenLockR: upgradeSl ? DEFAULT_CONFIG.breakevenLockR : (legacy.breakevenLockR ?? DEFAULT_CONFIG.breakevenLockR),
          trailAtrMult: upgradeSl ? DEFAULT_CONFIG.trailAtrMult : (legacy.trailAtrMult ?? DEFAULT_CONFIG.trailAtrMult),
          slModelVersion: 2,
          orbMinutes: normalizeOrbMinutes(raw.config.orbMinutes ?? DEFAULT_CONFIG.orbMinutes),
          maxWatchCandles: normalizeWatchCandles(raw.config.maxWatchCandles ?? DEFAULT_CONFIG.maxWatchCandles),
          vwapFilterEnabled: raw.config.vwapFilterEnabled !== undefined ? Boolean(raw.config.vwapFilterEnabled) : DEFAULT_CONFIG.vwapFilterEnabled,
          vpShiftFilterEnabled: raw.config.vpShiftFilterEnabled !== undefined ? Boolean(raw.config.vpShiftFilterEnabled) : DEFAULT_CONFIG.vpShiftFilterEnabled,
          slippagePerUnitRs: 0,
        };
      }
      if (typeof raw.createdAtIso === 'string' && raw.createdAtIso) {
        this.createdAtIso = raw.createdAtIso;
      }
      if (Array.isArray(raw.closedTrades)) {
        this.closedTrades = raw.closedTrades.slice(0, MAX_CLOSED_TRADES);
      }
      if (Array.isArray(raw.openPositions)) {
        this.openPositions = raw.openPositions.map((p) => ({
          ...p,
          beLocked: Boolean(p.beLocked),
        }));
      }
    } catch {
      // start fresh cleanly
    }
  }

  private saveToDisk() {
    try {
      fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
      const tmp = `${STATE_FILE}.tmp`;
      const payload: PersistedState = {
        version: 1,
        config: this.config,
        createdAtIso: this.createdAtIso,
        openPositions: this.openPositions,
        closedTrades: this.closedTrades,
      };
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, STATE_FILE);
    } catch {
      // non-fatal
    }
  }

  private scheduleBarsSave() {
    this.barsDirty = true;
    if (this.barsSaveTimer) return;
    this.barsSaveTimer = setTimeout(() => {
      this.barsSaveTimer = null;
      if (this.barsDirty) this.saveBarsCacheToDisk();
    }, 15_000);
  }

  private saveBarsCacheToDisk() {
    this.barsDirty = false;
    try {
      const todayIst = this.currentIstDay || getIstParts().istDay;
      const entries: Record<
        string,
        {
          istDay: string;
          orbHigh: number | null;
          orbLow: number | null;
          orbFinalized: boolean;
          atr14: number | null;
          bars: FiveMinBar[];
          currentBar: FiveMinBar | null;
          stage: ScannerStage;
          watchSide: 'CE' | 'PE' | null;
          watchLevel: number | null;
          breakoutTimeIst: string | null;
          breakoutSlotMin: number | null;
          candlesWaited: number;
          lastNote: string;
          ltp: number;
          prevClose: number;
          angelVwap?: number | null;
        }
      > = {};

      for (const [tok, st] of this.states.entries()) {
        if (st.istDay !== todayIst) continue;
        if (st.bars.length === 0 && !st.currentBar && !st.orbHigh && !st.angelVwap) continue;
        entries[tok] = {
          istDay: st.istDay,
          orbHigh: st.orbHigh,
          orbLow: st.orbLow,
          orbFinalized: st.orbFinalized,
          atr14: st.atr14,
          bars: st.bars,
          currentBar: st.currentBar,
          stage: st.stage,
          watchSide: st.watchSide,
          watchLevel: st.watchLevel,
          breakoutTimeIst: st.breakoutTimeIst,
          breakoutSlotMin: st.breakoutSlotMin,
          candlesWaited: st.candlesWaited,
          lastNote: st.lastNote,
          ltp: st.ltp,
          prevClose: st.prevClose,
          angelVwap: st.angelVwap,
        };
      }

      fs.mkdirSync(path.dirname(BARS_CACHE_FILE), { recursive: true });
      const tmp = `${BARS_CACHE_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ istDay: todayIst, entries }), 'utf8');
      fs.renameSync(tmp, BARS_CACHE_FILE);
    } catch {
      // non-fatal
    }
  }

  private hydrateBarsCacheFromDisk(): number {
    try {
      if (!fs.existsSync(BARS_CACHE_FILE)) return 0;
      const todayIst = getIstParts().istDay;
      const raw = JSON.parse(fs.readFileSync(BARS_CACHE_FILE, 'utf8')) as {
        istDay?: string;
        entries?: Record<string, {
          istDay: string;
          orbHigh: number | null;
          orbLow: number | null;
          orbFinalized: boolean;
          atr14: number | null;
          bars: FiveMinBar[];
          currentBar: FiveMinBar | null;
          stage: ScannerStage;
          watchSide: 'CE' | 'PE' | null;
          watchLevel: number | null;
          breakoutTimeIst: string | null;
          breakoutSlotMin: number | null;
          candlesWaited: number;
          lastNote: string;
          ltp: number;
          prevClose: number;
          angelVwap?: number | null;
        }>;
      };
      if (raw.istDay !== todayIst || !raw.entries) return 0;

      const openByToken = new Set(this.openPositions.map((p) => p.futToken));
      let restored = 0;
      for (const [tok, cached] of Object.entries(raw.entries)) {
        const st = this.states.get(tok);
        if (!st || cached.istDay !== todayIst) continue;
        st.istDay = cached.istDay;
        st.orbHigh = cached.orbHigh;
        st.orbLow = cached.orbLow;
        st.orbFinalized = cached.orbFinalized;
        st.atr14 = cached.atr14;
        st.bars = Array.isArray(cached.bars) ? cached.bars : [];
        st.currentBar = cached.currentBar ?? null;
        st.watchSide = cached.watchSide ?? null;
        st.watchLevel = cached.watchLevel ?? null;
        st.breakoutTimeIst = cached.breakoutTimeIst ?? null;
        st.breakoutSlotMin = cached.breakoutSlotMin ?? null;
        st.candlesWaited = cached.candlesWaited ?? 0;
        if (cached.ltp > 0 && st.ltp <= 0) st.ltp = cached.ltp;
        if (cached.prevClose > 0 && st.prevClose <= 0) st.prevClose = cached.prevClose;
        if (typeof cached.angelVwap === 'number' && cached.angelVwap > 0) st.angelVwap = cached.angelVwap;
        if (openByToken.has(tok)) {
          st.stage = 'IN_TRADE';
        } else if (!st.tradedToday) {
          st.stage = cached.stage;
          st.lastNote = cached.lastNote || st.lastNote;
        }
        restored++;
      }
      if (restored > 0) {
        this.recomputeAllStatesFromBars();
      }
      return restored;
    } catch {
      return 0;
    }
  }

  private saveVpCacheToDisk(complete = false) {
    try {
      const todayIst = this.currentIstDay || getIstParts().istDay;
      const entries: Record<string, SymbolVpShift> = {};
      for (const [tok, vp] of this.vpCacheByToken.entries()) {
        entries[tok] = vp;
      }
      fs.mkdirSync(path.dirname(VP_CACHE_FILE), { recursive: true });
      const tmp = `${VP_CACHE_FILE}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ istDay: todayIst, complete, updatedAtIso: new Date().toISOString(), entries }),
        'utf8',
      );
      fs.renameSync(tmp, VP_CACHE_FILE);
    } catch {
      // non-fatal
    }
  }

  private hydrateVpCacheFromDisk(): number {
    try {
      if (!fs.existsSync(VP_CACHE_FILE)) return 0;
      const todayIst = getIstParts().istDay;
      const raw = JSON.parse(fs.readFileSync(VP_CACHE_FILE, 'utf8')) as {
        istDay?: string;
        complete?: boolean;
        entries?: Record<string, SymbolVpShift>;
      };
      if (raw.istDay !== todayIst || !raw.entries) return 0;
      let count = 0;
      for (const [tok, vp] of Object.entries(raw.entries)) {
        if (!vp || !vp.d1Date || !vp.d2Date || (vp.shift !== 'UP' && vp.shift !== 'DOWN' && vp.shift !== 'FLAT')) continue;
        this.vpCacheByToken.set(tok, vp);
        const st = this.states.get(tok);
        if (st) {
          st.vpShift = vp;
          count++;
        }
      }
      const hasMissingEnabled = Array.from(this.states.values()).some(
        (s) => this.isTypeEnabled(s.fut.instrumenttype) && !s.vpShift,
      );
      if (raw.complete === true && !hasMissingEnabled && count > 0) {
        this.lastVpSyncDay = todayIst;
        this.vpSync.lastCompletedIst = getIstParts().istTime;
      } else {
        this.lastVpSyncDay = '';
      }
      return count;
    } catch {
      return 0;
    }
  }

  private syncWsStateFromShared(state: WsConnectionState) {
    if (state === 'CONNECTED') {
      this.wsState = 'CONNECTED';
    } else if (state === 'CONNECTING') {
      this.wsState = 'CONNECTING';
    } else {
      this.wsState = 'DISCONNECTED';
    }
    this.emitUpdate(true);
  }

  private pushEvent(kind: OrbEventLog['kind'], name: string, message: string, istTime = getIstParts().istTime) {
    this.events.unshift({
      id: `EV_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      istTime,
      name,
      kind,
      message,
    });
    if (this.events.length > 80) {
      this.events.length = 80;
    }
  }

  private emitUpdate(force = false) {
    const now = Date.now();
    if (!force && now - this.lastSnapshotEmitMs < 1_500) return;
    this.lastSnapshotEmitMs = now;
    this.emit('update', this.getSnapshot());
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.shouldRun = true;
    this.currentIstDay = getIstParts().istDay;

    angelWs.on('tick', this.onSharedTickBound);
    angelWs.on('status', this.onSharedStatusBound);
    this.syncWsStateFromShared(angelWs.getState());

    void this.initializeUniverseAndFeed();

    this.clockTimer = setInterval(() => {
      if (!this.shouldRun) return;
      const ist = getIstParts();
      if (ist.istDay !== this.currentIstDay) {
        this.handleDayRollover(ist.istDay, ist.istTime);
      }
      this.checkPendingBarCloses(ist.istDay, ist.minuteOfDay, ist.istTime);
      this.checkEodSquareOff(ist.istDay, ist.minuteOfDay, ist.istTime);
      if (
        getMarketPhase() === 'LIVE' &&
        ist.minuteOfDay >= ORB_START_MIN + 7 &&
        this.lastBackfillAttemptDay !== ist.istDay &&
        !this.backfill.running &&
        angelClient.getStatus().configured
      ) {
        const hasMissingBars = Array.from(this.states.values()).some(
          (s) => this.isTypeEnabled(s.fut.instrumenttype) && s.bars.length === 0,
        );
        if (hasMissingBars) {
          void this.backfillTodayBars();
        }
      }
      this.syncWsStateFromShared(angelWs.getState());
    }, 5_000);

    this.restPollTimer = setInterval(() => {
      if (!this.shouldRun) return;
      void this.pollRestQuotesIfNeeded();
    }, REST_QUOTE_INTERVAL_MS);
  }

  stop() {
    this.shouldRun = false;
    angelWs.off('tick', this.onSharedTickBound);
    angelWs.off('status', this.onSharedStatusBound);
    if (this.clockTimer) clearInterval(this.clockTimer);
    if (this.restPollTimer) clearInterval(this.restPollTimer);
    if (this.barsSaveTimer) {
      clearTimeout(this.barsSaveTimer);
      this.barsSaveTimer = null;
    }
    this.clockTimer = null;
    this.restPollTimer = null;
    if (this.barsDirty) this.saveBarsCacheToDisk();
    this.wsState = 'DISCONNECTED';
  }

  private async initializeUniverseAndFeed() {
    try {
      await foUniverse.ensureLoaded(false);
      this.syncRuntimeStatesWithUniverse();
      const vpRestored = this.hydrateVpCacheFromDisk();
      if (vpRestored > 0) {
        this.pushEvent('INFO', 'VP_CACHE', `Restored 2-day Volume Profile shift for ${vpRestored} symbols from disk`);
      }
      const restored = this.hydrateBarsCacheFromDisk();
      if (restored > 0) {
        this.pushEvent('INFO', 'CACHE', `Restored today's intraday ORB levels for ${restored} symbols from disk`);
      }
      this.syncSharedWsTargets();
      this.emitUpdate(true);

      if (!angelClient.getStatus().configured) return;

      await this.pollAllFuturesRestQuotes();
      const phase = getMarketPhase();
      const ist = getIstParts();
      if (phase === 'LIVE') {
        this.syncSharedWsTargets();
        if (ist.minuteOfDay >= ORB_START_MIN + 5 && this.lastBackfillAttemptDay !== ist.istDay) {
          await this.backfillTodayBars();
        }
      }
      if (this.lastVpSyncDay !== ist.istDay) {
        void this.refreshVolumeProfiles(false);
      }
    } catch (err) {
      this.pushEvent('INFO', 'UNIVERSE', `Universe load pending: ${err instanceof Error ? err.message : 'retry queued'}`);
      this.emitUpdate(true);
    }
  }

  async refreshUniverse(): Promise<OrbScannerSnapshot> {
    await foUniverse.ensureLoaded(true);
    this.syncRuntimeStatesWithUniverse();
    this.syncSharedWsTargets();
    this.pushEvent('INFO', 'UNIVERSE', `Refreshed ${foUniverse.getStatus().futuresCount} live NFO F&O symbols from Angel One`);
    if (angelClient.getStatus().configured) {
      void this.pollAllFuturesRestQuotes();
    }
    this.emitUpdate(true);
    return this.getSnapshot();
  }

  private syncRuntimeStatesWithUniverse() {
    const todayIst = getIstParts().istDay;
    const futs = foUniverse.getAllFutures();
    const activeTokens = new Set<string>();
    const openByToken = new Set(this.openPositions.map((p) => p.futToken));
    const tradedNamesToday = new Set(
      [...this.openPositions, ...this.closedTrades]
        .filter((t) => t.istDay === todayIst)
        .map((t) => t.name),
    );

    for (const f of futs) {
      activeTokens.add(f.token);
      if (!this.states.has(f.token)) {
        this.states.set(f.token, {
          fut: f,
          istDay: todayIst,
          ltp: 0,
          prevClose: 0,
          lastFeed: 'NONE',
          orbHigh: null,
          orbLow: null,
          orbFinalized: false,
          atr14: null,
          bars: [],
          currentBar: null,
          stage: openByToken.has(f.token) ? 'IN_TRADE' : 'WAITING_DATA',
          watchSide: null,
          watchLevel: null,
          breakoutTimeIst: null,
          breakoutSlotMin: null,
          candlesWaited: 0,
          tradedToday: tradedNamesToday.has(f.name),
          lastSignalTimeIst: null,
          lastNote: openByToken.has(f.token) ? 'Active paper position' : `Waiting for 09:15–${formatSlotMin(this.getOrbEndMin())} ORB`,
          lastTickMs: 0,
          lastCumVol: 0,
          angelVwap: null,
          vpShift: this.vpCacheByToken.get(f.token) ?? null,
        });
      }
    }

    for (const tok of Array.from(this.states.keys())) {
      if (!activeTokens.has(tok) && !openByToken.has(tok)) {
        this.states.delete(tok);
      }
    }
  }

  private handleDayRollover(newIstDay: string, istTime: string) {
    // Close any stale overnight open positions cleanly
    const stale = [...this.openPositions];
    for (const pos of stale) {
      if (pos.istDay < newIstDay) {
        const fill = Math.max(0.05, round2(pos.currentOptBid > 0 ? pos.currentOptBid : pos.avgEntryPrice));
        this.closePosition(pos, fill, pos.currentFutLtp || pos.futEntry, 'ROLLOVER', 'Session Rollover', istTime, new Date().toISOString());
      }
    }

    if (this.barsSaveTimer) {
      clearTimeout(this.barsSaveTimer);
      this.barsSaveTimer = null;
    }
    this.currentIstDay = newIstDay;
    this.states.clear();
    this.barsDirty = false;
    this.saveBarsCacheToDisk();
    this.lastBackfillAttemptDay = '';
    this.lastVpSyncDay = '';
    this.vpCacheByToken.clear();
    this.pushEvent('INFO', 'SESSION', `New trading session ${newIstDay} — ORB states reset`, istTime);
    void foUniverse.ensureLoaded(true).then(() => {
      this.syncRuntimeStatesWithUniverse();
      this.syncSharedWsTargets();
      this.emitUpdate(true);
      if (angelClient.getStatus().configured) {
        void this.refreshVolumeProfiles(true);
      }
    }).catch(() => {
      this.syncRuntimeStatesWithUniverse();
      this.syncSharedWsTargets();
      this.emitUpdate(true);
    });
  }

  private syncSharedWsTargets() {
    const targets: SmartWsTarget[] = [];
    for (const st of this.states.values()) {
      targets.push({
        exchange: 'NFO',
        token: st.fut.token,
        symbol: st.fut.symbol,
      });
    }
    const seenOpts = new Set<string>();
    for (const pos of this.openPositions) {
      if (seenOpts.has(pos.optionToken)) continue;
      seenOpts.add(pos.optionToken);
      targets.push({
        exchange: 'NFO',
        token: pos.optionToken,
        symbol: pos.optionSymbol,
      });
    }
    angelWs.setAdditionalTargets(targets);
    this.subscribedOptTokens = seenOpts;
  }

  private subscribeOptionTokens(tokens: string[]) {
    if (tokens.length === 0) return;
    this.syncSharedWsTargets();
  }

  private unsubscribeOptionToken(token: string) {
    this.subscribedOptTokens.delete(token);
    this.syncSharedWsTargets();
  }

  private async pollRestQuotesIfNeeded() {
    if (!angelClient.getStatus().configured) return;
    const phase = getMarketPhase();

    // Always refresh open option positions via ONE lightweight REST FULL quote call
    // so live Bid/Ask depth stays exact (angelWs delivers LTP in Quote mode).
    if (this.openPositions.length > 0 && phase === 'LIVE') {
      try {
        const optTokens = Array.from(new Set(this.openPositions.map((p) => p.optionToken)));
        const quotes = await angelClient.fetchMarketQuotes('NFO', optTokens, 'FULL');
        const ist = getIstParts();
        for (const pos of [...this.openPositions]) {
          const q = quotes.get(pos.optionToken);
          if (!q || q.ltp <= 0) continue;
          this.updateOpenPositionOptionQuote(pos, q.ltp, q.bestBid, q.bestAsk, ist.istTime, this.wsState === 'CONNECTED' ? 'WS' : 'REST');
        }
      } catch {
        // retry next tick
      }
    }

    // Do NOT run the 230-token (5-batch) REST fallback while backfill or VP sync is running,
    // otherwise normal-priority quote polls starve background candle fetches.
    if (this.backfill.running || this.vpSync.running) return;

    if (this.wsState !== 'CONNECTED' && (phase === 'LIVE' || this.hasMissingLtps())) {
      await this.pollAllFuturesRestQuotes();
    }
  }

  private hasMissingLtps(): boolean {
    let missing = 0;
    for (const s of this.states.values()) {
      if (s.ltp <= 0) missing++;
    }
    return missing > this.states.size * 0.5;
  }

  private async pollAllFuturesRestQuotes() {
    const tokens = Array.from(this.states.keys());
    if (tokens.length === 0) return;
    try {
      const quotes = await angelClient.fetchMarketQuotes('NFO', tokens, 'FULL');
      const ist = getIstParts();
      const phase = getMarketPhase();
      for (const [tok, q] of quotes.entries()) {
        const st = this.states.get(tok);
        if (!st || q.ltp <= 0) continue;
        if (q.close > 0) st.prevClose = q.close;
        if (q.avgPrice > 0) st.angelVwap = round2(q.avgPrice);
        if (phase === 'LIVE') {
          this.handleLiveTick(tok, q.ltp, q.bestBid, q.bestAsk, q.tradeVolume, Date.now(), ist.istDay, ist.istTime, 'REST', q.avgPrice);
        } else {
          st.ltp = q.ltp;
          st.lastFeed = 'REST';
          if (st.stage === 'WAITING_DATA') {
            st.lastNote = 'Market closed — showing last Angel One LTP';
          }
        }
      }
      this.emitUpdate(true);
    } catch {
      // ignore transient API error
    }
  }

  /**
   * Throttled background backfill of today's 1m candles → 5m bars from Angel One
   * so ORB High/Low and ATR(14) are exact even if the app is started mid-session.
   */
  async backfillTodayBars(forceAll = false): Promise<void> {
    if (this.backfill.running) return;
    if (!angelClient.getStatus().configured) {
      this.backfill.error = 'Angel One credentials not configured.';
      this.emitUpdate(true);
      return;
    }

    const ist = getIstParts();
    if (ist.minuteOfDay >= ORB_START_MIN + 5) {
      this.lastBackfillAttemptDay = ist.istDay;
    }
    const openTokSet = new Set(this.openPositions.map((p) => p.futToken));
    const targets = Array.from(this.states.values())
      .filter((s) => this.isTypeEnabled(s.fut.instrumenttype))
      .filter((s) => forceAll || !s.orbFinalized || s.bars.length === 0)
      .sort((a, b) => {
        const aScore = (openTokSet.has(a.fut.token) ? 0 : a.fut.instrumenttype === 'FUTIDX' ? 1 : 2);
        const bScore = (openTokSet.has(b.fut.token) ? 0 : b.fut.instrumenttype === 'FUTIDX' ? 1 : 2);
        return aScore - bScore || a.fut.name.localeCompare(b.fut.name);
      });

    if (targets.length === 0) {
      this.backfill.lastCompletedIst = ist.istTime;
      this.pushEvent('INFO', 'BACKFILL', 'All ORB levels already restored from today’s cache');
      this.emitUpdate(true);
      return;
    }

    this.backfill = {
      running: true,
      done: 0,
      total: targets.length,
      lastCompletedIst: null,
      error: null,
    };
    this.pushEvent('INFO', 'BACKFILL', `Starting Angel One 1m→5m backfill for ${targets.length} NFO symbols (indices & open positions first)`);
    this.emitUpdate(true);

    const endTime = ist.minuteOfDay > 15 * 60 + 29 ? '15:29' : formatSlotMin(Math.max(ORB_START_MIN + 1, ist.minuteOfDay));

    try {
      for (const st of targets) {
        if (!this.shouldRun) break;
        try {
          const { bars: oneMin } = await angelClient.fetchOneMinuteCandles({
            exchange: 'NFO',
            symboltoken: st.fut.token,
            date: ist.istDay,
            fromTime: '09:15',
            toTime: endTime,
            priority: 'background',
          });
          if (oneMin.length > 0) {
            const fiveMin = aggregateOneMinToFiveMin(oneMin);
            if (fiveMin.length > 0) {
              this.applyBackfilledBars(st, fiveMin, ist.istDay, ist.minuteOfDay);
              this.barsDirty = true;
            }
          }
        } catch {
          // continue cleanly to next symbol on single-symbol miss
        }
        this.backfill.done++;
        if (this.backfill.done % 10 === 0 || this.backfill.done === this.backfill.total) {
          this.saveBarsCacheToDisk();
          this.emitUpdate(true);
        }
      }
      this.saveBarsCacheToDisk();
      this.backfill.lastCompletedIst = getIstParts().istTime;
      this.pushEvent('INFO', 'BACKFILL', `Backfill complete (${this.backfill.done}/${this.backfill.total} symbols)`);
    } catch (err) {
      this.backfill.error = err instanceof Error ? err.message : 'Backfill error';
    } finally {
      this.backfill.running = false;
      this.emitUpdate(true);
    }
  }

  /**
   * Computes last 2 completed trading days' Volume Profile (POC / VAH / VAL) per symbol
   * using a single 5-minute range call per symbol from Angel One, cached daily on disk.
   */
  async refreshVolumeProfiles(forceAll = false): Promise<void> {
    if (this.vpSync.running) return;
    if (!angelClient.getStatus().configured) {
      this.vpSync.error = 'Angel One credentials not configured.';
      this.emitUpdate(true);
      return;
    }

    const ist = getIstParts();
    const targets = Array.from(this.states.values())
      .filter((s) => this.isTypeEnabled(s.fut.instrumenttype))
      .filter((s) => forceAll || !s.vpShift)
      .sort((a, b) => {
        const aRank = a.fut.instrumenttype === 'FUTIDX' ? 0 : 1;
        const bRank = b.fut.instrumenttype === 'FUTIDX' ? 0 : 1;
        return aRank - bRank || a.fut.name.localeCompare(b.fut.name);
      });

    if (targets.length === 0) {
      this.lastVpSyncDay = ist.istDay;
      this.vpSync.lastCompletedIst = ist.istTime;
      this.emitUpdate(true);
      return;
    }

    const fromDate = shiftDateIso(ist.istDay, -10);
    const toDate = shiftDateIso(ist.istDay, -1);

    this.vpSync = {
      running: true,
      done: 0,
      total: targets.length,
      lastCompletedIst: null,
      error: null,
    };
    this.pushEvent('INFO', 'VP_SYNC', `Syncing 2-day Volume Profile shift for ${targets.length} NFO symbols`);
    this.emitUpdate(true);

    try {
      let synced = 0;
      let interrupted = false;
      for (const st of targets) {
        if (!this.shouldRun) {
          interrupted = true;
          break;
        }
        try {
          const range = await angelClient.fetchOneMinuteCandlesRange({
            exchange: 'NFO',
            symboltoken: st.fut.token,
            fromDate,
            toDate,
            fromTime: '09:15',
            toTime: '15:29',
            interval: 'FIVE_MINUTE',
            priority: 'background',
          });
          const priorSessions = range.sessions.filter((s) => s.date < ist.istDay && s.bars.length > 0);
          if (priorSessions.length >= 2) {
            const d1 = priorSessions[priorSessions.length - 2];
            const d2 = priorSessions[priorSessions.length - 1];
            const shift = computeTwoDayVpShift(d1.date, d1.bars, d2.date, d2.bars, st.fut.tickSize || 0.05);
            if (shift) {
              st.vpShift = shift;
              this.vpCacheByToken.set(st.fut.token, shift);
              synced++;
            }
          }
        } catch {
          // continue cleanly on single-symbol miss
        }
        this.vpSync.done++;
        if (this.vpSync.done % 10 === 0 || this.vpSync.done === this.vpSync.total) {
          this.saveVpCacheToDisk(false);
          this.emitUpdate(true);
        }
      }
      if (!interrupted) {
        this.saveVpCacheToDisk(true);
        this.lastVpSyncDay = ist.istDay;
        this.vpSync.lastCompletedIst = getIstParts().istTime;
        this.recomputeAllStatesFromBars();
        this.pushEvent('INFO', 'VP_SYNC', `2-day Volume Profile sync complete (${synced}/${this.vpSync.total} symbols)`);
      } else {
        this.saveVpCacheToDisk(false);
      }
    } catch (err) {
      this.saveVpCacheToDisk(false);
      this.vpSync.error = err instanceof Error ? err.message : 'VP sync error';
    } finally {
      this.vpSync.running = false;
      this.emitUpdate(true);
    }
  }

  private applyBackfilledBars(st: SymbolRuntimeState, fiveMinBars: FiveMinBar[], istDay: string, nowMin: number) {
    // Only evaluate completed bars (keep the currently forming bar open)
    const curSlot = Math.floor(nowMin / 5) * 5;
    const completed = fiveMinBars.filter((b) => b.slotMin < curSlot || nowMin >= 15 * 60 + 30);
    const forming = fiveMinBars.find((b) => b.slotMin === curSlot && nowMin < 15 * 60 + 30) ?? null;

    st.istDay = istDay;
    st.bars = [];
    st.currentBar = forming ? { ...forming, closed: false } : null;
    st.orbHigh = null;
    st.orbLow = null;
    st.orbFinalized = false;
    st.atr14 = null;
    if (!st.tradedToday) {
      st.stage = 'ORB_FORMING';
      st.watchSide = null;
      st.watchLevel = null;
      st.breakoutTimeIst = null;
      st.breakoutSlotMin = null;
      st.candlesWaited = 0;
    }

    // Reconstruct ORB + watch state WITHOUT firing stale historical trades (live entries only!)
    for (const bar of completed) {
      this.processCompletedFiveMinBar(st, bar, {
        allowEntry: false,
        istDay,
        istTime: `${bar.timeIst}:00`,
      });
    }

    if (fiveMinBars.length > 0 && st.ltp <= 0) {
      st.ltp = fiveMinBars[fiveMinBars.length - 1].close;
      st.lastFeed = 'REST';
    }
  }

  private isTypeEnabled(type: 'FUTIDX' | 'FUTSTK'): boolean {
    if (type === 'FUTIDX') return this.config.includeIndices;
    return this.config.includeStocks;
  }

  /**
   * Public live-tick entrypoint (used by SmartWebSocket V2, REST fallback, and unit tests).
   */
  handleLiveTick(
    token: string,
    ltp: number,
    bestBid: number,
    bestAsk: number,
    volumeForDay: number,
    tsMs: number,
    istDay: string,
    istTime: string,
    source: 'WS' | 'REST' = 'WS',
    avgPrice = 0,
  ) {
    if (ltp <= 0) return;

    // 1. Update open positions whose OPTION contract matches this token
    for (const pos of [...this.openPositions]) {
      if (pos.optionToken === token) {
        this.updateOpenPositionOptionQuote(pos, ltp, bestBid, bestAsk, istTime, source);
      }
    }

    // 2. Update underlying future state & 5-minute candle builder
    const st = this.states.get(token);
    if (!st) return;

    st.ltp = ltp;
    st.lastFeed = source;
    st.lastTickMs = tsMs;
    if (avgPrice > 0) st.angelVwap = round2(avgPrice);

    // SmartWebSocket V2 Quote & REST quote API report NFO futures volumeForDay in SHARES (lots * lotsize),
    // whereas historical REST 1m candles (backfillTodayBars) report volume in LOTS.
    // Convert live volume deltas to LOTS so all bar volumes share one consistent unit.
    const mod = minuteOfDayFromIst(istTime);
    const lotDiv = st.fut.lotsize > 1 ? st.fut.lotsize : 1;
    let rawVolDelta = 0;
    if (volumeForDay > st.lastCumVol) {
      if (st.lastCumVol > 0) {
        rawVolDelta = volumeForDay - st.lastCumVol;
      } else if (st.bars.length === 0 && st.currentBar === null && mod >= ORB_START_MIN && mod <= ORB_START_MIN + 1) {
        // Capture clean 09:15 opening burst instead of dropping the first tick's volume
        rawVolDelta = volumeForDay;
      }
      st.lastCumVol = volumeForDay;
    }
    const volDelta = rawVolDelta > 0 ? Math.round((rawVolDelta / lotDiv) * 100) / 100 : 0;

    // 3. Evaluate dynamic trailing ATR stop on any open position tied to this underlying future!
    for (const pos of [...this.openPositions]) {
      if (pos.futToken === token) {
        this.evaluateOpenPositionOnFutTick(pos, ltp, istDay, istTime, new Date(tsMs).toISOString());
      }
    }

    // 4. Build live 5-minute bar strictly within 09:15–15:29 IST
    if (mod < ORB_START_MIN || mod > 15 * 60 + 29) {
      this.emitUpdate(false);
      return;
    }

    const slot = Math.floor(mod / 5) * 5;
    if (!st.currentBar) {
      st.currentBar = {
        slotMin: slot,
        timeIst: formatSlotMin(slot),
        open: ltp,
        high: ltp,
        low: ltp,
        close: ltp,
        volume: volDelta,
        closed: false,
      };
      if (st.stage === 'WAITING_DATA') {
        const orbEndMin = this.getOrbEndMin();
        st.stage = mod < orbEndMin ? 'ORB_FORMING' : 'SCANNING';
        st.lastNote = mod < orbEndMin ? `Building 09:15–${formatSlotMin(orbEndMin)} ORB` : 'Tracking live 5m bars';
      }
    } else if (slot > st.currentBar.slotMin) {
      const closedBar: FiveMinBar = { ...st.currentBar, closed: true };
      st.currentBar = {
        slotMin: slot,
        timeIst: formatSlotMin(slot),
        open: ltp,
        high: ltp,
        low: ltp,
        close: ltp,
        volume: volDelta,
        closed: false,
      };
      this.processCompletedFiveMinBar(st, closedBar, {
        allowEntry: true,
        istDay,
        istTime,
      });
    } else {
      if (ltp > st.currentBar.high) st.currentBar.high = ltp;
      if (ltp < st.currentBar.low) st.currentBar.low = ltp;
      st.currentBar.close = ltp;
      st.currentBar.volume += volDelta;
    }

    this.emitUpdate(false);
  }

  private checkPendingBarCloses(istDay: string, nowMin: number, istTime: string) {
    if (nowMin < ORB_START_MIN + 5 || nowMin > 15 * 60 + 35) return;
    const curSlot = Math.floor(nowMin / 5) * 5;
    for (const st of this.states.values()) {
      if (st.currentBar && st.currentBar.slotMin < curSlot && !st.currentBar.closed) {
        const closedBar: FiveMinBar = { ...st.currentBar, closed: true };
        st.currentBar = null;
        this.processCompletedFiveMinBar(st, closedBar, {
          allowEntry: nowMin <= 15 * 60 + 30,
          istDay,
          istTime,
        });
      }
    }
  }

  private checkEodSquareOff(istDay: string, nowMin: number, istTime: string) {
    if (nowMin < EOD_EXIT_MIN) return;
    const iso = new Date().toISOString();
    for (const pos of [...this.openPositions]) {
      if (pos.istDay !== istDay) continue;
      const rawBid =
        pos.currentOptBid > 0
          ? pos.currentOptBid
          : pos.currentOptLtp > 0
            ? pos.currentOptLtp
            : pos.avgEntryPrice;
      const fill = Math.max(0.05, round2(rawBid));
      this.closePosition(pos, fill, pos.currentFutLtp || pos.futEntry, 'EOD', '15:15 EOD Square-Off', istTime, iso);
    }
  }

  /**
   * Core exact strategy state machine for a single completed 5-minute NFO futures bar.
   */
  processCompletedFiveMinBar(
    st: SymbolRuntimeState,
    bar: FiveMinBar,
    opts: { allowEntry: boolean; istDay: string; istTime: string },
  ) {
    // Avoid duplicating an already-processed slot
    if (st.bars.some((b) => b.slotMin === bar.slotMin)) return;
    st.bars.push({ ...bar, closed: true });
    st.bars.sort((a, b) => a.slotMin - b.slotMin);
    st.atr14 = computeWilderAtr14(st.bars);
    if (opts.allowEntry) {
      this.scheduleBarsSave();
    }

    // Update live ATR on any open position for this symbol so trailing stop adapts dynamically
    for (const pos of this.openPositions) {
      if (pos.futToken === st.fut.token && st.atr14 && st.atr14 > 0) {
        pos.currentAtr = st.atr14;
      }
    }

    const orbEndMin = this.getOrbEndMin();
    const orbBarCount = this.getOrbBarCount();
    const maxWatchCandles = this.config.maxWatchCandles;

    // 1. Inside configurable ORB window (09:15 .. orbEndMin)
    if (bar.slotMin < orbEndMin) {
      st.orbHigh = st.orbHigh === null ? bar.high : Math.max(st.orbHigh, bar.high);
      st.orbLow = st.orbLow === null ? bar.low : Math.min(st.orbLow, bar.low);
      st.stage = st.tradedToday ? 'IN_TRADE' : 'ORB_FORMING';
      const filledOrbBars = st.bars.filter((b) => b.slotMin >= ORB_START_MIN && b.slotMin < orbEndMin).length;
      st.lastNote = `ORB ${st.orbLow.toFixed(2)} – ${st.orbHigh.toFixed(2)} (${filledOrbBars}/${orbBarCount} bars)`;
      return;
    }

    // Finalize ORB once the first post-orbEndMin bar closes
    if (!st.orbFinalized) {
      const orbBars = st.bars.filter((b) => b.slotMin >= ORB_START_MIN && b.slotMin < orbEndMin);
      if (orbBars.length === 0) return;
      st.orbHigh = Math.max(...orbBars.map((b) => b.high));
      st.orbLow = Math.min(...orbBars.map((b) => b.low));
      st.orbFinalized = true;
      if (st.stage === 'ORB_FORMING' || st.stage === 'WAITING_DATA') {
        st.stage = st.tradedToday ? 'IN_TRADE' : 'SCANNING';
        st.lastNote = `${this.config.orbMinutes}m ORB locked ${st.orbLow.toFixed(2)} – ${st.orbHigh.toFixed(2)}`;
      }
    }

    if (st.orbHigh === null || st.orbLow === null) return;
    if (st.tradedToday || st.stage === 'IN_TRADE' || st.stage === 'TRIGGERED' || st.stage === 'EXPIRED') return;
    if (!this.isTypeEnabled(st.fut.instrumenttype)) return;

    // Prefer official Angel One exchange VWAP (ATP) during live bar evaluation; fall back to lot-normalized bar VWAP
    const sessionVwap =
      opts.allowEntry && st.angelVwap !== null && st.angelVwap > 0
        ? st.angelVwap
        : computeSessionVwap(st.bars);

    // 2. If SCANNING → detect ORB breakout close (with optional VWAP + 2-day VP Shift filters)
    if (st.stage === 'SCANNING') {
      if (bar.close > st.orbHigh) {
        if (this.config.vwapFilterEnabled && sessionVwap !== null && bar.close <= sessionVwap) {
          st.lastNote = `CE blocked: ${bar.close.toFixed(2)} ≤ VWAP ${sessionVwap.toFixed(2)} @ ${bar.timeIst}`;
          return;
        }
        if (this.config.vpShiftFilterEnabled) {
          if (!st.vpShift) {
            st.lastNote = `CE blocked: 2D VP loading @ ${bar.timeIst}`;
            return;
          }
          if (st.vpShift.shift !== 'UP') {
            st.lastNote = `CE blocked: 2D VP ${st.vpShift.shift} (${st.vpShift.pocShiftPct > 0 ? '+' : ''}${st.vpShift.pocShiftPct}%) @ ${bar.timeIst}`;
            return;
          }
        }
        st.stage = 'WATCH_CE';
        st.watchSide = 'CE';
        st.watchLevel = st.orbHigh;
        st.breakoutTimeIst = bar.timeIst;
        st.breakoutSlotMin = bar.slotMin;
        st.candlesWaited = 0;
        st.lastSignalTimeIst = bar.timeIst;
        st.lastNote = `Breakout > ${st.orbHigh.toFixed(2)} @ ${bar.timeIst} — waiting retest (0/${maxWatchCandles})`;
        if (opts.allowEntry) {
          this.pushEvent('WATCH', st.fut.name, `WATCH CE · Broke ${this.config.orbMinutes}m ORB High ${st.orbHigh.toFixed(2)} at ${bar.timeIst}`, opts.istTime);
        }
      } else if (bar.close < st.orbLow) {
        if (this.config.vwapFilterEnabled && sessionVwap !== null && bar.close >= sessionVwap) {
          st.lastNote = `PE blocked: ${bar.close.toFixed(2)} ≥ VWAP ${sessionVwap.toFixed(2)} @ ${bar.timeIst}`;
          return;
        }
        if (this.config.vpShiftFilterEnabled) {
          if (!st.vpShift) {
            st.lastNote = `PE blocked: 2D VP loading @ ${bar.timeIst}`;
            return;
          }
          if (st.vpShift.shift !== 'DOWN') {
            st.lastNote = `PE blocked: 2D VP ${st.vpShift.shift} (${st.vpShift.pocShiftPct > 0 ? '+' : ''}${st.vpShift.pocShiftPct}%) @ ${bar.timeIst}`;
            return;
          }
        }
        st.stage = 'WATCH_PE';
        st.watchSide = 'PE';
        st.watchLevel = st.orbLow;
        st.breakoutTimeIst = bar.timeIst;
        st.breakoutSlotMin = bar.slotMin;
        st.candlesWaited = 0;
        st.lastSignalTimeIst = bar.timeIst;
        st.lastNote = `Breakdown < ${st.orbLow.toFixed(2)} @ ${bar.timeIst} — waiting retest (0/${maxWatchCandles})`;
        if (opts.allowEntry) {
          this.pushEvent('WATCH', st.fut.name, `WATCH PE · Broke ${this.config.orbMinutes}m ORB Low ${st.orbLow.toFixed(2)} at ${bar.timeIst}`, opts.istTime);
        }
      }
      return;
    }

    // 3. If WATCH_CE / WATCH_PE → check next maxWatchCandles × 5m candles for retest + rejection
    if (st.stage === 'WATCH_CE' || st.stage === 'WATCH_PE') {
      st.candlesWaited++;
      const isCe = st.stage === 'WATCH_CE';
      const level = isCe ? st.orbHigh : st.orbLow;

      // Exact confirmed rule: ANY candle that touches/retests the ORB level and closes back on the breakout side
      const retestedAndRejected = isCe
        ? bar.low <= level && bar.close > level
        : bar.high >= level && bar.close < level;

      if (retestedAndRejected) {
        st.lastSignalTimeIst = bar.timeIst;

        if (this.config.vwapFilterEnabled && sessionVwap !== null) {
          const vwapOk = isCe ? bar.close > sessionVwap : bar.close < sessionVwap;
          if (!vwapOk) {
            st.stage = 'SKIPPED';
            st.lastNote = `Skipped ${isCe ? 'CE' : 'PE'} @ ${bar.timeIst}: close ${bar.close.toFixed(2)} vs VWAP ${sessionVwap.toFixed(2)}`;
            if (opts.allowEntry) {
              this.pushEvent('SKIP', st.fut.name, st.lastNote, opts.istTime);
            }
            return;
          }
        }

        if (this.config.vpShiftFilterEnabled) {
          const vpOk = st.vpShift ? (isCe ? st.vpShift.shift === 'UP' : st.vpShift.shift === 'DOWN') : false;
          if (!vpOk) {
            st.stage = 'SKIPPED';
            st.lastNote = st.vpShift
              ? `Skipped ${isCe ? 'CE' : 'PE'} @ ${bar.timeIst}: 2D VP ${st.vpShift.shift} (${st.vpShift.pocShiftPct > 0 ? '+' : ''}${st.vpShift.pocShiftPct}%)`
              : `Skipped ${isCe ? 'CE' : 'PE'} @ ${bar.timeIst}: 2D VP unavailable`;
            if (opts.allowEntry) {
              this.pushEvent('SKIP', st.fut.name, st.lastNote, opts.istTime);
            }
            return;
          }
        }

        const atr = Math.max(0.05, st.atr14 ?? Math.max(0.05, bar.high - bar.low));
        const minTickBuf = Math.max(0.05, (st.fut.tickSize || 0.05) * 2);
        const slBuffer = Math.max(minTickBuf, round2(atr * this.config.slBufferAtrMult));
        // First SL strictly anchored to the entry (retest) candle Low (CE) / High (PE) + buffer
        const initialFutSl = isCe ? round2(bar.low - slBuffer) : round2(bar.high + slBuffer);

        if (!opts.allowEntry) {
          st.stage = 'EXPIRED';
          st.lastNote = `Past retest ${isCe ? 'CE' : 'PE'} @ ${bar.timeIst} (backfill only, not live entered)`;
          return;
        }

        const mod = minuteOfDayFromIst(opts.istTime);
        if (!this.config.allowAfterCutoff && mod >= MAX_ENTRY_MIN) {
          st.stage = 'SKIPPED';
          st.lastNote = `Skipped ${isCe ? 'CE' : 'PE'} @ ${bar.timeIst}: past ${formatSlotMin(MAX_ENTRY_MIN)} entry cutoff`;
          this.pushEvent('SKIP', st.fut.name, st.lastNote, opts.istTime);
          return;
        }

        st.stage = 'TRIGGERED';
        st.lastNote = `${isCe ? 'CE' : 'PE'} Retest+Reject @ ${bar.timeIst} (SL ${initialFutSl.toFixed(2)})`;
        void this.tryEnterOptionTrade(st, isCe ? 'CE' : 'PE', bar, initialFutSl, atr, opts.istDay, opts.istTime);
        return;
      }

      if (st.candlesWaited >= maxWatchCandles) {
        st.stage = 'EXPIRED';
        st.lastNote = `Watch ${isCe ? 'CE' : 'PE'} expired (${maxWatchCandles}/${maxWatchCandles} candles, no retest)`;
        if (opts.allowEntry) {
          this.pushEvent('EXPIRE', st.fut.name, st.lastNote, opts.istTime);
        }
      } else {
        st.lastNote = `Watching ${isCe ? 'CE' : 'PE'} retest ${level.toFixed(2)} (${st.candlesWaited}/${maxWatchCandles})`;
      }
    }
  }

  private getTodayStats(istDay: string) {
    const todayClosed = this.closedTrades.filter((t) => t.istDay === istDay);
    const todayOpen = this.openPositions.filter((p) => p.istDay === istDay);
    const todayTrades = todayClosed.length + todayOpen.length;
    const todayWins = todayClosed.filter((t) => t.netPnlRs > 0).length;
    const todayLosses = todayClosed.filter((t) => t.netPnlRs < 0).length;
    const todayNetPnlRs = Math.round(todayClosed.reduce((a, t) => a + t.netPnlRs, 0));
    const todayUnrealizedRs = Math.round(todayOpen.reduce((a, p) => a + p.unrealizedNetRs, 0));
    const todayEffectiveNetPnlRs = todayNetPnlRs + todayUnrealizedRs;

    let dailyLockReason: string | null = null;
    if (todayEffectiveNetPnlRs <= -this.config.dailyLossLimitRs) {
      dailyLockReason =
        todayUnrealizedRs !== 0
          ? `Daily loss cap hit (Realized ₹${todayNetPnlRs.toLocaleString('en-IN')} + Open MTM ₹${todayUnrealizedRs.toLocaleString('en-IN')} = ₹${todayEffectiveNetPnlRs.toLocaleString('en-IN')} / −₹${this.config.dailyLossLimitRs.toLocaleString('en-IN')})`
          : `Daily loss cap hit (₹${todayNetPnlRs.toLocaleString('en-IN')} / −₹${this.config.dailyLossLimitRs.toLocaleString('en-IN')})`;
    }
    return {
      todayTrades,
      todayWins,
      todayLosses,
      todayNetPnlRs,
      dailyLocked: dailyLockReason !== null,
      dailyLockReason,
    };
  }

  private async tryEnterOptionTrade(
    st: SymbolRuntimeState,
    side: 'CE' | 'PE',
    retestBar: FiveMinBar,
    initialFutSl: number,
    atr: number,
    istDay: string,
    istTime: string,
  ) {
    if (!this.config.autoEnabled) {
      st.stage = 'SKIPPED';
      st.lastNote = `Signal ${side} @ ${retestBar.timeIst} (auto-trade OFF)`;
      this.pushEvent('SKIP', st.fut.name, st.lastNote, istTime);
      this.emitUpdate(true);
      return;
    }

    if (this.pendingEntryTokens.has(st.fut.token) || st.tradedToday) return;

    const { dailyLocked, dailyLockReason } = this.getTodayStats(istDay);
    if (dailyLocked) {
      st.stage = 'SKIPPED';
      st.lastNote = `Skipped ${side}: ${dailyLockReason || 'daily loss cap'}`;
      this.pushEvent('SKIP', st.fut.name, st.lastNote, istTime);
      this.emitUpdate(true);
      return;
    }

    const pair = foUniverse.getAtmOptionPair(st.fut.name, retestBar.close, istDay);
    const opt: FoOptionRecord | null = pair ? (side === 'CE' ? pair.ce : pair.pe) : null;
    if (!pair || !opt) {
      st.stage = 'SKIPPED';
      st.lastNote = `Skipped ${side}: no active ATM option found in Angel One Scrip Master`;
      this.pushEvent('SKIP', st.fut.name, st.lastNote, istTime);
      this.emitUpdate(true);
      return;
    }

    this.pendingEntryTokens.add(st.fut.token);
    try {
      const quotes = await angelClient.fetchMarketQuotes('NFO', [opt.token], 'FULL');
      const q = quotes.get(opt.token);
      if (!q || q.ltp <= 0) {
        st.stage = 'SKIPPED';
        st.lastNote = `Skipped ${opt.symbol}: live quote unavailable`;
        this.pushEvent('SKIP', st.fut.name, st.lastNote, istTime);
        return;
      }

      const bid = q.bestBid > 0 ? q.bestBid : q.ltp;
      const ask = q.bestAsk > 0 ? q.bestAsk : q.ltp;
      const spreadPct = q.ltp > 0 && ask > bid ? round2(((ask - bid) / q.ltp) * 100) : 0;
      if (q.bestBid <= 0 || q.bestAsk <= 0 || spreadPct > this.config.maxSpreadPct) {
        st.stage = 'SKIPPED';
        st.lastNote = `Skipped ${opt.symbol}: illiquid/wide spread (${spreadPct}% > ${this.config.maxSpreadPct}%)`;
        this.pushEvent('SKIP', st.fut.name, st.lastNote, istTime);
        return;
      }

      // Live SL-breach guard: skip stale entry if futures already broke initial SL during quote fetch
      const liveFutRef = st.ltp > 0 ? st.ltp : retestBar.close;
      const alreadyBreachedSl = side === 'CE' ? liveFutRef <= initialFutSl : liveFutRef >= initialFutSl;
      if (alreadyBreachedSl) {
        st.stage = 'SKIPPED';
        st.lastNote = `Skipped ${opt.symbol}: fut ${liveFutRef.toFixed(2)} already breached entry-candle SL ${initialFutSl.toFixed(2)}`;
        this.pushEvent('SKIP', st.fut.name, st.lastNote, istTime);
        return;
      }

      this.openPaperPositionFromOption(st, opt, pair.atmStrike, retestBar, initialFutSl, atr, {
        ltp: q.ltp,
        bid,
        ask,
        spreadPct,
      }, istDay, istTime, new Date().toISOString());
    } catch (err) {
      st.stage = 'SKIPPED';
      st.lastNote = `Skipped ${opt.symbol}: ${err instanceof Error ? err.message : 'quote error'}`;
      this.pushEvent('SKIP', st.fut.name, st.lastNote, istTime);
    } finally {
      this.pendingEntryTokens.delete(st.fut.token);
      this.emitUpdate(true);
    }
  }

  /**
   * Opens a paper position directly from an option quote (shared by live engine & isolated tests).
   */
  openPaperPositionFromOption(
    st: SymbolRuntimeState,
    opt: FoOptionRecord,
    strike: number,
    retestBar: FiveMinBar,
    initialFutSl: number,
    atr: number,
    quote: { ltp: number; bid: number; ask: number; spreadPct: number },
    istDay: string,
    istTime: string,
    tsIso: string,
  ): OrbOpenPosition | null {
    const fillPrice = round2(quote.ask);
    const lots = this.config.lotsPerTrade;
    const qty = lots * opt.lotsize;
    const capitalDeployedRs = Math.round(fillPrice * qty);

    const realized = this.closedTrades.reduce((a, t) => a + t.netPnlRs, 0);
    const deployed = this.openPositions.reduce((a, p) => a + p.capitalDeployedRs, 0);
    const cashAvail = this.config.startingCapitalRs + realized - deployed;
    if (capitalDeployedRs > cashAvail) {
      st.stage = 'SKIPPED';
      st.lastNote = `Skipped ${opt.symbol}: need ₹${capitalDeployedRs.toLocaleString('en-IN')}, avail ₹${Math.round(cashAvail).toLocaleString('en-IN')}`;
      this.pushEvent('SKIP', st.fut.name, st.lastNote, istTime);
      return null;
    }

    const entryFutRef = st.ltp > 0 ? st.ltp : retestBar.close;
    const isCeOpt = opt.optionType === 'CE';
    if (isCeOpt ? entryFutRef <= initialFutSl : entryFutRef >= initialFutSl) {
      st.stage = 'SKIPPED';
      st.lastNote = `Skipped ${opt.symbol}: fut ${entryFutRef.toFixed(2)} already past SL ${initialFutSl.toFixed(2)}`;
      this.pushEvent('SKIP', st.fut.name, st.lastNote, istTime);
      return null;
    }

    const estExitChargesRs = computeOptionCharges(capitalDeployedRs, quote.bid * qty, 2).totalChargesRs;
    const unrealizedGrossRs = Math.round((quote.bid - fillPrice) * qty);
    const pos: OrbOpenPosition = {
      id: `ORB_${istDay}_${istTime.replace(/:/g, '')}_${st.fut.name}_${opt.optionType}`,
      istDay,
      name: st.fut.name,
      instrumenttype: st.fut.instrumenttype,
      futSymbol: st.fut.symbol,
      futToken: st.fut.token,
      action: isCeOpt ? 'BUY_CE' : 'BUY_PE',
      optionSymbol: opt.symbol,
      optionToken: opt.token,
      strike,
      expiry: opt.expiry,
      lotsize: opt.lotsize,
      lots,
      qty,
      entryTsIso: tsIso,
      entryTimeIst: istTime,
      rawEntryAsk: round2(quote.ask),
      avgEntryPrice: fillPrice,
      entrySpreadPct: quote.spreadPct,
      capitalDeployedRs,
      orbHigh: st.orbHigh ?? retestBar.high,
      orbLow: st.orbLow ?? retestBar.low,
      retestCandleTimeIst: retestBar.timeIst,
      retestCandleLow: retestBar.low,
      retestCandleHigh: retestBar.high,
      futEntry: entryFutRef,
      initialFutSl,
      activeTrailSl: initialFutSl,
      peakFutPrice: entryFutRef,
      atrAtEntry: round2(atr),
      currentAtr: round2(atr),
      beLocked: false,
      tslActive: false,
      currentFutLtp: entryFutRef,
      currentOptLtp: quote.ltp,
      currentOptBid: quote.bid,
      currentOptAsk: quote.ask,
      unrealizedGrossRs,
      estExitChargesRs,
      unrealizedNetRs: Math.round(unrealizedGrossRs - estExitChargesRs),
      mfeRs: 0,
      maeRs: 0,
      feedSource: this.wsState === 'CONNECTED' ? 'WS' : 'REST',
      lastUpdatedIst: istTime,
    };

    this.openPositions.unshift(pos);
    st.tradedToday = true;
    st.stage = 'IN_TRADE';
    st.lastNote = `OPEN ${opt.symbol} @ ₹${fillPrice.toFixed(2)} | SL ${initialFutSl.toFixed(2)}`;
    this.subscribeOptionTokens([opt.token]);
    this.pushEvent('ENTRY', st.fut.name, `BUY ${opt.symbol} ×${qty} @ ₹${fillPrice.toFixed(2)} (SL ${initialFutSl.toFixed(2)}, ATR ${atr.toFixed(2)})`, istTime);
    this.saveToDisk();
    this.emitUpdate(true);
    return pos;
  }

  private updateOpenPositionOptionQuote(
    pos: OrbOpenPosition,
    ltp: number,
    bestBid: number,
    bestAsk: number,
    istTime: string,
    source: 'WS' | 'REST',
  ) {
    if (ltp <= 0) return;
    pos.currentOptLtp = ltp;
    if (bestBid > 0) pos.currentOptBid = bestBid;
    if (bestAsk > 0) pos.currentOptAsk = bestAsk;
    pos.feedSource = source;
    pos.lastUpdatedIst = istTime;
    this.recomputePositionMtm(pos);
  }

  private recomputePositionMtm(pos: OrbOpenPosition) {
    const exitRef = pos.currentOptBid > 0 ? pos.currentOptBid : pos.currentOptLtp;
    const gross = (exitRef - pos.avgEntryPrice) * pos.qty;
    const charges = computeOptionCharges(pos.capitalDeployedRs, exitRef * pos.qty, 2).totalChargesRs;
    pos.unrealizedGrossRs = Math.round(gross);
    pos.estExitChargesRs = charges;
    pos.unrealizedNetRs = Math.round(gross - charges);
    if (pos.unrealizedNetRs > pos.mfeRs) pos.mfeRs = pos.unrealizedNetRs;
    if (pos.unrealizedNetRs < pos.maeRs) pos.maeRs = pos.unrealizedNetRs;
  }

  private evaluateOpenPositionOnFutTick(
    pos: OrbOpenPosition,
    futLtp: number,
    istDay: string,
    istTime: string,
    tsIso: string,
  ) {
    pos.currentFutLtp = futLtp;
    pos.lastUpdatedIst = istTime;

    const isLong = pos.action === 'BUY_CE';
    const atr = Math.max(0.05, pos.currentAtr || pos.atrAtEntry);
    const initRisk = Math.max(
      0.05,
      isLong ? pos.futEntry - pos.initialFutSl : pos.initialFutSl - pos.futEntry,
    );

    if (isLong) {
      if (futLtp > pos.peakFutPrice) pos.peakFutPrice = futLtp;
    } else {
      if (futLtp < pos.peakFutPrice) pos.peakFutPrice = futLtp;
    }

    const peakMove = isLong ? pos.peakFutPrice - pos.futEntry : pos.futEntry - pos.peakFutPrice;

    // 3-Stage Data-Backed Stop-Loss Engine:
    // Stage 1: Hold strictly at entry-candle Low/High ± buffer until peak reaches +breakevenTriggerR × R.
    // Stage 2: Lock breakeven + option-cost cushion (+breakevenLockR × R) to stop +1R trades turning red.
    // Stage 3: Engage monotonic trailing ATR stop ONLY after Stage 2 is locked.
    if (peakMove >= this.config.breakevenTriggerR * initRisk) {
      const beLockLevel = isLong
        ? round2(pos.futEntry + this.config.breakevenLockR * initRisk)
        : round2(pos.futEntry - this.config.breakevenLockR * initRisk);

      if (!pos.beLocked) {
        pos.beLocked = true;
        if (isLong ? beLockLevel > pos.activeTrailSl : beLockLevel < pos.activeTrailSl) {
          pos.activeTrailSl = beLockLevel;
        }
      }

      const trailCandidate = isLong
        ? round2(pos.peakFutPrice - this.config.trailAtrMult * atr)
        : round2(pos.peakFutPrice + this.config.trailAtrMult * atr);

      if (isLong ? trailCandidate > pos.activeTrailSl : trailCandidate < pos.activeTrailSl) {
        pos.activeTrailSl = trailCandidate;
        if (isLong ? trailCandidate > beLockLevel : trailCandidate < beLockLevel) {
          pos.tslActive = true;
        }
      }
    }

    const hitStop = isLong ? futLtp <= pos.activeTrailSl : futLtp >= pos.activeTrailSl;
    const mod = minuteOfDayFromIst(istTime);
    const hitEod = pos.istDay === istDay && mod >= EOD_EXIT_MIN;

    if (hitStop || hitEod) {
      const rawBid =
        pos.currentOptBid > 0
          ? pos.currentOptBid
          : pos.currentOptLtp > 0
            ? pos.currentOptLtp
            : pos.avgEntryPrice;
      const fill = Math.max(0.05, round2(rawBid));
      const reason: OrbClosedTrade['exitReason'] = hitEod
        ? 'EOD'
        : pos.tslActive
          ? 'TRAIL_ATR'
          : pos.beLocked
            ? 'BREAKEVEN'
            : 'INITIAL_SL';
      const label = hitEod
        ? '15:15 EOD Square-Off'
        : pos.tslActive
          ? `Trailing ATR Stop (${pos.activeTrailSl.toFixed(2)})`
          : pos.beLocked
            ? `Breakeven Lock (${pos.activeTrailSl.toFixed(2)})`
            : `Entry-Candle SL (${pos.initialFutSl.toFixed(2)})`;
      this.closePosition(pos, fill, futLtp, reason, label, istTime, tsIso);
    }
  }

  private closePosition(
    pos: OrbOpenPosition,
    exitFill: number,
    futExit: number,
    exitReason: OrbClosedTrade['exitReason'],
    exitLabel: string,
    istTime: string,
    tsIso: string,
  ) {
    const idx = this.openPositions.findIndex((p) => p.id === pos.id);
    if (idx < 0) return;
    this.openPositions.splice(idx, 1);

    const buyTurnover = pos.avgEntryPrice * pos.qty;
    const sellTurnover = exitFill * pos.qty;
    const grossPnlRs = round2(sellTurnover - buyTurnover);
    const charges = computeOptionCharges(buyTurnover, sellTurnover, 2);
    const netPnlRs = round2(grossPnlRs - charges.totalChargesRs);
    const holdMinutes = Math.max(
      1,
      Math.round((new Date(tsIso).getTime() - new Date(pos.entryTsIso).getTime()) / 60_000),
    );

    const trade: OrbClosedTrade = {
      id: pos.id,
      istDay: pos.istDay,
      name: pos.name,
      instrumenttype: pos.instrumenttype,
      futSymbol: pos.futSymbol,
      action: pos.action,
      optionSymbol: pos.optionSymbol,
      strike: pos.strike,
      expiry: pos.expiry,
      lotsize: pos.lotsize,
      lots: pos.lots,
      qty: pos.qty,
      entryTsIso: pos.entryTsIso,
      entryTimeIst: pos.entryTimeIst,
      exitTsIso: tsIso,
      exitTimeIst: istTime,
      holdMinutes,
      avgEntryPrice: pos.avgEntryPrice,
      avgExitPrice: exitFill,
      orbHigh: pos.orbHigh,
      orbLow: pos.orbLow,
      futEntry: pos.futEntry,
      futExit: round2(futExit),
      initialFutSl: pos.initialFutSl,
      finalTrailSl: pos.activeTrailSl,
      peakFutPrice: pos.peakFutPrice,
      atrAtEntry: pos.atrAtEntry,
      exitReason,
      exitLabel,
      grossPnlRs: Math.round(grossPnlRs),
      charges,
      netPnlRs: Math.round(netPnlRs),
      returnPctOnCapital: pos.capitalDeployedRs > 0 ? round2((netPnlRs / pos.capitalDeployedRs) * 100) : 0,
      mfeRs: pos.mfeRs,
      maeRs: pos.maeRs,
    };

    this.closedTrades.unshift(trade);
    if (this.closedTrades.length > MAX_CLOSED_TRADES) {
      this.closedTrades.length = MAX_CLOSED_TRADES;
    }

    const st = this.states.get(pos.futToken);
    if (st) {
      st.stage = 'TRIGGERED';
      st.lastNote = `Closed (${exitLabel}) · Net ${netPnlRs >= 0 ? '+' : ''}₹${Math.round(netPnlRs).toLocaleString('en-IN')}`;
    }

    this.unsubscribeOptionToken(pos.optionToken);
    this.pushEvent(
      'EXIT',
      pos.name,
      `EXIT ${pos.optionSymbol} @ ₹${exitFill.toFixed(2)} · ${exitLabel} · Net ${netPnlRs >= 0 ? '+' : ''}₹${Math.round(netPnlRs).toLocaleString('en-IN')}`,
      istTime,
    );
    this.saveToDisk();
    this.emitUpdate(true);
  }

  manualSquareOff(positionId?: string): OrbScannerSnapshot {
    const ist = getIstParts();
    const iso = new Date().toISOString();
    const targets = positionId
      ? this.openPositions.filter((p) => p.id === positionId)
      : [...this.openPositions];

    for (const pos of targets) {
      const rawBid =
        pos.currentOptBid > 0
          ? pos.currentOptBid
          : pos.currentOptLtp > 0
            ? pos.currentOptLtp
            : pos.avgEntryPrice;
      const fill = Math.max(0.05, round2(rawBid));
      this.closePosition(pos, fill, pos.currentFutLtp || pos.futEntry, 'MANUAL', 'Manual Square-Off', ist.istTime, iso);
    }
    return this.getSnapshot();
  }

  private getOrbEndMin(): number {
    return ORB_START_MIN + this.config.orbMinutes;
  }

  private getOrbBarCount(): number {
    return Math.max(1, Math.round(this.config.orbMinutes / 5));
  }

  /**
   * Re-evaluates ORB High/Low, breakout watch, VWAP filter, and retest expiry across
   * all cached intraday bars when strategy rule parameters change.
   */
  private recomputeAllStatesFromBars() {
    const ist = getIstParts();
    const openByToken = new Set(this.openPositions.map((p) => p.futToken));
    const orbEndMin = this.getOrbEndMin();

    for (const st of this.states.values()) {
      if (openByToken.has(st.fut.token) || st.tradedToday) {
        const orbBars = st.bars.filter((b) => b.slotMin >= ORB_START_MIN && b.slotMin < orbEndMin);
        if (orbBars.length > 0) {
          st.orbHigh = Math.max(...orbBars.map((b) => b.high));
          st.orbLow = Math.min(...orbBars.map((b) => b.low));
          st.orbFinalized = st.bars.some((b) => b.slotMin >= orbEndMin);
        }
        continue;
      }

      const cachedBars = [...st.bars].sort((a, b) => a.slotMin - b.slotMin);
      st.bars = [];
      st.orbHigh = null;
      st.orbLow = null;
      st.orbFinalized = false;
      st.atr14 = null;
      st.stage = 'WAITING_DATA';
      st.watchSide = null;
      st.watchLevel = null;
      st.breakoutTimeIst = null;
      st.breakoutSlotMin = null;
      st.candlesWaited = 0;
      st.lastSignalTimeIst = null;
      st.lastNote = `Waiting for 09:15–${formatSlotMin(orbEndMin)} ORB`;

      for (const bar of cachedBars) {
        this.processCompletedFiveMinBar(st, bar, {
          allowEntry: false,
          istDay: ist.istDay,
          istTime: ist.istTime,
        });
      }
    }
    this.scheduleBarsSave();
  }

  updateConfig(partial: Partial<OrbScannerConfig>): OrbScannerSnapshot {
    let rulesChanged = false;
    if (partial.autoEnabled !== undefined) this.config.autoEnabled = Boolean(partial.autoEnabled);
    if (partial.startingCapitalRs !== undefined && Number.isFinite(partial.startingCapitalRs)) {
      this.config.startingCapitalRs = Math.max(25_000, Math.round(partial.startingCapitalRs));
    }
    if (partial.lotsPerTrade !== undefined && Number.isFinite(partial.lotsPerTrade)) {
      this.config.lotsPerTrade = Math.max(1, Math.min(20, Math.round(partial.lotsPerTrade)));
    }
    if (partial.dailyLossLimitRs !== undefined && Number.isFinite(partial.dailyLossLimitRs)) {
      this.config.dailyLossLimitRs = Math.max(500, Math.round(partial.dailyLossLimitRs));
    }
    if (partial.slBufferAtrMult !== undefined && Number.isFinite(partial.slBufferAtrMult)) {
      this.config.slBufferAtrMult = Math.max(0, Math.min(2, round2(partial.slBufferAtrMult)));
    }
    if (partial.breakevenTriggerR !== undefined && Number.isFinite(partial.breakevenTriggerR)) {
      this.config.breakevenTriggerR = Math.max(0.5, Math.min(5, round2(partial.breakevenTriggerR)));
    }
    if (partial.breakevenLockR !== undefined && Number.isFinite(partial.breakevenLockR)) {
      this.config.breakevenLockR = Math.max(0, Math.min(2, round2(partial.breakevenLockR)));
    }
    if (partial.trailAtrMult !== undefined && Number.isFinite(partial.trailAtrMult)) {
      this.config.trailAtrMult = Math.max(0.5, Math.min(6, round2(partial.trailAtrMult)));
    }
    this.config.slModelVersion = 2;
    if (partial.maxSpreadPct !== undefined && Number.isFinite(partial.maxSpreadPct)) {
      this.config.maxSpreadPct = Math.max(0.2, Math.min(10, round2(partial.maxSpreadPct)));
    }
    // HFT real-fill mode: zero extra slippage always
    this.config.slippagePerUnitRs = 0;

    if (partial.orbMinutes !== undefined && Number.isFinite(partial.orbMinutes)) {
      const next = normalizeOrbMinutes(partial.orbMinutes);
      if (next !== this.config.orbMinutes) {
        this.config.orbMinutes = next;
        rulesChanged = true;
      }
    }
    if (partial.maxWatchCandles !== undefined && Number.isFinite(partial.maxWatchCandles)) {
      const next = normalizeWatchCandles(partial.maxWatchCandles);
      if (next !== this.config.maxWatchCandles) {
        this.config.maxWatchCandles = next;
        rulesChanged = true;
      }
    }
    if (partial.vwapFilterEnabled !== undefined) {
      const next = Boolean(partial.vwapFilterEnabled);
      if (next !== this.config.vwapFilterEnabled) {
        this.config.vwapFilterEnabled = next;
        rulesChanged = true;
      }
    }
    if (partial.vpShiftFilterEnabled !== undefined) {
      const next = Boolean(partial.vpShiftFilterEnabled);
      if (next !== this.config.vpShiftFilterEnabled) {
        this.config.vpShiftFilterEnabled = next;
        rulesChanged = true;
        if (next && this.lastVpSyncDay !== getIstParts().istDay && !this.vpSync.running) {
          void this.refreshVolumeProfiles(false);
        }
      }
    }
    if (partial.includeIndices !== undefined) this.config.includeIndices = Boolean(partial.includeIndices);
    if (partial.includeStocks !== undefined) this.config.includeStocks = Boolean(partial.includeStocks);
    if (partial.allowAfterCutoff !== undefined) this.config.allowAfterCutoff = Boolean(partial.allowAfterCutoff);

    const hasMissingEnabledVp =
      this.config.vpShiftFilterEnabled &&
      Array.from(this.states.values()).some((s) => this.isTypeEnabled(s.fut.instrumenttype) && !s.vpShift);
    if (hasMissingEnabledVp && !this.vpSync.running && (partial.includeIndices || partial.includeStocks)) {
      this.lastVpSyncDay = '';
      void this.refreshVolumeProfiles(false);
    }

    if (rulesChanged) {
      this.recomputeAllStatesFromBars();
    }

    this.saveToDisk();
    this.emitUpdate(true);
    return this.getSnapshot();
  }

  resetAccount(): OrbScannerSnapshot {
    for (const pos of [...this.openPositions]) {
      this.unsubscribeOptionToken(pos.optionToken);
    }
    this.openPositions = [];
    this.closedTrades = [];
    this.createdAtIso = new Date().toISOString();
    for (const st of this.states.values()) {
      st.tradedToday = false;
      if (st.stage === 'IN_TRADE' || st.stage === 'TRIGGERED') {
        st.stage = st.orbFinalized ? 'SCANNING' : 'ORB_FORMING';
      }
    }
    this.pushEvent('INFO', 'ACCOUNT', 'ORB Scanner paper account reset');
    this.saveToDisk();
    this.emitUpdate(true);
    return this.getSnapshot();
  }

  // Internal helper exposed for deterministic unit verification
  getRuntimeStateByToken(token: string): SymbolRuntimeState | undefined {
    return this.states.get(token);
  }

  registerTestFuture(fut: FoFutureRecord): SymbolRuntimeState {
    const todayIst = getIstParts().istDay;
    const st: SymbolRuntimeState = {
      fut,
      istDay: todayIst,
      ltp: 0,
      prevClose: 0,
      lastFeed: 'REST',
      orbHigh: null,
      orbLow: null,
      orbFinalized: false,
      atr14: null,
      bars: [],
      currentBar: null,
      stage: 'ORB_FORMING',
      watchSide: null,
      watchLevel: null,
      breakoutTimeIst: null,
      breakoutSlotMin: null,
      candlesWaited: 0,
      tradedToday: false,
      lastSignalTimeIst: null,
      lastNote: 'Initialized',
      lastTickMs: Date.now(),
      lastCumVol: 0,
      angelVwap: null,
      vpShift: null,
    };
    this.states.set(fut.token, st);
    return st;
  }

  private computeAnalytics(): OrbAnalytics {
    const chrono = [...this.closedTrades].reverse();
    const totalTrades = chrono.length;
    const wins = chrono.filter((t) => t.netPnlRs > 0);
    const losses = chrono.filter((t) => t.netPnlRs < 0);
    const grossPnlRs = Math.round(chrono.reduce((a, t) => a + t.grossPnlRs, 0));
    const totalChargesRs = round2(chrono.reduce((a, t) => a + t.charges.totalChargesRs, 0));
    const netPnlRs = Math.round(chrono.reduce((a, t) => a + t.netPnlRs, 0));
    const sumWins = wins.reduce((a, t) => a + t.netPnlRs, 0);
    const sumLossesAbs = Math.abs(losses.reduce((a, t) => a + t.netPnlRs, 0));
    const profitFactor = sumLossesAbs > 0 ? round2(sumWins / sumLossesAbs) : wins.length > 0 ? 99 : null;

    let equity = this.config.startingCapitalRs;
    let peakEq = equity;
    let maxDrawdownRs = 0;
    let maxDrawdownPct = 0;
    const equityCurve: OrbEquityPoint[] = [
      { tsIso: this.createdAtIso, label: 'Start', equityRs: equity, netPnlRs: 0 },
    ];

    for (const t of chrono) {
      equity += t.netPnlRs;
      if (equity > peakEq) peakEq = equity;
      const dd = peakEq - equity;
      if (dd > maxDrawdownRs) {
        maxDrawdownRs = dd;
        maxDrawdownPct = peakEq > 0 ? round2((dd / peakEq) * 100) : 0;
      }
      equityCurve.push({
        tsIso: t.exitTsIso,
        label: `${t.name} ${t.exitTimeIst.slice(0, 5)}`,
        equityRs: Math.round(equity),
        netPnlRs: t.netPnlRs,
      });
    }

    return {
      totalTrades,
      wins: wins.length,
      losses: losses.length,
      winRatePct: totalTrades > 0 ? round2((wins.length / totalTrades) * 100) : 0,
      grossPnlRs,
      totalChargesRs,
      netPnlRs,
      returnPct: this.config.startingCapitalRs > 0 ? round2((netPnlRs / this.config.startingCapitalRs) * 100) : 0,
      profitFactor,
      expectancyRs: totalTrades > 0 ? Math.round(netPnlRs / totalTrades) : 0,
      avgWinRs: wins.length > 0 ? Math.round(sumWins / wins.length) : 0,
      avgLossRs: losses.length > 0 ? Math.round(-sumLossesAbs / losses.length) : 0,
      bestTradeRs: totalTrades > 0 ? Math.max(...chrono.map((t) => t.netPnlRs)) : 0,
      worstTradeRs: totalTrades > 0 ? Math.min(...chrono.map((t) => t.netPnlRs)) : 0,
      avgHoldMinutes: totalTrades > 0 ? round2(chrono.reduce((a, t) => a + t.holdMinutes, 0) / totalTrades) : 0,
      maxDrawdownRs: Math.round(maxDrawdownRs),
      maxDrawdownPct,
      bySide: buildBuckets(chrono, (t) => ({ key: t.action, label: t.action === 'BUY_CE' ? 'Call (CE)' : 'Put (PE)' })),
      byCategory: buildBuckets(chrono, (t) => ({ key: t.instrumenttype, label: t.instrumenttype === 'FUTIDX' ? 'Indices' : 'Stocks' })),
      byExitReason: buildBuckets(chrono, (t) => ({ key: t.exitReason, label: t.exitReason })),
      equityCurve,
    };
  }

  getSnapshot(): OrbScannerSnapshot {
    const ist = getIstParts();
    const todayStats = this.getTodayStats(ist.istDay);

    let orbFormingCount = 0;
    let scanningCount = 0;
    let watchCount = 0;
    let inTradeCount = 0;
    let triggeredCount = 0;
    let expiredCount = 0;
    let skippedCount = 0;

    const stageRank: Record<ScannerStage, number> = {
      IN_TRADE: 0,
      TRIGGERED: 1,
      WATCH_CE: 2,
      WATCH_PE: 2,
      SCANNING: 3,
      ORB_FORMING: 4,
      SKIPPED: 5,
      EXPIRED: 6,
      WAITING_DATA: 7,
    };

    const rows: ScannerRowView[] = [];
    for (const st of this.states.values()) {
      if (!this.isTypeEnabled(st.fut.instrumenttype)) continue;
      if (st.stage === 'ORB_FORMING') orbFormingCount++;
      else if (st.stage === 'SCANNING') scanningCount++;
      else if (st.stage === 'WATCH_CE' || st.stage === 'WATCH_PE') watchCount++;
      else if (st.stage === 'IN_TRADE') inTradeCount++;
      else if (st.stage === 'TRIGGERED') triggeredCount++;
      else if (st.stage === 'EXPIRED') expiredCount++;
      else if (st.stage === 'SKIPPED') skippedCount++;

      const dayChangePct =
        st.prevClose > 0 && st.ltp > 0 ? round2(((st.ltp - st.prevClose) / st.prevClose) * 100) : 0;
      const orbRangePct =
        st.orbHigh !== null && st.orbLow !== null && st.orbLow > 0
          ? round2(((st.orbHigh - st.orbLow) / st.orbLow) * 100)
          : null;
      const vwap = st.angelVwap !== null && st.angelVwap > 0 ? st.angelVwap : computeSessionVwap(st.bars, st.currentBar);
      const refPrice = st.ltp > 0 ? st.ltp : st.currentBar?.close ?? st.bars[st.bars.length - 1]?.close ?? 0;
      const vwapBias: 'ABOVE' | 'BELOW' | null =
        vwap !== null && refPrice > 0 ? (refPrice > vwap ? 'ABOVE' : 'BELOW') : null;
      const pair = st.ltp > 0 ? foUniverse.getAtmOptionPair(st.fut.name, st.ltp, ist.istDay) : null;

      rows.push({
        name: st.fut.name,
        futSymbol: st.fut.symbol,
        futToken: st.fut.token,
        instrumenttype: st.fut.instrumenttype,
        expiry: st.fut.expiry,
        lotsize: st.fut.lotsize,
        stage: st.stage,
        ltp: st.ltp,
        dayChangePct,
        orbHigh: st.orbHigh,
        orbLow: st.orbLow,
        orbRangePct,
        vwap,
        vwapBias,
        vpShift: st.vpShift,
        atr5m: st.atr14,
        barsCount: st.bars.length,
        watchSide: st.watchSide,
        watchLevel: st.watchLevel,
        breakoutTimeIst: st.breakoutTimeIst,
        candlesWaited: st.candlesWaited,
        maxWatchCandles: this.config.maxWatchCandles,
        atmStrike: pair?.atmStrike ?? null,
        atmCeSymbol: pair?.ce?.symbol ?? null,
        atmPeSymbol: pair?.pe?.symbol ?? null,
        lastSignalTimeIst: st.lastSignalTimeIst,
        lastNote: st.lastNote,
        feedSource: st.lastFeed,
      });
    }

    rows.sort((a, b) => {
      const ra = stageRank[a.stage];
      const rb = stageRank[b.stage];
      if (ra !== rb) return ra - rb;
      if (a.instrumenttype !== b.instrumenttype) return a.instrumenttype === 'FUTIDX' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    const realizedNetPnlRs = Math.round(this.closedTrades.reduce((a, t) => a + t.netPnlRs, 0));
    const capitalDeployedRs = Math.round(this.openPositions.reduce((a, p) => a + p.capitalDeployedRs, 0));
    const unrealizedNetRs = Math.round(this.openPositions.reduce((a, p) => a + p.unrealizedNetRs, 0));
    const cashBalanceRs = Math.round(this.config.startingCapitalRs + realizedNetPnlRs - capitalDeployedRs);
    const equityRs = Math.round(cashBalanceRs + capitalDeployedRs + unrealizedNetRs);

    return {
      config: { ...this.config },
      universe: foUniverse.getStatus(),
      wsState: this.wsState,
      marketPhase: getMarketPhase(),
      istDay: ist.istDay,
      updatedIst: ist.istTime,
      updatedAtIso: new Date().toISOString(),
      backfill: { ...this.backfill },
      vpSync: { ...this.vpSync },
      summary: {
        totalSymbols: rows.length,
        orbFormingCount,
        scanningCount,
        watchCount,
        inTradeCount,
        triggeredCount,
        expiredCount,
        skippedCount,
        startingCapitalRs: this.config.startingCapitalRs,
        cashBalanceRs,
        capitalDeployedRs,
        unrealizedNetRs,
        realizedNetPnlRs,
        equityRs,
        todayTrades: todayStats.todayTrades,
        todayWins: todayStats.todayWins,
        todayLosses: todayStats.todayLosses,
        todayNetPnlRs: todayStats.todayNetPnlRs,
        dailyLocked: todayStats.dailyLocked,
        dailyLockReason: todayStats.dailyLockReason,
      },
      openPositions: this.openPositions.map((p) => ({ ...p })),
      rows,
      closedTrades: this.closedTrades.slice(0, 200),
      analytics: this.computeAnalytics(),
      events: this.events.slice(0, 40),
    };
  }

  toCsv(): string {
    const header = [
      'ID', 'Date', 'Name', 'Type', 'Action', 'OptionSymbol', 'Strike', 'Expiry',
      'Lots', 'Qty', 'EntryTime', 'ExitTime', 'HoldMin', 'EntryPrice', 'ExitPrice',
      'OrbHigh', 'OrbLow', 'FutEntry', 'FutExit', 'InitialFutSL', 'FinalTrailSL', 'PeakFut',
      'AtrAtEntry', 'ExitReason', 'GrossPnL', 'TotalCharges', 'NetPnL', 'ReturnPct', 'MFE', 'MAE',
    ].join(',');
    const lines = [...this.closedTrades].reverse().map((t) => [
      t.id, t.istDay, t.name, t.instrumenttype, t.action, t.optionSymbol, t.strike, t.expiry,
      t.lots, t.qty, t.entryTimeIst, t.exitTimeIst, t.holdMinutes, t.avgEntryPrice, t.avgExitPrice,
      t.orbHigh, t.orbLow, t.futEntry, t.futExit, t.initialFutSl, t.finalTrailSl, t.peakFutPrice,
      t.atrAtEntry, t.exitReason, t.grossPnlRs, t.charges.totalChargesRs, t.netPnlRs, t.returnPctOnCapital, t.mfeRs, t.maeRs,
    ].join(','));
    return [header, ...lines].join('\n');
  }
}

export const orbScannerEngine = new OrbScannerEngine();
