import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { scripMaster } from './server/scripMaster.ts';
import { angelClient } from './server/angelClient.ts';
import { liveEngine, type LiveEngineSnapshot } from './server/liveEngine.ts';
import { tickDeltaEngine, type TickDeltaTimeframe } from './server/tickDeltaEngine.ts';
import { optionEdgeEngine, type OptionEdgeSnapshot } from './server/optionEdgeEngine.ts';
import { edgeRecorder } from './server/edgeRecorder.ts';
import { autoPaperEngine, type AutoPaperSnapshot } from './server/autoPaperEngine.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: '100kb' }));

// Built-in gzip compression for large JSON responses (e.g. 30-day NIFTY chart-history)
app.use('/api', (req, res, next) => {
  if (
    req.path === '/live/stream' ||
    req.path === '/tick-delta/stream' ||
    req.path === '/option-edge/stream' ||
    req.path === '/auto-paper/stream' ||
    req.path === '/auto-paper/export'
  ) {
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
    scripMaster: scripMaster.getStatus(),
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

// NIFTY-only automated live Volume Profile endpoints
app.get('/api/live/state', (_req, res) => {
  res.json(liveEngine.getSnapshot());
});

let lastLiveVersion = -1;
let lastLiveFrame = '';

function getLiveSseFrame(snap: LiveEngineSnapshot): string {
  if (snap.version !== lastLiveVersion || !lastLiveFrame) {
    lastLiveVersion = snap.version;
    lastLiveFrame = `data: ${JSON.stringify(snap)}\n\n`;
  }
  return lastLiveFrame;
}

app.get('/api/live/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Content-Encoding', 'identity');
  res.flushHeaders?.();

  res.write(getLiveSseFrame(liveEngine.getSnapshot()));

  const onUpdate = (snapshot: LiveEngineSnapshot) => {
    res.write(getLiveSseFrame(snapshot));
  };
  liveEngine.on('update', onUpdate);

  const heartbeat = setInterval(() => {
    res.write(`: ping\n\n`);
  }, 20_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    liveEngine.off('update', onUpdate);
  });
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

let cachedChartKey = '';
let cachedChartEtag = '';
let cachedChartRaw: Buffer | null = null;
let cachedChartGz: Buffer | null = null;

app.get('/api/live/chart-history', (req, res) => {
  try {
    const snap = liveEngine.getSnapshot();
    const inst = snap.instrument;
    const cacheKey = inst ? `${inst.exch_seg}:${inst.token}:${snap.version}` : '';
    const wantsGzip = String(req.headers['accept-encoding'] || '').includes('gzip');

    if (cacheKey && cacheKey === cachedChartKey && cachedChartRaw) {
      if (req.headers['if-none-match'] === cachedChartEtag) {
        res.status(304).end();
        return;
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('ETag', cachedChartEtag);
      res.setHeader('Cache-Control', 'no-cache');
      if (wantsGzip && cachedChartGz) {
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.end(cachedChartGz);
      } else {
        res.end(cachedChartRaw);
      }
      return;
    }

    const history = liveEngine.getChartHistory();
    if (!history) {
      res.status(404).json({
        error: 'No cached NIFTY history yet. It will load automatically when Angel One responds.',
      });
      return;
    }

    const raw = Buffer.from(JSON.stringify(history), 'utf8');
    const etag = `"${cacheKey || Date.now()}"`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'no-cache');

    if (!wantsGzip) {
      if (cacheKey) {
        cachedChartKey = cacheKey;
        cachedChartEtag = etag;
        cachedChartRaw = raw;
        cachedChartGz = null;
      }
      res.end(raw);
      return;
    }

    zlib.gzip(raw, { level: 4 }, (err, gz) => {
      if (err) {
        res.end(raw);
        return;
      }
      if (cacheKey) {
        cachedChartKey = cacheKey;
        cachedChartEtag = etag;
        cachedChartRaw = raw;
        cachedChartGz = gz;
      }
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.end(gz);
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unable to load 30-day NIFTY chart history.',
    });
  }
});

// Additional NIFTY-only Mode 3 SnapQuote live tick-delta endpoints (isolated from 1m proxy CVD)
app.get('/api/tick-delta/state', (req, res) => {
  const date = typeof req.query.date === 'string' ? req.query.date.trim() : undefined;
  const rawBinStep = Number(req.query.binStep ?? 5);
  const binStep = [1, 2, 5, 10].includes(rawBinStep) ? rawBinStep : 5;
  const rawTf = Number(req.query.timeframe ?? 5);
  const timeframe: TickDeltaTimeframe = rawTf === 1 || rawTf === 15 ? rawTf : 5;
  res.json(tickDeltaEngine.getSnapshotView({ date, binStep, timeframe }));
});

app.get('/api/tick-delta/profiles', (req, res) => {
  const rawBinStep = Number(req.query.binStep ?? 5);
  const binStep = [1, 2, 5, 10].includes(rawBinStep) ? rawBinStep : 5;
  res.json(tickDeltaEngine.getChartDeltaProfiles(binStep));
});

app.get('/api/tick-delta/stream', (req, res) => {
  const date = typeof req.query.date === 'string' ? req.query.date.trim() : undefined;
  const rawBinStep = Number(req.query.binStep ?? 5);
  const binStep = [1, 2, 5, 10].includes(rawBinStep) ? rawBinStep : 5;
  const rawTf = Number(req.query.timeframe ?? 5);
  const timeframe: TickDeltaTimeframe = rawTf === 1 || rawTf === 15 ? rawTf : 5;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Content-Encoding', 'identity');
  res.flushHeaders?.();

  const send = () => {
    res.write(`data: ${JSON.stringify(tickDeltaEngine.getSnapshotView({ date, binStep, timeframe }))}\n\n`);
  };

  send();
  const onUpdate = () => {
    send();
  };
  tickDeltaEngine.on('update', onUpdate);

  const heartbeat = setInterval(() => {
    res.write(`: ping\n\n`);
  }, 20_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    tickDeltaEngine.off('update', onUpdate);
  });
});

// NIFTY Option Edge correlated decision screen endpoints
app.get('/api/option-edge/state', (_req, res) => {
  res.json(optionEdgeEngine.getSnapshot());
});

app.post('/api/option-edge/refresh', async (_req, res) => {
  try {
    res.json(await optionEdgeEngine.refresh(true));
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unable to refresh Option Edge snapshot.',
    });
  }
});

