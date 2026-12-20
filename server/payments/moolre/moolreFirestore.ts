import crypto from 'crypto';
import admin from 'firebase-admin';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { MoolreStorageUnavailableError, sanitizeEnvValue } from './moolreConfig';

export interface MoolreDbDocSnapshot {
  exists: boolean;
  id: string;
  data(): Record<string, any> | undefined;
}

export interface MoolreDbDocRef {
  id: string;
  get(): Promise<MoolreDbDocSnapshot>;
  set(data: Record<string, any>, options?: { merge?: boolean }): Promise<any>;
  update(data: Record<string, any>): Promise<any>;
  delete(): Promise<any>;
}

export interface MoolreDbTransaction {
  get(ref: MoolreDbDocRef): Promise<MoolreDbDocSnapshot>;
  set(ref: MoolreDbDocRef, data: Record<string, any>, options?: { merge?: boolean }): any;
  update(ref: MoolreDbDocRef, data: Record<string, any>): any;
  create(ref: MoolreDbDocRef, data: Record<string, any>): any;
  delete(ref: MoolreDbDocRef): any;
}

export interface MoolreDbAdapter {
  doc(collectionName: string, docId: string): MoolreDbDocRef;
  generateId(collectionName: string): string;
  queryByField(collectionName: string, field: string, value: any, limit?: number): Promise<MoolreDbDocSnapshot[]>;
  runTransaction<T>(fn: (tx: MoolreDbTransaction) => Promise<T>): Promise<T>;
  serverTimestamp(): any;
  increment(delta: number): any;
  timestampFromMs(ms: number): any;
}

export interface MoolreFirebaseTarget {
  projectId: string;
  firestoreDatabaseId: string;
}

const MOOLRE_ADMIN_APP_NAME = 'dgn-moolre-prod';
let cachedDb: admin.firestore.Firestore | null = null;
let cachedTargetKey = '';
let cachedInitError: string | null = null;
let cachedAdapter: MoolreDbAdapter | null = null;
let customAdapterForTests: MoolreDbAdapter | null = null;
let firebaseTarget: MoolreFirebaseTarget = {
  projectId: 'gen-lang-client-0995971216',
  firestoreDatabaseId: 'ai-studio-a987bde9-8b24-4701-9f29-ec4c734ab001',
};

export function configureMoolreFirebaseTarget(target: MoolreFirebaseTarget): void {
  firebaseTarget = {
    projectId: String(target.projectId || '').trim(),
    firestoreDatabaseId: String(target.firestoreDatabaseId || '').trim(),
  };
  const nextKey = `${firebaseTarget.projectId}::${firebaseTarget.firestoreDatabaseId}`;
  if (cachedTargetKey && cachedTargetKey !== nextKey) {
    cachedDb = null;
    cachedAdapter = null;
    cachedInitError = null;
  }
  cachedTargetKey = nextKey;
}

export function setMoolreDbAdapterForTests(adapter: MoolreDbAdapter | null): void {
  customAdapterForTests = adapter;
}

function parseServiceAccountJson(): { ok: true; value: any } | { ok: false; reason: string } {
  const raw = sanitizeEnvValue(process.env.FIREBASE_SERVICE_ACCOUNT);
  if (!raw) {
    return {
      ok: false,
      reason: 'FIREBASE_SERVICE_ACCOUNT is not set. Configure the Firebase Admin service account JSON for server-side Moolre payment persistence.',
    };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, reason: 'FIREBASE_SERVICE_ACCOUNT must be a valid JSON object.' };
    }
    const required = ['project_id', 'client_email', 'private_key'];
    const missing = required.filter((k) => !parsed[k] || typeof parsed[k] !== 'string');
    if (missing.length > 0) {
      return { ok: false, reason: `FIREBASE_SERVICE_ACCOUNT is missing required fields: ${missing.join(', ')}.` };
    }
    if (firebaseTarget.projectId && parsed.project_id !== firebaseTarget.projectId) {
      return {
        ok: false,
        reason: `FIREBASE_SERVICE_ACCOUNT project_id (${parsed.project_id}) does not match the configured Firebase project (${firebaseTarget.projectId}).`,
      };
    }
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, reason: 'FIREBASE_SERVICE_ACCOUNT is not valid JSON.' };
  }
}

