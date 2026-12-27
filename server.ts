import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { scripMaster } from './server/scripMaster.ts';
import { angelClient, AngelApiError, type AngelExchange } from './server/angelClient.ts';
import {
  computeVolumeProfile,
  computeSensitivityVariants,
  type RowsLayout,
  type VaExpansionMode,
  type PocTieBreak,
} from './server/volumeProfile.ts';
import { computeNakedPocs } from './server/nakedPoc.ts';
import { liveEngine } from './server/liveEngine.ts';
import { radarEngine } from './server/radarEngine.ts';
import { playbookEngine } from './server/playbookEngine.ts';
import { paperEngine } from './server/paperEngine.ts';
import { telegramNotifier } from './server/telegram.ts';
import { profileStore } from './server/profileStore.ts';
import { registerFirestoreRelay } from './server/firestoreRelay.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ALLOWED_EXCHANGES = new Set<AngelExchange>(['NSE', 'NFO', 'BSE', 'BFO', 'MCX', 'CDS']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const TOKEN_RE = /^\d{1,12}$/;

const app = express();
const defaultJsonParser = express.json({ limit: '100kb' });
app.use((req, res, next) => {
  if (req.path === '/api/radar/hydrate' || req.path === '/api/cloud/firestore/commit') {
    next();
    return;
  }
  defaultJsonParser(req, res, next);
});

// Fast built-in gzip compression for large JSON API responses (e.g. 3.37MB chart-history -> ~270KB)
app.use('/api', (req, res, next) => {
  if (req.path === '/live/stream' || req.path === '/radar/stream') {
    next();
    return;
  }
  const acceptEnc = String(req.headers['accept-encoding'] || '');
  if (!acceptEnc.includes('gzip')) {
    next();
    return;
  }
  res.json = ((body: unknown) => {
    const raw = Buffer.from(JSON.stringify(body), 'utf8');
    if (raw.length < 1024) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.end(raw);
    }
    zlib.gzip(raw, { level: 4 }, (err, gz) => {
      if (err) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(raw);
        return;
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.end(gz);
    });
    return res;
  }) as typeof res.json;
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({
    angel: angelClient.getStatus(),
    telegram: telegramNotifier.getStatus(),
    scripMaster: scripMaster.getStatus(),
    cacheContracts: profileStore.countStoredContracts(),
    serverTimeIst: new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'medium',
      hour12: false,
    }).format(new Date()),
  });
});

app.post('/api/scrip-master/refresh', async (_req, res) => {
  try {
    await scripMaster.ensureLoaded(true);
    res.json({ scripMaster: scripMaster.getStatus() });
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Unable to refresh Angel One Scrip Master.',
      scripMaster: scripMaster.getStatus(),
    });
  }
});

app.get('/api/instruments/search', async (req, res) => {
  try {
    await scripMaster.ensureLoaded(false);
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 40) : '';
    const seg = typeof req.query.seg === 'string' ? req.query.seg.slice(0, 20) : 'ALL';
    const rawLimit = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : 35;
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 80)) : 35;

    const results = scripMaster.search(q, seg, limit);
    res.json({
      scripMaster: scripMaster.getStatus(),
      results,
    });
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Failed to load Angel One Scrip Master.',
      results: [],
    });
  }
});

