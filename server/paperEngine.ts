import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { angelClient, type AngelMarketQuote, type AngelOptionGreek } from './angelClient.ts';
import type { PlaybookBoardResponse, PlaybookRow } from './playbookEngine.ts';
import { scripMaster, type OptionInstrumentRecord } from './scripMaster.ts';
import { telegramNotifier, type TelegramStatus } from './telegram.ts';

export type PaperOptionType = 'CE' | 'PE';
export type PaperPricingSource = 'ANGEL1_DEPTH' | 'ANGEL1_LTP' | 'ANGEL1_CLOSE';
export type PaperExitReason =
  | 'TARGET_2'
  | 'TARGET_1'
  | 'TARGET_1_SL'
  | 'UNDERLYING_SL'
  | 'EOD_SQUAREOFF'
  | 'MANUAL';

export interface PaperPosition {
  id: string;
  token: string;
  optionToken: string;
  exch_seg: string;
  symbol: string;
  name: string;
  optionSymbol: string;
  optionType: PaperOptionType;
  strike: number;
  expiry: string;
  lotSize: number;
  qty: number;
  levelLabel: string;
  levelKind: string;
  levelPrice: number;
  playbookRR: number | null;
  openedAtIso: string;
  openedAtIst: string;
  openedIstDay: string;
  entryUnderlying: number;
  currentUnderlying: number;
  initialUnderlyingSl: number;
  underlyingSl: number;
  target1Price: number;
  target1Label: string | null;
  target2Price: number | null;
  target2Label: string | null;
  t1Hit: boolean;
  t1HitAtIst: string | null;
  t1OptionPrice: number | null;
  slMovedToT1: boolean;
  entryOptionPrice: number;
  currentOptionPrice: number;
  bestBid: number;
  bestAsk: number;
  spreadPct: number | null;
  optionVolume: number;
  openInterest: number;
  impliedVolatility: number | null;
  delta: number | null;
  thetaPerDay: number | null;
  buyCostRs: number;
  entryChargesRs: number;
  unrealizedGrossRs: number;
  unrealizedNetRs: number;
  unrealizedPct: number;
  pricingSource: PaperPricingSource;
}

export interface PaperClosedTrade {
  id: string;
  token: string;
  optionToken: string;
  exch_seg: string;
  name: string;
  optionSymbol: string;
  optionType: PaperOptionType;
  strike: number;
  expiry: string;
  qty: number;
  levelLabel: string;
  levelKind: string;
  playbookRR: number | null;
  openedAtIst: string;
  closedAtIst: string;
  openedIstDay: string;
  closedIstDay: string;
  holdMinutes: number;
  entryUnderlying: number;
  exitUnderlying: number;
  underlyingMovePct: number;
  initialUnderlyingSl: number;
  underlyingSl: number;
  target1Price: number;
  target2Price: number | null;
  t1Hit: boolean;
  t1HitAtIst: string | null;
  t1OptionPrice: number | null;
  slMovedToT1: boolean;
  entryOptionPrice: number;
  exitOptionPrice: number;
  grossPnlRs: number;
  chargesRs: number;
  netPnlRs: number;
  netPnlPct: number;
  exitReason: PaperExitReason;
  exitReasonLabel: string;
  pricingSource: PaperPricingSource;
}

export interface PaperLevelSummary {
  levelKind: string;
  trades: number;
  t1Hits: number;
  t2Hits: number;
  t1TrailExits: number;
  slHits: number;
  eodExits: number;
  t1HitRatePct: number;
  winRatePct: number;
  avgNetPct: number;
  totalNetRs: number;
}

export interface PaperLogEntry {
  id: string;
  timeIst: string;
  istDay: string;
  kind: 'ENTRY' | 'T1' | 'EXIT' | 'SKIP' | 'SYSTEM';
  symbol?: string;
  message: string;
}

export interface PaperStats {
  openCount: number;
  closedCount: number;
  t1HitsTotal: number;
  t2HitsTotal: number;
  t1TrailCount: number;
  slHitsTotal: number;
  eodCount: number;
  wins: number;
  losses: number;
  t1HitRatePct: number;
  winRatePct: number;
  totalGrossRs: number;
  totalChargesRs: number;
  totalNetRs: number;
  avgNetPct: number;
  profitFactor: number | null;
}

export interface PaperStateResponse {
  istDay: string;
  istTime: string;
  marketOpen: boolean;
  optionsCatalogCount: number;
  angelQuoteStatus: 'OK' | 'UNAVAILABLE' | 'IDLE';
  lastQuoteError: string | null;
  lastEvalIst: string | null;
  eventsProcessed: number;
  telegram: TelegramStatus;
  stats: PaperStats;
  levelBreakdown: PaperLevelSummary[];
  positions: PaperPosition[];
  trades: PaperClosedTrade[];
  logs: PaperLogEntry[];
}

interface PersistedPaperFile {
  version: 4;
  positions: PaperPosition[];
  trades: PaperClosedTrade[];
  logs: PaperLogEntry[];
  updatedAtIso: string;
}

const STORE_DIR = path.resolve(process.cwd(), 'data', 'store');
const PAPER_STORE_PATH = path.resolve(STORE_DIR, 'paper-trading.json');
const PAPER_VERSION = 4;
const IST_OFFSET_MS = 330 * 60 * 1000;
const MAX_SPREAD_PCT = 5.0;
const ENTRY_TOUCH_PCT = 0.10;
const QUOTE_REFRESH_MIN_GAP_MS = 1_200; // event-driven, throttled strictly to protect Angel One rate limit
const ENTRY_RETRY_COOLDOWN_MS = 60_000; // avoid re-querying a rejected wide-spread option every tick
const GREEKS_TTL_MS = 60_000;
const EOD_SQUAREOFF_MINUTES = 15 * 60 + 20;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function fmtRsPlain(n: number): string {
  const abs = Math.abs(Math.round(n)).toLocaleString('en-IN');
  return n >= 0 ? `+₹${abs}` : `-₹${abs}`;
}

