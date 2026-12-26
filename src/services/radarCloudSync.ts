import type { User } from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  auth,
  db,
  handleFirestoreError,
  isRestFallbackActive,
  isTransientFirestoreOfflineError,
  OperationType,
  setRestFallbackActive,
  waitForFirestoreTransport,
} from '../firebase.ts';
import {
  restCommitWrites,
  restGetDoc,
  restQueryOwnerCollection,
  SERVER_TIME,
} from './firestoreRest.ts';
import type { RadarStoredEntry } from '../types.ts';

const ID_RE = /^[a-zA-Z0-9_-]+$/;
const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const EXCH_RE = /^[A-Z]+$/;
const BATCH_CHUNK_SIZE = 350;
const MAX_LIST_ITEMS = 60;

async function runWithRestFallback<T>(
  user: User | null,
  sdkCall: () => Promise<T>,
  restCall: (activeUser: User) => Promise<T>,
): Promise<T> {
  await waitForFirestoreTransport();
  if (isRestFallbackActive() && user) {
    return await restCall(user);
  }
  try {
    return await sdkCall();
  } catch (err) {
    if (user && isTransientFirestoreOfflineError(err)) {
      const result = await restCall(user);
      setRestFallbackActive(true);
      return result;
    }
    throw err;
  }
}

function clampStr(val: string | undefined | null, maxLen: number): string {
  return String(val ?? '').trim().slice(0, maxLen);
}

function sanitizeIsoDate(val: string | null | undefined): string | null {
  if (!val) return null;
  const s = String(val).trim().slice(0, 10);
  return DATE_RE.test(s) ? s : null;
}

function sanitizeEntryFields(uid: string, raw: RadarStoredEntry): Record<string, unknown> | null {
  const token = clampStr(raw.token, 32);
  const exch = clampStr(raw.exch_seg, 8).toUpperCase();
  const indexedForDay = sanitizeIsoDate(raw.indexedForDay);
  const latestSessionDate = sanitizeIsoDate(raw.latestSessionDate);

  if (
    !ID_RE.test(token) ||
    !EXCH_RE.test(exch) ||
    !indexedForDay ||
    !latestSessionDate ||
    !Number.isFinite(raw.latestClose) ||
    raw.latestClose <= 0 ||
    !Number.isFinite(raw.tickSize) ||
    raw.tickSize <= 0
  ) {
    return null;
  }

  const activeNakedPocs = (Array.isArray(raw.activeNakedPocs) ? raw.activeNakedPocs : [])
    .slice(0, MAX_LIST_ITEMS)
    .map((p) => ({
      id: clampStr(p.id, 64),
      originDate: sanitizeIsoDate(p.originDate) || latestSessionDate,
      poc: Number.isFinite(p.poc) ? p.poc : 0,
      sessionsAge: Number.isFinite(p.sessionsAge) ? Math.max(0, Math.round(p.sessionsAge)) : 0,
      gapCount: Number.isFinite(p.gapCount) ? Math.max(0, Math.round(p.gapCount)) : 0,
    }));

  const confluenceZones = (Array.isArray(raw.confluenceZones) ? raw.confluenceZones : [])
    .slice(0, MAX_LIST_ITEMS)
    .map((z) => ({
      id: clampStr(z.id, 64),
      low: Number.isFinite(z.low) ? z.low : 0,
      high: Number.isFinite(z.high) ? z.high : 0,
      center: Number.isFinite(z.center) ? z.center : 0,
      widthPct: Number.isFinite(z.widthPct) ? z.widthPct : 0,
      memberCount: Number.isFinite(z.memberCount) ? Math.max(0, Math.round(z.memberCount)) : 0,
      labels: (Array.isArray(z.labels) ? z.labels : []).slice(0, 12).map((l) => clampStr(l, 40)),
    }));

  const prevDayDate = sanitizeIsoDate(raw.previousDayDate);

  return {
    ownerId: uid,
    token,
    exch_seg: exch,
    symbol: clampStr(raw.symbol, 40) || token,
    name: clampStr(raw.name, 32) || token,
    expiry: clampStr(raw.expiry, 16),
    tickSize: raw.tickSize,
    lotsize: Number.isFinite(raw.lotsize) && raw.lotsize >= 1 ? Math.round(raw.lotsize) : 1,
    configKey: clampStr(raw.configKey, 160),
    indexedForDay,
    latestSessionDate,
    latestClose: raw.latestClose,
    latestHigh: Number.isFinite(raw.latestHigh) && raw.latestHigh >= 0 ? raw.latestHigh : raw.latestClose,
    latestLow: Number.isFinite(raw.latestLow) && raw.latestLow >= 0 ? raw.latestLow : raw.latestClose,
    priorSessionsCount:
      Number.isFinite(raw.priorSessionsCount) && raw.priorSessionsCount >= 0
        ? Math.min(200, Math.round(raw.priorSessionsCount))
        : 0,
    previousDayDate: prevDayDate,
    previousDayVah: typeof raw.previousDayVah === 'number' && Number.isFinite(raw.previousDayVah) ? raw.previousDayVah : null,
    previousDayPoc: typeof raw.previousDayPoc === 'number' && Number.isFinite(raw.previousDayPoc) ? raw.previousDayPoc : null,
    previousDayVal: typeof raw.previousDayVal === 'number' && Number.isFinite(raw.previousDayVal) ? raw.previousDayVal : null,
    activeNakedPocs,
    confluenceZones,
    savedAtIso: clampStr(raw.savedAtIso, 40) || new Date().toISOString(),
  };
}