app.post('/api/volume-profile/analyze', async (req, res) => {
  try {
    const body = req.body ?? {};
    const exchangeRaw = String(body.exchange || '').toUpperCase() as AngelExchange;
    const token = String(body.token || '').trim();
    const date = String(body.date || '').trim();
    const fromTime = String(body.fromTime || '09:15').trim();
    const defaultToTime = exchangeRaw === 'NFO' || exchangeRaw === 'BFO' ? '15:45' : '15:30';
    const toTime = String(body.toTime || defaultToTime).trim();
    const rowsLayoutRaw = String(body.rowsLayout || 'number_of_rows');
    const vaExpansionRaw = String(body.vaExpansion || 'two_row');
    const pocTieBreakRaw = String(body.pocTieBreak || 'center');
    const rowSize = Number(body.rowSize);
    const valueAreaPct = Number(body.valueAreaPct);
    const snapToTick = body.snapToTick !== false;

    if (!ALLOWED_EXCHANGES.has(exchangeRaw)) {
      res.status(400).json({ error: 'Invalid exchange segment.' });
      return;
    }
    if (!TOKEN_RE.test(token)) {
      res.status(400).json({ error: 'Invalid Angel One symbol token.' });
      return;
    }
    if (!DATE_RE.test(date)) {
      res.status(400).json({ error: 'Invalid session date (expected YYYY-MM-DD).' });
      return;
    }
    if (!TIME_RE.test(fromTime) || !TIME_RE.test(toTime) || fromTime >= toTime) {
      res.status(400).json({ error: 'Invalid IST session time window.' });
      return;
    }
    if (!Number.isFinite(rowSize) || rowSize < 1 || rowSize > 1000) {
      res.status(400).json({ error: 'Row size must be between 1 and 1000.' });
      return;
    }
    if (!Number.isFinite(valueAreaPct) || valueAreaPct < 10 || valueAreaPct > 99) {
      res.status(400).json({ error: 'Value area percentage must be between 10 and 99.' });
      return;
    }

    const rowsLayout: RowsLayout = rowsLayoutRaw === 'ticks_per_row' ? 'ticks_per_row' : 'number_of_rows';
    const vaExpansion: VaExpansionMode = vaExpansionRaw === 'one_row' ? 'one_row' : 'two_row';
    const pocTieBreak: PocTieBreak =
      pocTieBreakRaw === 'higher' || pocTieBreakRaw === 'lower' ? pocTieBreakRaw : 'center';

    await scripMaster.ensureLoaded(false);
    const instrument = scripMaster.getByExchangeToken(exchangeRaw, token);
    if (!instrument) {
      res.status(404).json({
        error: `Symbol token ${token} was not found in Angel One Scrip Master (${exchangeRaw}).`,
      });
      return;
    }

    const { bars, quality } = await angelClient.fetchOneMinuteCandles({
      exchange: exchangeRaw,
      symboltoken: token,
      date,
      fromTime,
      toTime,
    });

    if (bars.length === 0) {
      res.status(404).json({
        errorCode: 'NO_CANDLES',
        error: `Angel One returned 0 one-minute candles for ${instrument.symbol} on ${date} (${fromTime}–${toTime} IST). Check if the date was a trading holiday or future date.`,
        instrument,
        quality,
      });
      return;
    }

    const tickSize = instrument.tickSize > 0 ? instrument.tickSize : 0.05;
    const config = {
      rowsLayout,
      rowSize,
      valueAreaPct,
      vaExpansion,
      pocTieBreak,
      tickSize,
      snapToTick,
    };

    const profile = computeVolumeProfile(bars, config);
    const variants = computeSensitivityVariants(bars, config);

    res.json({
      instrument,
      request: { date, fromTime, toTime, ...config },
      quality,
      bars,
      profile,
      variants,
    });
  } catch (err) {
    if (err instanceof AngelApiError) {
      res.status(err.statusCode).json({
        errorCode: err.errorCode,
        error: err.message,
        angel: angelClient.getStatus(),
      });
      return;
    }
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unexpected error computing Volume Profile.',
    });
  }
});

