import type { User } from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

const DB_ROOT = `projects/${firebaseConfig.projectId}/databases/${firebaseConfig.firestoreDatabaseId}/documents`;
const REST_BASE = `https://firestore.googleapis.com/v1/${DB_ROOT}`;

// Tracks whether direct browser -> firestore.googleapis.com REST works or whether we
// should route the user's own Bearer-authenticated requests through our same-origin relay.
let useServerRelay = false;

type FirestoreValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { stringValue: string }
  | { timestampValue: string }
  | { arrayValue: { values?: FirestoreValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreValue> } };

export const SERVER_TIME = Symbol('SERVER_TIME');

function encodeValue(val: unknown): FirestoreValue {
  if (val === null || val === undefined) {
    return { nullValue: null };
  }
  if (typeof val === 'boolean') {
    return { booleanValue: val };
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return { nullValue: null };
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (typeof val === 'string') {
    return { stringValue: val };
  }
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map((item) => encodeValue(item)) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, FirestoreValue> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v === undefined || v === SERVER_TIME) continue;
      fields[k] = encodeValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function decodeValue(val: FirestoreValue | undefined): unknown {
  if (!val) return null;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return val.doubleValue;
  if ('stringValue' in val) return val.stringValue;
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) {
    return (val.arrayValue.values ?? []).map((item) => decodeValue(item));
  }
  if ('mapValue' in val) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val.mapValue.fields ?? {})) {
      out[k] = decodeValue(v);
    }
    return out;
  }
  return null;
}

function encodeDocFields(obj: Record<string, unknown>): {
  fields: Record<string, FirestoreValue>;
  serverTimeFields: string[];
} {
  const fields: Record<string, FirestoreValue> = {};
  const serverTimeFields: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (v === SERVER_TIME) {
      serverTimeFields.push(k);
      continue;
    }
    fields[k] = encodeValue(v);
  }
  return { fields, serverTimeFields };
}

function decodeDocFields(raw?: Record<string, FirestoreValue>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw)) {
    out[k] = decodeValue(v);
  }
  return out;
}

async function authHeaders(user: User): Promise<Record<string, string>> {
  const token = await user.getIdToken();
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

function isFetchTimeoutOrNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err ?? '').toLowerCase();
  return (
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('abort') ||
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network error')
  );
}

export function setUseServerRelay(active: boolean): void {
  useServerRelay = active;
}

export async function probeDirectFirestore(timeoutMs = 2_000): Promise<boolean> {
  try {
    const res = await fetch(
      `${REST_BASE}/test/connection?key=${encodeURIComponent(firebaseConfig.apiKey)}`,
      { method: 'GET', signal: AbortSignal.timeout(timeoutMs) },
    );
    if (res.status === 200 || res.status === 404) {
      return true;
    }
  } catch {
    // Direct access blocked or timed out
  }
  return false;
}

