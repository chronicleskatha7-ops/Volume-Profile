import fs from 'node:fs';
import path from 'node:path';

const SCRIP_MASTER_URLS = [
  'https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json',
  'https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json',
];
const SCRIP_CACHE_FILE = path.join(process.cwd(), 'data', 'store', 'scrip-master-cache.json');
const NIFTY_OPT_CACHE_FILE = path.join(process.cwd(), 'data', 'store', 'nifty-options-cache.json');
const REMOTE_RETRY_COOLDOWN_MS = 10 * 60_000;
const TARGET_NAME = 'NIFTY';
const TARGET_EXCH = 'NFO';
export const NIFTY_SPOT_TOKEN = '99926000';

interface RawScripEntry {
  token: string;
  symbol: string;
  name: string;
  expiry: string;
  strike: string;
  lotsize: string;
  instrumenttype: string;
  exch_seg: string;
  tick_size: string;
  freeze_qty?: string;
}

export interface InstrumentRecord {
  token: string;
  symbol: string;
  name: string;
  expiry: string;
  expirySortKey: number;
  lotsize: number;
  instrumenttype: string;
  exch_seg: string;
  rawTickSizePaise: number;
  tickSize: number;
  freezeQty: number;
  category: 'FUT' | 'EQ' | 'IDX';
}

export interface NiftyOptionRecord {
  token: string;
  symbol: string;
  name: string;
  expiry: string;
  expirySortKey: number;
  strike: number;
  optionType: 'CE' | 'PE';
  lotsize: number;
  tickSize: number;
  freezeQty: number;
  exch_seg: string;
}

export interface ScripMasterStatus {
  state: 'idle' | 'loading' | 'ready' | 'error';
  totalRawCount: number;
  indexedCount: number;
  optionsCount?: number;
  nearestOptionExpiry?: string | null;
  loadedAtIso: string | null;
  lastModifiedHeader: string | null;
  istDay: string | null;
  error: string | null;
}

const MONTH_MAP: Record<string, number> = {
  JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
  JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
};

const IST_OFFSET_MS = 330 * 60 * 1000;

function getCurrentIstDay(): string {
  const ist = new Date(Date.now() + IST_OFFSET_MS);
  const mm = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  return `${ist.getUTCFullYear()}-${mm}-${dd}`;
}

export function parseExpirySortKey(expiry: string): number {
  const m = /^(\d{2})([A-Z]{3})(\d{4})$/.exec((expiry || '').trim().toUpperCase());
  if (!m) return Number.MAX_SAFE_INTEGER;
  const day = Number(m[1]);
  const month = MONTH_MAP[m[2]];
  const year = Number(m[3]);
  if (month === undefined) return Number.MAX_SAFE_INTEGER;
  return Date.UTC(year, month, day);
}

function isNiftyFuture(rec: { exch_seg?: string; name?: string; instrumenttype?: string; category?: string }): boolean {
  return (
    String(rec.exch_seg || '').toUpperCase() === TARGET_EXCH &&
    String(rec.name || '').trim().toUpperCase() === TARGET_NAME &&
    (rec.category === 'FUT' || String(rec.instrumenttype || '').toUpperCase() === 'FUTIDX')
  );
}

class ScripMasterStore {
  private entries: InstrumentRecord[] = [];
  private byKey = new Map<string, InstrumentRecord>();
  private options: NiftyOptionRecord[] = [];
  private optionsByToken = new Map<string, NiftyOptionRecord>();
  private nearestOptionExpiry: string | null = null;
  private loadingPromise: Promise<void> | null = null;
  private lastRemoteFailAtMs = 0;
  private usingFallback = false;
  private status: ScripMasterStatus = {
    state: 'idle',
    totalRawCount: 0,
    indexedCount: 0,
    optionsCount: 0,
    nearestOptionExpiry: null,
    loadedAtIso: null,
    lastModifiedHeader: null,
    istDay: null,
    error: null,
  };

  getStatus(): ScripMasterStatus {
    return {
      ...this.status,
      optionsCount: this.options.length,
      nearestOptionExpiry: this.nearestOptionExpiry,
    };
  }

  getNearestOptionExpiry(): string | null {
    return this.nearestOptionExpiry;
  }

  private hasActiveOptionsForDay(todayIst: string): boolean {
    if (this.options.length === 0) return false;
    const [y, m, d] = todayIst.split('-').map(Number);
    const todayUtcMs = Date.UTC(y, m - 1, d);
    return this.options.some((o) => o.expirySortKey >= todayUtcMs);
  }

