import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { OptionEdgeSnapshot, TimeRegime } from './optionEdgeEngine.ts';
import { liveEngine } from './liveEngine.ts';
import { tickDeltaEngine, type FutLiveTick, type OptionLiveTick } from './tickDeltaEngine.ts';

const STATE_FILE = path.resolve(process.cwd(), 'data', 'store', 'auto-paper-state.json');
const MAX_CLOSED_TRADES = 1000;
const POST_EXIT_COOLDOWN_MS = 15 * 60_000;
const MAX_ENTRY_SPREAD_PCT = 1.2;
const MAX_ENTRY_DRIFT_PCT = 4.0;

export interface AutoPaperConfig {
  autoEnabled: boolean;
  startingCapitalRs: number;
  lots: number;
  maxTradesPerDay: number;
  dailyLossLimitRs: number;
  slippagePerUnitRs: number;
}

export interface ChargeBreakdown {
  brokerageRs: number;
  sttRs: number;
  exchangeTxnRs: number;
  sebiFeeRs: number;
  stampDutyRs: number;
  gstRs: number;
  totalChargesRs: number;
}

export interface PaperExecutionLeg {
  tsIso: string;
  istTime: string;
  side: 'BUY' | 'SELL';
  qty: number;
  lots: number;
  price: number;
  tag: 'ENTRY' | 'T1_PARTIAL' | 'SL' | 'TSL' | 'T2' | 'EOD' | 'MANUAL' | 'ROLLOVER';
  futPrice: number;
}

export interface EntryContextSnapshot {
  bullScore: number;
  bearScore: number;
  maxScore: number;
  timeRegime: TimeRegime;
  timeRegimeLabel: string;
  writerTrap: string;
  positioning: string;
  pcrOi: number | null;
  atmIv: number | null;
  ivTrend: string;
  basisPts: number | null;
  depthImbalancePct: number | null;
  sessionCvdLots: number | null;
  atr5m: number | null;
  compressionRatio: number | null;
  whyBuy: string[];
}

export interface OpenPaperPosition {
  id: string;
  istDay: string;
  entryTsIso: string;
  entryTimeIst: string;
  action: 'BUY_CE' | 'BUY_PE';
  contractSymbol: string;
  contractToken: string;
  strike: number;
  strikeChoice: 'ATM' | 'ITM1';
  expiry: string;
  lotsize: number;
  initialLots: number;
  remainingLots: number;
  initialQty: number;
  remainingQty: number;
  avgEntryPrice: number;
  rawEntryAsk: number;
  entrySlippageRs: number;
  capitalDeployedRs: number;
  // Underlying levels
  futEntry: number;
  futSlInitial: number;
  activeFutSl: number;
  futT1: number;
  futT2: number;
  atrAtEntry: number;
  // Option reference levels
  optSlRef: number;
  optT1Ref: number;
  optT2Ref: number;
  rr1: number;
  // Live state
  tslStage: 'INITIAL' | 'COST_BE' | 'TRAILING';
  hitT1: boolean;
  partialGrossPnlRs: number;
  partialSellTurnoverRs: number;
  currentOptBid: number;
  currentOptLtp: number;
  currentFutPrice: number;
  unrealizedGrossRs: number;
  estExitChargesRs: number;
  unrealizedNetRs: number;
  mfeRs: number; // peak net-before-exit MTM
  maeRs: number; // worst net-before-exit MTM
  lastUpdatedIst: string;
  executions: PaperExecutionLeg[];
  context: EntryContextSnapshot;
}

export interface ClosedPaperTrade {
  id: string;
  istDay: string;
  entryTsIso: string;
  entryTimeIst: string;
  exitTsIso: string;
  exitTimeIst: string;
  holdMinutes: number;
  action: 'BUY_CE' | 'BUY_PE';
  contractSymbol: string;
  strike: number;
  strikeChoice: 'ATM' | 'ITM1';
  expiry: string;
  lotsize: number;
  lots: number;
  qty: number;
  avgEntryPrice: number;
  avgExitPrice: number;
  futEntry: number;
  futExit: number;
  futSlInitial: number;
  futT1: number;
  futT2: number;
  hitT1: boolean;
  tslStage: 'INITIAL' | 'COST_BE' | 'TRAILING';
  exitReason: string;
  grossPnlRs: number;
  charges: ChargeBreakdown;
  netPnlRs: number;
  returnPctOnCapital: number;
  rMultiple: number;
  mfeRs: number;
  maeRs: number;
  executions: PaperExecutionLeg[];
  context: EntryContextSnapshot;
}

export interface EquityPoint {
  tsIso: string;
  label: string;
  equityRs: number;
  netPnlRs: number;
}

export interface BucketStat {
  key: string;
  label: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netPnlRs: number;
  avgPnlRs: number;
}

export interface DailyStat {
  date: string;
  trades: number;
  wins: number;
  losses: number;
  grossPnlRs: number;
  chargesRs: number;
  netPnlRs: number;
}

export interface AutoPaperAnalytics {
  totalTrades: number;
  wins: number;
  losses: number;
  breakeven: number;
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
  currentStreak: number; // +N wins, -N losses
  maxWinStreak: number;
  maxLossStreak: number;
  bySide: BucketStat[];
  byStrikeChoice: BucketStat[];
  byExitReason: BucketStat[];
  byTimeRegime: BucketStat[];
  daily: DailyStat[];
  equityCurve: EquityPoint[];
}

