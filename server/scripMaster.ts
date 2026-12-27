import fs from 'node:fs';
import path from 'node:path';

const SCRIP_MASTER_URLS = [
  'https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json',
  'https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json',
];
const SCRIP_CACHE_FILE = path.join(process.cwd(), 'data', 'store', 'scrip-master-cache.json');
const OPTION_CACHE_FILE = path.join(process.cwd(), 'data', 'store', 'option-master-cache.json');
const RADAR_INDEX_FILE = path.join(process.cwd(), 'data', 'store', 'radar-index.json');
const REMOTE_RETRY_COOLDOWN_MS = 10 * 60_000;
const INCLUDE_INDEX_SYMBOLS = new Set(['NIFTY', 'BANKNIFTY']);

export interface RawScripEntry {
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

export interface OptionInstrumentRecord {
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
  loadedAtIso: string | null;
  lastModifiedHeader: string | null;
  istDay: string | null;
  error: string | null;
}

const MONTH_MAP: Record<string, number> = {
  JAN: 0,
  FEB: 1,
  MAR: 2,
  APR: 3,
  MAY: 4,
  JUN: 5,
  JUL: 6,
  AUG: 7,
  SEP: 8,
  OCT: 9,
  NOV: 10,
  DEC: 11,
};

const IST_OFFSET_MS = 330 * 60 * 1000;

function getCurrentIstDay(): string {
  const ist = new Date(Date.now() + IST_OFFSET_MS);
  const mm = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  return `${ist.getUTCFullYear()}-${mm}-${dd}`;
}

function parseExpirySortKey(expiry: string): number {
  const m = /^(\d{2})([A-Z]{3})(\d{4})$/.exec((expiry || '').trim().toUpperCase());
  if (!m) return Number.MAX_SAFE_INTEGER;
  const day = Number(m[1]);
  const month = MONTH_MAP[m[2]];
  const year = Number(m[3]);
  if (month === undefined) return Number.MAX_SAFE_INTEGER;
  return Date.UTC(year, month, day);
}

class ScripMasterStore {
  private entries: InstrumentRecord[] = [];
  private byKey = new Map<string, InstrumentRecord>();
  private optionsByName = new Map<string, OptionInstrumentRecord[]>();
  private optionsCount = 0;
  private loadingPromise: Promise<void> | null = null;
  private lastRemoteFailAtMs = 0;
  private usingFallback = false;
  private status: ScripMasterStatus = {
    state: 'idle',
    totalRawCount: 0,
    indexedCount: 0,
    optionsCount: 0,
    loadedAtIso: null,
    lastModifiedHeader: null,
    istDay: null,
    error: null,
  };

  getStatus(): ScripMasterStatus {
    return { ...this.status, optionsCount: this.optionsCount };
  }

  getOptionsCount(): number {
    return this.optionsCount;
  }

