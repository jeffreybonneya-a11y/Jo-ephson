import express from 'express';
import compression from 'compression';
import axios from 'axios';
import crypto from 'crypto';
import cors from 'cors';
import path from 'path';
import dotenv from 'dotenv';
import fs from 'fs';
import os from 'os';
import { createServer as createViteServer } from 'vite';
import { getSeoPageData, resolveSeoRedirect } from './src/data/seoPages';
import { getBlogPostBySlug } from './src/data/blogPosts';
import { buildRobotsTxt, canonicalizeUrl } from './src/lib/seoConfig';
import {
  renderSeoHtml,
  renderBlogIndexHtml,
  renderBlogArticleHtml,
  renderNotFoundHtml,
  buildDynamicSitemapXml,
} from './src/lib/serverSeoHtml';
import { processUssdRequest } from './src/server/ussd';
import { normalizeGhanaPhone, getGhanaPhoneVariants, phonesMatch } from './src/lib/phoneUtils';
import { isFcDetailsProduct } from './src/lib/orderDisplay';
import { deriveBundleNetwork, formatBundleOrderTitle, hasConflictingBundleNetwork } from './src/lib/bundleNetwork';
import { getPcGameCatalogItem, isPcGameIdentifier } from './src/lib/pcGamesCatalog';
import {
  resolveServerBundleAndAgentPricing,
  type AgentPriceConflict,
  type BundleLike,
} from './src/lib/bundleCatalogShared';
import {
  getSeedBundlesForCatalog,
  seedBundleCatalogSafely,
  type SeedCatalogName,
} from './src/server/bundleSeeding';
import {
  isOrderArchivedOrDeleted,
  type OrderAuditEntry,
} from './src/lib/orderArchive';
import { executeAdminOrderDeletion } from './src/server/orderDeletion';
import {
  executeAdminOrderStatusUpdate,
  type AtomicWriteOp,
} from './src/server/adminOrderStatus';
import {
  verifyPaystackWebhookSignature,
  processPaystackWebhookEvent,
  reconcilePendingPaystackOrders,
  validatePaystackChargeForOrder,
  type PaystackAutoConfirmAdapter,
  type PendingPaystackCandidate,
} from './src/server/paystackAutoConfirm';
import { testPostgresConnection } from './src/server/postgres';
import {
  AGENT_STORE_SLUG_CACHE_TTL_MS,
  ORDER_STATUS_POLL_CACHE_TTL_MS,
  PAYSTACK_RECONCILE_INTERVAL_MS,
  PUBLIC_BOOTSTRAP_CACHE_TTL_MS,
  PUBLIC_BUNDLES_CACHE_TTL_MS,
  PUBLIC_SETTINGS_CACHE_TTL_MS,
  SERVICE_STATUS_CACHE_TTL_MS,
  buildSanitizedDocIds,
  buildTombstoneLookupKeys,
  serverFirestoreQuotaGuard,
  serverTombstoneCache,
  shouldSkipReconcilerTombstoneCheck,
  type TombstoneLookupState,
} from './src/server/firestoreQuotaGuard';
import {
  BASELINE_AIRTELTIGO_BUNDLES,
  BASELINE_MTN_BUNDLES,
  BASELINE_TELECEL_BUNDLES,
} from './src/lib/seoPriceTables';
import {
    DEFAULT_PAYMENT_GATEWAY_AVAILABILITY,
    PAYMENTS_UNAVAILABLE_MESSAGE,
    getGatewayUnavailableMessage,
    isGatewayAvailable,
    parsePaymentGatewayAvailabilityDoc,
    type PaymentGatewayAvailability,
} from './src/lib/paymentAvailability';
import {
    MOOLRE_PAYMENT_CHARGE,
    MOOLRE_PAYMENT_CHARGE_LABEL,
    isMoolrePaymentMethod,
    roundMoney,
} from './src/lib/paymentFees';
import { createMoolreRouter } from './server/payments/moolre/moolreRouter';
import { configureMoolreFirebaseTarget } from './server/payments/moolre/moolreFirestore';
import { configureMoolreLedgerHooks } from './server/payments/moolre/moolrePaymentService';
import admin from 'firebase-admin';
import { initializeApp as initClientApp } from 'firebase/app';
import { 
    getFirestore as getClientFirestore,
    addDoc as clientAddDoc,
    doc as clientDoc,
    getDoc as clientGetDoc,
    setDoc as clientSetDoc,
    updateDoc as clientUpdateDoc,
    collection as clientCollection,
    getDocs as clientGetDocs,
    query as clientQuery,
    where as clientWhere,
    limit as clientLimit,
    serverTimestamp as clientServerTimestamp,
    increment as clientIncrement,
    setLogLevel as setClientFirestoreLogLevel
} from 'firebase/firestore';

dotenv.config();

// Dynamically resolve Firebase Client configuration
let fbClientConfig: any = {
    projectId: process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || "gen-lang-client-0995971216",
    apiKey: process.env.FIREBASE_API_KEY || process.env.VITE_FIREBASE_API_KEY || "AIzaSyBHfISRlyZRKgSaEQ6ZmAOL1MMtWYI-uLw",
    authDomain: "gen-lang-client-0995971216.firebaseapp.com",
    firestoreDatabaseId: process.env.FIREBASE_DATABASE_ID || process.env.VITE_FIREBASE_DATABASE_ID || "ai-studio-a987bde9-8b24-4701-9f29-ec4c734ab001",
    appId: "1:768663077481:web:ccc3591bdc77f375b758f8"
};

try {
    const configPath = path.join(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
        const fileContent = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        fbClientConfig = { ...fbClientConfig, ...fileContent };
    }
} catch (e) {
    console.warn("[Server Firestore] Using fallback config");
}

setClientFirestoreLogLevel('error');
const serverClientApp = initClientApp(fbClientConfig, "server-firestore-app");
const serverClientDb = getClientFirestore(serverClientApp, fbClientConfig.firestoreDatabaseId);
console.log(`[Server Firestore] Successfully initialized Firestore database: ${fbClientConfig.firestoreDatabaseId}`);

// Optional Firebase Admin initialization if service account exists
let serverAdminServiceAccountValid = false;
try {
    if (admin.apps.length === 0) {
        const adminConfig: admin.AppOptions = { projectId: fbClientConfig.projectId };
        if (process.env.FIREBASE_SERVICE_ACCOUNT) {
            try {
                const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
                if (
                    serviceAccount &&
                    typeof serviceAccount === 'object' &&
                    serviceAccount.project_id === fbClientConfig.projectId &&
                    serviceAccount.client_email &&
                    serviceAccount.private_key
                ) {
                    adminConfig.credential = admin.credential.cert(serviceAccount);
                    serverAdminServiceAccountValid = true;
                } else {
                    console.warn(
                        `[Firebase Admin] FIREBASE_SERVICE_ACCOUNT project_id does not match configured project (${fbClientConfig.projectId}); skipping Admin credential.`
                    );
                }
            } catch (saErr: any) {
                console.log("[Firebase Admin] Service Account notice:", saErr.message);
            }
        }
        admin.initializeApp(adminConfig);
    }
    if (!serverAdminServiceAccountValid) {
        console.warn(
            "[Firebase Admin] No matching Admin service account credentials configured in runtime environment. Background server-initiated Firestore writes (without a verified admin ID token) may fail under firestore.rules. Admin API endpoints remain operational via verified admin ID tokens."
        );
    }
} catch (e) {
    console.warn("[Firebase Admin] Init notice:", e);
}

// In-memory TTL cache + in-flight request coalescing + quota cooldown guard
interface ServerCacheEntry<T> {
    value: T;
    expiresAt: number;
}
const serverReadCache = new Map<string, ServerCacheEntry<any>>();
const serverInFlightReads = new Map<string, Promise<any>>();
let serverQuotaCooldownUntil = 0;

function isServerFirestoreQuotaError(err: any): boolean {
    const code = String(err?.code || err?.status || '').toLowerCase();
    const msg = String(err?.message || err || '').toLowerCase();
    return code.includes('resource-exhausted') || msg.includes('quota') || msg.includes('free daily');
}

function recordUnifiedServerQuotaExceeded(): void {
    const { cooldownUntilMs } = serverFirestoreQuotaGuard.recordQuotaExceeded();
    if (cooldownUntilMs > serverQuotaCooldownUntil) {
        serverQuotaCooldownUntil = cooldownUntilMs;
    }
}

function isUnifiedServerQuotaCoolingDown(now = Date.now()): boolean {
    return now < serverQuotaCooldownUntil || serverFirestoreQuotaGuard.isCoolingDown(now);
}

async function getCachedOrFetch<T>(key: string, ttlMs: number, fetcher: () => Promise<T>, fallbackOnQuota?: () => T): Promise<T> {
    const now = Date.now();
    const cached = serverReadCache.get(key);
    if (cached && cached.expiresAt > now) {
        return cached.value as T;
    }

    if (isUnifiedServerQuotaCoolingDown(now)) {
        if (cached) return cached.value as T;
        if (fallbackOnQuota) return fallbackOnQuota();
    }

    const existingPromise = serverInFlightReads.get(key);
    if (existingPromise) {
        return existingPromise as Promise<T>;
    }

    const promise = (async () => {
        try {
            const value = await fetcher();
            serverReadCache.set(key, { value, expiresAt: Date.now() + ttlMs });
            return value;
        } catch (err: any) {
            if (isServerFirestoreQuotaError(err)) {
                recordUnifiedServerQuotaExceeded();
                if (cached) return cached.value as T;
                if (fallbackOnQuota) return fallbackOnQuota();
            }
            if (cached) return cached.value as T;
            throw err;
        }
    })().finally(() => {
        serverInFlightReads.delete(key);
    });

    serverInFlightReads.set(key, promise);
    return promise;
}

function invalidateServerReadCache(prefix?: string) {
    if (!prefix) {
        serverReadCache.clear();
        return;
    }
    for (const k of serverReadCache.keys()) {
        if (k === prefix || k.startsWith(`${prefix}:`) || k.startsWith(prefix)) {
            serverReadCache.delete(k);
        }
    }
}

// Cached reader for non-PII public `settings/*` documents (never caches read/quota errors).
// Invalidated immediately whenever admin updates settings via /api/admin/cache/invalidate.
async function getCachedPublicSetting(
    docId: string
): Promise<{ exists: boolean; data: () => any; id: string; ref?: any } | null> {
    try {
        return await getCachedOrFetch(
            `settings:${docId}`,
            PUBLIC_SETTINGS_CACHE_TTL_MS,
            async () => {
                const snap = await serverFirestoreOps.getDoc('settings', docId);
                if (!snap) {
                    throw new Error(`Settings read unavailable for settings/${docId}`);
                }
                return snap;
            }
        );
    } catch {
        return null;
    }
}

// Test/runtime extensible Firestore adapter (defaults to live Firebase Client SDK)
const serverFirestoreOps = {
    getDoc: async (collectionName: string, docId: string): Promise<{ exists: boolean; data: () => any; id: string; ref?: any } | null> => {
        try {
            const dRef = clientDoc(serverClientDb, collectionName, docId);
            const snap = await clientGetDoc(dRef);
            return {
                exists: snap.exists(),
                data: () => snap.data() || {},
                id: snap.id,
                ref: dRef
            };
        } catch (err: any) {
            if (isServerFirestoreQuotaError(err)) {
                recordUnifiedServerQuotaExceeded();
            }
            console.warn(`[Server Firestore] getDoc notice (${collectionName}/${docId}):`, err.message || err);
            return null;
        }
    },
    setDoc: async (collectionName: string, docId: string, data: any, merge = true): Promise<boolean> => {
        try {
            const cleanData = { ...data };
            Object.keys(cleanData).forEach(key => {
                if (cleanData[key] && typeof cleanData[key] === 'object' && cleanData[key].constructor && cleanData[key].constructor.name === 'FieldValue') {
                    cleanData[key] = clientServerTimestamp();
                }
            });
            const dRef = clientDoc(serverClientDb, collectionName, docId);
            await clientSetDoc(dRef, cleanData, { merge });
            return true;
        } catch (err: any) {
            const msg = String(err?.message || err);
            const isDenied = isAdminSdkPermissionError(err);
            console.error(
                `[Server Firestore Write FAILED] setDoc(${collectionName}/${docId})${isDenied ? ' [PERMISSION_DENIED - Admin credentials required]' : ''}:`,
                msg
            );
            return false;
        }
    },
    updateDoc: async (collectionName: string, docId: string, data: any): Promise<boolean> => {
        try {
            const cleanData = { ...data };
            Object.keys(cleanData).forEach(key => {
                if (cleanData[key] && typeof cleanData[key] === 'object' && cleanData[key].constructor && cleanData[key].constructor.name === 'FieldValue') {
                    cleanData[key] = clientServerTimestamp();
                }
            });
            const dRef = clientDoc(serverClientDb, collectionName, docId);
            await clientUpdateDoc(dRef, cleanData);
            return true;
        } catch (err: any) {
            const msg = String(err?.message || err);
            const isDenied = isAdminSdkPermissionError(err);
            if (isDenied) {
                console.error(
                    `[Server Firestore Write FAILED] updateDoc(${collectionName}/${docId}) [PERMISSION_DENIED - Admin credentials required; unauthenticated serverClientDb cannot update protected documents]:`,
                    msg
                );
                return false;
            }
            console.warn(`[Server Firestore] updateDoc notice (${collectionName}/${docId}):`, msg);
            return serverFirestoreOps.setDoc(collectionName, docId, data, true);
        }
    },
    queryByField: async (collectionName: string, fieldName: string, value: string): Promise<{ exists: boolean; data: () => any; id: string } | null> => {
        try {
            const cRef = clientCollection(serverClientDb, collectionName);
            const q = clientQuery(cRef, clientWhere(fieldName, '==', value), clientLimit(1));
            const snap = await clientGetDocs(q);
            if (!snap.empty) {
                const d = snap.docs[0];
                return { exists: true, data: () => d.data() || {}, id: d.id };
            }
            return null;
        } catch (err: any) {
            console.warn(`[Server Firestore] queryByField notice (${collectionName}.${fieldName}=${value}):`, err.message || err);
            return null;
        }
    },
    queryAllByField: async (collectionName: string, fieldName: string, value: string, maxResults = 150): Promise<Array<{ exists: boolean; data: () => any; id: string }>> => {
        try {
            const cRef = clientCollection(serverClientDb, collectionName);
            const q = clientQuery(cRef, clientWhere(fieldName, '==', value), clientLimit(maxResults));
            const snap = await clientGetDocs(q);
            return snap.docs.map(d => ({ exists: true, data: () => d.data() || {}, id: d.id }));
        } catch (err: any) {
            console.warn(`[Server Firestore] queryAllByField notice (${collectionName}.${fieldName}=${value}):`, err.message || err);
            return [];
        }
    },
    listCollection: async (collectionName: string, maxResults = 300): Promise<Array<{ exists: boolean; data: () => any; id: string }>> => {
        try {
            const cRef = clientCollection(serverClientDb, collectionName);
            const q = clientQuery(cRef, clientLimit(maxResults));
            const snap = await clientGetDocs(q);
            return snap.docs.map(d => ({ exists: true, data: () => d.data() || {}, id: d.id }));
        } catch (err: any) {
            console.warn(`[Server Firestore] listCollection notice (${collectionName}):`, err.message || err);
            return [];
        }
    },
    generateDocId: (collectionName: string): string => {
        return clientDoc(clientCollection(serverClientDb, collectionName)).id;
    },
    incrementField: async (collectionName: string, docId: string, fieldName: string, amount = 1): Promise<void> => {
        try {
            const dRef = clientDoc(serverClientDb, collectionName, docId);
            await clientUpdateDoc(dRef, {
                [fieldName]: clientIncrement(amount),
                updatedAt: clientServerTimestamp()
            });
        } catch (err: any) {
            console.warn(`[Server Firestore] incrementField notice (${collectionName}/${docId}.${fieldName}):`, err.message || err);
        }
    }
};

// Unified, robust Firestore helper methods that never throw permission errors due to missing service accounts
async function getFirestoreDoc(collectionName: string, docId: string): Promise<{ exists: boolean; data: () => any; id: string; ref?: any } | null> {
    return serverFirestoreOps.getDoc(collectionName, docId);
}

async function setFirestoreDoc(collectionName: string, docId: string, data: any, merge = true): Promise<boolean> {
    return serverFirestoreOps.setDoc(collectionName, docId, data, merge);
}

async function updateFirestoreDoc(collectionName: string, docId: string, data: any): Promise<boolean> {
    return serverFirestoreOps.updateDoc(collectionName, docId, data);
}

const ORDER_LEDGER_FILE = path.join(os.tmpdir(), 'dgn-order-ledger.json');
const localOrderLedger = new Map<string, { id: string; orderData: any; agentOrderData?: any; savedAtMs: number }>();
const localVerifiedPayments = new Map<string, any>();
const deletedOrderTombstones = new Map<string, OrderAuditEntry>();

function loadLocalLedgerFromDisk() {
    try {
        if (fs.existsSync(ORDER_LEDGER_FILE)) {
            const raw = JSON.parse(fs.readFileSync(ORDER_LEDGER_FILE, 'utf8'));
            if (Array.isArray(raw?.orders)) {
                for (const item of raw.orders) {
                    if (item?.id && item?.orderData) {
                        localOrderLedger.set(String(item.id), item);
                    }
                }
            }
            if (Array.isArray(raw?.verified)) {
                for (const v of raw.verified) {
                    if (v?.orderId) {
                        localVerifiedPayments.set(String(v.orderId), v);
                    }
                }
            }
            if (Array.isArray(raw?.tombstones)) {
                for (const t of raw.tombstones) {
                    if (t?.key && t?.entry) {
                        deletedOrderTombstones.set(String(t.key), t.entry);
                    }
                }
            }
        }
    } catch (err: any) {
        console.warn('[Order Ledger] Load notice:', err?.message || err);
    }
}

function persistLocalLedgerToDisk() {
    try {
        // Keep bounded to the most recent 1000 orders and 2000 tombstones
        const ordersArr = Array.from(localOrderLedger.values())
            .sort((a, b) => (b.savedAtMs || 0) - (a.savedAtMs || 0))
            .slice(0, 1000);
        const verifiedArr = Array.from(localVerifiedPayments.values()).slice(-1000);
        const tombstonesArr = Array.from(deletedOrderTombstones.entries())
            .slice(-2000)
            .map(([key, entry]) => ({ key, entry }));
        fs.writeFileSync(
            ORDER_LEDGER_FILE,
            JSON.stringify({ orders: ordersArr, verified: verifiedArr, tombstones: tombstonesArr }),
            'utf8'
        );
    } catch (err: any) {
        console.warn('[Order Ledger] Persist notice:', err?.message || err);
    }
}

loadLocalLedgerFromDisk();

function recordDeletedOrArchivedOrderInLedger(keys: string[], entry: OrderAuditEntry) {
    const cleanKeys = Array.from(new Set(keys.map((k) => String(k || '').trim()).filter(Boolean)));
    if (cleanKeys.length === 0) return;

    for (const key of cleanKeys) {
        deletedOrderTombstones.set(key, entry);
        invalidateServerReadCache(`order:status:${key}`);
    }
    serverTombstoneCache.markPositive(cleanKeys);

    if (entry.action === 'archived') {
        const archiveFlags = {
            isArchived: true,
            archived: true,
            isDeleted: true,
            deleted: true,
            archiveStatus: 'archived',
            deletionMode: 'archived',
            archivedAtIso: entry.timestampIso,
            archivedBy: entry.actorEmail,
            archivedByUid: entry.actorUid,
            archiveReason: entry.reason,
        };
        for (const [ledgerKey, ledgerEntry] of localOrderLedger.entries()) {
            const d = ledgerEntry?.orderData || {};
            const matches =
                cleanKeys.includes(ledgerKey) ||
                cleanKeys.includes(String(d.id || '').trim()) ||
                cleanKeys.includes(String(d.orderId || '').trim()) ||
                cleanKeys.includes(String(d.reference || '').trim()) ||
                cleanKeys.includes(String(d.paymentReference || '').trim());
            if (matches) {
                ledgerEntry.orderData = { ...d, ...archiveFlags };
                if (ledgerEntry.agentOrderData) {
                    ledgerEntry.agentOrderData = { ...ledgerEntry.agentOrderData, ...archiveFlags };
                }
            }
        }
    } else {
        for (const [ledgerKey, ledgerEntry] of Array.from(localOrderLedger.entries())) {
            const d = ledgerEntry?.orderData || {};
            const matches =
                cleanKeys.includes(ledgerKey) ||
                cleanKeys.includes(String(d.id || '').trim()) ||
                cleanKeys.includes(String(d.orderId || '').trim()) ||
                cleanKeys.includes(String(d.reference || '').trim()) ||
                cleanKeys.includes(String(d.paymentReference || '').trim()) ||
                cleanKeys.includes(String(d.paystackReference || '').trim()) ||
                cleanKeys.includes(String(d.transactionReference || '').trim());
            if (matches) {
                localOrderLedger.delete(ledgerKey);
            }
        }
        for (const [vKey, vEntry] of Array.from(localVerifiedPayments.entries())) {
            const matchesVerified =
                cleanKeys.includes(vKey) ||
                cleanKeys.includes(String(vEntry?.orderId || '').trim()) ||
                cleanKeys.includes(String(vEntry?.paymentReference || '').trim()) ||
                cleanKeys.includes(String(vEntry?.paystackReference || '').trim());
            if (matchesVerified) {
                localVerifiedPayments.delete(vKey);
            }
        }
    }

    persistLocalLedgerToDisk();
}

function hasLocalOrderTombstone(keys: Array<string | undefined | null>): boolean {
    for (const raw of keys) {
        const k = String(raw || '').trim();
        if (k && deletedOrderTombstones.has(k)) return true;
    }
    return false;
}

function recordLocalOrder(orderId: string, orderData: any, agentOrderData?: any) {
    if (!orderId || !orderData) return;
    if (isOrderArchivedOrDeleted(orderData)) return;
    const candidateKeys = [
        orderId,
        orderData?.id,
        orderData?.orderId,
        orderData?.reference,
        orderData?.paymentReference,
        orderData?.paystackReference,
        orderData?.transactionReference,
    ];
    if (hasLocalOrderTombstone(candidateKeys)) return;
    localOrderLedger.set(orderId, {
        id: orderId,
        orderData: { ...orderData },
        ...(agentOrderData ? { agentOrderData: { ...agentOrderData } } : {}),
        savedAtMs: Date.now()
    });
    persistLocalLedgerToDisk();
}

function recordVerifiedPayment(orderId: string, verifiedUpdate: Record<string, any>) {
    if (!orderId || !verifiedUpdate) return;
    const existing = localVerifiedPayments.get(orderId) || {};
    const ledgerEntry = localOrderLedger.get(orderId);
    const existingLedgerStatus = String(ledgerEntry?.orderData?.status || '').toLowerCase().trim();
    const existingFulfillment = String(ledgerEntry?.orderData?.fulfillmentStatus || ledgerEntry?.orderData?.adminStatus || '').toLowerCase().trim();
    const hasActiveFulfillment =
        ACTIVE_FULFILLMENT_STATUSES.has(existingLedgerStatus) ||
        ACTIVE_FULFILLMENT_STATUSES.has(existingFulfillment);

    const merged = {
        ...existing,
        ...verifiedUpdate,
        orderId,
        ...(hasActiveFulfillment
            ? {
                  status: ledgerEntry!.orderData.status,
                  fulfillmentStatus: ledgerEntry!.orderData.fulfillmentStatus,
                  adminStatus: ledgerEntry!.orderData.adminStatus,
                  ...(ledgerEntry!.orderData.fulfillmentUpdatedAtMs != null
                      ? { fulfillmentUpdatedAtMs: ledgerEntry!.orderData.fulfillmentUpdatedAtMs }
                      : {}),
              }
            : {}),
        updatedAtIso: new Date().toISOString(),
        verifiedAtMs: existing.verifiedAtMs || Date.now()
    };
    localVerifiedPayments.set(orderId, merged);

    if (ledgerEntry?.orderData) {
        ledgerEntry.orderData = {
            ...ledgerEntry.orderData,
            ...merged,
            ...(hasActiveFulfillment
                ? {
                      status: ledgerEntry.orderData.status,
                      fulfillmentStatus: ledgerEntry.orderData.fulfillmentStatus,
                      adminStatus: ledgerEntry.orderData.adminStatus,
                  }
                : {}),
        };
        if (ledgerEntry.agentOrderData && merged.paymentStatus === 'success') {
            const agentStatus = String(ledgerEntry.agentOrderData.status || '').toLowerCase().trim();
            ledgerEntry.agentOrderData = {
                ...ledgerEntry.agentOrderData,
                status: ACTIVE_FULFILLMENT_STATUSES.has(agentStatus) ? ledgerEntry.agentOrderData.status : 'success',
                paymentStatus: 'success',
                paymentReference: merged.paymentReference || orderId
            };
        }
    }
    invalidateServerReadCache(`order:status:${orderId}`);
    persistLocalLedgerToDisk();
}

function recordAdminOrderStatusInLedger(orderId: string, statusFields: Record<string, any>) {
    if (!orderId || !statusFields) return;
    const nowIso = new Date().toISOString();
    const ledgerEntry = localOrderLedger.get(orderId);
    if (ledgerEntry?.orderData) {
        ledgerEntry.orderData = {
            ...ledgerEntry.orderData,
            ...statusFields,
            updatedAtIso: nowIso,
        };
        if (ledgerEntry.agentOrderData) {
            ledgerEntry.agentOrderData = {
                ...ledgerEntry.agentOrderData,
                status: statusFields.status ?? ledgerEntry.agentOrderData.status,
                fulfillmentStatus: statusFields.fulfillmentStatus ?? ledgerEntry.agentOrderData.fulfillmentStatus,
                adminStatus: statusFields.adminStatus ?? ledgerEntry.agentOrderData.adminStatus,
                ...(statusFields.fulfillmentUpdatedAtMs != null ? { fulfillmentUpdatedAtMs: statusFields.fulfillmentUpdatedAtMs } : {}),
                ...(statusFields.profit_credited !== undefined ? { profit_credited: statusFields.profit_credited } : {}),
            };
        }
        ledgerEntry.savedAtMs = Date.now();
    }

    const existingVerified = localVerifiedPayments.get(orderId);
    if (existingVerified) {
        localVerifiedPayments.set(orderId, {
            ...existingVerified,
            status: statusFields.status ?? existingVerified.status,
            fulfillmentStatus: statusFields.fulfillmentStatus ?? existingVerified.fulfillmentStatus,
            adminStatus: statusFields.adminStatus ?? existingVerified.adminStatus,
            ...(statusFields.fulfillmentUpdatedAtMs != null ? { fulfillmentUpdatedAtMs: statusFields.fulfillmentUpdatedAtMs } : {}),
            updatedAtIso: nowIso,
        });
    }
    invalidateServerReadCache(`order:status:${orderId}`);
    persistLocalLedgerToDisk();
}

function findLocalOrderEntry(reference: string) {
    const cleanRef = String(reference || '').trim();
    if (!cleanRef) return null;
    if (localOrderLedger.has(cleanRef)) {
        return localOrderLedger.get(cleanRef)!;
    }
    for (const entry of localOrderLedger.values()) {
        const d = entry.orderData || {};
        if (
            String(d.paymentReference || '').trim() === cleanRef ||
            String(d.paystackReference || '').trim() === cleanRef ||
            String(d.reference || '').trim() === cleanRef ||
            String(d.orderId || '').trim() === cleanRef
        ) {
            return entry;
        }
    }
    return null;
}

function getMergedOrderData(orderId: string, firestoreData?: any) {
    const ledgerEntry = findLocalOrderEntry(orderId);
    const baseData = firestoreData || ledgerEntry?.orderData || null;
    if (!baseData) return null;
    const verified = localVerifiedPayments.get(orderId) || (baseData.paymentReference ? localVerifiedPayments.get(String(baseData.paymentReference)) : null);
    if (!verified) return baseData;
    const currentStatus = String(baseData.status || '').toLowerCase().trim();
    const currentFulfill = String(baseData.fulfillmentStatus || baseData.adminStatus || '').toLowerCase().trim();
    const preserveBase =
        ACTIVE_FULFILLMENT_STATUSES.has(currentStatus) ||
        ACTIVE_FULFILLMENT_STATUSES.has(currentFulfill);
    const mergedStatus = preserveBase ? baseData.status : (verified.status || baseData.status);
    const {
        status: _s,
        fulfillmentStatus: _fs,
        adminStatus: _as,
        fulfillmentUpdatedAtMs: _fms,
        ...cleanVerified
    } = verified;
    return {
        ...baseData,
        ...cleanVerified,
        status: mergedStatus,
        ...(baseData.fulfillmentStatus ? { fulfillmentStatus: baseData.fulfillmentStatus } : {}),
        ...(baseData.adminStatus ? { adminStatus: baseData.adminStatus } : {}),
        ...(baseData.fulfillmentUpdatedAtMs != null ? { fulfillmentUpdatedAtMs: baseData.fulfillmentUpdatedAtMs } : {}),
    };
}

const PROTECTED_ORDER_STATUSES = new Set([
    'paid', 'success', 'successful', 'processing', 'accepted', 'delivered', 'completed', 'declined', 'cancelled', 'failed'
]);
const PROTECTED_PAYMENT_STATUSES = new Set(['success', 'paid']);
const ACTIVE_FULFILLMENT_STATUSES = new Set(['processing', 'accepted', 'delivered', 'completed', 'declined', 'cancelled', 'failed']);
const PAYSTACK_PENDING_STATUSES = new Set([
    'pending', 'ongoing', 'processing', 'queued', 'pay_offline',
    'send_otp', 'otp', 'send_pin', 'send_phone', 'send_birthday', 'send_address'
]);

function isProtectedPaidOrFulfilledState(orderData: any): boolean {
    if (!orderData) return false;
    if (isOrderArchivedOrDeleted(orderData)) return true;
    const status = String(orderData.status || '').toLowerCase().trim();
    const paymentStatus = String(orderData.paymentStatus || '').toLowerCase().trim();
    const fulfillmentStatus = String(orderData.fulfillmentStatus || '').toLowerCase().trim();
    return (
        PROTECTED_ORDER_STATUSES.has(status) ||
        PROTECTED_PAYMENT_STATUSES.has(paymentStatus) ||
        fulfillmentStatus === 'delivered'
    );
}

async function resolveOrderDocByReference(reference: string): Promise<{ docId: string; snap: any; data: any }> {
    const cleanRef = String(reference || '').trim();
    if (!cleanRef) return { docId: '', snap: null, data: null };

    const directSnap = await getFirestoreDoc('orders', cleanRef);
    if (directSnap && directSnap.exists) {
        return { docId: cleanRef, snap: directSnap, data: getMergedOrderData(cleanRef, directSnap.data()) };
    }

    const searchFields = ['paymentReference', 'paystackReference', 'reference', 'orderId'];
    for (const field of searchFields) {
        const match = await serverFirestoreOps.queryByField('orders', field, cleanRef);
        if (match && match.exists) {
            return { docId: match.id, snap: match, data: getMergedOrderData(match.id, match.data()) };
        }
    }

    const localEntry = findLocalOrderEntry(cleanRef);
    if (localEntry) {
        return { docId: localEntry.id, snap: null, data: getMergedOrderData(localEntry.id, localEntry.orderData) };
    }

    return { docId: cleanRef, snap: null, data: null };
}

async function creditReferralIfEligible(orderId: string, orderData: any): Promise<void> {
    try {
        const referralCode = orderData?.referredBy;
        const purchaserUid = orderData?.userId;
        if (!referralCode || !purchaserUid) return;

        const cleanRefCode = String(referralCode).trim().toUpperCase();
        const referrerMatch = await serverFirestoreOps.queryByField('users', 'referralCode', cleanRefCode);
        if (!referrerMatch || !referrerMatch.exists) return;

        const referrerUid = referrerMatch.id;
        if (!referrerUid || referrerUid === purchaserUid) return;

        const referralRecordId = `ref_${referrerUid}_${purchaserUid}`;
        const existingRefRecord = await getFirestoreDoc('referrals', referralRecordId);
        if (existingRefRecord && existingRefRecord.exists) return;

        await setFirestoreDoc('referrals', referralRecordId, {
            id: referralRecordId,
            referrerUid,
            referrerCode: cleanRefCode,
            purchaserUid,
            purchaserEmail: orderData.email || 'Customer',
            purchaserName: orderData.customerName || 'Customer',
            orderId,
            orderAmount: orderData.amount || 0,
            bundle: orderData.bundle || 'Data Bundle',
            status: 'successful',
            rewardEarned: true,
            rewardDelivered: false,
            rewardStatus: 'pending_delivery',
            createdAt: clientServerTimestamp(),
        }, false);

        await serverFirestoreOps.incrementField('users', referrerUid, 'referralCount', 1);
        console.log(`[Server Referral] Credited referrer ${referrerUid} for ${purchaserUid} on order ${orderId}`);
    } catch (err: any) {
        console.warn(`[Server Referral] Credit check notice for ${orderId}:`, err?.message || err);
    }
}

function timingSafeCompareStrings(a: string, b: string): boolean {
    const bufA = Buffer.from(String(a || ''), 'utf8');
    const bufB = Buffer.from(String(b || ''), 'utf8');
    if (bufA.length === 0 || bufA.length !== bufB.length) {
        return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
}

async function queryActiveBookingCodes(limitCount = 5): Promise<any[]> {
    try {
        const cRef = clientCollection(serverClientDb, 'booking_codes');
        const q = clientQuery(cRef, clientWhere('active', '==', true), clientLimit(limitCount));
        const snap = await clientGetDocs(q);
        return snap.docs.map(d => ({ id: d.id, data: () => d.data() || {}, exists: true }));
    } catch (err: any) {
        console.warn('[Server Firestore] queryActiveBookingCodes notice:', err.message || err);
        try {
            const snap = await clientGetDocs(clientCollection(serverClientDb, 'booking_codes'));
            return snap.docs.map(d => ({ id: d.id, data: () => d.data() || {}, exists: true }));
        } catch (e) {
            return [];
        }
    }
}

async function incrementBookingCodePurchases(docId: string): Promise<void> {
    try {
        const dRef = clientDoc(serverClientDb, 'booking_codes', docId);
        await clientUpdateDoc(dRef, {
            totalPurchases: clientIncrement(1),
            updatedAt: clientServerTimestamp()
        });
    } catch (err: any) {
        console.warn(`[Server Firestore] incrementBookingCodePurchases notice (${docId}):`, err.message || err);
    }
}

// Helper to clean and sanitize API keys loaded from environment variables
function getSanitizedKey(rawKey: string | undefined): string | undefined {
    if (!rawKey) return undefined;
    let key = rawKey.trim();
    if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
        key = key.slice(1, -1).trim();
    }
    return key;
}