export interface AutoPaperDailySummary {
  todayDate: string;
  todayTrades: number;
  maxTradesPerDay: number;
  tradesRemaining: number;
  todayWins: number;
  todayLosses: number;
  todayGrossPnlRs: number;
  todayChargesRs: number;
  todayNetPnlRs: number;
  dailyLossLimitRs: number;
  remainingRiskBudgetRs: number;
  riskUsedPct: number;
  dailyLocked: boolean;
  dailyLockReason: string | null;
  postCloseReady: boolean;
}

export interface AutoPaperSnapshot {
  config: AutoPaperConfig;
  updatedAtIso: string;
  updatedIst: string;
  istDay: string;
  marketPhase: string;
  statusLabel: string;
  optionWsSubscribed: boolean;
  lastFeedSource: 'WEBSOCKET' | 'REST';
  cashBalanceRs: number;
  capitalDeployedRs: number;
  equityRs: number; // cash + deployed + unrealized
  realizedNetPnlRs: number;
  todayTrades: number;
  todayNetPnlRs: number;
  dailyLocked: boolean;
  dailyLockReason: string | null;
  dailySummary: AutoPaperDailySummary;
  openPosition: OpenPaperPosition | null;
  closedTrades: ClosedPaperTrade[];
  analytics: AutoPaperAnalytics;
}

interface PersistedState {
  version: number;
  config: AutoPaperConfig;
  createdAtIso: string;
  closedTrades: ClosedPaperTrade[];
  openPosition: OpenPaperPosition | null;
}

const DEFAULT_CONFIG: AutoPaperConfig = {
  autoEnabled: true,
  startingCapitalRs: 100_000,
  lots: 2, // 2 lots lets real 50% T1 partial booking work cleanly!
  maxTradesPerDay: 2,
  dailyLossLimitRs: 5_000,
  slippagePerUnitRs: 0.5,
};

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function minuteOfDayFromIst(istTime: string): number {
  const [h, m] = istTime.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 0;
  return h * 60 + m;
}

