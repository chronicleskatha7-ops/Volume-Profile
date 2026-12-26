import fs from 'node:fs';
import path from 'node:path';
import type { CandleBar } from './angelClient.ts';
import type { ProfileBin, VolumeProfileSummary } from './volumeProfile.ts';

export interface StoredContractMeta {
  exch_seg: string;
  token: string;
  symbol: string;
  tickSize: number;
  lotsize: number;
  expiry: string;
}

export interface StoredSessionRecord {
  date: string; // YYYY-MM-DD (IST)
  bars: CandleBar[];
  summary: VolumeProfileSummary;
  bins: ProfileBin[];
  finalized: boolean;
  savedAtIso: string;
}

export interface StoredNakedPocMeta {
  updatedAtIso: string;
  latestSessionDate: string | null;
  activeCount: number;
  mitigatedCount: number;
}

export interface ContractStoreFile {
  version: 1;
  configKey: string;
  contract: StoredContractMeta;
  sessions: Record<string, StoredSessionRecord>;
  checkedHolidayDates: string[];
  lastNakedPocState: StoredNakedPocMeta | null;
  updatedAtIso: string;
}

export interface StoreSummary {
  storeFile: string;
  configKey: string;
  contractSymbol: string;
  finalizedSessionsCount: number;
  checkedHolidayCount: number;
  latestCachedDate: string | null;
  oldestCachedDate: string | null;
  lastSavedAtIso: string | null;
  lastNakedPocState: StoredNakedPocMeta | null;
}

const SAFE_PART_RE = /^[A-Z0-9_-]{1,24}$/;
const CONTRACT_FILE_RE = /^[A-Z]+_\d+\.json$/;
const STORE_VERSION = 1;
const MAX_CHECKED_HOLIDAYS = 180;

