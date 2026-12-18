import crypto from 'crypto';
import admin from 'firebase-admin';
import { MoolreChannel } from './moolreConfig';

export const MOOLRE_ADMIN_APP_NAME = 'moolre-staging';

export const ACTIVE_FULFILLMENT_STATUSES = new Set([
    'processing',
    'accepted',
    'delivered',
    'completed',
    'declined',
    'cancelled',
    'failed',
]);

export const PROTECTED_ORDER_STATUSES = new Set([
    'paid',
    'success',
    'successful',
    'processing',
    'accepted',
    'delivered',
    'completed',
    'declined',
    'cancelled',
    'failed',
]);

export const PROTECTED_PAYMENT_STATUSES = new Set(['success', 'paid']);

export class MoolreStorageUnavailableError extends Error {
    httpStatus = 503;
    code = 'MOOLRE_DURABLE_STORAGE_UNAVAILABLE';
    constructor(message = 'Durable Firestore storage is unavailable for Moolre payment processing.') {
        super(message);
        this.name = 'MoolreStorageUnavailableError';
    }
}

export class FencingLockError extends Error {
    httpStatus = 409;
    code: string;
    constructor(message: string, code = 'FENCING_LOCK_EXPIRED') {
        super(message);
        this.name = 'FencingLockError';
        this.code = code;
    }
}

export class MoolrePermanentBusinessError extends Error {
    httpStatus = 400;
    permanent = true;
    constructor(message: string) {
        super(message);
        this.name = 'MoolrePermanentBusinessError';
    }
}

export interface OrderLockLease {
    orderId: string;
    ownerToken: string;
    generation: number;
    leaseExpiresAtMs: number;
    distributed: boolean;
    aborted: boolean;
    isExpired: () => boolean;
    assertValid: () => void;
}

export interface MoolrePaymentAttemptRecord {
    externalref: string;
    orderId: string;
    expectedAmount: number;
    currency: 'GHS';
    channel: MoolreChannel;
    payer: string;
    status: 'initiated' | 'otp_required' | 'pending' | 'success' | 'failed' | 'underpaid';
    transactionId?: string;
    idempotencyKey?: string;
    environment: 'sandbox' | 'live';
    otpRequired: boolean;
    otpVerified: boolean;
    promptSent: boolean;
    paidAfterDeclined?: boolean;
    amountPaid?: number;
    failureReason?: string;
    createdAtMs: number;
    updatedAtMs: number;
}

export interface MoolreCallbackEventRecord {
    eventId: string;
    externalref: string;
    transactionId: string;
    txstatus: 0 | 1 | 2 | 3 | null;
    amount: number | null;
    currency: string;
    channel: string;
    payer: string;
    accountNumber: string;
    status: 'received' | 'processed' | 'ignored' | 'failed';
    attempts: number;
    lastError?: string;
    receivedAtMs: number;
    updatedAtMs: number;
    processedAtMs?: number;
}

export interface MoolreTxSnapshot {
    exists: boolean;
    id: string;
    data: () => Record<string, any> | undefined;
}

export interface MoolreDbDocRef {
    path: string;
    collection: string;
    id: string;
}

export interface MoolreDbTransaction {
    get: (ref: MoolreDbDocRef) => Promise<MoolreTxSnapshot>;
    set: (ref: MoolreDbDocRef, data: Record<string, any>, options?: { merge?: boolean }) => void;
    update: (ref: MoolreDbDocRef, data: Record<string, any>) => void;
}

export interface MoolreDbAdapter {
    doc: (collectionName: string, docId: string) => MoolreDbDocRef;
    getDoc: (collectionName: string, docId: string) => Promise<MoolreTxSnapshot>;
    setDoc: (collectionName: string, docId: string, data: Record<string, any>, merge?: boolean) => Promise<void>;
    queryWhereEqual: (
        collectionName: string,
        field: string,
        value: any,
        limitCount?: number
    ) => Promise<Array<{ id: string; data: Record<string, any> }>>;
    queryWhereIn: (
        collectionName: string,
        field: string,
        values: any[],
        limitCount?: number
    ) => Promise<Array<{ id: string; data: Record<string, any> }>>;
    runTransaction: <T>(fn: (tx: MoolreDbTransaction) => Promise<T>) => Promise<T>;
    serverTimestamp: () => any;
    increment: (n: number) => any;
}

let customDbAdapterForTests: MoolreDbAdapter | null = null;

export function setMoolreDbAdapterForTests(adapter: MoolreDbAdapter | null) {
    customDbAdapterForTests = adapter;
}

let moolreAdminAppInstance: admin.app.App | null = null;

let firebaseAdminCredentialsState: {
    initializedWithValidCredentials: boolean;
    projectId: string | null;
    databaseId: string;
    appName: string;
    errorMessage: string | null;
} = {
    initializedWithValidCredentials: false,
    projectId: null,
    databaseId: '(default)',
    appName: MOOLRE_ADMIN_APP_NAME,
    errorMessage: null,
};

export function setFirebaseAdminCredentialsStatus(
    valid: boolean,
    errorMessage: string | null = null
) {
    firebaseAdminCredentialsState = {
        ...firebaseAdminCredentialsState,
        initializedWithValidCredentials: Boolean(valid),
        errorMessage: errorMessage ? String(errorMessage) : null,
    };
    if (!valid) {
        moolreAdminAppInstance = null;
        firebaseAdminCredentialsState.projectId = null;
    }
}

export function getFirebaseAdminCredentialsStatus() {
    return { ...firebaseAdminCredentialsState };
}

export function getMoolreAdminApp(): admin.app.App | null {
    return moolreAdminAppInstance;
}

export function getMoolreFirestoreDatabaseId(env: NodeJS.ProcessEnv = process.env): string {
    const envDbId = String(env.MOOLRE_FIREBASE_DATABASE_ID || '').trim();
    return envDbId || '(default)';
}

export function validateFirebaseServiceAccountJson(raw?: string): {
    valid: boolean;
    parsed?: Record<string, any>;
    reason?: string;
} {
    const trimmed = String(raw || '').trim();
    if (!trimmed) {
        return {
            valid: false,
            reason: 'FIREBASE_SERVICE_ACCOUNT is not set.',
        };
    }
    let parsed: any;
    try {
        parsed = JSON.parse(trimmed);
    } catch (err: any) {
        return {
            valid: false,
            reason: `FIREBASE_SERVICE_ACCOUNT contains invalid JSON (${err?.message || 'parse failed'}).`,
        };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {
            valid: false,
            reason: 'FIREBASE_SERVICE_ACCOUNT must parse to a JSON service-account object.',
        };
    }
    const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : '';
    const privateKey = typeof parsed.private_key === 'string' ? parsed.private_key.trim() : '';
    const projectId = typeof parsed.project_id === 'string' ? parsed.project_id.trim() : '';
    if (!clientEmail || !privateKey || !projectId) {
        return {
            valid: false,
            reason: 'FIREBASE_SERVICE_ACCOUNT is missing required project_id, client_email, or private_key fields.',
        };
    }
    return { valid: true, parsed };
}