function parseEntryRow(data: Partial<RadarStoredEntry>): RadarStoredEntry | null {
  if (
    data &&
    typeof data.token === 'string' &&
    typeof data.symbol === 'string' &&
    typeof data.latestClose === 'number' &&
    Array.isArray(data.activeNakedPocs) &&
    Array.isArray(data.confluenceZones)
  ) {
    return {
      exch_seg: String(data.exch_seg || 'NFO'),
      token: data.token,
      symbol: data.symbol,
      name: String(data.name || data.symbol),
      expiry: String(data.expiry || ''),
      tickSize: Number(data.tickSize || 0.05),
      lotsize: Number(data.lotsize || 1),
      configKey: String(data.configKey || ''),
      indexedForDay: String(data.indexedForDay || ''),
      latestSessionDate: String(data.latestSessionDate || ''),
      latestClose: data.latestClose,
      latestHigh: Number(data.latestHigh ?? data.latestClose),
      latestLow: Number(data.latestLow ?? data.latestClose),
      priorSessionsCount: Number(data.priorSessionsCount ?? 0),
      previousDayDate: data.previousDayDate ?? null,
      previousDayVah: data.previousDayVah ?? null,
      previousDayPoc: data.previousDayPoc ?? null,
      previousDayVal: data.previousDayVal ?? null,
      activeNakedPocs: data.activeNakedPocs,
      confluenceZones: data.confluenceZones,
      savedAtIso: String(data.savedAtIso || ''),
    };
  }
  return null;
}

