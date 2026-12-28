import fs from 'node:fs';
import path from 'node:path';
import type { CandleBar } from './angelClient.ts';
import { angelWs, type SmartWsTick } from './angelWs.ts';
import { radarEngine } from './radarEngine.ts';
import { playbookEngine } from './playbookEngine.ts';
import { telegramNotifier } from './telegram.ts';
import { computeSessionCvd, type CvdAggregatedBar, type CvdPolarityMode } from '../src/lib/cvd.ts';
import type {
  CvdDivergenceMode,
  CvdDivergencePolarity,
  CvdDivergenceResponse,
  CvdDivergenceRow,
  CvdDivergenceSide,
  CvdDivergenceSparklinePoint,
  CvdDivergenceType,
  CvdDivergenceZoneContext,
  PlaybookRow,
} from '../src/types.ts';

const STORE_DIR = path.resolve(process.cwd(), 'data', 'store');
const CONTRACT_FILE_RE = /^[A-Z]+_\d+\.json$/;
const SESSION_OPEN_HHMM = '09:15';
const SESSION_CLOSE_HHMM = '15:45';
const AT_ZONE_PCT = 0.4;
const PRICE_FLAT_TOL_PCT = 0.0008; // 0.08% flat/equal tolerance for Absorption
const PRICE_ABSORPTION_MAX_HOLD_PCT = 0.005; // 0.50% max distance so Absorption reflects a held level, not a 1.8% trend day
const PRICE_EXTREME_MIN_PCT = 0.0012; // 0.12% clear HH/LL threshold for Exhaustion
const MIN_PULLBACK_BETWEEN_SWINGS_PCT = 0.0022; // 0.22% real pullback/bounce between S1 and S2
const INVALIDATION_CLOSE_BUF_PCT = 0.0005; // 0.05% close break buffer
const INVALIDATION_WICK_BUF_PCT = 0.0012; // 0.12% decisive wick break buffer
const MAX_SWING_LOOKBACK_BARS = 75; // full intraday session span on 5m
const MIN_BARS_FOR_SCAN = 8; // >= 40 min of 5m bars

interface CachedSessionData {
  exch_seg: string;
  token: string;
  symbol: string;
  name: string;
  expiry: string;
  lotsize: number;
  mtimeMs: number;
  latestDate: string;
  latestBars1m: CandleBar[];
  prevClose: number | null;
}

interface LiveIntradayState {
  dayDate: string;
  bars1m: CandleBar[];
  lastCumVol: number | null;
  wsVolDivisor: number;
  lastTickMs: number;
  ltp: number;
  lastTickIst: string;
}

interface MemoizedResult {
  key: string;
  computedAtMs: number;
  response: CvdDivergenceResponse;
}