  async ensureLoaded(forceRefresh = false): Promise<void> {
    const todayIst = getCurrentIstDay();
    if (!forceRefresh && this.status.state === 'ready' && this.status.istDay === todayIst) {
      const hasActiveOpt = this.hasActiveOptionsForDay(todayIst);
      const cooldown = hasActiveOpt ? REMOTE_RETRY_COOLDOWN_MS : 60_000;
      if (!this.usingFallback || Date.now() - this.lastRemoteFailAtMs < cooldown) {
        return;
      }
    }
    if (this.loadingPromise) return this.loadingPromise;
    this.loadingPromise = this.fetchAndIndex(todayIst, forceRefresh).finally(() => {
      this.loadingPromise = null;
    });
    return this.loadingPromise;
  }

  private async fetchRawFromMirrors(): Promise<{ raw: RawScripEntry[]; lastModifiedHeader: string | null }> {
    let lastErr: unknown = null;
    for (const url of SCRIP_MASTER_URLS) {
      try {
        const res = await fetch(url, {
          headers: {
            Accept: 'application/json,text/plain,*/*',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Referer: 'https://smartapi.angelbroking.com/',
          },
          signal: AbortSignal.timeout(7_000),
        });
        if (!res.ok) throw new Error(`Angel One Scrip Master HTTP ${res.status}`);
        const lastModifiedHeader = res.headers.get('last-modified');
        const raw = (await res.json()) as RawScripEntry[];
        if (!Array.isArray(raw)) throw new Error('Unexpected Scrip Master payload format.');
        return { raw, lastModifiedHeader };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Failed to load Angel One Scrip Master.');
  }

  private async fetchAndIndex(todayIst: string, forceRefresh: boolean): Promise<void> {
    if (!forceRefresh && this.entries.length === 0) {
      this.loadCacheFromDisk();
    }

    this.status = {
      ...this.status,
      state: this.entries.length > 0 ? 'ready' : 'loading',
      error: null,
    };

    try {
      const { raw, lastModifiedHeader } = await this.fetchRawFromMirrors();
      const [ty, tm, td] = todayIst.split('-').map(Number);
      const todayUtcMs = Date.UTC(ty, tm - 1, td);
      const maxFutExpiryUtcMs = todayUtcMs + 130 * 86_400_000;
      const maxOptExpiryUtcMs = todayUtcMs + 45 * 86_400_000;

      const indexed: InstrumentRecord[] = [];
      const nextByKey = new Map<string, InstrumentRecord>();
      const candidateOpts: NiftyOptionRecord[] = [];

      for (let i = 0; i < raw.length; i++) {
        const item = raw[i];
        if (String(item.exch_seg || '').toUpperCase() !== TARGET_EXCH) continue;
        if (String(item.name || '').trim().toUpperCase() !== TARGET_NAME) continue;

        const type = String(item.instrumenttype || '').toUpperCase();
        const expirySortKey = parseExpirySortKey(item.expiry || '');
        if (expirySortKey < todayUtcMs) continue;

        const rawTickPaise = Number(item.tick_size);
        const tickSize = Number.isFinite(rawTickPaise) && rawTickPaise > 0 ? rawTickPaise / 100 : 0.05;
        const lotsize = Number.parseInt(item.lotsize || '1', 10);
        const freezeQty = Number.parseInt(item.freeze_qty || '0', 10);
        const token = String(item.token || '').trim();
        if (!token) continue;

        if (type === 'FUTIDX' && expirySortKey <= maxFutExpiryUtcMs) {
          const rec: InstrumentRecord = {
            token,
            symbol: String(item.symbol || ''),
            name: TARGET_NAME,
            expiry: String(item.expiry || ''),
            expirySortKey,
            lotsize: Number.isFinite(lotsize) && lotsize > 0 ? lotsize : 1,
            instrumenttype: 'FUTIDX',
            exch_seg: TARGET_EXCH,
            rawTickSizePaise: Number.isFinite(rawTickPaise) ? rawTickPaise : 0,
            tickSize,
            freezeQty: Number.isFinite(freezeQty) && freezeQty > 0 ? freezeQty : 0,
            category: 'FUT',
          };
          indexed.push(rec);
          nextByKey.set(`${TARGET_EXCH}:${rec.token}`, rec);
        } else if (type === 'OPTIDX' && expirySortKey <= maxOptExpiryUtcMs) {
          const sym = String(item.symbol || '');
          const upper = sym.toUpperCase();
          const optionType: 'CE' | 'PE' | null = upper.endsWith('CE') ? 'CE' : upper.endsWith('PE') ? 'PE' : null;
          if (!optionType) continue;
          const rawStrike = Number(item.strike);
          if (!Number.isFinite(rawStrike) || rawStrike <= 0) continue;
          candidateOpts.push({
            token,
            symbol: sym,
            name: TARGET_NAME,
            expiry: String(item.expiry || '').trim().toUpperCase(),
            expirySortKey,
            strike: Math.round((rawStrike / 100) * 100) / 100,
            optionType,
            lotsize: Number.isFinite(lotsize) && lotsize > 0 ? lotsize : 1,
            tickSize,
            freezeQty: Number.isFinite(freezeQty) && freezeQty > 0 ? freezeQty : 0,
            exch_seg: TARGET_EXCH,
          });
        }
      }

      indexed.sort((a, b) => a.expirySortKey - b.expirySortKey);

      // Keep nearest 2 active NIFTY option expiries so post-expiry rollover never goes blind on fallback
      let nearestOpts: NiftyOptionRecord[] = [];
      let nearestExp: string | null = null;
      if (candidateOpts.length > 0) {
        const expKeys = Array.from(new Set(candidateOpts.map((o) => o.expirySortKey))).sort((a, b) => a - b);
        const keepKeys = new Set(expKeys.slice(0, 2));
        nearestOpts = candidateOpts
          .filter((o) => keepKeys.has(o.expirySortKey))
          .sort((a, b) => a.expirySortKey - b.expirySortKey || a.strike - b.strike || a.optionType.localeCompare(b.optionType));
        nearestExp = nearestOpts[0]?.expiry ?? null;
      }

      const nextOptByTok = new Map<string, NiftyOptionRecord>();
      for (const o of nearestOpts) nextOptByTok.set(o.token, o);

      this.entries = indexed;
      this.byKey = nextByKey;
      this.options = nearestOpts;
      this.optionsByToken = nextOptByTok;
      this.nearestOptionExpiry = nearestExp;
      this.usingFallback = false;
      this.lastRemoteFailAtMs = 0;

      const loadedAtIso = new Date().toISOString();
      this.status = {
        state: 'ready',
        totalRawCount: raw.length,
        indexedCount: indexed.length,
        optionsCount: nearestOpts.length,
        nearestOptionExpiry: nearestExp,
        loadedAtIso,
        lastModifiedHeader,
        istDay: todayIst,
        error: null,
      };
      this.saveJsonAtomic(SCRIP_CACHE_FILE, {
        totalRawCount: raw.length,
        loadedAtIso,
        lastModifiedHeader,
        istDay: todayIst,
        entries: indexed,
      });
      if (nearestOpts.length > 0) {
        this.saveJsonAtomic(NIFTY_OPT_CACHE_FILE, {
          loadedAtIso,
          istDay: todayIst,
          expiry: nearestExp,
          options: nearestOpts,
        });
      }
    } catch (err) {
      this.lastRemoteFailAtMs = Date.now();
      if (this.entries.length === 0) this.loadCacheFromDisk();
      const msg = err instanceof Error ? err.message : 'Failed to load Angel One Scrip Master.';
      if (this.entries.length > 0) {
        this.usingFallback = true;
        this.status = {
          ...this.status,
          state: 'ready',
          istDay: todayIst,
          lastModifiedHeader: this.status.lastModifiedHeader || `Local cache (${msg})`,
          error: null,
        };
        return;
      }
      this.status = { ...this.status, state: 'error', error: msg };
      throw err;
    }
  }

  private saveJsonAtomic(filePath: string, payload: unknown): void {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, filePath);
    } catch {
      // non-fatal
    }
  }