function nowIstInfo(): { istDay: string; istTime: string; minutes: number; weekday: number } {
  const ist = new Date(Date.now() + IST_OFFSET_MS);
  const istDay = `${ist.getUTCFullYear()}-${pad2(ist.getUTCMonth() + 1)}-${pad2(ist.getUTCDate())}`;
  const hh = ist.getUTCHours();
  const mm = ist.getUTCMinutes();
  const istTime = `${pad2(hh)}:${pad2(mm)}`;
  return { istDay, istTime, minutes: hh * 60 + mm, weekday: ist.getUTCDay() };
}

function isNseMarketOpen(info: { minutes: number; weekday: number }): boolean {
  if (info.weekday === 0 || info.weekday === 6) return false;
  return info.minutes >= 9 * 60 + 15 && info.minutes <= 15 * 60 + 29;
}

function calcBuyLegCharges(turnover: number): number {
  const brokerage = 20;
  const exchTxn = turnover * 0.0003503;
  const sebi = turnover * 0.000001;
  const gst = (brokerage + exchTxn + sebi) * 0.18;
  const stamp = turnover * 0.00003;
  return round2(brokerage + exchTxn + sebi + gst + stamp);
}

function calcSellLegCharges(turnover: number): number {
  const brokerage = 20;
  const stt = turnover * 0.001;
  const exchTxn = turnover * 0.0003503;
  const sebi = turnover * 0.000001;
  const gst = (brokerage + exchTxn + sebi) * 0.18;
  return round2(brokerage + stt + exchTxn + sebi + gst);
}

function exitReasonLabel(reason: PaperExitReason): string {
  switch (reason) {
    case 'TARGET_2':
      return 'Target 2 Hit';
    case 'TARGET_1':
      return 'Target 1 Hit';
    case 'TARGET_1_SL':
      return 'T1 Trail SL Hit';
    case 'UNDERLYING_SL':
      return 'Playbook SL Hit';
    case 'EOD_SQUAREOFF':
      return 'EOD 15:20 Exit';
    case 'MANUAL':
      return 'Manual Close';
  }
}

function pickQuotePrices(quote: AngelMarketQuote, side: 'BUY' | 'SELL'): {
  price: number;
  markPrice: number;
  source: PaperPricingSource;
  spreadPct: number | null;
} | null {
  const hasDepth = quote.bestBid > 0 && quote.bestAsk > 0 && quote.bestAsk >= quote.bestBid;
  const spreadPct = hasDepth
    ? round2(((quote.bestAsk - quote.bestBid) / quote.bestAsk) * 100)
    : null;

  if (side === 'BUY' && quote.bestAsk > 0) {
    const mark = quote.bestBid > 0 ? round2((quote.bestBid + quote.bestAsk) / 2) : round2(quote.ltp || quote.bestAsk);
    return { price: round2(quote.bestAsk), markPrice: mark, source: 'ANGEL1_DEPTH', spreadPct };
  }
  if (side === 'SELL' && quote.bestBid > 0) {
    const mark = quote.bestAsk > 0 ? round2((quote.bestBid + quote.bestAsk) / 2) : round2(quote.ltp || quote.bestBid);
    return { price: round2(quote.bestBid), markPrice: mark, source: 'ANGEL1_DEPTH', spreadPct };
  }
  if (quote.ltp > 0) {
    return { price: round2(quote.ltp), markPrice: round2(quote.ltp), source: 'ANGEL1_LTP', spreadPct };
  }
  if (quote.close > 0) {
    return { price: round2(quote.close), markPrice: round2(quote.close), source: 'ANGEL1_CLOSE', spreadPct };
  }
  return null;
}

export class PaperTradingEngine {
  private data: PersistedPaperFile;
  private lastEvalIst: string | null = null;
  private lastQuoteFetchAtMs = 0;
  private eventsProcessed = 0;
  private angelQuoteStatus: 'OK' | 'UNAVAILABLE' | 'IDLE' = 'IDLE';
  private lastQuoteError: string | null = null;
  private greeksCache = new Map<string, { fetchedAtMs: number; rows: AngelOptionGreek[] }>();
  private skipCooldown = new Map<string, number>();
  private evalInFlight = false;
  private pendingRescan = false;
  private rescanTimer: NodeJS.Timeout | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private savePending = false;
  private saveInFlight = false;
  private eodTimer: NodeJS.Timeout | null = null;
  private latestBoard: PlaybookBoardResponse | null = null;

  constructor() {
    this.data = this.createEmpty();
    this.loadFromDisk();
  }

  private createEmpty(): PersistedPaperFile {
    const info = nowIstInfo();
    return {
      version: PAPER_VERSION,
      positions: [],
      trades: [],
      logs: [
        {
          id: crypto.randomUUID(),
          timeIst: info.istTime,
          istDay: info.istDay,
          kind: 'SYSTEM',
          message: 'Continuous Playbook level study active. Tracks every Touching Watch Long (CE) / Watch Short (PE) using real Angel One OPTSTK Bid/Ask quotes, T1 milestone, T2 final target, and Playbook SL.',
        },
      ],
      updatedAtIso: new Date().toISOString(),
    };
  }

  private loadFromDisk() {
    try {
      if (!fs.existsSync(PAPER_STORE_PATH)) return;
      const parsed = JSON.parse(fs.readFileSync(PAPER_STORE_PATH, 'utf8')) as Partial<PersistedPaperFile>;
      if (!parsed || parsed.version !== PAPER_VERSION) return;
      this.data = {
        version: PAPER_VERSION,
        positions: Array.isArray(parsed.positions) ? parsed.positions : [],
        trades: Array.isArray(parsed.trades) ? parsed.trades : [],
        logs: Array.isArray(parsed.logs) ? parsed.logs.slice(0, 200) : [],
        updatedAtIso: typeof parsed.updatedAtIso === 'string' ? parsed.updatedAtIso : new Date().toISOString(),
      };
    } catch {
      // reset cleanly on incompatible version
    }
  }