export async function ensureUserDoc(user: User): Promise<void> {
  const path = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  let exists = false;
  try {
    exists = await runWithRestFallback(
      user,
      async () => (await getDoc(ref)).exists(),
      async (u) => (await restGetDoc(u, path)).exists,
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }

  if (!exists) {
    const displayName = clampStr(user.displayName, 120) || 'Trader';
    try {
      await runWithRestFallback(
        user,
        async () => {
          await setDoc(ref, {
            ownerId: user.uid,
            displayName,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        },
        async (u) => {
          await restCommitWrites(u, [
            {
              relativePath: path,
              mustNotExist: true,
              data: {
                ownerId: u.uid,
                displayName,
                createdAt: SERVER_TIME,
                updatedAt: SERVER_TIME,
              },
            },
          ]);
        },
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, path);
    }
  }
}

export async function loadRadarFromCloud(
  uid: string,
  userOverride?: User | null,
): Promise<{
  entries: RadarStoredEntry[];
  metaCount: number | null;
}> {
  const activeUser = userOverride ?? auth.currentUser;
  const colPath = `users/${uid}/radar_entries`;
  try {
    const rawDocs = await runWithRestFallback(
      activeUser,
      async () => {
        const q = query(
          collection(db, 'users', uid, 'radar_entries'),
          where('ownerId', '==', uid),
          limit(350),
        );
        const snap = await getDocs(q);
        return snap.docs.map((d) => d.data() as Partial<RadarStoredEntry>);
      },
      async (u) => {
        const rows = await restQueryOwnerCollection(u, `users/${uid}`, 'radar_entries', 350);
        return rows as Partial<RadarStoredEntry>[];
      },
    );

    const entries: RadarStoredEntry[] = [];
    for (const data of rawDocs) {
      const parsed = parseEntryRow(data);
      if (parsed) entries.push(parsed);
    }

    let metaCount: number | null = null;
    try {
      const metaData = await runWithRestFallback(
        activeUser,
        async () => {
          const metaSnap = await getDoc(doc(db, 'users', uid, 'radar_meta', 'index'));
          return metaSnap.exists() ? (metaSnap.data() as Record<string, unknown>) : null;
        },
        async (u) => {
          const r = await restGetDoc(u, `users/${uid}/radar_meta/index`);
          return r.exists ? r.data : null;
        },
      );
      if (metaData && typeof metaData.entryCount === 'number') {
        metaCount = metaData.entryCount;
      }
    } catch {
      // non-fatal if meta doc not yet created
    }

    return { entries, metaCount };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, colPath);
  }
}

export async function saveRadarDiffToCloud(params: {
  uid: string;
  user?: User | null;
  configKey: string;
  istDay: string;
  allEntries: RadarStoredEntry[];
  lastSyncedSavedAt: Map<string, string>;
}): Promise<{ uploaded: number; total: number }> {
  const { uid, configKey, istDay, allEntries, lastSyncedSavedAt } = params;
  const activeUser = params.user ?? auth.currentUser;
  const pending: Array<{ token: string; savedAtIso: string; fields: Record<string, unknown> }> = [];

  for (const entry of allEntries) {
    if (!entry?.token || !entry?.savedAtIso) continue;
    if (lastSyncedSavedAt.get(entry.token) === entry.savedAtIso) continue;
    const fields = sanitizeEntryFields(uid, entry);
    if (fields) {
      pending.push({ token: entry.token, savedAtIso: entry.savedAtIso, fields });
    }
  }

  if (pending.length === 0) {
    return { uploaded: 0, total: allEntries.length };
  }

  const colPath = `users/${uid}/radar_entries`;
  try {
    for (let i = 0; i < pending.length; i += BATCH_CHUNK_SIZE) {
      const chunk = pending.slice(i, i + BATCH_CHUNK_SIZE);
      await runWithRestFallback(
        activeUser,
        async () => {
          const batch = writeBatch(db);
          for (const item of chunk) {
            const ref = doc(db, 'users', uid, 'radar_entries', item.token);
            batch.set(ref, { ...item.fields, updatedAt: serverTimestamp() });
          }
          await batch.commit();
        },
        async (u) => {
          await restCommitWrites(
            u,
            chunk.map((item) => ({
              relativePath: `users/${uid}/radar_entries/${item.token}`,
              data: { ...item.fields, updatedAt: SERVER_TIME },
            })),
          );
        },
      );
      for (const item of chunk) {
        lastSyncedSavedAt.set(item.token, item.savedAtIso);
      }
    }

    const metaPath = `users/${uid}/radar_meta/index`;
    const metaRef = doc(db, 'users', uid, 'radar_meta', 'index');
    const safeDay = sanitizeIsoDate(istDay) || new Date().toISOString().slice(0, 10);
    const safeConfig = clampStr(configKey, 160);
    const safeCount = Math.min(500, allEntries.length);

    try {
      await runWithRestFallback(
        activeUser,
        async () => {
          const existingMeta = await getDoc(metaRef);
          if (existingMeta.exists()) {
            await updateDoc(metaRef, {
              configKey: safeConfig,
              entryCount: safeCount,
              latestIstDay: safeDay,
              updatedAt: serverTimestamp(),
            });
          } else {
            await setDoc(metaRef, {
              ownerId: uid,
              configKey: safeConfig,
              entryCount: safeCount,
              latestIstDay: safeDay,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }
        },
        async (u) => {
          const existing = await restGetDoc(u, metaPath);
          if (existing.exists) {
            await restCommitWrites(u, [
              {
                relativePath: metaPath,
                mergeMaskOnly: true,
                data: {
                  configKey: safeConfig,
                  entryCount: safeCount,
                  latestIstDay: safeDay,
                  updatedAt: SERVER_TIME,
                },
              },
            ]);
          } else {
            await restCommitWrites(u, [
              {
                relativePath: metaPath,
                mustNotExist: true,
                data: {
                  ownerId: u.uid,
                  configKey: safeConfig,
                  entryCount: safeCount,
                  latestIstDay: safeDay,
                  createdAt: SERVER_TIME,
                  updatedAt: SERVER_TIME,
                },
              },
            ]);
          }
        },
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, metaPath);
    }

    return { uploaded: pending.length, total: allEntries.length };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, colPath);
  }
}