function initProductionMoolreFirestore(): admin.firestore.Firestore | null {
  if (cachedDb) return cachedDb;
  const parsedSa = parseServiceAccountJson();
  if (parsedSa.ok === false) {
    cachedInitError = parsedSa.reason;
    return null;
  }

  try {
    let app = admin.apps.find((a) => a?.name === MOOLRE_ADMIN_APP_NAME) || null;
    if (!app) {
      app = admin.initializeApp(
        {
          credential: admin.credential.cert(parsedSa.value),
          projectId: parsedSa.value.project_id,
        },
        MOOLRE_ADMIN_APP_NAME
      );
    }

    const dbId = firebaseTarget.firestoreDatabaseId;
    cachedDb = dbId && dbId !== '(default)' ? getFirestore(app, dbId) : getFirestore(app);
    cachedInitError = null;
    return cachedDb;
  } catch (err: any) {
    cachedInitError = `Failed to initialize Moolre Firestore Admin SDK: ${err?.message || 'Unknown error'}`;
    console.error('[Moolre Firestore]', cachedInitError);
    return null;
  }
}

export function isMoolreAdminFirestoreConfigured(): boolean {
  if (customAdapterForTests) return true;
  if (cachedDb) return true;
  const parsed = parseServiceAccountJson();
  return parsed.ok;
}

export function getMoolreFirestoreInitError(): string | null {
  if (customAdapterForTests) return null;
  if (cachedDb) return null;
  const parsed = parseServiceAccountJson();
  if (parsed.ok === false) return parsed.reason;
  return cachedInitError;
}

export function getMoolreDb(): MoolreDbAdapter {
  if (customAdapterForTests) return customAdapterForTests;
  const db = initProductionMoolreFirestore();
  if (!db) {
    throw new MoolreStorageUnavailableError(
      cachedInitError || 'Moolre payment storage is unavailable. FIREBASE_SERVICE_ACCOUNT is required for server-side payment verification.'
    );
  }
  if (!cachedAdapter) {
    cachedAdapter = {
      doc(collectionName: string, docId: string): MoolreDbDocRef {
        return db.collection(collectionName).doc(docId) as unknown as MoolreDbDocRef;
      },
      generateId(collectionName: string): string {
        return db.collection(collectionName).doc().id;
      },
      async queryByField(collectionName: string, field: string, value: any, limit = 5): Promise<MoolreDbDocSnapshot[]> {
        const snap = await db.collection(collectionName).where(field, '==', value).limit(limit).get();
        return snap.docs as unknown as MoolreDbDocSnapshot[];
      },
      async runTransaction<T>(fn: (tx: MoolreDbTransaction) => Promise<T>): Promise<T> {
        return db.runTransaction(async (tx) => fn(tx as unknown as MoolreDbTransaction));
      },
      serverTimestamp() {
        return FieldValue.serverTimestamp();
      },
      increment(delta: number) {
        return FieldValue.increment(delta);
      },
      timestampFromMs(ms: number) {
        return Timestamp.fromMillis(ms);
      },
    };
  }
  return cachedAdapter;
}

/**
 * Distributed lock backed by Firestore transaction with monotonic generation token.
 * Prevents duplicate payment updates or concurrent callback/verify races across instances.
 */
export async function withMoolreOrderLock<T>(
  orderId: string,
  fn: () => Promise<T>,
  ttlMs = 30000
): Promise<T> {
  const db = getMoolreDb();
  const lockRef = db.doc('moolre_locks', orderId);
  const owner = `moolre_${process.pid}_${crypto.randomBytes(8).toString('hex')}`;
  const nowMs = Date.now();
  const expiresAtMs = nowMs + ttlMs;

  const acquiredGeneration = await db.runTransaction(async (tx) => {
    const snap = await tx.get(lockRef);
    const data = snap.exists ? snap.data() || {} : {};
    const currentExpiresAt = Number(data.expiresAtMs || 0);
    const currentGen = Number(data.generation || 0);

    if (snap.exists && currentExpiresAt > nowMs && data.owner && data.owner !== owner) {
      throw new MoolreStorageUnavailableError('Payment update already in progress for this order. Please retry in a moment.');
    }

    const nextGen = currentGen + 1;
    tx.set(
      lockRef,
      {
        orderId,
        owner,
        generation: nextGen,
        acquiredAtMs: nowMs,
        expiresAtMs,
      },
      { merge: false }
    );
    return nextGen;
  });

  try {
    return await fn();
  } finally {
    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(lockRef);
        if (!snap.exists) return;
        const data = snap.data() || {};
        if (data.owner === owner && Number(data.generation || 0) === acquiredGeneration) {
          tx.delete(lockRef);
        }
      });
    } catch (releaseErr: any) {
      console.warn(`[Moolre Lock] Release notice for ${orderId}:`, releaseErr?.message || releaseErr);
    }
  }
}

export const ACTIVE_FULFILLMENT_STATUSES = new Set([
  'processing',
  'accepted',
  'delivered',
  'completed',
  'declined',
  'cancelled',
  'failed',
]);
