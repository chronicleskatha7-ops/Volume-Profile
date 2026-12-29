import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { angelClient, type AngelMarketQuote, type AngelOptionGreek } from './angelClient.ts';
import { liveEngine } from './liveEngine.ts';
import { NIFTY_SPOT_TOKEN, scripMaster, type NiftyOptionRecord } from './scripMaster.ts';
import { tickDeltaEngine } from './tickDeltaEngine.ts';
import { computeCompositeProfile } from '../src/lib/compositeProfile.ts';
import { computeMultiSessionCvd } from '../src/lib/cvd.ts';
import { computeChartDivergences } from '../src/lib/cvdDivergence.ts';

const IST_OFFSET_MS = 330 * 60 * 1000;
const BASELINE_FILE = path.resolve(process.cwd(), 'data', 'store', 'option-edge-baseline.json');
const LIVE_POLL_MS = 15_000;

export type SignalAction = 'BUY_CE' | 'BUY_PE' | 'NO_TRADE';
export type CheckStatus = 'PASS' | 'WARN' | 'FAIL' | 'WAIT';
export type TimeRegime =
  | 'OPENING_DRIVE'
  | 'MORNING_TREND'
  | 'MIDDAY_CHOP'
  | 'AFTERNOON_EXPANSION'
  | 'EXPIRY_CLOSE'
  | 'CLOSED';

export interface OptionEdgeCheck {
  id: string;
  label: string;
  status: CheckStatus;
  bias: 'BULL' | 'BEAR' | 'NEUTRAL';
  value: string;
  detail: string;
}

export interface OptionChainRow {
  strike: number;
  isAtm: boolean;
  ce: OptionLegView | null;
  pe: OptionLegView | null;
}

export interface OptionLegView {
  token: string;
  symbol: string;
  expiry: string;
  strike: number;
  optionType: 'CE' | 'PE';
  lotsize: number;
  ltp: number;
  bestBid: number;
  bestAsk: number;
  spreadRs: number;
  spreadPct: number;
  volume: number;
  oi: number;
  oiOpen: number | null;
  oiChange: number | null;
  oiChangePct: number | null;
  oiChange15m: number | null;
  iv: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  lotCostRs: number;
  thetaPerHourRs: number | null;
  thetaBePts30m: number | null;
  recommended: boolean;
}

export interface OptionTradePlan {
  action: 'BUY_CE' | 'BUY_PE';
  confidenceLabel: 'HIGH' | 'MEDIUM';
  alignedCount: number;
  totalChecks: number;
  contractSymbol: string;
  contractToken: string;
  strike: number;
  optionType: 'CE' | 'PE';
  strikeChoice: 'ATM' | 'ITM1';
  expiry: string;
  lotsize: number;
  // Underlying (NIFTY Futures) reference levels
  futTriggerPrice: number;
  futSlPrice: number;
  futTarget1Price: number;
  futTarget2Price: number;
  futTarget1Label: string;
  futTarget2Label: string;
  futTrailRule: string;
  // Option premium execution levels (estimated from real Greeks)
  optionEntryLow: number;
  optionEntryHigh: number;
  optionLtp: number;
  optionSl: number;
  optionTarget1: number;
  optionTarget2: number;
  optionTslRule: string;
  optionExitRule: string;
  // Risk & sizing
  lotCostRs: number;
  maxRiskPerLotRs: number;
  target1ProfitPerLotRs: number;
  target2ProfitPerLotRs: number;
  rrTarget1: number;
  rrTarget2: number;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  iv: number | null;
  thetaBePts30m: number | null;
  spreadPct: number;
  whyBuy: string[];
  risks: string[];
}

export interface OptionEdgeSnapshot {
  updatedAtIso: string;
  updatedIst: string;
  istDay: string;
  marketPhase: string;
  timeRegime: TimeRegime;
  timeRegimeLabel: string;
  dataSourceNote: string;
  loading: boolean;
  lastError: string | null;

  action: SignalAction;
  headline: string;
  reasonSummary: string;
  bullScore: number;
  bearScore: number;
  maxScore: number;
  plan: OptionTradePlan | null;

  spot: {
    price: number | null;
    prevClose: number | null;
    changePts: number | null;
    changePct: number | null;
  };
  futures: {
    symbol: string | null;
    price: number | null;
    prevClose: number | null;
    basisPts: number | null;
    basisPct: number | null;
    basisOpenPts: number | null;
    basisChangePts: number | null;
    oi: number | null;
    oiOpen: number | null;
    oiChange: number | null;
    oiChangePct: number | null;
    oiChange15m: number | null;
    positioning: 'LONG_BUILDUP' | 'SHORT_BUILDUP' | 'SHORT_COVERING' | 'LONG_UNWINDING' | 'ABSORPTION_BUILDUP' | 'NEUTRAL' | 'UNAVAILABLE';
    positioningLabel: string;
  };
  optionsSummary: {
    expiry: string | null;
    dteDays: number | null;
    atmStrike: number | null;
    atmStraddleRs: number | null;
    expectedMovePct: number | null;
    expectedMovePts: number | null;
    atmIv: number | null;
    ivTrend: 'COMPRESSED_RISING' | 'RISING' | 'FLAT' | 'FALLING' | 'SPIKED' | 'UNAVAILABLE';
    atmThetaPerHour: number | null;
    pcrOi: number | null;
    totalCeOi: number;
    totalPeOi: number;
    totalCeOiChange: number | null;
    totalPeOiChange: number | null;
    totalCeOiChange15m: number | null;
    totalPeOiChange15m: number | null;
    writerTrap: 'CE_TRAP_BULLISH' | 'PE_TRAP_BEARISH' | 'STRADDLE_PIN' | 'NEUTRAL' | 'UNAVAILABLE';
    writerTrapLabel: string;
  };
  orderFlow: {
    cvd15mDeltaLots: number | null;
    cvdSessionCloseLots: number | null;
    orb15High: number | null;
    orb15Low: number | null;
    orb30High: number | null;
    orb30Low: number | null;
    activeDivLabel: string | null;
    activeDivSide: 'BULL' | 'BEAR' | null;
    tickHasData: boolean;
    tickQuotePct: number;
    tickGapCount: number;
    tickDelta15mLots: number | null;
    depthImbalancePct: number | null;
    totalBidQty: number;
    totalAskQty: number;
    vpLocation: string;
    nearestSupport: number | null;
    nearestResistance: number | null;
    cPoc: number | null;
    cVah: number | null;
    cVal: number | null;
    pdVah: number | null;
    pdPoc: number | null;
    pdVal: number | null;
  };
  volatility: {
    atr5m: number | null;
    atrMedian5m: number | null;
    compressionRatio: number | null;
    regime: 'COMPRESSED' | 'NORMAL' | 'EXPANDED' | 'UNAVAILABLE';
  };
  checklist: OptionEdgeCheck[];
  chain: OptionChainRow[];
}

interface BaselineState {
  istDay: string;
  futOiOpen: number | null;
  basisOpenPts: number | null;
  optionOiOpen: Record<string, number>;
  updatedAtIso: string;
}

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

function roundTo(val: number, decimals = 2): number {
  const f = 10 ** decimals;
  return Math.round(val * f) / f;
}

function computeTimeRegime(ist: ReturnType<typeof getIstParts>, marketPhase: string): { regime: TimeRegime; label: string } {
  if (marketPhase !== 'LIVE') return { regime: 'CLOSED', label: 'Market Closed' };
  const m = ist.minuteOfDay;
  if (m >= 9 * 60 + 15 && m < 10 * 60 + 15) return { regime: 'OPENING_DRIVE', label: 'Opening Drive (09:15–10:15)' };
  if (m >= 10 * 60 + 15 && m < 11 * 60 + 45) return { regime: 'MORNING_TREND', label: 'Morning Trend (10:15–11:45)' };
  if (m >= 11 * 60 + 45 && m < 13 * 60 + 15) return { regime: 'MIDDAY_CHOP', label: 'Midday Chop (11:45–13:15)' };
  if (m >= 13 * 60 + 15 && m < 15 * 60) return { regime: 'AFTERNOON_EXPANSION', label: 'Afternoon Expansion (13:15–15:00)' };
  return { regime: 'EXPIRY_CLOSE', label: 'Late Session (15:00–15:30)' };
}