// Centralized Helper to retrieve and sanitize Paystack Secret Key safely from server environment variables
function getPaystackSecretKey(): string {
    const key = getSanitizedKey(
        process.env.PAYSTACK_SECRET_KEY || 
        process.env.PAYSTACK_SECRET || 
        process.env.PAYSTACK_SECRET_KEY_LIVE || 
        process.env.PAYSTACK_SECRET_KEY_TEST || 
        process.env.PAYSTACK_KEY ||
        process.env.VITE_PAYSTACK_SECRET_KEY
    ) || "";
    return key;
}

// Centralized Helper to retrieve Paystack Public Key
function getPaystackPublicKey(): string {
    const pubKey = getSanitizedKey(
        process.env.PAYSTACK_PUBLIC_KEY || 
        process.env.VITE_PAYSTACK_PUBLIC_KEY || 
        process.env.PAYSTACK_PUBLIC_KEY_LIVE || 
        process.env.PAYSTACK_PUBLIC_KEY_TEST || 
        process.env.PAYSTACK_PK
    ) || "pk_live_1a324af248d2bb1e2f784e7c27981f58f7d66b2c";
    return pubKey;
}

const ALLOWED_ORIGINS = [
    'https://kingjdeals.site',
    'https://www.kingjdeals.site',
    'https://kingjdeals.onrender.com',
    'https://localhost',
    'http://localhost',
    'capacitor://localhost',
    'http://localhost:3000',
    'http://localhost:5173',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:5173'
];

const app = express();
app.use(compression({ threshold: 1024 }));

// Early Express middleware: Permanent 301 WWW to Non-WWW redirect for kingjdeals.site
app.use((req, res, next) => {
    // Only redirect safe idempotent read requests (GET/HEAD) to protect POST/PUT/DELETE webhooks and APIs
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        return next();
    }

    const hostHeader = (req.headers.host || '').trim();
    const forwardedHost = (req.headers['x-forwarded-host'] as string || '').split(',')[0].trim();
    const rawHost = (hostHeader || forwardedHost).split(':')[0].toLowerCase();

    if (rawHost === 'www.kingjdeals.site') {
        // Serve authoritative robots.txt directly with HTTP 200 on www hostname so crawlers avoid multi-hop redirect chains
        if (req.path === '/robots.txt') {
            return next();
        }

        const redirectUrl = `https://kingjdeals.site${req.originalUrl || req.url}`;
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        return res.redirect(301, redirectUrl);
    }
    next();
});

app.use(cors({
    origin: (origin, callback) => {
        // Allow requests with no origin (like mobile app background requests, curl, server-to-server webhooks)
        if (!origin) return callback(null, true);
        
        if (
            ALLOWED_ORIGINS.includes(origin) || 
            origin.endsWith('.run.app') || 
            origin.endsWith('.site') || 
            origin.endsWith('.onrender.com')
        ) {
            return callback(null, true);
        }
        
        return callback(null, true);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-paystack-signature', 'x-moolre-signature', 'x-moolre-event-id', 'x-order-access-token', 'Accept']
}));

app.use(express.json({
    verify: (req: any, res, buf) => {
        req.rawBody = buf;
    }
}));
app.use(express.urlencoded({ extended: true }));

// NALO Solutions USSD Status and Diagnostic Endpoint
app.get('/api/ussd', (req, res) => {
    res.json({
        status: "online",
        service: "King J Deals NALO Solutions USSD Gateway",
        endpoint: "/api/ussd",
        method: "POST",
        description: "Live USSD endpoint ready to receive NALO Solutions gateway webhooks",
        format: {
            request: {
                USERID: "string (NALO client user ID or kingjdeals)",
                MSISDN: "string (subscriber mobile number, e.g. 233241234567)",
                USERDATA: "string (input entered or dialed code)",
                MSGTYPE: "boolean (true for initial session, false for continuation)",
                SESSIONID: "string (unique session ID)"
            },
            response: {
                USERID: "string",
                MSISDN: "string",
                MSG: "string (USSD menu text)",
                MSGTYPE: "boolean (true = Continue session [CON], false = End session [END])"
            }
        },
        timestamp: new Date().toISOString()
    });
});

// NALO Solutions USSD Webhook Handler
app.post('/api/ussd', async (req, res) => {
    try {
        // Optional secret verification if NALO_APP_SECRET is set
        const expectedSecret = process.env.NALO_APP_SECRET;
        if (expectedSecret) {
            const tokenHeader = req.headers['x-nalo-token'] || req.headers['authorization'];
            const tokenQuery = req.query.secret || req.query.token;
            const bearerToken = typeof tokenHeader === 'string' && tokenHeader.startsWith('Bearer ')
                ? tokenHeader.slice(7).trim()
                : tokenHeader;

            if (tokenQuery !== expectedSecret && bearerToken !== expectedSecret) {
                console.warn('[NALO USSD] Unauthorized request attempted.');
                return res.status(401).json({ error: 'Unauthorized USSD request' });
            }
        }

        const payload = { ...req.query, ...req.body };
        const response = await processUssdRequest(
            payload,
            serverClientDb as any,
            getPaystackSecretKey(),
            isServiceStocked
        );

        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.status(200).json(response);
    } catch (error: any) {
        console.error('[NALO USSD] Unexpected Error:', error);
        return res.status(200).json({
            USERID: req.body?.USERID || req.body?.userId || process.env.NALO_USER_ID || 'kingjdeals',
            MSISDN: req.body?.MSISDN || req.body?.msisdn || '',
            MSG: 'Service temporarily unavailable. Please try again shortly or contact support on WhatsApp at 0535884851 / 0541557530.',
            MSGTYPE: false
        });
    }
});

// Safe Health and Diagnostic Endpoint
app.get('/api/health', (req, res) => {
    const hasPaystackSecret = Boolean(getPaystackSecretKey());
    const hasPaystackPublic = Boolean(getPaystackPublicKey());
    res.json({ 
        status: "ok", 
        service: "King J Deals Gateway", 
        PAYSTACK_SECRET_KEY_CONFIGURED: hasPaystackSecret ? "YES" : "NO",
        PAYSTACK_PUBLIC_KEY_CONFIGURED: hasPaystackPublic ? "YES" : "NO",
        timestamp: new Date().toISOString()
    });
});

// Endpoint to retrieve Paystack Public Key dynamically at runtime
app.get('/api/paystack-public-key', (req, res) => {
    const pubKey = getPaystackPublicKey();
    res.json({ publicKey: pubKey });
});

interface VerifiedFastDeliveryResult {
    isFastDelivery: boolean;
    fastDeliveryType: "customer" | "agent";
    fastDeliveryFee: number;
    basePrice: number;
    finalPrice: number;
}

async function verifyFastDeliverySettings(params: {
    requestedFastDelivery: boolean;
    network?: string;
    isAgent: boolean;
    basePrice: number;
}): Promise<VerifiedFastDeliveryResult> {
    const rawNetwork = (params.network || "").trim().toUpperCase();
    const isMTN = rawNetwork === "MTN" || rawNetwork.startsWith("MTN");
    const userType: "customer" | "agent" = params.isAgent ? "agent" : "customer";

    // Strict Non-MTN restriction: only MTN orders can have Fast Delivery
    if (!isMTN || !params.requestedFastDelivery) {
        return {
            isFastDelivery: false,
            fastDeliveryType: userType,
            fastDeliveryFee: 0,
            basePrice: params.basePrice,
            finalPrice: params.basePrice,
        };
    }

    // Fetch database settings from settings/fast_delivery
    let customerEnabled = true;
    let customerFee = 1.50;
    let agentEnabled = true;
    let agentFee = 1.00;

    try {
        const fdSettingSnap = await getCachedPublicSetting('fast_delivery');
        if (fdSettingSnap && fdSettingSnap.exists) {
            const fdData = fdSettingSnap.data();
            // Customer
            if (fdData?.customerEnabled !== undefined) {
                customerEnabled = Boolean(fdData.customerEnabled);
            }
            if (fdData?.customerFee != null) {
                const parsed = Number(fdData.customerFee);
                if (!isNaN(parsed) && parsed >= 0) customerFee = parsed;
            } else if (fdData?.fee != null) {
                const parsed = Number(fdData.fee);
                if (!isNaN(parsed) && parsed >= 0) customerFee = parsed;
            }

            // Agent
            if (fdData?.agentEnabled !== undefined) {
                agentEnabled = Boolean(fdData.agentEnabled);
            }
            if (fdData?.agentFee != null) {
                const parsed = Number(fdData.agentFee);
                if (!isNaN(parsed) && parsed >= 0) agentFee = parsed;
            }
        }
    } catch (err: any) {
        console.warn("[Fast Delivery Verification] settings check warning:", err.message);
    }

    const isEnabledForUser = params.isAgent ? agentEnabled : customerEnabled;
    const configuredFee = params.isAgent ? agentFee : customerFee;

    // If Fast Delivery is disabled for that specific user type, fee must NOT be applied
    if (!isEnabledForUser) {
        return {
            isFastDelivery: false,
            fastDeliveryType: userType,
            fastDeliveryFee: 0,
            basePrice: params.basePrice,
            finalPrice: params.basePrice,
        };
    }

    return {
        isFastDelivery: true,
        fastDeliveryType: userType,
        fastDeliveryFee: configuredFee,
        basePrice: params.basePrice,
        finalPrice: params.basePrice + configuredFee,
    };
}

const ADMIN_EMAILS_LIST = ['kingjdeals@gmail.com', 'jeffreybonneya@gmail.com', 'emmagyapong62@gmail.com'];

const serverAuthOps = {
    verifyIdToken: async (token: string): Promise<any> => {
        if (admin.apps.length > 0) {
            return admin.auth().verifyIdToken(token);
        }
        return null;
    }
};

async function verifyRequestUser(
    req: express.Request
): Promise<{ uid: string; email: string; emailVerified: boolean; phoneNumber: string } | null> {
    const authHeader = req.headers['authorization'];
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return null;
    }
    const token = authHeader.slice(7).trim();
    if (!token) return null;
    try {
        const decoded = await serverAuthOps.verifyIdToken(token);
        if (!decoded || !decoded.uid) return null;
        return {
            uid: String(decoded.uid),
            email: String(decoded.email || '').trim(),
            emailVerified: decoded.email_verified === true,
            phoneNumber: String(decoded.phone_number || '').trim()
        };
    } catch {
        return null;
    }
}

function isAuthorizedAdminUser(
    user: { uid: string; email: string; emailVerified?: boolean } | null | undefined
): boolean {
    if (!user || !user.email || user.emailVerified !== true) return false;
    return ADMIN_EMAILS_LIST.includes(user.email.toLowerCase().trim());
}

async function verifyAdminAuth(req: express.Request): Promise<boolean> {
    const user = await verifyRequestUser(req);
    return isAuthorizedAdminUser(user);
}

async function getAllBundlesForAuthoritativePricing(): Promise<BundleLike[]> {
    try {
        const cached = await getLiveBundlesForSeo();
        if (Array.isArray(cached) && cached.length > 0) {
            return cached;
        }
    } catch {}
    try {
        const docs = await serverFirestoreOps.listCollection('bundles', 5000);
        return docs.map((d) => ({ id: d.id, ...(d.data() || {}) }));
    } catch {
        return [];
    }
}

async function calculateAuthoritativePrice(params: {
    bundleId?: string;
    recipientNetwork: string;
    isFastDelivery: boolean;
    agentId?: string;
    paymentMethod?: string;
}) {
    let basePrice = 0;
    let wholesalePrice: number | null = 0;
    let wholesalePriceMissing = false;
    let wholesaleSource: 'explicit_override' | 'formula' | 'missing' = 'missing';
    let bundleName = "";
    let dataAmount = "";
    let category = "";
    let agentProfit = 0;
    let agentPrice = 0;
    let canonicalBundleId: string | null = null;
    let savedPriceSourceId: string | null = null;
    let pricingConflict: AgentPriceConflict | null = null;
    let belowWholesaleRejected = false;

    const allBundles = await getAllBundlesForAuthoritativePricing();
    let directBundleDoc: BundleLike | null = null;
    const requestedBundleId = params.bundleId ? String(params.bundleId).trim() : '';

    if (requestedBundleId) {
        const inCatalog = allBundles.find((d) => String(d?.id || '') === requestedBundleId);
        if (inCatalog) {
            directBundleDoc = inCatalog;
        } else {
            const snap = await getFirestoreDoc('bundles', requestedBundleId);
            if (snap && snap.exists) {
                directBundleDoc = { id: snap.id || requestedBundleId, ...(snap.data() || {}) };
            }
        }
    }

    if (!directBundleDoc && isPcGameIdentifier({ recipientNetwork: params.recipientNetwork, bundleId: requestedBundleId })) {
        const catalogPcGame = getPcGameCatalogItem(requestedBundleId);
        if (catalogPcGame) {
            directBundleDoc = { ...catalogPcGame };
        }
    }

    // Fetch authoritative agent pricing map before running shared resolver
    let agentDetails: any = null;
    if (params.agentId) {
        try {
            let agentSnap = await getFirestoreDoc('agents', params.agentId);
            if (!agentSnap || !agentSnap.exists) {
                agentSnap = await getFirestoreDoc('agent_stores', params.agentId);
            }
            if (agentSnap && agentSnap.exists) {
                agentDetails = agentSnap.data();
            }
        } catch (e) {}
    }

    const pricingResolution = resolveServerBundleAndAgentPricing({
        allBundles,
        directBundleDoc,
        bundleId: requestedBundleId || undefined,
        agentId: params.agentId,
        agentPrices: agentDetails?.prices || null,
    });

    const bundleDoc = pricingResolution.bundleDoc;
    const resolvedNetwork = deriveBundleNetwork(bundleDoc, params.recipientNetwork);

    if (bundleDoc) {
        basePrice = pricingResolution.basePrice;
        wholesalePrice = pricingResolution.wholesalePrice;
        wholesalePriceMissing = pricingResolution.wholesalePriceMissing;
        wholesaleSource = pricingResolution.wholesaleSource;
        canonicalBundleId = pricingResolution.canonicalBundleId;
        savedPriceSourceId = pricingResolution.savedPriceSourceId;
        pricingConflict = pricingResolution.pricingConflict;
        belowWholesaleRejected = pricingResolution.belowWholesaleRejected;
        agentPrice = pricingResolution.agentPrice;
        agentProfit = pricingResolution.agentProfit;
        bundleName = bundleDoc.name || bundleDoc.dataAmount || "";
        dataAmount = bundleDoc.dataAmount || "";
        category = bundleDoc.category || resolvedNetwork;

        if (pricingConflict) {
            console.warn(
                `[Agent Pricing Conflict] agent=${params.agentId || 'unknown'} canonical=${canonicalBundleId} selected=${pricingConflict.selectedSourceId}@${pricingConflict.selectedPrice} reason=${pricingConflict.reason} entries=${JSON.stringify(pricingConflict.conflictingEntries)}`
            );
        }
        if (belowWholesaleRejected && params.agentId) {
            console.warn(
                `[Agent Pricing Guard] Rejected saved price below wholesale floor for agent=${params.agentId} bundle=${canonicalBundleId} source=${savedPriceSourceId}; using wholesale=${wholesalePrice}`
            );
        }
    } else {
        bundleName = requestedBundleId || resolvedNetwork;
        basePrice = 0;
        wholesalePrice = null;
        wholesalePriceMissing = Boolean(requestedBundleId);
    }

    // Apply flat GHS 1.30 charge for Moolre (replacing gateway-specific charges).
    // Paystack and all other gateways keep the exact existing hidden_charges logic unchanged.
    const isMoolre = isMoolrePaymentMethod(params.paymentMethod);
    let hiddenFee = 0;
    if (isMoolre) {
        hiddenFee = MOOLRE_PAYMENT_CHARGE;
    } else {
        try {
            const hcSnap = await getCachedPublicSetting('hidden_charges');
            if (hcSnap && hcSnap.exists) {
                const hc = hcSnap.data();
                const net = resolvedNetwork.toUpperCase();
                if (params.agentId) {
                    if (bundleDoc?.wholesaleHiddenFee != null) {
                        hiddenFee = Number(bundleDoc.wholesaleHiddenFee);
                    } else if (net === 'MTN') hiddenFee = Number(hc.wholesaleMTNCharge) || 0;
                    else if (net === 'TELECEL') hiddenFee = Number(hc.wholesaleTelecelCharge) || 0;
                    else if (net === 'AIRTELTIGO' || net === 'AT') hiddenFee = Number(hc.wholesaleAirtelTigoCharge) || 0;
                    else if (net.includes('GAME')) hiddenFee = Number(hc.wholesaleGameCharge) || 0;
                } else {
                    if (bundleDoc?.retailHiddenFee != null) {
                        hiddenFee = Number(bundleDoc.retailHiddenFee);
                    } else if (net === 'MTN') hiddenFee = Number(hc.retailMTNCharge || hc.mtnCharge || hc.mainStoreMTNCharge) || 0;
                    else if (net === 'TELECEL') hiddenFee = Number(hc.retailTelecelCharge || hc.telecelCharge || hc.mainStoreTelecelCharge) || 0;
                    else if (net === 'AIRTELTIGO' || net === 'AT') hiddenFee = Number(hc.retailAirtelTigoCharge || hc.airteltigoCharge) || 0;
                    else if (net.includes('GAME')) hiddenFee = Number(hc.retailGameCharge || hc.gameCharge || hc.mainStoreGameCharge) || 0;
                }
                if (params.agentId && hc.agentStoreCharge) {
                    hiddenFee += Number(hc.agentStoreCharge) || 0;
                }
            }
        } catch (e) {}
    }

    // Fast Delivery calculation (strictly gated by resolved authoritative network)
    const isAgent = Boolean(params.agentId);
    const fdResult = await verifyFastDeliverySettings({
        requestedFastDelivery: params.isFastDelivery,
        network: resolvedNetwork,
        isAgent: isAgent,
        basePrice: basePrice
    });

    const finalAmount = Math.round((fdResult.finalPrice + hiddenFee) * 100) / 100;

    return {
        bundleDoc,
        canonicalBundleId,
        resolvedNetwork,
        basePrice: fdResult.basePrice,
        fastDelivery: fdResult.isFastDelivery,
        fastDeliveryFee: fdResult.fastDeliveryFee,
        fastDeliveryType: fdResult.fastDeliveryType,
        hiddenFee,
        finalAmount,
        wholesalePrice,
        wholesalePriceMissing,
        wholesaleSource,
        agentPrice,
        agentProfit,
        savedPriceSourceId,
        pricingConflict,
        belowWholesaleRejected,
        agentDetails,
        bundleName,
        dataAmount,
        category
    };
}

// REST Endpoint: Secure Backend Order Creation with Authoritative Pricing
app.post('/api/orders/create', async (req, res) => {
    try {
        const {
            bundleId,
            recipientPhone,
            recipientNetwork,
            paymentMethod = 'paystack',
            fastDelivery = false,
            fcUserId,
            fcUsername,
            referredBy,
            agentId,
            customerEmail: providedEmail,
            customerName: providedName
        } = req.body;

        if (!recipientNetwork && !bundleId) {
            return res.status(400).json({ success: false, error: 'bundleId or recipientNetwork is required' });
        }

        const normalizedPaymentMethod = String(paymentMethod || 'paystack').trim().toLowerCase();
        if (normalizedPaymentMethod === 'paystack' || normalizedPaymentMethod === 'moolre') {
            const availability = await serverPaymentMethodsOps.getSettingsSafe();
            if (!isGatewayAvailable(normalizedPaymentMethod, availability)) {
                return res.status(503).json({
                    success: false,
                    code: 'PAYMENT_GATEWAY_UNAVAILABLE',
                    error: getGatewayUnavailableMessage(normalizedPaymentMethod, availability),
                });
            }
        }

        const pricing = await calculateAuthoritativePrice({
            bundleId,
            recipientNetwork: String(recipientNetwork || ''),
            isFastDelivery: Boolean(fastDelivery),
            agentId,
            paymentMethod: normalizedPaymentMethod
        });

        if (pricing.bundleDoc && pricing.wholesalePriceMissing) {
            return res.status(400).json({
                success: false,
                code: 'WHOLESALE_PRICE_MISSING',
                error: 'Selected bundle is missing a valid wholesale price configuration. Please contact support.',
            });
        }

        if (pricing.bundleDoc && recipientNetwork && hasConflictingBundleNetwork(pricing.bundleDoc, recipientNetwork)) {
            return res.status(400).json({
                success: false,
                code: 'NETWORK_MISMATCH',
                error: 'Selected network does not match the selected bundle. Please close checkout and select another bundle.',
            });
        }

        const authoritativeNetwork = pricing.resolvedNetwork || deriveBundleNetwork(null, recipientNetwork);
        if (!authoritativeNetwork) {
            return res.status(400).json({ success: false, error: 'recipientNetwork is required' });
        }

        const serviceId = determineServiceId({
            recipientNetwork: authoritativeNetwork,
            serviceType: req.body.serviceType,
            bookingCodeId: req.body.bookingCodeId,
            metadata: req.body.metadata,
            bundleName: pricing.bundleName || req.body.bundleName || req.body.bundle,
            bundleId
        });
        const stocked = await isServiceStocked(serviceId);
        if (!stocked) {
            const svcDef = ALL_SERVICES_DEF.find(s => s.id === serviceId);
            return res.status(400).json({
                success: false,
                error: `${svcDef?.name || 'This service'} is temporarily Out of Stock. Please try again later or choose another service.`
            });
        }

        const cleanPhone = (recipientPhone || '').replace(/[^0-9]/g, '').trim();
        const isPcGameOrder = isPcGameIdentifier({
            recipientNetwork: authoritativeNetwork,
            serviceType: req.body.serviceType,
            bundleId,
        });
        const isGame = authoritativeNetwork.includes('FC Mobile') || authoritativeNetwork.includes('PUBG');
        
        if (!isGame && (!cleanPhone || !/^0[0-9]{9}$/.test(cleanPhone))) {
            return res.status(400).json({
                success: false,
                error: 'Phone must start with 0 and be 10 digits total (e.g., 05XXXXXXXX)'
            });
        }

        if (isPcGameOrder) {
            if (!pricing.bundleDoc) {
                return res.status(404).json({
                    success: false,
                    error: 'Selected PC Game could not be found or is unavailable.'
                });
            }
            if (
                pricing.bundleDoc.active === false ||
                pricing.bundleDoc.inStock === false ||
                pricing.bundleDoc.isOutOfStock === true ||
                pricing.bundleDoc.outOfStock === true ||
                pricing.bundleDoc.available === false
            ) {
                return res.status(400).json({
                    success: false,
                    error: 'Selected PC Game is currently unavailable.'
                });
            }
            if (Number(pricing.finalAmount) <= 0) {
                return res.status(400).json({
                    success: false,
                    error: 'Selected PC Game has an invalid price or is unavailable.'
                });
            }
        }

        const authUser = await verifyRequestUser(req);
        const generatedRef = 'DGN_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex').toUpperCase();
        const orderAccessToken = crypto.randomBytes(32).toString('hex');
        const orderId = clientDoc(clientCollection(serverClientDb, 'orders')).id;
        const effectivePaymentRef = normalizedPaymentMethod === 'paystack' ? orderId : generatedRef;

        const customerEmail = (providedEmail && providedEmail.includes('@')) 
            ? providedEmail 
            : (authUser?.email && authUser.email.includes('@') ? authUser.email : (cleanPhone ? `${cleanPhone}@gmail.com` : "customer@gmail.com"));
        const customerName = providedName || (cleanPhone ? `Customer (${cleanPhone})` : "Customer");
        const customerUid = authUser?.uid || (cleanPhone ? `guest_${cleanPhone}` : `guest_${Date.now()}`);
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();

        const orderBundleTitle = isPcGameOrder
            ? (pricing.bundleName || 'PC Game')
            : formatBundleOrderTitle(authoritativeNetwork, pricing.bundleName, pricing.dataAmount);
        const allowsFcDetails = !isPcGameOrder && isFcDetailsProduct({
            network: authoritativeNetwork,
            category: pricing.category,
            bundle: orderBundleTitle,
        });
        const cleanFcUserId = allowsFcDetails && fcUserId ? String(fcUserId).trim().slice(0, 120) : '';
        const cleanFcUsername = allowsFcDetails && fcUsername ? String(fcUsername).trim().slice(0, 120) : '';
        const finalOrderNetwork = isPcGameOrder ? "PC Games" : authoritativeNetwork;

        const serializableOrderData: any = {
            id: orderId,
            reference: orderId,
            paymentReference: effectivePaymentRef,
            orderAccessToken: orderAccessToken,
            email: customerEmail,
            phone: cleanPhone || "",
            network: finalOrderNetwork,
            bundle: orderBundleTitle,
            ...(isPcGameOrder ? { bundleName: orderBundleTitle, category: pricing.category || 'PC Games', serviceType: 'pc_games', customerPhone: cleanPhone || "" } : {}),
            bundleId: pricing.canonicalBundleId || bundleId || "",
            ...(bundleId && pricing.canonicalBundleId && bundleId !== pricing.canonicalBundleId ? { requestedBundleId: String(bundleId) } : {}),
            amount: pricing.finalAmount,
            basePrice: pricing.basePrice,
            hiddenFee: pricing.hiddenFee,
            ...(isMoolrePaymentMethod(normalizedPaymentMethod)
                ? {
                    paymentCharge: MOOLRE_PAYMENT_CHARGE,
                    paymentChargeLabel: MOOLRE_PAYMENT_CHARGE_LABEL,
                }
                : {}),
            finalPrice: pricing.finalAmount,
            fastDelivery: isPcGameOrder ? false : pricing.fastDelivery,
            fastDeliveryFee: isPcGameOrder ? 0 : pricing.fastDeliveryFee,
            ...(!isPcGameOrder && pricing.fastDelivery ? { fastDeliveryType: pricing.fastDeliveryType } : {}),
            status: "pending",
            paymentStatus: "pending",
            paymentMethod: paymentMethod,
            userId: customerUid,
            customerName: customerName,
            verifiedByBackend: false,
            ...(referredBy ? { referredBy: String(referredBy).trim().toUpperCase() } : {}),
            ...(cleanFcUserId ? { fcUserId: cleanFcUserId } : {}),
            ...(cleanFcUsername ? { fcUsername: cleanFcUsername } : {}),
        };

        let serializableAgentOrderData: any = null;

        if (pricing.agentDetails) {
            serializableOrderData.isAgentOrder = true;
            serializableOrderData.agentId = pricing.agentDetails.id || agentId;
            serializableOrderData.agent_id = pricing.agentDetails.id || agentId;
            serializableOrderData.agentName = pricing.agentDetails.agent_name || "Agent";
            serializableOrderData.agent_name = pricing.agentDetails.agent_name || "Agent";
            serializableOrderData.wholesalePrice = pricing.wholesalePrice;
            serializableOrderData.wholesale_price = pricing.wholesalePrice;
            serializableOrderData.agentPrice = pricing.agentPrice;
            serializableOrderData.agent_price = pricing.agentPrice;
            serializableOrderData.profit = pricing.agentProfit;
            serializableOrderData.agent_profit = pricing.agentProfit;
            serializableOrderData.profitAwarded = false;
            serializableOrderData.profit_credited = false;

            serializableAgentOrderData = {
                id: orderId,
                agent_id: pricing.agentDetails.id || agentId,
                customer_details: {
                    name: customerName,
                    email: customerEmail,
                    phone: cleanPhone,
                    network: finalOrderNetwork
                },
                wholesale_price: pricing.wholesalePrice,
                agent_price: pricing.agentPrice,
                profit: pricing.agentProfit,
                fastDelivery: pricing.fastDelivery,
                fastDeliveryFee: pricing.fastDeliveryFee,
                ...(pricing.fastDelivery ? { fastDeliveryType: pricing.fastDeliveryType } : {}),
                basePrice: pricing.basePrice,
                finalPrice: pricing.finalAmount,
                status: "pending",
                paymentStatus: "pending",
                paymentReference: orderId
            };
        }

        const orderData = {
            ...serializableOrderData,
            createdAt: clientServerTimestamp(),
            updatedAt: clientServerTimestamp(),
        };

        recordLocalOrder(orderId, { ...serializableOrderData, createdAt: nowIso, updatedAt: nowIso }, serializableAgentOrderData ? { ...serializableAgentOrderData, created_at: nowIso } : undefined);

        const persistedToFirestore = await setFirestoreDoc('orders', orderId, orderData, false);

        if (serializableAgentOrderData) {
            await setFirestoreDoc('agent_orders', orderId, {
                ...serializableAgentOrderData,
                created_at: clientServerTimestamp(),
            }, false);
        }

        return res.status(200).json({
            success: true,
            orderId,
            orderAccessToken,
            reference: orderId,
            paymentReference: effectivePaymentRef,
            amount: pricing.finalAmount,
            customerEmail,
            customerPhone: cleanPhone,
            network: finalOrderNetwork,
            bundle: serializableOrderData.bundle,
            persistedToFirestore,
            orderDocData: serializableOrderData,
            agentOrderDocData: serializableAgentOrderData,
            ...(pricing.pricingConflict ? { pricingConflict: pricing.pricingConflict } : {}),
        });
    } catch (err: any) {
        console.error('[Create Order Error]:', err.message || err);
        return res.status(400).json({ success: false, error: err.message || 'Failed to create order' });
    }
});

// REST Endpoint: Token-Protected Order Status Retrieval
app.get('/api/orders/status/:orderId', async (req, res) => {
    try {
        const { orderId } = req.params;
        const token = (req.query.token as string) || (req.headers['x-order-token'] as string);
        
        if (!orderId) {
            return res.status(400).json({ success: false, error: 'orderId is required' });
        }

        // Fast path: verified terminal payment already held locally alongside access token (0 Firestore reads)
        const localVerified = localVerifiedPayments.get(orderId);
        const localEntry = findLocalOrderEntry(orderId);
        let rawData: any = null;
        if (
            localVerified?.paymentStatus === 'success' &&
            localVerified?.verifiedByBackend === true &&
            localEntry?.orderData?.orderAccessToken
        ) {
            rawData = localEntry.orderData;
        } else {
            let orderSnap: { exists: boolean; data: () => any; id: string; ref?: any } | null = null;
            try {
                orderSnap = await getCachedOrFetch(
                    `order:status:${orderId}`,
                    ORDER_STATUS_POLL_CACHE_TTL_MS,
                    async () => {
                        const snap = await getFirestoreDoc('orders', orderId);
                        if (!snap) {
                            throw new Error('Order status read unavailable');
                        }
                        return snap;
                    }
                );
            } catch {
                orderSnap = null;
            }
            rawData = (orderSnap && orderSnap.exists) ? orderSnap.data() : localEntry?.orderData;
        }
        if (!rawData) {
            return res.status(404).json({ success: false, error: 'Order not found' });
        }

        const data = getMergedOrderData(orderId, rawData) || rawData;

        // Validate token or admin authentication
        const isAuthorizedByToken = Boolean(token && data.orderAccessToken && token === data.orderAccessToken);
        const isAuthorizedAdmin = !isAuthorizedByToken && (await verifyAdminAuth(req));

        if (!isAuthorizedByToken && !isAuthorizedAdmin) {
            return res.status(403).json({ success: false, error: 'Unauthorized to view this order status' });
        }

        return res.json({
            success: true,
            orderId,
            status: data.status,
            paymentStatus: data.paymentStatus,
            amount: data.amount,
            network: data.network,
            bundle: data.bundle,
            createdAt: data.createdAt,
            updatedAt: data.updatedAt
        });
    } catch (err: any) {
        console.error('[Order Status Error]:', err.message || err);
        return res.status(500).json({ success: false, error: 'Failed to retrieve order status' });
    }
});

// ============================================================================
// HISTORY & SUPPORT INFRASTRUCTURE (Rate Limiting, Sanitization, Validation)
// ============================================================================

const rateLimitBuckets = new Map<string, number[]>();

function checkRateLimit(bucketKey: string, maxRequests: number, windowMs: number): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const existing = rateLimitBuckets.get(bucketKey) || [];
    const recent = existing.filter((ts) => now - ts < windowMs);
    if (recent.length >= maxRequests) {
        const oldest = recent[0] || now;
        const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
        rateLimitBuckets.set(bucketKey, recent);
        return { allowed: false, retryAfterSec };
    }
    recent.push(now);
    rateLimitBuckets.set(bucketKey, recent);
    // Keep map bounded
    if (rateLimitBuckets.size > 5000) {
        for (const [k, list] of rateLimitBuckets.entries()) {
            const active = list.filter((ts) => now - ts < windowMs);
            if (active.length === 0) rateLimitBuckets.delete(k);
        }
    }
    return { allowed: true, retryAfterSec: 0 };
}

function resetRateLimits() {
    rateLimitBuckets.clear();
}

function getClientIpKey(req: express.Request): string {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
        return xff.split(',')[0].trim();
    }
    return req.ip || req.socket?.remoteAddress || 'unknown';
}

function extractTimestampMs(ts: any): number {
    if (!ts) return 0;
    if (typeof ts === 'number') return ts;
    if (ts instanceof Date) return ts.getTime();
    if (typeof ts?.toMillis === 'function') return ts.toMillis();
    if (typeof ts?.seconds === 'number') return ts.seconds * 1000 + Math.floor((ts.nanoseconds || 0) / 1e6);
    if (typeof ts === 'string') {
        const parsed = Date.parse(ts);
        return isNaN(parsed) ? 0 : parsed;
    }
    return 0;
}