function shiftCalendarDate(dateIso: string, deltaDays: number): string {
  const [y, m, d] = dateIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

app.post('/api/naked-poc/scan', async (req, res) => {
  try {
    const body = req.body ?? {};
    const exchangeRaw = String(body.exchange || '').toUpperCase() as AngelExchange;
    const token = String(body.token || '').trim();
    const asOfDateRaw = String(body.asOfDate || '').trim();
    const fromTime = String(body.fromTime || '09:15').trim();
    const toTime = String(body.toTime || '15:45').trim();
    const lookbackSessionsRaw = Number(body.lookbackSessions ?? 30);
    const confluenceToleranceRaw = Number(body.confluenceTolerancePct ?? 0.15);
    const rowSize = Number(body.rowSize ?? 500);
    const valueAreaPct = Number(body.valueAreaPct ?? 70);
    const vaExpansion: VaExpansionMode = String(body.vaExpansion || 'two_row') === 'one_row' ? 'one_row' : 'two_row';
    const pocTieBreakRaw = String(body.pocTieBreak || 'center');
    const pocTieBreak: PocTieBreak =
      pocTieBreakRaw === 'higher' || pocTieBreakRaw === 'lower' ? pocTieBreakRaw : 'center';
    const rowsLayout: RowsLayout = String(body.rowsLayout || 'number_of_rows') === 'ticks_per_row' ? 'ticks_per_row' : 'number_of_rows';
    const snapToTick = body.snapToTick !== false;

    if (!ALLOWED_EXCHANGES.has(exchangeRaw)) {
      res.status(400).json({ error: 'Invalid exchange segment.' });
      return;
    }
    if (!TOKEN_RE.test(token)) {
      res.status(400).json({ error: 'Invalid Angel One symbol token.' });
      return;
    }
    if (!TIME_RE.test(fromTime) || !TIME_RE.test(toTime) || fromTime >= toTime) {
      res.status(400).json({ error: 'Invalid IST session time window.' });
      return;
    }
    if (!Number.isFinite(lookbackSessionsRaw) || lookbackSessionsRaw < 1 || lookbackSessionsRaw > 60) {
      res.status(400).json({ error: 'Lookback sessions must be between 1 and 60.' });
      return;
    }
    if (!Number.isFinite(confluenceToleranceRaw) || confluenceToleranceRaw < 0.01 || confluenceToleranceRaw > 2) {
      res.status(400).json({ error: 'Confluence tolerance must be between 0.01% and 2%.' });
      return;
    }
    if (!Number.isFinite(rowSize) || rowSize < 1 || rowSize > 1000) {
      res.status(400).json({ error: 'Row size must be between 1 and 1000.' });
      return;
    }
    if (!Number.isFinite(valueAreaPct) || valueAreaPct < 10 || valueAreaPct > 99) {
      res.status(400).json({ error: 'Value area percentage must be between 10 and 99.' });
      return;
    }

    const asOfDate = DATE_RE.test(asOfDateRaw)
      ? asOfDateRaw
      : new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Kolkata',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(new Date());

    await scripMaster.ensureLoaded(false);
    const instrument = scripMaster.getByExchangeToken(exchangeRaw, token);
    if (!instrument) {
      res.status(404).json({
        error: `Symbol token ${token} was not found in Angel One Scrip Master (${exchangeRaw}).`,
      });
      return;
    }
    if (instrument.category !== 'FUT') {
      res.status(400).json({
        error: 'Naked POC scanner is restricted to contract-specific futures instruments (NFO/BFO FUT).',
      });
      return;
    }

    const lookbackSessions = Math.round(lookbackSessionsRaw);
    // Calendar buffer of ~1.9x trading sessions to safely capture weekends & market holidays
    const fromDate = shiftCalendarDate(asOfDate, -Math.max(55, Math.ceil(lookbackSessions * 1.9)));

    const rangeData = await angelClient.fetchOneMinuteCandlesRange({
      exchange: exchangeRaw,
      symboltoken: token,
      fromDate,
      toDate: asOfDate,
      fromTime,
      toTime,
    });

    if (rangeData.sessions.length === 0) {
      res.status(404).json({
        errorCode: 'NO_SESSIONS',
        error: `Angel One returned 0 trading sessions for ${instrument.symbol} between ${fromDate} and ${asOfDate}.`,
      });
      return;
    }

    const tickSize = instrument.tickSize > 0 ? instrument.tickSize : 0.05;
    const scan = computeNakedPocs({
      symbol: instrument.symbol,
      allSessions: rangeData.sessions,
      lookbackSessions,
      confluenceTolerancePct: confluenceToleranceRaw,
      vpConfig: {
        rowsLayout,
        rowSize,
        valueAreaPct,
        vaExpansion,
        pocTieBreak,
        tickSize,
        snapToTick,
      },
    });

    res.json({
      instrument,
      fetchMeta: {
        fromDate,
        toDate: asOfDate,
        fromTime,
        toTime,
        chunkCount: rangeData.chunkCount,
        totalRawBars: rangeData.totalRawBars,
        totalValidBars: rangeData.totalValidBars,
        droppedInvalidCount: rangeData.droppedInvalidCount,
        droppedDuplicateCount: rangeData.droppedDuplicateCount,
        note:
          scan.priorSessionsCount < lookbackSessions
            ? `Contract ${instrument.symbol} returned ${scan.priorSessionsCount} prior active sessions in this lookback window (contract-specific data only; prior-expiry contracts are never mixed).`
            : null,
      },
      scan,
    });
  } catch (err) {
    if (err instanceof AngelApiError) {
      res.status(err.statusCode).json({
        errorCode: err.errorCode,
        error: err.message,
        angel: angelClient.getStatus(),
      });
      return;
    }
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unexpected error scanning Naked POCs.',
    });
  }
});

