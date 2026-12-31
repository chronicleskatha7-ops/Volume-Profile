import fs from 'node:fs';
import path from 'node:path';
import { parseExpirySortKey } from './scripMaster.ts';

const SCRIP_MASTER_URLS = [
  'https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json',
  'https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json',
];

const FO_CACHE_FILE = path.join(process.cwd(), 'data', 'store', 'fo-universe-cache.json');
const RETRY_COOLDOWN_MS = 5 * 60_000;
const IST_OFFSET_MS = 330 * 60 * 1000;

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

export interface FoFutureRecord {
  token: string;
  symbol: string;
  name: string; // underlying name e.g. RELIANCE, NIFTY, BANKNIFTY (from Angel One)
  expiry: string;
  expirySortKey: number;
  lotsize: number;
  instrumenttype: 'FUTIDX' | 'FUTSTK';
  exch_seg: 'NFO';
  tickSize: number;
  freezeQty: number;
}

export interface FoOptionRecord {
  token: string;
  symbol: string;
  name: string;
  expiry: string;
  expirySortKey: number;
  strike: number;
  optionType: 'CE' | 'PE';
  lotsize: number;
  instrumenttype: 'OPTIDX' | 'OPTSTK';
  exch_seg: 'NFO';
  tickSize: number;
  freezeQty: number;
}

export interface FoUniverseStatus {
  state: 'idle' | 'loading' | 'ready' | 'error';
  totalRawCount: number;
  futuresCount: number;
  indicesCount: number;
  stocksCount: number;
  optionsCount: number;
  loadedAtIso: string | null;
  istDay: string | null;
  source: 'live' | 'cache' | 'none';
  error: string | null;
}

interface PersistedFoCache {
  version: number;
  totalRawCount: number;
  loadedAtIso: string;
  istDay: string;
  futures: FoFutureRecord[];
  options: FoOptionRecord[];
}

function getCurrentIstDay(): string {
  const ist = new Date(Date.now() + IST_OFFSET_MS);
  const mm = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  return `${ist.getUTCFullYear()}-${mm}-${dd}`;
}

