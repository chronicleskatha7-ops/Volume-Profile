import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId: string;
  apiKey: string;
}

const CONFIG_PATH = path.join(process.cwd(), 'firebase-applet-config.json');
const firebaseConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as FirebaseAppletConfig;

const DB_ROOT = `projects/${firebaseConfig.projectId}/databases/${firebaseConfig.firestoreDatabaseId}/documents`;
const REST_BASE = `https://firestore.googleapis.com/v1/${DB_ROOT}`;

// Strict path allowlist: only user account doc, radar_meta/index, and radar_entries/{token}.
const ALLOWED_DOC_PATH_RE =
  /^users\/[a-zA-Z0-9_-]{1,128}(\/(radar_meta\/index|radar_entries\/[a-zA-Z0-9_-]{1,32}))?$/;
const UID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function extractBearerHeader(req: express.Request): string | null {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  if (!token || token.length > 8192) return null;
  return `Bearer ${token}`;
}

/**
 * Same-origin HTTPS relay to Cloud Firestore REST API for browsers whose local
 * network/firewall blocks direct access to firestore.googleapis.com.
 *
 * Security model:
 * - Zero admin SDK / service account / secret keys.
 * - Forwards the caller's own signed Firebase Auth ID token verbatim.
 * - Firestore verifies the JWT and enforces every deployed rule in firestore.rules.
 * - Enforces a strict path allowlist (no arbitrary URL or collection forwarding).
 */
export function registerFirestoreRelay(app: express.Express): void {
  app.get('/api/cloud/firestore/probe', async (_req, res) => {
    try {
      const upstream = await fetch(
        `${REST_BASE}/test/connection?key=${encodeURIComponent(firebaseConfig.apiKey)}`,
        { method: 'GET', signal: AbortSignal.timeout(6_000) },
      );
      res.json({
        ok: upstream.status === 200 || upstream.status === 404,
        status: upstream.status,
      });
    } catch {
      res.status(502).json({ ok: false, status: 0 });
    }
  });

  app.post('/api/cloud/firestore/get', express.json({ limit: '32kb' }), async (req, res) => {
    const authHeader = extractBearerHeader(req);
    if (!authHeader) {
      res.status(401).json({ error: 'Missing Firebase Auth Bearer token.' });
      return;
    }
    const relPath = String(req.body?.path || '').trim().replace(/^\/+/, '');
    if (!ALLOWED_DOC_PATH_RE.test(relPath)) {
      res.status(400).json({ error: 'Disallowed Firestore document path.' });
      return;
    }
    try {
      const upstream = await fetch(`${REST_BASE}/${relPath}`, {
        method: 'GET',
        headers: { Authorization: authHeader },
        signal: AbortSignal.timeout(10_000),
      });
      const text = await upstream.text();
      res.status(upstream.status).type('application/json').send(text || '{}');
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Upstream Firestore GET failed.' });
    }
  });

  app.post('/api/cloud/firestore/query', express.json({ limit: '32kb' }), async (req, res) => {
    const authHeader = extractBearerHeader(req);
    if (!authHeader) {
      res.status(401).json({ error: 'Missing Firebase Auth Bearer token.' });
      return;
    }
    const uid = String(req.body?.uid || '').trim();
    const collectionId = String(req.body?.collectionId || '').trim();
    const rawLimit = Number(req.body?.limit ?? 350);
    const limitCount = Number.isFinite(rawLimit) ? Math.max(1, Math.min(350, Math.round(rawLimit))) : 350;

    if (!UID_RE.test(uid) || collectionId !== 'radar_entries') {
      res.status(400).json({ error: 'Disallowed Firestore query target.' });
      return;
    }
    try {
      const upstream = await fetch(`${REST_BASE}/users/${encodeURIComponent(uid)}:runQuery`, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'radar_entries' }],
            where: {
              fieldFilter: {
                field: { fieldPath: 'ownerId' },
                op: 'EQUAL',
                value: { stringValue: uid },
              },
            },
            limit: limitCount,
          },
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const text = await upstream.text();
      res.status(upstream.status).type('application/json').send(text || '[]');
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Upstream Firestore query failed.' });
    }
  });

  app.post('/api/cloud/firestore/commit', express.json({ limit: '2mb' }), async (req, res) => {
    const authHeader = extractBearerHeader(req);
    if (!authHeader) {
      res.status(401).json({ error: 'Missing Firebase Auth Bearer token.' });
      return;
    }
    const writes = req.body?.writes;
    if (!Array.isArray(writes) || writes.length === 0 || writes.length > 400) {
      res.status(400).json({ error: 'Invalid commit writes array.' });
      return;
    }

    const prefix = `${DB_ROOT}/`;
    for (const w of writes) {
      const name = typeof w?.update?.name === 'string' ? w.update.name : '';
      if (!name.startsWith(prefix)) {
        res.status(400).json({ error: 'Disallowed Firestore write target database.' });
        return;
      }
      const relPath = name.slice(prefix.length);
      if (!ALLOWED_DOC_PATH_RE.test(relPath)) {
        res.status(400).json({ error: 'Disallowed Firestore write document path.' });
        return;
      }
    }

    try {
      const upstream = await fetch(`${REST_BASE}:commit`, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ writes }),
        signal: AbortSignal.timeout(25_000),
      });
      const text = await upstream.text();
      res.status(upstream.status).type('application/json').send(text || '{}');
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Upstream Firestore commit failed.' });
    }
  });
}