  private loadCacheFromDisk(): void {
    try {
      if (fs.existsSync(SCRIP_CACHE_FILE)) {
        const raw = JSON.parse(fs.readFileSync(SCRIP_CACHE_FILE, 'utf8')) as {
          totalRawCount?: number;
          loadedAtIso?: string | null;
          lastModifiedHeader?: string | null;
          istDay?: string | null;
          entries?: InstrumentRecord[];
        };
        if (Array.isArray(raw.entries) && raw.entries.length > 0) {
          const filtered = raw.entries
            .filter((rec) => isNiftyFuture(rec) && Boolean(rec?.token))
            .sort((a, b) => a.expirySortKey - b.expirySortKey);
          if (filtered.length > 0) {
            const nextByKey = new Map<string, InstrumentRecord>();
            for (const rec of filtered) nextByKey.set(`${TARGET_EXCH}:${rec.token}`, rec);
            this.entries = filtered;
            this.byKey = nextByKey;
            this.status = {
              state: 'ready',
              totalRawCount: Number(raw.totalRawCount || filtered.length),
              indexedCount: filtered.length,
              loadedAtIso: raw.loadedAtIso ?? null,
              lastModifiedHeader: raw.lastModifiedHeader ?? null,
              istDay: raw.istDay ?? null,
              error: null,
            };
          }
        }
      }
    } catch {
      // ignore corrupted cache
    }

    try {
      if (fs.existsSync(NIFTY_OPT_CACHE_FILE)) {
        const rawOpt = JSON.parse(fs.readFileSync(NIFTY_OPT_CACHE_FILE, 'utf8')) as {
          expiry?: string | null;
          options?: NiftyOptionRecord[];
        };
        if (Array.isArray(rawOpt.options) && rawOpt.options.length > 0) {
          const nextByTok = new Map<string, NiftyOptionRecord>();
          for (const o of rawOpt.options) {
            if (o?.token && (o.optionType === 'CE' || o.optionType === 'PE')) {
              nextByTok.set(o.token, o);
            }
          }
          this.options = rawOpt.options;
          this.optionsByToken = nextByTok;
          this.nearestOptionExpiry = rawOpt.expiry ?? rawOpt.options[0]?.expiry ?? null;
        }
      }
    } catch {
      // ignore corrupted option cache
    }
  }

