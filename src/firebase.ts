import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import {
  disableNetwork,
  doc,
  enableNetwork,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  type Firestore,
  type FirestoreSettings,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import {
  probeDirectFirestore,
  probeRelayFirestore,
  setUseServerRelay,
} from './services/firestoreRest.ts';

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);

// CRITICAL: Always pass firebaseConfig.firestoreDatabaseId (never rely on '(default)').
// Force HTTP long-polling in browser environments so proxied/iframe connections avoid
// hanging on WebChannel streaming handshakes past Firestore's 10s backend timeout.
function createDb(): Firestore {
  const settings: FirestoreSettings = {
    ignoreUndefinedProperties: true,
    ...(typeof window !== 'undefined'
      ? {
          experimentalForceLongPolling: true,
          experimentalLongPollingOptions: { timeoutSeconds: 20 },
        }
      : {}),
  };
  try {
    return initializeFirestore(app, settings, firebaseConfig.firestoreDatabaseId);
  } catch {
    return getFirestore(app, firebaseConfig.firestoreDatabaseId);
  }
}

export const db = createDb();
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();

let restFallbackActive = false;
let directStreamBlocked = false;

export function isRestFallbackActive(): boolean {
  return restFallbackActive;
}

async function activateRelayMode(): Promise<void> {
  restFallbackActive = true;
  setUseServerRelay(true);
  await disableNetwork(db).catch(() => {});
}

export function setRestFallbackActive(active: boolean): void {
  restFallbackActive = active;
  setUseServerRelay(active);
  if (active) {
    void disableNetwork(db).catch(() => {});
  } else {
    void enableNetwork(db).catch(() => {});
  }
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function isTransientFirestoreOfflineError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  const message = error instanceof Error ? error.message : String(error ?? '');
  const lower = message.toLowerCase();
  return (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    lower.includes('the client is offline') ||
    lower.includes('could not reach cloud firestore backend') ||
    lower.includes("backend didn't respond") ||
    lower.includes('network error')
  );
}

export async function ensureFirestoreOnline(): Promise<void> {
  try {
    await enableNetwork(db);
  } catch {
    // Non-fatal: caller will fall back to authenticated REST or surface any persistent error
  }
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

let connectionTested = false;

export async function testConnection(): Promise<void> {
  if (connectionTested) return;
  connectionTested = true;

  if (
    !firebaseConfig.projectId ||
    !firebaseConfig.apiKey ||
    !firebaseConfig.firestoreDatabaseId
  ) {
    console.error('Please check your Firebase configuration.');
    return;
  }

  // Probe direct browser access and the same-origin relay in parallel so we
  // never stall or hit Firestore's 10s WebChannel timeout when blocked.
  const [directOk, relayOk] = await Promise.all([
    probeDirectFirestore(2_000),
    probeRelayFirestore(4_000),
  ]);

  if (!directOk) {
    // Never fall through to getDocFromServer when direct firestore.googleapis.com
    // is unreachable from the browser; retry the relay once if the server was restarting.
    await activateRelayMode();
    if (relayOk) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const retryOk = await probeRelayFirestore(6_000);
    if (!retryOk) {
      console.warn(
        'Cloud Firestore backend is temporarily unreachable; will retry over the same-origin relay on next sync.',
      );
    }
    return;
  }

  // Direct REST responded; verify the Web SDK connection with a 4s watchdog so
  // networks that allow REST but block long-polling switch to the relay BEFORE
  // Firestore logs its 10s backend timeout error.
  const connRef = doc(db, 'test', 'connection');
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;

  const watchdog = new Promise<never>((_, reject) => {
    watchdogTimer = setTimeout(() => {
      timedOut = true;
      directStreamBlocked = true;
      void disableNetwork(db).catch(() => {});
      reject(new Error('Firestore Web SDK handshake timed out; switching to relay.'));
    }, 4_000);
  });

  const serverCheck = getDocFromServer(connRef);
  serverCheck.catch(() => {});

  try {
    await Promise.race([serverCheck, watchdog]);
    if (watchdogTimer) clearTimeout(watchdogTimer);
    restFallbackActive = false;
    setUseServerRelay(false);
  } catch (error) {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    if (!timedOut && !isTransientFirestoreOfflineError(error)) {
      // Non-transient response (e.g. permission-denied) proves the backend is reachable.
      restFallbackActive = false;
      setUseServerRelay(false);
      return;
    }
    directStreamBlocked = true;
    await activateRelayMode();
    if (!relayOk) {
      await probeRelayFirestore(6_000);
    }
  }
}

let connectionReadyPromise: Promise<void> | null = null;

export function waitForFirestoreTransport(): Promise<void> {
  if (!connectionReadyPromise) {
    connectionReadyPromise = testConnection();
  }
  return connectionReadyPromise;
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    if (directStreamBlocked) return;
    void (async () => {
      if (await probeDirectFirestore(2_500)) {
        setRestFallbackActive(false);
      }
    })();
  });
  connectionReadyPromise = testConnection();
}
