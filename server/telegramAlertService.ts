import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { computeMultiSessionCvd, type ChartTimeframe } from '../src/lib/cvd.ts';
import { computeChartDivergences, type ChartDivergenceMark } from '../src/lib/cvdDivergence.ts';
import { liveEngine, type LiveEngineSnapshot } from './liveEngine.ts';

const STATE_FILE = path.resolve(process.cwd(), 'data', 'store', 'telegram-alerts.json');
const TELEGRAM_API_HOST = 'https://api.telegram.org';
const ALLOWED_TIMEFRAMES: readonly ChartTimeframe[] = [1, 3, 5, 15, 30, 60];
const MAX_SENT_KEYS = 1500;
const MAX_ALERT_LOGS = 60;
const MIN_EVAL_INTERVAL_MS = 3_000;
const SEND_SPACING_MS = 350;
const SEND_TIMEOUT_MS = 10_000;

export interface TelegramAlertConfig {
  enabled: boolean;
  enableSlope: boolean;
  enablePivot: boolean;
  timeframes: ChartTimeframe[];
  minR2: number; // 0..0.99 filter for SLOPE signals (0 = send all chart SLOPE signals)
  cooldownSec: number; // 0..3600 per (timeframe, source, side) anti-spam cooldown
  sendInvalidations: boolean;
  marketHoursOnly: boolean;
}

export interface TelegramAlertLogItem {
  id: string;
  sentAtIso: string;
  istTime: string;
  sessionDate: string;
  timeframe: ChartTimeframe | null;
  source: 'SLOPE' | 'PIVOT' | 'TEST';
  side: 'BULLISH' | 'BEARISH' | 'INFO';
  label: string;
  priceText: string;
  status: 'SENT' | 'FAILED' | 'SKIPPED';
  detail: string;
}

export interface TelegramStatusSnapshot {
  configured: boolean;
  missingKeys: string[];
  config: TelegramAlertConfig;
  symbol: string;
  marketPhase: string;
  seededForDay: string | null;
  sentCountToday: number;
  lastSentIst: string | null;
  lastError: string | null;
  lastCheckIst: string | null;
  activeQueueSize: number;
  recentAlerts: TelegramAlertLogItem[];
}

interface PersistedTelegramState {
  version: 1;
  config: TelegramAlertConfig;
  seededForDay: string | null;
  sentKeys: string[];
  invalidatedKeys: string[];
  sentCountDay: string;
  sentCountToday: number;
  lastSentIst: string | null;
  recentAlerts: TelegramAlertLogItem[];
}

interface QueueEntry {
  text: string;
  logBase: Omit<TelegramAlertLogItem, 'id' | 'sentAtIso' | 'status' | 'detail'>;
  onSuccess?: () => void;
}

const DEFAULT_CONFIG: TelegramAlertConfig = {
  enabled: true,
  enableSlope: true,
  enablePivot: true,
  timeframes: [5],
  minR2: 0,
  cooldownSec: 120,
  sendInvalidations: false,
  marketHoursOnly: true,
};