  getByExchangeToken(exchange: string, token: string): InstrumentRecord | null {
    return this.byKey.get(`${exchange.toUpperCase()}:${token}`) ?? null;
  }

  getOptionByToken(token: string): NiftyOptionRecord | null {
    return this.optionsByToken.get(token) ?? null;
  }

  getNearestActiveFuture(name = TARGET_NAME, exchange = TARGET_EXCH, todayIst = getCurrentIstDay()): InstrumentRecord | null {
    const targetName = name.trim().toUpperCase();
    const targetExch = exchange.trim().toUpperCase();
    const [y, m, d] = todayIst.split('-').map(Number);
    const todayUtcMs = Date.UTC(y, m - 1, d);
    for (let i = 0; i < this.entries.length; i++) {
      const r = this.entries[i];
      if (r.exch_seg === targetExch && r.name.toUpperCase() === targetName && r.expirySortKey >= todayUtcMs) {
        return r;
      }
    }
    return null;
  }

  /**
   * Returns ATM ± wing strikes (both CE and PE) from the nearest non-expired NIFTY option expiry.
   */
  getNiftyOptionWindow(spotPrice: number, wingStrikes = 3, todayIst = getCurrentIstDay()): {
    expiry: string | null;
    expirySortKey: number | null;
    atmStrike: number | null;
    strikes: number[];
    contracts: NiftyOptionRecord[];
  } {
    if (!Number.isFinite(spotPrice) || spotPrice <= 0 || this.options.length === 0) {
      return { expiry: null, expirySortKey: null, atmStrike: null, strikes: [], contracts: [] };
    }
    const [y, m, d] = todayIst.split('-').map(Number);
    const todayUtcMs = Date.UTC(y, m - 1, d);
    const active = this.options.filter((o) => o.expirySortKey >= todayUtcMs);
    if (active.length === 0) {
      return { expiry: null, expirySortKey: null, atmStrike: null, strikes: [], contracts: [] };
    }

    const minExp = Math.min(...active.map((o) => o.expirySortKey));
    const slice = active.filter((o) => o.expirySortKey === minExp);
    const expiry = slice[0]?.expiry ?? null;
    const uniqueStrikes = Array.from(new Set(slice.map((o) => o.strike))).sort((a, b) => a - b);
    if (uniqueStrikes.length === 0) {
      return { expiry: null, expirySortKey: null, atmStrike: null, strikes: [], contracts: [] };
    }

    let atmIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < uniqueStrikes.length; i++) {
      const diff = Math.abs(uniqueStrikes[i] - spotPrice);
      if (diff < bestDiff) {
        bestDiff = diff;
        atmIdx = i;
      }
    }

    const lo = Math.max(0, atmIdx - wingStrikes);
    const hi = Math.min(uniqueStrikes.length - 1, atmIdx + wingStrikes);
    const selectedStrikes = uniqueStrikes.slice(lo, hi + 1);
    const strikeSet = new Set(selectedStrikes);
    const contracts = slice.filter((o) => strikeSet.has(o.strike));

    return {
      expiry,
      expirySortKey: minExp,
      atmStrike: uniqueStrikes[atmIdx],
      strikes: selectedStrikes,
      contracts,
    };
  }
}

export const scripMaster = new ScripMasterStore();