app.get('/api/option-edge/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Content-Encoding', 'identity');
  res.flushHeaders?.();

  const send = (snapshot: OptionEdgeSnapshot) => {
    res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
  };

  send(optionEdgeEngine.getSnapshot());
  const onUpdate = (snapshot: OptionEdgeSnapshot) => {
    send(snapshot);
  };
  optionEdgeEngine.on('update', onUpdate);

  const heartbeat = setInterval(() => {
    res.write(`: ping\n\n`);
  }, 20_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    optionEdgeEngine.off('update', onUpdate);
  });
});

app.get('/api/option-edge/history', (_req, res) => {
  const snap = optionEdgeEngine.getSnapshot();
  res.json(edgeRecorder.getHistorySummary(snap.istDay, snap.marketPhase));
});

app.get('/api/option-edge/history/:date', (req, res) => {
  const date = String(req.params.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: 'Invalid date format (expected YYYY-MM-DD).' });
    return;
  }
  const snapshots = edgeRecorder.getDaySnapshots(date);
  res.json({ date, count: snapshots.length, snapshots });
});

// Automated NIFTY paper trading & analytics endpoints
app.get('/api/auto-paper/state', (_req, res) => {
  res.json(autoPaperEngine.getSnapshot());
});

app.get('/api/auto-paper/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Content-Encoding', 'identity');
  res.flushHeaders?.();

  const send = (snapshot: AutoPaperSnapshot) => {
    res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
  };

  send(autoPaperEngine.getSnapshot());
  const onUpdate = (snapshot: AutoPaperSnapshot) => {
    send(snapshot);
  };
  autoPaperEngine.on('update', onUpdate);

  const heartbeat = setInterval(() => {
    res.write(`: ping\n\n`);
  }, 20_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    autoPaperEngine.off('update', onUpdate);
  });
});

app.post('/api/auto-paper/config', (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    res.json(autoPaperEngine.updateConfig(body));
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Unable to update paper trading configuration.',
    });
  }
});

app.post('/api/auto-paper/square-off', (_req, res) => {
  try {
    res.json(autoPaperEngine.manualSquareOff());
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unable to square off open paper position.',
    });
  }
});

app.post('/api/auto-paper/reset', (_req, res) => {
  try {
    res.json(autoPaperEngine.resetAccount());
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unable to reset paper trading account.',
    });
  }
});

app.get('/api/auto-paper/export', (_req, res) => {
  const csv = autoPaperEngine.toCsv();
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="profilecheck-auto-paper-trades.csv"');
  res.end(csv);
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';
  const port = Number(process.env.PORT || 3000);

  if (!isProd) {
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
  const onEdgeUpdate = (snapshot: OptionEdgeSnapshot) => {
    edgeRecorder.observe(snapshot);
    autoPaperEngine.observe(snapshot);
  };

  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`[ProfileCheck] NIFTY chart server listening on http://localhost:${port}`);
    warmTimer = setTimeout(() => {
      scripMaster.ensureLoaded(false).catch((err) => {
        console.warn('[scripMaster] initial warm failed:', err instanceof Error ? err.message : err);
      });
      edgeRecorder.start();
      autoPaperEngine.start();
      optionEdgeEngine.on('update', onEdgeUpdate);
      liveEngine.start();
      tickDeltaEngine.start();
      optionEdgeEngine.start();
    }, 100);
  });

  const shutdown = () => {
    if (warmTimer) clearTimeout(warmTimer);
    optionEdgeEngine.off('update', onEdgeUpdate);
    optionEdgeEngine.stop();
    tickDeltaEngine.stop();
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
