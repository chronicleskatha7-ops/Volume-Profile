import fs from 'node:fs';
import path from 'node:path';
import type { CandleBar } from './angelClient.ts';
import { computeVolumeProfile } from './volumeProfile.ts';
import { computeSessionCvd, type CvdAggregatedBar } from '../src/lib/cvd.ts';
import { cvdDivergenceEngine } from './cvdDivergenceEngine.ts';
import type {
  PaperExitReason,
  PaperReplayResponse,
  PaperSide,
  PaperStateResponse,
  PaperSummary,
  PaperTrade,
  PaperVpLevelSnapshot,
  PaperWatchRow,
} from '../src/types.ts';

const STORE_DIR = path.resolve(process.cwd(), 'data', 'store');
const STATE_FILE = path.resolve(STORE_DIR, 'paper-trading.json');
const RADAR_SESSIONS_FILE = path.resolve(STORE_DIR, 'radar-sessions.json');
const CONTRACT_FILE_RE = /^[A-Z]+_\d+\.json$/;

const SESSION_OPEN_HHMM = '09:15';
const SESSION_CLOSE_HHMM = '15:45';
const ENTRY_START_HHMM = '09:20';
const ENTRY_CUTOFF_HHMM = '14:30';
const EOD_SQUAREOFF_HHMM = '15:15';
const RVOL_MIN = 1.5;
const MIN_SLOT_SAMPLES = 5;
const RISK_BUDGET_RS = 10_000;
const RR_TARGET_1 = 1.5;
const RR_TARGET_2 = 3.0;
const MIN_RISK_PCT = 0.0005; // 0.05%
const MAX_RISK_PCT = 0.04; // 4.0%
const EVAL_INTERVAL_MS = 2_500;
const MAX_HISTORY_TRADES = 200;

interface BaselineContract {
  exch_seg: string;
  token: string;
  symbol: string;
  name: string;
  expiry: string;
  tickSize: number;
  lotsize: number;
  mtimeMs: number;
  prev1: PaperVpLevelSnapshot | null; // D-1
  prev2: PaperVpLevelSnapshot | null; // D-2
  prev1Replay: PaperVpLevelSnapshot | null; // D-2 when replaying latest session
  prev2Replay: PaperVpLevelSnapshot | null; // D-3 when replaying latest session
  slotAvgVol5m: Record<number, number>; // bucketStartMin -> avg volume lots across prior sessions
  slotSamples5m: Record<number, number>;
  latestDate: string;
  latestBars1m: CandleBar[];
}

interface PersistedPaperFile {
  version: 1;
  enabled: boolean;
  dayDate: string;
  openTrades: PaperTrade[];
  closedTrades: PaperTrade[];
  historyTrades: PaperTrade[];
  enteredTokensByDay: Record<string, string[]>;
  updatedAtIso: string;
}