function getIstParts(ms = Date.now()): { istDay: string; istTime: string; minuteOfDay: number } {
  const ist = new Date(ms + 330 * 60 * 1000);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const d = String(ist.getUTCDate()).padStart(2, '0');
  const hNum = ist.getUTCHours();
  const mNum = ist.getUTCMinutes();
  const hh = String(hNum).padStart(2, '0');
  const mm = String(mNum).padStart(2, '0');
  const ss = String(ist.getUTCSeconds()).padStart(2, '0');
  return { istDay: `${y}-${m}-${d}`, istTime: `${hh}:${mm}:${ss}`, minuteOfDay: hNum * 60 + mNum };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sanitizeErrorText(msg: string, token: string): string {
  if (!token) return msg.slice(0, 220);
  return msg.split(token).join('[REDACTED]').slice(0, 220);
}

function fmtPrice(v: number): string {
  return Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtCvd(v: number): string {
  const abs = Math.abs(v);
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}K`;
  return `${sign}${Math.round(abs).toLocaleString('en-IN')}`;
}

function tfLabel(tf: ChartTimeframe): string {
  return tf === 60 ? '1h' : `${tf}m`;
}

function readCredentials(): { token: string; chatId: string; missingKeys: string[] } {
  const token = String(process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
  const chatId = String(process.env.TELEGRAM_CHAT_ID ?? '').trim();
  const missingKeys: string[] = [];
  if (!token) missingKeys.push('TELEGRAM_BOT_TOKEN');
  if (!chatId) missingKeys.push('TELEGRAM_CHAT_ID');
  return { token, chatId, missingKeys };
}

function markKey(tf: ChartTimeframe, m: ChartDivergenceMark): string {
  return `${m.sessionDate}|${tf}|${m.source}|${m.kind}|${m.side}|${m.time1}|${m.time2}`;
}

function formatSignalMessage(params: {
  symbol: string;
  tf: ChartTimeframe;
  mark: ChartDivergenceMark;
  ltp: number | null;
  invalidated?: boolean;
}): string {
  const { symbol, tf, mark, ltp, invalidated } = params;
  const isBull = mark.side === 'BULLISH';
  const dirIcon = invalidated ? '⚠️' : isBull ? '🟢' : '🔴';
  const sideText = isBull ? 'BULLISH' : 'BEARISH';
  const sourceText = mark.source === 'SLOPE' ? 'SLOPE' : 'PIVOT';
  const kindText =
    mark.kind === 'SLOPE_ABS'
      ? 'Absorption Slope'
      : mark.kind === 'ABSORPTION'
        ? 'Absorption'
        : 'Exhaustion';

  const header = invalidated
    ? `${dirIcon} <b>NIFTY ${escapeHtml(sourceText)} INVALIDATED</b> (${escapeHtml(tfLabel(tf))})`
    : `${dirIcon} <b>NIFTY ${escapeHtml(sourceText)} ${escapeHtml(sideText)}</b> (${escapeHtml(tfLabel(tf))})`;

  const lines = [
    header,
    `Contract: <code>${escapeHtml(symbol)}</code>`,
    `Signal: <b>${escapeHtml(mark.label)}</b> · ${escapeHtml(kindText)}`,
    `Window: ${escapeHtml(mark.time1Ist)} → ${escapeHtml(mark.time2Ist)} IST`,
    `Price: ${escapeHtml(fmtPrice(mark.price1))} → ${escapeHtml(fmtPrice(mark.price2))}`,
    `CVD: ${escapeHtml(fmtCvd(mark.cvd1))} → ${escapeHtml(fmtCvd(mark.cvd2))}`,
  ];

  const stats: string[] = [];
  if (typeof mark.r2 === 'number' && Number.isFinite(mark.r2)) {
    stats.push(`R² ${mark.r2.toFixed(2)}`);
  }
  if (typeof mark.cvdRatioPct === 'number' && Number.isFinite(mark.cvdRatioPct)) {
    stats.push(`CVD ${mark.cvdRatioPct > 0 ? '+' : ''}${mark.cvdRatioPct}%`);
  }
  if (ltp !== null && Number.isFinite(ltp) && ltp > 0) {
    stats.push(`LTP ${fmtPrice(ltp)}`);
  }
  if (stats.length > 0) {
    lines.push(escapeHtml(stats.join(' · ')));
  }

  return lines.join('\n');
}

class TelegramAlertService extends EventEmitter {
  private config: TelegramAlertConfig = { ...DEFAULT_CONFIG };
  private sentKeys = new Set<string>();
  private invalidatedKeys = new Set<string>();
  private seededForDay: string | null = null;
  private sentCountDay = '';
  private sentCountToday = 0;
  private lastSentIst: string | null = null;
  private lastError: string | null = null;
  private lastCheckIst: string | null = null;
  private recentAlerts: TelegramAlertLogItem[] = [];
  private lastSideSentMs = new Map<string, number>();

  private queue: QueueEntry[] = [];
  private draining = false;
  private started = false;
  private lastEvalMs = 0;
  private lastScannedSig = '';
  private onLiveUpdateBound: (snap: LiveEngineSnapshot) => void;

  constructor() {
    super();
    this.onLiveUpdateBound = (snap) => {
      this.evaluate(snap);
    };
    this.loadFromDisk();
  }

  private loadFromDisk() {
    try {
      if (!fs.existsSync(STATE_FILE)) return;
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as Partial<PersistedTelegramState>;
      if (raw.config) {
        this.config = this.sanitizeConfig(raw.config, DEFAULT_CONFIG);
      }
      if (typeof raw.seededForDay === 'string') {
        this.seededForDay = raw.seededForDay;
      }
      if (Array.isArray(raw.sentKeys)) {
        for (const k of raw.sentKeys.slice(-MAX_SENT_KEYS)) {
          if (typeof k === 'string') this.sentKeys.add(k);
        }
      }
      if (Array.isArray(raw.invalidatedKeys)) {
        for (const k of raw.invalidatedKeys.slice(-MAX_SENT_KEYS)) {
          if (typeof k === 'string') this.invalidatedKeys.add(k);
        }
      }
      if (typeof raw.sentCountDay === 'string') this.sentCountDay = raw.sentCountDay;
      if (typeof raw.sentCountToday === 'number' && Number.isFinite(raw.sentCountToday)) {
        this.sentCountToday = raw.sentCountToday;
      }
      if (typeof raw.lastSentIst === 'string') this.lastSentIst = raw.lastSentIst;
      if (Array.isArray(raw.recentAlerts)) {
        this.recentAlerts = raw.recentAlerts.slice(0, MAX_ALERT_LOGS);
      }
    } catch {
      // start fresh cleanly
    }
  }

  private saveToDisk() {
    try {
      fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
      const tmp = `${STATE_FILE}.tmp`;
      const payload: PersistedTelegramState = {
        version: 1,
        config: this.config,
        seededForDay: this.seededForDay,
        sentKeys: Array.from(this.sentKeys).slice(-MAX_SENT_KEYS),
        invalidatedKeys: Array.from(this.invalidatedKeys).slice(-MAX_SENT_KEYS),
        sentCountDay: this.sentCountDay,
        sentCountToday: this.sentCountToday,
        lastSentIst: this.lastSentIst,
        recentAlerts: this.recentAlerts.slice(0, MAX_ALERT_LOGS),
      };
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, STATE_FILE);
    } catch {
      // non-fatal
    }
  }

  private sanitizeConfig(input: Partial<TelegramAlertConfig>, base: TelegramAlertConfig): TelegramAlertConfig {
    let timeframes = base.timeframes;
    if (Array.isArray(input.timeframes)) {
      const valid = Array.from(
        new Set(
          input.timeframes
            .map((v) => Number(v))
            .filter((v): v is ChartTimeframe => (ALLOWED_TIMEFRAMES as readonly number[]).includes(v)),
        ),
      ).sort((a, b) => a - b);
      if (valid.length > 0) {
        timeframes = valid;
      }
    }
    const rawMinR2 = typeof input.minR2 === 'number' && Number.isFinite(input.minR2) ? input.minR2 : base.minR2;
    const rawCooldown =
      typeof input.cooldownSec === 'number' && Number.isFinite(input.cooldownSec) ? input.cooldownSec : base.cooldownSec;

    return {
      enabled: typeof input.enabled === 'boolean' ? input.enabled : base.enabled,
      enableSlope: typeof input.enableSlope === 'boolean' ? input.enableSlope : base.enableSlope,
      enablePivot: typeof input.enablePivot === 'boolean' ? input.enablePivot : base.enablePivot,
      timeframes,
      minR2: Math.max(0, Math.min(0.99, Math.round(rawMinR2 * 100) / 100)),
      cooldownSec: Math.max(0, Math.min(3600, Math.round(rawCooldown))),
      sendInvalidations: typeof input.sendInvalidations === 'boolean' ? input.sendInvalidations : base.sendInvalidations,
      marketHoursOnly: typeof input.marketHoursOnly === 'boolean' ? input.marketHoursOnly : base.marketHoursOnly,
    };
  }

  private pushLog(item: TelegramAlertLogItem) {
    this.recentAlerts.unshift(item);
    if (this.recentAlerts.length > MAX_ALERT_LOGS) {
      this.recentAlerts.length = MAX_ALERT_LOGS;
    }
    this.saveToDisk();
    this.emit('update', this.getStatus());
  }

  private rememberKey(set: Set<string>, key: string) {
    set.add(key);
    if (set.size > MAX_SENT_KEYS) {
      const oldest = set.values().next().value;
      if (typeof oldest === 'string') set.delete(oldest);
    }
  }

  start() {
    if (this.started) return;
    this.started = true;
    liveEngine.on('update', this.onLiveUpdateBound);
    // Initial baseline evaluation so already-existing signals aren't flooded
    this.evaluate(liveEngine.getSnapshot(), true);
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    liveEngine.off('update', this.onLiveUpdateBound);
  }

  getStatus(): TelegramStatusSnapshot {
    const { missingKeys } = readCredentials();
    const live = liveEngine.getSnapshot();
    const { istDay } = getIstParts();
    const sentToday = this.sentCountDay === istDay ? this.sentCountToday : 0;

    return {
      configured: missingKeys.length === 0,
      missingKeys,
      config: { ...this.config, timeframes: [...this.config.timeframes] },
      symbol: live.instrument?.symbol ?? 'NIFTY1!',
      marketPhase: live.marketPhase,
      seededForDay: this.seededForDay,
      sentCountToday: sentToday,
      lastSentIst: this.lastSentIst,
      lastError: this.lastError,
      lastCheckIst: this.lastCheckIst,
      activeQueueSize: this.queue.length,
      recentAlerts: this.recentAlerts.slice(0, 30),
    };
  }

  updateConfig(patch: Partial<TelegramAlertConfig>): TelegramStatusSnapshot {
    this.config = this.sanitizeConfig(patch, this.config);
    // Force a fresh baseline re-check on next live update when timeframes change
    this.lastScannedSig = '';
    this.saveToDisk();
    this.emit('update', this.getStatus());
    return this.getStatus();
  }

  async sendTestAlert(): Promise<{ ok: boolean; error?: string; status: TelegramStatusSnapshot }> {
    const { token, chatId, missingKeys } = readCredentials();
    if (missingKeys.length > 0) {
      const error = `Missing ${missingKeys.join(' and ')} in AI Studio Secrets.`;
      this.lastError = error;
      return { ok: false, error, status: this.getStatus() };
    }

    const live = liveEngine.getSnapshot();
    const ist = getIstParts();
    const symbol = live.instrument?.symbol ?? 'NIFTY1!';
    const tfs = this.config.timeframes.map(tfLabel).join(', ');
    const enabledKinds = [
      this.config.enableSlope ? 'SLOPE' : null,
      this.config.enablePivot ? 'PIVOT' : null,
    ]
      .filter(Boolean)
      .join(' + ') || 'None';

    const text = [
      '✅ <b>ProfileCheck Telegram Alerts Connected</b>',
      `Instrument: <code>${escapeHtml(symbol)}</code>`,
      `Signals: <b>${escapeHtml(enabledKinds)}</b>`,
      `Timeframes: ${escapeHtml(tfs)}`,
      live.liveLtp ? `Current LTP: ${escapeHtml(fmtPrice(live.liveLtp))}` : '',
      `Checked at ${escapeHtml(ist.istTime)} IST`,
    ]
      .filter(Boolean)
      .join('\n');

    const res = await this.deliverMessage(token, chatId, text);
    const logItem: TelegramAlertLogItem = {
      id: `TG_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      sentAtIso: new Date().toISOString(),
      istTime: ist.istTime,
      sessionDate: ist.istDay,
      timeframe: null,
      source: 'TEST',
      side: 'INFO',
      label: 'Test Alert',
      priceText: live.liveLtp ? fmtPrice(live.liveLtp) : '—',
      status: res.ok ? 'SENT' : 'FAILED',
      detail: res.ok ? 'Delivered to Telegram chat' : res.error || 'Delivery failed',
    };

    if (res.ok) {
      this.lastError = null;
      this.lastSentIst = ist.istTime;
    } else {
      this.lastError = res.error || 'Failed to deliver Telegram message.';
    }
    this.pushLog(logItem);
    return { ok: res.ok, error: res.ok ? undefined : this.lastError ?? undefined, status: this.getStatus() };
  }

  private evaluate(snap: LiveEngineSnapshot, forceSeed = false) {
    const now = Date.now();
    if (!forceSeed && now - this.lastEvalMs < MIN_EVAL_INTERVAL_MS) return;

    const scan = snap.scan;
    const inst = snap.instrument;
    if (!scan || !inst || scan.latestSessionBars.length < 8) return;

    const latestBars = scan.latestSessionBars;
    const lastBar = latestBars[latestBars.length - 1];
    const sig = [
      inst.exch_seg,
      inst.token,
      scan.latestSessionDate,
      latestBars.length,
      lastBar ? `${lastBar.epochMs}:${lastBar.high}:${lastBar.low}:${lastBar.close}:${lastBar.volume}` : '',
      this.config.timeframes.join(','),
      this.config.enableSlope ? '1' : '0',
      this.config.enablePivot ? '1' : '0',
      this.config.minR2,
      this.config.sendInvalidations ? '1' : '0',
    ].join('|');

    if (!forceSeed && sig === this.lastScannedSig) return;
    this.lastEvalMs = now;
    this.lastScannedSig = sig;

    const ist = getIstParts(now);
    this.lastCheckIst = ist.istTime;

    const history = liveEngine.getChartHistory();
    if (!history || history.sessions.length === 0) return;

    // Keep today's session + the previous session for clean axis continuity
    const recentSessions = history.sessions.slice(-2);
    const activeDate = scan.latestSessionDate;
    const isFreshLiveOpen =
      !forceSeed &&
      snap.marketPhase === 'LIVE' &&
      activeDate === ist.istDay &&
      latestBars.length <= 20;
    const needsSeed = forceSeed || (this.seededForDay !== activeDate && !isFreshLiveOpen);
    const creds = readCredentials();
    const canSendLive =
      !needsSeed &&
      this.config.enabled &&
      creds.missingKeys.length === 0 &&
      (!this.config.marketHoursOnly || snap.marketPhase === 'LIVE');

    let dirty = false;

    for (const tf of this.config.timeframes) {
      const cvd = computeMultiSessionCvd({
        sessions: recentSessions.map((s) => ({ date: s.date, bars: s.bars })),
        lotsize: inst.lotsize,
        timeframe: tf,
        unit: 'shares',
        polarity: 'close_prev',
      });
      if (cvd.bars.length < 8) continue;

      const marks = computeChartDivergences({
        bars: cvd.bars,
        sessionBounds: cvd.sessionBounds,
        timeframe: tf,
        mode: 'both',
      });

      const lastBarIdx = cvd.bars.length - 1;
      for (const mark of marks) {
        if (mark.sessionDate !== activeDate) continue;
        if (mark.source === 'SLOPE' && !this.config.enableSlope) continue;
        if (mark.source === 'PIVOT' && !this.config.enablePivot) continue;
        if (mark.source === 'SLOPE' && this.config.minR2 > 0 && (mark.r2 ?? 0) < this.config.minR2) {
          continue;
        }
        // Only emit live SLOPE alerts once the ending candle has closed so mid-bar noise never disappears from the chart
        if (
          !needsSeed &&
          mark.source === 'SLOPE' &&
          snap.marketPhase === 'LIVE' &&
          activeDate === ist.istDay &&
          mark.bar2Idx === lastBarIdx
        ) {
          const endBar = cvd.bars[lastBarIdx];
          if (endBar && endBar.bucketStartMin + tf > ist.minuteOfDay) {
            continue;
          }
        }

        const key = markKey(tf, mark);

        if (needsSeed) {
          if (!this.sentKeys.has(key)) {
            this.rememberKey(this.sentKeys, key);
            dirty = true;
          }
          if (mark.invalidated && !this.invalidatedKeys.has(key)) {
            this.rememberKey(this.invalidatedKeys, key);
            dirty = true;
          }
          continue;
        }

        // Fresh signal detection
        if (!this.sentKeys.has(key) && !mark.invalidated) {
          if (!canSendLive) {
            // Do not spam backlog later if paused/after-hours/unconfigured
            this.rememberKey(this.sentKeys, key);
            dirty = true;
            continue;
          }

          const cdKey = `${tf}|${mark.source}|${mark.side}`;
          const lastCdMs = this.lastSideSentMs.get(cdKey) ?? 0;
          if (this.config.cooldownSec > 0 && now - lastCdMs < this.config.cooldownSec * 1000) {
            this.rememberKey(this.sentKeys, key);
            dirty = true;
            this.pushLog({
              id: `TG_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              sentAtIso: new Date().toISOString(),
              istTime: ist.istTime,
              sessionDate: mark.sessionDate,
              timeframe: tf,
              source: mark.source,
              side: mark.side,
              label: mark.label,
              priceText: `${fmtPrice(mark.price1)}→${fmtPrice(mark.price2)}`,
              status: 'SKIPPED',
              detail: `Cooldown active (${this.config.cooldownSec}s)`,
            });
            continue;
          }

          this.rememberKey(this.sentKeys, key);
          this.lastSideSentMs.set(cdKey, now);
          dirty = true;

          const text = formatSignalMessage({
            symbol: inst.symbol,
            tf,
            mark,
            ltp: snap.liveLtp,
            invalidated: false,
          });
          this.enqueue({
            text,
            logBase: {
              istTime: ist.istTime,
              sessionDate: mark.sessionDate,
              timeframe: tf,
              source: mark.source,
              side: mark.side,
              label: mark.label,
              priceText: `${fmtPrice(mark.price1)}→${fmtPrice(mark.price2)}`,
            },
            onSuccess: () => {
              const dayNow = getIstParts().istDay;
              if (this.sentCountDay !== dayNow) {
                this.sentCountDay = dayNow;
                this.sentCountToday = 0;
              }
              this.sentCountToday += 1;
              this.lastSentIst = getIstParts().istTime;
            },
          });
          continue;
        }

        // Optional invalidation alert for a previously alerted live signal
        if (
          this.config.sendInvalidations &&
          mark.invalidated &&
          this.sentKeys.has(key) &&
          !this.invalidatedKeys.has(key)
        ) {
          this.rememberKey(this.invalidatedKeys, key);
          dirty = true;
          if (canSendLive) {
            const text = formatSignalMessage({
              symbol: inst.symbol,
              tf,
              mark,
              ltp: snap.liveLtp,
              invalidated: true,
            });
            this.enqueue({
              text,
              logBase: {
                istTime: ist.istTime,
                sessionDate: mark.sessionDate,
                timeframe: tf,
                source: mark.source,
                side: mark.side,
                label: `${mark.label} Broken`,
                priceText: `${fmtPrice(mark.price1)}→${fmtPrice(mark.price2)}`,
              },
            });
          }
        }
      }
    }

    if (needsSeed || this.seededForDay !== activeDate) {
      this.seededForDay = activeDate;
      dirty = true;
    }

    if (dirty) {
      this.saveToDisk();
    }
  }

  private enqueue(entry: QueueEntry) {
    this.queue.push(entry);
    if (!this.draining) {
      void this.drainQueue();
    }
  }

  private async drainQueue() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const entry = this.queue.shift();
        if (!entry) break;
        const { token, chatId, missingKeys } = readCredentials();
        if (missingKeys.length > 0) {
          this.lastError = `Missing ${missingKeys.join(' and ')} in AI Studio Secrets.`;
          this.pushLog({
            id: `TG_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            sentAtIso: new Date().toISOString(),
            ...entry.logBase,
            status: 'FAILED',
            detail: this.lastError,
          });
          continue;
        }

        const res = await this.deliverMessage(token, chatId, entry.text);
        if (res.ok) {
          this.lastError = null;
          entry.onSuccess?.();
        } else {
          this.lastError = res.error || 'Telegram API error';
        }
        this.pushLog({
          id: `TG_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          sentAtIso: new Date().toISOString(),
          ...entry.logBase,
          status: res.ok ? 'SENT' : 'FAILED',
          detail: res.ok ? 'Delivered to Telegram' : this.lastError ?? 'Delivery failed',
        });

        const waitMs = res.retryAfterMs ? Math.min(10_000, res.retryAfterMs) : SEND_SPACING_MS;
        if (this.queue.length > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private async deliverMessage(
    token: string,
    chatId: string,
    text: string,
  ): Promise<{ ok: boolean; error?: string; retryAfterMs?: number }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    try {
      const url = `${TELEGRAM_API_HOST}/bot${encodeURIComponent(token)}/sendMessage`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
        signal: controller.signal,
      });

      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        description?: string;
        parameters?: { retry_after?: number };
      } | null;

      if (!res.ok || !body?.ok) {
        const retrySec = body?.parameters?.retry_after;
        const msg = body?.description ? sanitizeErrorText(body.description, token) : `HTTP ${res.status}`;
        return {
          ok: false,
          error: `Telegram error: ${msg}`,
          retryAfterMs: typeof retrySec === 'number' && retrySec > 0 ? retrySec * 1000 : undefined,
        };
      }
      return { ok: true };
    } catch (err) {
      const raw = err instanceof Error ? err.message : 'Network error sending Telegram alert.';
      return { ok: false, error: sanitizeErrorText(raw, token) };
    } finally {
      clearTimeout(timer);
    }
  }
}

export const telegramAlertService = new TelegramAlertService();