function deriveSeparatedOrderStatuses(data: any): {
    paymentStatus: string;
    paymentStatusLabel: string;
    fulfillmentStatus: string;
    fulfillmentStatusLabel: string;
} {
    const rawPay = String(data.paymentStatus || '').toLowerCase().trim();
    const rawStatus = String(data.status || '').toLowerCase().trim();
    const rawFulfill = String(data.fulfillmentStatus || data.adminStatus || '').toLowerCase().trim();

    // 1. Payment Status (never conflates paid with delivered)
    let paymentStatus = 'pending';
    let paymentStatusLabel = 'Pending';

    if (rawPay === 'success' || rawPay === 'paid' || rawPay === 'successful' || rawStatus === 'paid' || rawStatus === 'success') {
        paymentStatus = 'success';
        paymentStatusLabel = 'Paid / Successful';
    } else if (rawPay === 'failed' || rawPay === 'abandoned' || (rawStatus === 'failed' && !rawPay)) {
        paymentStatus = 'failed';
        paymentStatusLabel = 'Failed';
    } else if (rawPay === 'declined' || (rawStatus === 'declined' && !rawPay)) {
        paymentStatus = 'declined';
        paymentStatusLabel = 'Declined';
    } else if (rawPay === 'cancelled' || (rawStatus === 'cancelled' && (!rawPay || rawPay === 'payment_pending' || rawPay === 'pending'))) {
        paymentStatus = 'cancelled';
        paymentStatusLabel = 'Cancelled';
    } else if (rawStatus === 'pending_verification' || rawPay === 'pending_verification') {
        paymentStatus = 'pending_verification';
        paymentStatusLabel = 'Pending Verification';
    } else if (rawStatus === 'unpaid' || rawPay === 'unpaid') {
        paymentStatus = 'unpaid';
        paymentStatusLabel = 'Unpaid';
    }

    // 2. Fulfillment Status (separate from payment; paid alone stays Pending until processed/delivered)
    let fulfillmentStatus = 'pending';
    let fulfillmentStatusLabel = 'Pending';

    if (rawFulfill === 'delivered' || rawFulfill === 'completed' || rawStatus === 'delivered' || rawStatus === 'completed') {
        fulfillmentStatus = 'delivered';
        fulfillmentStatusLabel = 'Delivered';
    } else if (rawFulfill === 'processing' || rawFulfill === 'accepted' || rawStatus === 'processing' || rawStatus === 'accepted') {
        fulfillmentStatus = 'processing';
        fulfillmentStatusLabel = 'Processing';
    } else if (rawFulfill === 'declined' || rawStatus === 'declined') {
        fulfillmentStatus = 'declined';
        fulfillmentStatusLabel = 'Declined';
    } else if (rawFulfill === 'cancelled' || rawFulfill === 'refunded' || rawStatus === 'cancelled') {
        fulfillmentStatus = 'cancelled';
        fulfillmentStatusLabel = rawFulfill === 'refunded' ? 'Refunded' : 'Cancelled';
    } else if (rawFulfill === 'failed' || rawStatus === 'failed') {
        fulfillmentStatus = 'failed';
        fulfillmentStatusLabel = 'Failed';
    } else {
        fulfillmentStatus = 'pending';
        fulfillmentStatusLabel = 'Pending';
    }

    return {
        paymentStatus,
        paymentStatusLabel,
        fulfillmentStatus,
        fulfillmentStatusLabel,
    };
}

function sanitizeOrderForCustomerHistory(id: string, data: any) {
    const createdAtMs = extractTimestampMs(data.createdAt);
    const updatedAtMs = extractTimestampMs(data.updatedAt) || createdAtMs;
    const statuses = deriveSeparatedOrderStatuses(data);
    const phone = String(data.phone || data.recipientPhone || data.customerPhone || '').trim();
    const paymentMethodRaw = String(data.paymentMethod || data.payment_provider || '').trim();

    return {
        id,
        reference: String(data.referenceCode || data.orderId || data.reference || id),
        paymentReference: String(data.paymentReference || data.paystackReference || data.momoRefCode || ''),
        productName: String(data.bundle || data.bundleName || data.productName || data.title || data.network || 'Order'),
        network: String(data.network || data.recipientNetwork || data.category || ''),
        serviceType: String(data.serviceType || data.category || data.type || ''),
        amount: Number(data.amount ?? data.finalPrice ?? data.amountSent ?? data.price ?? 0),
        basePrice: data.basePrice != null ? Number(data.basePrice) : undefined,
        fastDelivery: Boolean(data.fastDelivery),
        fastDeliveryFee: data.fastDeliveryFee != null ? Number(data.fastDeliveryFee) : undefined,
        fastDeliveryType: data.fastDeliveryType || undefined,
        phone,
        status: String(data.status || 'pending'),
        paymentStatus: statuses.paymentStatus,
        paymentStatusLabel: statuses.paymentStatusLabel,
        fulfillmentStatus: statuses.fulfillmentStatus,
        fulfillmentStatusLabel: statuses.fulfillmentStatusLabel,
        paymentMethod: paymentMethodRaw,
        ...(isFcDetailsProduct(data) && data.fcUserId ? { fcUserId: String(data.fcUserId) } : {}),
        ...(isFcDetailsProduct(data) && data.fcUsername ? { fcUsername: String(data.fcUsername) } : {}),
        ...(data.accountIdentifier ? { accountIdentifier: String(data.accountIdentifier) } : {}),
        ...(data.accountIdentifierType ? { accountIdentifierType: String(data.accountIdentifierType) } : {}),
        ...(data.konamiId ? { konamiId: String(data.konamiId) } : {}),
        ...(data.platform ? { platform: String(data.platform) } : {}),
        ...(data.coinAmount != null ? { coinAmount: Number(data.coinAmount) } : {}),
        ...(data.voucherCode ? { voucherCode: String(data.voucherCode) } : {}),
        ...(data.pin ? { pin: String(data.pin) } : {}),
        ...(data.serialNumber || data.serial ? { serialNumber: String(data.serialNumber || data.serial) } : {}),
        ...(data.deliveryNote || data.deliveryNotes ? { deliveryNote: String(data.deliveryNote || data.deliveryNotes) } : {}),
        ...(data.cancellationReason ? { cancellationReason: String(data.cancellationReason) } : {}),
        createdAtMs,
        createdAtIso: createdAtMs > 0 ? new Date(createdAtMs).toISOString() : null,
        updatedAtIso: updatedAtMs > 0 ? new Date(updatedAtMs).toISOString() : null,
    };
}

function rankSanitizedOrder(o: any): number {
    let score = 0;
    if (o.fulfillmentStatus === 'delivered') score += 1000;
    else if (o.fulfillmentStatus === 'processing') score += 700;
    else if (o.paymentStatus === 'success') score += 500;
    else if (o.fulfillmentStatus === 'declined' || o.fulfillmentStatus === 'cancelled' || o.fulfillmentStatus === 'failed') score += 200;
    else score += 100;
    if (o.deliveryNote) score += 20;
    if (o.voucherCode || o.pin) score += 20;
    return score;
}

function dedupeAndSortHistoryOrders(items: any[]) {
    const byId = new Map<string, any>();
    for (const item of items) {
        if (!item?.id) continue;
        const existing = byId.get(item.id);
        if (!existing || rankSanitizedOrder(item) > rankSanitizedOrder(existing)) {
            byId.set(item.id, item);
        }
    }

    const byPaymentRef = new Map<string, any>();
    const results: any[] = [];
    for (const item of byId.values()) {
        const payRef = String(item.paymentReference || '').trim();
        const isUniqueRef = payRef.length >= 12 && !/^\d{9,13}$/.test(payRef);
        if (isUniqueRef) {
            const existing = byPaymentRef.get(payRef);
            if (!existing) {
                byPaymentRef.set(payRef, item);
                results.push(item);
            } else if (rankSanitizedOrder(item) > rankSanitizedOrder(existing)) {
                const idx = results.indexOf(existing);
                if (idx !== -1) results[idx] = item;
                byPaymentRef.set(payRef, item);
            }
        } else {
            results.push(item);
        }
    }

    results.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
    return results;
}

async function queryOrdersByPhoneVariants(canonicalPhone: string): Promise<Array<{ id: string; data: any }>> {
    const variants = getGhanaPhoneVariants(canonicalPhone);
    const collections = ['orders', 'efootballOrders'];
    const phoneFields = ['phone', 'customerPhone', 'recipientPhone'];
    const docs: Array<{ id: string; data: any }> = [];

    for (const col of collections) {
        for (const variant of variants) {
            for (const field of phoneFields) {
                const matched = await serverFirestoreOps.queryAllByField(col, field, variant, 150);
                for (const d of matched) {
                    docs.push({ id: d.id, data: d.data() });
                }
            }
        }
        const guestMatched = await serverFirestoreOps.queryAllByField(col, 'userId', `guest_${canonicalPhone}`, 150);
        for (const d of guestMatched) {
            docs.push({ id: d.id, data: d.data() });
        }
    }

    // Strict ownership verification: only keep docs whose phone strictly matches canonicalPhone
    return docs.filter(({ data }) => {
        const candidatePhones = [data.phone, data.customerPhone, data.recipientPhone];
        return candidatePhones.some((p) => phonesMatch(p, canonicalPhone));
    });
}

// REST Endpoint: Guest Order Tracking by Validated Ghanaian Phone Number
app.post('/api/orders/track-guest', async (req, res) => {
    try {
        const clientIp = getClientIpKey(req);
        const ipLimit = checkRateLimit(`track_guest_ip:${clientIp}`, 25, 5 * 60 * 1000);
        if (!ipLimit.allowed) {
            res.setHeader('Retry-After', String(ipLimit.retryAfterSec));
            return res.status(429).json({
                success: false,
                error: 'Too many order lookup requests. Please wait a few minutes and try again.'
            });
        }

        const rawPhone = req.body?.phone;
        const canonicalPhone = normalizeGhanaPhone(rawPhone);
        if (!canonicalPhone) {
            return res.status(400).json({
                success: false,
                error: 'Please enter a valid Ghanaian phone number (e.g. 0241234567 or +233241234567).'
            });
        }

        const phoneLimit = checkRateLimit(`track_guest_phone:${canonicalPhone}`, 15, 5 * 60 * 1000);
        if (!phoneLimit.allowed) {
            res.setHeader('Retry-After', String(phoneLimit.retryAfterSec));
            return res.status(429).json({
                success: false,
                error: 'Too many lookups for this phone number. Please wait a few minutes before trying again.'
            });
        }

        const matchedDocs = await queryOrdersByPhoneVariants(canonicalPhone);
        for (const entry of localOrderLedger.values()) {
            const d = entry.orderData || {};
            const candidatePhones = [d.phone, d.customerPhone, d.recipientPhone];
            if (candidatePhones.some((p) => phonesMatch(p, canonicalPhone))) {
                matchedDocs.push({ id: entry.id, data: d });
            }
        }
        const sanitized = matchedDocs.map(({ id, data }) => sanitizeOrderForCustomerHistory(id, getMergedOrderData(id, data) || data));
        const orders = dedupeAndSortHistoryOrders(sanitized);

        return res.status(200).json({
            success: true,
            phone: canonicalPhone,
            orders
        });
    } catch (err: any) {
        console.error('[Track Guest Orders Error]:', err.message || err);
        return res.status(500).json({
            success: false,
            error: 'Unable to retrieve order history right now. Please try again shortly.'
        });
    }
});

// REST Endpoint: Authenticated Customer Synchronized Order History
app.get('/api/orders/my-history', async (req, res) => {
    try {
        const authUser = await verifyRequestUser(req);
        if (!authUser) {
            return res.status(401).json({
                success: false,
                error: 'Authentication required to synchronize account orders.'
            });
        }

        const { uid, email: rawEmail, phoneNumber: tokenPhoneRaw } = authUser;
        const verifiedEmailLower = rawEmail.toLowerCase().trim();

        const userSnap = await serverFirestoreOps.getDoc('users', uid);
        const userData = userSnap && userSnap.exists ? userSnap.data() : {};
        const verifiedAccountPhone =
            normalizeGhanaPhone(tokenPhoneRaw) ||
            normalizeGhanaPhone(userData?.phoneNumber) ||
            normalizeGhanaPhone(userData?.phone);

        const rawDocs: Array<{ id: string; data: any }> = [];
        const queryTasks: Array<Promise<void>> = [];

        // 1. Query by authenticated uid across orders & efootballOrders (parallelized)
        for (const col of ['orders', 'efootballOrders']) {
            queryTasks.push(
                serverFirestoreOps.queryAllByField(col, 'userId', uid, 200).then((byUid) => {
                    byUid.forEach((d) => rawDocs.push({ id: d.id, data: d.data() }));
                })
            );
            if (col === 'efootballOrders') {
                queryTasks.push(
                    serverFirestoreOps.queryAllByField(col, 'customerId', uid, 200).then((byCustId) => {
                        byCustId.forEach((d) => rawDocs.push({ id: d.id, data: d.data() }));
                    })
                );
            }
        }

        // 2. Query by verified email across email / customerEmail / userEmail (parallelized)
        if (verifiedEmailLower) {
            const emailVariants = Array.from(new Set([rawEmail.trim(), verifiedEmailLower].filter(Boolean)));
            for (const col of ['orders', 'efootballOrders']) {
                for (const emailVal of emailVariants) {
                    for (const field of ['email', 'customerEmail', 'userEmail']) {
                        queryTasks.push(
                            serverFirestoreOps.queryAllByField(col, field, emailVal, 150).then((matched) => {
                                matched.forEach((d) => rawDocs.push({ id: d.id, data: d.data() }));
                            })
                        );
                    }
                }
            }
        }

        // 3. Query by verified phone linked to this user's own account
        if (verifiedAccountPhone) {
            queryTasks.push(
                queryOrdersByPhoneVariants(verifiedAccountPhone).then((phoneMatched) => {
                    rawDocs.push(...phoneMatched);
                })
            );
        }

        await Promise.all(queryTasks);

        for (const entry of localOrderLedger.values()) {
            rawDocs.push({ id: entry.id, data: entry.orderData });
        }

        // Strict ownership check on every returned document
        const authorizedDocs = rawDocs.filter(({ data }) => {
            if (data.userId === uid || data.customerId === uid) return true;
            if (verifiedEmailLower) {
                const docEmails = [data.email, data.customerEmail, data.userEmail, data.customerDetails?.email]
                    .map((v) => String(v || '').toLowerCase().trim())
                    .filter(Boolean);
                if (docEmails.includes(verifiedEmailLower)) return true;
            }
            if (verifiedAccountPhone) {
                const docPhones = [data.phone, data.customerPhone, data.recipientPhone];
                if (docPhones.some((p) => phonesMatch(p, verifiedAccountPhone))) return true;
            }
            return false;
        });

        const sanitized = authorizedDocs.map(({ id, data }) => sanitizeOrderForCustomerHistory(id, getMergedOrderData(id, data) || data));
        const orders = dedupeAndSortHistoryOrders(sanitized);

        return res.status(200).json({
            success: true,
            orders,
            profilePhone: verifiedAccountPhone || ''
        });
    } catch (err: any) {
        console.error('[My History Sync Error]:', err.message || err);
        return res.status(500).json({
            success: false,
            error: 'Failed to synchronize account order history.'
        });
    }
});

const SUPPORT_CATEGORY_MAP = new Map<string, string>([
    ['payment problem', 'Payment problem'],
    ['order not received', 'Order not received'],
    ['delayed delivery', 'Delayed delivery'],
    ['wrong data bundle or service', 'Wrong data bundle or service'],
    ['incorrect order', 'Incorrect order'],
    ['account problem', 'Account problem'],
    ['other enquiry', 'Other enquiry'],
]);

// REST Endpoint: Submit Support Ticket (Guest & Authenticated Customers)
app.post('/api/support/tickets', async (req, res) => {
    try {
        const clientIp = getClientIpKey(req);
        const ipLimit = checkRateLimit(`support_ticket_ip:${clientIp}`, 12, 10 * 60 * 1000);
        if (!ipLimit.allowed) {
            res.setHeader('Retry-After', String(ipLimit.retryAfterSec));
            return res.status(429).json({
                success: false,
                error: 'Too many support requests submitted recently. Please wait a few minutes and try again.'
            });
        }

        const authUser = await verifyRequestUser(req);
        let profileData: any = {};
        if (authUser) {
            const userSnap = await serverFirestoreOps.getDoc('users', authUser.uid);
            if (userSnap && userSnap.exists) {
                profileData = userSnap.data() || {};
            }
        }

        const rawCategory = String(req.body?.category || '').trim().toLowerCase();
        const canonicalCategory = SUPPORT_CATEGORY_MAP.get(rawCategory);
        if (!canonicalCategory) {
            return res.status(400).json({
                success: false,
                field: 'category',
                error: 'Please select a valid complaint category.'
            });
        }

        // Compulsory Ghanaian Phone Number (from submission or verified account phone)
        const submittedPhone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
        const accountPhone = authUser
            ? (normalizeGhanaPhone(authUser.phoneNumber) || normalizeGhanaPhone(profileData.phoneNumber) || normalizeGhanaPhone(profileData.phone) || '')
            : '';
        const candidatePhone = submittedPhone || accountPhone;
        const canonicalPhone = normalizeGhanaPhone(candidatePhone);

        if (!canonicalPhone) {
            return res.status(400).json({
                success: false,
                field: 'phone',
                error: 'A valid Ghanaian phone number (matching your purchase number) is required.'
            });
        }

        // Email stored separately in its own field (NEVER merged or defaulted with phone)
        const submittedEmail = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
        const cleanEmail = submittedEmail || (authUser?.email ? authUser.email.trim() : '');
        if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
            return res.status(400).json({
                success: false,
                field: 'email',
                error: 'Please enter a valid email address or leave it blank.'
            });
        }

        const cleanMessage = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
        if (cleanMessage.length < 10) {
            return res.status(400).json({
                success: false,
                field: 'message',
                error: 'Please describe your issue in at least 10 characters.'
            });
        }
        if (cleanMessage.length > 2000) {
            return res.status(400).json({
                success: false,
                field: 'message',
                error: 'Message is too long (maximum 2000 characters).'
            });
        }

        const cleanOrderRef = typeof req.body?.orderRef === 'string' ? req.body.orderRef.trim().slice(0, 80) : '';
        const cleanCustomerName = typeof req.body?.customerName === 'string'
            ? req.body.customerName.trim().slice(0, 80)
            : (profileData.fullName || profileData.displayName || (authUser ? 'Registered Customer' : `Guest (${canonicalPhone})`));

        const rawIdempKey = typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey.trim().slice(0, 100) : '';
        const deterministicId = rawIdempKey
            ? `tkt_${crypto.createHash('sha256').update(rawIdempKey).digest('hex').slice(0, 20)}`
            : serverFirestoreOps.generateDocId('complaints');

        if (rawIdempKey) {
            const existingById = await serverFirestoreOps.getDoc('complaints', deterministicId);
            const existingByField = existingById && existingById.exists
                ? existingById
                : await serverFirestoreOps.queryByField('complaints', 'idempotencyKey', rawIdempKey);
            if (existingByField && existingByField.exists) {
                const exData = existingByField.data();
                return res.status(200).json({
                    success: true,
                    deduplicated: true,
                    ticketId: existingByField.id,
                    ticketRef: exData.ticketRef || existingByField.id,
                    ticket: {
                        id: existingByField.id,
                        ticketRef: exData.ticketRef || existingByField.id,
                        category: exData.category,
                        phone: exData.phone,
                        email: exData.email || '',
                        orderRef: exData.orderRef || '',
                        status: exData.status || 'open',
                    }
                });
            }
        }

        const ticketRef = rawIdempKey
            ? `TKT-${crypto.createHash('sha256').update(rawIdempKey).digest('hex').slice(0, 6).toUpperCase()}`
            : `TKT-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

        const subjectLine = `[${canonicalCategory}]${cleanOrderRef ? ` (${cleanOrderRef})` : ''}`;

        const complaintDoc: any = {
            id: deterministicId,
            ticketRef,
            userId: authUser ? authUser.uid : `guest_${canonicalPhone}`,
            isGuest: !authUser,
            userName: cleanCustomerName,
            phone: canonicalPhone,
            userPhone: canonicalPhone,
            email: cleanEmail,
            userEmail: cleanEmail,
            category: canonicalCategory,
            subject: subjectLine,
            orderRef: cleanOrderRef,
            orderId: cleanOrderRef,
            message: cleanMessage,
            status: 'open',
            ...(rawIdempKey ? { idempotencyKey: rawIdempKey } : {}),
            createdAt: clientServerTimestamp(),
            updatedAt: clientServerTimestamp(),
        };

        const saved = await serverFirestoreOps.setDoc('complaints', deterministicId, complaintDoc, false);
        if (!saved) {
            return res.status(500).json({
                success: false,
                error: 'Could not save your support ticket right now. Please try again.'
            });
        }

        return res.status(201).json({
            success: true,
            ticketId: deterministicId,
            ticketRef,
            ticket: {
                id: deterministicId,
                ticketRef,
                category: canonicalCategory,
                phone: canonicalPhone,
                email: cleanEmail,
                orderRef: cleanOrderRef,
                message: cleanMessage,
                status: 'open',
                isGuest: !authUser,
                createdAtIso: new Date().toISOString()
            }
        });
    } catch (err: any) {
        console.error('[Support Ticket Error]:', err.message || err);
        return res.status(500).json({
            success: false,
            error: 'An unexpected error occurred while submitting your support ticket.'
        });
    }
});

// REST Endpoint: Admin Support Tickets List (Strict Admin Authorization)
app.get('/api/admin/support/tickets', async (req, res) => {
    try {
        const authUser = await verifyRequestUser(req);
        if (!authUser) {
            return res.status(401).json({ success: false, error: 'Authentication required' });
        }
        if (!isAuthorizedAdminUser(authUser)) {
            return res.status(403).json({ success: false, error: 'Admin authorization required' });
        }

        const docs = await serverFirestoreOps.listCollection('complaints', 300);
        const tickets = docs
            .map((d) => {
                const data = d.data();
                const createdAtMs = extractTimestampMs(data.createdAt);
                return {
                    id: d.id,
                    ticketRef: data.ticketRef || `TKT-${d.id.slice(-6).toUpperCase()}`,
                    phone: data.phone || data.userPhone || '',
                    email: data.email || data.userEmail || '',
                    userName: data.userName || 'Customer',
                    userId: data.userId || '',
                    isGuest: Boolean(data.isGuest),
                    category: data.category || 'General Support',
                    subject: data.subject || '',
                    orderRef: data.orderRef || data.orderId || '',
                    message: data.message || '',
                    status: data.status || 'open',
                    adminReply: data.adminReply || '',
                    createdAtMs,
                    createdAtIso: createdAtMs > 0 ? new Date(createdAtMs).toISOString() : null
                };
            })
            .sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));

        return res.status(200).json({ success: true, tickets });
    } catch (err: any) {
        console.error('[Admin Support List Error]:', err.message || err);
        return res.status(500).json({ success: false, error: 'Failed to retrieve support tickets' });
    }
});

// REST Endpoint: Admin Update Support Ticket Status (Strict Admin Authorization)
app.patch('/api/admin/support/tickets/:ticketId', async (req, res) => {
    try {
        const authUser = await verifyRequestUser(req);
        if (!authUser) {
            return res.status(401).json({ success: false, error: 'Authentication required' });
        }
        if (!isAuthorizedAdminUser(authUser)) {
            return res.status(403).json({ success: false, error: 'Admin authorization required' });
        }

        const { ticketId } = req.params;
        const status = String(req.body?.status || '').toLowerCase().trim();
        if (!['open', 'in_progress', 'resolved'].includes(status)) {
            return res.status(400).json({ success: false, error: 'Invalid ticket status' });
        }

        const existing = await serverFirestoreOps.getDoc('complaints', ticketId);
        if (!existing || !existing.exists) {
            return res.status(404).json({ success: false, error: 'Support ticket not found' });
        }

        const updates: any = {
            status,
            updatedAt: clientServerTimestamp(),
            ...(status === 'resolved' ? { resolvedAt: clientServerTimestamp(), resolvedBy: authUser.email } : {})
        };
        if (typeof req.body?.adminReply === 'string') {
            updates.adminReply = req.body.adminReply.trim().slice(0, 1000);
        }

        const ok = await serverFirestoreOps.updateDoc('complaints', ticketId, updates);
        if (!ok) {
            return res.status(500).json({ success: false, error: 'Failed to update support ticket' });
        }

        return res.status(200).json({
            success: true,
            id: ticketId,
            status
        });
    } catch (err: any) {
        console.error('[Admin Support Update Error]:', err.message || err);
        return res.status(500).json({ success: false, error: 'Failed to update support ticket' });
    }
});

function parseFirestoreRestValue(val: any): any {
    if (!val || typeof val !== 'object') return undefined;
    if ('stringValue' in val) return val.stringValue;
    if ('integerValue' in val) return Number(val.integerValue);
    if ('doubleValue' in val) return Number(val.doubleValue);
    if ('booleanValue' in val) return Boolean(val.booleanValue);
    if ('nullValue' in val) return null;
    if ('timestampValue' in val) return val.timestampValue;
    if ('mapValue' in val) {
        const out: Record<string, any> = {};
        const fields = val.mapValue?.fields || {};
        for (const k of Object.keys(fields)) {
            out[k] = parseFirestoreRestValue(fields[k]);
        }
        return out;
    }
    if ('arrayValue' in val) {
        const vals = val.arrayValue?.values || [];
        return vals.map((v: any) => parseFirestoreRestValue(v));
    }
    return undefined;
}

function parseFirestoreRestDocument(docObj: any): { id: string; data: Record<string, any> } | null {
    if (!docObj || !docObj.name || !docObj.fields) return null;
    const parts = String(docObj.name).split('/');
    const id = parts[parts.length - 1] || '';
    const data: Record<string, any> = {};
    for (const k of Object.keys(docObj.fields)) {
        data[k] = parseFirestoreRestValue(docObj.fields[k]);
    }
    return { id, data };
}

async function lookupAgentStoreWithUserToken(
    idToken: string,
    slugCandidates: string[],
    authUser: { uid: string; email: string; emailVerified?: boolean }
): Promise<{ id: string; agent_name: string; agent_slug: string; prices: Record<string, any> } | null> {
    const projectId = fbClientConfig.projectId;
    const databaseId = fbClientConfig.firestoreDatabaseId || '(default)';
    const baseDocsUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents`;

    // 1. Check the signed-in user's own /agents/{uid} document first
    try {
        const ownResp = await axios.get(`${baseDocsUrl}/agents/${encodeURIComponent(authUser.uid)}`, {
            headers: { Authorization: `Bearer ${idToken}` },
            timeout: 8000,
            validateStatus: () => true,
        });
        if (ownResp.status === 200 && ownResp.data?.fields) {
            const parsed = parseFirestoreRestDocument(ownResp.data);
            if (parsed) {
                const rawSlug = String(parsed.data.agent_slug || '').trim();
                if (slugCandidates.includes(rawSlug.toLowerCase()) || slugCandidates.includes(rawSlug)) {
                    return {
                        id: parsed.id || authUser.uid,
                        agent_name: String(parsed.data.agent_name || 'Agent'),
                        agent_slug: rawSlug,
                        prices: parsed.data.prices || {},
                    };
                }
            }
        }
    } catch {}

    // 2. If caller is an Admin, run a Firestore REST query against /agents
    const isAdminCaller = isAuthorizedAdminUser(authUser);
    if (isAdminCaller) {
        for (const candidate of slugCandidates) {
            try {
                const queryResp = await axios.post(
                    `${baseDocsUrl}:runQuery`,
                    {
                        structuredQuery: {
                            from: [{ collectionId: 'agents' }],
                            where: {
                                fieldFilter: {
                                    field: { fieldPath: 'agent_slug' },
                                    op: 'EQUAL',
                                    value: { stringValue: candidate },
                                },
                            },
                            limit: 1,
                        },
                    },
                    {
                        headers: { Authorization: `Bearer ${idToken}` },
                        timeout: 8000,
                        validateStatus: () => true,
                    }
                );
                if (queryResp.status === 200 && Array.isArray(queryResp.data)) {
                    for (const row of queryResp.data) {
                        if (row?.document) {
                            const parsed = parseFirestoreRestDocument(row.document);
                            if (parsed) {
                                return {
                                    id: parsed.id,
                                    agent_name: String(parsed.data.agent_name || 'Agent'),
                                    agent_slug: String(parsed.data.agent_slug || candidate),
                                    prices: parsed.data.prices || {},
                                };
                            }
                        }
                    }
                }
            } catch {}
        }
    }

    return null;
}

// REST Endpoint: Sanitized Public Agent Storefront Lookup
app.get('/api/agent-store/:slug', async (req, res) => {
    try {
        const rawSlug = String(req.params.slug || '').trim();
        if (!rawSlug) {
            return res.status(400).json({ success: false, error: 'slug is required' });
        }

        const normalizedSlug = rawSlug.toLowerCase();
        const slugCandidates = Array.from(new Set([normalizedSlug, rawSlug].filter(Boolean)));
        const cacheKey = `agent_store:${normalizedSlug}`;

        const cachedPublic = await getCachedOrFetch(cacheKey, AGENT_STORE_SLUG_CACHE_TTL_MS, async () => {
            let found: { id: string; agent_name: string; agent_slug: string; prices: Record<string, any> } | null = null;
            let succeeded = false;

            // 1. If Firebase Admin Service Account is configured (e.g., production), query lowercase slug first
            //    and only check the raw-case slug if distinct and lowercase returned no match (halves reads on miss).
            if (admin.apps.length > 0 && process.env.FIREBASE_SERVICE_ACCOUNT) {
                try {
                    const { getFirestore: getAdminFirestore } = await import('firebase-admin/firestore');
                    const adminDb = fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                        ? getAdminFirestore(admin.app(), fbClientConfig.firestoreDatabaseId)
                        : getAdminFirestore(admin.app());
                    for (const candidate of slugCandidates) {
                        const snap = await adminDb.collection('agents').where('agent_slug', '==', candidate).limit(1).get();
                        if (!snap.empty) {
                            const docSnap = snap.docs[0];
                            const docData = docSnap.data() || {};
                            found = {
                                id: docSnap.id,
                                agent_name: String(docData.agent_name || 'Agent'),
                                agent_slug: String(docData.agent_slug || candidate),
                                prices: docData.prices || {},
                            };
                            break;
                        }
                    }
                    succeeded = true;
                } catch (adminErr: any) {
                    if (isServerFirestoreQuotaError(adminErr)) recordUnifiedServerQuotaExceeded();
                    console.warn('[Agent Store] Admin SDK fallback notice:', adminErr?.message || adminErr);
                }
            }

            // 2. Query sanitized public /agent_stores collection (lowercase first, raw only if needed)
            if (!found) {
                try {
                    const storeCol = clientCollection(serverClientDb, 'agent_stores');
                    for (const candidate of slugCandidates) {
                        const snap = await clientGetDocs(
                            clientQuery(storeCol, clientWhere('agent_slug', '==', candidate), clientLimit(1))
                        );
                        if (!snap.empty) {
                            const docSnap = snap.docs[0];
                            const docData = docSnap.data() || {};
                            found = {
                                id: docData.id || docSnap.id,
                                agent_name: String(docData.agent_name || 'Agent'),
                                agent_slug: String(docData.agent_slug || candidate),
                                prices: docData.prices || {},
                            };
                            break;
                        }
                    }
                    succeeded = true;
                } catch (storeErr: any) {
                    if (isServerFirestoreQuotaError(storeErr)) recordUnifiedServerQuotaExceeded();
                    console.warn('[Agent Store] public agent_stores query notice:', storeErr?.message || storeErr);
                }
            }

            return { found, succeeded };
        });

        let foundAgent = cachedPublic.found;
        let querySucceeded = cachedPublic.succeeded;

        // 3. Authenticated caller fallback (handles existing agents visiting before /agent_stores backfill)
        if (!foundAgent) {
            const authHeader = req.headers['authorization'];
            const idToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
            if (idToken) {
                const authUser = await verifyRequestUser(req);
                if (authUser) {
                    foundAgent = await lookupAgentStoreWithUserToken(idToken, slugCandidates, authUser);
                    if (foundAgent) {
                        querySucceeded = true;
                        serverReadCache.set(cacheKey, {
                            value: { found: foundAgent, succeeded: true },
                            expiresAt: Date.now() + 30_000,
                        });
                    }
                }
            }
        }

        if (foundAgent) {
            return res.json({
                success: true,
                agent: {
                    id: foundAgent.id,
                    agent_name: foundAgent.agent_name,
                    agent_slug: foundAgent.agent_slug,
                    prices: foundAgent.prices || {},
                },
            });
        }

        if (querySucceeded) {
            return res.status(404).json({ success: false, error: 'Agent storefront not found' });
        }

        return res.status(500).json({ success: false, error: 'Failed to fetch agent store' });
    } catch (err: any) {
        console.error('[Agent Store Error]:', err.message || err);
        return res.status(500).json({ success: false, error: 'Failed to fetch agent store' });
    }
});

const ALL_SERVICES_DEF = [
    { id: 'mtn', name: 'MTN Data', description: 'MTN data bundles & topups' },
    { id: 'airteltigo', name: 'AirtelTigo (AT)', description: 'AirtelTigo / AT data bundles' },
    { id: 'telecel', name: 'Telecel', description: 'Telecel data bundles & topups' },
    { id: 'checkers', name: 'Checkers', description: 'Results checker pins (WAEC, BECE, NOVDEC)' },
    { id: 'booking_codes', name: 'Booking Codes', description: 'VIP betting booking codes' },
    { id: 'game_coins', name: 'Game Coins', description: 'FC Mobile points & mobile game currency' },
    { id: 'pc_games', name: 'PC Games', description: 'PC games digital downloads & setups' },
];

async function isServiceStocked(serviceId: string | null): Promise<boolean> {
    if (!serviceId) return true;
    try {
        const docSnap = await serverFirestoreOps.getDoc('service_status', serviceId);
        if (docSnap && docSnap.exists) {
            const data = docSnap.data();
            if (data?.status === 'out_of_stock') {
                return false;
            }
            if (data?.status === 'in_stock') {
                return true;
            }
        }
        if (serviceId === 'checkers') {
            const rcSnap = await serverFirestoreOps.getDoc('settings', 'results_checker');
            if (rcSnap && rcSnap.exists) {
                const rcData = rcSnap.data() || {};
                if (rcData.inStock === false || rcData.isOutOfStock === true || rcData.outOfStock === true) {
                    return false;
                }
            }
        }
    } catch (e) {}
    return true;
}

function determineServiceId(payload: {
    recipientNetwork?: string;
    network?: string;
    serviceType?: string;
    bookingCodeId?: string;
    efootballProductId?: string;
    metadata?: any;
    bundleName?: string;
    bundleId?: string;
}): string | null {
    const net = String(payload.recipientNetwork || payload.network || '').trim().toLowerCase();
    const sType = String(payload.serviceType || '').trim().toLowerCase();
    const metaService = String(payload.metadata?.service || payload.metadata?.serviceType || '').trim().toLowerCase();
    const bName = String(payload.bundleName || payload.bundleId || '').trim().toLowerCase();

    if (
        sType === 'airtime' ||
        metaService === 'airtime' ||
        net === 'airtime' ||
        net === 'system' ||
        sType === 'agent_unlock' ||
        sType === 'free_data' ||
        net === 'free_data' ||
        bName.includes('agent access unlock') ||
        net === 'premium apps' ||
        net.includes('premium app') ||
        bName.includes('premium app') ||
        net === 'playstation' ||
        net.includes('playstation')
    ) {
        return null;
    }

    if (
        payload.bookingCodeId ||
        sType === 'booking_code' ||
        sType === 'booking_codes' ||
        net.includes('booking') ||
        metaService === 'booking_code' ||
        metaService === 'booking_codes' ||
        bName.includes('booking')
    ) {
        return 'booking_codes';
    }
    if (
        payload.efootballProductId ||
        sType === 'efootball' ||
        sType === 'game_coins' ||
        metaService === 'efootball' ||
        metaService === 'game_coins' ||
        net.includes('game coin') ||
        net.includes('fc mobile') ||
        net.includes('pubg') ||
        net.includes('efootball') ||
        bName.includes('fc points') ||
        bName.includes('fc silver') ||
        bName.includes('pubg') ||
        bName.includes('efootball')
    ) {
        return 'game_coins';
    }
    if (
        sType === 'results_checker' ||
        sType === 'checkers' ||
        net.includes('checker') ||
        metaService === 'checker' ||
        metaService === 'results_checker' ||
        metaService === 'checkers' ||
        bName.includes('checker') ||
        bName.includes('waec') ||
        bName.includes('wassce') ||
        bName.includes('bece') ||
        bName.includes('novdec')
    ) {
        return 'checkers';
    }
    if (
        sType === 'pc_games' ||
        net === 'pc games' ||
        net.includes('pc game') ||
        metaService === 'pc_games' ||
        bName.includes('pc game') ||
        bName.includes('fc 26') ||
        bName === 'fc_26_pc_game'
    ) {
        return 'pc_games';
    }
    if (net === 'telecel' || net === 'vodafone' || /\b(telecel|vodafone)\b/.test(net)) {
        return 'telecel';
    }
    if (
        net === 'airteltigo' ||
        net === 'at' ||
        net === 'at (airteltigo)' ||
        /\b(airteltigo|airtel|tigo|at)\b/.test(net)
    ) {
        return 'airteltigo';
    }
    if (net === 'mtn' || net === 'mtn data' || /\bmtn\b/.test(net)) {
        return 'mtn';
    }
    return null;
}

// Mount dedicated production Moolre payment gateway module (isolated from Paystack)
configureMoolreFirebaseTarget({
    projectId: fbClientConfig.projectId,
    firestoreDatabaseId: fbClientConfig.firestoreDatabaseId,
});
configureMoolreLedgerHooks({
    recordLocalOrder,
    recordVerifiedPayment,
    determineServiceId,
});
app.use(
    '/api/payments/moolre',
    createMoolreRouter({
        verifyRequestUser,
        checkRateLimit,
        getClientIpKey,
        adminEmails: ADMIN_EMAILS_LIST,
    })
);

let lastKnownServiceStatusMap: Record<string, any> | null = null;

function buildDefaultServiceStatusMap(): Record<string, any> {
    const fallback: Record<string, any> = {};
    for (const s of ALL_SERVICES_DEF) {
        fallback[s.id] = { serviceId: s.id, serviceName: s.name, status: 'in_stock', updatedAt: null };
    }
    return fallback;
}

async function fetchServiceStatusMapUncached(): Promise<Record<string, any>> {
    const docs = await serverFirestoreOps.listCollection('service_status', 50);
    const statusMap: Record<string, any> = buildDefaultServiceStatusMap();
    for (const d of docs) {
        const data = d.data();
        const sid = data.serviceId || d.id;
        if (statusMap[sid]) {
            statusMap[sid] = {
                serviceId: sid,
                serviceName: data.serviceName || statusMap[sid].serviceName,
                status: data.status === 'out_of_stock' ? 'out_of_stock' : 'in_stock',
                updatedAt: data.updatedAt || null
            };
        }
    }
    lastKnownServiceStatusMap = statusMap;
    return statusMap;
}

// GET /api/service-status
app.get('/api/service-status', async (_req, res) => {
    try {
        const statusMap = await getCachedOrFetch('service_status', SERVICE_STATUS_CACHE_TTL_MS, fetchServiceStatusMapUncached);
        return res.json({ success: true, statuses: statusMap });
    } catch (err: any) {
        const msg = err?.message || String(err);
        console.warn('[Service Status Get Notice]:', msg);
        const isQuota = msg.toLowerCase().includes('quota') || msg.toLowerCase().includes('resource_exhausted') || msg.toLowerCase().includes('429');
        const fallback = lastKnownServiceStatusMap || buildDefaultServiceStatusMap();
        return res.json({
            success: true,
            statuses: fallback,
            stale: true,
            ...(isQuota ? { quotaExceeded: true } : {}),
        });
    }
});

// Unified non-PII public bootstrap endpoint (server-cached + parallelized)
const PUBLIC_BOOTSTRAP_SETTING_DOCS = [
    'announcement',
    'results_checker',
    'free_data',
    'referral_promo',
    'agent_store',
    'hidden_charges',
    'fast_delivery',
    'airtime',
    'branding',
    'efootball_cover',
] as const;

const SERVER_BASELINE_FALLBACK_BUNDLES = [
    ...BASELINE_MTN_BUNDLES,
    ...BASELINE_TELECEL_BUNDLES,
    ...BASELINE_AIRTELTIGO_BUNDLES,
].map((b) => ({
    id: b.id,
    name: `${b.network} ${b.dataAmount}`,
    network: b.network,
    category: b.network,
    dataAmount: b.dataAmount,
    price: b.price,
    active: b.active,
}));

app.get('/api/public/bootstrap', async (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=15, stale-while-revalidate=45');
    try {
        const payload = await getCachedOrFetch(
            'public:bootstrap',
            PUBLIC_BOOTSTRAP_CACHE_TTL_MS,
            async () => {
                const [bundlesResult, serviceStatusResult, ...settingSnaps] = await Promise.all([
                    getLiveBundlesForSeo(),
                    getCachedOrFetch('service_status', SERVICE_STATUS_CACHE_TTL_MS, fetchServiceStatusMapUncached),
                    ...PUBLIC_BOOTSTRAP_SETTING_DOCS.map((id) => getCachedPublicSetting(id)),
                ]);

                const settings: Record<string, any> = {};
                PUBLIC_BOOTSTRAP_SETTING_DOCS.forEach((id, idx) => {
                    const snap = settingSnaps[idx];
                    if (snap) {
                        settings[id] = snap.exists ? snap.data() : null;
                    }
                });

                return {
                    bundles: Array.isArray(bundlesResult) && bundlesResult.length > 0 ? bundlesResult : SERVER_BASELINE_FALLBACK_BUNDLES,
                    serviceStatus: serviceStatusResult,
                    settings,
                };
            },
            () => ({
                bundles: SERVER_BASELINE_FALLBACK_BUNDLES,
                serviceStatus: ALL_SERVICES_DEF.reduce((acc: Record<string, any>, s) => {
                    acc[s.id] = { serviceId: s.id, serviceName: s.name, status: 'in_stock' };
                    return acc;
                }, {}),
                settings: {},
            })
        );
        return res.json({ success: true, ...payload });
    } catch (err: any) {
        console.warn('[Public Bootstrap Notice]:', err?.message || err);
        return res.json({
            success: true,
            bundles: SERVER_BASELINE_FALLBACK_BUNDLES,
            settings: {},
            fallback: true,
        });
    }
});

// Admin cache invalidation endpoint after catalog/settings updates
app.post('/api/admin/cache/invalidate', async (req, res) => {
    try {
        const authUser = await verifyRequestUser(req);
        if (!authUser) {
            return res.status(401).json({ success: false, error: 'Authentication required' });
        }
        if (!isAuthorizedAdminUser(authUser)) {
            return res.status(403).json({ success: false, error: 'Admin authorization required' });
        }
        const scope = String(req.body?.scope || 'all');
        if (scope === 'bundles') {
            invalidateServerReadCache('bundles:all');
            invalidateServerReadCache('public:bootstrap');
            lastSeoBundleFetch = 0;
        } else if (scope === 'settings') {
            invalidateServerReadCache('settings:');
            invalidateServerReadCache('service_status');
            invalidateServerReadCache('public:bootstrap');
        } else {
            invalidateServerReadCache();
            lastSeoBundleFetch = 0;
        }
        return res.json({ success: true });
    } catch (err: any) {
        return res.status(500).json({ success: false, error: err?.message || 'Cache invalidation failed' });
    }
});

// PATCH /api/admin/service-status/:serviceId
app.patch('/api/admin/service-status/:serviceId', async (req, res) => {
    try {
        const authUser = await verifyRequestUser(req);
        if (!authUser) {
            return res.status(401).json({ success: false, error: 'Authentication required' });
        }
        if (!isAuthorizedAdminUser(authUser)) {
            return res.status(403).json({ success: false, error: 'Admin authorization required' });
        }

        const { serviceId } = req.params;
        const status = String(req.body?.status || '').toLowerCase().trim();
        if (!['in_stock', 'out_of_stock'].includes(status)) {
            return res.status(400).json({ success: false, error: 'Invalid service status value. Must be in_stock or out_of_stock' });
        }

        const foundService = ALL_SERVICES_DEF.find(s => s.id === serviceId);
        if (!foundService) {
            return res.status(404).json({ success: false, error: 'Service ID not found' });
        }

        const record = {
            serviceId,
            serviceName: foundService.name,
            status,
            updatedAt: clientServerTimestamp(),
            updatedBy: authUser.email
        };

        const ok = await serverFirestoreOps.setDoc('service_status', serviceId, record, true);
        if (!ok) {
            return res.status(500).json({ success: false, error: 'Failed to update service status in database' });
        }

        invalidateServerReadCache('service_status');
        invalidateServerReadCache('public:bootstrap');

        return res.json({ success: true, serviceId, status });
    } catch (err: any) {
        console.error('[Admin Service Status Update Error]:', err.message || err);
        return res.status(500).json({ success: false, error: 'Failed to update service status' });
    }
});

// POST /api/admin/sync-payments
// Authenticated Admin endpoint that checks Paystack / verified payment ledger for pending orders
// so the Admin Tracking tab reliably transitions completed orders to SUCCESSFUL ✅
app.post('/api/admin/sync-payments', async (req, res) => {
    try {
        const isAuthorizedAdmin = await verifyAdminAuth(req);
        if (!isAuthorizedAdmin) {
            return res.status(403).json({ success: false, error: 'Admin authorization required' });
        }

        const pendingOrders = Array.isArray(req.body?.pendingOrders) ? req.body.pendingOrders : [];
        const knownOrderIds = new Set<string>(
            Array.isArray(req.body?.knownOrderIds) ? req.body.knownOrderIds.map((v: any) => String(v)) : []
        );

        const verifiedUpdates: any[] = [];
        const reviewUpdates: any[] = [];
        let liveGatewayChecks = 0;
        const MAX_LIVE_CHECKS = 10;

        for (const item of pendingOrders) {
            const orderId = String(item?.id || '').trim();
            if (!orderId) continue;
            const payRef = String(item?.paymentReference || '').trim();
            const itemKeys = [orderId, payRef, String(item?.reference || '').trim()].filter(Boolean);
            // 1. Always reject locally tombstoned or archived orders first (0 Firestore reads).
            if (
                hasLocalOrderTombstone(itemKeys) ||
                isOrderArchivedOrDeleted(localOrderLedger.get(orderId)?.orderData)
            ) {
                continue;
            }
            const cached =
                localVerifiedPayments.get(orderId) ||
                (payRef ? localVerifiedPayments.get(payRef) : null);
            const hasCachedSuccess = Boolean(cached && cached.paymentStatus === 'success');

            // 2. Skip manual MoMo direct and Moolre orders BEFORE durable tombstone reads (they have their own modules).
            const methodLower = String(item?.paymentMethod || '').toLowerCase().trim();
            const providerLower = String(item?.payment_provider || '').toLowerCase().trim();
            if (
                !hasCachedSuccess &&
                (methodLower === 'momo_direct' ||
                    methodLower === 'momo' ||
                    methodLower === 'manual_momo' ||
                    methodLower === 'moolre' ||
                    providerLower === 'moolre')
            ) {
                continue;
            }

            // 3. Skip stale (>48h) uncached orders BEFORE durable tombstone reads.
            const ageMs = item?.createdAtMs ? (Date.now() - Number(item.createdAtMs)) : 0;
            if (!hasCachedSuccess && ageMs > 48 * 60 * 60 * 1000) continue;

            // 4. Durable tri-state tombstone check before returning any verified update or querying Paystack.
            const syncTombState = await isOrderTombstonedDurable(
                itemKeys,
                String(req.headers['authorization'] || '').slice(7).trim()
            );
            if (syncTombState === 'DELETED' || syncTombState === 'UNKNOWN') {
                // DELETED: block resurrection. UNKNOWN: leave pending and retry when Firestore is reachable.
                continue;
            }

            if (hasCachedSuccess && cached) {
                const ledgerStatus = String(localOrderLedger.get(orderId)?.orderData?.status || '').toLowerCase().trim();
                const cachedStatus = String(cached.status || '').toLowerCase().trim();
                const preservedStatus = ACTIVE_FULFILLMENT_STATUSES.has(ledgerStatus)
                    ? localOrderLedger.get(orderId)!.orderData.status
                    : (ACTIVE_FULFILLMENT_STATUSES.has(cachedStatus) ? cached.status : 'paid');
                verifiedUpdates.push({
                    orderId,
                    status: preservedStatus,
                    paymentStatus: 'success',
                    currency: 'GHS',
                    paymentMethod: cached.paymentMethod || 'Paystack',
                    payment_provider: cached.payment_provider || (String(cached.paymentMethod || '').toLowerCase() === 'moolre' ? 'moolre' : 'paystack'),
                    paymentReference: cached.paymentReference || orderId,
                    amountPaid: cached.amountPaid,
                    paymentTimestamp: cached.paymentTimestamp || new Date().toISOString(),
                    verifiedByBackend: true,
                });
                continue;
            }

            // Live Paystack verification for recent pending orders (within 48h)
            if (liveGatewayChecks >= MAX_LIVE_CHECKS) continue;

            liveGatewayChecks++;
            let verifyResult = await verifyPaystackReference(orderId);
            if ((!verifyResult.status || verifyResult.data?.status !== 'success') && payRef && payRef !== orderId) {
                verifyResult = await verifyPaystackReference(payRef);
            }

            const psData = verifyResult?.data;
            const psStatus = String(psData?.status || '').toLowerCase().trim();
            if (verifyResult.status && (psStatus === 'success' || psStatus === 'paid')) {
                const storedOrder = localOrderLedger.get(orderId)?.orderData || item;
                const validation = validatePaystackChargeForOrder(
                    orderId,
                    storedOrder,
                    psData,
                    String(psData?.reference || payRef || orderId)
                );

                if (!validation.ok) {
                    const fail = validation as import('./src/server/paystackAutoConfirm.ts').ChargeValidationFailure;
                    const reviewPayload = {
                        orderId,
                        status: 'requires_review',
                        paymentStatus: 'requires_review',
                        fulfillmentStatus: 'REQUIRES_REVIEW',
                        adminStatus: 'REQUIRES_REVIEW',
                        payment_provider: 'paystack',
                        paymentReference: String(psData?.reference || payRef || orderId),
                        amountPaid: fail.amountPaidGhs,
                        currency: fail.currency,
                        paymentReviewRequired: true,
                        paymentReviewReason: fail.reasonCode,
                        failureReason: fail.reason,
                        verifiedByBackend: false,
                    };
                    recordLocalOrder(orderId, { ...(storedOrder || {}), ...reviewPayload });
                    reviewUpdates.push(reviewPayload);
                    continue;
                }

                const ledgerStatus = String(localOrderLedger.get(orderId)?.orderData?.status || '').toLowerCase().trim();
                const preservedStatus = ACTIVE_FULFILLMENT_STATUSES.has(ledgerStatus)
                    ? localOrderLedger.get(orderId)!.orderData.status
                    : 'paid';

                const updatePayload = {
                    orderId,
                    status: preservedStatus,
                    paymentStatus: 'success',
                    currency: 'GHS',
                    paymentMethod: 'Paystack',
                    payment_provider: 'paystack',
                    paymentReference: validation.paymentReference,
                    paystackReference: validation.paymentReference,
                    verifiedPaymentReference: validation.paymentReference,
                    amountPaid: validation.amountPaidGhs,
                    paymentTimestamp: validation.paymentTimestamp,
                    verifiedByBackend: true,
                };
                recordVerifiedPayment(orderId, updatePayload);
                verifiedUpdates.push(updatePayload);
            }
        }

        // Eliminated missingOrders resurrection mechanism so deleted orders can never be recreated
        // in Firestore by dashboard sync polling.
        return res.json({
            success: true,
            verifiedUpdates,
            reviewUpdates,
            missingOrders: []
        });
    } catch (err: any) {
        console.error('[Admin Sync Payments Error]:', err.message || err);
        return res.status(500).json({ success: false, error: 'Failed to sync pending payments' });
    }
});

// ============================================================================
// AUTHORITATIVE ADMIN ORDER STATUS PERSISTENCE (Database-First + Concurrency Safe)
// ============================================================================
const ALLOWED_ADMIN_ORDER_STATUSES = new Set([
    'pending',
    'processing',
    'accepted',
    'delivered',
    'completed',
    'declined',
    'cancelled',
    'failed',
]);

const ORDER_FULFILLMENT_STATUS_MAP: Record<string, string> = {
    pending: 'AWAITING_FULFILLMENT',
    processing: 'PROCESSING',
    accepted: 'ACCEPTED',
    delivered: 'DELIVERED',
    completed: 'COMPLETED',
    declined: 'DECLINED',
    cancelled: 'CANCELLED',
    failed: 'FAILED',
};

const orderStatusLocks = new Map<string, Promise<void>>();

async function withOrderUpdateLock<T>(orderId: string, fn: () => Promise<T>): Promise<T> {
    const prev = orderStatusLocks.get(orderId) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
        release = resolve;
    });
    const chained = prev.then(() => current, () => current);
    orderStatusLocks.set(orderId, chained);
    try {
        await prev.catch(() => {});
        return await fn();
    } finally {
        release();
        if (orderStatusLocks.get(orderId) === chained) {
            orderStatusLocks.delete(orderId);
        }
    }
}