function dateKeyToUtcMs(dateIso: string): number {
  const [y, m, d] = dateIso.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

class FoUniverseStore {
  private futures: FoFutureRecord[] = [];
  private futuresByToken = new Map<string, FoFutureRecord>();
  private futuresByName = new Map<string, FoFutureRecord>();
  private optionsByName = new Map<string, FoOptionRecord[]>();
  private optionsByToken = new Map<string, FoOptionRecord>();
  private loadingPromise: Promise<void> | null = null;
  private lastFailAtMs = 0;
  private usingFallback = false;
  private status: FoUniverseStatus = {
    state: 'idle',
    totalRawCount: 0,
    futuresCount: 0,
    indicesCount: 0,
    stocksCount: 0,
    optionsCount: 0,
    loadedAtIso: null,
    istDay: null,
    source: 'none',
    error: null,
  };

  getStatus(): FoUniverseStatus {
    return { ...this.status };
  }

  getAllFutures(): FoFutureRecord[] {
    return this.futures;
  }

  getFutureByToken(token: string): FoFutureRecord | null {
    return this.futuresByToken.get(token) ?? null;
  }

  getFutureByName(name: string): FoFutureRecord | null {
    return this.futuresByName.get(name.trim().toUpperCase()) ?? null;
  }

  getOptionByToken(token: string): FoOptionRecord | null {
    return this.optionsByToken.get(token) ?? null;
  }

  /**
   * Returns the nearest active expiry ATM CE & PE option contracts for an F&O underlying
   * dynamically computed from live Angel One Scrip Master strikes and live underlying LTP.
   */
  getAtmOptionPair(
    name: string,
    underlyingLtp: number,
    todayIst = getCurrentIstDay(),
  ): {
    expiry: string;
    expirySortKey: number;
    atmStrike: number;
    ce: FoOptionRecord | null;
    pe: FoOptionRecord | null;
  } | null {
    if (!Number.isFinite(underlyingLtp) || underlyingLtp <= 0) return null;
    const key = name.trim().toUpperCase();
    const list = this.optionsByName.get(key);
    if (!list || list.length === 0) return null;

    const todayUtcMs = dateKeyToUtcMs(todayIst);
    const active = list.filter((o) => o.expirySortKey >= todayUtcMs);
    if (active.length === 0) return null;

    const minExp = active[0].expirySortKey; // sorted ascending by expiry
    const sameExp = active.filter((o) => o.expirySortKey === minExp);
    const uniqueStrikes = Array.from(new Set(sameExp.map((o) => o.strike))).sort((a, b) => a - b);
    if (uniqueStrikes.length === 0) return null;

    let bestStrike = uniqueStrikes[0];
    let bestDiff = Infinity;
    for (let i = 0; i < uniqueStrikes.length; i++) {
      const diff = Math.abs(uniqueStrikes[i] - underlyingLtp);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestStrike = uniqueStrikes[i];
      }
    }

    let ce: FoOptionRecord | null = null;
    let pe: FoOptionRecord | null = null;
    for (const o of sameExp) {
      if (o.strike === bestStrike) {
        if (o.optionType === 'CE') ce = o;
        else if (o.optionType === 'PE') pe = o;
      }
    }

    return {
      expiry: sameExp[0].expiry,
      expirySortKey: minExp,
      atmStrike: bestStrike,
      ce,
      pe,
    };
  }

  async ensureLoaded(forceRefresh = false): Promise<void> {
    const todayIst = getCurrentIstDay();
    if (!forceRefresh && this.status.state === 'ready' && this.status.istDay === todayIst) {
      const hasActive = this.futures.some((f) => f.expirySortKey >= dateKeyToUtcMs(todayIst));
      const cooldown = hasActive ? RETRY_COOLDOWN_MS : 60_000;
      if (!this.usingFallback || Date.now() - this.lastFailAtMs < cooldown) {
        return;
      }
    }
    if (this.loadingPromise) return this.loadingPromise;
    this.loadingPromise = this.fetchAndIndex(todayIst, forceRefresh).finally(() => {
      this.loadingPromise = null;
    });
    return this.loadingPromise;
  }

  private async fetchRawFromMirrors(): Promise<RawScripEntry[]> {
    let lastErr: unknown = null;
    for (const url of SCRIP_MASTER_URLS) {
      try {
        const res = await fetch(url, {
          headers: {
            Accept: 'application/json,text/plain,*/*',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Referer: 'https://smartapi.angelbroking.com/',
          },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`Angel One Scrip Master HTTP ${res.status}`);
        const raw = (await res.json()) as RawScripEntry[];
        if (!Array.isArray(raw)) throw new Error('Unexpected Scrip Master JSON payload.');
        return raw;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Failed to load Angel One Scrip Master.');
  }

  private indexRecords(
    futures: FoFutureRecord[],
    options: FoOptionRecord[],
    totalRawCount: number,
    loadedAtIso: string,
    istDay: string,
    source: 'live' | 'cache',
  ) {
    futures.sort((a, b) => {
      if (a.instrumenttype !== b.instrumenttype) {
        return a.instrumenttype === 'FUTIDX' ? -1 : 1; // Indices first
      }
      return a.name.localeCompare(b.name);
    });

    const futByTok = new Map<string, FoFutureRecord>();
    const futByName = new Map<string, FoFutureRecord>();
    let indicesCount = 0;
    let stocksCount = 0;
    for (const f of futures) {
      futByTok.set(f.token, f);
      futByName.set(f.name, f);
      if (f.instrumenttype === 'FUTIDX') indicesCount++;
      else stocksCount++;
    }

    const optByName = new Map<string, FoOptionRecord[]>();
    const optByTok = new Map<string, FoOptionRecord>();
    for (const o of options) {
      optByTok.set(o.token, o);
      let arr = optByName.get(o.name);
      if (!arr) {
        arr = [];
        optByName.set(o.name, arr);
      }
      arr.push(o);
    }
    for (const arr of optByName.values()) {
      arr.sort((a, b) => a.expirySortKey - b.expirySortKey || a.strike - b.strike || a.optionType.localeCompare(b.optionType));
    }

    this.futures = futures;
    this.futuresByToken = futByTok;
    this.futuresByName = futByName;
    this.optionsByName = optByName;
    this.optionsByToken = optByTok;
    this.status = {
      state: 'ready',
      totalRawCount,
      futuresCount: futures.length,
      indicesCount,
      stocksCount,
      optionsCount: options.length,
      loadedAtIso,
      istDay,
      source,
      error: null,
    };
  }

  private async fetchAndIndex(todayIst: string, forceRefresh: boolean): Promise<void> {
    if (!forceRefresh && this.futures.length === 0) {
      this.loadCacheFromDisk();
    }

    this.status = {
      ...this.status,
      state: this.futures.length > 0 ? 'ready' : 'loading',
      error: null,
    };

    try {
      const raw = await this.fetchRawFromMirrors();
      const todayUtcMs = dateKeyToUtcMs(todayIst);
      const maxFutUtcMs = todayUtcMs + 65 * 86_400_000;
      const maxOptUtcMs = todayUtcMs + 45 * 86_400_000;

      // Pick nearest active expiry future per underlying name
      const nearestFutByName = new Map<string, FoFutureRecord>();
      const rawOptsByName = new Map<string, FoOptionRecord[]>();

      for (let i = 0; i < raw.length; i++) {
        const item = raw[i];
        if (String(item.exch_seg || '').toUpperCase() !== 'NFO') continue;
        const type = String(item.instrumenttype || '').toUpperCase();
        if (type !== 'FUTIDX' && type !== 'FUTSTK' && type !== 'OPTIDX' && type !== 'OPTSTK') continue;

        const name = String(item.name || '').trim().toUpperCase();
        const token = String(item.token || '').trim();
        const expiry = String(item.expiry || '').trim().toUpperCase();
        if (!name || !token || !expiry) continue;

        const expirySortKey = parseExpirySortKey(expiry);
        if (expirySortKey < todayUtcMs) continue;

        const rawTickPaise = Number(item.tick_size);
        const tickSize = Number.isFinite(rawTickPaise) && rawTickPaise > 0 ? rawTickPaise / 100 : 0.05;
        const lotsizeParsed = Number.parseInt(item.lotsize || '1', 10);
        const lotsize = Number.isFinite(lotsizeParsed) && lotsizeParsed > 0 ? lotsizeParsed : 1;
        const freezeParsed = Number.parseInt(item.freeze_qty || '0', 10);
        const freezeQty = Number.isFinite(freezeParsed) && freezeParsed > 0 ? freezeParsed : 0;

        if ((type === 'FUTIDX' || type === 'FUTSTK') && expirySortKey <= maxFutUtcMs) {
          const existing = nearestFutByName.get(name);
          if (!existing || expirySortKey < existing.expirySortKey) {
            nearestFutByName.set(name, {
              token,
              symbol: String(item.symbol || ''),
              name,
              expiry,
              expirySortKey,
              lotsize,
              instrumenttype: type,
              exch_seg: 'NFO',
              tickSize,
              freezeQty,
            });
          }
        } else if ((type === 'OPTIDX' || type === 'OPTSTK') && expirySortKey <= maxOptUtcMs) {
          const sym = String(item.symbol || '');
          const upperSym = sym.toUpperCase();
          const optionType: 'CE' | 'PE' | null = upperSym.endsWith('CE') ? 'CE' : upperSym.endsWith('PE') ? 'PE' : null;
          if (!optionType) continue;
          const rawStrike = Number(item.strike);
          if (!Number.isFinite(rawStrike) || rawStrike <= 0) continue;
          const rec: FoOptionRecord = {
            token,
            symbol: sym,
            name,
            expiry,
            expirySortKey,
            strike: Math.round((rawStrike / 100) * 100) / 100,
            optionType,
            lotsize,
            instrumenttype: type,
            exch_seg: 'NFO',
            tickSize,
            freezeQty,
          };
          let arr = rawOptsByName.get(name);
          if (!arr) {
            arr = [];
            rawOptsByName.set(name, arr);
          }
          arr.push(rec);
        }
      }

      // Only keep underlyings that have BOTH a live future AND live options
      const futures: FoFutureRecord[] = [];
      const keptOptions: FoOptionRecord[] = [];

      for (const [name, fut] of nearestFutByName.entries()) {
        const optList = rawOptsByName.get(name);
        if (!optList || optList.length === 0) continue;
        // Keep nearest 2 expiries per underlying to keep memory & cache crisp
        const expKeys = Array.from(new Set(optList.map((o) => o.expirySortKey))).sort((a, b) => a - b);
        const keepExp = new Set(expKeys.slice(0, 2));
        const filteredOpts = optList.filter((o) => keepExp.has(o.expirySortKey));
        if (filteredOpts.length === 0) continue;
        futures.push(fut);
        for (const o of filteredOpts) keptOptions.push(o);
      }

      const loadedAtIso = new Date().toISOString();
      this.usingFallback = false;
      this.lastFailAtMs = 0;
      this.indexRecords(futures, keptOptions, raw.length, loadedAtIso, todayIst, 'live');
      this.saveCacheToDisk({
        version: 1,
        totalRawCount: raw.length,
        loadedAtIso,
        istDay: todayIst,
        futures,
        options: keptOptions,
      });
    } catch (err) {
      this.lastFailAtMs = Date.now();
      if (this.futures.length === 0) this.loadCacheFromDisk();
      const msg = err instanceof Error ? err.message : 'Unable to load Angel One F&O universe.';
      if (this.futures.length > 0) {
        this.usingFallback = true;
        this.status = { ...this.status, state: 'ready', istDay: todayIst, error: null };
        return;
      }
      this.status = { ...this.status, state: 'error', error: msg };
      throw err;
    }
  }

  private saveCacheToDisk(payload: PersistedFoCache): void {
    try {
      fs.mkdirSync(path.dirname(FO_CACHE_FILE), { recursive: true });
      const tmp = `${FO_CACHE_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, FO_CACHE_FILE);
    } catch {
      // non-fatal
    }
  }

  private loadCacheFromDisk(): void {
    try {
      if (!fs.existsSync(FO_CACHE_FILE)) return;
      const raw = JSON.parse(fs.readFileSync(FO_CACHE_FILE, 'utf8')) as Partial<PersistedFoCache>;
      if (!Array.isArray(raw.futures) || raw.futures.length === 0 || !Array.isArray(raw.options)) return;
      this.indexRecords(
        raw.futures,
        raw.options,
        Number(raw.totalRawCount || raw.futures.length),
        raw.loadedAtIso || new Date().toISOString(),
        raw.istDay || getCurrentIstDay(),
        'cache',
      );
    } catch {
      // ignore corrupted cache
    }
  }
}

export const foUniverse = new FoUniverseStore();