function getIstParts(now = new Date()): {
  istDay: string;
  hhmm: string;
  hhmmss: string;
  minuteOfDay: number;
  marketOpen: boolean;
} {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hour12: false,
  }).formatToParts(now);

  const map: Record<string, string> = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }
  const hour = Number(map.hour === '24' ? '0' : map.hour);
  const minute = Number(map.minute);
  const minuteOfDay = hour * 60 + minute;
  const weekday = map.weekday || '';
  const isWeekday = weekday !== 'Sat' && weekday !== 'Sun';
  const marketOpen = isWeekday && minuteOfDay >= 9 * 60 + 15 && minuteOfDay <= 15 * 60 + 44;

  return {
    istDay: `${map.year}-${map.month}-${map.day}`,
    hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    hhmmss: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${map.second}`,
    minuteOfDay,
    marketOpen,
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function fmtRs(n: number): string {
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function deriveBaseName(symbol: string): string {
  const match = /^([A-Z0-9&-]+?)\d{2}[A-Z]{3}\d{2}FUT$/i.exec(symbol);
  return match ? match[1].toUpperCase() : symbol.toUpperCase();
}

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function computeSummary(openTrades: PaperTrade[], closedTrades: PaperTrade[]): PaperSummary {
  let realizedPnlRs = 0;
  let realizedR = 0;
  let wins = 0;
  let losses = 0;
  for (const t of closedTrades) {
    const pnl = t.realizedPnlRs ?? 0;
    realizedPnlRs += pnl;
    realizedR += t.realizedR ?? 0;
    if (pnl > 0) wins++;
    else if (pnl < 0) losses++;
  }

  let unrealizedPnlRs = 0;
  let unrealizedR = 0;
  let t1TrailingCount = 0;
  for (const t of openTrades) {
    unrealizedPnlRs += t.unrealizedPnlRs;
    unrealizedR += t.unrealizedR;
    if (t.phase === 'T1_HIT_TRAILING') t1TrailingCount++;
  }

  const closedCount = closedTrades.length;
  return {
    totalTrades: openTrades.length + closedCount,
    openCount: openTrades.length,
    t1TrailingCount,
    closedCount,
    wins,
    losses,
    winRatePct: closedCount > 0 ? round2((wins / closedCount) * 100) : 0,
    realizedPnlRs: round2(realizedPnlRs),
    unrealizedPnlRs: round2(unrealizedPnlRs),
    netPnlRs: round2(realizedPnlRs + unrealizedPnlRs),
    netR: round2(realizedR + unrealizedR),
  };
}

function computeDevelopingVp(bars1m: CandleBar[], tickSize: number, date: string): PaperVpLevelSnapshot | null {
  if (bars1m.length === 0) return null;
  try {
    const res = computeVolumeProfile(bars1m, {
      rowsLayout: 'number_of_rows',
      rowSize: 500,
      valueAreaPct: 70,
      vaExpansion: 'two_row',
      pocTieBreak: 'center',
      tickSize: tickSize > 0 ? tickSize : 0.05,
      snapToTick: true,
    });
    return {
      date,
      poc: res.summary.poc,
      vah: res.summary.vah,
      val: res.summary.val,
    };
  } catch {
    return null;
  }
}

function checkVpBias(
  curr: PaperVpLevelSnapshot,
  prev1: PaperVpLevelSnapshot,
  prev2: PaperVpLevelSnapshot,
): { bull: boolean; bear: boolean } {
  // Balanced rule: current developing POC & VAH strictly above BOTH prev1 & prev2 (reverse for Bearish)
  const bull = curr.poc > prev1.poc && curr.vah > prev1.vah && curr.poc > prev2.poc && curr.vah > prev2.vah;
  const bear = curr.poc < prev1.poc && curr.val < prev1.val && curr.poc < prev2.poc && curr.val < prev2.val;
  return { bull, bear };
}

function aggregate5mSlotVolumes(bars1m: CandleBar[]): Map<number, number> {
  const byBucket = new Map<number, number>();
  const openMin = 9 * 60 + 15;
  for (const b of bars1m) {
    if (!b || !b.timeIst || b.timeIst < SESSION_OPEN_HHMM || b.timeIst > SESSION_CLOSE_HHMM) continue;
    const min = parseMinutes(b.timeIst);
    const offset = Math.max(0, min - openMin);
    const bucket = openMin + Math.floor(offset / 5) * 5;
    byBucket.set(bucket, (byBucket.get(bucket) ?? 0) + (Number(b.volume) || 0));
  }
  return byBucket;
}

class PaperTradingEngine {
  private baselines = new Map<string, BaselineContract>();
  private enabled = true;
  private dayDate = '';
  private openTrades: PaperTrade[] = [];
  private closedTrades: PaperTrade[] = [];
  private historyTrades: PaperTrade[] = [];
  private enteredTokensByDay = new Map<string, Set<string>>();
  private watchlist: PaperWatchRow[] = [];
  private lastDiskScanMs = 0;
  private lastEvalIst: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private replayMemo: { key: string; result: PaperReplayResponse } | null = null;
  private evalMemoByToken = new Map<string, { barKey: string; watch: PaperWatchRow | null }>();
  private started = false;

  start(): void {
    if (this.started) return;
    this.started = true;
    this.loadPersisted();
    this.dayDate = getIstParts().istDay;

    // Warm baselines shortly after boot so server listen is instant
    setTimeout(() => {
      try {
        this.syncBaselines(true);
        this.evaluateOnce();
      } catch (err) {
        console.warn('[paperEngine] warm failed:', err instanceof Error ? err.message : err);
      }
    }, 900);

    this.timer = setInterval(() => {
      try {
        this.evaluateOnce();
      } catch (err) {
        console.warn('[paperEngine] tick eval failed:', err instanceof Error ? err.message : err);
      }
    }, EVAL_INTERVAL_MS);
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.persist();
  }

  private loadPersisted(): void {
    try {
      if (!fs.existsSync(STATE_FILE)) return;
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as Partial<PersistedPaperFile>;
      if (!raw || raw.version !== 1) return;
      this.enabled = raw.enabled !== false;
      this.dayDate = typeof raw.dayDate === 'string' ? raw.dayDate : getIstParts().istDay;
      this.openTrades = Array.isArray(raw.openTrades) ? raw.openTrades : [];
      this.closedTrades = Array.isArray(raw.closedTrades) ? raw.closedTrades : [];
      this.historyTrades = Array.isArray(raw.historyTrades) ? raw.historyTrades : [];
      if (raw.enteredTokensByDay && typeof raw.enteredTokensByDay === 'object') {
        for (const [day, list] of Object.entries(raw.enteredTokensByDay)) {
          if (Array.isArray(list)) {
            this.enteredTokensByDay.set(day, new Set(list.map(String)));
          }
        }
      }
    } catch {
      // start clean if corrupted
    }
  }

  private persist(): void {
    try {
      if (!fs.existsSync(STORE_DIR)) fs.mkdirSync(STORE_DIR, { recursive: true });
      const enteredObj: Record<string, string[]> = {};
      const recentDays = Array.from(this.enteredTokensByDay.keys()).sort().slice(-10);
      for (const day of recentDays) {
        enteredObj[day] = Array.from(this.enteredTokensByDay.get(day) ?? []);
      }
      const payload: PersistedPaperFile = {
        version: 1,
        enabled: this.enabled,
        dayDate: this.dayDate,
        openTrades: this.openTrades,
        closedTrades: this.closedTrades,
        historyTrades: this.historyTrades.slice(-MAX_HISTORY_TRADES),
        enteredTokensByDay: enteredObj,
        updatedAtIso: new Date().toISOString(),
      };
      const tmp = `${STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, STATE_FILE);
    } catch (err) {
      console.warn('[paperEngine] persist failed:', err instanceof Error ? err.message : err);
    }
  }

  private syncBaselines(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastDiskScanMs < 60_000 && this.baselines.size > 0) return;
    this.lastDiskScanMs = now;
    if (!fs.existsSync(STORE_DIR)) return;

    const istDay = getIstParts().istDay;
    const files = fs.readdirSync(STORE_DIR).filter((f) => CONTRACT_FILE_RE.test(f));

    // Load compact 32-session VP history (date, poc, vah, val) for all 220 futures from radar-sessions.json
    const radarSessionsByToken = new Map<string, PaperVpLevelSnapshot[]>();
    try {
      if (fs.existsSync(RADAR_SESSIONS_FILE)) {
        const rsRaw = JSON.parse(fs.readFileSync(RADAR_SESSIONS_FILE, 'utf8')) as {
          byToken?: Record<string, { sessions?: Array<{ date: string; poc: number; vah: number; val: number }> }>;
        };
        if (rsRaw?.byToken && typeof rsRaw.byToken === 'object') {
          for (const [tok, entry] of Object.entries(rsRaw.byToken)) {
            if (!Array.isArray(entry?.sessions)) continue;
            const list = entry.sessions
              .filter((s) => s && typeof s.date === 'string' && typeof s.poc === 'number' && typeof s.vah === 'number' && typeof s.val === 'number')
              .map((s) => ({ date: s.date, poc: s.poc, vah: s.vah, val: s.val }))
              .sort((a, b) => a.date.localeCompare(b.date));
            if (list.length > 0) radarSessionsByToken.set(String(tok), list);
          }
        }
      }
    } catch {
      // fall back to NFO_*.json summaries only
    }

    for (const file of files) {
      const fullPath = path.join(STORE_DIR, file);
      if (!fullPath.startsWith(STORE_DIR + path.sep)) continue;
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(fullPath).mtimeMs;
      } catch {
        continue;
      }

      const tokenMatch = /_(\d+)\.json$/.exec(file);
      const tokenKey = tokenMatch ? tokenMatch[1] : '';
      const existing = tokenKey ? this.baselines.get(tokenKey) : undefined;
      if (existing && existing.mtimeMs === mtimeMs) continue;

      try {
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as {
          contract?: { exch_seg?: string; token?: string; symbol?: string; tickSize?: number; lotsize?: number; expiry?: string };
          sessions?: Record<
            string,
            {
              date?: string;
              bars?: CandleBar[];
              summary?: { poc?: number; vah?: number; val?: number };
            }
          >;
        };
        const c = parsed?.contract;
        const sessions = parsed?.sessions;
        if (!c?.token || !c?.symbol || !sessions || typeof sessions !== 'object') continue;

        const dates = Object.keys(sessions)
          .filter((d) => Array.isArray(sessions[d]?.bars) && sessions[d].bars!.length > 0 && sessions[d].summary)
          .sort((a, b) => a.localeCompare(b));
        if (dates.length === 0) continue;

        const latestDate = dates[dates.length - 1];
        const latestBars1m = sessions[latestDate].bars!.filter(
          (b) => b && b.timeIst >= SESSION_OPEN_HHMM && b.timeIst <= SESSION_CLOSE_HHMM,
        );
        if (latestBars1m.length === 0) continue;

        // Merge daily VP summaries from NFO_*.json and radar-sessions.json so ALL 220 stocks have D-1 & D-2
        const vpByDate = new Map<string, PaperVpLevelSnapshot>();
        const rsList = radarSessionsByToken.get(String(c.token)) ?? [];
        for (const s of rsList) {
          vpByDate.set(s.date, s);
        }
        for (const d of dates) {
          const s = sessions[d]?.summary;
          if (s && typeof s.poc === 'number' && typeof s.vah === 'number' && typeof s.val === 'number') {
            vpByDate.set(d, { date: d, poc: s.poc, vah: s.vah, val: s.val });
          }
        }
        const allVpDates = Array.from(vpByDate.keys()).sort((a, b) => a.localeCompare(b));

        // Prior sessions strictly before today (for live trading D-1, D-2)
        const priorDates = allVpDates.filter((d) => d < istDay);
        const prev1 = priorDates.length >= 1 ? vpByDate.get(priorDates[priorDates.length - 1]) ?? null : null;
        const prev2 = priorDates.length >= 2 ? vpByDate.get(priorDates[priorDates.length - 2]) ?? null : null;

        // Prior sessions strictly before latestDate (for accurate off-hours replay of latestDate)
        const replayPriorDates = allVpDates.filter((d) => d < latestDate);
        const prev1Replay = replayPriorDates.length >= 1 ? vpByDate.get(replayPriorDates[replayPriorDates.length - 1]) ?? null : null;
        const prev2Replay = replayPriorDates.length >= 2 ? vpByDate.get(replayPriorDates[replayPriorDates.length - 2]) ?? null : null;

        // Build per-5m-slot average volume across up to 30 prior sessions that have full 1m bars cached
        const volSums: Record<number, number> = {};
        const volCounts: Record<number, number> = {};
        const avgSourceDates = dates.filter((d) => d < latestDate).slice(-30);
        for (const d of avgSourceDates) {
          const bars = sessions[d]?.bars;
          if (!bars || bars.length === 0) continue;
          const map = aggregate5mSlotVolumes(bars);
          for (const [bucket, vol] of map.entries()) {
            if (vol <= 0) continue;
            volSums[bucket] = (volSums[bucket] ?? 0) + vol;
            volCounts[bucket] = (volCounts[bucket] ?? 0) + 1;
          }
        }
        const slotAvgVol5m: Record<number, number> = {};
        for (const [bucketStr, sum] of Object.entries(volSums)) {
          const bucket = Number(bucketStr);
          const cnt = volCounts[bucket] ?? 0;
          if (cnt > 0) slotAvgVol5m[bucket] = sum / cnt;
        }

        this.baselines.set(String(c.token), {
          exch_seg: String(c.exch_seg || 'NFO').toUpperCase(),
          token: String(c.token),
          symbol: String(c.symbol),
          name: deriveBaseName(String(c.symbol)),
          expiry: String(c.expiry || ''),
          tickSize: Number(c.tickSize || 0.05),
          lotsize: Math.max(1, Number(c.lotsize || 1)),
          mtimeMs,
          prev1,
          prev2,
          prev1Replay,
          prev2Replay,
          slotAvgVol5m,
          slotSamples5m: volCounts,
          latestDate,
          latestBars1m,
        });
      } catch {
        // skip unreadable file
      }
    }
    this.replayMemo = null;
  }

  private getOrCreateEnteredSet(day: string): Set<string> {
    let s = this.enteredTokensByDay.get(day);
    if (!s) {
      s = new Set<string>();
      this.enteredTokensByDay.set(day, s);
    }
    return s;
  }

  private updateTradeWithTick(
    t: PaperTrade,
    price: number,
    barHigh: number,
    barLow: number,
    timeIst: string,
    isEod: boolean,
  ): boolean {
    t.lastPrice = round2(price);
    const dir = t.side === 'BUY' ? 1 : -1;
    const rawDiff = (price - t.entryPrice) * dir;
    t.unrealizedPnlRs = round2(rawDiff * t.qty);
    t.unrealizedR = round2(rawDiff / Math.max(0.0001, t.riskPerShare));

    let exitPrice: number | null = null;
    let exitReason: PaperExitReason | null = null;

    if (t.side === 'BUY') {
      if (t.phase === 'INITIAL') {
        // Conservative sequencing: check SL before T1 if both touched in same bar
        if (barLow <= t.currentSl) {
          exitPrice = t.currentSl;
          exitReason = 'INITIAL_SL';
        } else if (barHigh >= t.target1) {
          t.phase = 'T1_HIT_TRAILING';
          t.currentSl = t.target1;
          t.t1HitTimeIst = timeIst;
          if (barHigh >= t.target2) {
            exitPrice = t.target2;
            exitReason = 'TARGET_2';
          }
        }
      } else if (t.phase === 'T1_HIT_TRAILING') {
        if (barHigh >= t.target2) {
          exitPrice = t.target2;
          exitReason = 'TARGET_2';
        } else if (barLow <= t.currentSl) {
          exitPrice = t.currentSl;
          exitReason = 'TRAIL_SL_AT_T1';
        }
      }
    } else {
      if (t.phase === 'INITIAL') {
        if (barHigh >= t.currentSl) {
          exitPrice = t.currentSl;
          exitReason = 'INITIAL_SL';
        } else if (barLow <= t.target1) {
          t.phase = 'T1_HIT_TRAILING';
          t.currentSl = t.target1;
          t.t1HitTimeIst = timeIst;
          if (barLow <= t.target2) {
            exitPrice = t.target2;
            exitReason = 'TARGET_2';
          }
        }
      } else if (t.phase === 'T1_HIT_TRAILING') {
        if (barLow <= t.target2) {
          exitPrice = t.target2;
          exitReason = 'TARGET_2';
        } else if (barHigh >= t.currentSl) {
          exitPrice = t.currentSl;
          exitReason = 'TRAIL_SL_AT_T1';
        }
      }
    }

    if (exitPrice === null && isEod) {
      exitPrice = price;
      exitReason = 'EOD_SQUAREOFF';
    }

    if (exitPrice !== null && exitReason !== null) {
      const realizedDiff = (exitPrice - t.entryPrice) * dir;
      t.status = 'CLOSED';
      t.phase = 'CLOSED';
      t.exitTimeIst = timeIst;
      t.exitPrice = round2(exitPrice);
      t.exitReason = exitReason;
      t.realizedPnlRs = round2(realizedDiff * t.qty);
      t.realizedR = round2(realizedDiff / Math.max(0.0001, t.riskPerShare));
      t.unrealizedPnlRs = 0;
      t.unrealizedR = 0;
      t.lastPrice = round2(exitPrice);
      return true;
    }

    return false;
  }

  private buildTradeFromSignal(params: {
    base: BaselineContract;
    dayDate: string;
    side: PaperSide;
    bar: CvdAggregatedBar;
    openBar: CvdAggregatedBar;
    rvol: number;
    rvolSource: 'SLOT_30D' | 'TODAY_AVG';
    slotAvg: number;
    priorCvdExt: number;
    vpToday: PaperVpLevelSnapshot;
    vpPrev1: PaperVpLevelSnapshot;
    vpPrev2: PaperVpLevelSnapshot;
    openedTimeIst: string;
    simulated?: boolean;
  }): PaperTrade | null {
    const { base, dayDate, side, bar, openBar, rvol, rvolSource, slotAvg, priorCvdExt, vpToday, vpPrev1, vpPrev2, openedTimeIst, simulated } = params;
    const entryPrice = bar.close;
    const initialSl = side === 'BUY' ? bar.low : bar.high;
    const riskPerShare = side === 'BUY' ? entryPrice - initialSl : initialSl - entryPrice;
    if (entryPrice <= 0 || riskPerShare <= 0) return null;
    const riskPct = riskPerShare / entryPrice;
    if (riskPct < MIN_RISK_PCT || riskPct > MAX_RISK_PCT) return null;

    const dir = side === 'BUY' ? 1 : -1;
    const target1 = entryPrice + dir * RR_TARGET_1 * riskPerShare;
    const target2 = entryPrice + dir * RR_TARGET_2 * riskPerShare;
    const qty = Math.max(1, Math.floor(RISK_BUDGET_RS / riskPerShare));

    return {
      id: `${dayDate}:${base.token}:${side}:${bar.timeIst}`,
      dayDate,
      exch_seg: base.exch_seg,
      token: base.token,
      symbol: base.symbol,
      name: base.name,
      expiry: base.expiry,
      side,
      status: 'OPEN',
      phase: 'INITIAL',
      openedTimeIst,
      openedBarTimeIst: bar.timeIst,
      entryPrice: round2(entryPrice),
      initialSl: round2(initialSl),
      currentSl: round2(initialSl),
      target1: round2(target1),
      target2: round2(target2),
      riskPerShare: round2(riskPerShare),
      riskBudgetRs: RISK_BUDGET_RS,
      qty,
      opening920High: round2(openBar.high),
      opening920Low: round2(openBar.low),
      rvol5m: round2(rvol),
      rvolSource,
      slotAvgVolLots: Math.round(slotAvg),
      barVolLots: Math.round(bar.volumeLots),
      cvdAtEntry: Math.round(bar.cvdClose),
      cvdPriorExtreme: Math.round(priorCvdExt),
      cvdBarDelta: Math.round(bar.cvdDelta),
      vpToday,
      vpPrev1,
      vpPrev2,
      lastPrice: round2(entryPrice),
      unrealizedPnlRs: 0,
      unrealizedR: 0,
      t1HitTimeIst: null,
      exitTimeIst: null,
      exitPrice: null,
      exitReason: null,
      realizedPnlRs: null,
      realizedR: null,
      simulated,
    };
  }

  private evaluateOnce(): void {
    this.syncBaselines(false);
    const ist = getIstParts();

    // Daily rollover: archive prior day's closed trades into history, clear fresh day buckets
    if (this.dayDate && this.dayDate !== ist.istDay) {
      if (this.openTrades.length > 0) {
        const stillOpen: PaperTrade[] = [];
        for (const t of this.openTrades) {
          this.updateTradeWithTick(t, t.lastPrice, t.lastPrice, t.lastPrice, '15:15:00', true);
          this.closedTrades.push(t);
          this.historyTrades.push(t);
        }
        this.openTrades = stillOpen;
      }
      if (this.closedTrades.length > 0) {
        for (const t of this.closedTrades) {
          if (!this.historyTrades.some((h) => h.id === t.id)) {
            this.historyTrades.push(t);
          }
        }
      }
      this.closedTrades = [];
      this.evalMemoByToken.clear();
      this.dayDate = ist.istDay;
      this.persist();
    }

    this.lastEvalIst = ist.hhmmss;
    const isEod = ist.hhmm >= EOD_SQUAREOFF_HHMM;
    let mutated = false;

    // 1. Update all currently OPEN trades continuously from live LTP ticks
    if (this.openTrades.length > 0) {
      const remainingOpen: PaperTrade[] = [];
      for (const t of this.openTrades) {
        const live = cvdDivergenceEngine.getLiveSessionBars(t.token, ist.istDay);
        const price = live ? live.ltp : t.lastPrice;
        const lastBar = live && live.bars1m.length > 0 ? live.bars1m[live.bars1m.length - 1] : null;
        const barHigh = lastBar ? Math.max(price, lastBar.high) : price;
        const barLow = lastBar ? Math.min(price, lastBar.low) : price;
        const closed = this.updateTradeWithTick(t, price, barHigh, barLow, ist.hhmmss, isEod);
        if (closed) {
          this.closedTrades.unshift(t);
          this.historyTrades.unshift(t);
          mutated = true;
        } else {
          remainingOpen.push(t);
        }
      }
      this.openTrades = remainingOpen;
    }

    // 2. Scan all 220 futures for 3-condition alignment & live readiness watchlist
    const canOpenNew = this.enabled && ist.marketOpen && ist.hhmm >= ENTRY_START_HHMM && ist.hhmm <= ENTRY_CUTOFF_HHMM;
    const enteredToday = this.getOrCreateEnteredSet(ist.istDay);
    const nextWatch: PaperWatchRow[] = [];

    for (const base of this.baselines.values()) {
      const live = cvdDivergenceEngine.getLiveSessionBars(base.token, ist.istDay);
      if (!live || live.bars1m.length < 2 || !base.prev1 || !base.prev2) continue;

      const cvdRes = computeSessionCvd({
        bars1m: live.bars1m,
        lotsize: base.lotsize,
        timeframe: 5,
        unit: 'lots',
        polarity: 'close_prev',
      });
      const bars5m = cvdRes.bars;
      if (bars5m.length < 2) continue;

      const openBar = bars5m[0];
      if (openBar.timeIst !== '09:15') continue;

      // Latest FULLY CLOSED 5m bar (exclude current forming bar during live hours)
      const closedIdx = ist.marketOpen ? bars5m.length - 2 : bars5m.length - 1;
      if (closedIdx < 1) continue;
      const bar = bars5m[closedIdx];
      if (bar.timeIst < ENTRY_START_HHMM) continue;

      const barKey = `${ist.istDay}:${bar.timeIst}:${bar.barCount}:${bar.close}`;
      const memo = this.evalMemoByToken.get(base.token);
      if (memo && memo.barKey === barKey) {
        if (memo.watch) {
          nextWatch.push({
            ...memo.watch,
            spotPrice: round2(live.ltp),
            hasTradeToday: enteredToday.has(base.token),
          });
        }
        continue;
      }

      const bars1mUpToClosed = live.bars1m.filter((b) => b.timeIst <= bar.lastMinuteIst);
      const vpToday = computeDevelopingVp(bars1mUpToClosed, base.tickSize, ist.istDay);
      if (!vpToday) {
        this.evalMemoByToken.set(base.token, { barKey, watch: null });
        continue;
      }

      const vpBias = checkVpBias(vpToday, base.prev1, base.prev2);

      // Compute prior session CVD extremes before `closedIdx`
      let priorMaxCvd = -Infinity;
      let priorMinCvd = Infinity;
      for (let i = 0; i < closedIdx; i++) {
        if (bars5m[i].cvdHigh > priorMaxCvd) priorMaxCvd = bars5m[i].cvdHigh;
        if (bars5m[i].cvdLow < priorMinCvd) priorMinCvd = bars5m[i].cvdLow;
      }

      let slotAvg = base.slotAvgVol5m[bar.bucketStartMin] ?? 0;
      const slotSamples = base.slotSamples5m[bar.bucketStartMin] ?? 0;
      let rvolSource: 'SLOT_30D' | 'TODAY_AVG' = 'SLOT_30D';
      let rvol: number | null = null;
      if (slotAvg > 0 && slotSamples >= MIN_SLOT_SAMPLES) {
        rvol = bar.volumeLots / slotAvg;
      } else if (closedIdx >= 3) {
        // Honest fallback while 30d 1m candle backfill completes: compare against today's prior bars excl. 09:15 open
        let sum = 0;
        let cnt = 0;
        for (let m = 1; m < closedIdx; m++) {
          if (bars5m[m].volumeLots > 0) {
            sum += bars5m[m].volumeLots;
            cnt++;
          }
        }
        if (cnt >= 2) {
          slotAvg = sum / cnt;
          rvol = bar.volumeLots / slotAvg;
          rvolSource = 'TODAY_AVG';
        }
      }
      const rvolOk = rvol !== null && rvol >= RVOL_MIN;

      // Determine candidate side from bias or breakout
      const bullBreak = bar.close > openBar.high;
      const bearBreak = bar.close < openBar.low;
      const bullCvd = bar.cvdClose > priorMaxCvd && bar.cvdDelta > 0;
      const bearCvd = bar.cvdClose < priorMinCvd && bar.cvdDelta < 0;

      const bullScore = (vpBias.bull ? 1 : 0) + (bullBreak ? 1 : 0) + (rvolOk ? 1 : 0) + (bullCvd ? 1 : 0);
      const bearScore = (vpBias.bear ? 1 : 0) + (bearBreak ? 1 : 0) + (rvolOk ? 1 : 0) + (bearCvd ? 1 : 0);

      let side: PaperSide | null = null;
      let vpOk = false;
      let breakOk = false;
      let cvdOk = false;
      let score = 0;
      if (bullScore >= bearScore && bullScore > 0) {
        side = 'BUY';
        vpOk = vpBias.bull;
        breakOk = bullBreak;
        cvdOk = bullCvd;
        score = bullScore;
      } else if (bearScore > 0) {
        side = 'SELL';
        vpOk = vpBias.bear;
        breakOk = bearBreak;
        cvdOk = bearCvd;
        score = bearScore;
      }

      const allAligned = side !== null && vpOk && breakOk && rvolOk && cvdOk;
      let watchItem: PaperWatchRow | null = null;
      if (score >= 2) {
        const missing: string[] = [];
        if (!vpOk) missing.push('VP bias');
        if (!breakOk) missing.push('9:20 close');
        if (!rvolOk) missing.push(`RVOL≥${RVOL_MIN}×`);
        if (!cvdOk) missing.push('New CVD ext');
        watchItem = {
          exch_seg: base.exch_seg,
          token: base.token,
          symbol: base.symbol,
          name: base.name,
          bias: side,
          score,
          vpAligned: vpOk,
          breakoutAligned: breakOk,
          rvolAligned: rvolOk,
          cvdAligned: cvdOk,
          rvol5m: rvol !== null ? round2(rvol) : null,
          spotPrice: round2(live.ltp),
          opening920High: round2(openBar.high),
          opening920Low: round2(openBar.low),
          lastBarTimeIst: bar.timeIst,
          cvdClose: Math.round(bar.cvdClose),
          reason: allAligned ? 'All 3 rules aligned' : `Waiting: ${missing.join(', ')}`,
          hasTradeToday: enteredToday.has(base.token),
        };
        nextWatch.push(watchItem);
      }
      this.evalMemoByToken.set(base.token, { barKey, watch: watchItem });

      if (canOpenNew && allAligned && side && !enteredToday.has(base.token)) {
        const priorExt = side === 'BUY' ? priorMaxCvd : priorMinCvd;
        const trade = this.buildTradeFromSignal({
          base,
          dayDate: ist.istDay,
          side,
          bar,
          openBar,
          rvol: rvol ?? 0,
          rvolSource,
          slotAvg,
          priorCvdExt: priorExt,
          vpToday,
          vpPrev1: base.prev1,
          vpPrev2: base.prev2,
          openedTimeIst: ist.hhmmss,
        });
        if (trade) {
          enteredToday.add(base.token);
          this.openTrades.unshift(trade);
          mutated = true;
        }
      }
    }

    nextWatch.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (b.rvol5m ?? 0) - (a.rvol5m ?? 0);
    });
    this.watchlist = nextWatch.slice(0, 60);

    if (mutated) {
      this.persist();
    }
  }

  /**
   * Simulates the exact 3-rule strategy bar-by-bar across all 220 stocks on the most recent
   * completed cached session (without touching live trades).
   */
  runLatestSessionReplay(): PaperReplayResponse {
    this.syncBaselines(false);
    let sessionDate = '';
    for (const base of this.baselines.values()) {
      if (base.latestDate > sessionDate) sessionDate = base.latestDate;
    }
    const memoKey = `${sessionDate}|${this.baselines.size}`;
    if (this.replayMemo && this.replayMemo.key === memoKey) {
      return this.replayMemo.result;
    }

    const trades: PaperTrade[] = [];
    let totalScanned = 0;

    for (const base of this.baselines.values()) {
      if (base.latestDate !== sessionDate || !base.prev1Replay || !base.prev2Replay) continue;
      if (base.latestBars1m.length < 15) continue;
      totalScanned++;

      const cvdRes = computeSessionCvd({
        bars1m: base.latestBars1m,
        lotsize: base.lotsize,
        timeframe: 5,
        unit: 'lots',
        polarity: 'close_prev',
      });
      const bars5m = cvdRes.bars;
      if (bars5m.length < 3 || bars5m[0].timeIst !== '09:15') continue;
      const openBar = bars5m[0];

      let activeTrade: PaperTrade | null = null;
      let priorMaxCvd = openBar.cvdHigh;
      let priorMinCvd = openBar.cvdLow;

      for (let i = 1; i < bars5m.length; i++) {
        const bar = bars5m[i];

        if (activeTrade) {
          const isEod = bar.timeIst >= EOD_SQUAREOFF_HHMM || i === bars5m.length - 1;
          const closed = this.updateTradeWithTick(activeTrade, bar.close, bar.high, bar.low, `${bar.timeIst}:00`, isEod);
          if (closed) {
            trades.push(activeTrade);
            break;
          }
          continue;
        }

        if (bar.timeIst >= ENTRY_START_HHMM && bar.timeIst <= ENTRY_CUTOFF_HHMM) {
          let slotAvg = base.slotAvgVol5m[bar.bucketStartMin] ?? 0;
          const slotSamples = base.slotSamples5m[bar.bucketStartMin] ?? 0;
          let rvolSource: 'SLOT_30D' | 'TODAY_AVG' = 'SLOT_30D';
          let rvolVal: number | null = null;
          if (slotAvg > 0 && slotSamples >= MIN_SLOT_SAMPLES) {
            rvolVal = bar.volumeLots / slotAvg;
          } else if (i >= 3) {
            let sum = 0;
            let cnt = 0;
            for (let m = 1; m < i; m++) {
              if (bars5m[m].volumeLots > 0) {
                sum += bars5m[m].volumeLots;
                cnt++;
              }
            }
            if (cnt >= 2) {
              slotAvg = sum / cnt;
              rvolVal = bar.volumeLots / slotAvg;
              rvolSource = 'TODAY_AVG';
            }
          }
          const rvolOk = rvolVal !== null && rvolVal >= RVOL_MIN;

          if (rvolOk && rvolVal !== null) {
            const bullBreak = bar.close > openBar.high;
            const bearBreak = bar.close < openBar.low;
            const bullCvd = bar.cvdClose > priorMaxCvd && bar.cvdDelta > 0;
            const bearCvd = bar.cvdClose < priorMinCvd && bar.cvdDelta < 0;

            let side: PaperSide | null = null;
            if (bullBreak && bullCvd) side = 'BUY';
            else if (bearBreak && bearCvd) side = 'SELL';

            if (side) {
              // Compute developing VP only when breakout + RVOL + CVD already align (ultra fast)
              const bars1mUpTo = base.latestBars1m.filter((b) => b.timeIst <= bar.lastMinuteIst);
              const vpToday = computeDevelopingVp(bars1mUpTo, base.tickSize, sessionDate);
              if (vpToday) {
                const vpBias = checkVpBias(vpToday, base.prev1Replay, base.prev2Replay);
                if ((side === 'BUY' && vpBias.bull) || (side === 'SELL' && vpBias.bear)) {
                  const candidate = this.buildTradeFromSignal({
                    base,
                    dayDate: sessionDate,
                    side,
                    bar,
                    openBar,
                    rvol: rvolVal,
                    rvolSource,
                    slotAvg,
                    priorCvdExt: side === 'BUY' ? priorMaxCvd : priorMinCvd,
                    vpToday,
                    vpPrev1: base.prev1Replay,
                    vpPrev2: base.prev2Replay,
                    openedTimeIst: `${bar.timeIst}:00`,
                    simulated: true,
                  });
                  if (candidate) {
                    activeTrade = candidate;
                  }
                }
              }
            }
          }
        }

        if (bar.cvdHigh > priorMaxCvd) priorMaxCvd = bar.cvdHigh;
        if (bar.cvdLow < priorMinCvd) priorMinCvd = bar.cvdLow;
      }

      if (activeTrade && activeTrade.status === 'OPEN') {
        const last = bars5m[bars5m.length - 1];
        this.updateTradeWithTick(activeTrade, last.close, last.high, last.low, `${last.timeIst}:00`, true);
        trades.push(activeTrade);
      }
    }

    trades.sort((a, b) => a.openedBarTimeIst.localeCompare(b.openedBarTimeIst));
    const result: PaperReplayResponse = {
      sessionDate,
      totalScanned,
      summary: computeSummary([], trades),
      trades,
      generatedAtIso: new Date().toISOString(),
    };
    this.replayMemo = { key: memoKey, result };
    return result;
  }

  setEnabled(enabled: boolean): PaperStateResponse {
    this.enabled = enabled;
    this.persist();
    return this.getState();
  }

  closeTradeManual(tradeId: string): PaperStateResponse {
    const idx = this.openTrades.findIndex((t) => t.id === tradeId);
    if (idx !== -1) {
      const t = this.openTrades[idx];
      const ist = getIstParts();
      this.updateTradeWithTick(t, t.lastPrice, t.lastPrice, t.lastPrice, ist.hhmmss, true);
      t.exitReason = 'MANUAL_CLOSE';
      this.openTrades.splice(idx, 1);
      this.closedTrades.unshift(t);
      this.historyTrades.unshift(t);
      this.persist();
    }
    return this.getState();
  }

  resetToday(): PaperStateResponse {
    this.openTrades = [];
    this.closedTrades = [];
    this.enteredTokensByDay.delete(getIstParts().istDay);
    this.persist();
    return this.getState();
  }

  getState(): PaperStateResponse {
    const ist = getIstParts();
    return {
      istDay: ist.istDay,
      istTime: ist.hhmmss,
      marketOpen: ist.marketOpen,
      enabled: this.enabled,
      baselineReady: this.baselines.size > 0,
      baselineCount: this.baselines.size,
      lastEvalIst: this.lastEvalIst,
      rules: {
        vpRule: 'Developing POC & VAH > D-1 & D-2 (Bull) / POC & VAL < D-1 & D-2 (Bear)',
        openingRange: '09:15–09:20 candle close high/low',
        rvolMin: RVOL_MIN,
        cvdRule: 'Breakout bar CVD breaks new session high/low + matching bar delta',
        riskPerTradeRs: RISK_BUDGET_RS,
        rrTarget1: RR_TARGET_1,
        rrTarget2: RR_TARGET_2,
        entryWindowIst: `${ENTRY_START_HHMM}–${ENTRY_CUTOFF_HHMM}`,
        eodSquareOffIst: EOD_SQUAREOFF_HHMM,
      },
      summary: computeSummary(this.openTrades, this.closedTrades),
      openTrades: this.openTrades,
      closedTrades: this.closedTrades,
      historyTrades: this.historyTrades.slice(0, 50),
      watchlist: this.watchlist,
      updatedAtIso: new Date().toISOString(),
    };
  }
}

export const paperEngine = new PaperTradingEngine();