function encodeFirestoreRestValue(val: any): any {
    if (val === null) return { nullValue: null };
    if (val === undefined) return undefined;
    if (val instanceof Date) return { timestampValue: val.toISOString() };
    if (typeof val === 'object' && val.__firestoreTimestamp) {
        return { timestampValue: String(val.__firestoreTimestamp) };
    }
    if (typeof val === 'string') return { stringValue: val };
    if (typeof val === 'boolean') return { booleanValue: val };
    if (typeof val === 'number') {
        if (!Number.isFinite(val)) return { doubleValue: 0 };
        return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
    }
    if (Array.isArray(val)) {
        return {
            arrayValue: {
                values: val.map((item) => encodeFirestoreRestValue(item)).filter((v) => v !== undefined),
            },
        };
    }
    if (typeof val === 'object') {
        const fields: Record<string, any> = {};
        for (const k of Object.keys(val)) {
            const encoded = encodeFirestoreRestValue(val[k]);
            if (encoded !== undefined) fields[k] = encoded;
        }
        return { mapValue: { fields } };
    }
    return { stringValue: String(val) };
}

function getFirestoreRestBaseUrl() {
    const projectId = fbClientConfig.projectId;
    const databaseId = fbClientConfig.firestoreDatabaseId || '(default)';
    return {
        projectId,
        databaseId,
        baseDocsUrl: `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents`,
        documentPrefix: `projects/${projectId}/databases/${databaseId}/documents`,
    };
}

function hasMatchingAdminServiceAccount(): boolean {
    if (serverAdminServiceAccountValid) return true;
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!raw || !raw.trim()) return false;
    try {
        const parsed = JSON.parse(raw.trim());
        return Boolean(
            parsed &&
            typeof parsed === 'object' &&
            parsed.project_id === fbClientConfig.projectId &&
            typeof parsed.client_email === 'string' &&
            typeof parsed.private_key === 'string'
        );
    } catch {
        return false;
    }
}

function isAdminSdkPermissionError(err: any): boolean {
    const code = err?.code;
    const msg = String(err?.message || '');
    return code === 7 || code === 'permission-denied' || /PERMISSION_DENIED/i.test(msg);
}

function getResolvedAdminApp(): admin.app.App | null {
    if (!hasMatchingAdminServiceAccount()) return null;
    const defaultApp = admin.apps.find((a) => a?.name === '[DEFAULT]');
    if (defaultApp) return defaultApp;
    return admin.apps.find((a) => a?.name === 'dgn-moolre-prod') || null;
}

/**
 * Formats a Firestore Timestamp with exact nanosecond precision (RFC 3339).
 * Prevents JS Date millisecond rounding from producing an updateTime greater
 * than the stored document version during optimistic-concurrency updates.
 */
function formatExactFirestoreTimestamp(ts: { seconds: number; nanoseconds: number }): string {
    const secs = Math.floor(Number(ts.seconds) || 0);
    const nanos = Math.max(0, Math.min(999_999_999, Math.floor(Number(ts.nanoseconds) || 0)));
    const baseIso = new Date(secs * 1000).toISOString();
    return baseIso.replace(/\.000Z$/, `.${String(nanos).padStart(9, '0')}Z`);
}

function parseExactFirestoreTimestamp(
    isoString: string,
    AdminTimestampCtor: any
): any | null {
    const raw = String(isoString || '').trim();
    const match = raw.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/);
    if (match) {
        const secs = Math.floor(new Date(`${match[1]}Z`).getTime() / 1000);
        const nanos = parseInt((match[2] || '').padEnd(9, '0'), 10) || 0;
        return new AdminTimestampCtor(secs, nanos);
    }
    const parsedDate = new Date(raw);
    if (isNaN(parsedDate.getTime())) return null;
    return AdminTimestampCtor.fromDate(parsedDate);
}

async function getAdminFirestoreDoc(
    collectionName: string,
    docId: string,
    idToken: string
): Promise<{ exists: boolean; id: string; data: Record<string, any>; updateTime?: string }> {
    const adminApp = getResolvedAdminApp();
    if (adminApp) {
        try {
            const { getFirestore: getAdminFirestore } = await import('firebase-admin/firestore');
            const adminDb =
                fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                    ? getAdminFirestore(adminApp, fbClientConfig.firestoreDatabaseId)
                    : getAdminFirestore(adminApp);
            const snap = await adminDb.collection(collectionName).doc(docId).get();
            if (!snap.exists) {
                return { exists: false, id: docId, data: {} };
            }
            return {
                exists: true,
                id: snap.id,
                data: snap.data() || {},
                updateTime: snap.updateTime ? formatExactFirestoreTimestamp(snap.updateTime) : undefined,
            };
        } catch (adminErr: any) {
            if (!idToken || !isAdminSdkPermissionError(adminErr)) {
                throw adminErr;
            }
            console.warn(`[Admin Firestore Read] Admin SDK returned PERMISSION_DENIED for ${collectionName}/${docId}; retrying with verified admin ID token.`);
        }
    }

    const { baseDocsUrl } = getFirestoreRestBaseUrl();
    const resp = await axios.get(`${baseDocsUrl}/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`, {
        headers: { Authorization: `Bearer ${idToken}` },
        timeout: 12000,
        validateStatus: () => true,
    });

    if (resp.status === 404) {
        return { exists: false, id: docId, data: {} };
    }
    if (resp.status !== 200 || !resp.data) {
        const errMsg = resp.data?.error?.message || `Firestore read failed with status ${resp.status}`;
        const err: any = new Error(errMsg);
        err.httpStatus = resp.status;
        throw err;
    }
    const parsed = parseFirestoreRestDocument(resp.data);
    return {
        exists: true,
        id: parsed?.id || docId,
        data: parsed?.data || {},
        updateTime: resp.data.updateTime,
    };
}

async function patchAdminFirestoreDoc(
    collectionName: string,
    docId: string,
    updates: Record<string, any>,
    idToken: string,
    expectedUpdateTime?: string
): Promise<{ id: string; data: Record<string, any>; updateTime?: string }> {
    const fieldKeys = Object.keys(updates).filter((k) => updates[k] !== undefined);
    const adminApp = getResolvedAdminApp();
    if (adminApp) {
        try {
            const { getFirestore: getAdminFirestore, Timestamp: AdminTimestamp } = await import('firebase-admin/firestore');
            const adminDb =
                fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                    ? getAdminFirestore(adminApp, fbClientConfig.firestoreDatabaseId)
                    : getAdminFirestore(adminApp);
            const docRef = adminDb.collection(collectionName).doc(docId);
            const payload: Record<string, any> = {};
            for (const k of fieldKeys) {
                const v = updates[k];
                if (v && typeof v === 'object' && v.__firestoreTimestamp) {
                    payload[k] = parseExactFirestoreTimestamp(String(v.__firestoreTimestamp), AdminTimestamp) || AdminTimestamp.fromDate(new Date(String(v.__firestoreTimestamp)));
                } else {
                    payload[k] = v;
                }
            }
            const exactPrecondition = expectedUpdateTime
                ? parseExactFirestoreTimestamp(expectedUpdateTime, AdminTimestamp)
                : null;
            if (exactPrecondition) {
                await docRef.update(payload, { lastUpdateTime: exactPrecondition });
            } else {
                await docRef.update(payload);
            }
            const refreshed = await docRef.get();
            return {
                id: refreshed.id,
                data: refreshed.data() || {},
                updateTime: refreshed.updateTime ? formatExactFirestoreTimestamp(refreshed.updateTime) : undefined,
            };
        } catch (adminErr: any) {
            if (!idToken || !isAdminSdkPermissionError(adminErr)) {
                throw adminErr;
            }
            console.warn(`[Admin Firestore Patch] Admin SDK returned PERMISSION_DENIED for ${collectionName}/${docId}; retrying with verified admin ID token.`);
        }
    }

    const { baseDocsUrl } = getFirestoreRestBaseUrl();
    const params = new URLSearchParams();
    for (const k of fieldKeys) {
        params.append('updateMask.fieldPaths', k);
    }
    if (expectedUpdateTime) {
        params.set('currentDocument.updateTime', expectedUpdateTime);
    } else {
        params.set('currentDocument.exists', 'true');
    }

    const fields: Record<string, any> = {};
    for (const k of fieldKeys) {
        const encoded = encodeFirestoreRestValue(updates[k]);
        if (encoded !== undefined) fields[k] = encoded;
    }

    const url = `${baseDocsUrl}/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}?${params.toString()}`;
    const resp = await axios.patch(
        url,
        { fields },
        {
            headers: {
                Authorization: `Bearer ${idToken}`,
                'Content-Type': 'application/json',
            },
            timeout: 12000,
            validateStatus: () => true,
        }
    );

    if (resp.status !== 200 || !resp.data) {
        const errMsg = resp.data?.error?.message || `Firestore update failed with status ${resp.status}`;
        const err: any = new Error(errMsg);
        err.httpStatus = resp.status;
        err.firestoreStatus = resp.data?.error?.status;
        throw err;
    }

    const parsed = parseFirestoreRestDocument(resp.data);
    return {
        id: parsed?.id || docId,
        data: parsed?.data || {},
        updateTime: resp.data.updateTime,
    };
}

async function upsertAdminFirestoreDoc(
    collectionName: string,
    docId: string,
    updates: Record<string, any>,
    idToken: string
): Promise<{ id: string; data: Record<string, any>; updateTime?: string }> {
    const fieldKeys = Object.keys(updates).filter((k) => updates[k] !== undefined);
    const adminApp = getResolvedAdminApp();
    if (adminApp) {
        try {
            const { getFirestore: getAdminFirestore, Timestamp: AdminTimestamp } = await import('firebase-admin/firestore');
            const adminDb =
                fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                    ? getAdminFirestore(adminApp, fbClientConfig.firestoreDatabaseId)
                    : getAdminFirestore(adminApp);
            const docRef = adminDb.collection(collectionName).doc(docId);
            const payload: Record<string, any> = {};
            for (const k of fieldKeys) {
                const v = updates[k];
                if (v && typeof v === 'object' && v.__firestoreTimestamp) {
                    payload[k] = parseExactFirestoreTimestamp(String(v.__firestoreTimestamp), AdminTimestamp) || AdminTimestamp.fromDate(new Date(String(v.__firestoreTimestamp)));
                } else {
                    payload[k] = v;
                }
            }
            await docRef.set(payload, { merge: true });
            const refreshed = await docRef.get();
            return {
                id: refreshed.id,
                data: refreshed.data() || {},
                updateTime: refreshed.updateTime ? formatExactFirestoreTimestamp(refreshed.updateTime) : undefined,
            };
        } catch (adminErr: any) {
            if (!idToken || !isAdminSdkPermissionError(adminErr)) {
                throw adminErr;
            }
            console.warn(`[Admin Firestore Upsert] Admin SDK returned PERMISSION_DENIED for ${collectionName}/${docId}; retrying with verified admin ID token.`);
        }
    }

    const { baseDocsUrl } = getFirestoreRestBaseUrl();
    const params = new URLSearchParams();
    for (const k of fieldKeys) {
        params.append('updateMask.fieldPaths', k);
    }

    const fields: Record<string, any> = {};
    for (const k of fieldKeys) {
        const encoded = encodeFirestoreRestValue(updates[k]);
        if (encoded !== undefined) fields[k] = encoded;
    }

    const url = `${baseDocsUrl}/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}?${params.toString()}`;
    const resp = await axios.patch(
        url,
        { fields },
        {
            headers: {
                Authorization: `Bearer ${idToken}`,
                'Content-Type': 'application/json',
            },
            timeout: 12000,
            validateStatus: () => true,
        }
    );

    if (resp.status !== 200 || !resp.data) {
        const errMsg = resp.data?.error?.message || `Firestore upsert failed with status ${resp.status}`;
        const err: any = new Error(errMsg);
        err.httpStatus = resp.status;
        err.firestoreStatus = resp.data?.error?.status;
        throw err;
    }

    const parsed = parseFirestoreRestDocument(resp.data);
    return {
        id: parsed?.id || docId,
        data: parsed?.data || {},
        updateTime: resp.data.updateTime,
    };
}

async function deleteAdminFirestoreDoc(
    collectionName: string,
    docId: string,
    idToken: string
): Promise<void> {
    const adminApp = getResolvedAdminApp();
    if (adminApp) {
        try {
            const { getFirestore: getAdminFirestore } = await import('firebase-admin/firestore');
            const adminDb =
                fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                    ? getAdminFirestore(adminApp, fbClientConfig.firestoreDatabaseId)
                    : getAdminFirestore(adminApp);
            await adminDb.collection(collectionName).doc(docId).delete();
            return;
        } catch (adminErr: any) {
            const errCode = Number(adminErr?.code);
            const errMsg = String(adminErr?.message || '');
            if (errCode === 5 || /NOT_FOUND/i.test(errMsg)) {
                return;
            }
            if (!idToken || !isAdminSdkPermissionError(adminErr)) {
                throw adminErr;
            }
            console.warn(`[Admin Firestore Delete] Admin SDK returned PERMISSION_DENIED for ${collectionName}/${docId}; retrying with verified admin ID token.`);
        }
    }

    const { baseDocsUrl } = getFirestoreRestBaseUrl();
    const resp = await axios.delete(
        `${baseDocsUrl}/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`,
        {
            headers: {
                Authorization: `Bearer ${idToken}`,
            },
            timeout: 12000,
            validateStatus: () => true,
        }
    );

    if (resp.status === 200 || resp.status === 204 || resp.status === 404) {
        return;
    }

    const errMsg = resp.data?.error?.message || `Firestore delete failed with status ${resp.status}`;
    const err: any = new Error(errMsg);
    err.httpStatus = resp.status;
    err.firestoreStatus = resp.data?.error?.status;
    throw err;
}

async function findAdminOrderDocByField(
    fieldName: 'id' | 'reference' | 'orderId' | 'paymentReference' | 'paystackReference',
    value: string,
    idToken: string,
    collectionName: 'orders' | 'agent_orders' = 'orders'
): Promise<{ exists: boolean; id: string; data: Record<string, any> } | null> {
    const cleanVal = String(value || '').trim();
    if (!cleanVal) return null;

    const adminApp = getResolvedAdminApp();
    if (adminApp) {
        try {
            const { getFirestore: getAdminFirestore } = await import('firebase-admin/firestore');
            const adminDb =
                fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                    ? getAdminFirestore(adminApp, fbClientConfig.firestoreDatabaseId)
                    : getAdminFirestore(adminApp);
            const snap = await adminDb.collection(collectionName).where(fieldName, '==', cleanVal).limit(1).get();
            if (snap.empty) return null;
            const d = snap.docs[0];
            return { exists: true, id: d.id, data: d.data() || {} };
        } catch (adminErr: any) {
            if (!idToken || !isAdminSdkPermissionError(adminErr)) {
                console.warn(`[Admin Firestore Query] ${collectionName}.${fieldName}=${cleanVal}:`, adminErr?.message || adminErr);
                return null;
            }
        }
    }

    try {
        const { baseDocsUrl } = getFirestoreRestBaseUrl();
        const resp = await axios.post(
            `${baseDocsUrl}:runQuery`,
            {
                structuredQuery: {
                    from: [{ collectionId: collectionName }],
                    where: {
                        fieldFilter: {
                            field: { fieldPath: fieldName },
                            op: 'EQUAL',
                            value: { stringValue: cleanVal },
                        },
                    },
                    limit: 1,
                },
            },
            {
                headers: {
                    Authorization: `Bearer ${idToken}`,
                    'Content-Type': 'application/json',
                },
                timeout: 12000,
                validateStatus: () => true,
            }
        );

        if (resp.status === 200 && Array.isArray(resp.data)) {
            for (const row of resp.data) {
                if (row?.document) {
                    const parsed = parseFirestoreRestDocument(row.document);
                    if (parsed?.id) {
                        return { exists: true, id: parsed.id, data: parsed.data || {} };
                    }
                }
            }
        }
    } catch (restErr: any) {
        console.warn(`[Admin Firestore Query REST] ${collectionName}.${fieldName}=${cleanVal}:`, restErr?.message || restErr);
    }

    return null;
}

function sanitizeFirestoreDocId(raw: string): string {
    return String(raw || '')
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 128) || `doc_${Date.now()}`;
}