// Automated server-side live Volume Profile endpoints
app.get('/api/live/state', (_req, res) => {
  res.json(liveEngine.getSnapshot());
});

app.get('/api/live/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Content-Encoding', 'identity');
  res.flushHeaders?.();

  const send = (payload: unknown) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  // Push cached snapshot immediately (<50ms) on connect
  send(liveEngine.getSnapshot());

  const onUpdate = (snapshot: unknown) => {
    send(snapshot);
  };
  liveEngine.on('update', onUpdate);

  // Heartbeat keep-alive every 20 seconds so proxies never close idle SSE streams
  const heartbeat = setInterval(() => {
    res.write(`: ping\n\n`);
  }, 20_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    liveEngine.off('update', onUpdate);
  });
});

app.post('/api/live/contract', async (req, res) => {
  try {
    const exchangeRaw = String(req.body?.exchange || '').toUpperCase() as AngelExchange;
    const token = String(req.body?.token || '').trim();
    if (!ALLOWED_EXCHANGES.has(exchangeRaw) || !TOKEN_RE.test(token)) {
      res.status(400).json({ error: 'Invalid futures exchange or token.' });
      return;
    }
    const snapshot = await liveEngine.setContract(exchangeRaw, token);
    res.json(snapshot);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Unable to switch tracked futures contract.',
    });
  }
});

app.post('/api/live/sync-now', async (_req, res) => {
  try {
    const snapshot = await liveEngine.forceSyncNow();
    res.json(snapshot);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Manual sync failed.',
    });
  }
});

app.get('/api/live/cache', (_req, res) => {
  res.json({
    contracts: liveEngine.getCacheSummaries(),
  });
});