/**
 * Initializes Moolre's dedicated named Firebase Admin app (`moolre-staging`).
 * - Strictly reads `project_id` from the validated service-account JSON.
 * - Never reuses the default Admin app (`[DEFAULT]`).
 * - Never reads `firebase-applet-config.json`, `FIREBASE_DATABASE_ID`, or `VITE_FIREBASE_DATABASE_ID`.
 * - Refuses initialization if the staging `project_id` matches `productionProjectId`.
 * - Never logs secrets, private keys, or raw service-account JSON.
 */
export function initializeMoolreStagingAdminFromEnv(params: {
    rawServiceAccount?: string;
    productionProjectId?: string;
    env?: NodeJS.ProcessEnv;
    appName?: string;
}): {
    validCredentials: boolean;
    appName: string;
    projectId: string | null;
    databaseId: string;
    reason: string | null;
} {
    const appName = String(params.appName || MOOLRE_ADMIN_APP_NAME).trim() || MOOLRE_ADMIN_APP_NAME;
    const databaseId = getMoolreFirestoreDatabaseId(params.env || process.env);
    const rawServiceAccount =
        params.rawServiceAccount !== undefined
            ? params.rawServiceAccount
            : (params.env || process.env).FIREBASE_SERVICE_ACCOUNT;
    const productionProjectId = String(params.productionProjectId || '').trim();

    if (appName === '[DEFAULT]') {
        const reason = 'Moolre Firebase Admin app must use a dedicated non-default app name.';
        moolreAdminAppInstance = null;
        firebaseAdminCredentialsState = {
            initializedWithValidCredentials: false,
            projectId: null,
            databaseId,
            appName,
            errorMessage: reason,
        };
        return { validCredentials: false, appName, projectId: null, databaseId, reason };
    }

    const saCheck = validateFirebaseServiceAccountJson(rawServiceAccount);
    if (!saCheck.valid || !saCheck.parsed) {
        const reason = saCheck.reason || 'Invalid FIREBASE_SERVICE_ACCOUNT credentials for Moolre staging.';
        moolreAdminAppInstance = null;
        firebaseAdminCredentialsState = {
            initializedWithValidCredentials: false,
            projectId: null,
            databaseId,
            appName,
            errorMessage: reason,
        };
        return { validCredentials: false, appName, projectId: null, databaseId, reason };
    }

    const stagingProjectId = String(saCheck.parsed.project_id || '').trim();
    if (productionProjectId && stagingProjectId === productionProjectId) {
        const reason =
            'Moolre staging FIREBASE_SERVICE_ACCOUNT project_id matches the production Firebase project ID. Refusing to initialize Moolre against production.';
        console.error('[Moolre Firebase Admin] Isolation refusal:', reason);
        moolreAdminAppInstance = null;
        firebaseAdminCredentialsState = {
            initializedWithValidCredentials: false,
            projectId: null,
            databaseId,
            appName,
            errorMessage: reason,
        };
        return { validCredentials: false, appName, projectId: null, databaseId, reason };
    }

    try {
        const existingApp = admin.apps.find((a) => a?.name === appName) || null;
        let namedApp: admin.app.App;
        if (existingApp) {
            if (existingApp.options?.projectId !== stagingProjectId) {
                const reason = `Existing named Admin app "${appName}" project mismatch; refusing substitution.`;
                moolreAdminAppInstance = null;
                firebaseAdminCredentialsState = {
                    initializedWithValidCredentials: false,
                    projectId: null,
                    databaseId,
                    appName,
                    errorMessage: reason,
                };
                return { validCredentials: false, appName, projectId: null, databaseId, reason };
            }
            namedApp = existingApp;
        } else {
            const certCredential = admin.credential.cert(saCheck.parsed as admin.ServiceAccount);
            namedApp = admin.initializeApp(
                {
                    projectId: stagingProjectId,
                    credential: certCredential,
                },
                appName
            );
        }

        if (namedApp.name === '[DEFAULT]' || namedApp.options?.projectId !== stagingProjectId) {
            const reason = 'Moolre dedicated Firebase Admin app failed isolation verification.';
            moolreAdminAppInstance = null;
            firebaseAdminCredentialsState = {
                initializedWithValidCredentials: false,
                projectId: null,
                databaseId,
                appName,
                errorMessage: reason,
            };
            return { validCredentials: false, appName, projectId: null, databaseId, reason };
        }

        moolreAdminAppInstance = namedApp;
        firebaseAdminCredentialsState = {
            initializedWithValidCredentials: true,
            projectId: stagingProjectId,
            databaseId,
            appName: namedApp.name,
            errorMessage: null,
        };
        return {
            validCredentials: true,
            appName: namedApp.name,
            projectId: stagingProjectId,
            databaseId,
            reason: null,
        };
    } catch (saErr: any) {
        const reason = `Moolre staging FIREBASE_SERVICE_ACCOUNT credential validation failed: ${saErr?.message || saErr}`;
        console.error('[Moolre Firebase Admin] Service Account error:', reason);
        moolreAdminAppInstance = null;
        firebaseAdminCredentialsState = {
            initializedWithValidCredentials: false,
            projectId: null,
            databaseId,
            appName,
            errorMessage: reason,
        };
        return { validCredentials: false, appName, projectId: null, databaseId, reason };
    }
}

export function getMoolreFirebaseReadiness() {
    return {
        appName: firebaseAdminCredentialsState.appName,
        projectId: firebaseAdminCredentialsState.projectId,
        databaseId: getMoolreFirestoreDatabaseId(),
        configured: isAdminFirestoreConfigured(),
        errorMessage: firebaseAdminCredentialsState.errorMessage,
    };
}

export function resetMoolreAdminAppForTests() {
    moolreAdminAppInstance = null;
    firebaseAdminCredentialsState = {
        initializedWithValidCredentials: false,
        projectId: null,
        databaseId: getMoolreFirestoreDatabaseId(),
        appName: MOOLRE_ADMIN_APP_NAME,
        errorMessage: null,
    };
}