function estOptionMove(entryPrem: number, delta: number, gamma: number, futMoveSigned: number): number {
  // Taylor expansion: dP ≈ delta * dS + 0.5 * gamma * dS^2 (signed relative to CE/PE)
  const raw = delta * futMoveSigned + 0.5 * gamma * futMoveSigned * futMoveSigned;
  return Math.max(0.5, roundTo(entryPrem + raw, 2));
}

function calcDteDays(expirySortKey: number | null, istDay: string): number | null {
  if (!expirySortKey) return null;
  const [y, m, d] = istDay.split('-').map(Number);
  const todayUtc = Date.UTC(y, m - 1, d);
  return Math.max(0, Math.round((expirySortKey - todayUtc) / 86_400_000));
}

class OptionEdgeEngine extends EventEmitter {
  private started = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private inFlight: Promise<OptionEdgeSnapshot> | null = null;
  private lastSnapshot: OptionEdgeSnapshot | null = null;
  private baseline: BaselineState | null = null;
  private lastPolledPhase = '';

  // Rolling intraday history for 15m comparisons
  private optionOiHistory: Array<{ ts: number; ce: Record<string, number>; pe: Record<string, number>; totalCe: number; totalPe: number }> = [];
  private ivHistory: Array<{ ts: number; iv: number }> = [];

  start() {
    if (this.started) return;
    this.started = true;
    this.loadBaseline(getIstParts().istDay);

    // Warm one real snapshot shortly after boot
    setTimeout(() => {
      void this.refresh(false);
    }, 1_500);

    this.pollTimer = setInterval(() => {
      const snap = liveEngine.getSnapshot();
      const phase = snap.marketPhase;
      if (phase === 'LIVE') {
        void this.refresh(false);
      } else if (phase !== this.lastPolledPhase || !this.lastSnapshot) {
        this.lastPolledPhase = phase;
        void this.refresh(false);
      }
    }, LIVE_POLL_MS);
  }