function buildRadarSummaryChartHistory(exchange: AngelExchange, token: string) {
  const { entry, sessions } = radarEngine.getCachedContractSummary(token);
  if (!entry || sessions.length === 0) return null;

  const sorted = [...sessions].sort((a, b) => a.date.localeCompare(b.date));
  const latest = sorted[sorted.length - 1];
  const prev = sorted.length >= 2 ? sorted[sorted.length - 2] : null;
  const tickSize = entry.tickSize > 0 ? entry.tickSize : 0.05;

  const chartSessions = sorted.map((s, idx) => {
    const isLatest = idx === sorted.length - 1;
    const isMitigated = sorted.slice(idx + 1).some((later) => later.low <= s.poc && s.poc <= later.high);
    const pocStatus: 'ACTIVE' | 'MITIGATED' | 'CURRENT_SESSION' = isLatest
      ? 'CURRENT_SESSION'
      : isMitigated
        ? 'MITIGATED'
        : 'ACTIVE';
    const [y, m, d] = s.date.split('-').map(Number);
    const epochMs = Date.UTC(y, m - 1, d, 3, 45, 0); // 09:15 IST
    return {
      date: s.date,
      bars: [
        {
          timestamp: `${s.date}T09:15:00+05:30`,
          timeIst: '09:15',
          epochMs,
          open: s.open,
          high: s.high,
          low: s.low,
          close: s.close,
          volume: 0,
        },
      ],
      bins: [],
      summary: {
        profileLow: s.low,
        profileHigh: s.high,
        vah: s.vah,
        poc: s.poc,
        pocLow: s.poc,
        pocHigh: s.poc,
        val: s.val,
        totalVolume: 0,
        vaTargetVolume: 0,
        vaActualVolume: 0,
        vaActualPct: 70,
        rowHeight: tickSize,
        binCount: 0,
        pocBinIndex: 0,
        vahBinIndex: 0,
        valBinIndex: 0,
      },
      pocStatus,
    };
  });

  const nakedPocs = sorted.slice(0, -1).map((s, idx) => {
    const later = sorted.slice(idx + 1);
    const mit = later.find((l) => l.low <= s.poc && s.poc <= l.high) ?? null;
    return {
      id: `${entry.symbol}:${s.date}`,
      originDate: s.date,
      poc: s.poc,
      pocLow: s.poc,
      pocHigh: s.poc,
      status: (mit ? 'MITIGATED' : 'ACTIVE') as 'ACTIVE' | 'MITIGATED',
      isPreviousDayPoc: prev ? s.date === prev.date : false,
      sessionsAge: sorted.length - 1 - idx,
      mitigatedDate: mit ? mit.date : null,
      mitigatedTimeIst: mit ? '09:15' : null,
      gapCount: 0,
    };
  });

  const instrument =
    scripMaster.getByExchangeToken(exchange, token) ?? {
      token: entry.token,
      symbol: entry.symbol,
      name: entry.name,
      expiry: entry.expiry,
      expirySortKey: 0,
      lotsize: entry.lotsize || 1,
      instrumenttype: 'FUTSTK',
      exch_seg: entry.exch_seg || exchange,
      rawTickSizePaise: Math.round(tickSize * 100),
      tickSize,
      freezeQty: 0,
      category: 'FUT' as const,
    };

  return {
    instrument,
    latestSessionDate: latest.date,
    previousDayDate: prev ? prev.date : null,
    previousDayVah: prev ? prev.vah : entry.previousDayVah,
    previousDayPoc: prev ? prev.poc : entry.previousDayPoc,
    previousDayVal: prev ? prev.val : entry.previousDayVal,
    confluenceZones: entry.confluenceZones ?? [],
    nakedPocs,
    sessions: chartSessions,
    summaryOnly: true,
    updatedAtIso: entry.savedAtIso || new Date().toISOString(),
  };
}

let cachedChartKey = '';
let cachedChartRaw: Buffer | null = null;
let cachedChartGz: Buffer | null = null;

app.get('/api/live/chart-history', async (req, res) => {
  try {
    const exchangeRaw = String(req.query.exchange || '').toUpperCase() as AngelExchange;
    const token = String(req.query.token || '').trim();
    if (exchangeRaw && token) {
      if (!ALLOWED_EXCHANGES.has(exchangeRaw) || !TOKEN_RE.test(token)) {
        res.status(400).json({ error: 'Invalid futures exchange or token.' });
        return;
      }
      const current = liveEngine.getSnapshot().instrument;
      if (!current || current.exch_seg !== exchangeRaw || current.token !== token) {
        await liveEngine.setContract(exchangeRaw, token);
      }
    }
    const snap = liveEngine.getSnapshot();
    const inst = snap.instrument;
    const cacheKey = inst ? `${inst.exch_seg}:${inst.token}:${snap.version}` : '';
    const wantsGzip = String(req.headers['accept-encoding'] || '').includes('gzip');

    if (cacheKey && cacheKey === cachedChartKey && cachedChartRaw) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (wantsGzip && cachedChartGz) {
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.end(cachedChartGz);
      } else {
        res.end(cachedChartRaw);
      }
      return;
    }

    const fullHistory = liveEngine.getChartHistory();
    const targetExch = (exchangeRaw || inst?.exch_seg || 'NFO') as AngelExchange;
    const targetToken = token || inst?.token || '';
    const history =
      fullHistory ??
      (targetToken ? buildRadarSummaryChartHistory(targetExch, targetToken) : null);

    if (!history) {
      res.status(404).json({ error: 'No cached history yet for this contract. It will load when Angel One responds.' });
      return;
    }

    const raw = Buffer.from(JSON.stringify(history), 'utf8');
    const gz = zlib.gzipSync(raw, { level: 4 });
    if (cacheKey && fullHistory) {
      cachedChartKey = cacheKey;
      cachedChartRaw = raw;
      cachedChartGz = gz;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (wantsGzip) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.end(gz);
    } else {
      res.end(raw);
    }
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unable to load 30-day chart history.',
    });
  }
});