async function isOrderTombstonedDurable(
    rawKeys: Array<string | undefined | null>,
    idToken?: string
): Promise<TombstoneLookupState> {
    const cleanKeys = Array.from(new Set(rawKeys.map((k) => String(k || '').trim()).filter(Boolean)));
    if (cleanKeys.length === 0) return 'NOT_DELETED';
    if (hasLocalOrderTombstone(cleanKeys)) {
        serverTombstoneCache.markPositive(cleanKeys);
        return 'DELETED';
    }

    const cached = serverTombstoneCache.lookup(cleanKeys);
    if (cached === true) return 'DELETED';
    if (cached === false) return 'NOT_DELETED';

    // During active quota cooldown, avoid hammering Firestore; local & cached positives already returned DELETED above.
    // Return UNKNOWN (fail-closed) and NEVER cache as negative.
    if (serverFirestoreQuotaGuard.isCoolingDown()) {
        return 'UNKNOWN';
    }

    // Primary: single array-contains-any lookup on tombstoneKeys (1 read).
    // Fallback: single documentId/__name__ IN lookup for legacy tombstones missing tombstoneKeys (max 2 reads total on cold miss, vs 7 previously).
    const lookupKeys = buildTombstoneLookupKeys(cleanKeys, sanitizeFirestoreDocId, 10);
    const safeDocIds = buildSanitizedDocIds(cleanKeys, sanitizeFirestoreDocId, 10);
    let querySucceeded = false;

    const adminApp = getResolvedAdminApp();
    if (adminApp) {
        try {
            const { getFirestore: getAdminFirestore, FieldPath } = await import('firebase-admin/firestore');
            const adminDb =
                fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                    ? getAdminFirestore(adminApp, fbClientConfig.firestoreDatabaseId)
                    : getAdminFirestore(adminApp);
            const tombstonesCol = adminDb.collection('deleted_orders');
            const querySnap = await tombstonesCol
                .where('tombstoneKeys', 'array-contains-any', lookupKeys)
                .limit(1)
                .get();
            if (!querySnap.empty) {
                serverFirestoreQuotaGuard.recordSuccess();
                serverTombstoneCache.markPositive(cleanKeys);
                return 'DELETED';
            }
            if (safeDocIds.length > 0) {
                const legacySnap = await tombstonesCol
                    .where(FieldPath.documentId(), 'in', safeDocIds)
                    .limit(1)
                    .get();
                querySucceeded = true;
                serverFirestoreQuotaGuard.recordSuccess();
                if (!legacySnap.empty) {
                    serverTombstoneCache.markPositive(cleanKeys);
                    return 'DELETED';
                }
                serverTombstoneCache.markNegative(cleanKeys);
                return 'NOT_DELETED';
            }
            querySucceeded = true;
            serverFirestoreQuotaGuard.recordSuccess();
            serverTombstoneCache.markNegative(cleanKeys);
            return 'NOT_DELETED';
        } catch (adminErr: any) {
            if (isServerFirestoreQuotaError(adminErr)) {
                const { cooldownMs, shouldLog } = serverFirestoreQuotaGuard.recordQuotaExceeded();
                if (cooldownMs > 0) {
                    serverQuotaCooldownUntil = Math.max(serverQuotaCooldownUntil, Date.now() + cooldownMs);
                }
                if (shouldLog) {
                    console.warn(
                        `[Deleted Order Tombstone Check] Firestore quota exhausted; backing off for ${Math.round(cooldownMs / 1000)}s.`
                    );
                }
                return 'UNKNOWN';
            }
            if (!idToken || !isAdminSdkPermissionError(adminErr)) {
                console.warn('[Deleted Order Tombstone Check]:', adminErr?.message || adminErr);
            }
        }
    }

    if (idToken && !querySucceeded && !serverFirestoreQuotaGuard.isCoolingDown()) {
        try {
            const { baseDocsUrl, documentPrefix } = getFirestoreRestBaseUrl();
            const restHeaders = {
                Authorization: `Bearer ${idToken}`,
                'Content-Type': 'application/json',
            };
            const resp = await axios.post(
                `${baseDocsUrl}:runQuery`,
                {
                    structuredQuery: {
                        from: [{ collectionId: 'deleted_orders' }],
                        where: {
                            fieldFilter: {
                                field: { fieldPath: 'tombstoneKeys' },
                                op: 'ARRAY_CONTAINS_ANY',
                                value: {
                                    arrayValue: {
                                        values: lookupKeys.map((s) => ({ stringValue: s })),
                                    },
                                },
                            },
                        },
                        limit: 1,
                    },
                },
                {
                    headers: restHeaders,
                    timeout: 8000,
                    validateStatus: () => true,
                }
            );
            if (resp.status === 429) {
                const { cooldownMs, shouldLog } = serverFirestoreQuotaGuard.recordQuotaExceeded();
                if (cooldownMs > 0) {
                    serverQuotaCooldownUntil = Math.max(serverQuotaCooldownUntil, Date.now() + cooldownMs);
                }
                if (shouldLog) {
                    console.warn(
                        `[Deleted Order Tombstone Check] Firestore REST quota exhausted (429); backing off for ${Math.round(cooldownMs / 1000)}s.`
                    );
                }
                return 'UNKNOWN';
            }
            if (resp.status === 200 && Array.isArray(resp.data)) {
                const hit = resp.data.some((row: any) => Boolean(row?.document));
                if (hit) {
                    serverFirestoreQuotaGuard.recordSuccess();
                    serverTombstoneCache.markPositive(cleanKeys);
                    return 'DELETED';
                }
                if (safeDocIds.length > 0 && !serverFirestoreQuotaGuard.isCoolingDown()) {
                    const legacyResp = await axios.post(
                        `${baseDocsUrl}:runQuery`,
                        {
                            structuredQuery: {
                                from: [{ collectionId: 'deleted_orders' }],
                                where: {
                                    fieldFilter: {
                                        field: { fieldPath: '__name__' },
                                        op: 'IN',
                                        value: {
                                            arrayValue: {
                                                values: safeDocIds.map((id) => ({
                                                    referenceValue: `${documentPrefix}/deleted_orders/${id}`,
                                                })),
                                            },
                                        },
                                    },
                                },
                                limit: 1,
                            },
                        },
                        {
                            headers: restHeaders,
                            timeout: 8000,
                            validateStatus: () => true,
                        }
                    );
                    if (legacyResp.status === 429) {
                        const { cooldownMs, shouldLog } = serverFirestoreQuotaGuard.recordQuotaExceeded();
                        if (cooldownMs > 0) {
                            serverQuotaCooldownUntil = Math.max(serverQuotaCooldownUntil, Date.now() + cooldownMs);
                        }
                        if (shouldLog) {
                            console.warn(
                                `[Deleted Order Tombstone Check] Firestore REST legacy lookup quota exhausted (429); backing off for ${Math.round(cooldownMs / 1000)}s.`
                            );
                        }
                        return 'UNKNOWN';
                    }
                    if (legacyResp.status === 200 && Array.isArray(legacyResp.data)) {
                        serverFirestoreQuotaGuard.recordSuccess();
                        const legacyHit = legacyResp.data.some((row: any) => Boolean(row?.document));
                        if (legacyHit) {
                            serverTombstoneCache.markPositive(cleanKeys);
                            return 'DELETED';
                        }
                        serverTombstoneCache.markNegative(cleanKeys);
                        return 'NOT_DELETED';
                    }
                    return 'UNKNOWN';
                }
                if (safeDocIds.length > 0 && serverFirestoreQuotaGuard.isCoolingDown()) {
                    return 'UNKNOWN';
                }
                serverFirestoreQuotaGuard.recordSuccess();
                serverTombstoneCache.markNegative(cleanKeys);
                return 'NOT_DELETED';
            }
            return 'UNKNOWN';
        } catch {
            return 'UNKNOWN';
        }
    }

    return 'UNKNOWN';
}

async function writeDurableDeletedOrderTombstone(
    primaryDocId: string,
    keys: string[],
    entry: OrderAuditEntry,
    idToken: string
): Promise<void> {
    const safeId = sanitizeFirestoreDocId(primaryDocId);
    const cleanKeys = Array.from(new Set([safeId, primaryDocId, ...keys].map((k) => String(k || '').trim()).filter(Boolean))).slice(0, 20);
    serverTombstoneCache.markPositive(cleanKeys);
    const existing = await getAdminFirestoreDoc('deleted_orders', safeId, idToken);
    if (existing.exists) return;

    const payload = {
        id: safeId,
        orderId: String(entry.orderId || primaryDocId).slice(0, 128),
        firestoreDocId: String(entry.firestoreDocId || primaryDocId).slice(0, 128),
        tombstoneKeys: cleanKeys,
        deletedBy: String(entry.actorEmail || '').slice(0, 200),
        deletedByUid: String(entry.actorUid || '').slice(0, 128),
        reason: String(entry.reason || 'admin_deleted').slice(0, 200),
        previousStatus: String(entry.previousStatus || '').slice(0, 64),
        previousPaymentStatus: String(entry.previousPaymentStatus || '').slice(0, 64),
        deletedAt: { __firestoreTimestamp: entry.timestampIso },
        deletedAtIso: String(entry.timestampIso).slice(0, 64),
    };

    const adminApp = getResolvedAdminApp();
    if (adminApp) {
        try {
            const { getFirestore: getAdminFirestore, Timestamp: AdminTimestamp } = await import('firebase-admin/firestore');
            const adminDb =
                fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                    ? getAdminFirestore(adminApp, fbClientConfig.firestoreDatabaseId)
                    : getAdminFirestore(adminApp);
            await adminDb.collection('deleted_orders').doc(safeId).create({
                ...payload,
                deletedAt: parseExactFirestoreTimestamp(entry.timestampIso, AdminTimestamp) || AdminTimestamp.now(),
            });
            return;
        } catch (adminErr: any) {
            if (Number(adminErr?.code) === 6 || /ALREADY_EXISTS/i.test(String(adminErr?.message || ''))) return;
            if (!idToken || !isAdminSdkPermissionError(adminErr)) throw adminErr;
        }
    }

    const { baseDocsUrl } = getFirestoreRestBaseUrl();
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(payload)) {
        const encoded = encodeFirestoreRestValue(v);
        if (encoded !== undefined) fields[k] = encoded;
    }
    const resp = await axios.post(
        `${baseDocsUrl}/deleted_orders?documentId=${encodeURIComponent(safeId)}`,
        { fields },
        {
            headers: {
                Authorization: `Bearer ${idToken}`,
                'Content-Type': 'application/json',
            },
            timeout: 12000,
            validateStatus: () => true,
        }
    );
    if (resp.status === 200 || resp.status === 409) return;
    const errMsg = resp.data?.error?.message || `Failed to create durable deletion tombstone (HTTP ${resp.status})`;
    const err: any = new Error(errMsg);
    err.httpStatus = resp.status;
    throw err;
}

async function recordUnmatchedDeletedOrderPayment(params: {
    orderId: string;
    reference: string;
    amountPaidGhs: number | null;
    paidPesewas: number | null;
    currency: string;
    paymentTimestamp: string;
    gatewayData: any;
    source: 'webhook' | 'reconciler' | 'verify_payment' | 'payment_status_sync';
    reason: string;
}): Promise<void> {
    const safeId = sanitizeFirestoreDocId(params.reference || params.orderId);
    const nowIso = new Date().toISOString();
    const customerEmail = String(params.gatewayData?.customer?.email || '').slice(0, 200);
    const customerPhone = String(params.gatewayData?.customer?.phone || '').slice(0, 40);
    const channel = String(params.gatewayData?.channel || '').slice(0, 64);

    const basePayload = {
        id: safeId,
        orderId: String(params.orderId || params.reference).slice(0, 128),
        paymentReference: String(params.reference || params.orderId).slice(0, 128),
        amountPaid: params.amountPaidGhs,
        paidPesewas: params.paidPesewas,
        currency: String(params.currency || 'GHS').toUpperCase().slice(0, 16),
        paymentTimestamp: String(params.paymentTimestamp || nowIso).slice(0, 64),
        ...(customerEmail ? { customerEmail } : {}),
        ...(customerPhone ? { customerPhone } : {}),
        ...(channel ? { channel } : {}),
        source: params.source,
        status: 'requires_review',
        reason: String(params.reason || 'paid_after_deleted').slice(0, 120),
    };

    console.warn(
        `[Unmatched Payment Review] ref=${basePayload.paymentReference} orderId=${basePayload.orderId} amount=${basePayload.amountPaid ?? 'unknown'} ${basePayload.currency} source=${basePayload.source} reason=${basePayload.reason}`
    );

    const adminApp = getResolvedAdminApp();
    if (adminApp) {
        try {
            const { getFirestore: getAdminFirestore, FieldValue } = await import('firebase-admin/firestore');
            const adminDb =
                fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                    ? getAdminFirestore(adminApp, fbClientConfig.firestoreDatabaseId)
                    : getAdminFirestore(adminApp);
            const docRef = adminDb.collection('unmatched_payments').doc(safeId);
            const existing = await docRef.get();
            if (!existing.exists) {
                await docRef.set({
                    ...basePayload,
                    createdAt: FieldValue.serverTimestamp(),
                    updatedAt: FieldValue.serverTimestamp(),
                });
            }
            return;
        } catch (err: any) {
            console.error('[Unmatched Payment Write Error]:', err?.message || err);
        }
    } else {
        console.error(
            `[Unmatched Payment Persistence Warning] FIREBASE_SERVICE_ACCOUNT is not configured; cannot durably save unmatched_payments/${safeId} without admin credentials.`
        );
    }
}

const serverChristmasOps = {
    getSettings: async (): Promise<{ exists: boolean; christmasEnabled: boolean; updatedAt?: any; updatedBy?: string }> => {
        return getCachedOrFetch(
            'settings:christmas',
            PUBLIC_SETTINGS_CACHE_TTL_MS,
            async () => {
                const docSnap = await serverFirestoreOps.getDoc('settings', 'christmas');
                if (!docSnap) {
                    throw new Error('Failed to read Christmas settings from Firestore');
                }
                if (!docSnap.exists) {
                    return { exists: false, christmasEnabled: false };
                }
                const data = docSnap.data() || {};
                return {
                    exists: true,
                    christmasEnabled: data.christmasEnabled === true,
                    updatedAt: data.updatedAt || null,
                    updatedBy: data.updatedBy || undefined,
                };
            },
            () => ({ exists: false, christmasEnabled: false })
        );
    },
    saveSettings: async (
        christmasEnabled: boolean,
        updatedBy: string,
        idToken: string
    ): Promise<{ christmasEnabled: boolean; updatedAt: string; updatedBy: string }> => {
        const nowIso = new Date().toISOString();
        const saved = await upsertAdminFirestoreDoc(
            'settings',
            'christmas',
            {
                christmasEnabled: Boolean(christmasEnabled),
                updatedAt: { __firestoreTimestamp: nowIso },
                updatedBy,
            },
            idToken
        );
        invalidateServerReadCache('settings:christmas');
        invalidateServerReadCache('public:bootstrap');
        return {
            christmasEnabled: saved.data?.christmasEnabled === true,
            updatedAt: typeof saved.data?.updatedAt === 'string' ? saved.data.updatedAt : nowIso,
            updatedBy: String(saved.data?.updatedBy || updatedBy),
        };
    },
};

// Public read endpoint for storefront Christmas decorations configuration
app.get('/api/settings/christmas', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    try {
        const state = await serverChristmasOps.getSettings();
        return res.json({
            success: true,
            christmasEnabled: state.christmasEnabled === true,
            exists: state.exists,
            updatedAt: state.updatedAt || null,
        });
    } catch (_err: any) {
        return res.json({
            success: true,
            christmasEnabled: false,
            fallback: true,
        });
    }
});

async function handleAdminUpdateChristmasSettings(req: express.Request, res: express.Response) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    try {
        const authUser = await verifyRequestUser(req);
        if (!authUser) {
            return res.status(401).json({ success: false, error: 'Authentication required' });
        }
        if (!isAuthorizedAdminUser(authUser)) {
            return res.status(403).json({ success: false, error: 'Admin authorization required' });
        }

        if (typeof req.body?.christmasEnabled !== 'boolean') {
            return res.status(400).json({
                success: false,
                error: 'Invalid payload: christmasEnabled must be a boolean',
            });
        }

        const idToken = String(req.headers['authorization'] || '').slice(7).trim();
        const requestedEnabled = req.body.christmasEnabled;
        const confirmed = await serverChristmasOps.saveSettings(requestedEnabled, authUser.email, idToken);

        return res.json({
            success: true,
            christmasEnabled: confirmed.christmasEnabled === true,
            updatedAt: confirmed.updatedAt,
            updatedBy: confirmed.updatedBy,
        });
    } catch (err: any) {
        console.error('[Admin Christmas Settings Update Error]:', err?.message || err);
        const statusCode = err?.httpStatus === 401 || err?.httpStatus === 403 ? err.httpStatus : 500;
        return res.status(statusCode).json({
            success: false,
            error: err?.message || 'Failed to update Christmas decorations setting in database',
        });
    }
}

app.post('/api/admin/settings/christmas', handleAdminUpdateChristmasSettings);
app.patch('/api/admin/settings/christmas', handleAdminUpdateChristmasSettings);

const serverPaymentMethodsOps = {
    getSettings: async (): Promise<{ exists: boolean } & PaymentGatewayAvailability> => {
        return getCachedOrFetch(
            'settings:payment_methods',
            30_000,
            async () => {
                const docSnap = await serverFirestoreOps.getDoc('settings', 'payment_methods');
                if (!docSnap || !docSnap.exists) {
                    return { exists: false, ...DEFAULT_PAYMENT_GATEWAY_AVAILABILITY };
                }
                const parsed = parsePaymentGatewayAvailabilityDoc(docSnap.data() || {});
                return {
                    exists: true,
                    ...parsed,
                };
            }
        );
    },
    getSettingsSafe: async (): Promise<PaymentGatewayAvailability> => {
        try {
            const state = await serverPaymentMethodsOps.getSettings();
            return {
                paystack: state.paystack !== false,
                moolre: state.moolre !== false,
                updatedAt: state.updatedAt || null,
                updatedBy: state.updatedBy || null,
            };
        } catch (err: any) {
            console.warn('[Payment Methods Settings Read Notice]:', err?.message || err);
            return { ...DEFAULT_PAYMENT_GATEWAY_AVAILABILITY };
        }
    },
    saveSettings: async (
        patch: { paystack?: boolean; moolre?: boolean },
        updatedBy: string,
        idToken: string
    ): Promise<PaymentGatewayAvailability> => {
        let current = { ...DEFAULT_PAYMENT_GATEWAY_AVAILABILITY };
        try {
            const existing = await serverPaymentMethodsOps.getSettings();
            current = {
                paystack: existing.paystack !== false,
                moolre: existing.moolre !== false,
                updatedAt: existing.updatedAt || null,
                updatedBy: existing.updatedBy || null,
            };
        } catch {
            // Proceed with default baseline if reading existing state transiently fails
        }

        const nextPaystack = typeof patch.paystack === 'boolean' ? patch.paystack : current.paystack;
        const nextMoolre = typeof patch.moolre === 'boolean' ? patch.moolre : current.moolre;
        const nowIso = new Date().toISOString();

        const saved = await upsertAdminFirestoreDoc(
            'settings',
            'payment_methods',
            {
                paystack: nextPaystack,
                moolre: nextMoolre,
                updatedAt: { __firestoreTimestamp: nowIso },
                updatedBy,
            },
            idToken
        );

        invalidateServerReadCache('settings:payment_methods');
        invalidateServerReadCache('public:bootstrap');

        return {
            paystack: saved.data?.paystack === false ? false : true,
            moolre: saved.data?.moolre === false ? false : true,
            updatedAt: typeof saved.data?.updatedAt === 'string' ? saved.data.updatedAt : nowIso,
            updatedBy: String(saved.data?.updatedBy || updatedBy),
        };
    },
};

// Public read endpoint for payment gateway availability (used by storefront & checkout live sync)
app.get('/api/settings/payment-methods', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    try {
        const state = await serverPaymentMethodsOps.getSettings();
        return res.json({
            success: true,
            paystack: state.paystack !== false,
            moolre: state.moolre !== false,
            exists: state.exists,
            updatedAt: state.updatedAt || null,
            updatedBy: state.updatedBy || null,
        });
    } catch (err: any) {
        console.warn('[Payment Methods Settings Get Notice]:', err?.message || err);
        return res.status(503).json({
            success: false,
            error: 'Unable to load payment availability settings.',
        });
    }
});

async function handleAdminUpdatePaymentMethodsSettings(req: express.Request, res: express.Response) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    try {
        const authUser = await verifyRequestUser(req);
        if (!authUser) {
            return res.status(401).json({ success: false, error: 'Authentication required' });
        }
        if (!isAuthorizedAdminUser(authUser)) {
            return res.status(403).json({ success: false, error: 'Admin authorization required' });
        }

        const hasPaystack = Object.prototype.hasOwnProperty.call(req.body || {}, 'paystack');
        const hasMoolre = Object.prototype.hasOwnProperty.call(req.body || {}, 'moolre');

        if (!hasPaystack && !hasMoolre) {
            return res.status(400).json({
                success: false,
                error: 'Invalid payload: provide paystack and/or moolre boolean field',
            });
        }
        if (hasPaystack && typeof req.body.paystack !== 'boolean') {
            return res.status(400).json({
                success: false,
                error: 'Invalid payload: paystack must be a boolean',
            });
        }
        if (hasMoolre && typeof req.body.moolre !== 'boolean') {
            return res.status(400).json({
                success: false,
                error: 'Invalid payload: moolre must be a boolean',
            });
        }

        const idToken = String(req.headers['authorization'] || '').slice(7).trim();
        const confirmed = await serverPaymentMethodsOps.saveSettings(
            {
                ...(hasPaystack ? { paystack: req.body.paystack } : {}),
                ...(hasMoolre ? { moolre: req.body.moolre } : {}),
            },
            authUser.email,
            idToken
        );

        return res.json({
            success: true,
            paystack: confirmed.paystack !== false,
            moolre: confirmed.moolre !== false,
            updatedAt: confirmed.updatedAt,
            updatedBy: confirmed.updatedBy,
        });
    } catch (err: any) {
        console.error('[Admin Payment Methods Settings Update Error]:', err?.message || err);
        const statusCode = err?.httpStatus === 401 || err?.httpStatus === 403 ? err.httpStatus : 500;
        return res.status(statusCode).json({
            success: false,
            error: err?.message || 'Failed to update payment method availability in database',
        });
    }
}

app.post('/api/admin/settings/payment-methods', handleAdminUpdatePaymentMethodsSettings);
app.patch('/api/admin/settings/payment-methods', handleAdminUpdatePaymentMethodsSettings);

function convertFirestoreTimestampMarkers(val: any, AdminTimestamp: any): any {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
        if (val.__firestoreTimestamp) {
            return (
                parseExactFirestoreTimestamp(String(val.__firestoreTimestamp), AdminTimestamp) ||
                AdminTimestamp.fromDate(new Date(String(val.__firestoreTimestamp)))
            );
        }
        const out: Record<string, any> = {};
        for (const k of Object.keys(val)) {
            if (val[k] !== undefined) {
                out[k] = convertFirestoreTimestampMarkers(val[k], AdminTimestamp);
            }
        }
        return out;
    }
    if (Array.isArray(val)) {
        return val
            .map((item) => convertFirestoreTimestampMarkers(item, AdminTimestamp))
            .filter((item) => item !== undefined);
    }
    return val;
}

async function commitAdminFirestoreAtomic(
    ops: AtomicWriteOp[],
    idToken: string
): Promise<void> {
    if (!Array.isArray(ops) || ops.length === 0) return;

    const adminApp = getResolvedAdminApp();
    if (adminApp) {
        try {
            const {
                getFirestore: getAdminFirestore,
                FieldValue,
                Timestamp: AdminTimestamp,
            } = await import('firebase-admin/firestore');
            const adminDb =
                fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                    ? getAdminFirestore(adminApp, fbClientConfig.firestoreDatabaseId)
                    : getAdminFirestore(adminApp);

            await adminDb.runTransaction(async (tx) => {
                for (const op of ops) {
                    const docRef = adminDb.collection(op.collection).doc(op.docId);
                    if (op.type === 'create') {
                        const payload = convertFirestoreTimestampMarkers(op.data, AdminTimestamp);
                        tx.create(docRef, payload);
                    } else if (op.type === 'update') {
                        const payload = convertFirestoreTimestampMarkers(op.data, AdminTimestamp);
                        const exactPrecondition = op.expectedUpdateTime
                            ? parseExactFirestoreTimestamp(op.expectedUpdateTime, AdminTimestamp)
                            : null;
                        if (exactPrecondition) {
                            tx.update(docRef, payload, { lastUpdateTime: exactPrecondition });
                        } else {
                            tx.update(docRef, payload);
                        }
                    } else if (op.type === 'upsert') {
                        const payload = convertFirestoreTimestampMarkers(op.data, AdminTimestamp);
                        tx.set(docRef, payload, { merge: true });
                    } else if (op.type === 'increment') {
                        if (!Number.isFinite(op.delta) || op.delta === 0) continue;
                        tx.update(docRef, {
                            [op.field]: FieldValue.increment(Number(op.delta)),
                        });
                    }
                }
            });
            return;
        } catch (adminErr: any) {
            if (!idToken || !isAdminSdkPermissionError(adminErr)) {
                throw adminErr;
            }
            console.warn(
                `[Admin Atomic Commit] Admin SDK returned PERMISSION_DENIED; retrying atomic :commit with verified admin ID token.`
            );
        }
    }

    const { baseDocsUrl, documentPrefix } = getFirestoreRestBaseUrl();
    const writes: any[] = [];

    for (const op of ops) {
        const docName = `${documentPrefix}/${op.collection}/${op.docId}`;
        if (op.type === 'increment') {
            if (!Number.isFinite(op.delta) || op.delta === 0) continue;
            writes.push({
                transform: {
                    document: docName,
                    fieldTransforms: [
                        {
                            fieldPath: op.field,
                            increment: { doubleValue: Number(op.delta) },
                        },
                    ],
                },
            });
            continue;
        }

        const fieldPaths = Object.keys(op.data || {}).filter((k) => op.data[k] !== undefined);
        const fields: Record<string, any> = {};
        for (const k of fieldPaths) {
            const encoded = encodeFirestoreRestValue(op.data[k]);
            if (encoded !== undefined) {
                fields[k] = encoded;
            }
        }
        const encodedPaths = Object.keys(fields);

        if (op.type === 'create') {
            writes.push({
                update: {
                    name: docName,
                    fields,
                },
                currentDocument: { exists: false },
            });
        } else if (op.type === 'update') {
            writes.push({
                update: {
                    name: docName,
                    fields,
                },
                updateMask: { fieldPaths: encodedPaths },
                currentDocument: op.expectedUpdateTime
                    ? { updateTime: op.expectedUpdateTime }
                    : { exists: true },
            });
        } else if (op.type === 'upsert') {
            writes.push({
                update: {
                    name: docName,
                    fields,
                },
                updateMask: { fieldPaths: encodedPaths },
            });
        }
    }

    if (writes.length === 0) return;

    const resp = await axios.post(
        `${baseDocsUrl}:commit`,
        { writes },
        {
            headers: {
                Authorization: `Bearer ${idToken}`,
                'Content-Type': 'application/json',
            },
            timeout: 15000,
            validateStatus: () => true,
        }
    );

    if (resp.status !== 200) {
        const errMsg = resp.data?.error?.message || `Atomic commit failed with status ${resp.status}`;
        const err: any = new Error(errMsg);
        err.httpStatus = resp.status;
        err.code = resp.data?.error?.status || resp.data?.error?.code;
        throw err;
    }
}

const serverAdminOrderOps = {
    getDoc: getAdminFirestoreDoc,
    commitAtomic: commitAdminFirestoreAtomic,
};

async function handleAdminUpdateOrderStatus(req: express.Request, res: express.Response) {
    try {
        const authUser = await verifyRequestUser(req);
        if (!authUser) {
            return res.status(401).json({ success: false, error: 'Authentication required' });
        }
        if (!isAuthorizedAdminUser(authUser)) {
            return res.status(403).json({ success: false, error: 'Admin authorization required' });
        }

        const idToken = String(req.headers['authorization'] || '').slice(7).trim();
        const orderId = String(req.params.orderId || '').trim();
        const requestedStatus = String(req.body?.status || '').toLowerCase().trim();
        const baseFulfillmentUpdatedAtMs = Number(req.body?.baseFulfillmentUpdatedAtMs || 0);
        const agentUnlockAction = req.body?.agentUnlockAction as 'grant' | 'relock' | undefined;
        const revertAgentProfit = Boolean(req.body?.revertAgentProfit);

        const result = await executeAdminOrderStatusUpdate({
            orderId,
            requestedStatus,
            adminEmail: authUser.email,
            adminUid: authUser.uid,
            idToken,
            baseFulfillmentUpdatedAtMs,
            agentUnlockAction,
            revertAgentProfit,
            allowedStatuses: ALLOWED_ADMIN_ORDER_STATUSES,
            fulfillmentStatusMap: ORDER_FULFILLMENT_STATUS_MAP,
            adapter: {
                getDoc: serverAdminOrderOps.getDoc,
                commitAtomic: serverAdminOrderOps.commitAtomic,
                withLock: withOrderUpdateLock,
                recordLedger: recordAdminOrderStatusInLedger,
            },
        });

        if (result.body?.blocked) {
            console.warn(
                `[Admin Order Status BLOCKED] orderId=${orderId} requested=${requestedStatus} code=${result.body.code} by=${authUser.email}`
            );
        }

        return res.status(result.statusCode).json(result.body);
    } catch (err: any) {
        const httpStatus = Number(err?.httpStatus || 500);
        const safeStatus = httpStatus === 409 || httpStatus === 412 ? 409 : httpStatus >= 400 && httpStatus < 500 ? httpStatus : 500;
        console.error(`[Admin Order Status Update Error] orderId=${req.params?.orderId}:`, err?.message || err);
        return res.status(safeStatus).json({
            success: false,
            error: safeStatus === 409
                ? 'Concurrent order modification detected. Please retry.'
                : (err?.message || 'Failed to persist order status update to database'),
        });
    }
}

app.post('/api/admin/orders/:orderId/status', handleAdminUpdateOrderStatus);
app.patch('/api/admin/orders/:orderId/status', handleAdminUpdateOrderStatus);

// Authoritative Admin Order Deletion / Archiving Endpoint
async function handleAdminDeleteOrder(req: express.Request, res: express.Response) {
    try {
        const authUser = await verifyRequestUser(req);
        if (!authUser || !authUser.email) {
            return res.status(401).json({ success: false, error: 'Authentication required' });
        }
        if (!isAuthorizedAdminUser(authUser)) {
            return res.status(403).json({ success: false, error: 'Admin authorization required' });
        }

        const idToken = String(req.headers['authorization'] || '').slice(7).trim();
        const requestedOrderId = String(req.params.orderId || '').trim();
        const firestoreDocIdHint = req.body?.firestoreDocId ? String(req.body.firestoreDocId).trim() : undefined;
        const reason = req.body?.reason ? String(req.body.reason).trim().slice(0, 160) : 'admin_deleted';
        const forceArchive = Boolean(req.body?.forceArchive);

        const result = await executeAdminOrderDeletion({
            requestedOrderId,
            firestoreDocIdHint,
            adminEmail: authUser.email,
            adminUid: authUser.uid,
            reason,
            forceArchive,
            adapter: {
                getDoc: async (collectionName, docId) => {
                    const snap = await getAdminFirestoreDoc(collectionName, docId, idToken);
                    return { exists: snap.exists, id: snap.id, data: snap.data || {} };
                },
                findOrderDocByField: async (fieldName, value) => {
                    return findAdminOrderDocByField(fieldName, value, idToken, 'orders');
                },
                findAgentOrderDocByField: async (fieldName, value) => {
                    return findAdminOrderDocByField(fieldName, value, idToken, 'agent_orders');
                },
                hasCommissionLedger: async (orderId) => {
                    const snap = await getAdminFirestoreDoc('agent_commissions', orderId, idToken);
                    return snap.exists;
                },
                patchDoc: async (collectionName, docId, updates) => {
                    await patchAdminFirestoreDoc(collectionName, docId, updates, idToken);
                },
                deleteDoc: async (collectionName, docId) => {
                    await deleteAdminFirestoreDoc(collectionName, docId, idToken);
                },
                verifyDocDeleted: async (collectionName, docId) => {
                    const check = await getAdminFirestoreDoc(collectionName, docId, idToken);
                    return !check.exists;
                },
                isTombstoned: (orderId) => deletedOrderTombstones.has(orderId),
                isDurableTombstoned: async (keys) => (await isOrderTombstonedDurable(keys, idToken)) === 'DELETED',
                writeDurableTombstone: (primaryDocId, keys, entry) =>
                    writeDurableDeletedOrderTombstone(primaryDocId, keys, entry, idToken),
                recordTombstone: (keys, entry) => recordDeletedOrArchivedOrderInLedger(keys, entry),
                withLock: (orderId, fn) => withOrderUpdateLock(orderId, fn),
            },
        });

        if (result.body.success) {
            console.info(
                `[Admin Order Archive/Delete] action=${result.body.action} orderId=${result.body.orderId} docId=${result.body.firestoreDocId} agentDocId=${result.body.agentOrderDocId || 'none'} by=${authUser.email}`
            );
        }

        return res.status(result.statusCode).json(result.body);
    } catch (err: any) {
        const httpStatus = Number(err?.httpStatus || 500);
        const safeStatus = httpStatus >= 400 && httpStatus < 500 ? httpStatus : 500;
        console.error(`[Admin Order Delete Error] orderId=${req.params?.orderId}:`, err?.message || err);
        return res.status(safeStatus).json({
            success: false,
            error: err?.message || 'Failed to delete or archive order in database',
        });
    }
}

app.delete('/api/admin/orders/:orderId', handleAdminDeleteOrder);
app.post('/api/admin/orders/:orderId/delete', handleAdminDeleteOrder);

// ============================================================================
// AGENT ACCESS REGISTRATION / UNLOCK ORDER ENDPOINTS
// ============================================================================
const agentUnlockInFlight = new Set<string>();

function isAgentUnlockOrderDoc(order: any): boolean {
    if (!order || typeof order !== 'object') return false;
    return (
        String(order.serviceType || '').toLowerCase().trim() === 'agent_unlock' ||
        String(order.bundle || '').trim() === 'AGENT ACCESS UNLOCK'
    );
}

function isProtectedPaidOrderState(order: any): boolean {
    if (!order || typeof order !== 'object') return false;
    const status = String(order.status || '').toLowerCase().trim();
    const payStatus = String(order.paymentStatus || '').toLowerCase().trim();
    const paidOrFulfilling = new Set(['paid', 'processing', 'accepted', 'delivered', 'completed']);
    return (
        PROTECTED_ORDER_STATUSES.has(status) ||
        PROTECTED_PAYMENT_STATUSES.has(payStatus) ||
        paidOrFulfilling.has(status) ||
        payStatus === 'success' ||
        payStatus === 'paid'
    );
}

