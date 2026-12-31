import { generateTotp } from './totp.ts';

const ANGEL_BASE_URL = 'https://apiconnect.angelone.in';
const LOGIN_PATH = '/rest/auth/angelbroking/user/v1/loginByPassword';
const CANDLE_PATH = '/rest/secure/angelbroking/historical/v1/getCandleData';
const QUOTE_PATH = '/rest/secure/angelbroking/market/v1/quote/';
const GREEK_PATH = '/rest/secure/angelbroking/marketData/v1/optionGreek';

export type AngelExchange = 'NSE' | 'NFO' | 'BSE' | 'BFO' | 'MCX' | 'CDS';

export interface AngelMarketQuote {
  exchange: string;
  symbolToken: string;
  tradingSymbol: string;
  ltp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  tradeVolume: number;
  opnInterest: number;
  upperCircuit: number;
  lowerCircuit: number;
  bestBid: number;
  bestBidQty: number;
  bestAsk: number;
  bestAskQty: number;
  avgPrice: number; // Official Angel One exchange intraday VWAP (ATP)
}

export interface AngelOptionGreek {
  name: string;
  expiry: string;
  strikePrice: number;
  optionType: 'CE' | 'PE';
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  impliedVolatility: number;
  tradeVolume: number;
}

export interface CandleBar {
  timestamp: string; // ISO string from Angel One (+05:30)
  timeIst: string;   // HH:mm in IST
  epochMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface CandleQualityReport {
  rawCount: number;
  validCount: number;
  droppedInvalidCount: number;
  droppedDuplicateCount: number;
  droppedOutOfWindowCount: number;
  zeroVolumeCount: number;
  expectedSessionBars: number;
  missingMinutes: string[];
  firstBarIst: string | null;
  lastBarIst: string | null;
}

export interface AngelCredentialStatus {
  configured: boolean;
  missingKeys: string[];
  sessionActive: boolean;
}

interface SessionState {
  jwtToken: string;
  refreshToken: string;
  feedToken: string;
  obtainedAtMs: number;
  istDay: string;
}

const REQUIRED_ENV_KEYS = [
  'ANGEL_API_KEY',
  'ANGEL_CLIENT_CODE',
  'ANGEL_MPIN',
  'ANGEL_TOTP_SECRET',
] as const;

export function getCredentialStatus(sessionActive: boolean): AngelCredentialStatus {
  const missingKeys = REQUIRED_ENV_KEYS.filter((k) => !(process.env[k] || '').trim());
  return {
    configured: missingKeys.length === 0,
    missingKeys,
    sessionActive,
  };
}

const IST_OFFSET_MS = 330 * 60 * 1000; // Asia/Kolkata is fixed UTC+05:30 (no DST)

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function getCurrentIstDay(): string {
  return formatDateIst(Date.now());
}

function formatTimeIst(epochMs: number): string {
  const ist = new Date(epochMs + IST_OFFSET_MS);
  return `${pad2(ist.getUTCHours())}:${pad2(ist.getUTCMinutes())}`;
}

function formatDateIst(epochMs: number): string {
  const ist = new Date(epochMs + IST_OFFSET_MS);
  return `${ist.getUTCFullYear()}-${pad2(ist.getUTCMonth() + 1)}-${pad2(ist.getUTCDate())}`;
}

function shiftDateIso(dateIso: string, deltaDays: number): string {
  const [y, m, d] = dateIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = pad2(dt.getUTCMonth() + 1);
  const dd = pad2(dt.getUTCDate());
  return `${yy}-${mm}-${dd}`;
}

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function formatMinutes(total: number): string {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${pad2(h)}:${pad2(m)}`;
}

export class AngelApiError extends Error {
  statusCode: number;
  errorCode: string;

  constructor(message: string, statusCode = 502, errorCode = 'ANGEL_API_ERROR') {
    super(message);
    this.statusCode = statusCode;
    this.errorCode = errorCode;
  }
}

class AngelClient {
  private session: SessionState | null = null;
  private loginInFlight: Promise<SessionState> | null = null;
  private lastRequestAtMs = 0;
  private cooldownUntilMs = 0;
  private highQueue: Array<() => void> = [];
  private bgQueue: Array<() => void> = [];
  private queueRunning = false;
  private readonly minSpacingMs = 1_050; // Steady <1 req/s pacing avoids Angel One historical WAF bursts during 218-stock runs

  hasHighPriorityWork(): boolean {
    return this.highQueue.length > 0;
  }

  getStatus(): AngelCredentialStatus {
    const active = Boolean(this.session && this.session.istDay === getCurrentIstDay());
    return getCredentialStatus(active);
  }

  async getStreamCredentials(forceRelogin = false): Promise<{
    jwtToken: string;
    feedToken: string;
    apiKey: string;
    clientCode: string;
  }> {
    const creds = this.getCredentials();
    const session = await this.ensureSession(forceRelogin);
    if (!session.feedToken) {
      const refreshed = await this.ensureSession(true);
      if (!refreshed.feedToken) {
        throw new AngelApiError(
          'Angel One login response did not include a feedToken required for SmartWebSocket V2.',
          502,
          'FEED_TOKEN_MISSING',
        );
      }
      return {
        jwtToken: refreshed.jwtToken,
        feedToken: refreshed.feedToken,
        apiKey: creds.apiKey,
        clientCode: creds.clientCode,
      };
    }
    return {
      jwtToken: session.jwtToken,
      feedToken: session.feedToken,
      apiKey: creds.apiKey,
      clientCode: creds.clientCode,
    };
  }

  /**
   * Fetches real Angel One market quotes (up to 50 tokens per batch) in FULL mode
   * including live LTP, prior close, volume, OI, circuits, and top-of-book bid/ask depth.
   */
  async fetchMarketQuotes(
    exchange: AngelExchange,
    tokens: string[],
    mode: 'FULL' | 'LTP' = 'FULL',
  ): Promise<Map<string, AngelMarketQuote>> {
    const out = new Map<string, AngelMarketQuote>();
    const uniqueTokens = Array.from(new Set(tokens.map((t) => t.trim()).filter((t) => /^\d+$/.test(t))));
    if (uniqueTokens.length === 0) return out;

    const creds = this.getCredentials();
    const batches: string[][] = [];
    for (let i = 0; i < uniqueTokens.length; i += 50) {
      batches.push(uniqueTokens.slice(i, i + 50));
    }

    for (const batch of batches) {
      let forceRelogin = false;
      for (let attempt = 0; attempt <= 2; attempt++) {
        const session = await this.ensureSession(forceRelogin);
        forceRelogin = false;
        const payload = await this.enqueueRateLimited(async () => {
          const res = await fetch(`${ANGEL_BASE_URL}${QUOTE_PATH}`, {
            method: 'POST',
            headers: this.baseHeaders(creds.apiKey, session.jwtToken),
            body: JSON.stringify({
              mode,
              exchangeTokens: { [exchange]: batch },
            }),
            signal: AbortSignal.timeout(12_000),
          });
          const body = (await res.json().catch(() => null)) as {
            status?: boolean;
            message?: string;
            errorcode?: string;
            data?: {
              fetched?: Array<{
                exchange?: string;
                symbolToken?: string;
                tradingSymbol?: string;
                ltp?: number;
                open?: number;
                high?: number;
                low?: number;
                close?: number;
                tradeVolume?: number;
                avgPrice?: number;
                opnInterest?: number;
                upperCircuit?: number;
                lowerCircuit?: number;
                depth?: {
                  buy?: Array<{ price?: number; quantity?: number }>;
                  sell?: Array<{ price?: number; quantity?: number }>;
                };
              }>;
            };
          } | null;
          return { res, body };
        }, 'high');

        const code = String(payload.body?.errorcode || '').toUpperCase();
        if (attempt < 2 && (payload.res.status === 401 || code === 'AG8001' || code === 'AG8002' || code === 'AB1010')) {
          this.session = null;
          forceRelogin = true;
          continue;
        }
        if (attempt < 2 && (payload.res.status === 429 || payload.res.status >= 500 || code === 'AB1004')) {
          const delayMs = 600 * (attempt + 1);
          this.cooldownUntilMs = Math.max(this.cooldownUntilMs, Date.now() + delayMs);
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        if (!payload.res.ok || !payload.body?.status) {
          throw new AngelApiError(
            payload.body?.message || `Angel One quote API failed (HTTP ${payload.res.status}).`,
            payload.res.status || 502,
            code || 'QUOTE_FAILED',
          );
        }

        const fetched = payload.body.data?.fetched ?? [];
        for (const item of fetched) {
          const tok = String(item.symbolToken || '').trim();
          if (!tok) continue;
          const topBid = item.depth?.buy?.[0];
          const topAsk = item.depth?.sell?.[0];
          out.set(tok, {
            exchange: String(item.exchange || exchange),
            symbolToken: tok,
            tradingSymbol: String(item.tradingSymbol || ''),
            ltp: Number(item.ltp || 0),
            open: Number(item.open || 0),
            high: Number(item.high || 0),
            low: Number(item.low || 0),
            close: Number(item.close || 0),
            tradeVolume: Number(item.tradeVolume || 0),
            opnInterest: Number(item.opnInterest || 0),
            upperCircuit: Number(item.upperCircuit || 0),
            lowerCircuit: Number(item.lowerCircuit || 0),
            bestBid: Number(topBid?.price || 0),
            bestBidQty: Number(topBid?.quantity || 0),
            bestAsk: Number(topAsk?.price || 0),
            bestAskQty: Number(topAsk?.quantity || 0),
            avgPrice: Number(item.avgPrice || 0),
          });
        }
        break;
      }
    }
    return out;
  }

  /**
   * Fetches official Angel One option Greeks (delta, gamma, theta, vega, IV)
   * for a stock underlying & expiry. Returns empty list cleanly if unavailable.
   */
  async fetchOptionGreeks(name: string, expirydate: string): Promise<AngelOptionGreek[]> {
    const cleanName = name.trim().toUpperCase();
    const cleanExp = expirydate.trim().toUpperCase();
    if (!cleanName || !cleanExp) return [];

    const creds = this.getCredentials();
    const session = await this.ensureSession(false);

    const { res, body } = await this.enqueueRateLimited(async () => {
      const r = await fetch(`${ANGEL_BASE_URL}${GREEK_PATH}`, {
        method: 'POST',
        headers: this.baseHeaders(creds.apiKey, session.jwtToken),
        body: JSON.stringify({ name: cleanName, expirydate: cleanExp }),
        signal: AbortSignal.timeout(10_000),
      });
      const b = (await r.json().catch(() => null)) as {
        status?: boolean;
        data?: Array<{
          name?: string;
          expiry?: string;
          strikePrice?: string | number;
          optionType?: string;
          delta?: string | number;
          gamma?: string | number;
          theta?: string | number;
          vega?: string | number;
          impliedVolatility?: string | number;
          tradeVolume?: string | number;
        }>;
      } | null;
      return { res: r, body: b };
    }, 'background');

    if (!res.ok || !body?.status || !Array.isArray(body.data)) {
      return [];
    }

    const out: AngelOptionGreek[] = [];
    for (const row of body.data) {
      const ot = String(row.optionType || '').toUpperCase();
      if (ot !== 'CE' && ot !== 'PE') continue;
      out.push({
        name: String(row.name || cleanName),
        expiry: String(row.expiry || cleanExp),
        strikePrice: Number(row.strikePrice || 0),
        optionType: ot,
        delta: Number(row.delta || 0),
        gamma: Number(row.gamma || 0),
        theta: Number(row.theta || 0),
        vega: Number(row.vega || 0),
        impliedVolatility: Number(row.impliedVolatility || 0),
        tradeVolume: Number(row.tradeVolume || 0),
      });
    }
    return out;
  }

  private getCredentials() {
    const missing = REQUIRED_ENV_KEYS.filter((k) => !(process.env[k] || '').trim());
    if (missing.length > 0) {
      throw new AngelApiError(
        `Angel One credentials are not configured on the server. Missing: ${missing.join(', ')}.`,
        503,
        'CREDENTIALS_MISSING',
      );
    }

    return {
      apiKey: process.env.ANGEL_API_KEY!.trim(),
      clientCode: process.env.ANGEL_CLIENT_CODE!.trim(),
      mpin: process.env.ANGEL_MPIN!.trim(),
      totpSecret: process.env.ANGEL_TOTP_SECRET!.trim(),
    };
  }

  private baseHeaders(apiKey: string, jwtToken?: string): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-UserType': 'USER',
      'X-SourceID': 'WEB',
      'X-ClientLocalIP': '127.0.0.1',
      'X-ClientPublicIP': '127.0.0.1',
      'X-MACAddress': '00:00:00:00:00:00',
      'X-PrivateKey': apiKey,
    };
    if (jwtToken) {
      headers.Authorization = `Bearer ${jwtToken}`;
    }
    return headers;
  }

  private async enqueueRateLimited<T>(
    fn: () => Promise<T>,
    priority: 'high' | 'background' = 'high',
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const task = async () => {
        try {
          const now = Date.now();
          const targetAt = Math.max(this.lastRequestAtMs + this.minSpacingMs, this.cooldownUntilMs);
          const waitMs = Math.max(0, targetAt - now);
          if (waitMs > 0) {
            await new Promise((r) => setTimeout(r, waitMs));
          }
          this.lastRequestAtMs = Date.now();
          resolve(await fn());
        } catch (err) {
          reject(err);
        }
      };

      if (priority === 'high') {
        this.highQueue.push(task);
      } else {
        this.bgQueue.push(task);
      }
      void this.drainQueue();
    });
  }

  private async drainQueue() {
    if (this.queueRunning) return;
    this.queueRunning = true;
    try {
      while (this.highQueue.length > 0 || this.bgQueue.length > 0) {
        const next = this.highQueue.shift() || this.bgQueue.shift();
        if (next) {
          await next();
        }
      }
    } finally {
      this.queueRunning = false;
    }
  }

  private async ensureSession(forceRelogin = false): Promise<SessionState> {
    const todayIst = getCurrentIstDay();
    if (!forceRelogin && this.session && this.session.istDay === todayIst) {
      return this.session;
    }
    if (this.loginInFlight) {
      return this.loginInFlight;
    }

    this.loginInFlight = this.login().finally(() => {
      this.loginInFlight = null;
    });
    return this.loginInFlight;
  }

  private async login(): Promise<SessionState> {
    const creds = this.getCredentials();
    let totp: string;
    try {
      totp = generateTotp(creds.totpSecret);
    } catch (err) {
      throw new AngelApiError(
        err instanceof Error ? err.message : 'Invalid ANGEL_TOTP_SECRET.',
        500,
        'INVALID_TOTP_SECRET',
      );
    }

    const res = await fetch(`${ANGEL_BASE_URL}${LOGIN_PATH}`, {
      method: 'POST',
      headers: this.baseHeaders(creds.apiKey),
      body: JSON.stringify({
        clientcode: creds.clientCode,
        password: creds.mpin,
        totp,
      }),
      signal: AbortSignal.timeout(15_000),
    });

    const payload = (await res.json().catch(() => null)) as {
      status?: boolean;
      message?: string;
      errorcode?: string;
      data?: { jwtToken?: string; refreshToken?: string; feedToken?: string };
    } | null;

    if (!res.ok || !payload?.status || !payload.data?.jwtToken) {
      throw new AngelApiError(
        payload?.message || `Angel One login failed (HTTP ${res.status}).`,
        res.status === 401 ? 401 : 502,
        payload?.errorcode || 'LOGIN_FAILED',
      );
    }

    const state: SessionState = {
      jwtToken: payload.data.jwtToken,
      refreshToken: payload.data.refreshToken || '',
      feedToken: payload.data.feedToken || '',
      obtainedAtMs: Date.now(),
      istDay: getCurrentIstDay(),
    };
    this.session = state;
    return state;
  }

  async fetchOneMinuteCandles(params: {
    exchange: AngelExchange;
    symboltoken: string;
    date: string;     // YYYY-MM-DD (IST)
    fromTime: string; // HH:mm (IST)
    toTime: string;   // HH:mm (IST)
    priority?: 'high' | 'background';
  }): Promise<{ bars: CandleBar[]; quality: CandleQualityReport }> {
    const creds = this.getCredentials();
    const fromdate = `${params.date} ${params.fromTime}`;
    const todate = `${params.date} ${params.toTime}`;
    const priority = params.priority ?? 'high';

    const runCall = async (): Promise<Array<[string, number, number, number, number, number]>> => {
      let forceRelogin = false;
      for (let attempt = 0; attempt <= 3; attempt++) {
        const session = await this.ensureSession(forceRelogin);
        forceRelogin = false;

        const outcome = await this.enqueueRateLimited(async () => {
          const res = await fetch(`${ANGEL_BASE_URL}${CANDLE_PATH}`, {
            method: 'POST',
            headers: this.baseHeaders(creds.apiKey, session.jwtToken),
            body: JSON.stringify({
              exchange: params.exchange,
              symboltoken: params.symboltoken,
              interval: 'ONE_MINUTE',
              fromdate,
              todate,
            }),
            signal: AbortSignal.timeout(20_000),
          });

          const payload = (await res.json().catch(() => null)) as {
            status?: boolean;
            message?: string;
            errorcode?: string;
            data?: Array<[string, number, number, number, number, number]> | null;
          } | null;

          return { status: res.status, ok: res.ok, payload };
        }, priority);

        const code = String(outcome.payload?.errorcode || '');
        if ((outcome.status === 401 || code === 'AG8001' || code === 'AG8002') && attempt < 2) {
          this.session = null;
          forceRelogin = true;
          continue;
        }

        if ((outcome.status === 429 || outcome.status === 403 || code === 'AB1004') && attempt < 3) {
          const delayMs = outcome.status === 403 ? 2_500 * (attempt + 1) : 1_200 * (attempt + 1);
          this.cooldownUntilMs = Math.max(this.cooldownUntilMs, Date.now() + delayMs);
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }

        if (!outcome.ok || !outcome.payload?.status) {
          throw new AngelApiError(
            outcome.payload?.message || `Angel One getCandleData failed (HTTP ${outcome.status}).`,
            502,
            code || 'CANDLE_FETCH_FAILED',
          );
        }

        return Array.isArray(outcome.payload.data) ? outcome.payload.data : [];
      }

      throw new AngelApiError('Angel One getCandleData exceeded retry attempts.', 502, 'CANDLE_FETCH_FAILED');
    };

    const rawRows = await runCall();

    const startMin = parseMinutes(params.fromTime);
    const endMin = parseMinutes(params.toTime);
    const dedup = new Map<number, CandleBar>();
    let droppedInvalidCount = 0;
    let droppedDuplicateCount = 0;
    let droppedOutOfWindowCount = 0;
    let zeroVolumeCount = 0;

    for (let i = 0; i < rawRows.length; i++) {
      const row = rawRows[i];
      if (!Array.isArray(row) || row.length < 6) {
        droppedInvalidCount++;
        continue;
      }

      const ts = String(row[0]);
      const epochMs = Date.parse(ts);
      const open = Number(row[1]);
      const high = Number(row[2]);
      const low = Number(row[3]);
      const close = Number(row[4]);
      const volume = Number(row[5]);

      if (
        !Number.isFinite(epochMs) ||
        !Number.isFinite(open) ||
        !Number.isFinite(high) ||
        !Number.isFinite(low) ||
        !Number.isFinite(close) ||
        !Number.isFinite(volume) ||
        open <= 0 ||
        high <= 0 ||
        low <= 0 ||
        close <= 0 ||
        high < low ||
        volume < 0
      ) {
        droppedInvalidCount++;
        continue;
      }

      const timeIst = formatTimeIst(epochMs);
      const minuteOfDay = parseMinutes(timeIst);
      if (minuteOfDay < startMin || minuteOfDay > endMin) {
        droppedOutOfWindowCount++;
        continue;
      }

      if (dedup.has(epochMs)) {
        droppedDuplicateCount++;
        continue;
      }

      if (volume === 0) {
        zeroVolumeCount++;
      }

      dedup.set(epochMs, {
        timestamp: ts,
        timeIst,
        epochMs,
        open,
        high,
        low,
        close,
        volume,
      });
    }

    const bars = Array.from(dedup.values()).sort((a, b) => a.epochMs - b.epochMs);
    const presentMinutes = new Set(bars.map((b) => b.timeIst));

    // Only flag missing minutes up to the last observed bar (for live intraday sessions)
    // or through the full requested endMin for completed sessions.
    const todayIst = getCurrentIstDay();
    const isToday = params.date === todayIst;
    const effectiveEndMin = isToday && bars.length > 0 ? Math.min(endMin, parseMinutes(bars[bars.length - 1].timeIst)) : endMin;

    const missingMinutes: string[] = [];
    let expectedSessionBars = 0;
    for (let m = startMin; m <= effectiveEndMin; m++) {
      expectedSessionBars++;
      const hhmm = formatMinutes(m);
      if (!presentMinutes.has(hhmm)) {
        missingMinutes.push(hhmm);
      }
    }

    return {
      bars,
      quality: {
        rawCount: rawRows.length,
        validCount: bars.length,
        droppedInvalidCount,
        droppedDuplicateCount,
        droppedOutOfWindowCount,
        zeroVolumeCount,
        expectedSessionBars,
        missingMinutes: missingMinutes.slice(0, 60),
        firstBarIst: bars.length ? bars[0].timeIst : null,
        lastBarIst: bars.length ? bars[bars.length - 1].timeIst : null,
      },
    };
  }

  /**
   * Fetches multi-day ONE_MINUTE candles in safe 20-calendar-day chunks
   * respecting Angel One's per-request span limit and rate limiter.
   */
  async fetchOneMinuteCandlesRange(params: {
    exchange: AngelExchange;
    symboltoken: string;
    fromDate: string; // YYYY-MM-DD (IST)
    toDate: string;   // YYYY-MM-DD (IST)
    fromTime: string; // HH:mm (IST)
    toTime: string;   // HH:mm (IST)
    priority?: 'high' | 'background';
    chunkSpanDays?: number;
    interval?: 'ONE_MINUTE' | 'FIVE_MINUTE';
    shouldCancel?: () => boolean;
  }): Promise<{
    sessions: Array<{ date: string; bars: CandleBar[] }>;
    chunkCount: number;
    totalRawBars: number;
    totalValidBars: number;
    droppedInvalidCount: number;
    droppedDuplicateCount: number;
  }> {
    const creds = this.getCredentials();
    const priority = params.priority ?? 'high';
    const startMin = parseMinutes(params.fromTime);
    const endMin = parseMinutes(params.toTime);
    const spanOffset = Math.max(0, Math.min(29, (params.chunkSpanDays ?? 29) - 1));

    const chunks: Array<{ from: string; to: string }> = [];
    let cursor = params.fromDate;
    while (cursor <= params.toDate) {
      const candidateEnd = shiftDateIso(cursor, spanOffset);
      const chunkEnd = candidateEnd < params.toDate ? candidateEnd : params.toDate;
      chunks.push({ from: cursor, to: chunkEnd });
      cursor = shiftDateIso(chunkEnd, 1);
    }

    const fetchChunk = async (
      from: string,
      to: string,
    ): Promise<Array<[string, number, number, number, number, number]>> => {
      let forceRelogin = false;
      for (let attempt = 0; attempt <= 3; attempt++) {
        if (params.shouldCancel?.()) {
          throw new AngelApiError('Cancelled by user.', 499, 'CANCELLED');
        }
        const session = await this.ensureSession(forceRelogin);
        forceRelogin = false;

        const outcome = await this.enqueueRateLimited(async () => {
          const res = await fetch(`${ANGEL_BASE_URL}${CANDLE_PATH}`, {
            method: 'POST',
            headers: this.baseHeaders(creds.apiKey, session.jwtToken),
            body: JSON.stringify({
              exchange: params.exchange,
              symboltoken: params.symboltoken,
              interval: params.interval ?? 'ONE_MINUTE',
              fromdate: `${from} ${params.fromTime}`,
              todate: `${to} ${params.toTime}`,
            }),
            signal: AbortSignal.timeout(25_000),
          });

          const payload = (await res.json().catch(() => null)) as {
            status?: boolean;
            message?: string;
            errorcode?: string;
            data?: Array<[string, number, number, number, number, number]> | null;
          } | null;

          return { status: res.status, ok: res.ok, payload };
        }, priority);

        const code = String(outcome.payload?.errorcode || '');
        if ((outcome.status === 401 || code === 'AG8001' || code === 'AG8002') && attempt < 2) {
          this.session = null;
          forceRelogin = true;
          continue;
        }

        const maxThrottleAttempts = priority === 'background' ? 1 : 3;
        if ((outcome.status === 429 || outcome.status === 403 || code === 'AB1004') && attempt < maxThrottleAttempts) {
          const delayMs =
            priority === 'background'
              ? 3_000
              : outcome.status === 403
                ? 3_000 * (attempt + 1)
                : 1_200 * (attempt + 1);
          this.cooldownUntilMs = Math.max(this.cooldownUntilMs, Date.now() + Math.min(delayMs, 8_000));
          if (params.shouldCancel?.()) {
            throw new AngelApiError('Cancelled by user.', 499, 'CANCELLED');
          }
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }

        if (!outcome.ok || !outcome.payload?.status) {
          throw new AngelApiError(
            outcome.payload?.message || `Angel One historical chunk failed (HTTP ${outcome.status}).`,
            502,
            code || 'CANDLE_RANGE_FAILED',
          );
        }

        return Array.isArray(outcome.payload.data) ? outcome.payload.data : [];
      }

      throw new AngelApiError('Angel One historical chunk exceeded retry attempts.', 502, 'CANDLE_RANGE_FAILED');
    };

    const byDate = new Map<string, Map<number, CandleBar>>();
    let totalRawBars = 0;
    let totalValidBars = 0;
    let droppedInvalidCount = 0;
    let droppedDuplicateCount = 0;

    for (const chunk of chunks) {
      if (params.shouldCancel?.()) {
        throw new AngelApiError('Cancelled by user.', 499, 'CANCELLED');
      }
      const rows = await fetchChunk(chunk.from, chunk.to);
      totalRawBars += rows.length;

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!Array.isArray(row) || row.length < 6) {
          droppedInvalidCount++;
          continue;
        }

        const ts = String(row[0]);
        const epochMs = Date.parse(ts);
        const open = Number(row[1]);
        const high = Number(row[2]);
        const low = Number(row[3]);
        const close = Number(row[4]);
        const volume = Number(row[5]);

        if (
          !Number.isFinite(epochMs) ||
          !Number.isFinite(open) ||
          !Number.isFinite(high) ||
          !Number.isFinite(low) ||
          !Number.isFinite(close) ||
          !Number.isFinite(volume) ||
          open <= 0 ||
          high <= 0 ||
          low <= 0 ||
          close <= 0 ||
          high < low ||
          volume < 0
        ) {
          droppedInvalidCount++;
          continue;
        }

        const timeIst = formatTimeIst(epochMs);
        const minuteOfDay = parseMinutes(timeIst);
        if (minuteOfDay < startMin || minuteOfDay > endMin) {
          continue;
        }

        const dayIst = formatDateIst(epochMs);
        let dayMap = byDate.get(dayIst);
        if (!dayMap) {
          dayMap = new Map<number, CandleBar>();
          byDate.set(dayIst, dayMap);
        }

        if (dayMap.has(epochMs)) {
          droppedDuplicateCount++;
          continue;
        }

        dayMap.set(epochMs, {
          timestamp: ts,
          timeIst,
          epochMs,
          open,
          high,
          low,
          close,
          volume,
        });
        totalValidBars++;
      }
    }

    const sessions = Array.from(byDate.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, map]) => ({
        date,
        bars: Array.from(map.values()).sort((a, b) => a.epochMs - b.epochMs),
      }))
      .filter((s) => s.bars.length > 0);

    return {
      sessions,
      chunkCount: chunks.length,
      totalRawBars,
      totalValidBars,
      droppedInvalidCount,
      droppedDuplicateCount,
    };
  }
}

export const angelClient = new AngelClient();