export async function probeRelayFirestore(timeoutMs = 6_000): Promise<boolean> {
  try {
    const relayRes = await fetch('/api/cloud/firestore/probe', {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (relayRes.ok) {
      const data = (await relayRes.json()) as { ok?: boolean };
      if (data.ok) {
        return true;
      }
    }
  } catch {
    // Relay unreachable
  }
  return false;
}

/**
 * Lightweight reachability check against Cloud Firestore:
 * 1) Try direct browser -> firestore.googleapis.com REST first (2.5s cap).
 * 2) If blocked/timed out by client network, fall back to the same-origin relay
 *    (/api/cloud/firestore/probe), which forwards only signed user tokens.
 */
export async function probeFirestoreRest(timeoutMs = 2_500): Promise<boolean> {
  if (await probeDirectFirestore(timeoutMs)) {
    useServerRelay = false;
    return true;
  }
  const relayOk = await probeRelayFirestore();
  if (relayOk) {
    useServerRelay = true;
  }
  return relayOk;
}

async function runRelayWithRetry<T>(
  relayCall: () => Promise<T>,
  directFallback?: () => Promise<T>,
): Promise<T> {
  try {
    return await relayCall();
  } catch (err) {
    if (!isFetchTimeoutOrNetworkError(err)) throw err;
    if (directFallback) {
      try {
        const res = await directFallback();
        useServerRelay = false;
        return res;
      } catch {
        // Direct REST also blocked/failed; retry the relay once after a short delay
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
    return await relayCall();
  }
}

export async function restGetDoc(
  user: User,
  relativePath: string,
): Promise<{ exists: boolean; data: Record<string, unknown> | null }> {
  const cleanPath = relativePath.replace(/^\/+/, '');
  const headers = await authHeaders(user);

  const callDirect = async (timeoutMs = 5_000): Promise<{ exists: boolean; data: Record<string, unknown> | null }> => {
    const res = await fetch(`${REST_BASE}/${cleanPath}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) {
      return { exists: false, data: null };
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Firestore REST GET ${res.status}: ${errText.slice(0, 200)}`);
    }
    const json = (await res.json()) as { fields?: Record<string, FirestoreValue> };
    return { exists: true, data: decodeDocFields(json.fields) };
  };

  const callRelay = async (): Promise<{ exists: boolean; data: Record<string, unknown> | null }> => {
    const res = await fetch('/api/cloud/firestore/get', {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: cleanPath }),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 404) {
      return { exists: false, data: null };
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Firestore relay GET ${res.status}: ${errText.slice(0, 200)}`);
    }
    const json = (await res.json()) as { fields?: Record<string, FirestoreValue> };
    return { exists: true, data: decodeDocFields(json.fields) };
  };

  if (useServerRelay) {
    return await runRelayWithRetry(callRelay, () => callDirect(5_000));
  }

  try {
    return await callDirect(4_000);
  } catch (err) {
    if (!isFetchTimeoutOrNetworkError(err)) throw err;
    useServerRelay = true;
    return await runRelayWithRetry(callRelay);
  }
}

export async function restQueryOwnerCollection(
  user: User,
  parentRelativePath: string,
  collectionId: string,
  limitCount: number,
): Promise<Array<Record<string, unknown>>> {
  const cleanParent = parentRelativePath.replace(/^\/+/, '');
  const headers = await authHeaders(user);

  const parseRows = (rows: Array<{ document?: { fields?: Record<string, FirestoreValue> } }>) => {
    const docs: Array<Record<string, unknown>> = [];
    for (const row of rows) {
      if (row.document?.fields) {
        docs.push(decodeDocFields(row.document.fields));
      }
    }
    return docs;
  };

  const callDirect = async (timeoutMs = 5_000): Promise<Array<Record<string, unknown>>> => {
    const res = await fetch(`${REST_BASE}/${cleanParent}:runQuery`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'ownerId' },
              op: 'EQUAL',
              value: { stringValue: user.uid },
            },
          },
          limit: limitCount,
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Firestore REST query ${res.status}: ${errText.slice(0, 200)}`);
    }
    const rows = (await res.json()) as Array<{ document?: { fields?: Record<string, FirestoreValue> } }>;
    return parseRows(rows);
  };

  const callRelay = async (): Promise<Array<Record<string, unknown>>> => {
    const res = await fetch('/api/cloud/firestore/query', {
      method: 'POST',
      headers,
      body: JSON.stringify({ uid: user.uid, collectionId, limit: limitCount }),
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Firestore relay query ${res.status}: ${errText.slice(0, 200)}`);
    }
    const rows = (await res.json()) as Array<{ document?: { fields?: Record<string, FirestoreValue> } }>;
    return parseRows(rows);
  };

  if (useServerRelay) {
    return await runRelayWithRetry(callRelay, () => callDirect(6_000));
  }

  try {
    return await callDirect(4_500);
  } catch (err) {
    if (!isFetchTimeoutOrNetworkError(err)) throw err;
    useServerRelay = true;
    return await runRelayWithRetry(callRelay);
  }
}

export interface RestCommitWrite {
  relativePath: string;
  data: Record<string, unknown>;
  mergeMaskOnly?: boolean;
  mustNotExist?: boolean;
}

export async function restCommitWrites(user: User, writes: RestCommitWrite[]): Promise<void> {
  if (writes.length === 0) return;
  const headers = await authHeaders(user);
  const bodyWrites = writes.map((w) => {
    const cleanPath = w.relativePath.replace(/^\/+/, '');
    const { fields, serverTimeFields } = encodeDocFields(w.data);
    const writeObj: Record<string, unknown> = {
      update: {
        name: `${DB_ROOT}/${cleanPath}`,
        fields,
      },
    };
    if (w.mergeMaskOnly) {
      writeObj.updateMask = { fieldPaths: Object.keys(fields) };
    }
    if (serverTimeFields.length > 0) {
      writeObj.updateTransforms = serverTimeFields.map((fieldPath) => ({
        fieldPath,
        setToServerValue: 'REQUEST_TIME',
      }));
    }
    if (w.mustNotExist) {
      writeObj.currentDocument = { exists: false };
    }
    return writeObj;
  });

  const callDirect = async (timeoutMs = 6_000): Promise<void> => {
    const res = await fetch(`${REST_BASE}:commit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ writes: bodyWrites }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Firestore REST commit ${res.status}: ${errText.slice(0, 200)}`);
    }
  };

  const callRelay = async (): Promise<void> => {
    const res = await fetch('/api/cloud/firestore/commit', {
      method: 'POST',
      headers,
      body: JSON.stringify({ writes: bodyWrites }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Firestore relay commit ${res.status}: ${errText.slice(0, 200)}`);
    }
  };

  if (useServerRelay) {
    await runRelayWithRetry(callRelay, () => callDirect(6_000));
    return;
  }

  try {
    await callDirect(5_000);
  } catch (err) {
    if (!isFetchTimeoutOrNetworkError(err)) throw err;
    useServerRelay = true;
    await runRelayWithRetry(callRelay);
  }
}