function pickOrderTimestampMs(order: any): number {
    if (!order) return 0;
    if (typeof order.updatedAtIso === 'string') {
        const ms = Date.parse(order.updatedAtIso);
        if (!Number.isNaN(ms) && ms > 0) return ms;
    }
    if (typeof order.createdAtIso === 'string') {
        const ms = Date.parse(order.createdAtIso);
        if (!Number.isNaN(ms) && ms > 0) return ms;
    }
    if (order.createdAt?.seconds) return Number(order.createdAt.seconds) * 1000;
    if (typeof order.createdAt?.toMillis === 'function') return Number(order.createdAt.toMillis());
    if (typeof order.createdAt === 'number') return order.createdAt;
    return 0;
}

async function grantAgentAccessIdempotent(uid: string): Promise<{ granted: boolean; alreadyAgent: boolean }> {
    if (!uid) return { granted: false, alreadyAgent: false };
    try {
        const userSnap = await getFirestoreDoc('users', uid);
        if (userSnap && userSnap.exists && userSnap.data()?.isAgent === true) {
            return { granted: true, alreadyAgent: true };
        }
        const updated = await updateFirestoreDoc('users', uid, { isAgent: true });
        if (!updated) {
            await setFirestoreDoc('users', uid, { isAgent: true }, true);
        }
        console.log(`[Server Firestore] Unlocked Agent Access for user: ${uid}`);
        return { granted: true, alreadyAgent: false };
    } catch (err: any) {
        console.warn(`[Agent Unlock] Failed to grant isAgent for ${uid}:`, err?.message || err);
        return { granted: false, alreadyAgent: false };
    }
}

async function createPendingOrderViaRest(
    orderId: string,
    orderData: Record<string, any>,
    idToken: string
): Promise<boolean> {
    if (!orderId || !idToken) return false;
    try {
        const nowIso = new Date().toISOString();
        const payload: Record<string, any> = {
            ...orderData,
            createdAt: { __firestoreTimestamp: orderData.createdAtIso || nowIso },
            updatedAt: { __firestoreTimestamp: nowIso },
        };
        const fields: Record<string, any> = {};
        for (const k of Object.keys(payload)) {
            if (payload[k] === undefined) continue;
            const encoded = encodeFirestoreRestValue(payload[k]);
            if (encoded !== undefined) fields[k] = encoded;
        }
        const { baseDocsUrl } = getFirestoreRestBaseUrl();
        const params = new URLSearchParams();
        params.set('currentDocument.exists', 'false');
        const url = `${baseDocsUrl}/orders/${encodeURIComponent(orderId)}?${params.toString()}`;
        const resp = await axios.patch(
            url,
            { fields },
            {
                headers: {
                    Authorization: `Bearer ${idToken}`,
                    'Content-Type': 'application/json',
                },
                timeout: 12000,
                validateStatus: () => true,
            }
        );
        if (resp.status === 200 || resp.status === 201) {
            return true;
        }
        if (resp.status === 409 || resp.status === 412 || String(resp.data?.error?.status || '') === 'ALREADY_EXISTS') {
            return true;
        }
        console.warn(`[Agent Unlock REST Create] status=${resp.status} for ${orderId}:`, resp.data?.error?.message || '');
        return false;
    } catch (err: any) {
        console.warn(`[Agent Unlock REST Create] error for ${orderId}:`, err?.message || err);
        return false;
    }
}

app.post('/api/agent-access/prepare-order', async (req, res) => {
    const authUser = await verifyRequestUser(req);
    if (!authUser) {
        return res.status(401).json({
            success: false,
            error: 'Please sign in to unlock Agent Access.',
        });
    }

    const ipKey = getClientIpKey(req);
    const rl = checkRateLimit(`agent_unlock_prepare:${authUser.uid}:${ipKey}`, 20, 5 * 60 * 1000);
    if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        return res.status(429).json({
            success: false,
            error: 'Too many requests. Please wait a moment and try again.',
        });
    }

    if (agentUnlockInFlight.has(authUser.uid)) {
        return res.status(409).json({
            success: false,
            code: 'REQUEST_IN_PROGRESS',
            error: 'Your Agent Access order is already being prepared. Please wait a moment.',
        });
    }

    agentUnlockInFlight.add(authUser.uid);
    try {
        // 1. Load user profile authoritatively and prevent charging existing agents again
        let userData: Record<string, any> | null = null;
        try {
            const userSnap = await getFirestoreDoc('users', authUser.uid);
            if (userSnap && userSnap.exists) {
                userData = userSnap.data() || null;
            }
        } catch (err: any) {
            console.warn('[Agent Unlock] User lookup notice:', err?.message || err);
        }

        if (userData?.isAgent === true) {
            return res.status(409).json({
                success: false,
                alreadyAgent: true,
                error: 'Your account already has Agent Access unlocked.',
            });
        }

        // 2. Read authoritative Agent Access fee from Firestore settings/agent_store
        let unlockPrice = 50;
        try {
            const settingsSnap = await getCachedPublicSetting('agent_store');
            if (settingsSnap && settingsSnap.exists && typeof settingsSnap.data()?.price === 'number' && !Number.isNaN(settingsSnap.data()!.price)) {
                unlockPrice = Number(settingsSnap.data()!.price);
            }
        } catch (err: any) {
            console.warn('[Agent Unlock] Settings lookup notice (using default fee):', err?.message || err);
        }

        const basePrice = roundMoney(Math.max(0, unlockPrice));

        // 3. Handle free access server-side (clients cannot write users.isAgent directly)
        if (basePrice <= 0) {
            const unlockRes = await grantAgentAccessIdempotent(authUser.uid);
            if (!unlockRes.granted) {
                return res.status(503).json({
                    success: false,
                    error: 'Could not unlock Agent Access right now. Please try again shortly.',
                });
            }
            return res.json({
                success: true,
                freeUnlocked: true,
                unlockedAgent: true,
                alreadyAgent: unlockRes.alreadyAgent,
                message: 'Agent Access unlocked! Welcome.',
            });
        }

        // 4. Validate requested payment gateway against live admin availability settings
        const availability = await serverPaymentMethodsOps.getSettingsSafe();
        const rawRequested = String(req.body?.paymentMethod || '').toLowerCase().trim();
        let selectedGateway: 'paystack' | 'moolre';
        if (rawRequested === 'moolre') {
            selectedGateway = 'moolre';
        } else if (rawRequested === 'paystack') {
            selectedGateway = 'paystack';
        } else {
            selectedGateway = availability.paystack ? 'paystack' : 'moolre';
        }

        if (!availability.paystack && !availability.moolre) {
            return res.status(503).json({
                success: false,
                code: 'PAYMENT_GATEWAY_UNAVAILABLE',
                error: PAYMENTS_UNAVAILABLE_MESSAGE,
            });
        }

        if (!isGatewayAvailable(selectedGateway, availability)) {
            return res.status(503).json({
                success: false,
                code: 'PAYMENT_GATEWAY_UNAVAILABLE',
                error: getGatewayUnavailableMessage(selectedGateway, availability),
            });
        }

        // 5. Calculate authoritative checkout amount
        const paymentCharge = selectedGateway === 'moolre' ? MOOLRE_PAYMENT_CHARGE : 0;
        const totalAmount = roundMoney(basePrice + paymentCharge);
        const amountPesewas = Math.round(totalAmount * 100);
        const displayMethod = selectedGateway === 'moolre' ? 'Moolre' : 'Paystack';

        // 6. Validate customer details
        const bodyEmail = String(req.body?.email || '').trim();
        const resolvedEmailCandidate =
            (authUser.email && authUser.email.includes('@') ? authUser.email : '') ||
            (userData?.email && String(userData.email).includes('@') ? String(userData.email).trim() : '') ||
            (bodyEmail && bodyEmail.includes('@') ? bodyEmail : '');
        const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(resolvedEmailCandidate)
            ? resolvedEmailCandidate
            : `agent-${authUser.uid.slice(0, 12)}@dataghananow.com`;

        const rawPhone = String(userData?.phoneNumber || authUser.phoneNumber || req.body?.phone || '').trim();
        const phone = rawPhone || '';
        const customerName =
            String(userData?.fullName || req.body?.customerName || '').trim() ||
            (email.includes('@') ? email.split('@')[0] : 'Aspiring Agent');

        // 7. Find an existing unpaid agent_unlock order for this user to avoid duplicates
        const candidates: Array<{ id: string; data: Record<string, any> }> = [];
        const seenIds = new Set<string>();

        for (const entry of localOrderLedger.values()) {
            if (!entry?.id || !entry?.orderData) continue;
            if (entry.orderData.userId !== authUser.uid) continue;
            if (!isAgentUnlockOrderDoc(entry.orderData)) continue;
            if (isProtectedPaidOrderState(entry.orderData)) continue;
            candidates.push({ id: entry.id, data: entry.orderData });
            seenIds.add(entry.id);
        }

        try {
            const fsOrders = await serverFirestoreOps.queryAllByField('orders', 'userId', authUser.uid, 50);
            for (const docSnap of fsOrders) {
                if (!docSnap?.id || seenIds.has(docSnap.id)) continue;
                const d = docSnap.data() || {};
                if (!isAgentUnlockOrderDoc(d)) continue;
                if (isProtectedPaidOrderState(d)) continue;
                candidates.push({ id: docSnap.id, data: d });
                seenIds.add(docSnap.id);
            }
        } catch (err: any) {
            console.warn('[Agent Unlock] Existing order lookup notice:', err?.message || err);
        }

        // Prefer pending orders first, then most recent cancelled/failed for retry
        candidates.sort((a, b) => {
            const aPending = String(a.data.status || '').toLowerCase() === 'pending' && String(a.data.paymentStatus || '').toLowerCase() === 'pending' ? 1 : 0;
            const bPending = String(b.data.status || '').toLowerCase() === 'pending' && String(b.data.paymentStatus || '').toLowerCase() === 'pending' ? 1 : 0;
            if (aPending !== bPending) return bPending - aPending;
            return pickOrderTimestampMs(b.data) - pickOrderTimestampMs(a.data);
        });

        const existingMatch = candidates[0] || null;
        const reused = Boolean(existingMatch);
        const orderId = existingMatch
            ? existingMatch.id
            : (serverFirestoreOps.generateDocId('orders') || `AGENT_${crypto.randomBytes(6).toString('hex').toUpperCase()}`);
        const nowIso = new Date().toISOString();
        const prevCreatedAtIso = existingMatch?.data?.createdAtIso || nowIso;

        const orderDoc: Record<string, any> = {
            id: orderId,
            orderId,
            reference: orderId,
            paymentReference: orderId,
            userId: authUser.uid,
            customerId: authUser.uid,
            customerName,
            email,
            phone,
            network: 'SYSTEM',
            category: 'Agent Access',
            serviceType: 'agent_unlock',
            orderType: 'Agent Registration',
            bundle: 'AGENT ACCESS UNLOCK',
            bundleName: 'Agent Access',
            amount: totalAmount,
            basePrice,
            hiddenFee: paymentCharge,
            paymentCharge,
            ...(selectedGateway === 'moolre' ? { paymentChargeLabel: MOOLRE_PAYMENT_CHARGE_LABEL } : {}),
            finalPrice: totalAmount,
            currency: 'GHS',
            status: 'pending',
            paymentStatus: 'pending',
            fulfillmentStatus: 'AWAITING_FULFILLMENT',
            adminStatus: 'AWAITING_FULFILLMENT',
            paymentMethod: displayMethod,
            payment_provider: selectedGateway,
            isAgentOrder: true,
            agentId: authUser.uid,
            agent_id: authUser.uid,
            agentName: customerName,
            agent_name: customerName,
            verifiedByBackend: false,
            ...(reused ? { retryCount: Number(existingMatch?.data?.retryCount || 0) + 1 } : { createdAtIso: prevCreatedAtIso }),
            updatedAtIso: nowIso,
        };

        // 8. Persist durably in Firestore strictly via server-side Admin SDK (never customer token,
        //    since firestore.rules prohibits non-admin creation of agent_unlock orders).
        let persistedToFirestore = false;
        try {
            const adminApp = getResolvedAdminApp();
            if (adminApp) {
                const { getFirestore: getAdminFirestore, FieldValue } = await import('firebase-admin/firestore');
                const adminDb =
                    fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                        ? getAdminFirestore(adminApp, fbClientConfig.firestoreDatabaseId)
                        : getAdminFirestore(adminApp);
                const docRef = adminDb.collection('orders').doc(orderId);
                const adminPayload: Record<string, any> = {
                    ...orderDoc,
                    updatedAt: FieldValue.serverTimestamp(),
                    ...(!reused ? { createdAt: FieldValue.serverTimestamp() } : {}),
                };
                if (!reused) {
                    await docRef.create(adminPayload);
                } else {
                    await docRef.set(adminPayload, { merge: true });
                }
                persistedToFirestore = true;
            } else {
                console.error(
                    `[Agent Unlock] Server Firebase Admin SDK is unavailable; cannot durably create agent_unlock order ${orderId} in Firestore (kept in localOrderLedger only).`
                );
            }
        } catch (err: any) {
            console.error(`[Agent Unlock] Admin SDK persist failed for ${orderId}:`, err?.message || err);
        }

        // 9. Record in localOrderLedger immediately so Admin Dashboard sync sees it right away
        recordLocalOrder(orderId, {
            ...(existingMatch?.data || {}),
            ...orderDoc,
            createdAtIso: prevCreatedAtIso,
            persistedToFirestore,
        });

        return res.json({
            success: true,
            orderId,
            reference: orderId,
            reused,
            paymentMethod: selectedGateway,
            basePrice,
            paymentCharge,
            amount: totalAmount,
            amountPesewas,
            email,
            phone,
            customerName,
            persistedToFirestore,
            order: {
                ...orderDoc,
                createdAtIso: prevCreatedAtIso,
            },
        });
    } catch (err: any) {
        console.error('[Agent Unlock Prepare Order Error]:', err?.message || err);
        return res.status(500).json({
            success: false,
            error: 'Could not create your Agent Access order right now. Please try again.',
        });
    } finally {
        agentUnlockInFlight.delete(authUser.uid);
    }
});

app.post('/api/agent-access/payment-status', async (req, res) => {
    const authUser = await verifyRequestUser(req);
    if (!authUser) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
    }

    const orderId = String(req.body?.orderId || '').trim();
    const requestedStatus = String(req.body?.status || '').toLowerCase().trim();
    const reason = String(req.body?.reason || '').trim().slice(0, 160);

    if (!orderId) {
        return res.status(400).json({ success: false, error: 'Order ID is required.' });
    }
    // Strictly never allow frontend to mark an order paid/success or activate agent access
    if (requestedStatus !== 'cancelled' && requestedStatus !== 'failed') {
        return res.status(400).json({ success: false, error: 'Invalid payment status update.' });
    }

    try {
        let existingData: Record<string, any> | null = localOrderLedger.get(orderId)?.orderData || null;
        try {
            const snap = await getFirestoreDoc('orders', orderId);
            if (snap && snap.exists) {
                existingData = snap.data() || existingData;
            }
        } catch {}

        if (!existingData) {
            return res.status(404).json({ success: false, error: 'Order not found.' });
        }
        if (existingData.userId !== authUser.uid) {
            return res.status(403).json({ success: false, error: 'Not authorized to update this order.' });
        }
        if (!isAgentUnlockOrderDoc(existingData)) {
            return res.status(400).json({ success: false, error: 'Not an Agent Access order.' });
        }
        if (isProtectedPaidOrderState(existingData)) {
            return res.json({
                success: true,
                orderId,
                alreadyPaid: true,
                status: existingData.status,
                paymentStatus: existingData.paymentStatus,
            });
        }

        const nowIso = new Date().toISOString();
        // Keep order status as 'pending' even if payment is cancelled/failed so Admin sees it
        // in Pending Tracking and can manually unlock Agent Access at any time.
        const updates: Record<string, any> = {
            status: 'pending',
            paymentStatus: requestedStatus,
            ...(reason ? { lastPaymentError: reason } : {}),
            updatedAtIso: nowIso,
        };

        recordLocalOrder(orderId, { ...existingData, ...updates });
        await updateFirestoreDoc('orders', orderId, {
            ...updates,
            updatedAt: clientServerTimestamp(),
        }).catch((err: any) => {
            console.warn(`[Agent Unlock Status] Firestore update notice for ${orderId}:`, err?.message || err);
        });

        return res.json({
            success: true,
            orderId,
            status: 'pending',
            paymentStatus: requestedStatus,
        });
    } catch (err: any) {
        console.error('[Agent Unlock Status Error]:', err?.message || err);
        return res.status(500).json({ success: false, error: 'Could not update payment status.' });
    }
});

// Endpoint to initialize a Paystack transaction and get a direct redirect URL
async function handlePaystackInitialize(req: express.Request, res: express.Response) {
    try {
        const { email, amount, reference, callback_url, currency, bookingCodeId, userId, customerName, customerPhone, metadata } = req.body;
        if (!email || !reference || !callback_url) {
            return res.status(400).json({ success: false, error: 'Email, reference, and callback_url are required' });
        }

        const paymentAvailability = await serverPaymentMethodsOps.getSettingsSafe();
        if (!paymentAvailability.paystack) {
            return res.status(503).json({
                success: false,
                code: 'PAYMENT_GATEWAY_UNAVAILABLE',
                error: getGatewayUnavailableMessage('paystack', paymentAvailability),
            });
        }

        let existingOrderData: any = null;
        try {
            const resolvedExisting = await resolveOrderDocByReference(reference);
            if (resolvedExisting?.data) {
                existingOrderData = resolvedExisting.data;
            } else {
                const efSnap = await getFirestoreDoc('efootballOrders', reference);
                if (efSnap && efSnap.exists) {
                    existingOrderData = efSnap.data();
                }
            }
        } catch (lookupErr) {}

        const serviceId = determineServiceId({
            recipientNetwork:
                req.body.recipientNetwork ||
                req.body.network ||
                metadata?.network ||
                existingOrderData?.recipientNetwork ||
                existingOrderData?.network,
            network: req.body.network || metadata?.network || existingOrderData?.network,
            serviceType: req.body.serviceType || metadata?.serviceType || existingOrderData?.serviceType,
            bookingCodeId: bookingCodeId || existingOrderData?.bookingCodeId,
            efootballProductId:
                req.body.efootballProductId ||
                metadata?.efootballProductId ||
                existingOrderData?.productId,
            metadata,
            bundleName:
                req.body.bundleName ||
                req.body.bundle ||
                existingOrderData?.bundleName ||
                existingOrderData?.bundle,
            bundleId: req.body.bundleId || existingOrderData?.bundleId,
        });
        const stocked = await isServiceStocked(serviceId);
        if (!stocked) {
            const svcDef = ALL_SERVICES_DEF.find(s => s.id === serviceId);
            return res.status(400).json({
                success: false,
                error: `${svcDef?.name || 'This service'} is temporarily Out of Stock. Please try again later or choose another service.`
            });
        }

        let finalAmountPesewas = amount ? Math.round(Number(amount)) : 0;
        let bookingCodeDoc: any = null;

        // Enforce authoritative Agent Access fee when initializing a pre-created agent_unlock order
        if (existingOrderData && isAgentUnlockOrderDoc(existingOrderData)) {
            const authoritativeUnlockAmount = Number(existingOrderData.basePrice || existingOrderData.amount || 0);
            if (authoritativeUnlockAmount > 0) {
                finalAmountPesewas = Math.round(authoritativeUnlockAmount * 100);
            }
        }

        // If this is a booking code purchase, verify booking code from Firestore securely
        if (bookingCodeId) {
            try {
                let bcSnap = await getFirestoreDoc('booking_codes', bookingCodeId);
                if (!bcSnap || !bcSnap.exists) {
                    const activeCodes = await queryActiveBookingCodes(10);
                    if (activeCodes.length > 0) {
                        bcSnap = activeCodes.find((c: any) => c.id === bookingCodeId) || activeCodes[0];
                    }
                }
                
                if (bcSnap && bcSnap.exists) {
                    bookingCodeDoc = bcSnap.data();
                    if (bookingCodeDoc?.active !== false) {
                        const authoritativePriceGHS = Number(bookingCodeDoc.price) || (amount ? Number(amount) / 100 : 20);
                        finalAmountPesewas = Math.round(authoritativePriceGHS * 100);
                    }
                } else if (amount) {
                    finalAmountPesewas = Math.round(Number(amount));
                }

                const bookingTitle = bookingCodeDoc?.title || "VIP Booking Code";
                const bookingBookmaker = bookingCodeDoc?.bookmaker || "SportyBet";
                const bookingOdds = Number(bookingCodeDoc?.odds) || 1.0;
                const orderAmount = finalAmountPesewas / 100;

                // Pre-save pending order in Firestore (without exposing the secret code)
                await setFirestoreDoc('orders', reference, {
                    id: reference,
                    reference,
                    userId: userId || "",
                    customerName: customerName || "Royal Customer",
                    email: email,
                    phone: customerPhone || "",
                    bundle: `BOOKING CODE: ${bookingTitle} (${bookingBookmaker})`,
                    bundleName: bookingTitle,
                    amount: orderAmount,
                    network: "Booking Codes",
                    serviceType: "booking_code",
                    bookingCodeId: bcSnap?.id || bookingCodeId,
                    bookmaker: bookingBookmaker,
                    odds: bookingOdds,
                    status: "pending",
                    paymentStatus: "pending",
                    paymentMethod: "Paystack",
                    createdAt: clientServerTimestamp(),
                    updatedAt: clientServerTimestamp(),
                }, true);
            } catch (fsErr: any) {
                console.warn("[Paystack Init] Firestore booking code check notice:", fsErr.message);
            }
        }

        // If this is an eFootball Coins purchase, verify price from Firestore authoritative catalog
        const efootballProductId = req.body.efootballProductId || metadata?.efootballProductId;
        let efootballProductDoc: any = null;
        if (efootballProductId || metadata?.service === 'efootball') {
            try {
                if (efootballProductId) {
                    const efSnap = await getFirestoreDoc('efootballProducts', efootballProductId);
                    if (efSnap && efSnap.exists) {
                        efootballProductDoc = efSnap.data();
                        if (efootballProductDoc?.price) {
                            // Authoritative price configured by Admin
                            finalAmountPesewas = Math.round(Number(efootballProductDoc.price) * 100);
                        }
                    }
                }

                const orderAmount = finalAmountPesewas / 100;
                const accountIdentifier = req.body.accountIdentifier || metadata?.accountIdentifier || req.body.konamiId || metadata?.konamiId || "";
                const accountIdentifierType = req.body.accountIdentifierType || metadata?.accountIdentifierType || (accountIdentifier.includes('@') ? 'email' : 'konami_id');
                const konamiId = accountIdentifier;
                const efOrderId = req.body.efootballOrderId || metadata?.orderId || metadata?.efootballOrderId || reference;
                
                const rawPlatform = metadata?.platform || req.body.platform || efootballProductDoc?.platformLabel || efootballProductDoc?.platform || 'Android';
                const efPlatform = (rawPlatform === 'ios' || rawPlatform === 'iOS') ? 'iOS' :
                                   (rawPlatform === 'steam' || rawPlatform === 'Steam') ? 'Steam' :
                                   (rawPlatform === 'android' || rawPlatform === 'Android') ? 'Android' : rawPlatform;

                const efCoinAmount = efootballProductDoc?.coinAmount || metadata?.coinAmount || 0;
                const efProductName = efootballProductDoc?.name || metadata?.productName || "eFootball Coins";

                const efPayload = {
                    id: reference,
                    orderId: efOrderId,
                    reference: reference,
                    paystackReference: reference,
                    userId: userId || "",
                    customerId: userId || "",
                    customerName: customerName || metadata?.customerName || "Customer",
                    customerEmail: email,
                    email: email,
                    customerPhone: customerPhone || metadata?.customerPhone || "",
                    phone: customerPhone || metadata?.customerPhone || "",
                    productId: efootballProductId || "",
                    productName: efProductName,
                    bundle: `${efProductName} (${efPlatform})`,
                    bundleName: efProductName,
                    coinAmount: efCoinAmount,
                    platform: efPlatform,
                    accountIdentifier: accountIdentifier,
                    accountIdentifierType: accountIdentifierType,
                    konamiId: konamiId,
                    amount: orderAmount,
                    currency: currency || "GHS",
                    network: "Game Coins",
                    category: "eFootball Coins",
                    serviceType: "efootball",
                    status: "pending",
                    paymentStatus: "PAYMENT_PENDING",
                    fulfillmentStatus: "AWAITING_FULFILLMENT",
                    adminStatus: "AWAITING_FULFILLMENT",
                    paymentMethod: "Paystack",
                    payment_provider: "paystack",
                    createdAt: clientServerTimestamp(),
                    updatedAt: clientServerTimestamp(),
                };

                await setFirestoreDoc('efootballOrders', reference, efPayload, true);
                await setFirestoreDoc('orders', reference, efPayload, true);
                console.log(`[Paystack Init] Registered eFootball Order ${efOrderId} (${reference}) for ${email}, amount: GH¢${orderAmount}`);
            } catch (efFsErr: any) {
                console.warn("[Paystack Init] Firestore efootball order check notice:", efFsErr.message);
            }
        }

        // If this is an Airtime purchase, calculate total authoritatively from Firestore settings
        const isAirtimeRequest = req.body.serviceType === 'airtime' || metadata?.service === 'airtime';
        if (isAirtimeRequest) {
            try {
                let airtimeSettings: any = { enabled: true, serviceCharge: 1.00 };
                const airtimeSettingsSnap = await getCachedPublicSetting('airtime');
                if (airtimeSettingsSnap && airtimeSettingsSnap.exists) {
                    airtimeSettings = { ...airtimeSettings, ...airtimeSettingsSnap.data() };
                }

                if (airtimeSettings.enabled === false) {
                    return res.status(400).json({
                        success: false,
                        error: "Airtime service is currently unavailable. Please check back shortly."
                    });
                }

                const rawAirtimeAmount = Number(req.body.airtimeAmount || metadata?.airtimeAmount || 0);
                if (!rawAirtimeAmount || rawAirtimeAmount < 1) {
                    return res.status(400).json({
                        success: false,
                        error: "Please enter a valid airtime amount of at least GH₵1.00"
                    });
                }

                const serviceCharge = typeof airtimeSettings.serviceCharge === 'number' && airtimeSettings.serviceCharge >= 0
                    ? Number(airtimeSettings.serviceCharge)
                    : 1.00;

                const authoritativeTotalGHS = Number((rawAirtimeAmount + serviceCharge).toFixed(2));
                finalAmountPesewas = Math.round(authoritativeTotalGHS * 100);

                const recipientPhone = req.body.recipientPhone || metadata?.recipientPhone || customerPhone || "";
                const airtimeNetwork = "MTN";

                const airtimePayload = {
                    id: reference,
                    orderId: reference,
                    reference: reference,
                    referenceCode: reference,
                    paystackReference: reference,
                    userId: userId || "",
                    customerId: userId || "",
                    customerName: customerName || metadata?.customerName || "Customer",
                    customerEmail: email,
                    email: email,
                    customerPhone: recipientPhone,
                    phone: recipientPhone,
                    recipientPhone: recipientPhone,
                    network: airtimeNetwork,
                    recipientNetwork: airtimeNetwork,
                    bundle: `MTN Airtime - GH₵${rawAirtimeAmount.toFixed(2)}`,
                    bundleName: `MTN Airtime - GH₵${rawAirtimeAmount.toFixed(2)}`,
                    category: "Airtime",
                    serviceType: "airtime",
                    airtimeAmount: rawAirtimeAmount,
                    serviceFee: serviceCharge,
                    amount: authoritativeTotalGHS,
                    amountSent: authoritativeTotalGHS,
                    currency: currency || "GHS",
                    status: "pending",
                    paymentStatus: "pending",
                    paymentMethod: "Paystack",
                    payment_provider: "paystack",
                    createdAt: clientServerTimestamp(),
                    updatedAt: clientServerTimestamp(),
                };

                await setFirestoreDoc('orders', reference, airtimePayload, true);
                console.log(`[Paystack Init] Registered Airtime Order ${reference} for ${recipientPhone}, airtime: GH¢${rawAirtimeAmount}, fee: GH¢${serviceCharge}, total: GH¢${authoritativeTotalGHS}`);
            } catch (airtimeFsErr: any) {
                console.warn("[Paystack Init] Firestore airtime check notice:", airtimeFsErr.message);
            }
        }

        // Fast Delivery ⚡ verification & metadata persistence (Separated Customer vs Agent)
        const requestedFastDelivery = req.body.fastDelivery === true || metadata?.fastDelivery === true;
        const requestedNetwork = req.body.network || metadata?.network || "";
        const requestedType = req.body.fastDeliveryType || metadata?.fastDeliveryType;

        let isAgentOrder = Boolean(
            req.body.isAgentOrder ||
            metadata?.isAgentOrder ||
            requestedType === "agent" ||
            req.body.agentId ||
            req.body.agent_id ||
            metadata?.agentId ||
            metadata?.agent_id
        );

        let verifiedResult: VerifiedFastDeliveryResult = {
            isFastDelivery: false,
            fastDeliveryType: isAgentOrder ? "agent" : "customer",
            fastDeliveryFee: 0,
            basePrice: Number(req.body.basePrice || metadata?.basePrice || 0),
            finalPrice: Number(req.body.basePrice || metadata?.basePrice || 0),
        };

        try {
            let existingOrder: any = null;
            let existingAgentOrder: any = null;

            if (reference) {
                const existingOrderSnap = await getFirestoreDoc('orders', reference);
                const existingAgentOrderSnap = await getFirestoreDoc('agent_orders', reference);
                if (existingOrderSnap && existingOrderSnap.exists) {
                    existingOrder = existingOrderSnap.data();
                }
                if (existingAgentOrderSnap && existingAgentOrderSnap.exists) {
                    existingAgentOrder = existingAgentOrderSnap.data();
                }
            }

            if (existingAgentOrder || existingOrder?.isAgentOrder || existingOrder?.agent_id || existingOrder?.agentId) {
                isAgentOrder = true;
            }

            const effectiveNetwork = requestedNetwork || existingOrder?.network || existingAgentOrder?.customer_details?.network || "";
            const rawBasePrice = Number(
                existingOrder?.basePrice ||
                existingAgentOrder?.basePrice ||
                existingAgentOrder?.agent_price ||
                req.body.basePrice ||
                metadata?.basePrice ||
                (existingOrder?.amount ? Math.max(0, existingOrder.amount - (existingOrder.fastDeliveryFee || 0)) : 0)
            );

            const existingHiddenFee = existingOrder
                ? (existingOrder.hiddenFee != null
                    ? Number(existingOrder.hiddenFee) || 0
                    : Math.max(0, Number(existingOrder.amount || 0) - Number(existingOrder.basePrice || existingOrder.amount || 0) - Number(existingOrder.fastDeliveryFee || 0)))
                : 0;

            verifiedResult = await verifyFastDeliverySettings({
                requestedFastDelivery,
                network: effectiveNetwork,
                isAgent: isAgentOrder,
                basePrice: rawBasePrice,
            });

            if (reference) {
                if (existingOrder && !isProtectedPaidOrFulfilledState(existingOrder)) {
                    if (verifiedResult.isFastDelivery && rawBasePrice > 0) {
                        const updatedFinalAmount = Math.round((verifiedResult.finalPrice + existingHiddenFee) * 100) / 100;
                        await updateFirestoreDoc('orders', reference, {
                            fastDelivery: true,
                            fastDeliveryType: verifiedResult.fastDeliveryType,
                            fastDeliveryFee: verifiedResult.fastDeliveryFee,
                            basePrice: verifiedResult.basePrice,
                            hiddenFee: existingHiddenFee,
                            finalPrice: updatedFinalAmount,
                            amount: updatedFinalAmount,
                            updatedAt: clientServerTimestamp(),
                        });
                        console.log(`[Paystack Init] Verified Fast Delivery ⚡ (${verifiedResult.fastDeliveryType}) for order ${reference}, fee: GH¢${verifiedResult.fastDeliveryFee}`);
                    } else if (existingOrder.fastDelivery && rawBasePrice > 0) {
                        const updatedFinalAmount = Math.round((verifiedResult.basePrice + existingHiddenFee) * 100) / 100;
                        await updateFirestoreDoc('orders', reference, {
                            fastDelivery: false,
                            fastDeliveryType: verifiedResult.fastDeliveryType,
                            fastDeliveryFee: 0,
                            basePrice: verifiedResult.basePrice,
                            hiddenFee: existingHiddenFee,
                            finalPrice: updatedFinalAmount,
                            amount: updatedFinalAmount,
                            updatedAt: clientServerTimestamp(),
                        });
                    }
                }

                if (existingAgentOrder) {
                    const agentBase = Number(existingAgentOrder.basePrice || existingAgentOrder.agent_price || rawBasePrice);
                    const verifiedAgentResult = await verifyFastDeliverySettings({
                        requestedFastDelivery,
                        network: effectiveNetwork,
                        isAgent: true,
                        basePrice: agentBase,
                    });

                    if (verifiedAgentResult.isFastDelivery) {
                        await updateFirestoreDoc('agent_orders', reference, {
                            fastDelivery: true,
                            fastDeliveryType: "agent",
                            fastDeliveryFee: verifiedAgentResult.fastDeliveryFee,
                            basePrice: verifiedAgentResult.basePrice,
                            finalPrice: verifiedAgentResult.finalPrice,
                            updatedAt: clientServerTimestamp(),
                        });
                        console.log(`[Paystack Init] Verified Fast Delivery ⚡ (agent) for agent_order ${reference}, fee: GH¢${verifiedAgentResult.fastDeliveryFee}`);
                    } else if (existingAgentOrder.fastDelivery) {
                        await updateFirestoreDoc('agent_orders', reference, {
                            fastDelivery: false,
                            fastDeliveryType: "agent",
                            fastDeliveryFee: 0,
                            basePrice: verifiedAgentResult.basePrice,
                            finalPrice: verifiedAgentResult.basePrice,
                            updatedAt: clientServerTimestamp(),
                        });
                    }
                }
            }
        } catch (fdErr: any) {
            console.warn("[Paystack Init] Fast delivery verification notice:", fdErr.message);
        }
        
        const key = getPaystackSecretKey();
        if (!key || (!key.startsWith('sk_') && !key.startsWith('sat_'))) {
            console.error('[Paystack Server Error] PAYSTACK_SECRET_KEY is missing or invalid on server environment.');
            if (reference && (reference.includes('mock') || reference.startsWith('PSTK'))) {
                const fallbackUrl = `${req.body.callback_url}${req.body.callback_url.includes('?') ? '&' : '?'}reference=${req.body.reference}&mock=true`;
                return res.json({ 
                    success: true, 
                    authorization_url: fallbackUrl,
                    warning: `Paystack key missing. Falling back to test mock.`
                });
            }
            return res.status(400).json({ success: false, error: 'Payment could not be initialized. Please try again.' });
        }
        
        console.log(`[Paystack] Initializing transaction for email: ${email}, amount: ${finalAmountPesewas} pesewas, currency: ${currency || "GHS"}`);
        const paystackPayload: any = {
            email,
            amount: finalAmountPesewas, // must be in pesewas / subunits
            reference,
            callback_url,
            currency: currency || "GHS",
            metadata: {
                ...(metadata || {}),
                service: bookingCodeId ? "booking_codes" : (metadata?.service || "orders"),
                ...(verifiedResult.isFastDelivery ? {
                    fastDelivery: true,
                    fastDeliveryType: verifiedResult.fastDeliveryType,
                    fastDeliveryFee: verifiedResult.fastDeliveryFee,
                    basePrice: verifiedResult.basePrice,
                    finalPrice: verifiedResult.finalPrice,
                } : {
                    fastDelivery: false,
                }),
                ...(bookingCodeId ? {
                    bookingCodeId,
                    code_title: bookingCodeDoc?.title || "",
                    bookmaker: bookingCodeDoc?.bookmaker || "",
                    odds: String(bookingCodeDoc?.odds || ""),
                } : {})
            }
        };

        const response = await gatewayHttpClient.post('https://api.paystack.co/transaction/initialize', paystackPayload, {
            headers: {
                Authorization: `Bearer ${key}`,
                'Content-Type': 'application/json'
            }
        });
        
        if (response.data && response.data.status && response.data.data) {
            return res.json({ 
                success: true, 
                authorization_url: response.data.data.authorization_url,
                reference: reference
            });
        } else {
            throw new Error(response.data?.message || 'Invalid response from Paystack API');
        }
    } catch (err: any) {
        const errorDetails = err.response?.data || {};
        const errorMsg = errorDetails.message || err.message || "Payment could not be initialized. Please try again.";
        console.error(`[Paystack Initialization Error]:`, errorDetails || err.message);
        
        if (req.body?.reference && (req.body.reference.includes('mock') || req.body.reference.startsWith('PSTK'))) {
            const fallbackUrl = `${req.body.callback_url}${req.body.callback_url.includes('?') ? '&' : '?'}reference=${req.body.reference}&mock=true`;
            return res.json({ 
                success: true, 
                authorization_url: fallbackUrl
            });
        }
        return res.status(400).json({ success: false, error: errorDetails.message ? errorDetails.message : 'Payment could not be initialized. Please try again.' });
    }
}