// 220-stock real-time Futures Proximity Radar endpoints
app.get('/api/radar/state', (_req, res) => {
  res.json(radarEngine.getSnapshot());
});

app.get('/api/radar/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Content-Encoding', 'identity');
  res.flushHeaders?.();

  const send = (payload: unknown) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  send(radarEngine.getSnapshot());

  const onUpdate = (snapshot: unknown) => {
    send(snapshot);
  };
  radarEngine.on('update', onUpdate);

  const heartbeat = setInterval(() => {
    res.write(`: ping\n\n`);
  }, 20_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    radarEngine.off('update', onUpdate);
  });
});

app.post('/api/radar/action', (req, res) => {
  const action = String(req.body?.action || '').trim();
  if (action !== 'start' && action !== 'pause' && action !== 'rebuild') {
    res.status(400).json({ error: 'Invalid radar action (expected start, pause, or rebuild).' });
    return;
  }
  res.json(radarEngine.handleAction(action));
});

app.get('/api/radar/export', (_req, res) => {
  const data = radarEngine.getRawEntries();
  res.json({
    configKey: data.configKey,
    count: data.entries.length,
    entries: data.entries,
  });
});

app.post('/api/radar/hydrate', express.json({ limit: '2mb' }), (req, res) => {
  const raw = req.body?.entries;
  if (!Array.isArray(raw)) {
    res.status(400).json({ error: 'Expected entries array.' });
    return;
  }
  const safeSlice = raw.slice(0, 500);
  const result = radarEngine.hydrateEntries(safeSlice);
  res.json(result);
});

// Actionable 30-day Zone Playbook endpoints
app.get('/api/playbook/board', (_req, res) => {
  try {
    res.json(playbookEngine.getBoard(radarEngine.getSnapshot()));
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unable to build Playbook board.',
    });
  }
});

app.post('/api/playbook/refresh', (req, res) => {
  try {
    const force = Boolean(req.body?.force);
    playbookEngine.startScan(force);
    res.json(playbookEngine.getBoard(radarEngine.getSnapshot()));
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unable to refresh Playbook scan.',
    });
  }
});

// Continuous Playbook Level Study (Real Angel One OPTSTK quotes, T1/T2/SL, Telegram alerts) endpoints
app.get('/api/paper/state', (_req, res) => {
  try {
    res.json(paperEngine.getState());
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unable to load level study state.',
    });
  }
});

app.post('/api/paper/scan-now', async (_req, res) => {
  try {
    const board = playbookEngine.getBoard(radarEngine.getSnapshot());
    res.json(await paperEngine.evaluate(board, true));
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unable to run level study scan.',
    });
  }
});

app.post('/api/paper/manual-buy', async (req, res) => {
  const token = String(req.body?.token || '').trim();
  if (!TOKEN_RE.test(token)) {
    res.status(400).json({ error: 'Invalid futures token.' });
    return;
  }
  try {
    const board = playbookEngine.getBoard(radarEngine.getSnapshot());
    const result = await paperEngine.manualBuy(board, token);
    if (!result.ok) {
      res.status(400).json({ error: result.error || 'Could not open study signal.', state: result.state });
      return;
    }
    res.json(result.state);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unable to execute paper buy.',
    });
  }
});

app.post('/api/paper/close', async (req, res) => {
  const positionId = String(req.body?.positionId || '').trim();
  if (!/^[a-f0-9-]{8,64}$/i.test(positionId)) {
    res.status(400).json({ error: 'Invalid position ID.' });
    return;
  }
  try {
    const result = await paperEngine.closePosition(positionId);
    if (!result.ok) {
      res.status(404).json({ error: result.error || 'Position not found.', state: result.state });
      return;
    }
    res.json(result.state);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unable to close position.',
    });
  }
});