function computeOptionCharges(buyTurnover: number, sellTurnover: number, orderCount: number): ChargeBreakdown {
  const totalTurnover = Math.max(0, buyTurnover + sellTurnover);
  const brokerageRs = orderCount * 20;
  const sttRs = sellTurnover * 0.001; // 0.1% on sell side (NSE Options)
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

function buildBuckets(trades: ClosedPaperTrade[], keyFn: (t: ClosedPaperTrade) => { key: string; label: string }): BucketStat[] {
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

class AutoPaperEngine extends EventEmitter {
  private started = false;
  private config: AutoPaperConfig = { ...DEFAULT_CONFIG };
  private createdAtIso = new Date().toISOString();
  private closedTrades: ClosedPaperTrade[] = [];
  private openPosition: OpenPaperPosition | null = null;
  private lastIstDay = '';
  private lastUpdatedIst = '';
  private lastMarketPhase = 'POST_CLOSE';
  private lastSnapshotEmitMs = 0;
  private lastExitTsMs = 0;
  private lastExitIstDay = '';
  private lastFeedSource: 'WEBSOCKET' | 'REST' = 'REST';
  private wsBound = false;

  start() {
    if (this.started) return;
    this.started = true;
    this.load();
    this.lastMarketPhase = liveEngine.getSnapshot().marketPhase;
    if (!this.wsBound) {
      this.wsBound = true;
      tickDeltaEngine.on('optionTick', (tick: OptionLiveTick) => this.handleOptionTick(tick));
      tickDeltaEngine.on('futTick', (tick: FutLiveTick) => this.handleFutTick(tick));
    }
    if (this.openPosition) {
      tickDeltaEngine.setTrackedOptionToken(this.openPosition.contractToken);
    }
  }

  private load() {
    if (!fs.existsSync(STATE_FILE)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as PersistedState;
      if (parsed && parsed.config) {
        this.config = {
          autoEnabled: parsed.config.autoEnabled !== false,
          startingCapitalRs: Math.max(10_000, Number(parsed.config.startingCapitalRs) || DEFAULT_CONFIG.startingCapitalRs),
          lots: Math.max(1, Math.min(20, Math.round(Number(parsed.config.lots) || DEFAULT_CONFIG.lots))),
          maxTradesPerDay: Math.max(1, Math.min(10, Math.round(Number(parsed.config.maxTradesPerDay) || DEFAULT_CONFIG.maxTradesPerDay))),
          dailyLossLimitRs: Math.max(500, Math.round(Number(parsed.config.dailyLossLimitRs) || DEFAULT_CONFIG.dailyLossLimitRs)),
          slippagePerUnitRs: Math.max(0, Math.min(5, Number(parsed.config.slippagePerUnitRs) ?? DEFAULT_CONFIG.slippagePerUnitRs)),
        };
      }
      if (parsed?.createdAtIso) this.createdAtIso = parsed.createdAtIso;
      if (Array.isArray(parsed?.closedTrades)) {
        this.closedTrades = parsed.closedTrades.slice(-MAX_CLOSED_TRADES);
        const last = this.closedTrades[this.closedTrades.length - 1];
        if (last) {
          this.lastExitIstDay = last.istDay;
          this.lastExitTsMs = new Date(last.exitTsIso).getTime() || 0;
        }
      }
      if (parsed?.openPosition) this.openPosition = parsed.openPosition;
    } catch {
      // ignore corrupt file, start fresh
    }
  }

  private save() {
    try {
      fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
      const tmp = `${STATE_FILE}.tmp`;
      const payload: PersistedState = {
        version: 1,
        config: this.config,
        createdAtIso: this.createdAtIso,
        closedTrades: this.closedTrades,
        openPosition: this.openPosition,
      };
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, STATE_FILE);
    } catch {
      // non-fatal
    }
  }

  private emitUpdate(force = false) {
    const now = Date.now();
    if (!force && now - this.lastSnapshotEmitMs < 2_000) return;
    this.lastSnapshotEmitMs = now;
    this.emit('update', this.getSnapshot());
  }

  updateConfig(partial: Partial<AutoPaperConfig>): AutoPaperSnapshot {
    if (partial.autoEnabled !== undefined) this.config.autoEnabled = Boolean(partial.autoEnabled);
    if (partial.startingCapitalRs !== undefined && Number.isFinite(partial.startingCapitalRs)) {
      this.config.startingCapitalRs = Math.max(10_000, Math.round(partial.startingCapitalRs));
    }
    if (partial.lots !== undefined && Number.isFinite(partial.lots)) {
      this.config.lots = Math.max(1, Math.min(20, Math.round(partial.lots)));
    }
    if (partial.maxTradesPerDay !== undefined && Number.isFinite(partial.maxTradesPerDay)) {
      this.config.maxTradesPerDay = Math.max(1, Math.min(10, Math.round(partial.maxTradesPerDay)));
    }
    if (partial.dailyLossLimitRs !== undefined && Number.isFinite(partial.dailyLossLimitRs)) {
      this.config.dailyLossLimitRs = Math.max(500, Math.round(partial.dailyLossLimitRs));
    }
    if (partial.slippagePerUnitRs !== undefined && Number.isFinite(partial.slippagePerUnitRs)) {
      this.config.slippagePerUnitRs = Math.max(0, Math.min(5, round2(partial.slippagePerUnitRs)));
    }
    this.save();
    this.emitUpdate(true);
    return this.getSnapshot();
  }

  resetAccount(): AutoPaperSnapshot {
    this.openPosition = null;
    this.closedTrades = [];
    this.lastExitTsMs = 0;
    this.lastExitIstDay = '';
    this.createdAtIso = new Date().toISOString();
    tickDeltaEngine.setTrackedOptionToken(null);
    this.save();
    this.emitUpdate(true);
    return this.getSnapshot();
  }

  manualSquareOff(): AutoPaperSnapshot {
    if (!this.openPosition) return this.getSnapshot();
    const pos = this.openPosition;
    const rawBid = pos.currentOptBid > 0 ? pos.currentOptBid : pos.currentOptLtp;
    const fill = Math.max(0.05, round2(rawBid - this.config.slippagePerUnitRs));
    const istTime = this.lastUpdatedIst || new Date(Date.now() + 330 * 60_000).toISOString().slice(11, 19);
    this.closeRemainingPosition(pos, fill, pos.currentFutPrice || pos.futEntry, 'Manual Square-Off', 'MANUAL', istTime, new Date().toISOString());
    return this.getSnapshot();
  }

  private findLegQuote(snap: OptionEdgeSnapshot, token: string, symbol: string): { ltp: number; bid: number; ask: number; spreadPct: number } | null {
    for (const row of snap.chain) {
      if (row.ce && (row.ce.token === token || row.ce.symbol === symbol)) {
        return { ltp: row.ce.ltp, bid: row.ce.bestBid, ask: row.ce.bestAsk, spreadPct: row.ce.spreadPct };
      }
      if (row.pe && (row.pe.token === token || row.pe.symbol === symbol)) {
        return { ltp: row.pe.ltp, bid: row.pe.bestBid, ask: row.pe.bestAsk, spreadPct: row.pe.spreadPct };
      }
    }
    return null;
  }

  private getTodayStats(istDay: string) {
    const todayClosed = this.closedTrades.filter((t) => t.istDay === istDay);
    const todayTrades = todayClosed.length + (this.openPosition && this.openPosition.istDay === istDay ? 1 : 0);
    const todayNetPnlRs = Math.round(todayClosed.reduce((a, t) => a + t.netPnlRs, 0));
    let dailyLockReason: string | null = null;
    if (todayNetPnlRs <= -this.config.dailyLossLimitRs) {
      dailyLockReason = `Daily loss cap hit (₹${todayNetPnlRs.toLocaleString('en-IN')} / −₹${this.config.dailyLossLimitRs.toLocaleString('en-IN')})`;
    } else if (todayTrades >= this.config.maxTradesPerDay && !this.openPosition) {
      dailyLockReason = `Max daily trades reached (${todayTrades}/${this.config.maxTradesPerDay})`;
    }
    return { todayTrades, todayNetPnlRs, dailyLocked: dailyLockReason !== null, dailyLockReason };
  }

  observe(snap: OptionEdgeSnapshot) {
    if (!this.started) this.start();
    if (snap.loading) return;

    this.lastIstDay = snap.istDay;
    this.lastUpdatedIst = snap.updatedIst;
    this.lastMarketPhase = snap.marketPhase;

    // 1. Manage existing open position (always, even if autoEnabled toggled off mid-trade!)
    if (this.openPosition) {
      this.manageOpenPosition(snap);
    }

    // 2. Automatically open new paper trade when Option Edge signals BUY_CE / BUY_PE live
    if (
      !this.openPosition &&
      this.config.autoEnabled &&
      snap.marketPhase === 'LIVE' &&
      snap.plan &&
      (snap.action === 'BUY_CE' || snap.action === 'BUY_PE')
    ) {
      const snapMs = new Date(snap.updatedAtIso).getTime();
      const inCooldown =
        this.lastExitIstDay === snap.istDay &&
        this.lastExitTsMs > 0 &&
        Number.isFinite(snapMs) &&
        snapMs - this.lastExitTsMs < POST_EXIT_COOLDOWN_MS;
      const { dailyLocked } = this.getTodayStats(snap.istDay);
      if (!dailyLocked && !inCooldown) {
        this.openTradeFromPlan(snap);
      }
    }

    this.emitUpdate(false);
  }

  private openTradeFromPlan(snap: OptionEdgeSnapshot) {
    const p = snap.plan;
    if (!p) return;

    const legQ = this.findLegQuote(snap, p.contractToken, p.contractSymbol);
    if (!legQ || legQ.bid <= 0 || legQ.ask <= 0 || legQ.spreadPct > MAX_ENTRY_SPREAD_PCT) return;
    if (p.optionEntryHigh > 0 && legQ.ask > p.optionEntryHigh * (1 + MAX_ENTRY_DRIFT_PCT / 100)) return;
    const rawAsk = legQ.ask;

    // Realistic fill = Best Ask + slippage
    const fillPrice = round2(rawAsk + this.config.slippagePerUnitRs);
    const fillDelta = fillPrice - p.optionEntryHigh;
    const optSlRef = Math.max(0.5, round2(p.optionSl + fillDelta));
    const optT1Ref = Math.max(fillPrice + 0.5, round2(p.optionTarget1 + fillDelta));
    const optT2Ref = Math.max(optT1Ref + 0.5, round2(p.optionTarget2 + fillDelta));
    const lots = this.config.lots;
    const qty = lots * p.lotsize;
    const capitalDeployedRs = Math.round(fillPrice * qty);

    // Ensure enough available cash in simulated account
    const realized = this.closedTrades.reduce((a, t) => a + t.netPnlRs, 0);
    const cashAvail = this.config.startingCapitalRs + realized;
    if (capitalDeployedRs > cashAvail) return;

    const estExitChargesRs = computeOptionCharges(capitalDeployedRs, capitalDeployedRs, 2).totalChargesRs;
    const atr = Math.max(12, snap.volatility.atr5m ?? 18);

    const pos: OpenPaperPosition = {
      id: `PT_${snap.istDay}_${snap.updatedIst.replace(/:/g, '')}_${p.optionType}`,
      istDay: snap.istDay,
      entryTsIso: snap.updatedAtIso,
      entryTimeIst: snap.updatedIst,
      action: p.action,
      contractSymbol: p.contractSymbol,
      contractToken: p.contractToken,
      strike: p.strike,
      strikeChoice: p.strikeChoice,
      expiry: p.expiry,
      lotsize: p.lotsize,
      initialLots: lots,
      remainingLots: lots,
      initialQty: qty,
      remainingQty: qty,
      avgEntryPrice: fillPrice,
      rawEntryAsk: round2(rawAsk),
      entrySlippageRs: round2(this.config.slippagePerUnitRs * qty),
      capitalDeployedRs,
      futEntry: p.futTriggerPrice,
      futSlInitial: p.futSlPrice,
      activeFutSl: p.futSlPrice,
      futT1: p.futTarget1Price,
      futT2: p.futTarget2Price,
      atrAtEntry: round2(atr),
      optSlRef,
      optT1Ref,
      optT2Ref,
      rr1: p.rrTarget1,
      tslStage: 'INITIAL',
      hitT1: false,
      partialGrossPnlRs: 0,
      partialSellTurnoverRs: 0,
      currentOptBid: legQ && legQ.bid > 0 ? legQ.bid : p.optionLtp,
      currentOptLtp: legQ && legQ.ltp > 0 ? legQ.ltp : p.optionLtp,
      currentFutPrice: p.futTriggerPrice,
      unrealizedGrossRs: Math.round(((legQ?.bid || p.optionLtp) - fillPrice) * qty),
      estExitChargesRs,
      unrealizedNetRs: Math.round(((legQ?.bid || p.optionLtp) - fillPrice) * qty - estExitChargesRs),
      mfeRs: 0,
      maeRs: 0,
      lastUpdatedIst: snap.updatedIst,
      executions: [
        {
          tsIso: snap.updatedAtIso,
          istTime: snap.updatedIst,
          side: 'BUY',
          qty,
          lots,
          price: fillPrice,
          tag: 'ENTRY',
          futPrice: p.futTriggerPrice,
        },
      ],
      context: {
        bullScore: snap.bullScore,
        bearScore: snap.bearScore,
        maxScore: snap.maxScore,
        timeRegime: snap.timeRegime,
        timeRegimeLabel: snap.timeRegimeLabel,
        writerTrap: snap.optionsSummary.writerTrap,
        positioning: snap.futures.positioning,
        pcrOi: snap.optionsSummary.pcrOi,
        atmIv: snap.optionsSummary.atmIv,
        ivTrend: snap.optionsSummary.ivTrend,
        basisPts: snap.futures.basisPts,
        depthImbalancePct: snap.orderFlow.depthImbalancePct,
        sessionCvdLots: snap.orderFlow.cvdSessionCloseLots,
        atr5m: snap.volatility.atr5m,
        compressionRatio: snap.volatility.compressionRatio,
        whyBuy: p.whyBuy.slice(0, 8),
      },
    };

    this.openPosition = pos;
    this.lastFeedSource = tickDeltaEngine.isWsConnected() ? 'WEBSOCKET' : 'REST';
    tickDeltaEngine.setTrackedOptionToken(pos.contractToken);
    this.save();
    this.emitUpdate(true);
  }

  private handleOptionTick(tick: OptionLiveTick) {
    const pos = this.openPosition;
    if (!pos || tick.token !== pos.contractToken) return;
    if (tick.ltp <= 0) return;
    this.lastFeedSource = 'WEBSOCKET';
    this.lastUpdatedIst = tick.istTime;
    this.lastIstDay = tick.istDay;
    this.evaluatePositionLevels(
      pos,
      pos.currentFutPrice,
      tick.ltp,
      tick.bestBid > 0 ? tick.bestBid : tick.ltp,
      tick.istTime,
      new Date(tick.tsMs).toISOString(),
      true,
    );
  }

  private handleFutTick(tick: FutLiveTick) {
    const pos = this.openPosition;
    if (!pos || tick.ltp <= 0) return;
    this.lastFeedSource = 'WEBSOCKET';
    this.lastUpdatedIst = tick.istTime;
    this.lastIstDay = tick.istDay;
    this.evaluatePositionLevels(
      pos,
      tick.ltp,
      pos.currentOptLtp,
      pos.currentOptBid > 0 ? pos.currentOptBid : pos.currentOptLtp,
      tick.istTime,
      new Date(tick.tsMs).toISOString(),
      true,
    );
  }

  private manageOpenPosition(snap: OptionEdgeSnapshot) {
    const pos = this.openPosition;
    if (!pos) return;

    // Close stale prior-day position cleanly
    if (pos.istDay < snap.istDay) {
      const fill = Math.max(0.05, round2(pos.currentOptBid > 0 ? pos.currentOptBid : pos.avgEntryPrice));
      this.closeRemainingPosition(pos, fill, pos.currentFutPrice || pos.futEntry, 'Session Rollover', 'ROLLOVER', '15:15:00', snap.updatedAtIso);
      return;
    }

    const fut = snap.futures.price;
    if (fut === null || fut <= 0) return;

    const legQ = this.findLegQuote(snap, pos.contractToken, pos.contractSymbol);
    const liveLtp = legQ && legQ.ltp > 0 ? legQ.ltp : pos.currentOptLtp;
    const liveBid = legQ && legQ.bid > 0 ? legQ.bid : liveLtp;
    if (!tickDeltaEngine.isWsConnected()) {
      this.lastFeedSource = 'REST';
    }
    this.evaluatePositionLevels(pos, fut, liveLtp, liveBid, snap.updatedIst, snap.updatedAtIso, snap.marketPhase === 'LIVE');
  }

  private evaluatePositionLevels(
    pos: OpenPaperPosition,
    fut: number,
    liveLtp: number,
    liveBid: number,
    istTime: string,
    tsIso: string,
    isLive: boolean,
  ) {
    if (fut <= 0) return;
    pos.currentFutPrice = fut;
    pos.currentOptLtp = liveLtp;
    pos.currentOptBid = liveBid;
    pos.lastUpdatedIst = istTime;

    // Update live MTM & MFE/MAE
    const openGross = (liveBid - pos.avgEntryPrice) * pos.remainingQty;
    const totalGross = pos.partialGrossPnlRs + openGross;
    const estOrders = pos.executions.length + 1;
    const estCharges = computeOptionCharges(
      pos.capitalDeployedRs,
      pos.partialSellTurnoverRs + liveBid * pos.remainingQty,
      estOrders,
    ).totalChargesRs;
    pos.unrealizedGrossRs = Math.round(totalGross);
    pos.estExitChargesRs = estCharges;
    pos.unrealizedNetRs = Math.round(totalGross - estCharges);
    if (pos.unrealizedNetRs > pos.mfeRs) pos.mfeRs = pos.unrealizedNetRs;
    if (pos.unrealizedNetRs < pos.maeRs) pos.maeRs = pos.unrealizedNetRs;

    if (!isLive) return;

    const isLong = pos.action === 'BUY_CE';
    const mins = minuteOfDayFromIst(istTime);
    const sellFill = Math.max(0.05, round2(liveBid - this.config.slippagePerUnitRs));

    // Hard 15:15 IST EOD exit
    if (mins >= 15 * 60 + 15) {
      this.closeRemainingPosition(
        pos,
        sellFill,
        fut,
        pos.hitT1 ? 'T1 + 15:15 EOD' : '15:15 EOD',
        'EOD',
        istTime,
        tsIso,
      );
      return;
    }

    if (!pos.hitT1) {
      // Stop-Loss check (either Futures invalidation or option premium SL)
      const hitFutSl = isLong ? fut <= pos.activeFutSl : fut >= pos.activeFutSl;
      const hitOptSl = liveLtp > 0 && liveLtp <= pos.optSlRef;
      if (hitFutSl || hitOptSl) {
        this.closeRemainingPosition(pos, sellFill, fut, hitFutSl ? 'SL Hit (Fut)' : 'SL Hit (Opt)', 'SL', istTime, tsIso);
        return;
      }

      // Target 1 hit: book 50% (if lots >= 2), move SL to breakeven
      const hitT1 = isLong ? fut >= pos.futT1 : fut <= pos.futT1;
      if (hitT1) {
        pos.hitT1 = true;
        pos.activeFutSl = pos.futEntry;
        pos.tslStage = 'COST_BE';

        if (pos.remainingLots >= 2) {
          const bookLots = Math.floor(pos.remainingLots / 2);
          const bookQty = bookLots * pos.lotsize;
          pos.partialGrossPnlRs += (sellFill - pos.avgEntryPrice) * bookQty;
          pos.partialSellTurnoverRs += sellFill * bookQty;
          pos.remainingLots -= bookLots;
          pos.remainingQty -= bookQty;
          pos.executions.push({
            tsIso,
            istTime,
            side: 'SELL',
            qty: bookQty,
            lots: bookLots,
            price: sellFill,
            tag: 'T1_PARTIAL',
            futPrice: fut,
          });
        }

        const hitT2 = isLong ? fut >= pos.futT2 : fut <= pos.futT2;
        if (hitT2) {
          this.closeRemainingPosition(pos, sellFill, fut, 'T1 + T2 Hit', 'T2', istTime, tsIso);
          return;
        }
        this.save();
        this.emitUpdate(true);
        return;
      }
    } else {
      // After T1 (50% booked), hold runner at breakeven (COST_BE) — proven highest net & lowest DD IS+OOS.
      const hitTrail = isLong ? fut <= pos.activeFutSl : fut >= pos.activeFutSl;
      const hitT2 = isLong ? fut >= pos.futT2 : fut <= pos.futT2;
      if (hitT2) {
        this.closeRemainingPosition(pos, sellFill, fut, 'T1 + T2 Hit', 'T2', istTime, tsIso);
        return;
      }
      if (hitTrail) {
        this.closeRemainingPosition(
          pos,
          sellFill,
          fut,
          pos.tslStage === 'TRAILING' ? 'T1 + TSL Hit' : 'T1 + BE TSL',
          'TSL',
          istTime,
          tsIso,
        );
        return;
      }
    }

    this.emitUpdate(false);
  }

  private closeRemainingPosition(
    pos: OpenPaperPosition,
    fillPrice: number,
    futExit: number,
    exitReason: string,
    tag: PaperExecutionLeg['tag'],
    istTime: string,
    tsIso: string,
  ) {
    const remQty = pos.remainingQty;
    const remLots = pos.remainingLots;

    const finalLeg: PaperExecutionLeg = {
      tsIso,
      istTime,
      side: 'SELL',
      qty: remQty,
      lots: remLots,
      price: fillPrice,
      tag,
      futPrice: futExit,
    };
    const executions = [...pos.executions, finalLeg];

    const sellTurnover = pos.partialSellTurnoverRs + fillPrice * remQty;
    const buyTurnover = pos.capitalDeployedRs;
    const avgExitPrice = pos.initialQty > 0 ? round2(sellTurnover / pos.initialQty) : fillPrice;
    const grossPnlRs = round2(pos.partialGrossPnlRs + (fillPrice - pos.avgEntryPrice) * remQty);
    const charges = computeOptionCharges(buyTurnover, sellTurnover, executions.length);
    const netPnlRs = round2(grossPnlRs - charges.totalChargesRs);
    const returnPctOnCapital = buyTurnover > 0 ? round2((netPnlRs / buyTurnover) * 100) : 0;
    const optRiskPerUnit = Math.max(1, pos.avgEntryPrice - pos.optSlRef);
    const initRiskRs = optRiskPerUnit * pos.initialQty;
    const rMultiple = initRiskRs > 0 ? round2(netPnlRs / initRiskRs) : 0;
    const holdMinutes = Math.max(0, Math.round((new Date(tsIso).getTime() - new Date(pos.entryTsIso).getTime()) / 60_000));

    const closed: ClosedPaperTrade = {
      id: pos.id,
      istDay: pos.istDay,
      entryTsIso: pos.entryTsIso,
      entryTimeIst: pos.entryTimeIst,
      exitTsIso: tsIso,
      exitTimeIst: istTime,
      holdMinutes,
      action: pos.action,
      contractSymbol: pos.contractSymbol,
      strike: pos.strike,
      strikeChoice: pos.strikeChoice,
      expiry: pos.expiry,
      lotsize: pos.lotsize,
      lots: pos.initialLots,
      qty: pos.initialQty,
      avgEntryPrice: pos.avgEntryPrice,
      avgExitPrice,
      futEntry: pos.futEntry,
      futExit: round2(futExit),
      futSlInitial: pos.futSlInitial,
      futT1: pos.futT1,
      futT2: pos.futT2,
      hitT1: pos.hitT1,
      tslStage: pos.tslStage,
      exitReason,
      grossPnlRs,
      charges,
      netPnlRs,
      returnPctOnCapital,
      rMultiple,
      mfeRs: pos.mfeRs,
      maeRs: pos.maeRs,
      executions,
      context: pos.context,
    };

    this.closedTrades.push(closed);
    if (this.closedTrades.length > MAX_CLOSED_TRADES) {
      this.closedTrades.shift();
    }
    this.lastExitIstDay = pos.istDay;
    this.lastExitTsMs = new Date(tsIso).getTime();
    this.openPosition = null;
    tickDeltaEngine.setTrackedOptionToken(null);
    this.save();
    this.emitUpdate(true);
  }

  private computeAnalytics(): AutoPaperAnalytics {
    const trades = this.closedTrades;
    const totalTrades = trades.length;
    const winsArr = trades.filter((t) => t.netPnlRs > 0);
    const lossesArr = trades.filter((t) => t.netPnlRs < 0);
    const wins = winsArr.length;
    const losses = lossesArr.length;
    const breakeven = totalTrades - wins - losses;
    const grossPnlRs = round2(trades.reduce((a, t) => a + t.grossPnlRs, 0));
    const totalChargesRs = round2(trades.reduce((a, t) => a + t.charges.totalChargesRs, 0));
    const netPnlRs = round2(trades.reduce((a, t) => a + t.netPnlRs, 0));
    const grossWinSum = winsArr.reduce((a, t) => a + t.netPnlRs, 0);
    const grossLossSum = Math.abs(lossesArr.reduce((a, t) => a + t.netPnlRs, 0));

    // Equity curve & Max Drawdown
    const startCap = this.config.startingCapitalRs;
    let equity = startCap;
    let peak = startCap;
    let maxDD = 0;
    let maxDDPct = 0;
    const equityCurve: EquityPoint[] = [
      { tsIso: this.createdAtIso, label: 'Start', equityRs: startCap, netPnlRs: 0 },
    ];
    let curStreak = 0;
    let maxWinStreak = 0;
    let maxLossStreak = 0;

    for (const t of trades) {
      equity += t.netPnlRs;
      if (equity > peak) peak = equity;
      const dd = peak - equity;
      if (dd > maxDD) {
        maxDD = dd;
        maxDDPct = peak > 0 ? (dd / peak) * 100 : 0;
      }
      equityCurve.push({
        tsIso: t.exitTsIso,
        label: `${t.istDay.slice(5)} ${t.exitTimeIst.slice(0, 5)}`,
        equityRs: Math.round(equity),
        netPnlRs: Math.round(t.netPnlRs),
      });

      if (t.netPnlRs > 0) {
        curStreak = curStreak >= 0 ? curStreak + 1 : 1;
        if (curStreak > maxWinStreak) maxWinStreak = curStreak;
      } else if (t.netPnlRs < 0) {
        curStreak = curStreak <= 0 ? curStreak - 1 : -1;
        if (Math.abs(curStreak) > maxLossStreak) maxLossStreak = Math.abs(curStreak);
      }
    }

    // Daily stats
    const dayMap = new Map<string, DailyStat>();
    for (const t of trades) {
      const d = dayMap.get(t.istDay) ?? {
        date: t.istDay, trades: 0, wins: 0, losses: 0, grossPnlRs: 0, chargesRs: 0, netPnlRs: 0,
      };
      d.trades++;
      if (t.netPnlRs > 0) d.wins++;
      else if (t.netPnlRs < 0) d.losses++;
      d.grossPnlRs = round2(d.grossPnlRs + t.grossPnlRs);
      d.chargesRs = round2(d.chargesRs + t.charges.totalChargesRs);
      d.netPnlRs = round2(d.netPnlRs + t.netPnlRs);
      dayMap.set(t.istDay, d);
    }

    return {
      totalTrades,
      wins,
      losses,
      breakeven,
      winRatePct: totalTrades > 0 ? round2((wins / totalTrades) * 100) : 0,
      grossPnlRs,
      totalChargesRs,
      netPnlRs,
      returnPct: startCap > 0 ? round2((netPnlRs / startCap) * 100) : 0,
      profitFactor: grossLossSum > 0 ? round2(grossWinSum / grossLossSum) : grossWinSum > 0 ? null : 0,
      expectancyRs: totalTrades > 0 ? Math.round(netPnlRs / totalTrades) : 0,
      avgWinRs: wins > 0 ? Math.round(grossWinSum / wins) : 0,
      avgLossRs: losses > 0 ? Math.round(-grossLossSum / losses) : 0,
      bestTradeRs: trades.length > 0 ? Math.round(Math.max(...trades.map((t) => t.netPnlRs))) : 0,
      worstTradeRs: trades.length > 0 ? Math.round(Math.min(...trades.map((t) => t.netPnlRs))) : 0,
      avgHoldMinutes: totalTrades > 0 ? Math.round(trades.reduce((a, t) => a + t.holdMinutes, 0) / totalTrades) : 0,
      maxDrawdownRs: Math.round(maxDD),
      maxDrawdownPct: round2(maxDDPct),
      currentStreak: curStreak,
      maxWinStreak,
      maxLossStreak,
      bySide: buildBuckets(trades, (t) => ({ key: t.action, label: t.action === 'BUY_CE' ? 'BUY CE' : 'BUY PE' })),
      byStrikeChoice: buildBuckets(trades, (t) => ({ key: t.strikeChoice, label: t.strikeChoice })),
      byExitReason: buildBuckets(trades, (t) => ({ key: t.exitReason, label: t.exitReason })),
      byTimeRegime: buildBuckets(trades, (t) => ({ key: t.context.timeRegime, label: t.context.timeRegimeLabel.split(' (')[0] })),
      daily: Array.from(dayMap.values()).sort((a, b) => b.date.localeCompare(a.date)),
      equityCurve,
    };
  }

  getSnapshot(): AutoPaperSnapshot {
    if (!this.started) this.start();
    const istDay = this.lastIstDay || new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const updatedIst = this.lastUpdatedIst || new Date(Date.now() + 330 * 60_000).toISOString().slice(11, 19);
    const analytics = this.computeAnalytics();
    const capitalDeployedRs = this.openPosition ? Math.round(this.openPosition.avgEntryPrice * this.openPosition.remainingQty) : 0;
    const cashBalanceRs = Math.round(this.config.startingCapitalRs + analytics.netPnlRs - capitalDeployedRs);
    const unrealized = this.openPosition ? this.openPosition.unrealizedNetRs : 0;
    const equityRs = Math.round(cashBalanceRs + capitalDeployedRs + unrealized);
    const today = this.getTodayStats(istDay);
    const todayClosed = this.closedTrades.filter((t) => t.istDay === istDay);
    const todayWins = todayClosed.filter((t) => t.netPnlRs > 0).length;
    const todayLosses = todayClosed.filter((t) => t.netPnlRs < 0).length;
    const todayGrossPnlRs = Math.round(todayClosed.reduce((a, t) => a + t.grossPnlRs, 0));
    const todayChargesRs = round2(todayClosed.reduce((a, t) => a + t.charges.totalChargesRs, 0));
    const lossUsedRs = Math.max(0, -today.todayNetPnlRs);
    const remainingRiskBudgetRs = Math.max(0, Math.round(this.config.dailyLossLimitRs - lossUsedRs));
    const riskUsedPct = this.config.dailyLossLimitRs > 0
      ? Math.min(100, round2((lossUsedRs / this.config.dailyLossLimitRs) * 100))
      : 0;
    const dailySummary: AutoPaperDailySummary = {
      todayDate: istDay,
      todayTrades: today.todayTrades,
      maxTradesPerDay: this.config.maxTradesPerDay,
      tradesRemaining: Math.max(0, this.config.maxTradesPerDay - today.todayTrades),
      todayWins,
      todayLosses,
      todayGrossPnlRs,
      todayChargesRs,
      todayNetPnlRs: today.todayNetPnlRs,
      dailyLossLimitRs: this.config.dailyLossLimitRs,
      remainingRiskBudgetRs,
      riskUsedPct,
      dailyLocked: today.dailyLocked,
      dailyLockReason: today.dailyLockReason,
      postCloseReady: this.lastMarketPhase === 'POST_CLOSE' && todayClosed.length > 0,
    };

    let statusLabel = 'STANDBY (Market Closed)';
    if (!this.config.autoEnabled) statusLabel = 'PAUSED (Auto-Trade Off)';
    else if (this.openPosition) statusLabel = `IN TRADE · ${this.openPosition.contractSymbol}`;
    else if (today.dailyLocked) statusLabel = 'LOCKED FOR TODAY';
    else if (this.lastMarketPhase === 'LIVE') statusLabel = 'ARMED · Scanning NIFTY Live';

    return {
      config: { ...this.config },
      updatedAtIso: new Date().toISOString(),
      updatedIst,
      istDay,
      marketPhase: this.lastMarketPhase,
      statusLabel,
      optionWsSubscribed: Boolean(this.openPosition && tickDeltaEngine.getTrackedOptionToken() === this.openPosition.contractToken && tickDeltaEngine.isWsConnected()),
      lastFeedSource: this.lastFeedSource,
      cashBalanceRs,
      capitalDeployedRs,
      equityRs,
      realizedNetPnlRs: Math.round(analytics.netPnlRs),
      todayTrades: today.todayTrades,
      todayNetPnlRs: today.todayNetPnlRs,
      dailyLocked: today.dailyLocked,
      dailyLockReason: today.dailyLockReason,
      dailySummary,
      openPosition: this.openPosition ? { ...this.openPosition } : null,
      closedTrades: this.closedTrades.slice().reverse(),
      analytics,
    };
  }

  toCsv(): string {
    const header = [
      'Date', 'EntryTimeIST', 'ExitTimeIST', 'HoldMin', 'Side', 'Contract', 'StrikeChoice',
      'Expiry', 'Lots', 'Qty', 'AvgEntry', 'AvgExit', 'FutEntry', 'FutExit', 'ExitReason',
      'HitT1', 'GrossPnlRs', 'BrokerageRs', 'STTRs', 'ExchangeTxnRs', 'GST_SEBI_StampRs',
      'TotalChargesRs', 'NetPnlRs', 'ReturnPct', 'RMultiple', 'MFE_Rs', 'MAE_Rs',
      'BullScore', 'BearScore', 'TimeRegime', 'WriterTrap', 'Positioning', 'PCR', 'ATM_IV', 'DepthPct',
    ].join(',');
    const esc = (v: unknown) => {
      const s = v === null || v === undefined ? '' : String(v);
      return s.includes(',') || s.includes('"') ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows = this.closedTrades.map((t) => {
      const otherTaxes = round2(t.charges.gstRs + t.charges.sebiFeeRs + t.charges.stampDutyRs);
      return [
        t.istDay, t.entryTimeIst, t.exitTimeIst, t.holdMinutes, t.action, t.contractSymbol, t.strikeChoice,
        t.expiry, t.lots, t.qty, t.avgEntryPrice, t.avgExitPrice, t.futEntry, t.futExit, t.exitReason,
        t.hitT1 ? 'YES' : 'NO', t.grossPnlRs, t.charges.brokerageRs, t.charges.sttRs, t.charges.exchangeTxnRs,
        otherTaxes, t.charges.totalChargesRs, t.netPnlRs, t.returnPctOnCapital, t.rMultiple, t.mfeRs, t.maeRs,
        t.context.bullScore, t.context.bearScore, t.context.timeRegime, t.context.writerTrap,
        t.context.positioning, t.context.pcrOi ?? '', t.context.atmIv ?? '', t.context.depthImbalancePct ?? '',
      ].map(esc).join(',');
    });
    return [header, ...rows].join('\n');
  }
}

export const autoPaperEngine = new AutoPaperEngine();