app.post('/api/paystack-initialize', handlePaystackInitialize);
app.post('/api/paystack/initialize', handlePaystackInitialize);
app.post('/api/booking-codes/initialize', handlePaystackInitialize);

async function updateFirestoreOrderPaymentStatus(
    reference: string,
    paymentStatus: "success" | "failed" | "cancelled" | "pending" | "requires_review" = "success",
    extraMeta?: Record<string, any>
) {
    try {
        console.log(`[Server Firestore] Updating order ${reference} to paymentStatus: ${paymentStatus}`);
        const resolved = await resolveOrderDocByReference(reference);
        const targetId = resolved.docId || reference;
        const orderSnap = resolved.snap;
        const orderData = resolved.data;
        const agentOrderSnap = await getFirestoreDoc('agent_orders', targetId);
        const agentData = agentOrderSnap?.exists ? agentOrderSnap.data() : null;

        // Guard: Never update or reconstruct a permanently deleted order
        const deleteCheckKeys = [
            reference,
            targetId,
            String(orderData?.reference || '').trim(),
            String(orderData?.paymentReference || '').trim(),
            String(agentData?.paymentReference || '').trim(),
        ].filter(Boolean);
        const deleteTombState = await isOrderTombstonedDurable(deleteCheckKeys);
        if (deleteTombState === 'DELETED') {
            if (paymentStatus === "success") {
                await recordUnmatchedDeletedOrderPayment({
                    orderId: targetId,
                    reference: String(extraMeta?.paymentReference || reference),
                    amountPaidGhs: extraMeta?.amountPaid != null ? Number(extraMeta.amountPaid) : null,
                    paidPesewas: extraMeta?.amountPaid != null ? Math.round(Number(extraMeta.amountPaid) * 100) : null,
                    currency: String(extraMeta?.currency || 'GHS'),
                    paymentTimestamp: String(extraMeta?.paymentTimestamp || new Date().toISOString()),
                    gatewayData: {},
                    source: 'payment_status_sync',
                    reason: 'paid_after_deleted',
                });
            }
            console.warn(`[Deleted Order Guard] Refusing to update or reconstruct deleted order ${targetId}`);
            return;
        }
        if (deleteTombState === 'UNKNOWN') {
            console.warn(`[Deleted Order Guard] Tombstone status UNKNOWN for ${targetId}; leaving order unchanged for retry.`);
            return;
        }

        // Guard: Never downgrade or mark failed/cancelled/requires_review an order already verified as paid/processing/accepted/delivered/completed
        if (orderData && isProtectedPaidOrFulfilledState(orderData)) {
            const curStatus = String(orderData.status || '').toLowerCase().trim();
            const curPs = String(orderData.paymentStatus || '').toLowerCase().trim();
            const isVerifiedProtected =
                curPs === 'success' ||
                curPs === 'paid' ||
                curStatus === 'paid' ||
                curStatus === 'processing' ||
                curStatus === 'accepted' ||
                curStatus === 'delivered' ||
                curStatus === 'completed';
            if (
                (isVerifiedProtected && (paymentStatus === "failed" || paymentStatus === "cancelled" || paymentStatus === "pending" || paymentStatus === "requires_review")) ||
                (paymentStatus === "failed" || paymentStatus === "cancelled" || paymentStatus === "pending")
            ) {
                console.warn(
                    `[Payment Guard] Refusing to overwrite protected order ${targetId} (status=${orderData.status}, paymentStatus=${orderData.paymentStatus}) with ${paymentStatus}`
                );
                return;
            }
        }

        if (orderSnap && orderSnap.exists) {
            const currentStatus = String(orderData?.status || '').toLowerCase().trim();
            let newStatus: string;
            if (paymentStatus === "success") {
                // Preserve active fulfillment progression (processing/accepted/delivered/completed)
                // and preserve declined as declined (flagged paid_after_declined). Never auto-deliver!
                if (currentStatus === 'declined') {
                    newStatus = 'declined';
                } else if (currentStatus === 'processing' || currentStatus === 'accepted' || currentStatus === 'delivered' || currentStatus === 'completed') {
                    newStatus = orderData.status;
                } else {
                    newStatus = "paid";
                }
            } else if (paymentStatus === "requires_review") {
                newStatus = (currentStatus === 'processing' || currentStatus === 'accepted' || currentStatus === 'delivered' || currentStatus === 'completed')
                    ? orderData.status
                    : "requires_review";
            } else if (paymentStatus === "failed") {
                newStatus = "failed";
            } else if (paymentStatus === "cancelled") {
                newStatus = "cancelled";
            } else {
                newStatus = orderData?.status || "pending";
            }

            const orderUpdated = await updateFirestoreDoc('orders', targetId, {
                paymentStatus,
                status: newStatus,
                ...(agentData ? {
                    agentId: agentData.agent_id || orderData?.agentId || orderData?.agent_id,
                    agent_id: agentData.agent_id || orderData?.agent_id || orderData?.agentId,
                    wholesalePrice: agentData.wholesale_price || orderData?.wholesalePrice,
                    wholesale_price: agentData.wholesale_price || orderData?.wholesale_price,
                    agentPrice: agentData.agent_price || orderData?.agentPrice,
                    agent_price: agentData.agent_price || orderData?.agent_price,
                    profit: agentData.profit || orderData?.profit,
                    agent_profit: agentData.profit || orderData?.agent_profit,
                    isAgentOrder: true
                } : {}),
                ...(extraMeta || {}),
                updatedAt: clientServerTimestamp()
            });
            if (orderUpdated) {
                console.log(`[Server Firestore] Updated order ${targetId} to status: ${newStatus}`);
            } else {
                console.error(`[Server Firestore Write FAILED] Order ${targetId} was NOT updated to paymentStatus=${paymentStatus} status=${newStatus} in Firestore. Configure valid Firebase Admin credentials to persist background payment-status updates.`);
            }

            // Instantly grant Agent Access if this was an Agent Unlock order and payment is successful
            if (orderUpdated && paymentStatus === "success" && isAgentUnlockOrderDoc(orderData) && orderData?.userId) {
                await grantAgentAccessIdempotent(String(orderData.userId));
            }
        } else {
            // Never reconstruct a missing/deleted orders document from an orphaned agent_orders record
            console.log(`[Server Firestore] Order document ${targetId} not found in Firestore (refusing to reconstruct).`);
        }

        if (agentOrderSnap && agentOrderSnap.exists) {
            const agentAlreadyPaid = Boolean(
                agentData &&
                (PROTECTED_ORDER_STATUSES.has(String(agentData.status || '').toLowerCase()) ||
                 PROTECTED_PAYMENT_STATUSES.has(String(agentData.paymentStatus || '').toLowerCase()) ||
                 agentData.profit_credited === true)
            );
            if (!(agentAlreadyPaid && (paymentStatus === "failed" || paymentStatus === "cancelled" || paymentStatus === "pending"))) {
                const currentAgentStatus = String(agentData?.status || '').toLowerCase().trim();
                const preservedAgentStatus =
                    paymentStatus === "success"
                        ? (ACTIVE_FULFILLMENT_STATUSES.has(currentAgentStatus) ? agentData?.status : "success")
                        : paymentStatus;
                const agentUpdated = await updateFirestoreDoc('agent_orders', targetId, {
                    status: preservedAgentStatus,
                    paymentStatus: paymentStatus
                });
                if (agentUpdated) {
                    console.log(`[Server Firestore] Successfully updated agent_orders document ${targetId} to status: ${preservedAgentStatus}`);
                } else {
                    console.error(`[Server Firestore Write FAILED] agent_orders/${targetId} was NOT updated to status=${preservedAgentStatus}, paymentStatus=${paymentStatus}.`);
                }
            }
        }

        // Also update efootballOrders collection if present
        try {
            const efOrderSnap = await getFirestoreDoc('efootballOrders', targetId);
            if (efOrderSnap && efOrderSnap.exists) {
                const efData = efOrderSnap.data();
                const efProtected = Boolean(
                    efData &&
                    (PROTECTED_PAYMENT_STATUSES.has(String(efData.paymentStatus || '').toLowerCase()) ||
                     PROTECTED_ORDER_STATUSES.has(String(efData.status || '').toLowerCase()) ||
                     String(efData.fulfillmentStatus || '').toUpperCase() === 'DELIVERED')
                );
                if (efProtected && (paymentStatus === "failed" || paymentStatus === "cancelled" || paymentStatus === "pending")) {
                    console.warn(`[Payment Guard] Refusing to downgrade protected efootballOrders ${targetId} to ${paymentStatus}`);
                } else {
                    const newEfPaymentStatus = paymentStatus === "success" ? "PAID" : (paymentStatus === "failed" ? "FAILED" : (paymentStatus === "cancelled" ? "CANCELLED" : "PAYMENT_PENDING"));
                    const currentEfStatus = String(efData?.status || '').toLowerCase().trim();
                    const newEfStatus = paymentStatus === "success"
                        ? (ACTIVE_FULFILLMENT_STATUSES.has(currentEfStatus) ? efData.status : "paid")
                        : (paymentStatus === "failed" ? "failed" : (paymentStatus === "cancelled" ? "cancelled" : "pending"));
                    const newFulfillmentStatus = paymentStatus === "success"
                        ? (efData?.fulfillmentStatus === "DELIVERED" ? "DELIVERED" : "AWAITING_FULFILLMENT")
                        : efData?.fulfillmentStatus || "AWAITING_FULFILLMENT";

                    await updateFirestoreDoc('efootballOrders', targetId, {
                        paymentStatus: newEfPaymentStatus,
                        status: newEfStatus,
                        fulfillmentStatus: newFulfillmentStatus,
                        adminStatus: newFulfillmentStatus,
                        ...(paymentStatus === "success" && !efData?.paidAt ? { paidAt: clientServerTimestamp() } : {}),
                        updatedAt: clientServerTimestamp()
                    });
                    console.log(`[Server Firestore] Successfully updated efootballOrders document ${targetId} to paymentStatus: ${newEfPaymentStatus}`);
                }
            }
        } catch (efErr: any) {
            console.warn('[Server Firestore] efootballOrders update notice:', efErr?.message);
        }
    } catch (err: any) {
        console.log('[Server Firestore] Notice: Update of Firestore status was not completed:', err.message || err);
    }
}

async function updateFirestoreOrderPaymentSuccess(reference: string) {
    return updateFirestoreOrderPaymentStatus(reference, "success");
}

const gatewayHttpClient = {
    get: (url: string, config?: any) => axios.get(url, config),
    post: (url: string, data?: any, config?: any) => axios.post(url, data, config)
};

async function verifyPaystackReference(reference: string): Promise<{
    status: boolean;
    transientError?: boolean;
    gatewayNotFound?: boolean;
    httpStatus?: number;
    message: string;
    data: any;
}> {
    const key = getPaystackSecretKey();
    if (!key || (!key.startsWith('sk_') && !key.startsWith('sat_'))) {
        console.warn('[Paystack Backend Error] PAYSTACK_SECRET_KEY is missing or invalid in server environment.');
        return {
            status: false,
            transientError: true,
            httpStatus: 503,
            message: 'Paystack secret key is missing or not configured on the server',
            data: {}
        };
    }

    try {
        console.log(`[Paystack Backend] Calling Paystack Verify Transaction API for reference: ${reference}`);
        const response = await gatewayHttpClient.get(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
            headers: { Authorization: `Bearer ${key}` },
            timeout: 15000
        });

        console.log(`[Paystack Backend Response] Status: ${response.status}, Data Status: ${response.data?.data?.status}`);
        return response.data;
    } catch (err: any) {
        const httpStatus = err.response?.status;
        const errorMsg = err.response?.data?.message || err.message || 'Verification failed';
        const isNetworkOrRateLimitOrServer =
            !err.response ||
            err.code === 'ECONNABORTED' ||
            err.code === 'ETIMEDOUT' ||
            err.code === 'ECONNRESET' ||
            err.code === 'ENOTFOUND' ||
            httpStatus === 408 ||
            httpStatus === 429 ||
            (typeof httpStatus === 'number' && httpStatus >= 500);
        const gatewayNotFound = !err.response?.data?.data?.status && (httpStatus === 400 || httpStatus === 404);

        if (gatewayNotFound) {
            console.info(
                `[Paystack Backend] Transaction reference ${reference} not found on gateway yet (httpStatus=${httpStatus}): ${errorMsg}`
            );
        } else {
            console.warn(
                `[Paystack Backend Error] Paystack verify API call error for reference ${reference} (httpStatus=${httpStatus || 'network'}, transient=${isNetworkOrRateLimitOrServer}): ${errorMsg}`
            );
        }
        return {
            status: false,
            transientError: isNetworkOrRateLimitOrServer,
            gatewayNotFound,
            httpStatus,
            message: errorMsg,
            data: err.response?.data?.data || {}
        };
    }
}

// Unified Payment Verification Handler
async function handlePaystackVerificationRequest(req: express.Request, res: express.Response) {
    const rawReference = req.body?.reference || req.body?.orderId || req.body?.trxref || req.query?.reference;
    const reference = rawReference ? String(rawReference).trim() : '';
    console.log(`[Paystack Backend Request] Verification requested for reference: ${reference}`);

    if (!reference) {
        console.error('[Paystack Backend Error] Missing reference in request body or query.');
        return res.status(400).json({
            success: false,
            verified: false,
            error: 'Payment verification failed ❌',
            message: 'Transaction reference is missing.'
        });
    }

    let resolvedOrder: { docId: string; snap: any; data: any } = { docId: reference, snap: null, data: null };

    try {
        resolvedOrder = await resolveOrderDocByReference(reference);
        const resolvedId = resolvedOrder.docId || reference;
        const existingData = resolvedOrder.data;
        const alreadyProtected = isProtectedPaidOrFulfilledState(existingData);

        const existingProvider = String(existingData?.payment_provider || '').trim().toLowerCase();
        const existingMethod = String(existingData?.paymentMethod || '').trim().toLowerCase();
        const requestMethod = String(req.body?.method || req.query?.method || '').trim().toLowerCase();
        const isLegacyKorapayOrder =
            existingProvider === 'korapay' ||
            existingMethod === 'korapay' ||
            requestMethod === 'korapay' ||
            (reference.toUpperCase().startsWith('KORA') && existingProvider !== 'paystack' && existingMethod !== 'paystack');

        if (isLegacyKorapayOrder) {
            console.info(`[Paystack Verify Guard] Skipping Paystack API call for legacy Korapay reference ${reference} (resolvedId=${resolvedId})`);
            return res.status(400).json({
                success: false,
                verified: false,
                unsupportedProvider: true,
                legacyProvider: 'korapay',
                status: existingData?.status || 'legacy',
                paymentMethod: existingData?.paymentMethod || 'Korapay',
                message: 'This transaction belongs to a legacy payment provider (Korapay) that is no longer active.',
                error: 'Legacy Korapay transactions cannot be verified through Paystack. Existing order records remain preserved.'
            });
        }

        let verifyResult = await verifyPaystackReference(reference);
        if (verifyResult?.gatewayNotFound && resolvedOrder?.docId && resolvedOrder.docId !== reference) {
            const fallbackResult = await verifyPaystackReference(resolvedOrder.docId);
            if (fallbackResult.status || !fallbackResult.gatewayNotFound) {
                verifyResult = fallbackResult;
            }
        }
        const paystackData = verifyResult?.data || {};
        const paystackStatus = String(paystackData?.status || '').toLowerCase().trim();

        // 1. Transient API/Network Error or Missing Secret Key: NEVER overwrite order as failed
        if (verifyResult?.transientError) {
            if (alreadyProtected) {
                return res.json({
                    success: true,
                    verified: true,
                    message: "Order already verified and processed ✅",
                    data: paystackData
                });
            }
            return res.status(503).json({
                success: false,
                verified: false,
                retryable: true,
                status: existingData?.status || 'pending',
                error: 'Temporary gateway verification delay. Please retry shortly.'
            });
        }

        // 2. Transaction Pending / In-Flight (e.g. Mobile Money prompt awaiting PIN): Keep PENDING, allow retry
        if (PAYSTACK_PENDING_STATUSES.has(paystackStatus) || (verifyResult?.gatewayNotFound && !paystackStatus)) {
            if (alreadyProtected) {
                return res.json({
                    success: true,
                    verified: true,
                    message: "Order already verified and processed ✅",
                    data: paystackData
                });
            }
            return res.status(202).json({
                success: false,
                verified: false,
                pending: true,
                retryable: true,
                status: paystackStatus || 'pending',
                message: 'Payment is still being confirmed by Paystack. Please wait a moment.'
            });
        }

        // 3. Explicit User Cancellation / Checkout Abandonment: Record CANCELLED cleanly (NOT FAILED)
        if (paystackStatus === 'abandoned') {
            if (alreadyProtected) {
                return res.json({
                    success: true,
                    verified: true,
                    message: "Order already verified and processed ✅",
                    data: paystackData
                });
            }
            if (resolvedOrder.snap && resolvedOrder.snap.exists) {
                await updateFirestoreOrderPaymentStatus(resolvedId, "cancelled", {
                    paymentMethod: existingData?.paymentMethod || "Paystack",
                    payment_provider: "paystack",
                    cancellationReason: paystackData?.gateway_response || 'Payment was cancelled before completion'
                });
            }
            return res.status(200).json({
                success: false,
                verified: false,
                cancelled: true,
                status: 'cancelled',
                error: 'Payment was cancelled before completion.'
            });
        }

        // 4. Strictly check if Paystack verified transaction as successful
        const isSuccess = verifyResult?.status === true && (paystackStatus === 'success' || paystackStatus === 'paid');

        if (!isSuccess) {
            // Critical Guard: If order is already paid/processing/delivered (e.g. via webhook), NEVER mark it failed
            if (alreadyProtected) {
                console.warn(`[Paystack Verify Guard] Order ${resolvedId} already protected (${existingData?.status}). Ignoring non-success verify state: ${paystackStatus}`);
                return res.json({
                    success: true,
                    verified: true,
                    message: "Order already verified and processed ✅",
                    data: paystackData
                });
            }

            console.warn(`[Paystack Backend Unverified] Reference ${reference} explicitly failed: ${paystackStatus || verifyResult?.message || 'failed'}`);
            if (resolvedOrder.snap && resolvedOrder.snap.exists) {
                await updateFirestoreOrderPaymentStatus(resolvedId, "failed", {
                    paymentMethod: existingData?.paymentMethod || "Paystack",
                    payment_provider: "paystack",
                    failureReason: paystackData?.gateway_response || verifyResult?.message || 'Payment failed'
                });
            }

            return res.status(400).json({
                success: false,
                verified: false,
                status: paystackStatus || 'failed',
                error: paystackData?.gateway_response || verifyResult?.message || 'Payment was not completed.'
            });
        }

        // 5. Reference Match Guard
        const gatewayRef = String(paystackData?.reference || '').trim();
        if (gatewayRef) {
            const matchesRequestedRef =
                gatewayRef.toLowerCase() === reference.toLowerCase() ||
                gatewayRef.toLowerCase() === resolvedId.toLowerCase() ||
                (existingData?.paymentReference && gatewayRef.toLowerCase() === String(existingData.paymentReference).toLowerCase());
            if (!matchesRequestedRef) {
                console.warn(`[Paystack Security Alert] Reference mismatch: requested=${reference}, gateway=${gatewayRef}`);
                return res.status(400).json({
                    success: false,
                    verified: false,
                    error: 'Transaction reference mismatch.'
                });
            }
        }

        const amountInMainCurrency = paystackData?.amount ? Number(paystackData.amount) / 100 : 0;
        const currency = (paystackData?.currency || "GHS").toUpperCase();
        const customerEmail = paystackData?.customer?.email || "";
        const customerName = [paystackData?.customer?.first_name, paystackData?.customer?.last_name].filter(Boolean).join(" ").trim() || paystackData?.customer?.name || "";
        const customerPhone = paystackData?.customer?.phone || "";
        const paymentTimestamp = paystackData?.paid_at || new Date().toISOString();

        // 6. Strict Currency Check: Must be GHS
        if (currency !== "GHS") {
            console.warn(`[Paystack Backend Warning] Transaction ${reference} currency mismatch: received ${currency}, expected GHS`);
            return res.status(400).json({
                success: false,
                verified: false,
                error: `Invalid payment currency: ${currency}. Only GHS is accepted.`
            });
        }

        // 7. Strict Underpayment Check (Pesewa Comparison; allow fee pass-through >= expected - 1 pesewa)
        if (!alreadyProtected && existingData && existingData.amount != null) {
            const expectedPesewas = Math.round(Number(existingData.amount) * 100);
            const verifiedPesewas = Math.round(amountInMainCurrency * 100);

            if (expectedPesewas > 0 && verifiedPesewas < expectedPesewas - 1) {
                console.warn(`[Paystack Security Alert] Underpayment on reference ${reference}: paid ${verifiedPesewas} pesewas, expected ${expectedPesewas} pesewas`);
                await updateFirestoreDoc('orders', resolvedId, {
                    paymentStatus: "underpaid",
                    status: "failed",
                    amountPaid: amountInMainCurrency,
                    failureReason: `Underpayment: paid ${amountInMainCurrency} GHS, expected ${existingData.amount} GHS`,
                    updatedAt: clientServerTimestamp()
                });
                return res.status(400).json({
                    success: false,
                    verified: false,
                    status: 'failed',
                    error: `Underpayment detected. Paid ${amountInMainCurrency} GHS, required ${existingData.amount} GHS.`
                });
            }
        }

        // 8. Check booking code reveal even if already verified (idempotent booking code response)
        let revealedBookingCode: any = null;
        const isBookingCode = existingData?.serviceType === 'booking_code' ||
            existingData?.bookingCodeId ||
            reference.startsWith('BC_') ||
            req.body?.bookingCodeId ||
            req.body?.service === 'booking_codes' ||
            paystackData?.metadata?.service === 'booking_codes' ||
            paystackData?.metadata?.bookingCodeId;

        if (alreadyProtected) {
            console.log(`[Paystack Backend] Order ${resolvedId} was already successfully verified and fulfilled.`);
            if (isBookingCode) {
                const purchaseSnap = await getFirestoreDoc('booking_code_purchases', resolvedId);
                if (purchaseSnap && purchaseSnap.exists) {
                    const p = purchaseSnap.data();
                    revealedBookingCode = {
                        id: p.bookingCodeId,
                        code: p.code,
                        title: p.title,
                        bookmaker: p.bookmaker,
                        odds: p.odds,
                        price: p.price,
                        reference: resolvedId
                    };
                }
            }
            if (existingData) {
                await creditReferralIfEligible(resolvedId, existingData);
            }
            return res.json({
                success: true,
                message: "Order already verified and processed ✅",
                verified: true,
                ...(revealedBookingCode ? { serviceType: "booking_code", bookingCode: revealedBookingCode } : {}),
                data: paystackData
            });
        }

        console.log(`[Paystack Backend Success] Reference ${reference} verified! Customer: ${customerEmail || 'Guest'}`);

        // Update/Save verified order details in Firestore
        let unlockedAgent = false;
        try {
            const targetBookingCodeId = existingData?.bookingCodeId ||
                req.body?.bookingCodeId ||
                paystackData?.metadata?.bookingCodeId;

            if (isBookingCode) {
                let bcSnap: any = null;
                if (targetBookingCodeId) {
                    bcSnap = await getFirestoreDoc('booking_codes', targetBookingCodeId);
                }

                if (!bcSnap || !bcSnap.exists) {
                    const activeCodes = await queryActiveBookingCodes(5);
                    if (activeCodes.length > 0) {
                        bcSnap = activeCodes[0];
                    }
                }

                if (bcSnap && bcSnap.exists) {
                    const bcData = bcSnap.data();
                    const realCode = bcData.code || "";

                    revealedBookingCode = {
                        id: bcSnap.id,
                        code: realCode,
                        title: bcData.title || existingData?.bundleName || "VIP Booking Code",
                        bookmaker: bcData.bookmaker || existingData?.bookmaker || "SportyBet",
                        odds: Number(bcData.odds) || Number(existingData?.odds) || 1.0,
                        price: Number(bcData.price) || amountInMainCurrency,
                        reference: resolvedId,
                        description: bcData.description || "",
                    };

                    await setFirestoreDoc('booking_code_purchases', resolvedId, {
                        id: resolvedId,
                        bookingCodeId: bcSnap.id,
                        userId: existingData?.userId || req.body?.userId || "",
                        customerName: customerName || existingData?.customerName || "Royal Customer",
                        customerEmail: customerEmail || existingData?.email || "",
                        customerPhone: customerPhone || existingData?.phone || "",
                        title: bcData.title || "VIP Booking Code",
                        bookmaker: bcData.bookmaker || "SportyBet",
                        code: realCode,
                        odds: Number(bcData.odds) || 1.0,
                        price: amountInMainCurrency || Number(bcData.price) || 0,
                        paymentMethod: "Paystack",
                        paymentReference: reference,
                        status: "paid",
                        verifiedByBackend: true,
                        createdAt: clientServerTimestamp(),
                        verifiedAt: clientServerTimestamp()
                    }, true);

                    await incrementBookingCodePurchases(bcSnap.id);
                }
            }

            const currentStatus = String(existingData?.status || '').toLowerCase().trim();
            const preservedStatus = ACTIVE_FULFILLMENT_STATUSES.has(currentStatus) ? existingData.status : "paid";
            const resolvedMethod = existingData?.paymentMethod === 'momo' ? 'momo' : (existingData?.paymentMethod || "Paystack");

            const orderPayload: any = {
                paymentStatus: "success",
                status: preservedStatus,
                paymentMethod: resolvedMethod,
                payment_provider: "paystack",
                paymentReference: reference,
                currency,
                ...(amountInMainCurrency > 0 ? { amountPaid: amountInMainCurrency } : {}),
                customerDetails: {
                    email: customerEmail,
                    name: customerName,
                    phone: customerPhone
                },
                ...(revealedBookingCode ? {
                    serviceType: "booking_code",
                    bookingCodeId: revealedBookingCode.id,
                    bookingCode: revealedBookingCode.code,
                    code: revealedBookingCode.code,
                    bookmaker: revealedBookingCode.bookmaker,
                    odds: revealedBookingCode.odds,
                } : {}),
                paymentTimestamp,
                verifiedByBackend: true,
                updatedAt: clientServerTimestamp()
            };

            const effectiveAgentUnlockData = existingData || localOrderLedger.get(resolvedId)?.orderData || null;

            // Guard: Never record verified payment or recreate a permanently deleted order.
            // Check tri-state tombstone BEFORE recordVerifiedPayment so DELETED/UNKNOWN fail closed.
            const verifyDeleteKeys = [
                reference,
                resolvedId,
                String(existingData?.reference || '').trim(),
                String(existingData?.paymentReference || '').trim(),
                String(existingData?.paystackReference || '').trim(),
            ].filter(Boolean);
            const verifyTombState = await isOrderTombstonedDurable(verifyDeleteKeys);
            if (verifyTombState === 'DELETED') {
                await recordUnmatchedDeletedOrderPayment({
                    orderId: resolvedId,
                    reference,
                    amountPaidGhs: amountInMainCurrency > 0 ? amountInMainCurrency : null,
                    paidPesewas: amountInMainCurrency > 0 ? Math.round(amountInMainCurrency * 100) : null,
                    currency,
                    paymentTimestamp,
                    gatewayData: paystackData,
                    source: 'verify_payment',
                    reason: 'paid_after_deleted',
                });
                return res.status(409).json({
                    success: false,
                    verified: false,
                    code: 'ORDER_DELETED_PAYMENT_REVIEW',
                    error: 'This order was previously deleted. Your payment has been recorded for administrative review — please contact support.',
                });
            }
            if (verifyTombState === 'UNKNOWN') {
                return res.status(503).json({
                    success: false,
                    verified: false,
                    code: 'ORDER_VERIFICATION_DEFERRED',
                    error: 'Could not confirm order status right now due to a temporary database delay. Your payment remains safe and will be confirmed automatically shortly.',
                });
            }

            recordVerifiedPayment(resolvedId, {
                ...orderPayload,
                orderId: resolvedId
            });

            if (resolvedOrder.snap && resolvedOrder.snap.exists) {
                await updateFirestoreDoc('orders', resolvedId, orderPayload);
                console.log(`[Server Firestore] Order ${resolvedId} updated to paymentStatus: success (status: ${preservedStatus})`);

                if (isAgentUnlockOrderDoc(effectiveAgentUnlockData) && effectiveAgentUnlockData?.userId) {
                    const unlockRes = await grantAgentAccessIdempotent(String(effectiveAgentUnlockData.userId));
                    unlockedAgent = unlockRes.granted;
                }
                await creditReferralIfEligible(resolvedId, existingData);
            } else {
                await setFirestoreDoc('orders', resolvedId, {
                    id: resolvedId,
                    reference: resolvedId,
                    createdAt: clientServerTimestamp(),
                    ...orderPayload
                }, true);
                console.log(`[Server Firestore] Created new verified order ${resolvedId} in Firestore`);
                if (isAgentUnlockOrderDoc(effectiveAgentUnlockData) && effectiveAgentUnlockData?.userId) {
                    const unlockRes = await grantAgentAccessIdempotent(String(effectiveAgentUnlockData.userId));
                    unlockedAgent = unlockRes.granted;
                }
            }

            // Update agent_orders if present
            const agentOrderSnap = await getFirestoreDoc('agent_orders', resolvedId);
            if (agentOrderSnap && agentOrderSnap.exists) {
                const agentData = agentOrderSnap.data();
                const currentAgentStatus = String(agentData?.status || '').toLowerCase().trim();
                const preservedAgentStatus = ACTIVE_FULFILLMENT_STATUSES.has(currentAgentStatus)
                    ? agentData.status
                    : "success";
                await updateFirestoreDoc('agent_orders', resolvedId, {
                    status: preservedAgentStatus,
                    paymentStatus: "success",
                    paymentMethod: "Paystack",
                    payment_provider: "paystack",
                    paymentReference: reference,
                    paymentTimestamp
                });

                await setFirestoreDoc('orders', resolvedId, {
                    agentId: agentData.agent_id,
                    agent_id: agentData.agent_id,
                    wholesalePrice: agentData.wholesale_price,
                    wholesale_price: agentData.wholesale_price,
                    agentPrice: agentData.agent_price,
                    agent_price: agentData.agent_price,
                    profit: agentData.profit,
                    agent_profit: agentData.profit,
                    isAgentOrder: true,
                    ...(agentData.fastDelivery ? {
                        fastDelivery: true,
                        fastDeliveryType: agentData.fastDeliveryType || "agent",
                        fastDeliveryFee: Number(agentData.fastDeliveryFee ?? 1.00),
                        basePrice: Number(agentData.basePrice || agentData.agent_price || 0),
                        finalPrice: Number(agentData.finalPrice || agentData.amount || agentData.agent_price || 0),
                    } : {}),
                }, true);
            }

            // Update booking_code_orders only if it actually exists or this is a booking code order
            try {
                const bcoSnap = await getFirestoreDoc('booking_code_orders', resolvedId);
                if ((bcoSnap && bcoSnap.exists) || isBookingCode) {
                    await setFirestoreDoc('booking_code_orders', resolvedId, {
                        status: "delivered",
                        paymentStatus: "success",
                        ...(revealedBookingCode ? { bookingCode: revealedBookingCode.code } : {}),
                        updatedAt: clientServerTimestamp()
                    }, true);
                }
            } catch (bcoErr: any) {
                console.warn(`[Server Firestore] booking_code_orders update notice for ${resolvedId}:`, bcoErr?.message);
            }

            // Update efootballOrders if present
            try {
                const efOrderSnap = await getFirestoreDoc('efootballOrders', resolvedId);
                if (efOrderSnap && efOrderSnap.exists) {
                    const efData = efOrderSnap.data();
                    await updateFirestoreDoc('efootballOrders', resolvedId, {
                        paymentStatus: "PAID",
                        status: ACTIVE_FULFILLMENT_STATUSES.has(String(efData?.status || '').toLowerCase()) ? efData.status : "paid",
                        fulfillmentStatus: efData?.fulfillmentStatus === "DELIVERED" ? "DELIVERED" : "AWAITING_FULFILLMENT",
                        adminStatus: efData?.fulfillmentStatus === "DELIVERED" ? "DELIVERED" : "AWAITING_FULFILLMENT",
                        paidAt: efData?.paidAt || clientServerTimestamp(),
                        payment_provider: "paystack",
                        paymentMethod: "Paystack",
                        updatedAt: clientServerTimestamp()
                    });
                    console.log(`[Server Firestore] efootballOrders document ${resolvedId} verified as PAID`);
                }
            } catch (efVerifyErr: any) {
                console.warn(`[Server Firestore] efootballOrders verify update notice for ${resolvedId}:`, efVerifyErr?.message);
            }
        } catch (fsErr: any) {
            console.error(`[Server Firestore] Update notice for reference ${reference}:`, fsErr.message);
        }

        return res.json({
            success: true,
            message: "Payment Verified Successfully ✅",
            verified: true,
            verifiedPayment: localVerifiedPayments.get(resolvedId) || {
                orderId: resolvedId,
                status: ACTIVE_FULFILLMENT_STATUSES.has(String(existingData?.status || '').toLowerCase().trim()) ? existingData.status : 'paid',
                paymentStatus: 'success',
                paymentReference: reference,
                amountPaid: amountInMainCurrency,
                paymentTimestamp,
                verifiedByBackend: true
            },
            ...(revealedBookingCode ? {
                serviceType: "booking_code",
                bookingCode: revealedBookingCode
            } : {}),
            ...(unlockedAgent ? { unlockedAgent: true } : {}),
            data: paystackData
        });
    } catch (err: any) {
        const errorDetails = err.response?.data || err.message || 'Unknown error';
        console.error(`[Paystack Backend Verification Exception] Reference ${reference}:`, errorDetails);

        // NEVER overwrite an order as failed on an internal/runtime exception
        if (isProtectedPaidOrFulfilledState(resolvedOrder.data)) {
            return res.json({
                success: true,
                verified: true,
                message: "Order already verified and processed ✅"
            });
        }

        return res.status(503).json({
            success: false,
            verified: false,
            retryable: true,
            error: "Temporary verification error. Your order status has not been marked failed; please retry shortly."
        });
    }
}