  async ensureLoaded(forceRefresh = false): Promise<void> {
    const todayIst = getCurrentIstDay();
    if (!forceRefresh && this.status.state === 'ready' && this.status.istDay === todayIst) {
      if (!this.usingFallback || Date.now() - this.lastRemoteFailAtMs < REMOTE_RETRY_COOLDOWN_MS) {
        return;
      }
    }
    if (this.loadingPromise) {
      return this.loadingPromise;
    }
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
          signal: AbortSignal.timeout(6_000),
        });
        if (!res.ok) {
          throw new Error(`Angel One Scrip Master HTTP ${res.status}`);
        }
        const lastModifiedHeader = res.headers.get('last-modified');
        const raw = (await res.json()) as RawScripEntry[];
        if (!Array.isArray(raw)) {
          throw new Error('Unexpected Scrip Master payload format.');
        }
        return { raw, lastModifiedHeader };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Failed to load Angel One Scrip Master.');
  }

  private async fetchAndIndex(todayIst: string, forceRefresh: boolean): Promise<void> {
    // Seed from local cache immediately so startup & search never block on slow/blocked mirrors
    if (!forceRefresh && this.entries.length === 0) {
      this.loadCacheFromDisk();
      if (this.entries.length === 0) {
        this.loadFallbackFromRadarIndex(todayIst);
      }
    }

    this.status = {
      ...this.status,
      state: this.entries.length > 0 ? 'ready' : 'loading',
      error: null,
    };

    try {
      const { raw, lastModifiedHeader } = await this.fetchRawFromMirrors();

      const indexed: InstrumentRecord[] = [];
      const nextByKey = new Map<string, InstrumentRecord>();
      const nextOptions: OptionInstrumentRecord[] = [];
      const nextOptionsByName = new Map<string, OptionInstrumentRecord[]>();
      const [ty, tm, td] = todayIst.split('-').map(Number);
      const todayUtcMs = Date.UTC(ty, tm - 1, td);
      const maxExpiryUtcMs = todayUtcMs + 100 * 86_400_000;
      const maxOptExpiryUtcMs = todayUtcMs + 75 * 86_400_000;

      for (let i = 0; i < raw.length; i++) {
        const item = raw[i];
        const seg = (item.exch_seg || '').toUpperCase();
        if (seg !== 'NFO') continue;
        const type = (item.instrumenttype || '').toUpperCase();
        const symbol = item.symbol || '';
        const nameUpper = String(item.name || '').trim().toUpperCase();
        if (!nameUpper || symbol.toUpperCase().includes('NSETEST') || nameUpper.includes('NSETEST')) continue;

        const expirySortKey = parseExpirySortKey(item.expiry || '');
        if (expirySortKey < todayUtcMs) continue;

        const rawTickPaise = Number(item.tick_size);
        const tickSize = Number.isFinite(rawTickPaise) && rawTickPaise > 0 ? rawTickPaise / 100 : 0.05;
        const lotsize = Number.parseInt(item.lotsize || '1', 10);
        const freezeQty = Number.parseInt(item.freeze_qty || '0', 10);

        if (type === 'FUTSTK' || type === 'FUTIDX') {
          if (expirySortKey > maxExpiryUtcMs) continue;
          const rec: InstrumentRecord = {
            token: String(item.token || ''),
            symbol,
            name: String(item.name || ''),
            expiry: String(item.expiry || ''),
            expirySortKey,
            lotsize: Number.isFinite(lotsize) && lotsize > 0 ? lotsize : 1,
            instrumenttype: type,
            exch_seg: seg,
            rawTickSizePaise: Number.isFinite(rawTickPaise) ? rawTickPaise : 0,
            tickSize,
            freezeQty: Number.isFinite(freezeQty) && freezeQty > 0 ? freezeQty : 0,
            category: 'FUT',
          };
          indexed.push(rec);
          nextByKey.set(`${seg}:${rec.token}`, rec);
        } else if (
          (type === 'OPTSTK' || (type === 'OPTIDX' && INCLUDE_INDEX_SYMBOLS.has(nameUpper))) &&
          expirySortKey <= maxOptExpiryUtcMs
        ) {
          const upperSym = symbol.toUpperCase();
          const optType: 'CE' | 'PE' | null = upperSym.endsWith('CE')
            ? 'CE'
            : upperSym.endsWith('PE')
              ? 'PE'
              : null;
          if (!optType) continue;
          const rawStrike = Number(item.strike);
          if (!Number.isFinite(rawStrike) || rawStrike <= 0) continue;
          const optRec: OptionInstrumentRecord = {
            token: String(item.token || ''),
            symbol,
            name: nameUpper,
            expiry: String(item.expiry || ''),
            expirySortKey,
            strike: Math.round((rawStrike / 100) * 100) / 100,
            optionType: optType,
            lotsize: Number.isFinite(lotsize) && lotsize > 0 ? lotsize : 1,
            tickSize,
            freezeQty: Number.isFinite(freezeQty) && freezeQty > 0 ? freezeQty : 0,
            exch_seg: seg,
          };
          nextOptions.push(optRec);
          let arr = nextOptionsByName.get(nameUpper);
          if (!arr) {
            arr = [];
            nextOptionsByName.set(nameUpper, arr);
          }
          arr.push(optRec);
        }
      }

      this.entries = indexed;
      this.byKey = nextByKey;
      this.optionsByName = nextOptionsByName;
      this.optionsCount = nextOptions.length;
      this.usingFallback = false;
      this.lastRemoteFailAtMs = 0;
      const loadedAtIso = new Date().toISOString();
      this.status = {
        state: 'ready',
        totalRawCount: raw.length,
        indexedCount: indexed.length,
        optionsCount: nextOptions.length,
        loadedAtIso,
        lastModifiedHeader,
        istDay: todayIst,
        error: null,
      };
      this.saveCacheToDisk({
        totalRawCount: raw.length,
        loadedAtIso,
        lastModifiedHeader,
        istDay: todayIst,
        entries: indexed,
      });
      this.saveOptionCacheToDisk({
        loadedAtIso,
        istDay: todayIst,
        options: nextOptions,
      });
    } catch (err) {
      this.lastRemoteFailAtMs = Date.now();
      if (this.entries.length === 0) {
        this.loadCacheFromDisk();
      }
      if (this.entries.length === 0) {
        this.loadFallbackFromRadarIndex(todayIst);
      }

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
        if (forceRefresh) {
          console.warn(`[scripMaster] live refresh unavailable (${msg}); keeping ${this.entries.length} cached futures.`);
        } else {
          console.info(`[scripMaster] live feed unavailable (${msg}); loaded ${this.entries.length} cached active futures.`);
        }
        return;
      }

      this.status = {
        ...this.status,
        state: 'error',
        error: msg,
      };
      throw err;
    }
  }

  private saveCacheToDisk(payload: {
    totalRawCount: number;
    loadedAtIso: string;
    lastModifiedHeader: string | null;
    istDay: string;
    entries: InstrumentRecord[];
  }): void {
    try {
      const dir = path.dirname(SCRIP_CACHE_FILE);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${SCRIP_CACHE_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, SCRIP_CACHE_FILE);
    } catch {
      // non-fatal cache write failure
    }
  }

  private loadCacheFromDisk(): void {
    try {
      if (!fs.existsSync(SCRIP_CACHE_FILE)) return;
      const raw = JSON.parse(fs.readFileSync(SCRIP_CACHE_FILE, 'utf8')) as {
        totalRawCount?: number;
        loadedAtIso?: string | null;
        lastModifiedHeader?: string | null;
        istDay?: string | null;
        entries?: InstrumentRecord[];
      };
      if (!Array.isArray(raw.entries) || raw.entries.length === 0) return;
      const filtered = raw.entries.filter(
        (rec) => rec?.exch_seg?.toUpperCase() === 'NFO' && rec?.category === 'FUT' && Boolean(rec?.token),
      );
      if (filtered.length === 0) return;
      const nextByKey = new Map<string, InstrumentRecord>();
      for (const rec of filtered) {
        nextByKey.set(`${rec.exch_seg.toUpperCase()}:${rec.token}`, rec);
      }
      this.entries = filtered;
      this.byKey = nextByKey;
      this.status = {
        state: 'ready',
        totalRawCount: Number(raw.totalRawCount || filtered.length),
        indexedCount: filtered.length,
        optionsCount: this.optionsCount,
        loadedAtIso: raw.loadedAtIso ?? null,
        lastModifiedHeader: raw.lastModifiedHeader ?? null,
        istDay: raw.istDay ?? null,
        error: null,
      };
    } catch {
      // ignore corrupted cache file
    }
    this.loadOptionCacheFromDisk();
  }

  private saveOptionCacheToDisk(payload: {
    loadedAtIso: string;
    istDay: string;
    options: OptionInstrumentRecord[];
  }): void {
    try {
      const dir = path.dirname(OPTION_CACHE_FILE);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${OPTION_CACHE_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, OPTION_CACHE_FILE);
    } catch {
      // non-fatal
    }
  }

  private loadOptionCacheFromDisk(): void {
    try {
      if (!fs.existsSync(OPTION_CACHE_FILE)) return;
      const raw = JSON.parse(fs.readFileSync(OPTION_CACHE_FILE, 'utf8')) as {
        options?: OptionInstrumentRecord[];
      };
      if (!Array.isArray(raw.options) || raw.options.length === 0) return;
      const nextByName = new Map<string, OptionInstrumentRecord[]>();
      let count = 0;
      for (const opt of raw.options) {
        if (!opt?.token || !opt?.name || (opt.optionType !== 'CE' && opt.optionType !== 'PE')) continue;
        const key = opt.name.toUpperCase();
        let arr = nextByName.get(key);
        if (!arr) {
          arr = [];
          nextByName.set(key, arr);
        }
        arr.push(opt);
        count++;
      }
      this.optionsByName = nextByName;
      this.optionsCount = count;
      this.status = { ...this.status, optionsCount: count };
    } catch {
      // ignore corrupt option cache
    }
  }

  /**
   * Finds the exact real Angel One NFO OPTSTK contract matching the underlying,
   * expiry (or nearest non-expired expiry), optionType (CE/PE), and strikeMode.
   */
  findNearestOptionContract(params: {
    name: string;
    expiry?: string;
    spot: number;
    optionType: 'CE' | 'PE';
    strikeMode: 'ATM' | 'ITM1' | 'OTM1';
    todayIst?: string;
  }): OptionInstrumentRecord | null {
    const key = params.name.trim().toUpperCase();
    const list = this.optionsByName.get(key);
    if (!list || list.length === 0) return null;

    const todayIst = params.todayIst ?? getCurrentIstDay();
    const [ty, tm, td] = todayIst.split('-').map(Number);
    const todayUtcMs = Date.UTC(ty, tm - 1, td);

    const active = list.filter(
      (o) => o.optionType === params.optionType && o.expirySortKey >= todayUtcMs,
    );
    if (active.length === 0) return null;

    // Prefer exact requested futures expiry; otherwise pick the nearest non-expired expiry
    const reqExpiry = (params.expiry || '').trim().toUpperCase();
    let expirySlice = reqExpiry
      ? active.filter((o) => o.expiry.toUpperCase() === reqExpiry)
      : [];
    if (expirySlice.length === 0) {
      const minExp = Math.min(...active.map((o) => o.expirySortKey));
      expirySlice = active.filter((o) => o.expirySortKey === minExp);
    }

    // Sort unique strikes ascending
    const uniqueSorted = [...expirySlice].sort((a, b) => a.strike - b.strike);
    if (uniqueSorted.length === 0) return null;

    let atmIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < uniqueSorted.length; i++) {
      const diff = Math.abs(uniqueSorted[i].strike - params.spot);
      if (diff < bestDiff) {
        bestDiff = diff;
        atmIdx = i;
      }
    }

    let targetIdx = atmIdx;
    if (params.strikeMode === 'ITM1') {
      targetIdx = params.optionType === 'CE' ? Math.max(0, atmIdx - 1) : Math.min(uniqueSorted.length - 1, atmIdx + 1);
    } else if (params.strikeMode === 'OTM1') {
      targetIdx = params.optionType === 'CE' ? Math.min(uniqueSorted.length - 1, atmIdx + 1) : Math.max(0, atmIdx - 1);
    }
    return uniqueSorted[targetIdx] ?? uniqueSorted[atmIdx];
  }

  private loadFallbackFromRadarIndex(todayIst: string): void {
    try {
      if (!fs.existsSync(RADAR_INDEX_FILE)) return;
      const raw = JSON.parse(fs.readFileSync(RADAR_INDEX_FILE, 'utf8')) as {
        updatedAtIso?: string | null;
        entries?: Record<string, {
          exch_seg?: string;
          token?: string;
          symbol?: string;
          name?: string;
          expiry?: string;
          tickSize?: number;
          lotsize?: number;
        }>;
      };
      const entryMap = raw.entries;
      if (!entryMap || typeof entryMap !== 'object') return;

      const [ty, tm, td] = todayIst.split('-').map(Number);
      const todayUtcMs = Date.UTC(ty, tm - 1, td);
      const byName = new Map<string, InstrumentRecord>();

      for (const item of Object.values(entryMap)) {
        const seg = String(item?.exch_seg || '').toUpperCase();
        const token = String(item?.token || '');
        const symbol = String(item?.symbol || '');
        const name = String(item?.name || '').trim().toUpperCase();
        const expiry = String(item?.expiry || '');
        if (seg !== 'NFO' || !token || !symbol || !name || name.includes('NSETEST')) continue;

        const expirySortKey = parseExpirySortKey(expiry);
        if (expirySortKey < todayUtcMs) continue;

        const tickSize = Number(item?.tickSize);
        const validTick = Number.isFinite(tickSize) && tickSize > 0 ? tickSize : 0.05;
        const lotsize = Number(item?.lotsize);
        const validLot = Number.isFinite(lotsize) && lotsize > 0 ? Math.round(lotsize) : 1;

        const rec: InstrumentRecord = {
          token,
          symbol,
          name,
          expiry,
          expirySortKey,
          lotsize: validLot,
          instrumenttype: 'FUTSTK',
          exch_seg: seg,
          rawTickSizePaise: Math.round(validTick * 100),
          tickSize: validTick,
          freezeQty: 0,
          category: 'FUT',
        };

        const existing = byName.get(name);
        if (!existing || rec.expirySortKey < existing.expirySortKey) {
          byName.set(name, rec);
        }
      }

      const fallbackEntries = Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
      if (fallbackEntries.length === 0) return;

      const nextByKey = new Map<string, InstrumentRecord>();
      for (const rec of fallbackEntries) {
        nextByKey.set(`${rec.exch_seg}:${rec.token}`, rec);
      }

      this.entries = fallbackEntries;
      this.byKey = nextByKey;
      const loadedAtIso = raw.updatedAtIso || new Date().toISOString();
      this.status = {
        state: 'ready',
        totalRawCount: fallbackEntries.length,
        indexedCount: fallbackEntries.length,
        loadedAtIso,
        lastModifiedHeader: 'Local radar cache (live HTTP 403)',
        istDay: todayIst,
        error: null,
      };
    } catch {
      // ignore fallback read errors
    }
  }

  getByExchangeToken(exchange: string, token: string): InstrumentRecord | null {
    return this.byKey.get(`${exchange.toUpperCase()}:${token}`) ?? null;
  }

  getNearestActiveFuture(name: string, exchange: string, todayIst = getCurrentIstDay()): InstrumentRecord | null {
    const targetName = name.trim().toUpperCase();
    const targetExch = exchange.trim().toUpperCase();
    const [y, m, d] = todayIst.split('-').map(Number);
    const todayUtcMs = Date.UTC(y, m - 1, d);

    const candidates = this.entries.filter(
      (r) =>
        r.category === 'FUT' &&
        r.exch_seg === targetExch &&
        r.name.toUpperCase() === targetName &&
        r.expirySortKey >= todayUtcMs,
    );

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.expirySortKey - b.expirySortKey);
    return candidates[0];
  }

  /**
   * Returns one nearest non-expired FUTSTK contract per underlying stock symbol
   * dynamically from Angel One's live Scrip Master (zero hardcoded watchlists).
   */
  getAllNearestActiveStockFutures(exchange = 'NFO', todayIst = getCurrentIstDay()): InstrumentRecord[] {
    const targetExch = exchange.trim().toUpperCase();
    const [y, m, d] = todayIst.split('-').map(Number);
    const todayUtcMs = Date.UTC(y, m - 1, d);
    const maxExpiryUtcMs = todayUtcMs + 130 * 86_400_000; // real near/next/far monthly expiries only
    const byName = new Map<string, InstrumentRecord>();

    for (let i = 0; i < this.entries.length; i++) {
      const r = this.entries[i];
      const key = r.name.trim().toUpperCase();
      const isAllowedType =
        r.instrumenttype === 'FUTSTK' ||
        (r.instrumenttype === 'FUTIDX' && INCLUDE_INDEX_SYMBOLS.has(key));
      if (
        r.exch_seg !== targetExch ||
        r.category !== 'FUT' ||
        !isAllowedType ||
        r.expirySortKey < todayUtcMs ||
        r.expirySortKey > maxExpiryUtcMs
      ) {
        continue;
      }

      if (!key || key.includes('NSETEST') || r.symbol.toUpperCase().includes('NSETEST')) continue;
      const existing = byName.get(key);
      if (!existing || r.expirySortKey < existing.expirySortKey) {
        byName.set(key, r);
      }
    }

    return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  search(query: string, _segmentFilter = 'NFO_FUT', limit = 40): InstrumentRecord[] {
    const q = query.trim().toUpperCase().replace(/1!$/, '');
    const todayIst = getCurrentIstDay();
    const [y, m, d] = todayIst.split('-').map(Number);
    const todayUtcMs = Date.UTC(y, m - 1, d);

    // One nearest active front-month contract per underlying symbol (TradingView SYMBOL1! model)
    const frontByName = new Map<string, InstrumentRecord>();
    for (let i = 0; i < this.entries.length; i++) {
      const rec = this.entries[i];
      if (rec.exch_seg !== 'NFO' || rec.category !== 'FUT') continue;
      if (rec.expirySortKey < todayUtcMs) continue;
      const key = rec.name.trim().toUpperCase();
      if (!key) continue;
      const existing = frontByName.get(key);
      if (!existing || rec.expirySortKey < existing.expirySortKey) {
        frontByName.set(key, rec);
      }
    }

    const matches: InstrumentRecord[] = [];
    for (const rec of frontByName.values()) {
      if (!q) {
        matches.push(rec);
        continue;
      }
      const continuousSym = `${rec.name.toUpperCase()}1!`;
      if (
        continuousSym.includes(q) ||
        rec.name.toUpperCase().includes(q) ||
        rec.symbol.toUpperCase().includes(q) ||
        rec.token === q
      ) {
        matches.push(rec);
      }
    }

    matches.sort((a, b) => {
      if (q) {
        const aExact = a.name.toUpperCase() === q || a.symbol.toUpperCase() === q ? 0 : 1;
        const bExact = b.name.toUpperCase() === q || b.symbol.toUpperCase() === q ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;

        const aPrefix = a.name.toUpperCase().startsWith(q) ? 0 : 1;
        const bPrefix = b.name.toUpperCase().startsWith(q) ? 0 : 1;
        if (aPrefix !== bPrefix) return aPrefix - bPrefix;
      }
      return a.name.localeCompare(b.name);
    });

    return matches.slice(0, Math.max(1, Math.min(limit, 100)));
  }
}

export function getContinuousSymbol(name: string): string {
  return `${String(name || '').trim().toUpperCase()}1!`;
}

export const scripMaster = new ScripMasterStore();