function shiftDateIso(dateIso: string, deltaDays: number): string {
  const [y, m, d] = dateIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export class ProfileStore {
  private readonly baseDir: string;
  private summaryCache = new Map<string, StoreSummary>();
  private summaryCacheLoaded = false;

  constructor(dir = path.resolve(process.cwd(), 'data', 'store')) {
    this.baseDir = path.resolve(dir);
  }

  private ensureDir() {
    if (!fs.existsSync(this.baseDir)) {
      fs.mkdirSync(this.baseDir, { recursive: true });
    }
  }

  private getFileName(exchange: string, token: string): string {
    const ex = exchange.toUpperCase().trim();
    const tk = token.trim();
    if (!SAFE_PART_RE.test(ex) || !SAFE_PART_RE.test(tk)) {
      throw new Error(`Unsafe store key: ${exchange}:${token}`);
    }
    return `${ex}_${tk}.json`;
  }

  private resolveSafePath(exchange: string, token: string): string {
    const fileName = this.getFileName(exchange, token);
    const resolved = path.resolve(this.baseDir, fileName);
    if (!resolved.startsWith(this.baseDir + path.sep)) {
      throw new Error('Resolved cache path escapes store directory.');
    }
    return resolved;
  }

  loadContract(exchange: string, token: string, expectedConfigKey: string): ContractStoreFile | null {
    try {
      const filePath = this.resolveSafePath(exchange, token);
      if (!fs.existsSync(filePath)) return null;
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ContractStoreFile>;
      if (
        !parsed ||
        parsed.version !== STORE_VERSION ||
        parsed.configKey !== expectedConfigKey ||
        !parsed.sessions ||
        typeof parsed.sessions !== 'object'
      ) {
        return null;
      }

      // Normalize valid finalized sessions only
      const cleanSessions: Record<string, StoredSessionRecord> = {};
      for (const [dateKey, rec] of Object.entries(parsed.sessions)) {
        if (
          rec &&
          rec.finalized === true &&
          rec.date === dateKey &&
          Array.isArray(rec.bars) &&
          rec.bars.length > 0 &&
          rec.summary &&
          Array.isArray(rec.bins)
        ) {
          cleanSessions[dateKey] = rec;
        }
      }

      const checkedHolidayDates = Array.isArray(parsed.checkedHolidayDates)
        ? parsed.checkedHolidayDates.filter((d): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d))
        : [];

      return {
        version: STORE_VERSION,
        configKey: expectedConfigKey,
        contract: parsed.contract as StoredContractMeta,
        sessions: cleanSessions,
        checkedHolidayDates,
        lastNakedPocState: parsed.lastNakedPocState ?? null,
        updatedAtIso: typeof parsed.updatedAtIso === 'string' ? parsed.updatedAtIso : new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }

  hasContract(exchange: string, token: string): boolean {
    try {
      const filePath = this.resolveSafePath(exchange, token);
      return fs.existsSync(filePath);
    } catch {
      return false;
    }
  }

  saveContract(data: ContractStoreFile): string {
    this.ensureDir();
    const filePath = this.resolveSafePath(data.contract.exch_seg, data.contract.token);
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;

    const trimmedHolidays = Array.from(new Set(data.checkedHolidayDates))
      .sort((a, b) => a.localeCompare(b))
      .slice(-MAX_CHECKED_HOLIDAYS);

    const payload: ContractStoreFile = {
      ...data,
      version: STORE_VERSION,
      checkedHolidayDates: trimmedHolidays,
      updatedAtIso: new Date().toISOString(),
    };

    try {
      fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmpPath, filePath);
      const fileName = path.basename(filePath);
      this.summaryCache.set(fileName, this.summarize(payload));
      return fileName;
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  }

  /**
   * Returns contiguous calendar ranges [from, to] in [fromDate, toDate] that are
   * strictly in the past (< todayIst) and not yet cached as finalized trading days
   * or previously verified non-trading dates (weekends/holidays).
   */
  computeMissingPastDateRanges(
    fromDate: string,
    toDate: string,
    knownDates: Set<string>,
    todayIst: string,
  ): Array<{ from: string; to: string }> {
    const endDate = toDate < todayIst ? toDate : shiftDateIso(todayIst, -1);
    if (fromDate > endDate) return [];

    const ranges: Array<{ from: string; to: string }> = [];
    let cursor = fromDate;
    let openStart: string | null = null;
    let lastMissing = fromDate;

    while (cursor <= endDate) {
      const missing = !knownDates.has(cursor);
      if (missing) {
        if (openStart === null) {
          openStart = cursor;
        }
        lastMissing = cursor;
      } else if (openStart !== null) {
        ranges.push({ from: openStart, to: lastMissing });
        openStart = null;
      }
      cursor = shiftDateIso(cursor, 1);
    }

    if (openStart !== null) {
      ranges.push({ from: openStart, to: lastMissing });
    }
    return ranges;
  }

  summarize(store: ContractStoreFile): StoreSummary {
    const dates = Object.keys(store.sessions).sort((a, b) => a.localeCompare(b));
    return {
      storeFile: this.getFileName(store.contract.exch_seg, store.contract.token),
      configKey: store.configKey,
      contractSymbol: store.contract.symbol,
      finalizedSessionsCount: dates.length,
      checkedHolidayCount: store.checkedHolidayDates.length,
      oldestCachedDate: dates.length > 0 ? dates[0] : null,
      latestCachedDate: dates.length > 0 ? dates[dates.length - 1] : null,
      lastSavedAtIso: store.updatedAtIso,
      lastNakedPocState: store.lastNakedPocState,
    };
  }

  countStoredContracts(): number {
    try {
      if (!fs.existsSync(this.baseDir)) return 0;
      return fs.readdirSync(this.baseDir).filter((f) => CONTRACT_FILE_RE.test(f)).length;
    } catch {
      return 0;
    }
  }

  listStoredSummaries(): StoreSummary[] {
    if (this.summaryCacheLoaded) {
      return Array.from(this.summaryCache.values());
    }
    try {
      if (!fs.existsSync(this.baseDir)) return [];
      const files = fs.readdirSync(this.baseDir).filter((f) => CONTRACT_FILE_RE.test(f));
      for (const file of files) {
        if (this.summaryCache.has(file)) continue;
        const resolved = path.resolve(this.baseDir, file);
        if (!resolved.startsWith(this.baseDir + path.sep)) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8')) as ContractStoreFile;
          if (parsed && parsed.version === STORE_VERSION && parsed.contract && parsed.sessions) {
            this.summaryCache.set(file, this.summarize(parsed));
          }
        } catch {
          // skip corrupt entries
        }
      }
      this.summaryCacheLoaded = true;
      return Array.from(this.summaryCache.values());
    } catch {
      return [];
    }
  }

  loadEngineState(): { preferredExchange: string; preferredName: string; lastSymbol: string; lastToken: string; updatedAtIso: string } | null {
    try {
      const filePath = path.resolve(this.baseDir, 'engine-state.json');
      if (!filePath.startsWith(this.baseDir + path.sep) || !fs.existsSync(filePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
      const preferredExchange = typeof parsed.preferredExchange === 'string' ? parsed.preferredExchange.toUpperCase().trim() : '';
      const preferredName = typeof parsed.preferredName === 'string' ? parsed.preferredName.toUpperCase().trim() : '';
      const lastSymbol = typeof parsed.lastSymbol === 'string' ? parsed.lastSymbol.trim() : '';
      const lastToken = typeof parsed.lastToken === 'string' ? parsed.lastToken.trim() : '';
      if (!preferredExchange || !preferredName) return null;
      return {
        preferredExchange,
        preferredName,
        lastSymbol,
        lastToken,
        updatedAtIso: typeof parsed.updatedAtIso === 'string' ? parsed.updatedAtIso : new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }

  saveEngineState(state: { preferredExchange: string; preferredName: string; lastSymbol: string; lastToken: string }): void {
    this.ensureDir();
    const filePath = path.resolve(this.baseDir, 'engine-state.json');
    if (!filePath.startsWith(this.baseDir + path.sep)) {
      throw new Error('Unsafe engine state path.');
    }
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    const payload = {
      preferredExchange: state.preferredExchange.toUpperCase().trim(),
      preferredName: state.preferredName.toUpperCase().trim(),
      lastSymbol: state.lastSymbol.trim(),
      lastToken: state.lastToken.trim(),
      updatedAtIso: new Date().toISOString(),
    };
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup
      }
      throw err;
    }
  }
}

export const profileStore = new ProfileStore();