app.post('/verify-payment', handlePaystackVerificationRequest);
app.post('/api/verify-payment', handlePaystackVerificationRequest);
app.post('/api/paystack-verify', handlePaystackVerificationRequest);
app.post('/api/paystack/verify', handlePaystackVerificationRequest);
app.post('/api/booking-codes/verify', handlePaystackVerificationRequest);

// Explicit Booking Code Reveal Endpoint
app.post('/api/booking-codes/reveal', async (req, res) => {
    const reference = req.body?.reference || req.query?.reference;
    if (!reference) {
        return res.status(400).json({ success: false, error: 'Transaction reference is required.' });
    }

    try {
        // First check if purchase already recorded in booking_code_purchases
        const purchaseSnap = await getFirestoreDoc('booking_code_purchases', reference);
        if (purchaseSnap && purchaseSnap.exists) {
            const purchaseData = purchaseSnap.data();
            if (purchaseData?.status === 'paid' && purchaseData?.code) {
                return res.json({
                    success: true,
                    verified: true,
                    bookingCode: {
                        id: purchaseData.bookingCodeId,
                        code: purchaseData.code,
                        title: purchaseData.title,
                        bookmaker: purchaseData.bookmaker,
                        odds: purchaseData.odds,
                        price: purchaseData.price,
                        reference: reference
                    }
                });
            }
        }

        // Otherwise verify directly with Paystack
        return handlePaystackVerificationRequest(req, res);
    } catch (err: any) {
        return res.status(400).json({ success: false, error: 'Unable to reveal code.' });
    }
});

const serverPaystackAutoConfirmAdapter: PaystackAutoConfirmAdapter = {
    resolveOrder: async (reference: string) => {
        const resolved = await resolveOrderDocByReference(reference);
        let mergedData = resolved.data;
        if (!mergedData) {
            const agentSnap = await getFirestoreDoc('agent_orders', resolved.docId || reference).catch(() => null);
            if (agentSnap && agentSnap.exists) {
                const a = agentSnap.data() || {};
                mergedData = {
                    id: agentSnap.id || reference,
                    reference: agentSnap.id || reference,
                    paymentReference: a.paymentReference || agentSnap.id || reference,
                    amount: a.finalPrice ?? a.agent_price ?? a.amount,
                    status: a.status || 'pending',
                    paymentStatus: a.paymentStatus || 'pending',
                    isAgentOrder: true,
                    agentId: a.agent_id,
                    agent_id: a.agent_id,
                };
            }
        }
        return { docId: resolved.docId || reference, data: mergedData };
    },
    markPaymentSuccess: async (orderId, payload, existingOrder) => {
        recordVerifiedPayment(orderId, {
            orderId,
            ...payload,
        });
        recordLocalOrder(orderId, {
            ...(existingOrder || {}),
            ...payload,
        });
        await updateFirestoreOrderPaymentStatus(orderId, "success", {
            payment_provider: payload.payment_provider,
            paymentMethod: payload.paymentMethod,
            paymentReference: payload.paymentReference,
            paystackReference: payload.paystackReference,
            verifiedPaymentReference: payload.verifiedPaymentReference,
            amountPaid: payload.amountPaid,
            currency: payload.currency,
            paymentTimestamp: payload.paymentTimestamp,
            verifiedByBackend: true,
            ...(payload.verifiedByWebhook ? { verifiedByWebhook: true } : {}),
            ...(payload.verifiedByReconciler ? { verifiedByReconciler: true } : {}),
            ...(payload.paymentReviewRequired
                ? {
                      paymentReviewRequired: true,
                      paymentReviewReason: payload.paymentReviewReason,
                  }
                : { paymentReviewRequired: false }),
            paidAt: existingOrder?.paidAt || clientServerTimestamp(),
        });
    },
    markRequiresReview: async (orderId, payload, existingOrder) => {
        recordLocalOrder(orderId, {
            ...(existingOrder || {}),
            ...payload,
        });
        await updateFirestoreOrderPaymentStatus(orderId, "requires_review", {
            payment_provider: payload.payment_provider,
            paymentReference: payload.paymentReference,
            amountPaid: payload.amountPaid,
            currency: payload.currency,
            fulfillmentStatus: payload.fulfillmentStatus,
            adminStatus: payload.adminStatus,
            paymentReviewRequired: true,
            paymentReviewReason: payload.paymentReviewReason,
            failureReason: payload.failureReason,
            verifiedByBackend: false,
            ...(payload.verifiedByWebhook ? { verifiedByWebhook: true } : {}),
            ...(payload.verifiedByReconciler ? { verifiedByReconciler: true } : {}),
        });
    },
    markPaymentFailed: async (orderId, reason, existingOrder) => {
        recordLocalOrder(orderId, {
            ...(existingOrder || {}),
            status: 'failed',
            paymentStatus: 'failed',
            failureReason: reason,
        });
        await updateFirestoreOrderPaymentStatus(orderId, "failed", {
            failureReason: reason,
        });
    },
    creditReferralIfEligible,
    isDeletedOrder: async (keys: string[]) => isOrderTombstonedDurable(keys),
    recordUnmatchedPayment: async (params) => {
        await recordUnmatchedDeletedOrderPayment({
            ...params,
        });
    },
};

let paystackReconcileRunning = false;
async function runBackgroundPaystackReconciliation() {
    if (paystackReconcileRunning) return;
    if (!getPaystackSecretKey()) return;
    paystackReconcileRunning = true;
    try {
        const candidatesMap = new Map<string, PendingPaystackCandidate>();
        const cutoffMs = Date.now() - 48 * 60 * 60 * 1000;

        // 1. Recent pending Paystack orders from in-process ledger
        for (const entry of localOrderLedger.values()) {
            const d = entry?.orderData || {};
            if (!entry?.id || isOrderArchivedOrDeleted(d)) continue;
            if (hasLocalOrderTombstone([entry.id, d.id, d.reference, d.paymentReference, d.paystackReference])) continue;
            const createdMs = entry.savedAtMs || extractTimestampMs(d.createdAt) || 0;
            if (createdMs && createdMs < cutoffMs) continue;
            candidatesMap.set(entry.id, {
                id: entry.id,
                paymentReference: d.paymentReference || entry.id,
                amount: d.amount,
                paymentMethod: d.paymentMethod,
                payment_provider: d.payment_provider,
                status: d.status,
                paymentStatus: d.paymentStatus,
                createdAtMs: createdMs || undefined,
                archived: Boolean(d.archived),
                deleted: Boolean(d.deleted || d.isDeleted),
            });
        }

        // 2. When Firebase Admin SDK is configured and quota is not cooling down, also scan recent pending orders in Firestore
        const adminApp = getResolvedAdminApp();
        if (adminApp && !serverFirestoreQuotaGuard.isCoolingDown()) {
            try {
                const { getFirestore: getAdminFirestore } = await import('firebase-admin/firestore');
                const adminDb =
                    fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                        ? getAdminFirestore(adminApp, fbClientConfig.firestoreDatabaseId)
                        : getAdminFirestore(adminApp);
                const snap = await adminDb
                    .collection('orders')
                    .where('paymentStatus', '==', 'pending')
                    .limit(40)
                    .get();
                serverFirestoreQuotaGuard.recordSuccess();
                for (const docSnap of snap.docs) {
                    const d = docSnap.data() || {};
                    const createdMs = extractTimestampMs(d.createdAt) || 0;
                    const tombstoneKeys = [docSnap.id, d.id, d.reference, d.paymentReference, d.paystackReference];
                    if (hasLocalOrderTombstone(tombstoneKeys)) continue;
                    if (shouldSkipReconcilerTombstoneCheck(d, cutoffMs, createdMs)) continue;
                    const recTombState = await isOrderTombstonedDurable(tombstoneKeys);
                    if (recTombState === 'DELETED' || recTombState === 'UNKNOWN') continue;
                    candidatesMap.set(docSnap.id, {
                        id: docSnap.id,
                        paymentReference: d.paymentReference || docSnap.id,
                        amount: d.amount,
                        paymentMethod: d.paymentMethod,
                        payment_provider: d.payment_provider,
                        status: d.status,
                        paymentStatus: d.paymentStatus,
                        createdAtMs: createdMs || undefined,
                        archived: Boolean(d.archived),
                        deleted: Boolean(d.deleted || d.isDeleted),
                    });
                }
            } catch (adminErr: any) {
                if (isServerFirestoreQuotaError(adminErr)) {
                    const { cooldownMs, shouldLog } = serverFirestoreQuotaGuard.recordQuotaExceeded();
                    if (shouldLog) {
                        console.warn(
                            `[Paystack Reconciler] Firestore quota exhausted; backing off Firestore scans for ${Math.round(cooldownMs / 1000)}s (in-process ledger orders continue reconciling).`
                        );
                    }
                } else {
                    console.warn('[Paystack Reconciler] Admin Firestore scan notice:', adminErr?.message || adminErr);
                }
            }
        }

        if (candidatesMap.size === 0) return;
        const summary = await reconcilePendingPaystackOrders({
            candidates: Array.from(candidatesMap.values()),
            verifyTransaction: verifyPaystackReference,
            adapter: serverPaystackAutoConfirmAdapter,
            maxChecksPerRun: 15,
        });
        if (summary.confirmed > 0 || summary.requiresReview > 0) {
            console.log('[Paystack Reconciler Summary]', summary);
        }
    } catch (err: any) {
        console.warn('[Paystack Reconciler Notice]:', err?.message || err);
    } finally {
        paystackReconcileRunning = false;
    }
}

// REST Endpoint: Paystack Webhook Event Receiver (Independent of Customer Browser)
app.post('/api/paystack-webhook', async (req, res) => {
    try {
        const secretKey = getPaystackSecretKey();
        const signature = req.headers['x-paystack-signature'] as string | undefined;

        console.log('[Paystack Webhook] Incoming webhook call with signature header:', signature ? 'Present' : 'None');

        // 1. Strict timing-safe HMAC-SHA512 verification against raw body buffer
        const rawBody = (req as any).rawBody || (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
        const sigCheck = verifyPaystackWebhookSignature(rawBody, signature, secretKey);
        if (!sigCheck.valid) {
            console.warn(`[Paystack Webhook Security Warning] Rejected webhook (${sigCheck.statusCode}): ${sigCheck.message}`);
            return res.status(sigCheck.statusCode).json({ status: false, message: sigCheck.message });
        }
        console.log('[Paystack Webhook] Signature verified successfully.');

        const result = await processPaystackWebhookEvent({
            payload: req.body,
            adapter: serverPaystackAutoConfirmAdapter,
            source: 'webhook',
        });

        console.log(
            `[Paystack Webhook Processed] outcome=${result.outcome} orderId=${result.orderId || 'none'} message=${result.message}`
        );

        return res.status(result.statusCode).json({
            status: result.statusCode < 400,
            outcome: result.outcome,
            ...(result.reviewReason ? { reviewReason: result.reviewReason } : {}),
            message: result.message,
        });
    } catch (err: any) {
        console.error('[Paystack Webhook Exception]:', err.message || err);
        return res.status(500).json({ status: false, error: err.message || 'Internal webhook error' });
    }
});

// Firebase ID Token Verification Helper
async function verifyFirebaseIdToken(authHeader?: string) {
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return null;
    }
    const token = authHeader.split('Bearer ')[1]?.trim();
    if (!token) return null;
    try {
        const decodedToken = await admin.auth().verifyIdToken(token);
        return decodedToken;
    } catch (err: any) {
        console.log('[Firebase Auth] Token verification notice:', err.message);
        return null;
    }
}



// Atomic create-only writer for server-side bundle seeding (never overwrites existing docs)
async function createAdminBundleIfAbsent(
    docId: string,
    data: Record<string, any>,
    idToken: string
): Promise<'created' | 'already_exists'> {
    const adminApp = getResolvedAdminApp();
    if (adminApp) {
        try {
            const { getFirestore: getAdminFirestore, FieldValue } = await import('firebase-admin/firestore');
            const adminDb =
                fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                    ? getAdminFirestore(adminApp, fbClientConfig.firestoreDatabaseId)
                    : getAdminFirestore(adminApp);
            await adminDb.collection('bundles').doc(docId).create({
                ...data,
                createdAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
            });
            return 'created';
        } catch (adminErr: any) {
            const code = adminErr?.code;
            const msg = String(adminErr?.message || '').toUpperCase();
            if (code === 6 || code === 'already-exists' || msg.includes('ALREADY_EXISTS')) {
                return 'already_exists';
            }
            if (!idToken || !isAdminSdkPermissionError(adminErr)) {
                throw adminErr;
            }
            console.warn(`[Admin Seed] Admin SDK returned PERMISSION_DENIED for bundles/${docId}; retrying create-only REST write.`);
        }
    }

    const { baseDocsUrl } = getFirestoreRestBaseUrl();
    const fields: Record<string, any> = {};
    const nowIso = new Date().toISOString();
    const payload = { ...data, createdAt: { __firestoreTimestamp: nowIso }, updatedAt: { __firestoreTimestamp: nowIso } };
    for (const [k, v] of Object.entries(payload)) {
        if (v !== undefined) {
            fields[k] = encodeFirestoreRestValue(v);
        }
    }

    const resp = await axios.patch(
        `${baseDocsUrl}/bundles/${encodeURIComponent(docId)}?currentDocument.exists=false`,
        { fields },
        {
            headers: {
                Authorization: `Bearer ${idToken}`,
                'Content-Type': 'application/json',
            },
            timeout: 12000,
            validateStatus: () => true,
        }
    );

    if (resp.status >= 200 && resp.status < 300) {
        return 'created';
    }
    const errStatus = String(resp.data?.error?.status || '').toUpperCase();
    const errMsg = String(resp.data?.error?.message || '').toUpperCase();
    if (
        resp.status === 409 ||
        errStatus === 'ALREADY_EXISTS' ||
        errStatus === 'FAILED_PRECONDITION' ||
        errMsg.includes('ALREADY EXISTS') ||
        errMsg.includes('DOCUMENT ALREADY EXISTS')
    ) {
        return 'already_exists';
    }
    const err: any = new Error(resp.data?.error?.message || `Bundle seed create failed with status ${resp.status}`);
    err.httpStatus = resp.status;
    throw err;
}

// REST Endpoint: Legacy non-mutating seed notice
app.get('/api/seed-fc', (_req, res) => {
    res.json({
        success: true,
        message: 'Client seeding is disabled. Use authenticated POST /api/admin/seed-bundles.',
    });
});

// REST Endpoint: Concurrency-safe, idempotent admin-only bundle seeding
app.post('/api/admin/seed-bundles', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    try {
        const authUser = await verifyRequestUser(req);
        if (!authUser) {
            return res.status(401).json({ success: false, error: 'Authentication required' });
        }
        if (!isAuthorizedAdminUser(authUser)) {
            return res.status(403).json({ success: false, error: 'Admin authorization required' });
        }

        const catalog = String(req.body?.catalog || '').trim().toLowerCase() as SeedCatalogName;
        const allowedCatalogs: SeedCatalogName[] = ['core_mtn', 'core_airteltigo', 'fc_mobile_points', 'all'];
        if (!allowedCatalogs.includes(catalog)) {
            return res.status(400).json({
                success: false,
                error: `Invalid catalog "${catalog}". Allowed: ${allowedCatalogs.join(', ')}`,
            });
        }

        const idToken = String(req.headers['authorization'] || '').slice(7).trim();
        const candidates = getSeedBundlesForCatalog(catalog);
        const result = await seedBundleCatalogSafely({
            catalogName: catalog,
            candidates,
            lockKey: 'bundles:seed',
            adapter: {
                listAllBundles: async () => {
                    const snap = await clientGetDocs(clientCollection(serverClientDb, 'bundles'));
                    return snap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) }));
                },
                createBundleIfAbsent: (docId, data) => createAdminBundleIfAbsent(docId, data, idToken),
            },
        });

        if (result.created > 0) {
            invalidateServerReadCache('bundles:all');
            invalidateServerReadCache('public:bootstrap');
            lastSeoBundleFetch = 0;
        }

        return res.status(200).json({ success: true, ...result });
    } catch (err: any) {
        console.error('[Admin Seed Bundles Error]:', err?.message || err);
        const statusCode = err?.httpStatus === 401 || err?.httpStatus === 403 ? err.httpStatus : 500;
        return res.status(statusCode).json({
            success: false,
            error: err?.message || 'Failed to seed bundle catalog',
        });
    }
});

// REST Endpoint: Stream Player (Secure Viewer)
app.get('/api/stream/player/:orderId', async (req, res) => {
    const { orderId } = req.params;
    const streamType = req.query.type || 'live';

    const streamUrl = streamType === 'live' 
        ? 'https://cricfy.net/tv-63/' 
        : 'https://www.soccertvhd.com/hesgoal-hes-goal-live-streaming/';

    const html = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <style>
                body, html { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #0c0c0e; }
                iframe { width: 100%; height: 100%; border: none; }
            </style>
            <script>
                document.addEventListener('contextmenu', event => event.preventDefault());
                document.onkeydown = function(e) {
                    if(e.keyCode == 123) return false;
                    if(e.ctrlKey && e.shiftKey && e.keyCode == 'I'.charCodeAt(0)) return false;
                    if(e.ctrlKey && e.shiftKey && e.keyCode == 'C'.charCodeAt(0)) return false;
                    if(e.ctrlKey && e.shiftKey && e.keyCode == 'J'.charCodeAt(0)) return false;
                    if(e.ctrlKey && e.keyCode == 'U'.charCodeAt(0)) return false;
                }
            </script>
        </head>
        <body>
            <iframe src="${streamUrl}" allowfullscreen sandbox="allow-scripts allow-same-origin allow-presentation"></iframe>
        </body>
        </html>
    `;
    res.send(html);
});



// Explicit SEO & Authorization Endpoints
app.get('/sw.js', (req, res) => {
  res.type('application/javascript');
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  const swPath = path.join(process.cwd(), 'public', 'sw.js');
  if (fs.existsSync(swPath)) {
    res.sendFile(swPath);
  } else {
    res.status(404).send('Service worker not found');
  }
});

app.get('/ads.txt', (req, res) => {
  res.type('text/plain');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  const adsFilePath = path.join(process.cwd(), 'public', 'ads.txt');
  if (fs.existsSync(adsFilePath)) {
    res.sendFile(adsFilePath);
  } else {
    res.send('google.com, pub-8226724072918040, DIRECT, f08c47fec0942fa0\n');
  }
});

app.get('/robots.txt', (_req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.send(buildRobotsTxt());
});

// Explicit sitemap routes and trailing slash / extensionless redirects
app.get(['/sitemap', '/sitemap/'], (_req, res) => {
  res.redirect(301, canonicalizeUrl('/sitemap.xml'));
});

app.get(['/sitemap.xml', '/sitemap.xml/'], async (_req, res) => {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    const liveBundles = await getLiveBundlesForSeo();
    return res.send(buildDynamicSitemapXml(liveBundles));
  } catch (err) {
    console.warn('[Sitemap] Dynamic generation fallback notice:', err);
    return res.send(buildDynamicSitemapXml());
  }
});

function getValidApkPath(): { path: string; size: number; mtime: Date; filename: string } | null {
  const candidatePaths = [
    // Preferred current DataGhanaNow release APK
    path.join(process.cwd(), 'public', 'downloads', 'DATAGHANAnow.apk'),
    path.join(process.cwd(), 'dist', 'downloads', 'DATAGHANAnow.apk'),
    path.join(process.cwd(), 'downloads', 'DATAGHANAnow.apk'),
    path.join(process.cwd(), 'android', 'app', 'build', 'outputs', 'apk', 'release', 'DATAGHANAnow.apk'),
    // Legacy King-J-Deals release APK for backward compatibility
    path.join(process.cwd(), 'public', 'downloads', 'King-J-Deals.apk'),
    path.join(process.cwd(), 'dist', 'downloads', 'King-J-Deals.apk'),
    path.join(process.cwd(), 'downloads', 'King-J-Deals.apk'),
    path.join(process.cwd(), 'android', 'app', 'build', 'outputs', 'apk', 'release', 'King-J-Deals.apk'),
    path.join(process.cwd(), 'android', 'app', 'src', 'main', 'assets', 'public', 'downloads', 'King-J-Deals.apk'),
    path.join(process.cwd(), 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk'),
  ];

  for (const apkPath of candidatePaths) {
    try {
      if (fs.existsSync(apkPath)) {
        const stat = fs.statSync(apkPath);
        // A valid APK must be an actual binary file of at least 100KB (typically 5MB - 35MB)
        if (stat.isFile() && stat.size > 100 * 1024) {
          // Verify ZIP magic bytes (0x50, 0x4B, 0x03, 0x04)
          const fd = fs.openSync(apkPath, 'r');
          const buffer = Buffer.alloc(4);
          fs.readSync(fd, buffer, 0, 4, 0);
          fs.closeSync(fd);
          if (buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) {
            return { path: apkPath, size: stat.size, mtime: stat.mtime, filename: path.basename(apkPath) };
          }
        }
      }
    } catch {
      // Continue checking next candidate
    }
  }
  return null;
}

// Direct APK Download Endpoint for DATAGHANAnow.apk and legacy King-J-Deals.apk
app.get([
  '/downloads/DATAGHANAnow.apk', 
  '/download/DATAGHANAnow.apk', 
  '/downloads/King-J-Deals.apk', 
  '/download/King-J-Deals.apk'
], (req, res) => {
  const reqUrl = req.path || '';
  const isLegacy = reqUrl.toLowerCase().includes('king-j-deals');
  const targetFilename = isLegacy ? 'King-J-Deals.apk' : 'DATAGHANAnow.apk';

  // Non-blocking log direct URL download
  try {
    const userAgent = req.get('user-agent') || '';
    const isAndroid = /android/i.test(userAgent);
    clientAddDoc(clientCollection(serverClientDb, 'app_downloads'), {
      customerName: 'Direct Download / Browser Link',
      customerEmail: '',
      customerPhone: '',
      isRegisteredUser: false,
      deviceType: isAndroid ? 'android' : 'desktop',
      platform: isAndroid ? 'Android Mobile' : 'Desktop / Web Browser',
      userAgent: userAgent,
      source: 'direct_url_request',
      downloadUrl: `https://kingjdeals.site/downloads/${targetFilename}`,
      apkName: targetFilename,
      downloadedAt: clientServerTimestamp()
    }).catch(() => {});
  } catch (e) {
    // Non-blocking
  }

  const apkInfo = getValidApkPath();

  if (apkInfo) {
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', `attachment; filename="${apkInfo.filename}"`);
    res.setHeader('Content-Length', apkInfo.size.toString());
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');

    return res.sendFile(apkInfo.path, {
      acceptRanges: true,
      cacheControl: false
    });
  }

  // Fallback response preventing delivery of corrupt/empty stubs that cause package parse errors
  res.status(404).json({
    success: false,
    error: `${targetFilename} release build is not yet deployed or is incomplete.`,
    expectedLocation: `public/downloads/${targetFilename}`,
    expectedFilename: targetFilename,
    downloadUrl: `/downloads/${targetFilename}`,
    instructions: `Please place your signed release APK in public/downloads/${targetFilename}.`
  });
});

// APK Status Endpoint to let frontend & administrators verify APK readiness and exact size
app.get('/api/apk-status', (req, res) => {
  const apkInfo = getValidApkPath();
  if (apkInfo) {
    const sizeMb = (apkInfo.size / (1024 * 1024)).toFixed(1);
    return res.json({
      available: true,
      filename: apkInfo.filename,
      downloadUrl: `/downloads/${apkInfo.filename}`,
      filePresent: true,
      sizeBytes: apkInfo.size,
      sizeFormatted: `${sizeMb} MB`,
      lastModified: apkInfo.mtime.toISOString(),
      path: apkInfo.path
    });
  }

  const primaryPath = path.join(process.cwd(), 'public', 'downloads', 'DATAGHANAnow.apk');
  const legacyPath = path.join(process.cwd(), 'public', 'downloads', 'King-J-Deals.apk');
  const fileExists = fs.existsSync(primaryPath) || fs.existsSync(legacyPath);
  const size = fileExists ? (fs.existsSync(primaryPath) ? fs.statSync(primaryPath).size : fs.statSync(legacyPath).size) : 0;
  const activeName = fs.existsSync(primaryPath) ? 'DATAGHANAnow.apk' : 'King-J-Deals.apk';

  return res.json({
    available: false,
    filename: activeName,
    downloadUrl: `/downloads/${activeName}`,
    filePresent: fileExists,
    sizeBytes: size,
    warning: fileExists && size < 100 * 1024
      ? `Detected file is only ${size} bytes (invalid/incomplete stub). An authentic Android APK is typically 5MB - 35MB.`
      : 'No release APK file detected.',
    expectedLocation: `public/downloads/${activeName}`
  });
});

// Cached Firestore bundle retrieval for SEO server-rendered HTML & public bootstrap
let cachedSeoBundles: any[] = [];
let lastSeoBundleFetch = 0;
async function getLiveBundlesForSeo() {
  const now = Date.now();
  if (cachedSeoBundles.length > 0 && (now - lastSeoBundleFetch) < PUBLIC_BUNDLES_CACHE_TTL_MS) {
    return cachedSeoBundles;
  }
  try {
    const bundles = await getCachedOrFetch(
      'bundles:all',
      PUBLIC_BUNDLES_CACHE_TTL_MS,
      async () => {
        const snap = await clientGetDocs(clientCollection(serverClientDb, "bundles"));
        return snap.docs.map(doc => ({ id: doc.id, ...doc.data() as any }));
      },
      () => cachedSeoBundles
    );
    cachedSeoBundles = bundles;
    lastSeoBundleFetch = now;
  } catch (err: any) {
    if (isServerFirestoreQuotaError(err)) recordUnifiedServerQuotaExceeded();
    console.warn("[SEO Server Bundles] Notice fetching live bundles:", err.message || err);
  }
  return cachedSeoBundles;
}

// React App Serving
async function startServer() {
  console.log("[Startup] Checking payment gateway configuration...");
  const hasPaystackSecret = Boolean(getPaystackSecretKey());
  const hasPaystackPublic = Boolean(getPaystackPublicKey());
  console.log(`[Startup] PAYSTACK_SECRET_KEY Configured: ${hasPaystackSecret ? "YES" : "NO"}`);
  console.log(`[Startup] PAYSTACK_PUBLIC_KEY Configured: ${hasPaystackPublic ? "YES" : "NO"}`);

  const isProd = process.env.NODE_ENV === "production" || (typeof __filename !== 'undefined' && __filename.includes('dist'));

  const isSpaPrivateRoute = (p: string) =>
    p === '/admin' ||
    p.startsWith('/admin/') ||
    p.startsWith('/store/') ||
    p === '/orders' ||
    p.startsWith('/orders/') ||
    p === '/order-history' ||
    p === '/payment-cancelled' ||
    p.startsWith('/auth') ||
    p.startsWith('/login');

  const isAssetOrInternalPath = (p: string) =>
    p.startsWith('/api/') ||
    p.startsWith('/@') ||
    p.startsWith('/src/') ||
    p.startsWith('/node_modules/') ||
    p.startsWith('/assets/') ||
    p.startsWith('/images/') ||
    p.startsWith('/downloads/') ||
    /\.(js|mjs|ts|tsx|css|map|png|jpg|jpeg|webp|gif|svg|ico|woff2?|ttf|eot|json|xml|txt|apk)$/i.test(p);

  const resolveSsrHtml = async (
    reqPath: string,
    template: string
  ): Promise<{ status: number; html: string } | null> => {
    const cleanPath = (reqPath || '/').replace(/\/+$/, '') || '/';

    if (cleanPath === '/blog') {
      return { status: 200, html: renderBlogIndexHtml(template, 'blog') };
    }
    if (cleanPath === '/tutorials') {
      return { status: 200, html: renderBlogIndexHtml(template, 'tutorials') };
    }
    if (cleanPath.startsWith('/blog/')) {
      const slug = cleanPath.slice('/blog/'.length);
      const post = getBlogPostBySlug(slug);
      if (post) {
        return { status: 200, html: renderBlogArticleHtml(template, post) };
      }
      return { status: 404, html: renderNotFoundHtml(template, reqPath) };
    }

    const liveBundles = await getLiveBundlesForSeo();
    const seo = getSeoPageData(cleanPath, liveBundles);
    if (seo) {
      return { status: 200, html: renderSeoHtml(template, seo, liveBundles) };
    }

    if (!isSpaPrivateRoute(cleanPath) && !isAssetOrInternalPath(cleanPath)) {
      return { status: 404, html: renderNotFoundHtml(template, reqPath) };
    }

    return null;
  };

  if (!isProd) {
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: "spa" });

    // SEO Routes, 301 Alias Redirects, Blog SSR & Genuine 404 Middleware in Development
    app.use(async (req, res, next) => {
      if (req.method !== 'GET') return next();
      if (isAssetOrInternalPath(req.path)) return next();

      const redirectTarget = resolveSeoRedirect(req.path);
      if (redirectTarget) {
        return res.redirect(301, redirectTarget);
      }

      try {
        const indexPath = path.join(process.cwd(), 'index.html');
        if (fs.existsSync(indexPath)) {
          let template = fs.readFileSync(indexPath, 'utf8');
          template = await vite.transformIndexHtml(req.url, template);
          const rendered = await resolveSsrHtml(req.path, template);
          if (rendered) {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            return res.status(rendered.status).send(rendered.html);
          }
        }
      } catch (err) {
        console.warn("[Dev SEO Route Middleware Error]", err);
      }
      next();
    });

    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use('/assets', express.static(path.join(distPath, 'assets'), { maxAge: '1y', immutable: true }));
    app.use(express.static(distPath, { maxAge: '1h' }));
    app.get('*', async (req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

      const redirectTarget = resolveSeoRedirect(req.path);
      if (redirectTarget) {
        return res.redirect(301, redirectTarget);
      }

      const indexPath = path.join(distPath, 'index.html');
      const fileExists = fs.existsSync(indexPath);

      if (!fileExists) {
        console.error("[Production HTML Fallback Error] dist/index.html missing at path:", indexPath);
        return res.status(503).json({
          success: false,
          error: "Service Unavailable: Application build output missing (dist/index.html). Please run 'npm run build'.",
          timestamp: new Date().toISOString()
        });
      }

      if (!isAssetOrInternalPath(req.path)) {
        try {
          const template = fs.readFileSync(indexPath, 'utf8');
          const rendered = await resolveSsrHtml(req.path, template);
          if (rendered) {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.status(rendered.status).send(rendered.html);
          }
        } catch (err) {
          console.error("[Prod SEO Serve Error]", err);
        }
      }

      res.sendFile(indexPath, (err) => {
        if (err && !res.headersSent) {
          console.error("[Production HTML sendFile Error]", err);
          res.status(500).json({
            success: false,
            error: "Failed to serve application HTML",
            timestamp: new Date().toISOString()
          });
        }
      });
    });
  }
  app.listen(3000, "0.0.0.0", () => {
    console.log('Server running on 3000');
    if (getPaystackSecretKey()) {
      const reconcileInterval = setInterval(() => {
        void runBackgroundPaystackReconciliation();
      }, PAYSTACK_RECONCILE_INTERVAL_MS);
      if (typeof reconcileInterval.unref === 'function') {
        reconcileInterval.unref();
      }
      console.log(
        `[Paystack Reconciler] Automatic background payment reconciliation enabled (${Math.round(PAYSTACK_RECONCILE_INTERVAL_MS / 1000)}s interval).`
      );
    }
    void (async () => {
      const pgCheck = await testPostgresConnection();
      if (pgCheck.status === 'connected') {
        console.log(
          `[PostgreSQL] Connection check succeeded (SELECT 1 ok in ${pgCheck.latencyMs ?? 0}ms). Firebase remains active for all operations.`
        );
      } else if (pgCheck.status === 'not_configured') {
        console.log(
          '[PostgreSQL] Connection check skipped: DATABASE_URL is not configured in this environment. Firebase remains active for all operations.'
        );
      } else {
        console.error(
          `[PostgreSQL] Connection check failed: ${pgCheck.error || 'Unknown error'}. Firebase remains active for all operations.`
        );
      }
    })();
  });
}

if (process.env.DATAGHANA_DISABLE_AUTOSTART !== '1') {
  startServer();
}

export {
  app,
  serverFirestoreOps,
  serverAdminOrderOps,
  serverAuthOps,
  gatewayHttpClient,
  isProtectedPaidOrFulfilledState,
  resetRateLimits,
  sanitizeOrderForCustomerHistory,
  deriveSeparatedOrderStatuses,
  localOrderLedger,
  localVerifiedPayments,
  recordLocalOrder,
  recordVerifiedPayment,
  recordAdminOrderStatusInLedger,
  serverChristmasOps,
  serverPaymentMethodsOps,
  formatExactFirestoreTimestamp,
  parseExactFirestoreTimestamp
};