  private saveToDisk() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.savePending = false;
    try {
      if (!fs.existsSync(STORE_DIR)) fs.mkdirSync(STORE_DIR, { recursive: true });
      const tmp = `${PAPER_STORE_PATH}.${process.pid}.${Date.now()}.tmp`;
      this.data.updatedAtIso = new Date().toISOString();
      fs.writeFileSync(tmp, JSON.stringify(this.data), 'utf8');
      fs.renameSync(tmp, PAPER_STORE_PATH);
    } catch {
      // non-fatal
    }
  }

  private saveToDiskSoon() {
    this.savePending = true;
    if (this.saveTimer || this.saveInFlight) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flushAsync();
    }, 5_000);
  }

  private async flushAsync() {
    if (!this.savePending || this.saveInFlight) return;
    this.savePending = false;
    this.saveInFlight = true;
    try {
      if (!fs.existsSync(STORE_DIR)) fs.mkdirSync(STORE_DIR, { recursive: true });
      const tmp = `${PAPER_STORE_PATH}.${process.pid}.${Date.now()}.tmp`;
      this.data.updatedAtIso = new Date().toISOString();
      await fs.promises.writeFile(tmp, JSON.stringify(this.data), 'utf8');
      await fs.promises.rename(tmp, PAPER_STORE_PATH);
    } catch {
      // non-fatal
    } finally {
      this.saveInFlight = false;
      if (this.savePending && !this.saveTimer) {
        this.saveToDiskSoon();
      }
    }
  }

  flushPendingSave() {
    if (this.savePending) {
      this.saveToDisk();
    }
  }

  startEodWatchdog(getBoard: () => PlaybookBoardResponse) {
    if (this.eodTimer) return;
    this.eodTimer = setInterval(() => {
      if (this.data.positions.length === 0) return;
      const info = nowIstInfo();
      if (isNseMarketOpen(info) && info.minutes >= EOD_SQUAREOFF_MINUTES) {
        try {
          void this.evaluate(getBoard(), false);
        } catch {
          // non-fatal
        }
      }
    }, 15_000);
    this.eodTimer.unref?.();
  }

  stopEodWatchdog() {
    if (this.eodTimer) {
      clearInterval(this.eodTimer);
      this.eodTimer = null;
    }
    if (this.rescanTimer) {
      clearTimeout(this.rescanTimer);
      this.rescanTimer = null;
    }
  }

  private addLog(kind: PaperLogEntry['kind'], message: string, symbol?: string) {
    const info = nowIstInfo();
    this.data.logs.unshift({
      id: crypto.randomUUID(),
      timeIst: info.istTime,
      istDay: info.istDay,
      kind,
      ...(symbol ? { symbol } : {}),
      message,
    });
    if (this.data.logs.length > 200) {
      this.data.logs.length = 200;
    }
  }

  private async getOptionGreek(name: string, expiry: string, strike: number, optionType: PaperOptionType): Promise<AngelOptionGreek | null> {
    const key = `${name.toUpperCase()}:${expiry.toUpperCase()}`;
    const cached = this.greeksCache.get(key);
    let rows: AngelOptionGreek[] = [];
    if (cached && Date.now() - cached.fetchedAtMs < GREEKS_TTL_MS) {
      rows = cached.rows;
    } else {
      try {
        rows = await angelClient.fetchOptionGreeks(name, expiry);
        this.greeksCache.set(key, { fetchedAtMs: Date.now(), rows });
      } catch {
        this.greeksCache.set(key, { fetchedAtMs: Date.now(), rows: [] });
        return null;
      }
    }
    return rows.find((g) => g.optionType === optionType && Math.abs(g.strikePrice - strike) < 0.05) ?? null;
  }

  private buildStatsAndBreakdown(): { stats: PaperStats; levelBreakdown: PaperLevelSummary[] } {
    const trades = this.data.trades;
    let t1HitsTotal = 0;
    let t2HitsTotal = 0;
    let t1TrailCount = 0;
    let slHitsTotal = 0;
    let eodCount = 0;
    let wins = 0;
    let losses = 0;
    let totalGrossRs = 0;
    let totalChargesRs = 0;
    let totalNetRs = 0;
    let sumNetPct = 0;
    let grossWin = 0;
    let grossLossAbs = 0;

    const byLevel = new Map<string, PaperLevelSummary>();
    for (const tr of trades) {
      if (tr.t1Hit) t1HitsTotal++;
      if (tr.exitReason === 'TARGET_2') t2HitsTotal++;
      else if (tr.exitReason === 'TARGET_1_SL') t1TrailCount++;
      else if (tr.exitReason === 'UNDERLYING_SL') slHitsTotal++;
      else if (tr.exitReason === 'EOD_SQUAREOFF') eodCount++;

      if (tr.netPnlRs > 0) {
        wins++;
        grossWin += tr.netPnlRs;
      } else {
        losses++;
        grossLossAbs += Math.abs(tr.netPnlRs);
      }

      totalGrossRs += tr.grossPnlRs;
      totalChargesRs += tr.chargesRs;
      totalNetRs += tr.netPnlRs;
      sumNetPct += tr.netPnlPct;

      let bucket = byLevel.get(tr.levelKind);
      if (!bucket) {
        bucket = {
          levelKind: tr.levelKind,
          trades: 0,
          t1Hits: 0,
          t2Hits: 0,
          t1TrailExits: 0,
          slHits: 0,
          eodExits: 0,
          t1HitRatePct: 0,
          winRatePct: 0,
          avgNetPct: 0,
          totalNetRs: 0,
        };
        byLevel.set(tr.levelKind, bucket);
      }
      bucket.trades++;
      if (tr.t1Hit) bucket.t1Hits++;
      if (tr.exitReason === 'TARGET_2') bucket.t2Hits++;
      else if (tr.exitReason === 'TARGET_1_SL') bucket.t1TrailExits++;
      else if (tr.exitReason === 'UNDERLYING_SL') bucket.slHits++;
      else if (tr.exitReason === 'EOD_SQUAREOFF') bucket.eodExits++;
      bucket.totalNetRs += tr.netPnlRs;
      bucket.avgNetPct += tr.netPnlPct;
    }

    const levelBreakdown = Array.from(byLevel.values())
      .map((b) => {
        const bWins = trades.filter((t) => t.levelKind === b.levelKind && t.netPnlRs > 0).length;
        return {
          ...b,
          t1HitRatePct: b.trades > 0 ? round1((b.t1Hits / b.trades) * 100) : 0,
          winRatePct: b.trades > 0 ? round1((bWins / b.trades) * 100) : 0,
          avgNetPct: b.trades > 0 ? round2(b.avgNetPct / b.trades) : 0,
          totalNetRs: round2(b.totalNetRs),
        };
      })
      .sort((a, b) => b.totalNetRs - a.totalNetRs);

    const closedCount = trades.length;
    return {
      stats: {
        openCount: this.data.positions.length,
        closedCount,
        t1HitsTotal,
        t2HitsTotal,
        t1TrailCount,
        slHitsTotal,
        eodCount,
        wins,
        losses,
        t1HitRatePct: closedCount > 0 ? round1((t1HitsTotal / closedCount) * 100) : 0,
        winRatePct: closedCount > 0 ? round1((wins / closedCount) * 100) : 0,
        totalGrossRs: round2(totalGrossRs),
        totalChargesRs: round2(totalChargesRs),
        totalNetRs: round2(totalNetRs),
        avgNetPct: closedCount > 0 ? round2(sumNetPct / closedCount) : 0,
        profitFactor: grossLossAbs > 0 ? round2(grossWin / grossLossAbs) : null,
      },
      levelBreakdown,
    };
  }

  getState(): PaperStateResponse {
    const info = nowIstInfo();
    const { stats, levelBreakdown } = this.buildStatsAndBreakdown();
    return {
      istDay: info.istDay,
      istTime: info.istTime,
      marketOpen: isNseMarketOpen(info),
      optionsCatalogCount: scripMaster.getOptionsCount(),
      angelQuoteStatus: this.angelQuoteStatus,
      lastQuoteError: this.lastQuoteError,
      lastEvalIst: this.lastEvalIst,
      eventsProcessed: this.eventsProcessed,
      telegram: telegramNotifier.getStatus(),
      stats,
      levelBreakdown,
      positions: [...this.data.positions],
      trades: [...this.data.trades],
      logs: [...this.data.logs],
    };
  }

  clearAll(): PaperStateResponse {
    this.skipCooldown.clear();
    this.data = this.createEmpty();
    this.saveToDisk();
    return this.getState();
  }

  private async ensureOptionsLoaded(): Promise<boolean> {
    if (scripMaster.getOptionsCount() > 0) return true;
    try {
      await scripMaster.ensureLoaded(true);
    } catch {
      return false;
    }
    return scripMaster.getOptionsCount() > 0;
  }

  private async openFromContract(params: {
    row: PlaybookRow;
    opt: OptionInstrumentRecord;
    quote: AngelMarketQuote;
    skipSpreadCheck?: boolean;
  }): Promise<{ ok: boolean; reason?: string }> {
    const { row, opt, quote, skipSpreadCheck = false } = params;
    const info = nowIstInfo();

    if (this.data.positions.some((p) => p.token === row.token)) {
      return { ok: false, reason: 'Already open' };
    }
    const priced = pickQuotePrices(quote, 'BUY');
    if (!priced || priced.price <= 0) {
      return { ok: false, reason: `No valid Angel One quote for ${opt.symbol}` };
    }
    if (!skipSpreadCheck && priced.spreadPct !== null && priced.spreadPct > MAX_SPREAD_PCT) {
      return { ok: false, reason: `spread ${priced.spreadPct.toFixed(1)}% > ${MAX_SPREAD_PCT}%` };
    }

    const qty = opt.lotsize;
    const buyCostRs = round2(priced.price * qty);
    const entryChargesRs = calcBuyLegCharges(buyCostRs);

    const target1Price =
      row.plan.target1Price ??
      round2(opt.optionType === 'CE' ? row.refPrice * 1.01 : row.refPrice * 0.99);
    const target2Price = row.plan.target2Price ?? null;
    const exitRef = quote.bestBid > 0 ? quote.bestBid : priced.markPrice;
    const estExitCharges = calcSellLegCharges(exitRef * qty);
    const gross = (exitRef - priced.price) * qty;

    const pos: PaperPosition = {
      id: crypto.randomUUID(),
      token: row.token,
      optionToken: opt.token,
      exch_seg: opt.exch_seg,
      symbol: row.symbol,
      name: opt.name,
      optionSymbol: opt.symbol,
      optionType: opt.optionType,
      strike: opt.strike,
      expiry: opt.expiry,
      lotSize: opt.lotsize,
      qty,
      levelLabel: row.activeLevel.label,
      levelKind: row.activeLevel.kind,
      levelPrice: row.activeLevel.price,
      playbookRR: row.plan.rrRatio,
      openedAtIso: new Date().toISOString(),
      openedAtIst: info.istTime,
      openedIstDay: info.istDay,
      entryUnderlying: row.refPrice,
      currentUnderlying: row.refPrice,
      initialUnderlyingSl: row.plan.invalidationPrice,
      underlyingSl: row.plan.invalidationPrice,
      target1Price,
      target1Label: row.plan.target1Label,
      target2Price,
      target2Label: row.plan.target2Label,
      t1Hit: false,
      t1HitAtIst: null,
      t1OptionPrice: null,
      slMovedToT1: false,
      entryOptionPrice: priced.price,
      currentOptionPrice: priced.markPrice,
      bestBid: round2(quote.bestBid),
      bestAsk: round2(quote.bestAsk),
      spreadPct: priced.spreadPct,
      optionVolume: quote.tradeVolume,
      openInterest: quote.opnInterest,
      impliedVolatility: null,
      delta: null,
      thetaPerDay: null,
      buyCostRs,
      entryChargesRs,
      unrealizedGrossRs: round2(gross),
      unrealizedNetRs: round2(gross - entryChargesRs - estExitCharges),
      unrealizedPct: round2(((exitRef - priced.price) / priced.price) * 100),
      pricingSource: priced.source,
    };

    this.data.positions.unshift(pos);

    const t2Line = target2Price !== null ? `T2: ₹${target2Price.toFixed(2)} (${row.plan.target2Label || 'Next'})` : 'T2: none (exits at T1)';
    const msg =
      `NEW PLAYBOOK TRADE\n` +
      `${opt.symbol} (1 lot · ${qty} qty)\n` +
      `Action: BUY ${opt.optionType} (${row.plan.actionLabel})\n` +
      `Zone: ${row.activeLevel.label} @ ₹${row.activeLevel.price.toFixed(2)}\n` +
      `Spot: ₹${row.refPrice.toFixed(2)}\n` +
      `Option Fill: ₹${priced.price.toFixed(2)} (${priced.source === 'ANGEL1_DEPTH' ? `Ask · Bid ₹${quote.bestBid.toFixed(2)} · Spread ${priced.spreadPct?.toFixed(1)}%` : priced.source.replace('ANGEL1_', 'Angel ')})\n` +
      `SL: ₹${pos.underlyingSl.toFixed(2)}\n` +
      `T1: ₹${pos.target1Price.toFixed(2)} (${pos.target1Label || 'Next'})\n` +
      `${t2Line}\n` +
      `Playbook R:R: ${pos.playbookRR !== null ? pos.playbookRR.toFixed(2) : '—'}\n` +
      `Vol: ${quote.tradeVolume.toLocaleString('en-IN')} · OI: ${quote.opnInterest.toLocaleString('en-IN')}`;

    this.addLog(
      'ENTRY',
      `Opened ${opt.symbol} (${qty} qty) @ ₹${priced.price.toFixed(2)} · ${row.activeLevel.label} ₹${row.activeLevel.price.toFixed(2)} · SL ₹${pos.underlyingSl.toFixed(2)} · T1 ₹${pos.target1Price.toFixed(2)}${target2Price !== null ? ` · T2 ₹${target2Price.toFixed(2)}` : ''}.`,
      opt.name,
    );
    this.saveToDisk();
    void telegramNotifier.sendAlert(msg);

    // Enrich optional Angel One Greeks asynchronously so opening entries never block on Greeks API latency
    void this.getOptionGreek(opt.name, opt.expiry, opt.strike, opt.optionType)
      .then((greek) => {
        if (!greek) return;
        const livePos = this.data.positions.find((p) => p.id === pos.id);
        if (!livePos) return;
        livePos.impliedVolatility = greek.impliedVolatility > 0 ? round2(greek.impliedVolatility) : null;
        livePos.delta = round2(greek.delta);
        livePos.thetaPerDay = round2(greek.theta);
        this.saveToDiskSoon();
      })
      .catch(() => {
        // optional enrichment only
      });

    return { ok: true };
  }

  private markT1Hit(pos: PaperPosition, exitRefPrice: number, istTime: string, trailSlToT1: boolean) {
    pos.t1Hit = true;
    pos.t1HitAtIst = istTime;
    pos.t1OptionPrice = round2(exitRefPrice);

    if (!trailSlToT1) return;

    const oldSl = pos.underlyingSl;
    pos.underlyingSl = pos.target1Price;
    pos.slMovedToT1 = true;

    this.addLog(
      'T1',
      `${pos.optionSymbol} hit Target 1 (₹${pos.target1Price.toFixed(2)}) @ option ₹${exitRefPrice.toFixed(2)}. SL moved ₹${oldSl.toFixed(2)} → ₹${pos.target1Price.toFixed(2)}; letting winner run to T2 ₹${pos.target2Price?.toFixed(2) ?? '—'}.`,
      pos.name,
    );
    void telegramNotifier.sendAlert(
      `TARGET 1 HIT — SL MOVED TO T1\n` +
        `${pos.optionSymbol}\n` +
        `Spot: ₹${pos.currentUnderlying.toFixed(2)} (T1 ₹${pos.target1Price.toFixed(2)})\n` +
        `SL Moved: ₹${oldSl.toFixed(2)} -> ₹${pos.target1Price.toFixed(2)}\n` +
        `Option Bid: ₹${exitRefPrice.toFixed(2)} (Entry ₹${pos.entryOptionPrice.toFixed(2)})\n` +
        `Letting winner run to T2: ₹${pos.target2Price?.toFixed(2) ?? '—'}`,
    );
  }

  private closePositionInternal(posId: string, reason: PaperExitReason, exitQuote?: AngelMarketQuote): boolean {
    const idx = this.data.positions.findIndex((p) => p.id === posId);
    if (idx < 0) return false;
    const pos = this.data.positions[idx];
    const info = nowIstInfo();

    let exitOptionPrice = pos.bestBid > 0 ? pos.bestBid : pos.currentOptionPrice;
    let source: PaperPricingSource = pos.pricingSource;
    if (exitQuote) {
      const priced = pickQuotePrices(exitQuote, 'SELL');
      if (priced) {
        exitOptionPrice = priced.price;
        source = priced.source;
      }
    }

    const sellProceeds = round2(exitOptionPrice * pos.qty);
    const exitCharges = calcSellLegCharges(sellProceeds);
    const totalCharges = round2(pos.entryChargesRs + exitCharges);
    const grossPnlRs = round2((exitOptionPrice - pos.entryOptionPrice) * pos.qty);
    const netPnlRs = round2(grossPnlRs - totalCharges);
    const netPnlPct = pos.buyCostRs > 0 ? round2((netPnlRs / pos.buyCostRs) * 100) : 0;
    const holdMinutes = Math.max(1, Math.round((Date.now() - Date.parse(pos.openedAtIso)) / 60_000));
    const underlyingMovePct =
      pos.entryUnderlying > 0
        ? round2(((pos.currentUnderlying - pos.entryUnderlying) / pos.entryUnderlying) * 100)
        : 0;

    const closed: PaperClosedTrade = {
      id: pos.id,
      token: pos.token,
      optionToken: pos.optionToken,
      exch_seg: pos.exch_seg,
      name: pos.name,
      optionSymbol: pos.optionSymbol,
      optionType: pos.optionType,
      strike: pos.strike,
      expiry: pos.expiry,
      qty: pos.qty,
      levelLabel: pos.levelLabel,
      levelKind: pos.levelKind,
      playbookRR: pos.playbookRR,
      openedAtIst: pos.openedAtIst,
      closedAtIst: info.istTime,
      openedIstDay: pos.openedIstDay,
      closedIstDay: info.istDay,
      holdMinutes,
      entryUnderlying: pos.entryUnderlying,
      exitUnderlying: pos.currentUnderlying,
      underlyingMovePct,
      initialUnderlyingSl: pos.initialUnderlyingSl,
      underlyingSl: pos.underlyingSl,
      target1Price: pos.target1Price,
      target2Price: pos.target2Price,
      t1Hit: pos.t1Hit,
      t1HitAtIst: pos.t1HitAtIst,
      t1OptionPrice: pos.t1OptionPrice,
      slMovedToT1: pos.slMovedToT1,
      entryOptionPrice: pos.entryOptionPrice,
      exitOptionPrice,
      grossPnlRs,
      chargesRs: totalCharges,
      netPnlRs,
      netPnlPct,
      exitReason: reason,
      exitReasonLabel: exitReasonLabel(reason),
      pricingSource: source,
    };

    this.data.positions.splice(idx, 1);
    this.data.trades.unshift(closed);
    if (this.data.trades.length > 500) this.data.trades.length = 500;

    this.addLog(
      'EXIT',
      `Closed ${pos.optionSymbol} @ ₹${exitOptionPrice.toFixed(2)} (${closed.exitReasonLabel}). Net ${fmtRsPlain(netPnlRs)} (${netPnlPct >= 0 ? '+' : ''}${netPnlPct.toFixed(1)}%, SL ${pos.slMovedToT1 ? `trailed to T1 ₹${pos.underlyingSl.toFixed(2)}` : `₹${pos.underlyingSl.toFixed(2)}`}, fees ₹${totalCharges.toFixed(0)}).`,
      pos.name,
    );
    this.saveToDisk();

    void telegramNotifier.sendAlert(
      `TRADE CLOSED · ${closed.exitReasonLabel.toUpperCase()}\n` +
        `${pos.optionSymbol} (${pos.levelLabel})\n` +
        `Entry ₹${pos.entryOptionPrice.toFixed(2)} -> Exit ₹${exitOptionPrice.toFixed(2)}\n` +
        `Spot: ₹${pos.entryUnderlying.toFixed(2)} -> ₹${pos.currentUnderlying.toFixed(2)} (${underlyingMovePct >= 0 ? '+' : ''}${underlyingMovePct.toFixed(2)}%)\n` +
        `SL: ${pos.slMovedToT1 ? `₹${pos.initialUnderlyingSl.toFixed(2)} -> T1 ₹${pos.underlyingSl.toFixed(2)}` : `₹${pos.underlyingSl.toFixed(2)}`}\n` +
        `Net P&L: ${fmtRsPlain(netPnlRs)} (${netPnlPct >= 0 ? '+' : ''}${netPnlPct.toFixed(1)}%) · Fees ₹${totalCharges.toFixed(0)}\n` +
        `Hold: ${holdMinutes}m`,
    );
    return true;
  }

  async manualBuy(board: PlaybookBoardResponse, token: string): Promise<{ ok: boolean; error?: string; state: PaperStateResponse }> {
    const row = board.items.find((r) => r.token === token);
    if (!row) return { ok: false, error: 'Stock not found in Playbook board.', state: this.getState() };
    const action = row.plan.actionCode;
    if (action !== 'WATCH_LONG' && action !== 'WATCH_SHORT') {
      return { ok: false, error: `Playbook stance is ${row.plan.actionLabel}.`, state: this.getState() };
    }
    if (!(await this.ensureOptionsLoaded())) {
      return { ok: false, error: 'Angel One OPTSTK catalog is not loaded yet.', state: this.getState() };
    }
    const optionType: PaperOptionType = action === 'WATCH_LONG' ? 'CE' : 'PE';
    const opt = scripMaster.findNearestOptionContract({
      name: row.name,
      expiry: row.expiry,
      spot: row.refPrice,
      optionType,
      strikeMode: 'ATM',
    });
    if (!opt) {
      return { ok: false, error: `No active Angel One ${optionType} contract for ${row.name}.`, state: this.getState() };
    }
    let quote: AngelMarketQuote | undefined;
    try {
      const qMap = await angelClient.fetchMarketQuotes('NFO', [opt.token], 'FULL');
      quote = qMap.get(opt.token);
      this.angelQuoteStatus = 'OK';
      this.lastQuoteError = null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Angel One quote unavailable.';
      this.angelQuoteStatus = 'UNAVAILABLE';
      this.lastQuoteError = msg;
      return { ok: false, error: `Angel One quote failed: ${msg}`, state: this.getState() };
    }
    if (!quote) {
      return { ok: false, error: `Angel One returned no quote for ${opt.symbol}.`, state: this.getState() };
    }
    const res = await this.openFromContract({ row, opt, quote, skipSpreadCheck: true });
    if (!res.ok) return { ok: false, error: res.reason, state: this.getState() };
    return { ok: true, state: this.getState() };
  }

  async closePosition(positionId: string): Promise<{ ok: boolean; error?: string; state: PaperStateResponse }> {
    const pos = this.data.positions.find((p) => p.id === positionId);
    if (!pos) return { ok: false, error: 'Position not found.', state: this.getState() };
    let quote: AngelMarketQuote | undefined;
    try {
      const qMap = await angelClient.fetchMarketQuotes('NFO', [pos.optionToken], 'FULL');
      quote = qMap.get(pos.optionToken);
      this.angelQuoteStatus = 'OK';
      this.lastQuoteError = null;
    } catch {
      // fall back to latest captured Bid/LTP
    }
    this.closePositionInternal(positionId, 'MANUAL', quote);
    return { ok: true, state: this.getState() };
  }

  async closeAll(): Promise<PaperStateResponse> {
    const ids = this.data.positions.map((p) => p.id);
    if (ids.length === 0) return this.getState();
    let qMap = new Map<string, AngelMarketQuote>();
    try {
      qMap = await angelClient.fetchMarketQuotes('NFO', this.data.positions.map((p) => p.optionToken), 'FULL');
      this.angelQuoteStatus = 'OK';
      this.lastQuoteError = null;
    } catch {
      // fall back to latest captured Bid/LTP
    }
    for (const id of ids) {
      const pos = this.data.positions.find((p) => p.id === id);
      if (pos) this.closePositionInternal(id, 'MANUAL', qMap.get(pos.optionToken));
    }
    return this.getState();
  }

  /**
   * Event-driven continuous evaluator triggered directly from live WebSocket updates
   * (no 5-second polling timer!). Re-runs automatically if ticks arrive while a quote call is in flight.
   */
  private hasImmediateTrigger(board: PlaybookBoardResponse): boolean {
    if (this.data.positions.length === 0) return false;
    const info = nowIstInfo();
    if (isNseMarketOpen(info) && info.minutes >= EOD_SQUAREOFF_MINUTES) return true;
    const byToken = new Map(board.items.map((r) => [r.token, r]));
    for (const pos of this.data.positions) {
      const row = byToken.get(pos.token);
      if (!row || row.refPrice <= 0) continue;
      const spot = row.refPrice;
      const isCall = pos.optionType === 'CE';
      if (isCall ? spot <= pos.underlyingSl : spot >= pos.underlyingSl) return true;
      if (pos.target2Price !== null && (isCall ? spot >= pos.target2Price : spot <= pos.target2Price)) return true;
      if (!pos.t1Hit && (isCall ? spot >= pos.target1Price : spot <= pos.target1Price)) return true;
    }
    return false;
  }

  onMarketUpdate(board: PlaybookBoardResponse): void {
    this.eventsProcessed++;
    this.latestBoard = board;
    if (this.evalInFlight) {
      this.pendingRescan = true;
      return;
    }
    void this.evaluate(board, false);
  }

  async evaluate(board: PlaybookBoardResponse, forceOutsideHours = false): Promise<PaperStateResponse> {
    this.latestBoard = board;
    if (this.evalInFlight) {
      this.pendingRescan = true;
      return this.getState();
    }
    if (this.rescanTimer) {
      clearTimeout(this.rescanTimer);
      this.rescanTimer = null;
    }
    this.evalInFlight = true;
    try {
      return await this.runEvaluate(board, forceOutsideHours);
    } finally {
      this.evalInFlight = false;
      if (this.pendingRescan) {
        this.pendingRescan = false;
        const nextBoard = this.latestBoard;
        if (nextBoard) {
          const elapsed = Date.now() - this.lastQuoteFetchAtMs;
          const waitMs =
            this.hasImmediateTrigger(nextBoard) || elapsed >= QUOTE_REFRESH_MIN_GAP_MS
              ? 0
              : Math.max(50, QUOTE_REFRESH_MIN_GAP_MS - elapsed);
          this.rescanTimer = setTimeout(() => {
            this.rescanTimer = null;
            if (this.latestBoard && !this.evalInFlight) {
              void this.evaluate(this.latestBoard, false);
            }
          }, waitMs);
        }
      }
    }
  }

  private async runEvaluate(board: PlaybookBoardResponse, forceOutsideHours: boolean): Promise<PaperStateResponse> {
    const info = nowIstInfo();
    this.lastEvalIst = info.istTime;
    const marketOpen = isNseMarketOpen(info);
    const pastSquareOff = marketOpen && info.minutes >= EOD_SQUAREOFF_MINUTES;
    const byToken = new Map(board.items.map((r) => [r.token, r]));
    const canFetchQuotesNow = forceOutsideHours || Date.now() - this.lastQuoteFetchAtMs >= QUOTE_REFRESH_MIN_GAP_MS;
    let criticalDirty = false;
    let mtmDirty = false;

    // Prune expired entry cooldowns periodically to keep map size tiny
    if (this.skipCooldown.size > 50) {
      const now = Date.now();
      for (const [tok, until] of this.skipCooldown.entries()) {
        if (now >= until) this.skipCooldown.delete(tok);
      }
    }

    // 1. Update live underlying price continuously on EVERY tick & detect T1/T2/SL triggers immediately
    if (this.data.positions.length > 0) {
      const triggered: Array<{ id: string; reason: PaperExitReason }> = [];
      const t1Triggered: Array<{ pos: PaperPosition; trailSlToT1: boolean }> = [];

      for (const pos of this.data.positions) {
        const row = byToken.get(pos.token);
        const spot = row && row.refPrice > 0 ? row.refPrice : pos.currentUnderlying;
        if (spot !== pos.currentUnderlying) {
          pos.currentUnderlying = spot;
          mtmDirty = true;
        }

        const isCall = pos.optionType === 'CE';
        const hitSl = isCall ? spot <= pos.underlyingSl : spot >= pos.underlyingSl;
        const hitT1 = isCall ? spot >= pos.target1Price : spot <= pos.target1Price;
        const hitT2 = pos.target2Price !== null && (isCall ? spot >= pos.target2Price : spot <= pos.target2Price);

        if (pastSquareOff) {
          triggered.push({ id: pos.id, reason: 'EOD_SQUAREOFF' });
        } else if (hitSl) {
          triggered.push({ id: pos.id, reason: pos.slMovedToT1 ? 'TARGET_1_SL' : 'UNDERLYING_SL' });
        } else if (hitT2) {
          if (!pos.t1Hit) t1Triggered.push({ pos, trailSlToT1: false });
          triggered.push({ id: pos.id, reason: 'TARGET_2' });
        } else if (hitT1 && pos.target2Price === null) {
          t1Triggered.push({ pos, trailSlToT1: false });
          triggered.push({ id: pos.id, reason: 'TARGET_1' });
        } else if (hitT1 && !pos.t1Hit) {
          t1Triggered.push({ pos, trailSlToT1: true });
        }
      }

      // Fetch real Angel One option quotes if any exit/T1 triggered OR refresh throttle allows
      let openQuotes = new Map<string, AngelMarketQuote>();
      if (triggered.length > 0 || t1Triggered.length > 0 || canFetchQuotesNow) {
        this.lastQuoteFetchAtMs = Date.now();
        try {
          openQuotes = await angelClient.fetchMarketQuotes(
            'NFO',
            this.data.positions.map((p) => p.optionToken),
            'FULL',
          );
          this.angelQuoteStatus = 'OK';
          this.lastQuoteError = null;
        } catch (err) {
          this.angelQuoteStatus = 'UNAVAILABLE';
          this.lastQuoteError = err instanceof Error ? err.message : 'Angel One quote API unavailable.';
        }
      }

      for (const pos of this.data.positions) {
        const quote = openQuotes.get(pos.optionToken);
        if (quote) {
          const prevBid = pos.bestBid;
          const prevAsk = pos.bestAsk;
          const priced = pickQuotePrices(quote, 'SELL');
          if (priced) {
            pos.currentOptionPrice = priced.markPrice;
            pos.pricingSource = priced.source;
            pos.spreadPct = priced.spreadPct;
          }
          pos.bestBid = round2(quote.bestBid);
          pos.bestAsk = round2(quote.bestAsk);
          pos.optionVolume = quote.tradeVolume;
          pos.openInterest = quote.opnInterest;
          if (pos.bestBid !== prevBid || pos.bestAsk !== prevAsk) {
            mtmDirty = true;
          }
        }
        const exitRef = pos.bestBid > 0 ? pos.bestBid : pos.currentOptionPrice;
        const gross = (exitRef - pos.entryOptionPrice) * pos.qty;
        const estExitCharges = calcSellLegCharges(exitRef * pos.qty);
        const nextNet = round2(gross - pos.entryChargesRs - estExitCharges);
        if (nextNet !== pos.unrealizedNetRs) {
          pos.unrealizedGrossRs = round2(gross);
          pos.unrealizedNetRs = nextNet;
          pos.unrealizedPct = pos.entryOptionPrice > 0
            ? round2(((exitRef - pos.entryOptionPrice) / pos.entryOptionPrice) * 100)
            : 0;
          mtmDirty = true;
        }
      }

      for (const item of t1Triggered) {
        if (!item.pos.t1Hit) {
          const exitRef = item.pos.bestBid > 0 ? item.pos.bestBid : item.pos.currentOptionPrice;
          this.markT1Hit(item.pos, exitRef, info.istTime, item.trailSlToT1);
          criticalDirty = true;
        }
      }

      for (const t of triggered) {
        const pos = this.data.positions.find((p) => p.id === t.id);
        if (pos) {
          this.closePositionInternal(t.id, t.reason, openQuotes.get(pos.optionToken));
        }
      }
    }

    // 2. Continuously enter EVERY Playbook Touching Watch Long / Watch Short setup (no caps, no equity limit!)
    const shouldScanEntries =
      board.state === 'ready' &&
      (forceOutsideHours || (marketOpen && info.minutes < EOD_SQUAREOFF_MINUTES && canFetchQuotesNow));

    if (shouldScanEntries) {
      const optionsReady = await this.ensureOptionsLoaded();
      if (!optionsReady) {
        if (forceOutsideHours) {
          this.addLog('SYSTEM', 'Angel One OPTSTK contract catalog is not loaded yet.');
          mtmDirty = true;
        }
      } else {
        const nowMs = Date.now();
        const candidates: Array<{ row: PlaybookRow; opt: OptionInstrumentRecord }> = [];
        for (const row of board.items) {
          if (row.activeLevel.absDistancePct > ENTRY_TOUCH_PCT) continue;
          if (row.plan.actionCode !== 'WATCH_LONG' && row.plan.actionCode !== 'WATCH_SHORT') continue;
          if (this.data.positions.some((p) => p.token === row.token)) continue;
          if (!forceOutsideHours) {
            const skipUntil = this.skipCooldown.get(row.token) ?? 0;
            if (nowMs < skipUntil) continue;
          }

          const optionType: PaperOptionType = row.plan.actionCode === 'WATCH_LONG' ? 'CE' : 'PE';
          const opt = scripMaster.findNearestOptionContract({
            name: row.name,
            expiry: row.expiry,
            spot: row.refPrice,
            optionType,
            strikeMode: 'ATM',
          });
          if (!opt) continue;
          candidates.push({ row, opt });
        }

        if (candidates.length > 0) {
          this.lastQuoteFetchAtMs = Date.now();
          let quotes = new Map<string, AngelMarketQuote>();
          try {
            quotes = await angelClient.fetchMarketQuotes(
              'NFO',
              candidates.map((c) => c.opt.token),
              'FULL',
            );
            this.angelQuoteStatus = 'OK';
            this.lastQuoteError = null;
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Angel One quote API unavailable.';
            this.angelQuoteStatus = 'UNAVAILABLE';
            this.lastQuoteError = msg;
            if (forceOutsideHours) {
              this.addLog('SYSTEM', `Angel One quote batch failed: ${msg}`);
              mtmDirty = true;
            }
          }

          for (const { row, opt } of candidates) {
            const q = quotes.get(opt.token);
            if (!q) {
              this.skipCooldown.set(row.token, nowMs + ENTRY_RETRY_COOLDOWN_MS);
              continue;
            }
            const res = await this.openFromContract({ row, opt, quote: q });
            if (!res.ok) {
              this.skipCooldown.set(row.token, nowMs + ENTRY_RETRY_COOLDOWN_MS);
              if (res.reason) {
                this.addLog('SKIP', `${opt.symbol} skipped: ${res.reason}.`, row.name);
                mtmDirty = true;
              }
            }
          }
        }
        if (forceOutsideHours) {
          this.addLog('SYSTEM', `Manual scan checked ${candidates.length} touching Playbook setups.`);
          mtmDirty = true;
        }
      }
    }

    if (criticalDirty) this.saveToDisk();
    else if (mtmDirty) this.saveToDiskSoon();
    return this.getState();
  }
}

export const paperEngine = new PaperTradingEngine();