function getIstParts(now = new Date()): { istDay: string; hhmm: string; hhmmss: string; minuteOfDay: number; marketOpen: boolean } {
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

function formatTickIst(epochMs: number): { date: string; hhmm: string; hhmmss: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(epochMs));

  const map: Record<string, string> = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }
  const hour = map.hour === '24' ? '00' : map.hour;
  return {
    date: `${map.year}-${map.month}-${map.day}`,
    hhmm: `${hour}:${map.minute}`,
    hhmmss: `${hour}:${map.minute}:${map.second}`,
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function deriveBaseName(symbol: string): string {
  const match = /^([A-Z0-9&-]+?)\d{2}[A-Z]{3}\d{2}FUT$/i.exec(symbol);
  return match ? match[1].toUpperCase() : symbol.toUpperCase();
}

function isSwingHigh(bars: CvdAggregatedBar[], i: number, field: 'high' | 'cvdHigh'): boolean {
  if (i < 2 || i >= bars.length - 1) return false;
  const v = bars[i][field];
  const l1 = bars[i - 1][field];
  const l2 = bars[i - 2][field];
  const r1 = bars[i + 1][field];
  if (v < l1 || v < l2 || v < r1) return false;
  if (i + 2 < bars.length && v < bars[i + 2][field]) return false;
  return v > l1 || v > l2 || v > r1;
}

function isSwingLow(bars: CvdAggregatedBar[], i: number, field: 'low' | 'cvdLow'): boolean {
  if (i < 2 || i >= bars.length - 1) return false;
  const v = bars[i][field];
  const l1 = bars[i - 1][field];
  const l2 = bars[i - 2][field];
  const r1 = bars[i + 1][field];
  if (v > l1 || v > l2 || v > r1) return false;
  if (i + 2 < bars.length && v > bars[i + 2][field]) return false;
  return v < l1 || v < l2 || v < r1;
}

interface DetectedCandidate {
  type: CvdDivergenceType;
  side: CvdDivergenceSide;
  swing1Idx: number;
  swing2Idx: number;
  swing1Price: number;
  swing2Price: number;
  swing1Cvd: number;
  swing2Cvd: number;
  invalidationPrice: number;
  strengthScore: number;
}

function detectActiveDivergence(
  bars: CvdAggregatedBar[],
  cvdSessionRangeLots: number,
  minBars: 3 | 6 | 9,
): DetectedCandidate | null {
  const n = bars.length;
  if (n < Math.max(MIN_BARS_FOR_SCAN, minBars + 3)) return null;

  const lastIdx = n - 1;
  // Scan all confirmed swings in the session (right >= 1) and keep the LONGEST active unbroken divergence
  const maxSwing2Idx = n - 2;
  const minSwing2Idx = 2 + minBars;
  if (maxSwing2Idx < minSwing2Idx) return null;

  const minCvdDiffExhaustion = Math.max(15, cvdSessionRangeLots * 0.15);
  const minCvdDiffAbsorption = Math.max(15, cvdSessionRangeLots * 0.18);
  let best: DetectedCandidate | null = null;
  let bestSpan = -1;

  for (let j = maxSwing2Idx; j >= minSwing2Idx; j--) {
    const b2 = bars[j];
    const isBearPricePivot = isSwingHigh(bars, j, 'high');
    const isBearCvdPivot = isSwingHigh(bars, j, 'cvdHigh');
    const isBullPricePivot = isSwingLow(bars, j, 'low');
    const isBullCvdPivot = isSwingLow(bars, j, 'cvdLow');

    if (!isBearPricePivot && !isBearCvdPivot && !isBullPricePivot && !isBullCvdPivot) continue;

    const startK = Math.max(2, j - MAX_SWING_LOOKBACK_BARS);
    const endK = j - minBars;
    if (endK < startK) continue;

    // Early prune: skip k pairs shorter than bestSpan already found (with same or better swing2)
    if (bestSpan >= j - startK) continue;

    if (isBearPricePivot || isBearCvdPivot) {
      const p2 = b2.high;
      const c2 = b2.cvdHigh;

      // Iterate oldest k first so the longest unbroken span is found first
      for (let k = startK; k <= endK; k++) {
        const span = j - k;
        if (span < bestSpan) break;

        const kPricePivot = isSwingHigh(bars, k, 'high');
        const kCvdPivot = isSwingHigh(bars, k, 'cvdHigh');
        if (!kPricePivot && !kCvdPivot) continue;

        const b1 = bars[k];
        const p1 = b1.high;
        const c1 = b1.cvdHigh;
        if (p1 <= 0) continue;

        // Line-of-sight: no intervening rally broke above the two peaks, AND real pullback occurred between them
        const ceiling = Math.max(p1, p2);
        const floorRef = Math.min(p1, p2);
        let brokenBetween = false;
        let minLowBetween = Infinity;
        for (let m = k + 1; m < j; m++) {
          if (bars[m].high > ceiling * 1.0005) {
            brokenBetween = true;
            break;
          }
          if (bars[m].low < minLowBetween) minLowBetween = bars[m].low;
        }
        if (brokenBetween) continue;
        if ((floorRef - minLowBetween) / floorRef < MIN_PULLBACK_BETWEEN_SWINGS_PCT) continue;

        // Active check: no subsequent bar broke out above swing highs
        const closeBreak = ceiling * (1 + INVALIDATION_CLOSE_BUF_PCT);
        const wickBreak = ceiling * (1 + INVALIDATION_WICK_BUF_PCT);
        let invalidated = false;
        for (let m = j + 1; m <= lastIdx; m++) {
          if (bars[m].close > closeBreak || bars[m].high > wickBreak) {
            invalidated = true;
            break;
          }
        }
        if (invalidated) continue;

        let type: CvdDivergenceType | null = null;
        // Bearish Absorption: CVD HH (confirmed CVD pivot) while Price stalls flat or makes a tight Lower High near p1
        if (
          isBearCvdPivot &&
          c2 - c1 >= minCvdDiffAbsorption &&
          p2 <= p1 * (1 + PRICE_FLAT_TOL_PCT) &&
          p2 >= p1 * (1 - PRICE_ABSORPTION_MAX_HOLD_PCT)
        ) {
          type = 'ABSORPTION';
        }
        // Bearish Exhaustion: Price HH (confirmed price pivot) while CVD makes Lower High
        else if (
          isBearPricePivot &&
          kPricePivot &&
          p2 >= p1 * (1 + PRICE_EXTREME_MIN_PCT) &&
          c1 - c2 >= minCvdDiffExhaustion
        ) {
          type = 'EXHAUSTION';
        }

        if (!type) continue;

        const cvdScore = Math.abs(c2 - c1) / Math.max(1, cvdSessionRangeLots);
        const priceScore = (Math.abs(p2 - p1) / p1) * 10;
        const strengthScore = cvdScore + priceScore;
        if (
          !best ||
          span > bestSpan ||
          (span === bestSpan && j > best.swing2Idx) ||
          (span === bestSpan && j === best.swing2Idx && strengthScore > best.strengthScore)
        ) {
          bestSpan = span;
          best = {
            type,
            side: 'BEARISH',
            swing1Idx: k,
            swing2Idx: j,
            swing1Price: p1,
            swing2Price: p2,
            swing1Cvd: c1,
            swing2Cvd: c2,
            invalidationPrice: closeBreak,
            strengthScore,
          };
          break;
        }
      }
    }

    if (isBullPricePivot || isBullCvdPivot) {
      const p2 = b2.low;
      const c2 = b2.cvdLow;

      for (let k = startK; k <= endK; k++) {
        const span = j - k;
        if (span < bestSpan) break;

        const kPricePivot = isSwingLow(bars, k, 'low');
        const kCvdPivot = isSwingLow(bars, k, 'cvdLow');
        if (!kPricePivot && !kCvdPivot) continue;

        const b1 = bars[k];
        const p1 = b1.low;
        const c1 = b1.cvdLow;
        if (p1 <= 0) continue;

        // Line-of-sight: no intervening drop broke below the two lows, AND real bounce occurred between them
        const floor = Math.min(p1, p2);
        const ceilRef = Math.max(p1, p2);
        let brokenBetween = false;
        let maxHighBetween = -Infinity;
        for (let m = k + 1; m < j; m++) {
          if (bars[m].low < floor * 0.9995) {
            brokenBetween = true;
            break;
          }
          if (bars[m].high > maxHighBetween) maxHighBetween = bars[m].high;
        }
        if (brokenBetween) continue;
        if ((maxHighBetween - ceilRef) / ceilRef < MIN_PULLBACK_BETWEEN_SWINGS_PCT) continue;

        // Active check: no subsequent bar broke down below swing lows
        const closeBreak = floor * (1 - INVALIDATION_CLOSE_BUF_PCT);
        const wickBreak = floor * (1 - INVALIDATION_WICK_BUF_PCT);
        let invalidated = false;
        for (let m = j + 1; m <= lastIdx; m++) {
          if (bars[m].close < closeBreak || bars[m].low < wickBreak) {
            invalidated = true;
            break;
          }
        }
        if (invalidated) continue;

        let type: CvdDivergenceType | null = null;
        // Bullish Absorption: CVD LL (confirmed CVD pivot) while Price stalls flat or makes a tight Higher Low near p1
        if (
          isBullCvdPivot &&
          c1 - c2 >= minCvdDiffAbsorption &&
          p2 >= p1 * (1 - PRICE_FLAT_TOL_PCT) &&
          p2 <= p1 * (1 + PRICE_ABSORPTION_MAX_HOLD_PCT)
        ) {
          type = 'ABSORPTION';
        }
        // Bullish Exhaustion: Price LL (confirmed price pivot) while CVD makes Higher Low
        else if (
          isBullPricePivot &&
          kPricePivot &&
          p2 <= p1 * (1 - PRICE_EXTREME_MIN_PCT) &&
          c2 - c1 >= minCvdDiffExhaustion
        ) {
          type = 'EXHAUSTION';
        }

        if (!type) continue;

        const cvdScore = Math.abs(c2 - c1) / Math.max(1, cvdSessionRangeLots);
        const priceScore = (Math.abs(p2 - p1) / p1) * 10;
        const strengthScore = cvdScore + priceScore;
        if (
          !best ||
          span > bestSpan ||
          (span === bestSpan && j > best.swing2Idx) ||
          (span === bestSpan && j === best.swing2Idx && strengthScore > best.strengthScore)
        ) {
          bestSpan = span;
          best = {
            type,
            side: 'BULLISH',
            swing1Idx: k,
            swing2Idx: j,
            swing1Price: p1,
            swing2Price: p2,
            swing1Cvd: c1,
            swing2Cvd: c2,
            invalidationPrice: closeBreak,
            strengthScore,
          };
          break;
        }
      }
    }
  }

  return best;
}

function buildSparkline(
  bars: CvdAggregatedBar[],
  swing1Idx: number,
  swing2Idx: number,
  side: CvdDivergenceSide,
): { points: CvdDivergenceSparklinePoint[]; s1: number; s2: number } {
  const start = Math.max(0, swing1Idx - 2);
  const end = bars.length - 1;
  const maxPoints = 32;
  const slice = bars.slice(start, end + 1);

  if (slice.length <= maxPoints) {
    return {
      points: slice.map((b, relIdx) => {
        const absIdx = start + relIdx;
        if (absIdx === swing1Idx || absIdx === swing2Idx) {
          return {
            timeIst: b.timeIst,
            price: side === 'BEARISH' ? b.high : b.low,
            cvd: side === 'BEARISH' ? b.cvdHigh : b.cvdLow,
          };
        }
        return {
          timeIst: b.timeIst,
          price: b.close,
          cvd: b.cvdClose,
        };
      }),
      s1: swing1Idx - start,
      s2: swing2Idx - start,
    };
  }

  // Keep swing1, swing2, and latest bar anchored when window exceeds maxPoints
  const step = (slice.length - 1) / (maxPoints - 1);
  const chosenAbs = new Set<number>([swing1Idx, swing2Idx, end]);
  for (let i = 0; i < maxPoints; i++) {
    chosenAbs.add(start + Math.round(i * step));
  }
  const sortedAbs = Array.from(chosenAbs).sort((a, b) => a - b);
  return {
    points: sortedAbs.map((absIdx) => {
      const b = bars[absIdx];
      if (absIdx === swing1Idx || absIdx === swing2Idx) {
        return {
          timeIst: b.timeIst,
          price: side === 'BEARISH' ? b.high : b.low,
          cvd: side === 'BEARISH' ? b.cvdHigh : b.cvdLow,
        };
      }
      return {
        timeIst: b.timeIst,
        price: b.close,
        cvd: b.cvdClose,
      };
    }),
    s1: sortedAbs.indexOf(swing1Idx),
    s2: sortedAbs.indexOf(swing2Idx),
  };
}

class CvdDivergenceEngine {
  private cachedSessions = new Map<string, CachedSessionData>();
  private liveByToken = new Map<string, LiveIntradayState>();
  private memo = new Map<string, MemoizedResult>();
  private started = false;
  private tickBound: ((tick: SmartWsTick) => void) | null = null;
  private lastDiskScanMs = 0;
  private liveVersion = 0;
  private lastDayReset = '';
  private diskVersion = 0;
  private alertTimer: NodeJS.Timeout | null = null;
  private alertedKeys = new Set<string>();
  private alertDay = '';

  start(): void {
    if (this.started) return;
    this.started = true;
    this.lastDayReset = getIstParts().istDay;
    this.alertDay = this.lastDayReset;
    this.tickBound = (tick: SmartWsTick) => this.handleTick(tick);
    angelWs.on('tick', this.tickBound);

    // Warm the latest-session cache asynchronously shortly after boot
    setTimeout(() => {
      try {
        this.syncDiskCache(true);
      } catch (err) {
        console.warn('[cvdDivergence] warm failed:', err instanceof Error ? err.message : err);
      }
    }, 600);

    // Check every 15s during live NSE market hours and send deduplicated Telegram alerts for fresh divergences ONLY
    this.alertTimer = setInterval(() => {
      try {
        this.checkAndAlertLiveDivergences();
      } catch (err) {
        console.warn('[cvdDivergence] telegram alert check failed:', err instanceof Error ? err.message : err);
      }
    }, 15_000);
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    if (this.alertTimer) {
      clearInterval(this.alertTimer);
      this.alertTimer = null;
    }
    if (this.tickBound) {
      angelWs.off('tick', this.tickBound);
      this.tickBound = null;
    }
  }

  private checkAndAlertLiveDivergences(): void {
    const ist = getIstParts();
    if (this.alertDay !== ist.istDay) {
      this.alertDay = ist.istDay;
      this.alertedKeys.clear();
    }
    if (!ist.marketOpen || !telegramNotifier.getStatus().configured) return;

    const snap = this.getDivergences({
      polarity: 'close_prev',
      minBars: 6,
      mode: 'today',
    });
    if (!snap.hasTodayData || snap.items.length === 0) return;

    for (const row of snap.items) {
      // Only fire for freshly confirmed active divergences during live session (never stale prior-day previews)
      if (row.sessionDate !== ist.istDay || row.barsAgo > 2) continue;
      const key = `${ist.istDay}:${row.token}:${row.type}:${row.side}:${row.swing1TimeIst}:${row.formedTimeIst}`;
      if (this.alertedKeys.has(key)) continue;
      this.alertedKeys.add(key);

      const zoneLine = row.zone
        ? `Zone: ${row.zone.label} @ ₹${row.zone.price.toFixed(2)} (${row.zone.absDistancePct.toFixed(2)}% away)`
        : 'Zone: —';
      const msg = [
        `CVD DIVERGENCE — ${row.name} (${row.side} ${row.type})`,
        `5m | Formed: ${row.formedTimeIst} IST (${row.divergenceBars} bars / ${row.divergenceMinutes}m span)`,
        `Price: ₹${row.swing1Price.toFixed(2)} → ₹${row.swing2Price.toFixed(2)} (${row.priceDiffPct >= 0 ? '+' : ''}${row.priceDiffPct.toFixed(2)}%)`,
        `CVD: ${Math.round(row.swing1Cvd)} → ${Math.round(row.swing2Cvd)} lots (Δ ${row.cvdDiffLots >= 0 ? '+' : ''}${Math.round(row.cvdDiffLots)})`,
        `Invalidation: ₹${row.invalidationPrice.toFixed(2)} | Spot: ₹${row.spotPrice.toFixed(2)}`,
        zoneLine,
      ].join('\n');
      void telegramNotifier.sendAlert(msg);
    }
  }

  private handleTick(tick: SmartWsTick): void {
    const cached = this.cachedSessions.get(tick.token);
    if (!cached) return;

    const ist = getIstParts();
    if (this.lastDayReset !== ist.istDay) {
      this.lastDayReset = ist.istDay;
      this.liveByToken.clear();
      this.memo.clear();
    }

    const tickIst = formatTickIst(tick.exchangeTimestampMs);
    if (tickIst.date !== ist.istDay) return;
    if (tickIst.hhmm < SESSION_OPEN_HHMM || tickIst.hhmm > SESSION_CLOSE_HHMM) return;

    let state = this.liveByToken.get(tick.token);
    if (!state || state.dayDate !== ist.istDay) {
      // Seed from disk if disk already holds today's REST bars for this contract
      const seedBars =
        cached.latestDate === ist.istDay && cached.latestBars1m.length > 0
          ? cached.latestBars1m.map((b) => ({ ...b }))
          : [];
      state = {
        dayDate: ist.istDay,
        bars1m: seedBars,
        lastCumVol: null,
        wsVolDivisor: cached.lotsize > 1 && (cached.exch_seg === 'NFO' || cached.exch_seg === 'BFO') ? cached.lotsize : 1,
        lastTickMs: tick.exchangeTimestampMs,
        ltp: tick.ltp,
        lastTickIst: tickIst.hhmmss,
      };
      this.liveByToken.set(tick.token, state);
    }

    state.ltp = tick.ltp;
    state.lastTickMs = tick.exchangeTimestampMs;
    state.lastTickIst = tickIst.hhmmss;

    // Match liveEngine.ts exact SmartWebSocket V2 volumeForDay unit conversion (shares -> lots)
    let deltaVol = 0;
    if (tick.volumeForDay > 0) {
      if (state.lastCumVol === null) {
        state.lastCumVol = tick.volumeForDay;
        if (cached.lotsize > 1 && state.bars1m.length > 0) {
          let restLotsSum = 0;
          for (let i = 0; i < state.bars1m.length; i++) restLotsSum += state.bars1m[i].volume;
          if (restLotsSum > 0 && tick.volumeForDay >= restLotsSum * cached.lotsize * 0.5) {
            state.wsVolDivisor = cached.lotsize;
          } else if (cached.exch_seg === 'NFO' || cached.exch_seg === 'BFO') {
            state.wsVolDivisor = cached.lotsize;
          } else {
            state.wsVolDivisor = 1;
          }
        }
      } else if (tick.volumeForDay >= state.lastCumVol) {
        const rawDelta = tick.volumeForDay - state.lastCumVol;
        deltaVol = rawDelta / Math.max(1, state.wsVolDivisor);
        state.lastCumVol = tick.volumeForDay;
      } else {
        state.lastCumVol = tick.volumeForDay;
      }
    }

    const bucketEpochMs = Math.floor(tick.exchangeTimestampMs / 60_000) * 60_000;
    const lastBar = state.bars1m.length > 0 ? state.bars1m[state.bars1m.length - 1] : null;
    if (lastBar && bucketEpochMs < lastBar.epochMs) {
      return;
    }

    if (lastBar && bucketEpochMs === lastBar.epochMs) {
      if (tick.ltp > lastBar.high) lastBar.high = tick.ltp;
      if (tick.ltp < lastBar.low) lastBar.low = tick.ltp;
      lastBar.close = tick.ltp;
      if (deltaVol > 0) lastBar.volume += deltaVol;
    } else {
      state.bars1m.push({
        timestamp: `${tickIst.date}T${tickIst.hhmm}:00+05:30`,
        timeIst: tickIst.hhmm,
        epochMs: bucketEpochMs,
        open: tick.ltp,
        high: tick.ltp,
        low: tick.ltp,
        close: tick.ltp,
        volume: deltaVol,
      });
    }

    this.liveVersion++;
  }

  private syncDiskCache(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastDiskScanMs < 15_000 && this.cachedSessions.size > 0) {
      return;
    }
    this.lastDiskScanMs = now;
    if (!fs.existsSync(STORE_DIR)) return;

    const files = fs.readdirSync(STORE_DIR).filter((f) => CONTRACT_FILE_RE.test(f));
    let changed = false;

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
      const existing = tokenKey ? this.cachedSessions.get(tokenKey) : undefined;
      if (existing && existing.mtimeMs === mtimeMs) {
        continue;
      }

      try {
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as {
          contract?: { exch_seg?: string; token?: string; symbol?: string; tickSize?: number; lotsize?: number; expiry?: string };
          sessions?: Record<string, { date?: string; bars?: CandleBar[]; summary?: { close?: number }; finalized?: boolean }>;
        };
        const contract = parsed?.contract;
        const sessions = parsed?.sessions;
        if (!contract?.token || !contract?.symbol || !sessions || typeof sessions !== 'object') {
          continue;
        }
        const dates = Object.keys(sessions)
          .filter((d) => Array.isArray(sessions[d]?.bars) && sessions[d].bars!.length > 0)
          .sort((a, b) => a.localeCompare(b));
        if (dates.length === 0) continue;

        const latestDate = dates[dates.length - 1];
        const latestRec = sessions[latestDate];
        const latestBars1m = latestRec.bars!.filter(
          (b) => b && typeof b.close === 'number' && typeof b.high === 'number' && typeof b.low === 'number' && b.timeIst >= SESSION_OPEN_HHMM && b.timeIst <= SESSION_CLOSE_HHMM,
        );
        if (latestBars1m.length === 0) continue;

        let prevClose: number | null = null;
        if (dates.length >= 2) {
          const prevBars = sessions[dates[dates.length - 2]]?.bars;
          if (prevBars && prevBars.length > 0) {
            prevClose = prevBars[prevBars.length - 1].close;
          }
        }

        const entry: CachedSessionData = {
          exch_seg: String(contract.exch_seg || 'NFO').toUpperCase(),
          token: String(contract.token),
          symbol: String(contract.symbol),
          name: deriveBaseName(String(contract.symbol)),
          expiry: String(contract.expiry || ''),
          lotsize: Math.max(1, Number(contract.lotsize || 1)),
          mtimeMs,
          latestDate,
          latestBars1m,
          prevClose,
        };
        this.cachedSessions.set(entry.token, entry);
        changed = true;
      } catch {
        // skip unreadable/corrupt file
      }
    }

    if (changed) {
      this.diskVersion++;
    }
  }

  getDivergences(params: {
    polarity: CvdDivergencePolarity;
    minBars: 3 | 6 | 9;
    mode: CvdDivergenceMode;
  }): CvdDivergenceResponse {
    const { polarity, minBars, mode } = params;
    this.syncDiskCache(false);

    const ist = getIstParts();
    const radarSnap = radarEngine.getSnapshot();
    const playbookBoard = playbookEngine.getBoard(radarSnap);

    // Throttle live recomputation to at most once every 2s so fast WS ticks never stall the event loop
    const nowMs = Date.now();
    const memoKey = `${polarity}|${minBars}|${mode}|${ist.istDay}|${this.diskVersion}|${playbookBoard.cacheUpdatedAtIso || ''}`;
    const existingMemo = this.memo.get(memoKey);
    const liveBucket = Math.floor(nowMs / 2_000);
    if (existingMemo && (nowMs - existingMemo.computedAtMs < 2_000 || (this.liveVersion === 0 && !ist.marketOpen))) {
      return {
        ...existingMemo.response,
        istDay: ist.istDay,
        istTime: ist.hhmmss,
        marketOpen: ist.marketOpen,
        wsState: angelWs.getState(),
      };
    }

    const playbookByKey = new Map<string, PlaybookRow>();
    for (const row of playbookBoard.items) {
      playbookByKey.set(`${row.exch_seg}:${row.token}`, row);
    }

    const radarByKey = new Map<string, (typeof radarSnap.items)[number]>();
    for (const row of radarSnap.items) {
      radarByKey.set(`${row.exch_seg}:${row.token}`, row);
    }

    let todayDataCount = 0;
    let latestDiskDate: string | null = null;
    for (const cached of this.cachedSessions.values()) {
      if (!latestDiskDate || cached.latestDate > latestDiskDate) {
        latestDiskDate = cached.latestDate;
      }
      const live = this.liveByToken.get(cached.token);
      if ((live && live.dayDate === ist.istDay && live.bars1m.length >= 1) || cached.latestDate === ist.istDay) {
        todayDataCount++;
      }
    }

    const hasTodayData = todayDataCount > 0;
    const sessionMode: 'today' | 'latest' =
      mode === 'today' ? 'today' : mode === 'latest' ? 'latest' : hasTodayData ? 'today' : 'latest';

    const items: CvdDivergenceRow[] = [];
    let totalScanned = 0;
    let sessionDateUsed: string | null = sessionMode === 'today' ? (hasTodayData ? ist.istDay : null) : latestDiskDate;
    let liveTrackedTokens = 0;

    for (const cached of this.cachedSessions.values()) {
      const live = this.liveByToken.get(cached.token);
      const hasLiveToday = Boolean(live && live.dayDate === ist.istDay && live.bars1m.length > 0);
      if (hasLiveToday) liveTrackedTokens++;

      let bars1m: CandleBar[] | null = null;
      let sessionDate = cached.latestDate;
      let prevClose: number | null = cached.prevClose;

      if (sessionMode === 'today') {
        if (hasLiveToday && live) {
          bars1m = live.bars1m;
          sessionDate = ist.istDay;
          prevClose = cached.latestDate < ist.istDay && cached.latestBars1m.length > 0
            ? cached.latestBars1m[cached.latestBars1m.length - 1].close
            : cached.prevClose;
        } else if (cached.latestDate === ist.istDay) {
          bars1m = cached.latestBars1m;
          sessionDate = cached.latestDate;
        }
      } else {
        if (hasLiveToday && live) {
          bars1m = live.bars1m;
          sessionDate = ist.istDay;
          prevClose = cached.latestDate < ist.istDay && cached.latestBars1m.length > 0
            ? cached.latestBars1m[cached.latestBars1m.length - 1].close
            : cached.prevClose;
        } else {
          bars1m = cached.latestBars1m;
          sessionDate = cached.latestDate;
        }
      }

      if (!bars1m || bars1m.length === 0) continue;
      totalScanned++;

      const cvdResult = computeSessionCvd({
        bars1m,
        lotsize: cached.lotsize,
        timeframe: 5,
        unit: 'lots',
        polarity: polarity as CvdPolarityMode,
      });

      const bars5m = cvdResult.bars;
      if (bars5m.length < MIN_BARS_FOR_SCAN) continue;

      const cvdRange = Math.max(0, cvdResult.summary.high - cvdResult.summary.low);
      const detected = detectActiveDivergence(bars5m, cvdRange, minBars);
      if (!detected) continue;

      const last5m = bars5m[bars5m.length - 1];
      const radarRow = radarByKey.get(`${cached.exch_seg}:${cached.token}`);
      const pbRow = playbookByKey.get(`${cached.exch_seg}:${cached.token}`);

      const spotPrice = hasLiveToday && live
        ? live.ltp
        : radarRow?.refPrice ?? last5m.close;

      let zone: CvdDivergenceZoneContext | null = null;
      if (pbRow?.activeLevel) {
        const lvl = pbRow.activeLevel;
        zone = {
          label: lvl.label,
          kind: lvl.kind,
          price: lvl.price,
          distancePct: lvl.distancePct,
          absDistancePct: lvl.absDistancePct,
          bucket: pbRow.bucket,
          atZone: lvl.absDistancePct <= AT_ZONE_PCT,
        };
      }

      const divergenceBars = detected.swing2Idx - detected.swing1Idx;
      const priceDiffPct = detected.swing1Price > 0
        ? ((detected.swing2Price - detected.swing1Price) / detected.swing1Price) * 100
        : 0;
      const cvdDiffLots = detected.swing2Cvd - detected.swing1Cvd;
      const cvdMovePctOfRange = cvdRange > 0 ? (Math.abs(cvdDiffLots) / cvdRange) * 100 : 0;
      const distanceToInvalidationPct = spotPrice > 0
        ? ((detected.invalidationPrice - spotPrice) / spotPrice) * 100
        : 0;
      const moveFromPrevClosePct = prevClose && prevClose > 0
        ? ((spotPrice - prevClose) / prevClose) * 100
        : radarRow?.moveFromPrevClosePct ?? 0;

      const { points: sparkline, s1, s2 } = buildSparkline(
        bars5m,
        detected.swing1Idx,
        detected.swing2Idx,
        detected.side,
      );

      if (!sessionDateUsed || sessionDate > sessionDateUsed) {
        sessionDateUsed = sessionDate;
      }

      items.push({
        exch_seg: cached.exch_seg,
        token: cached.token,
        symbol: cached.symbol,
        name: cached.name,
        expiry: cached.expiry,
        sessionDate,
        type: detected.type,
        side: detected.side,
        formedTimeIst: bars5m[detected.swing2Idx].timeIst,
        swing1TimeIst: bars5m[detected.swing1Idx].timeIst,
        divergenceBars,
        divergenceMinutes: divergenceBars * 5,
        barsAgo: (bars5m.length - 1) - detected.swing2Idx,
        latestBarTimeIst: last5m.timeIst,
        swing1Price: round2(detected.swing1Price),
        swing2Price: round2(detected.swing2Price),
        swing1Cvd: Math.round(detected.swing1Cvd),
        swing2Cvd: Math.round(detected.swing2Cvd),
        priceDiffPct: round2(priceDiffPct),
        cvdDiffLots: Math.round(cvdDiffLots),
        cvdSessionRangeLots: Math.round(cvdRange),
        cvdMovePctOfRange: round2(cvdMovePctOfRange),
        invalidationPrice: round2(detected.invalidationPrice),
        spotPrice: round2(spotPrice),
        distanceToInvalidationPct: round2(distanceToInvalidationPct),
        moveFromPrevClosePct: round2(moveFromPrevClosePct),
        isLiveTick: hasLiveToday || Boolean(radarRow?.isLiveTick),
        lastTickIst: hasLiveToday && live ? live.lastTickIst : radarRow?.lastTickIst ?? null,
        zone,
        sparkline,
        swing1Idx: s1,
        swing2Idx: s2,
      });
    }

    // Rank by highest number of divergence bars first, then freshest, then at-zone priority, then CVD strength
    items.sort((a, b) => {
      if (b.divergenceBars !== a.divergenceBars) return b.divergenceBars - a.divergenceBars;
      if (a.barsAgo !== b.barsAgo) return a.barsAgo - b.barsAgo;
      const aZone = a.zone?.atZone ? 0 : 1;
      const bZone = b.zone?.atZone ? 0 : 1;
      if (aZone !== bZone) return aZone - bZone;
      return b.cvdMovePctOfRange - a.cvdMovePctOfRange;
    });

    const counts = {
      total: items.length,
      absorption: 0,
      exhaustion: 0,
      bullish: 0,
      bearish: 0,
      bullishAbsorption: 0,
      bearishAbsorption: 0,
      bullishExhaustion: 0,
      bearishExhaustion: 0,
      atZone: 0,
    };

    for (const item of items) {
      if (item.type === 'ABSORPTION') counts.absorption++;
      else counts.exhaustion++;

      if (item.side === 'BULLISH') counts.bullish++;
      else counts.bearish++;

      if (item.type === 'ABSORPTION' && item.side === 'BULLISH') counts.bullishAbsorption++;
      if (item.type === 'ABSORPTION' && item.side === 'BEARISH') counts.bearishAbsorption++;
      if (item.type === 'EXHAUSTION' && item.side === 'BULLISH') counts.bullishExhaustion++;
      if (item.type === 'EXHAUSTION' && item.side === 'BEARISH') counts.bearishExhaustion++;
      if (item.zone?.atZone) counts.atZone++;
    }

    const response: CvdDivergenceResponse = {
      istDay: ist.istDay,
      istTime: ist.hhmmss,
      timeframe: 5,
      polarity,
      minBars,
      sessionMode,
      hasTodayData,
      sessionDateUsed,
      liveTrackedTokens,
      totalUniverse: this.cachedSessions.size,
      totalScanned,
      marketOpen: ist.marketOpen,
      wsState: angelWs.getState(),
      counts,
      items,
      updatedAtIso: new Date().toISOString(),
    };

    // Keep memo cache bounded (max 12 combinations)
    if (this.memo.size > 12) this.memo.clear();
    this.memo.set(memoKey, { key: `${memoKey}|${liveBucket}`, computedAtMs: nowMs, response });
    return response;
  }

  /**
   * Read-only accessor returning today's live accumulated 1m bars for a token (if any),
   * avoiding duplicate SmartWebSocket V2 tick aggregation in downstream engines.
   */
  getLiveSessionBars(token: string, istDay: string): {
    bars1m: CandleBar[];
    ltp: number;
    lastTickIst: string;
    lastTickMs: number;
  } | null {
    const state = this.liveByToken.get(token);
    if (!state || state.dayDate !== istDay || state.bars1m.length === 0) return null;
    return {
      bars1m: state.bars1m,
      ltp: state.ltp,
      lastTickIst: state.lastTickIst,
      lastTickMs: state.lastTickMs,
    };
  }

  getLiveVersion(): number {
    return this.liveVersion;
  }
}

export const cvdDivergenceEngine = new CvdDivergenceEngine();