export function isAdminFirestoreConfigured(): boolean {
    if (customDbAdapterForTests) {
        return true;
    }
    if (!firebaseAdminCredentialsState.initializedWithValidCredentials) {
        return false;
    }
    if (!moolreAdminAppInstance || moolreAdminAppInstance.name === '[DEFAULT]') {
        return false;
    }
    const saCheck = validateFirebaseServiceAccountJson(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (!saCheck.valid || !saCheck.parsed) {
        return false;
    }
    return String(saCheck.parsed.project_id || '').trim() === firebaseAdminCredentialsState.projectId;
}

/**
 * Verifies a Firebase ID token strictly against the dedicated `moolre-staging` Admin app.
 * Never falls back to the production `[DEFAULT]` Admin app.
 */
export async function verifyMoolreStagingIdToken(token: string): Promise<any> {
    if (!token || typeof token !== 'string') {
        return null;
    }
    if (!firebaseAdminCredentialsState.initializedWithValidCredentials || !moolreAdminAppInstance) {
        throw new MoolreStorageUnavailableError(
            firebaseAdminCredentialsState.errorMessage ||
                'Staging Firebase Auth verification unavailable: dedicated moolre-staging Admin app is not initialized.'
        );
    }
    if (moolreAdminAppInstance.name === '[DEFAULT]') {
        throw new MoolreStorageUnavailableError(
            'Staging Firebase Auth refused: cannot verify tokens with the default production Admin app.'
        );
    }
    const saCheck = validateFirebaseServiceAccountJson(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (!saCheck.valid || !saCheck.parsed) {
        throw new MoolreStorageUnavailableError(
            `Staging Firebase Auth unavailable: ${saCheck.reason}`
        );
    }
    const activeProjectId = String(saCheck.parsed.project_id || '').trim();
    if (
        !firebaseAdminCredentialsState.projectId ||
        activeProjectId !== firebaseAdminCredentialsState.projectId ||
        moolreAdminAppInstance.options?.projectId !== firebaseAdminCredentialsState.projectId
    ) {
        throw new MoolreStorageUnavailableError(
            'Staging Firebase Auth refused: service-account project_id mismatch.'
        );
    }
    return moolreAdminAppInstance.auth().verifyIdToken(token);
}

export async function getMoolreDbAdapter(): Promise<MoolreDbAdapter> {
    if (customDbAdapterForTests) {
        return customDbAdapterForTests;
    }

    if (!firebaseAdminCredentialsState.initializedWithValidCredentials || !moolreAdminAppInstance) {
        throw new MoolreStorageUnavailableError(
            firebaseAdminCredentialsState.errorMessage ||
                'Durable Firestore storage is unavailable: dedicated Moolre staging Firebase Admin app is not initialized with valid credentials.'
        );
    }

    if (moolreAdminAppInstance.name === '[DEFAULT]') {
        throw new MoolreStorageUnavailableError(
            'Durable Firestore storage refused: Moolre cannot use the default Firebase Admin app.'
        );
    }

    const saCheck = validateFirebaseServiceAccountJson(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (!saCheck.valid || !saCheck.parsed) {
        throw new MoolreStorageUnavailableError(
            `Durable Firestore storage is unavailable: ${saCheck.reason}`
        );
    }

    const activeProjectId = String(saCheck.parsed.project_id || '').trim();
    if (
        !firebaseAdminCredentialsState.projectId ||
        activeProjectId !== firebaseAdminCredentialsState.projectId ||
        moolreAdminAppInstance.options?.projectId !== firebaseAdminCredentialsState.projectId
    ) {
        throw new MoolreStorageUnavailableError(
            'Durable Firestore storage refused: Moolre staging service-account project_id does not match the initialized dedicated Admin app.'
        );
    }

    try {
        const { getFirestore, FieldValue } = await import('firebase-admin/firestore');
        const dbId = getMoolreFirestoreDatabaseId();
        const adminDb =
            dbId && dbId !== '(default)'
                ? getFirestore(moolreAdminAppInstance, dbId)
                : getFirestore(moolreAdminAppInstance);

        const toRef = (collectionName: string, docId: string): MoolreDbDocRef => ({
            path: `${collectionName}/${docId}`,
            collection: collectionName,
            id: docId,
        });

        const toNativeRef = (ref: MoolreDbDocRef) => adminDb.collection(ref.collection).doc(ref.id);

        return {
            doc: toRef,
            getDoc: async (collectionName, docId) => {
                const snap = await adminDb.collection(collectionName).doc(docId).get();
                return {
                    exists: snap.exists,
                    id: snap.id,
                    data: () => snap.data(),
                };
            },
            setDoc: async (collectionName, docId, data, merge = true) => {
                await adminDb.collection(collectionName).doc(docId).set(data, { merge });
            },
            queryWhereEqual: async (collectionName, field, value, limitCount = 25) => {
                const snap = await adminDb.collection(collectionName).where(field, '==', value).limit(limitCount).get();
                return snap.docs.map((d) => ({ id: d.id, data: d.data() || {} }));
            },
            queryWhereIn: async (collectionName, field, values, limitCount = 25) => {
                const snap = await adminDb.collection(collectionName).where(field, 'in', values).limit(limitCount).get();
                return snap.docs.map((d) => ({ id: d.id, data: d.data() || {} }));
            },
            runTransaction: async <T>(fn: (tx: MoolreDbTransaction) => Promise<T>) => {
                return adminDb.runTransaction(async (nativeTx) => {
                    const wrappedTx: MoolreDbTransaction = {
                        get: async (ref) => {
                            const snap = await nativeTx.get(toNativeRef(ref));
                            return {
                                exists: snap.exists,
                                id: snap.id,
                                data: () => snap.data(),
                            };
                        },
                        set: (ref, data, options) => {
                            if (options?.merge !== undefined) {
                                nativeTx.set(toNativeRef(ref), data, { merge: options.merge });
                            } else {
                                nativeTx.set(toNativeRef(ref), data);
                            }
                        },
                        update: (ref, data) => {
                            nativeTx.update(toNativeRef(ref), data);
                        },
                    };
                    return fn(wrappedTx);
                });
            },
            serverTimestamp: () => FieldValue.serverTimestamp(),
            increment: (n: number) => FieldValue.increment(n),
        };
    } catch (err: any) {
        if (err instanceof MoolreStorageUnavailableError) throw err;
        throw new MoolreStorageUnavailableError(
            `Durable Firestore connection failed: ${err?.message || 'unknown error'}`
        );
    }
}

export async function verifyFencingLeaseInTx(
    tx: MoolreDbTransaction,
    db: MoolreDbAdapter,
    orderId: string,
    lease: { ownerToken: string; generation: number; aborted?: boolean }
): Promise<void> {
    if (lease.aborted) {
        throw new FencingLockError(
            `Order lock for ${orderId} was aborted/superseded before transaction commit`,
            'FENCING_LOCK_SUPERSEDED'
        );
    }
    const lockRef = db.doc('order_locks', orderId);
    const lockSnap = await tx.get(lockRef);
    const lockData = lockSnap.exists ? lockSnap.data() || {} : {};
    const now = Date.now();

    if (!lockSnap.exists) {
        throw new FencingLockError(`Order lock ${orderId} does not exist`, 'FENCING_LOCK_MISSING');
    }
    if (!lockData.ownerToken || lockData.ownerToken !== lease.ownerToken) {
        throw new FencingLockError(
            `Order lock ${orderId} ownership lost (expected ${lease.ownerToken}, active ${lockData.ownerToken || 'none'})`,
            'FENCING_LOCK_OWNER_MISMATCH'
        );
    }
    if (Number(lockData.generation || 0) !== Number(lease.generation)) {
        throw new FencingLockError(
            `Order lock ${orderId} generation stale (expected ${lease.generation}, current ${lockData.generation})`,
            'FENCING_LOCK_STALE_GENERATION'
        );
    }
    if (Number(lockData.leaseExpiresAtMs || 0) <= now) {
        throw new FencingLockError(
            `Order lock ${orderId} lease expired (expired at ${lockData.leaseExpiresAtMs}, now ${now})`,
            'FENCING_LOCK_EXPIRED'
        );
    }
}

const DEFAULT_LOCK_LEASE_MS = 20_000;
const DEFAULT_LOCK_RENEW_INTERVAL_MS = 6_000;
const DEFAULT_LOCK_ACQUIRE_TIMEOUT_MS = 15_000;

export async function acquireDistributedOrderLock(
    orderId: string,
    operation: string,
    options?: {
        leaseMs?: number;
        waitTimeoutMs?: number;
        dbAdapter?: MoolreDbAdapter;
    }
): Promise<{ ownerToken: string; generation: number; leaseExpiresAtMs: number }> {
    const db = options?.dbAdapter || (await getMoolreDbAdapter());
    const leaseMs = options?.leaseMs ?? DEFAULT_LOCK_LEASE_MS;
    const waitTimeoutMs = options?.waitTimeoutMs ?? DEFAULT_LOCK_ACQUIRE_TIMEOUT_MS;
    const deadline = Date.now() + waitTimeoutMs;
    const lockRef = db.doc('order_locks', orderId);

    while (true) {
        const ownerToken = crypto.randomUUID();
        const attempt = await db.runTransaction(async (tx) => {
            const snap = await tx.get(lockRef);
            const existing = snap.exists ? snap.data() || {} : {};
            const now = Date.now();
            const currentExpires = Number(existing.leaseExpiresAtMs || 0);
            const isCurrentlyHeld = Boolean(existing.ownerToken) && currentExpires > now;

            if (isCurrentlyHeld) {
                return { acquired: false as const, retryAfterMs: Math.min(120, Math.max(35, currentExpires - now)) };
            }

            const nextGeneration = Number(existing.generation || 0) + 1;
            const leaseExpiresAtMs = now + leaseMs;
            tx.set(
                lockRef,
                {
                    orderId,
                    generation: nextGeneration,
                    ownerToken,
                    leaseExpiresAtMs,
                    acquiredAtMs: now,
                    renewedAtMs: now,
                    releasedAtMs: 0,
                    operation,
                },
                { merge: true }
            );
            return {
                acquired: true as const,
                ownerToken,
                generation: nextGeneration,
                leaseExpiresAtMs,
            };
        });

        if (attempt.acquired) {
            return {
                ownerToken: attempt.ownerToken,
                generation: attempt.generation,
                leaseExpiresAtMs: attempt.leaseExpiresAtMs,
            };
        }

        if (Date.now() >= deadline) {
            throw new FencingLockError(
                `Timed out waiting for distributed order lock on ${orderId}`,
                'FENCING_LOCK_CONTENTION_TIMEOUT'
            );
        }

        const jitter = Math.floor(Math.random() * 45);
        await new Promise((r) => setTimeout(r, attempt.retryAfterMs + jitter));
    }
}

export async function renewDistributedOrderLock(
    orderId: string,
    ownerToken: string,
    generation: number,
    leaseMs = DEFAULT_LOCK_LEASE_MS,
    dbAdapter?: MoolreDbAdapter
): Promise<{ renewed: boolean; leaseExpiresAtMs?: number }> {
    const db = dbAdapter || (await getMoolreDbAdapter());
    const lockRef = db.doc('order_locks', orderId);
    return db.runTransaction(async (tx) => {
        const snap = await tx.get(lockRef);
        if (!snap.exists) return { renewed: false };
        const data = snap.data() || {};
        if (data.ownerToken !== ownerToken || Number(data.generation || 0) !== Number(generation)) {
            return { renewed: false };
        }
        const now = Date.now();
        const leaseExpiresAtMs = now + leaseMs;
        tx.update(lockRef, {
            leaseExpiresAtMs,
            renewedAtMs: now,
        });
        return { renewed: true, leaseExpiresAtMs };
    });
}

export async function releaseDistributedOrderLock(
    orderId: string,
    ownerToken: string,
    generation: number,
    dbAdapter?: MoolreDbAdapter
): Promise<boolean> {
    try {
        const db = dbAdapter || (await getMoolreDbAdapter());
        const lockRef = db.doc('order_locks', orderId);
        return await db.runTransaction(async (tx) => {
            const snap = await tx.get(lockRef);
            if (!snap.exists) return false;
            const data = snap.data() || {};
            // Only release the exact lease & generation owned by this caller; preserve monotonic generation!
            if (data.ownerToken !== ownerToken || Number(data.generation || 0) !== Number(generation)) {
                return false;
            }
            tx.update(lockRef, {
                ownerToken: null,
                leaseExpiresAtMs: 0,
                releasedAtMs: Date.now(),
            });
            return true;
        });
    } catch (err: any) {
        console.warn(`[Order Lock Release Notice] orderId=${orderId}:`, err?.message || err);
        return false;
    }
}

export async function runWithDistributedOrderLease<T>(
    orderId: string,
    operation: string,
    fn: (lease: OrderLockLease) => Promise<T>,
    options?: {
        leaseMs?: number;
        renewIntervalMs?: number;
        waitTimeoutMs?: number;
        dbAdapter?: MoolreDbAdapter;
    }
): Promise<T> {
    const db = options?.dbAdapter || (await getMoolreDbAdapter());
    const leaseMs = options?.leaseMs ?? DEFAULT_LOCK_LEASE_MS;
    const renewIntervalMs = options?.renewIntervalMs ?? DEFAULT_LOCK_RENEW_INTERVAL_MS;
    const acquired = await acquireDistributedOrderLock(orderId, operation, {
        leaseMs,
        waitTimeoutMs: options?.waitTimeoutMs,
        dbAdapter: db,
    });

    const lease: OrderLockLease = {
        orderId,
        ownerToken: acquired.ownerToken,
        generation: acquired.generation,
        leaseExpiresAtMs: acquired.leaseExpiresAtMs,
        distributed: true,
        aborted: false,
        isExpired: () => lease.aborted || Date.now() >= lease.leaseExpiresAtMs,
        assertValid: () => {
            if (lease.aborted) {
                throw new FencingLockError(`Order lock for ${orderId} was superseded`, 'FENCING_LOCK_SUPERSEDED');
            }
            if (Date.now() >= lease.leaseExpiresAtMs) {
                throw new FencingLockError(`Order lock for ${orderId} expired locally`, 'FENCING_LOCK_EXPIRED');
            }
        },
    };

    let renewInFlight = false;
    const timer = setInterval(() => {
        if (renewInFlight || lease.aborted) return;
        renewInFlight = true;
        renewDistributedOrderLock(orderId, lease.ownerToken, lease.generation, leaseMs, db)
            .then((res) => {
                if (res.renewed && res.leaseExpiresAtMs) {
                    lease.leaseExpiresAtMs = res.leaseExpiresAtMs;
                } else {
                    lease.aborted = true;
                }
            })
            .catch(() => {
                // Transient renewal hiccup; actual write tx still validates authoritative lock state in Firestore
            })
            .finally(() => {
                renewInFlight = false;
            });
    }, renewIntervalMs);
    if (typeof (timer as any).unref === 'function') {
        (timer as any).unref();
    }

    try {
        return await fn(lease);
    } finally {
        clearInterval(timer);
        await releaseDistributedOrderLock(orderId, lease.ownerToken, lease.generation, db);
    }
}

export async function saveMoolrePaymentAttempt(attempt: MoolrePaymentAttemptRecord): Promise<void> {
    const db = await getMoolreDbAdapter();
    await db.setDoc('moolre_payment_attempts', attempt.externalref, attempt, true);
}

export async function getMoolrePaymentAttempt(externalref: string): Promise<MoolrePaymentAttemptRecord | null> {
    const cleanRef = String(externalref || '').trim();
    if (!cleanRef) return null;
    const db = await getMoolreDbAdapter();
    const snap = await db.getDoc('moolre_payment_attempts', cleanRef);
    if (!snap.exists) return null;
    return (snap.data() || null) as MoolrePaymentAttemptRecord | null;
}

export async function getLatestMoolreAttemptForOrder(orderId: string): Promise<MoolrePaymentAttemptRecord | null> {
    const cleanOrderId = String(orderId || '').trim();
    if (!cleanOrderId) return null;
    const db = await getMoolreDbAdapter();
    const rows = await db.queryWhereEqual('moolre_payment_attempts', 'orderId', cleanOrderId, 15);
    if (!rows.length) return null;
    rows.sort((a, b) => Number(b.data.createdAtMs || 0) - Number(a.data.createdAtMs || 0));
    return rows[0].data as MoolrePaymentAttemptRecord;
}

export async function updateMoolrePaymentAttempt(
    externalref: string,
    updates: Partial<MoolrePaymentAttemptRecord>
): Promise<void> {
    const db = await getMoolreDbAdapter();
    await db.setDoc(
        'moolre_payment_attempts',
        externalref,
        {
            ...updates,
            updatedAtMs: Date.now(),
        },
        true
    );
}

export async function getMoolreTransactionRecord(externalref: string): Promise<Record<string, any> | null> {
    const db = await getMoolreDbAdapter();
    const snap = await db.getDoc('moolre_transactions', externalref);
    if (!snap.exists) return null;
    return snap.data() || null;
}

/**
 * Durably records an incoming Moolre callback event BEFORE returning HTTP 200 or processing.
 * Guarantees duplicate event_id detection and retryable state transitions across restarts.
 */
export async function recordMoolreCallbackEventBeforeProcessing(params: {
    eventId: string;
    externalref: string;
    transactionId: string;
    txstatus: 0 | 1 | 2 | 3 | null;
    amount: number | null;
    currency: string;
    channel: string;
    payer: string;
    accountNumber: string;
}): Promise<{
    alreadyProcessed: boolean;
    event: MoolreCallbackEventRecord;
}> {
    const db = await getMoolreDbAdapter();
    const safeEventId = String(params.eventId || '').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 128);
    if (!safeEventId) {
        throw new Error('Missing callback eventId');
    }

    const evtRef = db.doc('moolre_callback_events', safeEventId);
    return db.runTransaction(async (tx) => {
        const snap = await tx.get(evtRef);
        const now = Date.now();
        if (snap.exists) {
            const existing = (snap.data() || {}) as MoolreCallbackEventRecord;
            if (existing.status === 'processed' || existing.status === 'ignored') {
                return { alreadyProcessed: true, event: existing };
            }
            const updated: MoolreCallbackEventRecord = {
                ...existing,
                attempts: Number(existing.attempts || 0) + 1,
                status: 'received',
                updatedAtMs: now,
            };
            tx.set(evtRef, updated, { merge: true });
            return { alreadyProcessed: false, event: updated };
        }

        const created: MoolreCallbackEventRecord = {
            eventId: safeEventId,
            externalref: params.externalref,
            transactionId: params.transactionId,
            txstatus: params.txstatus,
            amount: params.amount,
            currency: params.currency,
            channel: params.channel,
            payer: params.payer,
            accountNumber: params.accountNumber,
            status: 'received',
            attempts: 1,
            receivedAtMs: now,
            updatedAtMs: now,
        };
        tx.set(evtRef, created, { merge: false });
        return { alreadyProcessed: false, event: created };
    });
}

export async function markMoolreCallbackEventStatus(
    eventId: string,
    status: 'processed' | 'ignored' | 'failed',
    errorMsg?: string
): Promise<void> {
    const db = await getMoolreDbAdapter();
    const safeEventId = String(eventId || '').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 128);
    const now = Date.now();
    await db.setDoc(
        'moolre_callback_events',
        safeEventId,
        {
            status,
            ...(errorMsg ? { lastError: errorMsg.slice(0, 500) } : { lastError: null }),
            ...(status === 'processed' || status === 'ignored' ? { processedAtMs: now } : {}),
            updatedAtMs: now,
        },
        true
    );
}

export async function listRetryableMoolreCallbackEvents(limitCount = 25): Promise<MoolreCallbackEventRecord[]> {
    const db = await getMoolreDbAdapter();
    const rows = await db.queryWhereIn('moolre_callback_events', 'status', ['received', 'failed'], limitCount);
    return rows.map((r) => r.data as MoolreCallbackEventRecord);
}

export interface AtomicMoolreConfirmInput {
    orderId: string;
    externalref: string;
    transactionId?: string;
    amountPaid: number;
    expectedAmount: number;
    currency: 'GHS';
    channel: string;
    payer: string;
    paymentMethodLabel: string;
    paymentTimestamp: string;
    source: 'callback' | 'status_check' | 'admin_sync' | 'reconcile';
    eventId?: string;
    fallbackOrderData?: Record<string, any> | null;
    lease: OrderLockLease;
}

export interface AtomicMoolreConfirmResult {
    outcome: 'confirmed' | 'already_confirmed';
    paidAfterDeclined: boolean;
    orderData: Record<string, any>;
    orderStatus: string;
    paymentStatus: 'success';
    paymentMethod: string;
    amountPaid: number;
    agentOrderExists: boolean;
    efootballOrderExists: boolean;
    agentAccessUnlocked: boolean;
}

/**
 * Atomically verifies the distributed fencing lease (order_locks/{orderId}) AND confirms
 * a verified Moolre payment across moolre_transactions, moolre_payment_attempts, orders,
 * agent_orders, efootballOrders, and (for non-declined AGENT ACCESS UNLOCK) users.
 *
 * Strictly preserves separation between payment state and fulfillment state:
 * - Never auto-marks an order as processing or delivered.
 * - Never auto-credits agent profit.
 * - Preserves `declined` status when already declined, setting explicit durable payment review flags.
 */
export async function confirmMoolreOrderDocsAtomic(
    input: AtomicMoolreConfirmInput
): Promise<AtomicMoolreConfirmResult> {
    const db = await getMoolreDbAdapter();
    const now = Date.now();

    return db.runTransaction(async (tx) => {
        // 1. Verify distributed lock ownership & monotonic generation INSIDE the write transaction
        await verifyFencingLeaseInTx(tx, db, input.orderId, input.lease);

        const txDocRef = db.doc('moolre_transactions', input.externalref);
        const attemptRef = db.doc('moolre_payment_attempts', input.externalref);
        const orderRef = db.doc('orders', input.orderId);
        const agentOrderRef = db.doc('agent_orders', input.orderId);
        const efOrderRef = db.doc('efootballOrders', input.orderId);

        const [txSnap, attemptSnap, orderSnap, agentOrderSnap, efOrderSnap] = await Promise.all([
            tx.get(txDocRef),
            tx.get(attemptRef),
            tx.get(orderRef),
            tx.get(agentOrderRef),
            tx.get(efOrderRef),
        ]);

        const existingTxData = txSnap.exists ? txSnap.data() || {} : {};
        const existingAttempt = attemptSnap.exists ? attemptSnap.data() || {} : {};
        const existingOrderData = orderSnap.exists ? orderSnap.data() || {} : input.fallbackOrderData || {};
        const existingAgentData = agentOrderSnap.exists ? agentOrderSnap.data() || {} : null;
        const existingEfData = efOrderSnap.exists ? efOrderSnap.data() || {} : null;

        const targetUserId = String(existingOrderData?.userId || '').trim();
        const isAgentUnlockOrder =
            existingOrderData?.bundle === 'AGENT ACCESS UNLOCK' && Boolean(targetUserId);
        const userRef = isAgentUnlockOrder ? db.doc('users', targetUserId) : null;
        const userSnap = userRef ? await tx.get(userRef) : null;

        const currentOrderStatus = String(existingOrderData?.status || '').toLowerCase().trim();
        const currentFulfillStatus = String(
            existingOrderData?.fulfillmentStatus || existingOrderData?.adminStatus || ''
        )
            .toLowerCase()
            .trim();
        const currentPaymentStatus = String(existingOrderData?.paymentStatus || '').toLowerCase().trim();

        const isDeclinedOrder =
            currentOrderStatus === 'declined' || currentFulfillStatus === 'declined';

        // Check durable idempotency
        const alreadyConfirmedSameRef =
            existingTxData.confirmationState === 'confirmed' ||
            (existingOrderData?.moolreConfirmed === true &&
                String(existingOrderData?.moolreExternalRef || existingOrderData?.paymentReference || '') ===
                    input.externalref &&
                PROTECTED_PAYMENT_STATUSES.has(currentPaymentStatus));

        const alreadyPaidByOtherProviderOrRef =
            PROTECTED_PAYMENT_STATUSES.has(currentPaymentStatus) &&
            Boolean(existingOrderData?.verifiedByBackend);

        if (alreadyConfirmedSameRef || alreadyPaidByOtherProviderOrRef) {
            return {
                outcome: 'already_confirmed' as const,
                paidAfterDeclined: Boolean(existingOrderData?.paidAfterDeclined || existingTxData.paidAfterDeclined || isDeclinedOrder),
                orderData: existingOrderData,
                orderStatus: existingOrderData?.status || (isDeclinedOrder ? 'declined' : 'paid'),
                paymentStatus: 'success' as const,
                paymentMethod: existingOrderData?.paymentMethod || input.paymentMethodLabel,
                amountPaid: Number(existingOrderData?.amountPaid ?? input.amountPaid),
                agentOrderExists: agentOrderSnap.exists,
                efootballOrderExists: efOrderSnap.exists,
                agentAccessUnlocked: false,
            };
        }

        // Strict separation of payment vs fulfillment matching existing Paystack convention:
        // - If already in an active fulfillment status (including declined), preserve that status.
        // - Otherwise, set status='paid' (payment successful, awaiting manual admin processing).
        const preservedOrderStatus = isDeclinedOrder
            ? existingOrderData?.status || 'declined'
            : ACTIVE_FULFILLMENT_STATUSES.has(currentOrderStatus)
            ? existingOrderData.status
            : 'paid';

        const declinedReviewFields = isDeclinedOrder
            ? {
                  paidAfterDeclined: true,
                  paymentReviewRequired: true,
                  paymentReviewStatus: 'pending_review',
                  paymentReviewReason: 'paid_after_declined',
                  paymentReviewFlaggedAt: db.serverTimestamp(),
              }
            : {};

        const orderUpdatePayload: Record<string, any> = {
            paymentStatus: 'success',
            status: preservedOrderStatus,
            payment_provider: 'moolre',
            paymentMethod: input.paymentMethodLabel,
            paymentReference: input.externalref,
            externalReference: input.externalref,
            moolreExternalRef: input.externalref,
            ...(input.transactionId ? { moolreTransactionId: input.transactionId } : {}),
            ...(input.eventId ? { moolreLastEventId: input.eventId } : {}),
            amountPaid: input.amountPaid,
            currency: 'GHS',
            paymentTimestamp: input.paymentTimestamp,
            paidAt: existingOrderData?.paidAt || db.serverTimestamp(),
            verifiedByBackend: true,
            verifiedByWebhook: input.source === 'callback',
            moolreConfirmed: true,
            ...declinedReviewFields,
            updatedAt: db.serverTimestamp(),
        };

        if (existingAgentData) {
            orderUpdatePayload.agentId = existingAgentData.agent_id || existingOrderData?.agentId || existingOrderData?.agent_id;
            orderUpdatePayload.agent_id = existingAgentData.agent_id || existingOrderData?.agent_id || existingOrderData?.agentId;
            orderUpdatePayload.wholesalePrice = existingAgentData.wholesale_price ?? existingOrderData?.wholesalePrice;
            orderUpdatePayload.wholesale_price = existingAgentData.wholesale_price ?? existingOrderData?.wholesale_price;
            orderUpdatePayload.agentPrice = existingAgentData.agent_price ?? existingOrderData?.agentPrice;
            orderUpdatePayload.agent_price = existingAgentData.agent_price ?? existingOrderData?.agent_price;
            orderUpdatePayload.profit = existingAgentData.profit ?? existingOrderData?.profit;
            orderUpdatePayload.agent_profit = existingAgentData.profit ?? existingOrderData?.agent_profit;
            orderUpdatePayload.isAgentOrder = true;
        }

        if (orderSnap.exists) {
            tx.update(orderRef, orderUpdatePayload);
        } else {
            tx.set(
                orderRef,
                {
                    id: input.orderId,
                    reference: input.orderId,
                    ...existingOrderData,
                    ...orderUpdatePayload,
                    createdAt: existingOrderData?.createdAt || db.serverTimestamp(),
                },
                { merge: true }
            );
        }

        // Sync agent_orders if present (strictly without touching profit_credited)
        if (existingAgentData) {
            const curAgentStatus = String(existingAgentData.status || '').toLowerCase().trim();
            const preservedAgentStatus = isDeclinedOrder
                ? existingAgentData.status || 'declined'
                : ACTIVE_FULFILLMENT_STATUSES.has(curAgentStatus)
                ? existingAgentData.status
                : 'success';
            tx.update(agentOrderRef, {
                status: preservedAgentStatus,
                paymentStatus: 'success',
                payment_provider: 'moolre',
                paymentMethod: input.paymentMethodLabel,
                paymentReference: input.externalref,
                ...declinedReviewFields,
            });
        }

        // Sync efootballOrders if present (never marks DELIVERED)
        if (existingEfData) {
            const curEfStatus = String(existingEfData.status || '').toLowerCase().trim();
            const preservedEfStatus = isDeclinedOrder
                ? existingEfData.status || 'declined'
                : ACTIVE_FULFILLMENT_STATUSES.has(curEfStatus)
                ? existingEfData.status
                : 'paid';
            const preservedEfFulfillment = isDeclinedOrder
                ? existingEfData.fulfillmentStatus || 'DECLINED'
                : existingEfData.fulfillmentStatus === 'DELIVERED'
                ? 'DELIVERED'
                : 'AWAITING_FULFILLMENT';
            tx.update(efOrderRef, {
                paymentStatus: 'PAID',
                status: preservedEfStatus,
                fulfillmentStatus: preservedEfFulfillment,
                adminStatus: preservedEfFulfillment,
                payment_provider: 'moolre',
                paymentMethod: input.paymentMethodLabel,
                paymentReference: input.externalref,
                paidAt: existingEfData.paidAt || db.serverTimestamp(),
                ...declinedReviewFields,
                updatedAt: db.serverTimestamp(),
            });
        }

        // Mirror Paystack: unlock Agent Access only when payment succeeded AND order was NOT declined
        let agentAccessUnlocked = false;
        if (!isDeclinedOrder && isAgentUnlockOrder && userRef && userSnap?.exists) {
            tx.update(userRef, { isAgent: true });
            agentAccessUnlocked = true;
        }

        // Update durable Moolre transaction & attempt state atomically
        tx.set(
            txDocRef,
            {
                externalref: input.externalref,
                orderId: input.orderId,
                confirmationState: 'confirmed',
                txstatus: 1,
                transactionId: input.transactionId || existingTxData.transactionId || existingAttempt.transactionId || '',
                channel: input.channel,
                payer: input.payer || existingAttempt.payer || existingOrderData?.phone || '',
                amountPaid: input.amountPaid,
                expectedAmount: input.expectedAmount,
                currency: 'GHS',
                source: input.source,
                eventId: input.eventId || '',
                paymentTimestamp: input.paymentTimestamp,
                paidAfterDeclined: isDeclinedOrder,
                reviewRequired: isDeclinedOrder,
                fencingGeneration: input.lease.generation,
                fencingOwnerToken: input.lease.ownerToken,
                confirmedAtMs: now,
                updatedAtMs: now,
            },
            { merge: true }
        );

        tx.set(
            attemptRef,
            {
                externalref: input.externalref,
                orderId: input.orderId,
                status: 'success',
                amountPaid: input.amountPaid,
                ...(input.transactionId ? { transactionId: input.transactionId } : {}),
                paidAfterDeclined: isDeclinedOrder,
                updatedAtMs: now,
            },
            { merge: true }
        );

        const nextOrderData = {
            ...existingOrderData,
            ...orderUpdatePayload,
        };

        return {
            outcome: 'confirmed' as const,
            paidAfterDeclined: isDeclinedOrder,
            orderData: nextOrderData,
            orderStatus: preservedOrderStatus,
            paymentStatus: 'success' as const,
            paymentMethod: input.paymentMethodLabel,
            amountPaid: input.amountPaid,
            agentOrderExists: agentOrderSnap.exists,
            efootballOrderExists: efOrderSnap.exists,
            agentAccessUnlocked,
        };
    });
}

/**
 * Checks under the active fenced lease whether Moolre referral processing still needs to run.
 * Does NOT mark `referralHandled: true` prematurely so retryable failures stay recoverable.
 */
export async function canRunMoolreReferralStepAtomic(
    orderId: string,
    externalref: string,
    lease: OrderLockLease
): Promise<boolean> {
    const db = await getMoolreDbAdapter();
    const txDocRef = db.doc('moolre_transactions', externalref);

    return db.runTransaction(async (tx) => {
        await verifyFencingLeaseInTx(tx, db, orderId, lease);
        const snap = await tx.get(txDocRef);
        if (!snap.exists) return false;
        const data = snap.data() || {};
        if (data.paidAfterDeclined === true || data.referralHandled === true) {
            return false;
        }
        return true;
    });
}

/**
 * Atomically marks referral processing complete ONLY AFTER `creditReferralIfEligible` succeeded
 * (or returned cleanly on permanent business-rule no-op).
 */
export async function markMoolreReferralHandledAtomic(
    orderId: string,
    externalref: string,
    lease: OrderLockLease
): Promise<void> {
    const db = await getMoolreDbAdapter();
    const txDocRef = db.doc('moolre_transactions', externalref);

    await db.runTransaction(async (tx) => {
        await verifyFencingLeaseInTx(tx, db, orderId, lease);
        const snap = await tx.get(txDocRef);
        if (!snap.exists) return;
        tx.update(txDocRef, {
            referralHandled: true,
            referralNeedsRetry: false,
            referralLastError: null,
            referralHandledAtMs: Date.now(),
        });
    });
}

export async function markMoolreReferralNeedsRetryBestEffort(
    externalref: string,
    errorMsg: string
): Promise<void> {
    try {
        const db = await getMoolreDbAdapter();
        await db.setDoc(
            'moolre_transactions',
            externalref,
            {
                referralHandled: false,
                referralNeedsRetry: true,
                referralLastError: String(errorMsg || 'Referral retry required').slice(0, 500),
                updatedAtMs: Date.now(),
            },
            true
        );
    } catch {
        // best-effort retry marker; caller rethrows original transient failure
    }
}

/**
 * Checks under the active fenced lease whether booking-code reveal fulfillment still needs to run.
 * Does NOT mark `bookingCodeHandled: true` prematurely so retryable failures stay recoverable.
 */
export async function canRunMoolreBookingCodeStepAtomic(
    orderId: string,
    externalref: string,
    lease: OrderLockLease
): Promise<boolean> {
    const db = await getMoolreDbAdapter();
    const txDocRef = db.doc('moolre_transactions', externalref);
    const orderRef = db.doc('orders', orderId);

    return db.runTransaction(async (tx) => {
        await verifyFencingLeaseInTx(tx, db, orderId, lease);
        const [txSnap, orderSnap] = await Promise.all([tx.get(txDocRef), tx.get(orderRef)]);
        if (!txSnap.exists) return false;
        const txData = txSnap.data() || {};
        const orderData = orderSnap.exists ? orderSnap.data() || {} : {};
        if (txData.paidAfterDeclined === true || txData.bookingCodeHandled === true || orderData.bookingCodeRevealed === true) {
            return false;
        }
        return true;
    });
}

/**
 * Atomically marks booking-code fulfillment complete ONLY AFTER `fulfillBookingCodePurchase` succeeded
 * (or returned cleanly on permanent business-rule no-op).
 */
export async function markMoolreBookingCodeHandledAtomic(
    orderId: string,
    externalref: string,
    lease: OrderLockLease
): Promise<void> {
    const db = await getMoolreDbAdapter();
    const txDocRef = db.doc('moolre_transactions', externalref);
    const orderRef = db.doc('orders', orderId);

    await db.runTransaction(async (tx) => {
        await verifyFencingLeaseInTx(tx, db, orderId, lease);
        const [txSnap, orderSnap] = await Promise.all([tx.get(txDocRef), tx.get(orderRef)]);
        if (!txSnap.exists) return;
        tx.update(txDocRef, {
            bookingCodeHandled: true,
            bookingCodeNeedsRetry: false,
            bookingCodeLastError: null,
            bookingCodeHandledAtMs: Date.now(),
        });
        if (orderSnap.exists) {
            tx.update(orderRef, { bookingCodeRevealed: true });
        }
    });
}

export async function markMoolreBookingCodeNeedsRetryBestEffort(
    externalref: string,
    errorMsg: string
): Promise<void> {
    try {
        const db = await getMoolreDbAdapter();
        await db.setDoc(
            'moolre_transactions',
            externalref,
            {
                bookingCodeHandled: false,
                bookingCodeNeedsRetry: true,
                bookingCodeLastError: String(errorMsg || 'Booking-code retry required').slice(0, 500),
                updatedAtMs: Date.now(),
            },
            true
        );
    } catch {
        // best-effort retry marker; caller rethrows original transient failure
    }
}

export async function listRetryableMoolreTransactionsForSideEffects(
    limitCount = 25
): Promise<Array<Record<string, any>>> {
    const db = await getMoolreDbAdapter();
    const [refRows, bcRows] = await Promise.all([
        db.queryWhereEqual('moolre_transactions', 'referralNeedsRetry', true, limitCount),
        db.queryWhereEqual('moolre_transactions', 'bookingCodeNeedsRetry', true, limitCount),
    ]);
    const byRef = new Map<string, Record<string, any>>();
    for (const row of [...refRows, ...bcRows]) {
        const ext = String(row.data?.externalref || row.id || '').trim();
        if (ext && !byRef.has(ext) && row.data?.confirmationState === 'confirmed' && row.data?.paidAfterDeclined !== true) {
            byRef.set(ext, { externalref: ext, ...row.data });
        }
    }
    return Array.from(byRef.values()).slice(0, limitCount);
}

/**
 * Atomically resolves a declined order that received a late verified Moolre payment,
 * protected by the distributed fencing lease inside the Firestore transaction.
 */
export async function resolveMoolreDeclinedReviewAtomic(params: {
    orderId: string;
    action: 'accept_processing' | 'mark_manual_refund';
    adminEmail: string;
    note?: string;
    lease: OrderLockLease;
}): Promise<{
    order: Record<string, any>;
    action: 'accept_processing' | 'mark_manual_refund';
}> {
    const db = await getMoolreDbAdapter();
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    return db.runTransaction(async (tx) => {
        await verifyFencingLeaseInTx(tx, db, params.orderId, params.lease);

        const orderRef = db.doc('orders', params.orderId);
        const agentOrderRef = db.doc('agent_orders', params.orderId);
        const efOrderRef = db.doc('efootballOrders', params.orderId);

        const [orderSnap, agentOrderSnap, efOrderSnap] = await Promise.all([
            tx.get(orderRef),
            tx.get(agentOrderRef),
            tx.get(efOrderRef),
        ]);

        if (!orderSnap.exists) {
            const err: any = new Error(`Order ${params.orderId} not found`);
            err.httpStatus = 404;
            throw err;
        }

        const existing = orderSnap.data() || {};
        const existingStatus = String(existing.status || '').toLowerCase().trim();
        const existingPaymentStatus = String(existing.paymentStatus || '').toLowerCase().trim();

        if (existingStatus !== 'declined' || !PROTECTED_PAYMENT_STATUSES.has(existingPaymentStatus)) {
            const err: any = new Error(
                `Order ${params.orderId} is not in a declined+paid review state (status=${existing.status}, paymentStatus=${existing.paymentStatus})`
            );
            err.httpStatus = 409;
            throw err;
        }

        const nextFulfillmentUpdatedAtMs = Math.max(now, Number(existing.fulfillmentUpdatedAtMs || 0) + 1);
        const commonReviewFields: Record<string, any> = {
            paymentReviewRequired: false,
            paymentReviewResolvedBy: params.adminEmail,
            paymentReviewResolvedAt: db.serverTimestamp(),
            paymentReviewResolvedAtIso: nowIso,
            ...(params.note ? { paymentReviewNote: params.note.slice(0, 500) } : {}),
            updatedAt: db.serverTimestamp(),
            updatedBy: params.adminEmail,
        };

        let orderUpdates: Record<string, any>;
        let agentUpdates: Record<string, any> | null = null;
        let efUpdates: Record<string, any> | null = null;

        if (params.action === 'accept_processing') {
            orderUpdates = {
                ...commonReviewFields,
                status: 'processing',
                fulfillmentStatus: 'PROCESSING',
                adminStatus: 'PROCESSING',
                fulfillmentUpdatedAtMs: nextFulfillmentUpdatedAtMs,
                paymentReviewStatus: 'resolved_accepted',
            };
            if (agentOrderSnap.exists) {
                agentUpdates = {
                    status: 'processing',
                    fulfillmentStatus: 'PROCESSING',
                    adminStatus: 'PROCESSING',
                    fulfillmentUpdatedAtMs: nextFulfillmentUpdatedAtMs,
                    paymentReviewRequired: false,
                    paymentReviewStatus: 'resolved_accepted',
                };
            }
            if (efOrderSnap.exists) {
                efUpdates = {
                    status: 'processing',
                    fulfillmentStatus: 'PROCESSING',
                    adminStatus: 'PROCESSING',
                    fulfillmentUpdatedAtMs: nextFulfillmentUpdatedAtMs,
                    paymentReviewRequired: false,
                    paymentReviewStatus: 'resolved_accepted',
                    updatedAt: db.serverTimestamp(),
                };
            }
        } else {
            orderUpdates = {
                ...commonReviewFields,
                status: 'declined',
                fulfillmentStatus: existing.fulfillmentStatus || 'DECLINED',
                adminStatus: existing.adminStatus || 'DECLINED',
                paymentReviewStatus: 'resolved_manual_refund',
            };
            if (agentOrderSnap.exists) {
                agentUpdates = {
                    paymentReviewRequired: false,
                    paymentReviewStatus: 'resolved_manual_refund',
                };
            }
            if (efOrderSnap.exists) {
                efUpdates = {
                    paymentReviewRequired: false,
                    paymentReviewStatus: 'resolved_manual_refund',
                    updatedAt: db.serverTimestamp(),
                };
            }
        }

        tx.update(orderRef, orderUpdates);
        if (agentUpdates) tx.update(agentOrderRef, agentUpdates);
        if (efUpdates) tx.update(efOrderRef, efUpdates);

        return {
            action: params.action,
            order: {
                id: params.orderId,
                ...existing,
                ...orderUpdates,
            },
        };
    });
}
