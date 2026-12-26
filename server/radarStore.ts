import fs from 'node:fs';
import path from 'node:path';

export interface RadarNakedPocLevel {
  id: string;
  originDate: string;
  poc: number;
  sessionsAge: number;
  gapCount: number;
}

export interface RadarConfluenceLevel {
  id: string;
  low: number;
  high: number;
  center: number;
  widthPct: number;
  memberCount: number;
  labels: string[];
}

export interface RadarStoredEntry {
  exch_seg: string;
  token: string;
  symbol: string;
  name: string;
  expiry: string;
  tickSize: number;
  lotsize: number;
  configKey: string;
  indexedForDay: string; // YYYY-MM-DD (IST) when index was last refreshed
  latestSessionDate: string;
  latestClose: number;
  latestHigh: number;
  latestLow: number;
  priorSessionsCount: number;
  previousDayDate: string | null;
  previousDayVah: number | null;
  previousDayPoc: number | null;
  previousDayVal: number | null;
  activeNakedPocs: RadarNakedPocLevel[];
  confluenceZones: RadarConfluenceLevel[];
  savedAtIso: string;
}

export interface RadarSessionSummary {
  date: string;   // YYYY-MM-DD (IST)
  open: number;
  high: number;
  low: number;
  close: number;
  vah: number;
  poc: number;
  val: number;
}

export interface RadarTokenSessionCache {
  token: string;
  symbol: string;
  tickSize: number;
  configKey: string;
  sessions: RadarSessionSummary[]; // sorted ascending, finalized sessions only (max 35)
  updatedAtIso: string;
}

export interface RadarSessionsFile {
  version: 1;
  configKey: string;
  byToken: Record<string, RadarTokenSessionCache>;
  updatedAtIso: string;
}

export interface RadarIndexFile {
  version: 1;
  configKey: string;
  entries: Record<string, RadarStoredEntry>; // keyed by token
  updatedAtIso: string;
}

const INDEX_VERSION = 1;
const SESSIONS_VERSION = 1;

export class RadarStore {
  private readonly baseDir: string;
  private readonly indexPath: string;
  private readonly sessionsPath: string;

  constructor(dir = path.resolve(process.cwd(), 'data', 'store')) {
    this.baseDir = path.resolve(dir);
    this.indexPath = path.resolve(this.baseDir, 'radar-index.json');
    this.sessionsPath = path.resolve(this.baseDir, 'radar-sessions.json');
  }

  private ensureDir() {
    if (!this.indexPath.startsWith(this.baseDir + path.sep)) {
      throw new Error('Unsafe radar index path.');
    }
    if (!fs.existsSync(this.baseDir)) {
      fs.mkdirSync(this.baseDir, { recursive: true });
    }
  }

  load(expectedConfigKey: string): RadarIndexFile {
    try {
      if (!this.indexPath.startsWith(this.baseDir + path.sep) || !fs.existsSync(this.indexPath)) {
        return {
          version: INDEX_VERSION,
          configKey: expectedConfigKey,
          entries: {},
          updatedAtIso: new Date().toISOString(),
        };
      }
      const parsed = JSON.parse(fs.readFileSync(this.indexPath, 'utf8')) as Partial<RadarIndexFile>;
      if (
        !parsed ||
        parsed.version !== INDEX_VERSION ||
        parsed.configKey !== expectedConfigKey ||
        !parsed.entries ||
        typeof parsed.entries !== 'object'
      ) {
        return {
          version: INDEX_VERSION,
          configKey: expectedConfigKey,
          entries: {},
          updatedAtIso: new Date().toISOString(),
        };
      }

      const clean: Record<string, RadarStoredEntry> = {};
      for (const [token, entry] of Object.entries(parsed.entries)) {
        if (
          entry &&
          entry.token === token &&
          entry.configKey === expectedConfigKey &&
          typeof entry.symbol === 'string' &&
          Number.isFinite(entry.latestClose) &&
          Array.isArray(entry.activeNakedPocs) &&
          Array.isArray(entry.confluenceZones)
        ) {
          clean[token] = entry;
        }
      }

      return {
        version: INDEX_VERSION,
        configKey: expectedConfigKey,
        entries: clean,
        updatedAtIso: typeof parsed.updatedAtIso === 'string' ? parsed.updatedAtIso : new Date().toISOString(),
      };
    } catch {
      return {
        version: INDEX_VERSION,
        configKey: expectedConfigKey,
        entries: {},
        updatedAtIso: new Date().toISOString(),
      };
    }
  }

  save(data: RadarIndexFile): void {
    this.ensureDir();
    const tmpPath = `${this.indexPath}.${process.pid}.${Date.now()}.tmp`;
    const payload: RadarIndexFile = {
      ...data,
      version: INDEX_VERSION,
      updatedAtIso: new Date().toISOString(),
    };
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmpPath, this.indexPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup
      }
      throw err;
    }
  }

  loadSessions(expectedConfigKey: string): RadarSessionsFile {
    try {
      if (!this.sessionsPath.startsWith(this.baseDir + path.sep) || !fs.existsSync(this.sessionsPath)) {
        return {
          version: SESSIONS_VERSION,
          configKey: expectedConfigKey,
          byToken: {},
          updatedAtIso: new Date().toISOString(),
        };
      }
      const parsed = JSON.parse(fs.readFileSync(this.sessionsPath, 'utf8')) as Partial<RadarSessionsFile>;
      if (
        !parsed ||
        parsed.version !== SESSIONS_VERSION ||
        parsed.configKey !== expectedConfigKey ||
        !parsed.byToken ||
        typeof parsed.byToken !== 'object'
      ) {
        return {
          version: SESSIONS_VERSION,
          configKey: expectedConfigKey,
          byToken: {},
          updatedAtIso: new Date().toISOString(),
        };
      }
      const clean: Record<string, RadarTokenSessionCache> = {};
      for (const [token, rec] of Object.entries(parsed.byToken)) {
        if (
          rec &&
          rec.token === token &&
          rec.configKey === expectedConfigKey &&
          Number.isFinite(rec.tickSize) &&
          rec.tickSize > 0 &&
          Array.isArray(rec.sessions)
        ) {
          clean[token] = rec;
        }
      }
      return {
        version: SESSIONS_VERSION,
        configKey: expectedConfigKey,
        byToken: clean,
        updatedAtIso: typeof parsed.updatedAtIso === 'string' ? parsed.updatedAtIso : new Date().toISOString(),
      };
    } catch {
      return {
        version: SESSIONS_VERSION,
        configKey: expectedConfigKey,
        byToken: {},
        updatedAtIso: new Date().toISOString(),
      };
    }
  }

  saveSessions(data: RadarSessionsFile): void {
    this.ensureDir();
    const tmpPath = `${this.sessionsPath}.${process.pid}.${Date.now()}.tmp`;
    const payload: RadarSessionsFile = {
      ...data,
      version: SESSIONS_VERSION,
      updatedAtIso: new Date().toISOString(),
    };
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmpPath, this.sessionsPath);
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

export const radarStore = new RadarStore();