app.post('/api/paper/close-all', async (_req, res) => {
  try {
    res.json(await paperEngine.closeAll());
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unable to close all positions.',
    });
  }
});

app.post('/api/paper/clear', (_req, res) => {
  res.json(paperEngine.clearAll());
});

app.post('/api/paper/test-telegram', async (_req, res) => {
  try {
    const statusBefore = telegramNotifier.getStatus();
    if (!statusBefore.configured) {
      res.status(400).json({
        ok: false,
        error: 'Add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in AI Studio Secrets first.',
        state: paperEngine.getState(),
      });
      return;
    }
    const nowIst = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'medium',
      hour12: false,
    }).format(new Date());
    const sent = await telegramNotifier.sendAlert(
      `ProfileCheck Level Study Alert Test\nConnected successfully at ${nowIst} IST.\nAlerts enabled for: Entry, Target 1 (SL moved to T1), and Final Exit (T2 / T1 Trail SL / SL / EOD).`,
    );
    const state = paperEngine.getState();
    if (!sent) {
      res.status(502).json({
        ok: false,
        error: state.telegram.lastError || 'Telegram rejected the test message.',
        state,
      });
      return;
    }
    res.json(state);
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to send Telegram test alert.',
    });
  }
});

// Continuous event-driven hook: evaluates Playbook Touching setups & open T1/T2/SL triggers directly on every live tick
radarEngine.on('update', (snap) => {
  try {
    const board = playbookEngine.getBoard(snap);
    paperEngine.onMarketUpdate(board);
  } catch {
    // non-fatal background evaluation
  }
});

registerFirestoreRelay(app);

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';
  const port = Number(process.env.PORT || 3000);

  if (!isProd) {
    // Prevent stale browser-cached .vite/deps hashes from splitting React and ReactDOM across restarts
    app.use((req, res, next) => {
      if (!req.path.startsWith('/api/')) {
        delete req.headers['if-none-match'];
        delete req.headers['if-modified-since'];
        const origSetHeader = res.setHeader.bind(res);
        res.setHeader = ((name: string, value: number | string | readonly string[]) => {
          if (name.toLowerCase() === 'cache-control') {
            return origSetHeader(name, 'no-store, no-cache, must-revalidate');
          }
          return origSetHeader(name, value);
        }) as typeof res.setHeader;
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      }
      next();
    });

    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.use((_req, res, next) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        next();
      }
    });
  }

  let warmTimer: NodeJS.Timeout | null = null;
  let radarTimer: NodeJS.Timeout | null = null;

  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`[ProfileCheck] server listening on http://localhost:${port}`);
    // Keep Radar index immediately synced whenever Overview loads or reconciles a contract
    liveEngine.on('scan_ready', (payload: { instrument: import('./server/scripMaster.ts').InstrumentRecord; scan: ReturnType<typeof computeNakedPocs> }) => {
      if (payload?.instrument && payload?.scan) {
        radarEngine.upsertFromScan(payload.instrument, payload.scan);
      }
    });

    // Warm cached Scrip Master, Playbook, Radar WebSocket, and EOD safety watchdog automatically on boot
    warmTimer = setTimeout(() => {
      scripMaster.ensureLoaded(false).catch((err) => {
        console.warn('[scripMaster] initial warm failed:', err instanceof Error ? err.message : err);
      });
      playbookEngine.warmOnBoot();
      liveEngine.start();
    }, 100);

    radarTimer = setTimeout(() => {
      radarEngine.start();
      paperEngine.startEodWatchdog(() => playbookEngine.getBoard(radarEngine.getSnapshot()));
    }, 250);
  });

  const shutdown = () => {
    if (warmTimer) clearTimeout(warmTimer);
    if (radarTimer) clearTimeout(radarTimer);
    paperEngine.stopEodWatchdog();
    paperEngine.flushPendingSave();
    radarEngine.stop();
    liveEngine.stop();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

process.on('unhandledRejection', (reason) => {
  console.error('[ProfileCheck] unhandledRejection:', reason instanceof Error ? reason.message : reason);
});

startServer();