  stop() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.started = false;
  }

  getSnapshot(): OptionEdgeSnapshot {
    if (this.lastSnapshot) return this.lastSnapshot;
    const ist = getIstParts();
    const marketPhase = liveEngine.getSnapshot().marketPhase;
    const tr = computeTimeRegime(ist, marketPhase);
    return {
      updatedAtIso: new Date().toISOString(),
      updatedIst: ist.istTime,
      istDay: ist.istDay,
      marketPhase,
      timeRegime: tr.regime,
      timeRegimeLabel: tr.label,
      dataSourceNote: 'Loading live NIFTY Spot, Futures, Option Chain, and Greeks...',
      loading: true,
      lastError: null,
      action: 'NO_TRADE',
      headline: 'NO TRADE — Initializing',
      reasonSummary: 'Fetching NIFTY market quotes, Greeks, and correlating against Volume Profile & CVD.',
      bullScore: 0,
      bearScore: 0,
      maxScore: 8,
      plan: null,
      spot: { price: null, prevClose: null, changePts: null, changePct: null },
      futures: {
        symbol: liveEngine.getSnapshot().instrument?.symbol ?? null,
        price: null, prevClose: null, basisPts: null, basisPct: null,
        basisOpenPts: null, basisChangePts: null,
        oi: null, oiOpen: null, oiChange: null, oiChangePct: null, oiChange15m: null,
        positioning: 'UNAVAILABLE', positioningLabel: 'Loading...',
      },
      optionsSummary: {
        expiry: null, dteDays: null, atmStrike: null, atmStraddleRs: null,
        expectedMovePct: null, expectedMovePts: null, atmIv: null, ivTrend: 'UNAVAILABLE',
        atmThetaPerHour: null, pcrOi: null,
        totalCeOi: 0, totalPeOi: 0, totalCeOiChange: null, totalPeOiChange: null,
        totalCeOiChange15m: null, totalPeOiChange15m: null,
        writerTrap: 'UNAVAILABLE', writerTrapLabel: 'Loading...',
      },
      orderFlow: {
        cvd15mDeltaLots: null, cvdSessionCloseLots: null,
        orb15High: null, orb15Low: null, orb30High: null, orb30Low: null,
        activeDivLabel: null, activeDivSide: null,
        tickHasData: false, tickQuotePct: 0, tickGapCount: 0, tickDelta15mLots: null,
        depthImbalancePct: null, totalBidQty: 0, totalAskQty: 0,
        vpLocation: 'Loading...', nearestSupport: null, nearestResistance: null,
        cPoc: null, cVah: null, cVal: null, pdVah: null, pdPoc: null, pdVal: null,
      },
      volatility: { atr5m: null, atrMedian5m: null, compressionRatio: null, regime: 'UNAVAILABLE' },
      checklist: [],
      chain: [],
    };
  }

  private loadBaseline(istDay: string) {
    if (fs.existsSync(BASELINE_FILE)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')) as BaselineState;
        if (parsed && parsed.istDay === istDay && parsed.optionOiOpen) {
          this.baseline = parsed;
          return;
        }
      } catch {
        // ignore corrupt baseline
      }
    }
    this.baseline = {
      istDay,
      futOiOpen: null,
      basisOpenPts: null,
      optionOiOpen: {},
      updatedAtIso: new Date().toISOString(),
    };
  }

  private saveBaseline() {
    if (!this.baseline) return;
    try {
      fs.mkdirSync(path.dirname(BASELINE_FILE), { recursive: true });
      const tmp = `${BASELINE_FILE}.tmp`;
      this.baseline.updatedAtIso = new Date().toISOString();
      fs.writeFileSync(tmp, JSON.stringify(this.baseline), 'utf8');
      fs.renameSync(tmp, BASELINE_FILE);
    } catch {
      // non-fatal
    }
  }

  async refresh(manual = false): Promise<OptionEdgeSnapshot> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.computeSnapshot(manual).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async computeSnapshot(_manual: boolean): Promise<OptionEdgeSnapshot> {
    const now = new Date();
    const ist = getIstParts(now);
    if (!this.baseline || this.baseline.istDay !== ist.istDay) {
      this.loadBaseline(ist.istDay);
      this.optionOiHistory = [];
      this.ivHistory = [];
    }

    const liveSnap = liveEngine.getSnapshot();
    const marketPhase = liveSnap.marketPhase;
    const isLive = marketPhase === 'LIVE';
    const timeRegime = computeTimeRegime(ist, marketPhase);
    const chartHist = liveEngine.getChartHistory();
    const futInst = liveSnap.instrument;
    const tickMetrics = tickDeltaEngine.getEdgeMetrics();

    let lastError: string | null = null;
    let spotQuote: AngelMarketQuote | null = null;
    let futQuote: AngelMarketQuote | null = null;
    let optQuotes = new Map<string, AngelMarketQuote>();
    let greeksList: AngelOptionGreek[] = [];
    let optWindow: ReturnType<typeof scripMaster.getNiftyOptionWindow> = {
      expiry: null, expirySortKey: null, atmStrike: null, strikes: [], contracts: [],
    };

    if (angelClient.getStatus().configured) {
      try {
        await scripMaster.ensureLoaded(false);
        const [spotRes, futRes] = await Promise.all([
          angelClient.fetchMarketQuotes('NSE', [NIFTY_SPOT_TOKEN], 'FULL').catch(() => new Map<string, AngelMarketQuote>()),
          futInst
            ? angelClient.fetchMarketQuotes('NFO', [futInst.token], 'FULL').catch(() => new Map<string, AngelMarketQuote>())
            : Promise.resolve(new Map<string, AngelMarketQuote>()),
        ]);
        spotQuote = spotRes.get(NIFTY_SPOT_TOKEN) ?? null;
        if (futInst) futQuote = futRes.get(futInst.token) ?? null;

        const refSpot =
          spotQuote?.ltp && spotQuote.ltp > 0
            ? spotQuote.ltp
            : futQuote?.ltp && futQuote.ltp > 0
              ? futQuote.ltp
              : liveSnap.liveLtp ?? liveSnap.scan?.latestSessionClose ?? 0;

        if (refSpot > 0) {
          optWindow = scripMaster.getNiftyOptionWindow(refSpot, 3, ist.istDay);
          if (optWindow.contracts.length > 0 && optWindow.expiry) {
            const tokens = optWindow.contracts.map((c) => c.token);
            const [oq, gk] = await Promise.all([
              angelClient.fetchMarketQuotes('NFO', tokens, 'FULL').catch(() => new Map<string, AngelMarketQuote>()),
              angelClient.fetchOptionGreeks('NIFTY', optWindow.expiry).catch(() => [] as AngelOptionGreek[]),
            ]);
            optQuotes = oq;
            greeksList = gk;
          }
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : 'Unable to fetch Angel One quotes/Greeks.';
      }
    } else {
      lastError = 'Angel One credentials missing.';
    }

    // --- 1. Spot & Futures Basis + Futures OI ---
    const spotPrice = spotQuote && spotQuote.ltp > 0 ? roundTo(spotQuote.ltp, 2) : null;
    const spotPrevClose = spotQuote && spotQuote.close > 0 ? roundTo(spotQuote.close, 2) : null;
    const spotChangePts = spotPrice !== null && spotPrevClose !== null ? roundTo(spotPrice - spotPrevClose, 2) : null;
    const spotChangePct = spotChangePts !== null && spotPrevClose ? roundTo((spotChangePts / spotPrevClose) * 100, 2) : null;

    const futPrice =
      (isLive && tickMetrics.hasData && tickMetrics.lastLtp && tickMetrics.lastLtp > 0 ? tickMetrics.lastLtp : null) ??
      (futQuote && futQuote.ltp > 0 ? futQuote.ltp : null) ??
      tickMetrics.lastLtp ??
      liveSnap.liveLtp ??
      liveSnap.scan?.latestSessionClose ??
      null;
    const futPrevClose = futQuote && futQuote.close > 0 ? futQuote.close : null;
    const basisPts = futPrice !== null && spotPrice !== null ? roundTo(futPrice - spotPrice, 2) : null;
    const basisPct = basisPts !== null && spotPrice ? roundTo((basisPts / spotPrice) * 100, 3) : null;

    const futOi = tickMetrics.openInterest ?? (futQuote && futQuote.opnInterest > 0 ? futQuote.opnInterest : null);
    let baselineDirty = false;
    if (this.baseline) {
      if (isLive && this.baseline.futOiOpen === null && futOi !== null && futOi > 0) {
        this.baseline.futOiOpen = futOi;
        baselineDirty = true;
      }
      if (isLive && this.baseline.basisOpenPts === null && basisPts !== null) {
        this.baseline.basisOpenPts = basisPts;
        baselineDirty = true;
      }
    }

    const basisOpenPts = this.baseline?.basisOpenPts ?? null;
    const basisChangePts = basisPts !== null && basisOpenPts !== null ? roundTo(basisPts - basisOpenPts, 2) : null;

    const futOiOpen = tickMetrics.oiOpen ?? this.baseline?.futOiOpen ?? null;
    const futOiChange = futOi !== null && futOiOpen !== null ? futOi - futOiOpen : null;
    const futOiChangePct = futOiChange !== null && futOiOpen ? roundTo((futOiChange / futOiOpen) * 100, 2) : null;
    const futOiChange15m = tickMetrics.oiChange15m;

    // --- 2. Volume Profile + 5m CVD + Divergence + ATR Compression (from existing frozen helpers) ---
    let cPoc: number | null = null;
    let cVah: number | null = null;
    let cVal: number | null = null;
    let pdVah: number | null = chartHist?.previousDayVah ?? null;
    let pdPoc: number | null = chartHist?.previousDayPoc ?? null;
    let pdVal: number | null = chartHist?.previousDayVal ?? null;
    let nearestSupport: number | null = null;
    let nearestResistance: number | null = null;
    let vpLocation = 'Waiting for history';

    let cvd15mDeltaLots: number | null = null;
    let cvdSessionCloseLots: number | null = null;
    let orb15High: number | null = null;
    let orb15Low: number | null = null;
    let orb30High: number | null = null;
    let orb30Low: number | null = null;
    let activeDivLabel: string | null = null;
    let activeDivSide: 'BULL' | 'BEAR' | null = null;
    let atr5m: number | null = null;
    let atrMedian5m: number | null = null;
    let compressionRatio: number | null = null;
    let volRegime: 'COMPRESSED' | 'NORMAL' | 'EXPANDED' | 'UNAVAILABLE' = 'UNAVAILABLE';
    let recentSwingLow: number | null = null;
    let recentSwingHigh: number | null = null;

    if (chartHist && chartHist.sessions.length > 0 && futInst) {
      const comp = computeCompositeProfile({
        sessions: chartHist.sessions,
        tickSize: futInst.tickSize > 0 ? futInst.tickSize : 0.05,
      });
      if (comp) {
        cPoc = comp.poc;
        cVah = comp.vah;
        cVal = comp.val;
      }

      const cvdRes = computeMultiSessionCvd({
        sessions: chartHist.sessions.map((s) => ({ date: s.date, bars: s.bars })),
        lotsize: futInst.lotsize,
        timeframe: 5,
        unit: 'lots',
        polarity: 'close_prev',
      });
      const bars5m = cvdRes.bars;
      if (bars5m.length > 0) {
        const lastBar = bars5m[bars5m.length - 1];
        const hasTodayBars = !isLive || lastBar.sessionDate === ist.istDay;
        if (hasTodayBars) {
          cvdSessionCloseLots = roundTo(lastBar.cvdClose, 0);
          const sessionBars5m = bars5m.filter((b) => b.sessionDate === lastBar.sessionDate);
          const last3 = sessionBars5m.slice(-3);
          cvd15mDeltaLots = roundTo(last3.reduce((acc, b) => acc + b.cvdDelta, 0), 0);

          // Opening Range (first 3 × 5m bars = 09:15–09:30; first 6 = 09:15–09:45)
          if (sessionBars5m.length >= 3) {
            const r15 = sessionBars5m.slice(0, 3);
            orb15High = roundTo(Math.max(...r15.map((b) => b.high)), 2);
            orb15Low = roundTo(Math.min(...r15.map((b) => b.low)), 2);
          }
          if (sessionBars5m.length >= 6) {
            const r30 = sessionBars5m.slice(0, 6);
            orb30High = roundTo(Math.max(...r30.map((b) => b.high)), 2);
            orb30Low = roundTo(Math.min(...r30.map((b) => b.low)), 2);
          }

          const recent6 = sessionBars5m.slice(-6);
          recentSwingLow = Math.min(...recent6.map((b) => b.low));
          recentSwingHigh = Math.max(...recent6.map((b) => b.high));
        }

        // 5m ATR(14) vs recent 75-bar median ATR
        const trs: number[] = [];
        for (let i = 1; i < bars5m.length; i++) {
          const b = bars5m[i];
          const p = bars5m[i - 1];
          if (b.sessionDate !== p.sessionDate) continue;
          trs.push(Math.max(b.high - b.low, Math.abs(b.high - p.close), Math.abs(b.low - p.close)));
        }
        if (trs.length >= 20) {
          const atrs: number[] = [];
          for (let i = 14; i <= trs.length; i++) {
            const slice = trs.slice(i - 14, i);
            atrs.push(slice.reduce((a, x) => a + x, 0) / 14);
          }
          atr5m = roundTo(atrs[atrs.length - 1], 2);
          const ref = atrs.slice(-60).sort((a, b) => a - b);
          atrMedian5m = roundTo(ref[Math.floor(ref.length / 2)], 2);
          if (atrMedian5m > 0) {
            compressionRatio = roundTo(atr5m / atrMedian5m, 2);
            volRegime = compressionRatio <= 0.82 ? 'COMPRESSED' : compressionRatio >= 1.25 ? 'EXPANDED' : 'NORMAL';
          }
        }

        const divs = computeChartDivergences({
          bars: bars5m,
          sessionBounds: cvdRes.sessionBounds,
          timeframe: 5,
          mode: 'both',
        });
        const latestSessionDivs = divs.filter((d) => d.sessionDate === lastBar.sessionDate && !d.invalidated);
        if (latestSessionDivs.length > 0) {
          const chosen = latestSessionDivs[latestSessionDivs.length - 1];
          activeDivLabel = `${chosen.label} ${chosen.subLabel}`;
          activeDivSide = chosen.side === 'BULLISH' ? 'BULL' : 'BEAR';
        }
      }

      // Collect structural levels around current futures price
      if (futPrice !== null) {
        const levels: Array<{ price: number; label: string }> = [];
        if (pdVah) levels.push({ price: pdVah, label: 'PD VAH' });
        if (pdPoc) levels.push({ price: pdPoc, label: 'PD POC' });
        if (pdVal) levels.push({ price: pdVal, label: 'PD VAL' });
        if (cVah) levels.push({ price: cVah, label: 'cVAH' });
        if (cPoc) levels.push({ price: cPoc, label: 'cPOC' });
        if (cVal) levels.push({ price: cVal, label: 'cVAL' });
        for (const p of chartHist.nakedPocs) {
          if (p.status === 'ACTIVE') levels.push({ price: p.poc, label: `nPOC ${p.originDate.slice(5)}` });
        }
        const below = levels.filter((l) => l.price <= futPrice).sort((a, b) => b.price - a.price);
        const above = levels.filter((l) => l.price >= futPrice).sort((a, b) => a.price - b.price);
        nearestSupport = below[0]?.price ?? null;
        nearestResistance = above[0]?.price ?? null;

        if (cVah !== null && cVal !== null) {
          if (futPrice > cVah) vpLocation = 'Above 30d Value (Bullish Discovery)';
          else if (futPrice < cVal) vpLocation = 'Below 30d Value (Bearish Discovery)';
          else if (cPoc !== null && Math.abs(futPrice - cPoc) / cPoc <= 0.0018) vpLocation = 'At 30d cPOC (Magnet)';
          else if (cPoc !== null && futPrice > cPoc) vpLocation = 'Upper 30d Value Area';
          else vpLocation = 'Lower 30d Value Area';
        }
      }
    }

    // Futures positioning classification
    let positioning: OptionEdgeSnapshot['futures']['positioning'] = 'UNAVAILABLE';
    let positioningLabel = 'No live OI';
    const futDayChg = futPrice !== null && futPrevClose !== null ? futPrice - futPrevClose : null;
    if (futOi !== null && futOiChange !== null && futDayChg !== null) {
      if (cvdSessionCloseLots !== null && cvdSessionCloseLots < 0 && futOiChange > 0 && futDayChg >= 0 && futDayChg <= (atr5m ?? 25) * 1.5) {
        positioning = 'ABSORPTION_BUILDUP';
        positioningLabel = 'Absorption Buildup (P≥0, OI↑, CVD↓)';
      } else if (futDayChg > 0 && futOiChange > 0) {
        positioning = 'LONG_BUILDUP';
        positioningLabel = 'Long Buildup (P↑ OI↑)';
      } else if (futDayChg < 0 && futOiChange > 0) {
        positioning = 'SHORT_BUILDUP';
        positioningLabel = 'Short Buildup (P↓ OI↑)';
      } else if (futDayChg > 0 && futOiChange < 0) {
        positioning = 'SHORT_COVERING';
        positioningLabel = 'Short Covering (P↑ OI↓)';
      } else if (futDayChg < 0 && futOiChange < 0) {
        positioning = 'LONG_UNWINDING';
        positioningLabel = 'Long Unwinding (P↓ OI↓)';
      } else {
        positioning = 'NEUTRAL';
        positioningLabel = 'Neutral Positioning';
      }
    }

    // --- 3. Option Chain, Greeks, Straddle, PCR, Writer Trap ---
    const greekMap = new Map<string, AngelOptionGreek>();
    for (const g of greeksList) {
      const k = `${Math.round(g.strikePrice)}:${g.optionType}`;
      greekMap.set(k, g);
    }

    const byStrike = new Map<number, { ce: NiftyOptionRecord | null; pe: NiftyOptionRecord | null }>();
    for (const c of optWindow.contracts) {
      let pair = byStrike.get(c.strike);
      if (!pair) {
        pair = { ce: null, pe: null };
        byStrike.set(c.strike, pair);
      }
      if (c.optionType === 'CE') pair.ce = c;
      else pair.pe = c;
    }

    const ceOiNowMap: Record<string, number> = {};
    const peOiNowMap: Record<string, number> = {};
    let totalCeOi = 0;
    let totalPeOi = 0;
    let totalCeOiChg = 0;
    let totalPeOiChg = 0;
    let hasCeBase = false;
    let hasPeBase = false;

    const nowMs = now.getTime();
    const prev15mEntry = (() => {
      const target = nowMs - 15 * 60_000;
      for (let i = this.optionOiHistory.length - 1; i >= 0; i--) {
        if (this.optionOiHistory[i].ts <= target) return this.optionOiHistory[i];
      }
      return null;
    })();

    const buildLeg = (rec: NiftyOptionRecord | null): OptionLegView | null => {
      if (!rec) return null;
      const q = optQuotes.get(rec.token);
      const gk = greekMap.get(`${Math.round(rec.strike)}:${rec.optionType}`);
      const ltp = q && q.ltp > 0 ? roundTo(q.ltp, 2) : 0;
      const bestBid = q && q.bestBid > 0 ? roundTo(q.bestBid, 2) : 0;
      const bestAsk = q && q.bestAsk > 0 ? roundTo(q.bestAsk, 2) : 0;
      const spreadRs = bestBid > 0 && bestAsk >= bestBid ? roundTo(bestAsk - bestBid, 2) : 0;
      const spreadPct = ltp > 0 && spreadRs > 0 ? roundTo((spreadRs / ltp) * 100, 2) : 0;
      const oi = q && q.opnInterest > 0 ? q.opnInterest : 0;

      if (this.baseline && isLive && oi > 0 && this.baseline.optionOiOpen[rec.token] === undefined) {
        this.baseline.optionOiOpen[rec.token] = oi;
        baselineDirty = true;
      }

      const oiOpen = this.baseline?.optionOiOpen[rec.token] ?? null;
      const oiChange = oiOpen !== null && oi > 0 ? oi - oiOpen : null;
      const oiChangePct = oiChange !== null && oiOpen ? roundTo((oiChange / oiOpen) * 100, 2) : null;

      let oiChange15m: number | null = null;
      if (prev15mEntry && oi > 0) {
        const ref = rec.optionType === 'CE' ? prev15mEntry.ce[rec.token] : prev15mEntry.pe[rec.token];
        if (ref !== undefined) oiChange15m = oi - ref;
      }

      if (rec.optionType === 'CE') {
        totalCeOi += oi;
        ceOiNowMap[rec.token] = oi;
        if (oiChange !== null) {
          totalCeOiChg += oiChange;
          hasCeBase = true;
        }
      } else {
        totalPeOi += oi;
        peOiNowMap[rec.token] = oi;
        if (oiChange !== null) {
          totalPeOiChg += oiChange;
          hasPeBase = true;
        }
      }

      const delta = gk && Number.isFinite(gk.delta) && gk.delta !== 0 ? roundTo(gk.delta, 3) : null;
      const gamma = gk && Number.isFinite(gk.gamma) && gk.gamma !== 0 ? roundTo(gk.gamma, 5) : null;
      const theta = gk && Number.isFinite(gk.theta) && gk.theta !== 0 ? roundTo(gk.theta, 2) : null;
      const vega = gk && Number.isFinite(gk.vega) && gk.vega !== 0 ? roundTo(gk.vega, 2) : null;
      const iv = gk && Number.isFinite(gk.impliedVolatility) && gk.impliedVolatility > 0 ? roundTo(gk.impliedVolatility, 2) : null;

      const thetaPerHourRs = theta !== null ? roundTo((Math.abs(theta) / 6.25) * rec.lotsize, 0) : null;
      const thetaBePts30m =
        theta !== null && delta !== null && Math.abs(delta) >= 0.1
          ? roundTo((Math.abs(theta) / 12.5) / Math.abs(delta), 2)
          : null;

      return {
        token: rec.token,
        symbol: rec.symbol,
        expiry: rec.expiry,
        strike: rec.strike,
        optionType: rec.optionType,
        lotsize: rec.lotsize,
        ltp,
        bestBid,
        bestAsk,
        spreadRs,
        spreadPct,
        volume: q?.tradeVolume ?? 0,
        oi,
        oiOpen,
        oiChange,
        oiChangePct,
        oiChange15m,
        iv,
        delta,
        gamma,
        theta,
        vega,
        lotCostRs: Math.round(ltp * rec.lotsize),
        thetaPerHourRs,
        thetaBePts30m,
        recommended: false,
      };
    };

    const chain: OptionChainRow[] = Array.from(byStrike.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([strike, pair]) => ({
        strike,
        isAtm: strike === optWindow.atmStrike,
        ce: buildLeg(pair.ce),
        pe: buildLeg(pair.pe),
      }));

    if (baselineDirty) {
      this.saveBaseline();
    }

    if (isLive && (totalCeOi > 0 || totalPeOi > 0)) {
      const lastO = this.optionOiHistory[this.optionOiHistory.length - 1];
      if (!lastO || nowMs - lastO.ts >= 45_000) {
        this.optionOiHistory.push({ ts: nowMs, ce: ceOiNowMap, pe: peOiNowMap, totalCe: totalCeOi, totalPe: totalPeOi });
        const cutoff = nowMs - 45 * 60_000;
        while (this.optionOiHistory.length > 0 && this.optionOiHistory[0].ts < cutoff) this.optionOiHistory.shift();
      }
    }

    const totalCeOiChange15m = prev15mEntry && totalCeOi > 0 ? totalCeOi - prev15mEntry.totalCe : null;
    const totalPeOiChange15m = prev15mEntry && totalPeOi > 0 ? totalPeOi - prev15mEntry.totalPe : null;
    const pcrOi = totalCeOi > 0 && totalPeOi > 0 ? roundTo(totalPeOi / totalCeOi, 2) : null;

    const atmRow = chain.find((r) => r.isAtm) ?? null;
    const atmStraddleRs =
      atmRow?.ce && atmRow.pe && atmRow.ce.ltp > 0 && atmRow.pe.ltp > 0
        ? roundTo(atmRow.ce.ltp + atmRow.pe.ltp, 2)
        : null;
    const refBase = spotPrice ?? futPrice;
    const expectedMovePts = atmStraddleRs !== null ? roundTo(atmStraddleRs * 0.85, 1) : null;
    const expectedMovePct = expectedMovePts !== null && refBase ? roundTo((expectedMovePts / refBase) * 100, 2) : null;

    const ivVals = [atmRow?.ce?.iv, atmRow?.pe?.iv].filter((x): x is number => x !== null && x !== undefined && x > 0);
    const atmIv = ivVals.length > 0 ? roundTo(ivVals.reduce((a, b) => a + b, 0) / ivVals.length, 2) : null;
    if (isLive && atmIv !== null) {
      const lastI = this.ivHistory[this.ivHistory.length - 1];
      if (!lastI || nowMs - lastI.ts >= 60_000) {
        this.ivHistory.push({ ts: nowMs, iv: atmIv });
        if (this.ivHistory.length > 60) this.ivHistory.shift();
      }
    }

    let ivTrend: OptionEdgeSnapshot['optionsSummary']['ivTrend'] = 'UNAVAILABLE';
    if (atmIv !== null) {
      if (this.ivHistory.length >= 5) {
        const oldIv = this.ivHistory[0].iv;
        const diff = atmIv - oldIv;
        if (diff >= 1.2) ivTrend = 'SPIKED';
        else if (diff >= 0.3 && atmIv < 16) ivTrend = 'COMPRESSED_RISING';
        else if (diff >= 0.3) ivTrend = 'RISING';
        else if (diff <= -0.3) ivTrend = 'FALLING';
        else ivTrend = 'FLAT';
      } else {
        ivTrend = atmIv >= 22 ? 'SPIKED' : 'FLAT';
      }
    }

    const atmThetaVals = [atmRow?.ce?.theta, atmRow?.pe?.theta].filter((x): x is number => x !== null && x !== undefined);
    const atmThetaPerHour =
      atmThetaVals.length > 0
        ? roundTo((atmThetaVals.reduce((a, b) => a + Math.abs(b), 0) / atmThetaVals.length) / 6.25, 2)
        : null;

    // Writer trap signal from intraday ΔOI (prefer 15m delta when available, else vs open)
    const ceDelta = totalCeOiChange15m ?? (hasCeBase ? totalCeOiChg : null);
    const peDelta = totalPeOiChange15m ?? (hasPeBase ? totalPeOiChg : null);
    let writerTrap: OptionEdgeSnapshot['optionsSummary']['writerTrap'] = 'UNAVAILABLE';
    let writerTrapLabel = 'Waiting for live ΔOI';
    if (ceDelta !== null && peDelta !== null) {
      const thresh = Math.max(50_000, (totalCeOi + totalPeOi) * 0.005);
      if (ceDelta < -thresh * 0.4 && peDelta > thresh * 0.4) {
        writerTrap = 'CE_TRAP_BULLISH';
        writerTrapLabel = 'CE Unwinding + PE Writing (Bullish Fuel)';
      } else if (peDelta < -thresh * 0.4 && ceDelta > thresh * 0.4) {
        writerTrap = 'PE_TRAP_BEARISH';
        writerTrapLabel = 'PE Unwinding + CE Writing (Bearish Fuel)';
      } else if (ceDelta > thresh && peDelta > thresh) {
        writerTrap = 'STRADDLE_PIN';
        writerTrapLabel = 'Heavy Both-Side Writing (Pin / Chop)';
      } else {
        writerTrap = 'NEUTRAL';
        writerTrapLabel = 'Balanced Option OI';
      }
    }

    // --- 4. Correlated 9-Point Checklist ---
    const checklist: OptionEdgeCheck[] = [];
    let bullScore = 0;
    let bearScore = 0;

    // 1. Market & Data Quality
    const freshLive = isLive && futPrice !== null && chain.length > 0 && atmRow?.ce && atmRow.pe && atmRow.ce.ltp > 0;
    checklist.push({
      id: 'market_data',
      label: 'Market & Data Quality',
      status: freshLive ? (tickMetrics.gapCount > 2 ? 'WARN' : 'PASS') : 'WAIT',
      bias: 'NEUTRAL',
      value: isLive ? (tickMetrics.hasData ? `Live · ${tickMetrics.quotePct}% QR` : 'Live · REST only') : marketPhase,
      detail: isLive
        ? tickMetrics.gapCount > 0
          ? `${tickMetrics.gapCount} tick gap(s) detected; verify price before entry.`
          : 'Live NIFTY Futures, Spot, and ATM ±3 Option quotes active.'
        : 'Market is closed. Showing last real quotes/Greeks; no live trade signal issued.',
    });

    // 2. Previous-Day VP Structure (PD POC + PD VAH/VAL — backtest-validated over 30 sessions)
    // Note: 30d cVAH/cVAL breakout chasing & naive S/R fading were removed after testing negative IS & OOS.
    let vpBias: 'BULL' | 'BEAR' | 'NEUTRAL' = 'NEUTRAL';
    let pdVpLabel = 'Inside PD Value';
    if (futPrice !== null && pdPoc !== null && pdVah !== null && pdVal !== null) {
      if (futPrice > pdPoc && futPrice > pdVah) {
        vpBias = 'BULL';
        pdVpLabel = 'Above PD VAH & POC';
        bullScore++;
      } else if (futPrice < pdPoc && futPrice < pdVal) {
        vpBias = 'BEAR';
        pdVpLabel = 'Below PD VAL & POC';
        bearScore++;
      } else if (futPrice > pdPoc) {
        pdVpLabel = 'Upper PD Value (> POC)';
      } else if (futPrice < pdPoc) {
        pdVpLabel = 'Lower PD Value (< POC)';
      }
    }
    checklist.push({
      id: 'pd_vp',
      label: 'PD VP (POC + VAH/VAL)',
      status: vpBias === 'NEUTRAL' ? 'WAIT' : 'PASS',
      bias: vpBias,
      value: pdVpLabel,
      detail: `PD VAL ${pdVal?.toFixed(0) ?? '—'} · PD POC ${pdPoc?.toFixed(0) ?? '—'} · PD VAH ${pdVah?.toFixed(0) ?? '—'}`,
    });

    // 3. Opening Range Breakout (ORB-15, active after 09:30 IST)
    let orbBias: 'BULL' | 'BEAR' | 'NEUTRAL' = 'NEUTRAL';
    let orbLabel = 'Forming (09:15–09:30)';
    if (futPrice !== null && orb15High !== null && orb15Low !== null) {
      if (futPrice > orb15High) {
        orbBias = 'BULL';
        orbLabel = `Breakout > ${orb15High.toFixed(0)}`;
        bullScore++;
      } else if (futPrice < orb15Low) {
        orbBias = 'BEAR';
        orbLabel = `Breakdown < ${orb15Low.toFixed(0)}`;
        bearScore++;
      } else {
        orbLabel = `Inside ${orb15Low.toFixed(0)}–${orb15High.toFixed(0)}`;
      }
    }
    checklist.push({
      id: 'orb15',
      label: 'ORB-15 Breakout',
      status: orbBias === 'NEUTRAL' ? 'WAIT' : 'PASS',
      bias: orbBias,
      value: orbLabel,
      detail: orb30High !== null && orb30Low !== null
        ? `ORB-30 range: ${orb30Low.toFixed(0)}–${orb30High.toFixed(0)}`
        : 'Requires completed 09:15–09:30 IST opening range.',
    });

    // 4. Session CVD (cumulative from 09:15 IST — replaces negative-expectancy 15m CVD trigger)
    let cvdBias: 'BULL' | 'BEAR' | 'NEUTRAL' = 'NEUTRAL';
    if (cvdSessionCloseLots !== null) {
      if (cvdSessionCloseLots > 0) {
        cvdBias = 'BULL';
        bullScore++;
      } else if (cvdSessionCloseLots < 0) {
        cvdBias = 'BEAR';
        bearScore++;
      }
    }
    const opposingDiv =
      (cvdBias === 'BULL' && activeDivSide === 'BEAR') ||
      (cvdBias === 'BEAR' && activeDivSide === 'BULL');
    checklist.push({
      id: 'session_cvd',
      label: 'Session CVD (1m proxy)',
      status: cvdBias === 'NEUTRAL' ? 'WAIT' : opposingDiv ? 'WARN' : 'PASS',
      bias: cvdBias,
      value: cvdSessionCloseLots !== null
        ? `${cvdSessionCloseLots > 0 ? '+' : ''}${cvdSessionCloseLots.toLocaleString('en-IN')} lots`
        : '—',
      detail: activeDivLabel
        ? `Info: ${activeDivLabel} (${opposingDiv ? 'opposing caution' : 'aligned'})`
        : 'Cumulative session delta since 09:15 IST.',
    });

    // 4. Futures OI Positioning
    let oiBias: 'BULL' | 'BEAR' | 'NEUTRAL' = 'NEUTRAL';
    if (positioning === 'LONG_BUILDUP' || positioning === 'SHORT_COVERING') {
      oiBias = 'BULL';
      bullScore++;
    } else if (positioning === 'SHORT_BUILDUP' || positioning === 'LONG_UNWINDING') {
      oiBias = 'BEAR';
      bearScore++;
    } else if (positioning === 'ABSORPTION_BUILDUP') {
      oiBias = 'BULL';
      bullScore++;
    }
    checklist.push({
      id: 'fut_oi',
      label: 'Futures OI Positioning',
      status: positioning === 'UNAVAILABLE' ? 'WAIT' : positioning === 'NEUTRAL' ? 'WARN' : 'PASS',
      bias: oiBias,
      value: positioningLabel,
      detail: futOi !== null
        ? `OI ${(futOi / 100_000).toFixed(2)}L${futOiChangePct !== null ? ` (${futOiChangePct > 0 ? '+' : ''}${futOiChangePct}% vs open)` : ''}`
        : 'Waiting for live Futures OI.',
    });

    // 5. Option Chain Writer Trap (ΔOI)
    let chainBias: 'BULL' | 'BEAR' | 'NEUTRAL' = 'NEUTRAL';
    if (writerTrap === 'CE_TRAP_BULLISH') {
      chainBias = 'BULL';
      bullScore++;
    } else if (writerTrap === 'PE_TRAP_BEARISH') {
      chainBias = 'BEAR';
      bearScore++;
    }
    checklist.push({
      id: 'writer_trap',
      label: 'Option Chain ΔOI (Trap)',
      status:
        writerTrap === 'STRADDLE_PIN'
          ? 'FAIL'
          : writerTrap === 'CE_TRAP_BULLISH' || writerTrap === 'PE_TRAP_BEARISH'
            ? 'PASS'
            : 'WAIT',
      bias: chainBias,
      value: writerTrapLabel,
      detail: pcrOi !== null
        ? `ATM±3 PCR ${pcrOi.toFixed(2)} · Straddle ₹${atmStraddleRs?.toFixed(2) ?? '—'}`
        : 'Waiting for option chain OI.',
    });

    // 6. Spot–Futures Basis
    let basisBias: 'BULL' | 'BEAR' | 'NEUTRAL' = 'NEUTRAL';
    if (basisChangePts !== null) {
      if (basisChangePts >= 5) {
        basisBias = 'BULL';
        bullScore++;
      } else if (basisChangePts <= -5) {
        basisBias = 'BEAR';
        bearScore++;
      }
    }
    checklist.push({
      id: 'basis',
      label: 'Spot–Futures Basis',
      status: basisPts === null ? 'WAIT' : basisBias === 'NEUTRAL' ? 'WARN' : 'PASS',
      bias: basisBias,
      value: basisPts !== null ? `${basisPts > 0 ? '+' : ''}${basisPts.toFixed(1)} pts` : '—',
      detail: basisChangePts !== null
        ? `Intraday shift: ${basisChangePts > 0 ? '+' : ''}${basisChangePts.toFixed(1)} pts`
        : 'Basis baseline anchors at 09:15 IST.',
    });

    // 7. Top-5 Order-Book Depth Imbalance
    let depthBias: 'BULL' | 'BEAR' | 'NEUTRAL' = 'NEUTRAL';
    if (tickMetrics.depthImbalancePct !== null) {
      if (tickMetrics.depthImbalancePct >= 56) {
        depthBias = 'BULL';
        bullScore++;
      } else if (tickMetrics.depthImbalancePct <= 44) {
        depthBias = 'BEAR';
        bearScore++;
      }
    }
    checklist.push({
      id: 'depth',
      label: 'Top-5 Depth Imbalance',
      status: tickMetrics.depthImbalancePct === null ? 'WAIT' : depthBias === 'NEUTRAL' ? 'WARN' : 'PASS',
      bias: depthBias,
      value: tickMetrics.depthImbalancePct !== null ? `${tickMetrics.depthImbalancePct.toFixed(1)}% Bid` : 'Waiting live ticks',
      detail: tickMetrics.depthImbalancePct !== null
        ? `Bid Qty ${tickMetrics.totalBidQty.toLocaleString('en-IN')} vs Ask Qty ${tickMetrics.totalAskQty.toLocaleString('en-IN')}`
        : 'Active automatically during 09:15–15:44 IST.',
    });

    // 9. Volatility Squeeze, IV & Time-of-Day Regime
    const pastOpenCooldown = ist.minuteOfDay >= 9 * 60 + 30;
    const beforeEntryCutoff = ist.minuteOfDay < 14 * 60 + 45;
    const goodTime =
      pastOpenCooldown &&
      beforeEntryCutoff &&
      (timeRegime.regime === 'OPENING_DRIVE' || timeRegime.regime === 'MORNING_TREND' || timeRegime.regime === 'AFTERNOON_EXPANSION');
    const goodVol = volRegime === 'COMPRESSED' || volRegime === 'NORMAL';
    const goodIv = ivTrend !== 'SPIKED';
    const sqzOrb30Bull =
      futPrice !== null && orb30High !== null && compressionRatio !== null && compressionRatio <= 0.85 && futPrice > orb30High;
    const sqzOrb30Bear =
      futPrice !== null && orb30Low !== null && compressionRatio !== null && compressionRatio <= 0.85 && futPrice < orb30Low;

    if (sqzOrb30Bull && isLive && goodIv) bullScore += 1;
    else if (sqzOrb30Bear && isLive && goodIv) bearScore += 1;
    else if (goodTime && goodVol && goodIv && isLive) {
      bullScore += 0.5;
      bearScore += 0.5;
    }
    checklist.push({
      id: 'vol_iv_regime',
      label: 'Volatility, IV & Time',
      status:
        !isLive
          ? 'WAIT'
          : !pastOpenCooldown || !beforeEntryCutoff || timeRegime.regime === 'MIDDAY_CHOP' || ivTrend === 'SPIKED'
            ? 'FAIL'
            : sqzOrb30Bull || sqzOrb30Bear || goodVol
              ? 'PASS'
              : 'WARN',
      bias: sqzOrb30Bull ? 'BULL' : sqzOrb30Bear ? 'BEAR' : 'NEUTRAL',
      value: sqzOrb30Bull || sqzOrb30Bear
        ? `SQUEEZE ORB-30 · IV ${atmIv?.toFixed(1) ?? '—'}%`
        : `${volRegime === 'UNAVAILABLE' ? '—' : volRegime} · IV ${atmIv?.toFixed(1) ?? '—'}%`,
      detail: `${timeRegime.label} · 5m ATR ${atr5m?.toFixed(1) ?? '—'} pts${compressionRatio !== null ? ` (${compressionRatio}× med)` : ''}`,
    });

    // 10. Strict Decision Gate (3-of-3 core bar alignment + skip midday chop + ITM1 priority + max 55pt SL + spread/R:R/theta)
    const MAX_SL_PTS = 55;
    const dteDays = calcDteDays(optWindow.expirySortKey, ist.istDay);
    const maxScore = 8;
    let action: SignalAction = 'NO_TRADE';
    let headline = 'NO TRADE';
    let reasonSummary = 'Market is closed or confluence threshold not met.';
    let plan: OptionTradePlan | null = null;
    let slTooWidePts: number | null = null;

    const coreBullAligned = vpBias === 'BULL' && orbBias === 'BULL' && cvdBias === 'BULL';
    const coreBearAligned = vpBias === 'BEAR' && orbBias === 'BEAR' && cvdBias === 'BEAR';
    const lead = bullScore - bearScore;
    const desiredSide: 'BULL' | 'BEAR' | null =
      coreBullAligned && lead >= 2 && bullScore >= 4.5
        ? 'BULL'
        : coreBearAligned && lead <= -2 && bearScore >= 4.5
          ? 'BEAR'
          : null;

    if (!isLive) {
      headline = 'NO TRADE — Market Closed';
      reasonSummary = `Showing real last-available NIFTY chain (${optWindow.expiry ?? '—'}), Greeks, VP & Session CVD. Live signals resume at 09:15 IST.`;
    } else if (!pastOpenCooldown) {
      headline = 'NO TRADE — Opening Range Forming';
      reasonSummary = 'Waiting for the 09:15–09:30 IST ORB-15 range to complete before evaluating breakouts.';
    } else if (!beforeEntryCutoff) {
      headline = 'NO TRADE — Late Session Cutoff';
      reasonSummary = 'No new option-buying entries after 14:45 IST due to expiry/EOD theta decay.';
    } else if (timeRegime.regime === 'MIDDAY_CHOP') {
      headline = 'NO TRADE — Midday Chop Filter';
      reasonSummary = 'Entries blocked between 11:45–13:15 IST (backtest showed severe theta bleed & negative expectancy).';
    } else if (writerTrap === 'STRADDLE_PIN') {
      headline = 'NO TRADE — Straddle Pinning';
      reasonSummary = 'Both CE and PE writers are adding heavy OI near ATM. High theta-bleed chop zone for option buyers.';
    } else if (ivTrend === 'SPIKED') {
      headline = 'NO TRADE — IV Spike Risk';
      reasonSummary = 'ATM IV expanded rapidly. Avoid buying expensive premium into potential IV crush.';
    } else if (!coreBullAligned && !coreBearAligned) {
      headline = 'NO TRADE — Core Pillars Mixed';
      reasonSummary = `PD VP (${vpBias}), ORB-15 (${orbBias}), and Session CVD (${cvdBias}) must all agree before entry.`;
    } else if (!desiredSide) {
      headline = 'NO TRADE — Insufficient Confluence';
      reasonSummary = `Correlated score is Bull ${roundTo(bullScore, 1)} vs Bear ${roundTo(bearScore, 1)} (need ≥ 4.5 and ≥ 2.0 lead). Capital protected.`;
    } else if (futPrice !== null && futInst && atr5m !== null && chain.length > 0 && atmRow) {
      const optionType: 'CE' | 'PE' = desiredSide === 'BULL' ? 'CE' : 'PE';
      const atmLeg = optionType === 'CE' ? atmRow.ce : atmRow.pe;
      const itmRow =
        optionType === 'CE'
          ? chain.find((r) => atmRow.strike - r.strike === 50) ?? null
          : chain.find((r) => r.strike - atmRow.strike === 50) ?? null;
      const itmLeg = itmRow ? (optionType === 'CE' ? itmRow.ce : itmRow.pe) : null;
      // Prefer liquid ITM1 (Δ≈0.62, lower theta bleed) proven stronger across IS & OOS after NSE charges
      const chosen =
        itmLeg && itmLeg.ltp > 0 && itmLeg.bestBid > 0 && itmLeg.bestAsk > 0 && itmLeg.spreadPct <= 1.0
          ? { leg: itmLeg, choice: 'ITM1' as const }
          : atmLeg && atmLeg.ltp > 0 && atmLeg.bestBid > 0 && atmLeg.bestAsk > 0 && atmLeg.spreadPct <= 1.2
            ? { leg: atmLeg, choice: 'ATM' as const }
            : itmLeg && itmLeg.ltp > 0 && itmLeg.bestBid > 0 && itmLeg.bestAsk > 0 && itmLeg.spreadPct <= 1.2
              ? { leg: itmLeg, choice: 'ITM1' as const }
              : null;

      if (!chosen) {
        headline = 'NO TRADE — Wide Option Spread';
        reasonSummary = 'Candidate ITM1/ATM contracts have missing Bid/Ask or spread > 1.2%. Skipping illiquid fill.';
      }

      if (chosen) {
        const leg = chosen.leg;
        const deltaAbs = Math.abs(leg.delta ?? (chosen.choice === 'ITM1' ? 0.6 : 0.5));
        const gammaVal = Math.max(0, leg.gamma ?? 0);
        const signedDelta = optionType === 'CE' ? deltaAbs : -deltaAbs;

        const atr = Math.max(12, atr5m);
        const slBuffer = Math.round(atr * 0.35 * 2) / 2;
        const futSlPrice =
          optionType === 'CE'
            ? roundTo(Math.min(recentSwingLow ?? futPrice - atr, futPrice - atr * 0.7) - slBuffer, 2)
            : roundTo(Math.max(recentSwingHigh ?? futPrice + atr, futPrice + atr * 0.7) + slBuffer, 2);

        const riskPts = Math.max(10, Math.abs(futPrice - futSlPrice));
        if (riskPts > MAX_SL_PTS) {
          slTooWidePts = roundTo(riskPts, 1);
          headline = 'NO TRADE — Stop-Loss Too Wide';
          reasonSummary = `Calculated swing SL is ${slTooWidePts} pts (max ${MAX_SL_PTS} pts). Wait for a tighter pullback.`;
        } else {
          const structT1 = optionType === 'CE' ? nearestResistance : nearestSupport;
          const rawT1Dist = structT1 !== null ? Math.abs(structT1 - futPrice) : 0;
          const futT1Pts = rawT1Dist >= riskPts * 1.5 ? rawT1Dist : riskPts * 1.5;
          const futT2Pts = Math.max(futT1Pts + atr, riskPts * 2.5);

          const futTarget1Price = roundTo(optionType === 'CE' ? futPrice + futT1Pts : futPrice - futT1Pts, 2);
          const futTarget2Price = roundTo(optionType === 'CE' ? futPrice + futT2Pts : futPrice - futT2Pts, 2);

          const rrTarget1 = roundTo(futT1Pts / riskPts, 2);
          const rrTarget2 = roundTo(futT2Pts / riskPts, 2);
          const thetaBe = leg.thetaBePts30m ?? 0;

          if (rrTarget1 >= 1.5 && futT1Pts > thetaBe * 1.5) {
            const entryPrem = leg.bestAsk > 0 ? leg.bestAsk : leg.ltp;
            const entryLow = roundTo(Math.max(0.5, (leg.bestBid > 0 ? leg.bestBid : entryPrem * 0.99)), 2);
            const entryHigh = roundTo(entryPrem, 2);

            const optionSl = estOptionMove(entryPrem, signedDelta, gammaVal, futSlPrice - futPrice);
            const optionTarget1 = estOptionMove(entryPrem, signedDelta, gammaVal, futTarget1Price - futPrice);
            const optionTarget2 = estOptionMove(entryPrem, signedDelta, gammaVal, futTarget2Price - futPrice);

            const lotCostRs = Math.round(entryPrem * leg.lotsize);
            const maxRiskPerLotRs = Math.max(0, Math.round((entryPrem - optionSl) * leg.lotsize));
            const target1ProfitPerLotRs = Math.max(0, Math.round((optionTarget1 - entryPrem) * leg.lotsize));
            const target2ProfitPerLotRs = Math.max(0, Math.round((optionTarget2 - entryPrem) * leg.lotsize));

            const alignedCount = checklist.filter((c) => c.status === 'PASS' && (c.bias === desiredSide || c.bias === 'NEUTRAL')).length;
            const confidenceLabel: 'HIGH' | 'MEDIUM' = Math.max(bullScore, bearScore) >= 6 ? 'HIGH' : 'MEDIUM';

            leg.recommended = true;
            action = optionType === 'CE' ? 'BUY_CE' : 'BUY_PE';
            headline = `${optionType === 'CE' ? 'BUY CE' : 'BUY PE'} · ${leg.symbol}`;
            reasonSummary = `${alignedCount} checks aligned (${desiredSide === 'BULL' ? 'Bull' : 'Bear'} ${roundTo(desiredSide === 'BULL' ? bullScore : bearScore, 1)}/${maxScore}) · SL ${roundTo(riskPts, 1)}pt · R:R ${rrTarget1}:1.`;

            const whyBuy = checklist
              .filter((c) => c.status === 'PASS' && (c.bias === desiredSide || c.bias === 'NEUTRAL'))
              .map((c) => `${c.label}: ${c.value}`);

            const risks: string[] = [];
            if (opposingDiv && activeDivLabel) risks.push(`Opposing 5m divergence: ${activeDivLabel}`);
            if (tickMetrics.gapCount > 0) risks.push(`${tickMetrics.gapCount} live tick gap(s) in session`);
            if (leg.spreadPct > 0.8) risks.push(`Wide option spread (${leg.spreadPct}%) — use limit orders`);
            if (dteDays !== null && dteDays <= 1) risks.push('Near-expiry gamma/theta sensitivity — manage fast');
            if (risks.length === 0) risks.push('Exit immediately if NIFTY futures breaches SL level');

            plan = {
              action,
              confidenceLabel,
              alignedCount,
              totalChecks: checklist.length,
              contractSymbol: leg.symbol,
              contractToken: leg.token,
              strike: leg.strike,
              optionType,
              strikeChoice: chosen.choice,
              expiry: leg.expiry,
              lotsize: leg.lotsize,
              futTriggerPrice: roundTo(futPrice, 2),
              futSlPrice,
              futTarget1Price,
              futTarget2Price,
              futTarget1Label: rawT1Dist >= riskPts * 1.5 ? 'Nearest VP/nPOC' : '1.5R Extension',
              futTarget2Label: '2.5R Extension',
              futTrailRule: `At T1 (${futTarget1Price}), move SL to breakeven (${roundTo(futPrice, 2)}). Hold remaining runner to T2 (${futTarget2Price}) or 15:15 EOD.`,
              optionEntryLow: entryLow,
              optionEntryHigh: entryHigh,
              optionLtp: leg.ltp,
              optionSl,
              optionTarget1,
              optionTarget2,
              optionTslRule: `Book 50% at T1 (₹${optionTarget1}), move SL to breakeven (${roundTo(futPrice, 2)} / ₹${entryPrem}). Let runner breathe to T2 (₹${optionTarget2}).`,
              optionExitRule: `Exit full if NIFTY closes beyond ${futSlPrice} OR option hits ₹${optionSl}. Hard exit at 15:15 IST.`,
              lotCostRs,
              maxRiskPerLotRs,
              target1ProfitPerLotRs,
              target2ProfitPerLotRs,
              rrTarget1,
              rrTarget2,
              delta: leg.delta,
              gamma: leg.gamma,
              theta: leg.theta,
              iv: leg.iv,
              thetaBePts30m: leg.thetaBePts30m,
              spreadPct: leg.spreadPct,
              whyBuy,
              risks,
            };
          } else {
            headline = 'NO TRADE — Insufficient R:R vs Theta';
            reasonSummary = `Target distance (${roundTo(futT1Pts, 1)} pts) does not cleanly clear 1.5R and 30m theta break-even (${thetaBe} pts).`;
          }
        }
      }
    }

    checklist.push({
      id: 'rr_theta',
      label: `Max SL ≤ ${MAX_SL_PTS}pt, R:R & Theta`,
      status: plan ? 'PASS' : slTooWidePts !== null || (isLive && desiredSide) ? 'FAIL' : 'WAIT',
      bias: plan ? (plan.action === 'BUY_CE' ? 'BULL' : 'BEAR') : 'NEUTRAL',
      value: plan
        ? `${plan.rrTarget1}:1 · BE ${plan.thetaBePts30m ?? '—'}pt/30m`
        : slTooWidePts !== null
          ? `SL ${slTooWidePts}pt (> ${MAX_SL_PTS}pt)`
          : atmRow?.ce?.thetaBePts30m
            ? `ATM BE ${atmRow.ce.thetaBePts30m}pt/30m`
            : '—',
      detail: plan
        ? `Risk ₹${plan.maxRiskPerLotRs.toLocaleString('en-IN')}/lot vs T1 ₹${plan.target1ProfitPerLotRs.toLocaleString('en-IN')}/lot.`
        : `Requires SL ≤ ${MAX_SL_PTS} pts, ≥ 1.5R room, and target > 1.5× theta break-even.`,
    });

    const snapshot: OptionEdgeSnapshot = {
      updatedAtIso: now.toISOString(),
      updatedIst: ist.istTime,
      istDay: ist.istDay,
      marketPhase,
      timeRegime: timeRegime.regime,
      timeRegimeLabel: timeRegime.label,
      dataSourceNote: isLive
        ? 'Live Angel One Quotes + Greeks + SnapQuote Mode 3 + VP/CVD'
        : 'Market closed — real last-session Quotes/Greeks + VP/CVD (no simulated signals)',
      loading: false,
      lastError,
      action,
      headline,
      reasonSummary,
      bullScore: roundTo(bullScore, 1),
      bearScore: roundTo(bearScore, 1),
      maxScore,
      plan,
      spot: {
        price: spotPrice,
        prevClose: spotPrevClose,
        changePts: spotChangePts,
        changePct: spotChangePct,
      },
      futures: {
        symbol: futInst?.symbol ?? null,
        price: futPrice !== null ? roundTo(futPrice, 2) : null,
        prevClose: futPrevClose !== null ? roundTo(futPrevClose, 2) : null,
        basisPts,
        basisPct,
        basisOpenPts,
        basisChangePts,
        oi: futOi,
        oiOpen: futOiOpen,
        oiChange: futOiChange,
        oiChangePct: futOiChangePct,
        oiChange15m: futOiChange15m,
        positioning,
        positioningLabel,
      },
      optionsSummary: {
        expiry: optWindow.expiry,
        dteDays,
        atmStrike: optWindow.atmStrike,
        atmStraddleRs,
        expectedMovePct,
        expectedMovePts,
        atmIv,
        ivTrend,
        atmThetaPerHour,
        pcrOi,
        totalCeOi,
        totalPeOi,
        totalCeOiChange: hasCeBase ? totalCeOiChg : null,
        totalPeOiChange: hasPeBase ? totalPeOiChg : null,
        totalCeOiChange15m,
        totalPeOiChange15m,
        writerTrap,
        writerTrapLabel,
      },
      orderFlow: {
        cvd15mDeltaLots,
        cvdSessionCloseLots,
        orb15High,
        orb15Low,
        orb30High,
        orb30Low,
        activeDivLabel,
        activeDivSide,
        tickHasData: tickMetrics.hasData,
        tickQuotePct: tickMetrics.quotePct,
        tickGapCount: tickMetrics.gapCount,
        tickDelta15mLots: tickMetrics.hasData ? tickMetrics.delta15mLots : null,
        depthImbalancePct: tickMetrics.depthImbalancePct,
        totalBidQty: tickMetrics.totalBidQty,
        totalAskQty: tickMetrics.totalAskQty,
        vpLocation,
        nearestSupport,
        nearestResistance,
        cPoc,
        cVah,
        cVal,
        pdVah,
        pdPoc,
        pdVal,
      },
      volatility: {
        atr5m,
        atrMedian5m,
        compressionRatio,
        regime: volRegime,
      },
      checklist,
      chain,
    };

    this.lastSnapshot = snapshot;
    this.emit('update', snapshot);
    return snapshot;
  }
}

export const optionEdgeEngine = new OptionEdgeEngine();
