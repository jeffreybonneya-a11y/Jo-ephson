import express from 'express';
import axios from 'axios';
import crypto from 'crypto';
import cors from 'cors';
import path from 'path';
import dotenv from 'dotenv';
import fs from 'fs';
import os from 'os';
import { createServer as createViteServer } from 'vite';
import { getSeoPageData } from './src/data/seoPages';
import { renderSeoHtml } from './src/lib/serverSeoHtml';
import { processUssdRequest } from './src/server/ussd';
import { normalizeGhanaPhone, getGhanaPhoneVariants, phonesMatch } from './src/lib/phoneUtils';
import {
    getMoolreConfig,
    getMoolreReadiness,
    getMoolreStagingAdminEmails,
    isMoolreStagingMode,
} from './server/payments/moolre/moolreConfig';
import {
    MoolreHttpClient,
    defaultMoolreHttpClient,
} from './server/payments/moolre/moolreClient';
import {
    MOOLRE_ADMIN_APP_NAME,
    MoolreStorageUnavailableError,
    OrderLockLease,
    FencingLockError,
    verifyFencingLeaseInTx,
    runWithDistributedOrderLease,
    getMoolreDbAdapter,
    getMoolreFirebaseReadiness,
    initializeMoolreStagingAdminFromEnv,
    isAdminFirestoreConfigured,
    validateFirebaseServiceAccountJson,
    verifyMoolreStagingIdToken,
} from './server/payments/moolre/moolreFirestore';
import { MoolrePaymentService } from './server/payments/moolre/moolrePaymentService';
import { MoolreCallbackService } from './server/payments/moolre/moolreCallbackService';
import { createMoolreRouter } from './server/payments/moolre/moolreRouter';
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
const serverClientApp = isMoolreStagingMode() ? null : initClientApp(fbClientConfig, "server-firestore-app");
const serverClientDb: any = serverClientApp ? getClientFirestore(serverClientApp, fbClientConfig.firestoreDatabaseId) : null;
if (isMoolreStagingMode()) {
    console.log('[Server Firestore] MOOLRE_STAGING_MODE=true: skipped production Firebase client initialization.');
} else {
    console.log(`[Server Firestore] Successfully initialized Firestore database: ${fbClientConfig.firestoreDatabaseId}`);
}

let defaultAdminHasProductionCredentials = false;

function isDefaultAdminFirestoreConfigured(): boolean {
    if (isMoolreStagingMode()) {
        return false;
    }
    return (
        defaultAdminHasProductionCredentials &&
        admin.apps.some((a) => a?.name === '[DEFAULT]')
    );
}

/**
 * Returns true ONLY when explicit MOOLRE_STAGING_MODE=true AND the dedicated
 * `moolre-staging` Firebase Admin app is configured with valid staging credentials.
 * Prevents a non-staging process from ever routing locks/updates to `moolre-staging`.
 */
function isMoolreStagingAdminFirestoreReady(): boolean {
    return isMoolreStagingMode() && isAdminFirestoreConfigured();
}

/**
 * Keeps the existing default Firebase Admin app (`[DEFAULT]`) strictly on the production
 * DataGhanaNow project ID (`fbClientConfig.projectId`). Never attaches a staging service account
 * (different `project_id`) to the default Admin app.
 */
function initializeDefaultFirebaseAdmin(
    projectId: string,
    rawServiceAccount: string | undefined = process.env.FIREBASE_SERVICE_ACCOUNT
): { validProductionCredentials: boolean; reason: string | null } {
    const check = validateFirebaseServiceAccountJson(rawServiceAccount);
    const hasDefaultApp = admin.apps.some((a) => a?.name === '[DEFAULT]');

    if (!check.valid || !check.parsed) {
        defaultAdminHasProductionCredentials = false;
        try {
            if (!hasDefaultApp) {
                admin.initializeApp({ projectId });
            }
        } catch (e) {
            console.warn('[Firebase Admin] Init notice:', e);
        }
        return {
            validProductionCredentials: false,
            reason: check.reason || 'Production FIREBASE_SERVICE_ACCOUNT not configured.',
        };
    }

    const saProjectId = String(check.parsed.project_id || '').trim();
    if (saProjectId !== projectId) {
        // Dedicated staging service account detected: keep default Admin app isolated on live projectId only
        defaultAdminHasProductionCredentials = false;
        try {
            if (!hasDefaultApp) {
                admin.initializeApp({ projectId });
            }
        } catch (e) {
            console.warn('[Firebase Admin] Init notice:', e);
        }
        return {
            validProductionCredentials: false,
            reason: 'FIREBASE_SERVICE_ACCOUNT belongs to a separate staging project; default Admin app remains isolated on production config.',
        };
    }

    try {
        const certCredential = admin.credential.cert(check.parsed as admin.ServiceAccount);
        if (!hasDefaultApp) {
            admin.initializeApp({
                projectId,
                credential: certCredential,
            });
        }
        defaultAdminHasProductionCredentials = true;
        return { validProductionCredentials: true, reason: null };
    } catch (saErr: any) {
        defaultAdminHasProductionCredentials = false;
        const reason = `FIREBASE_SERVICE_ACCOUNT credential validation failed: ${saErr?.message || saErr}`;
        console.error('[Firebase Admin] Service Account error:', reason);
        try {
            if (!hasDefaultApp) {
                admin.initializeApp({ projectId });
            }
        } catch (e) {
            console.warn('[Firebase Admin] Init notice:', e);
        }
        return { validProductionCredentials: false, reason };
    }
}

/**
 * Initializes Moolre's isolated staging Firebase Admin app (`moolre-staging`).
 * Strict project_id from the service account JSON only; refuses production project_id matches.
 */
function initializeFirebaseAdminFromEnv(
    productionProjectId: string = fbClientConfig.projectId,
    rawServiceAccount: string | undefined = process.env.FIREBASE_SERVICE_ACCOUNT
) {
    return initializeMoolreStagingAdminFromEnv({
        rawServiceAccount,
        productionProjectId,
        env: process.env,
        appName: MOOLRE_ADMIN_APP_NAME,
    });
}

if (!isMoolreStagingMode()) {
    initializeDefaultFirebaseAdmin(fbClientConfig.projectId, process.env.FIREBASE_SERVICE_ACCOUNT);
}
initializeFirebaseAdminFromEnv(fbClientConfig.projectId, process.env.FIREBASE_SERVICE_ACCOUNT);

function sanitizeStagingWriteData(data: any, serverTsSentinel: any): Record<string, any> {
    const cleanData: Record<string, any> = { ...data };
    Object.keys(cleanData).forEach((key) => {
        const val = cleanData[key];
        if (val && typeof val === 'object' && val.constructor && val.constructor.name === 'FieldValue') {
            cleanData[key] = serverTsSentinel;
        }
    });
    return cleanData;
}

// Test/runtime extensible Firestore adapter (production uses Firebase Client SDK; staging mode strictly uses moolre-staging Admin DB)
const serverFirestoreOps = {
    getDoc: async (collectionName: string, docId: string): Promise<{ exists: boolean; data: () => any; id: string; ref?: any } | null> => {
        if (isMoolreStagingMode()) {
            const db = await getMoolreDbAdapter();
            const snap = await db.getDoc(collectionName, docId);
            return {
                exists: snap.exists,
                data: () => snap.data() || {},
                id: snap.id,
            };
        }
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
            console.warn(`[Server Firestore] getDoc notice (${collectionName}/${docId}):`, err.message || err);
            return null;
        }
    },
    setDoc: async (collectionName: string, docId: string, data: any, merge = true): Promise<boolean> => {
        if (isMoolreStagingMode()) {
            const db = await getMoolreDbAdapter();
            await db.setDoc(collectionName, docId, sanitizeStagingWriteData(data, db.serverTimestamp()), merge);
            return true;
        }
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
            console.warn(`[Server Firestore] setDoc notice (${collectionName}/${docId}):`, err.message || err);
            return false;
        }
    },
    updateDoc: async (collectionName: string, docId: string, data: any): Promise<boolean> => {
        if (isMoolreStagingMode()) {
            const db = await getMoolreDbAdapter();
            await db.setDoc(collectionName, docId, sanitizeStagingWriteData(data, db.serverTimestamp()), true);
            return true;
        }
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
            console.warn(`[Server Firestore] updateDoc notice (${collectionName}/${docId}):`, err.message || err);
            return serverFirestoreOps.setDoc(collectionName, docId, data, true);
        }
    },
    queryByField: async (collectionName: string, fieldName: string, value: string): Promise<{ exists: boolean; data: () => any; id: string } | null> => {
        if (isMoolreStagingMode()) {
            const db = await getMoolreDbAdapter();
            const rows = await db.queryWhereEqual(collectionName, fieldName, value, 1);
            if (!rows.length) return null;
            return { exists: true, data: () => rows[0].data || {}, id: rows[0].id };
        }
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
        if (isMoolreStagingMode()) {
            const db = await getMoolreDbAdapter();
            const rows = await db.queryWhereEqual(collectionName, fieldName, value, maxResults);
            return rows.map((d) => ({ exists: true, data: () => d.data || {}, id: d.id }));
        }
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
        if (isMoolreStagingMode()) {
            throw new MoolreStorageUnavailableError(
                `Collection scan on "${collectionName}" is disabled in MOOLRE_STAGING_MODE.`
            );
        }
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
        if (isMoolreStagingMode()) {
            return `${collectionName.slice(0, 6)}_stg_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
        }
        return clientDoc(clientCollection(serverClientDb, collectionName)).id;
    },
    incrementField: async (collectionName: string, docId: string, fieldName: string, amount = 1): Promise<void> => {
        if (isMoolreStagingMode()) {
            const db = await getMoolreDbAdapter();
            await db.runTransaction(async (tx) => {
                const ref = db.doc(collectionName, docId);
                tx.set(
                    ref,
                    {
                        [fieldName]: db.increment(amount),
                        updatedAt: db.serverTimestamp(),
                    },
                    { merge: true }
                );
            });
            return;
        }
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
const STAGING_ORDER_LEDGER_FILE = path.join(os.tmpdir(), 'dgn-moolre-staging-order-ledger.json');
const localOrderLedger = new Map<string, { id: string; orderData: any; agentOrderData?: any; savedAtMs: number }>();
const localVerifiedPayments = new Map<string, any>();
const stagingOrderLedger = new Map<string, { id: string; orderData: any; agentOrderData?: any; savedAtMs: number }>();
const stagingVerifiedPayments = new Map<string, any>();

function getActiveOrderLedger() {
    return isMoolreStagingMode() ? stagingOrderLedger : localOrderLedger;
}

function getActiveVerifiedPayments() {
    return isMoolreStagingMode() ? stagingVerifiedPayments : localVerifiedPayments;
}

function getActiveOrderLedgerFile() {
    return isMoolreStagingMode() ? STAGING_ORDER_LEDGER_FILE : ORDER_LEDGER_FILE;
}

function loadLocalLedgerFromDisk() {
    const file = getActiveOrderLedgerFile();
    const orderMap = getActiveOrderLedger();
    const verifiedMap = getActiveVerifiedPayments();
    try {
        if (fs.existsSync(file)) {
            const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (Array.isArray(raw?.orders)) {
                for (const item of raw.orders) {
                    if (item?.id && item?.orderData) {
                        orderMap.set(String(item.id), item);
                    }
                }
            }
            if (Array.isArray(raw?.verified)) {
                for (const v of raw.verified) {
                    if (v?.orderId) {
                        verifiedMap.set(String(v.orderId), v);
                    }
                }
            }
        }
    } catch (err: any) {
        console.warn('[Order Ledger] Load notice:', err?.message || err);
    }
}

function persistLocalLedgerToDisk() {
    const file = getActiveOrderLedgerFile();
    const orderMap = getActiveOrderLedger();
    const verifiedMap = getActiveVerifiedPayments();
    try {
        // Keep bounded to the most recent 1000 entries
        const ordersArr = Array.from(orderMap.values())
            .sort((a, b) => (b.savedAtMs || 0) - (a.savedAtMs || 0))
            .slice(0, 1000);
        const verifiedArr = Array.from(verifiedMap.values()).slice(-1000);
        fs.writeFileSync(file, JSON.stringify({ orders: ordersArr, verified: verifiedArr }), 'utf8');
    } catch (err: any) {
        console.warn('[Order Ledger] Persist notice:', err?.message || err);
    }
}

loadLocalLedgerFromDisk();

function recordLocalOrder(orderId: string, orderData: any, agentOrderData?: any) {
    if (!orderId || !orderData) return;
    getActiveOrderLedger().set(orderId, {
        id: orderId,
        orderData: { ...orderData },
        ...(agentOrderData ? { agentOrderData: { ...agentOrderData } } : {}),
        savedAtMs: Date.now()
    });
    persistLocalLedgerToDisk();
}

function recordVerifiedPayment(orderId: string, verifiedUpdate: Record<string, any>) {
    if (!orderId || !verifiedUpdate) return;
    const orderMap = getActiveOrderLedger();
    const verifiedMap = getActiveVerifiedPayments();
    const existing = verifiedMap.get(orderId) || {};
    const ledgerEntry = orderMap.get(orderId);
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
    verifiedMap.set(orderId, merged);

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
    persistLocalLedgerToDisk();
}

function recordAdminOrderStatusInLedger(orderId: string, statusFields: Record<string, any>) {
    if (!orderId || !statusFields) return;
    const orderMap = getActiveOrderLedger();
    const verifiedMap = getActiveVerifiedPayments();
    const nowIso = new Date().toISOString();
    const ledgerEntry = orderMap.get(orderId);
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

    const existingVerified = verifiedMap.get(orderId);
    if (existingVerified) {
        verifiedMap.set(orderId, {
            ...existingVerified,
            status: statusFields.status ?? existingVerified.status,
            fulfillmentStatus: statusFields.fulfillmentStatus ?? existingVerified.fulfillmentStatus,
            adminStatus: statusFields.adminStatus ?? existingVerified.adminStatus,
            ...(statusFields.fulfillmentUpdatedAtMs != null ? { fulfillmentUpdatedAtMs: statusFields.fulfillmentUpdatedAtMs } : {}),
            updatedAtIso: nowIso,
        });
    }
    persistLocalLedgerToDisk();
}

function findLocalOrderEntry(reference: string) {
    const cleanRef = String(reference || '').trim();
    if (!cleanRef) return null;
    const orderMap = getActiveOrderLedger();
    if (orderMap.has(cleanRef)) {
        return orderMap.get(cleanRef)!;
    }
    for (const entry of orderMap.values()) {
        const d = entry.orderData || {};
        if (
            String(d.paymentReference || '').trim() === cleanRef ||
            String(d.paystackReference || '').trim() === cleanRef ||
            String(d.externalReference || '').trim() === cleanRef ||
            String(d.moolreExternalRef || '').trim() === cleanRef ||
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
    const verifiedMap = getActiveVerifiedPayments();
    const verified = verifiedMap.get(orderId) || (baseData.paymentReference ? verifiedMap.get(String(baseData.paymentReference)) : null);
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

    if (isMoolreStagingMode()) {
        // Strict staging isolation: query moolre-staging ONLY, fail closed if unavailable, NEVER fall back to production or localOrderLedger.
        const dbAdapter = await getMoolreDbAdapter();
        const adminDirect = await dbAdapter.getDoc('orders', cleanRef);
        if (adminDirect && adminDirect.exists) {
            const d = adminDirect.data() || {};
            return {
                docId: cleanRef,
                snap: { exists: true, id: cleanRef, data: () => d },
                data: getMergedOrderData(cleanRef, d),
            };
        }
        const adminSearchFields = ['paymentReference', 'paystackReference', 'externalReference', 'moolreExternalRef', 'reference', 'orderId'];
        for (const field of adminSearchFields) {
            const rows = await dbAdapter.queryWhereEqual('orders', field, cleanRef, 1);
            if (rows.length > 0) {
                const row = rows[0];
                return {
                    docId: row.id,
                    snap: { exists: true, id: row.id, data: () => row.data },
                    data: getMergedOrderData(row.id, row.data),
                };
            }
        }
        return { docId: cleanRef, snap: null, data: null };
    }

    const directSnap = await getFirestoreDoc('orders', cleanRef);
    if (directSnap && directSnap.exists) {
        return { docId: cleanRef, snap: directSnap, data: getMergedOrderData(cleanRef, directSnap.data()) };
    }

    const searchFields = ['paymentReference', 'paystackReference', 'externalReference', 'moolreExternalRef', 'reference', 'orderId'];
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
// Render runs behind a single managed reverse proxy that appends the true peer IP as the rightmost
// X-Forwarded-For entry; trusting 1 proxy hop lets Express derive `req.ip` safely without trusting
// client-supplied leftmost X-Forwarded-For values.
app.set('trust proxy', 1);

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
    allowedHeaders: ['Content-Type', 'Authorization', 'x-paystack-signature', 'x-moolre-signature', 'x-moolre-event-id', 'x-order-token', 'Idempotency-Key', 'Accept']
}));

// Temporary production shutdown: disable customer-accessible Moolre endpoints and callbacks
// in production mode only, keeping MOOLRE_STAGING_MODE=true and all Paystack/order flows intact.
// Re-enable only after production/staging Firebase isolation correction and full verification.
const MOOLRE_PRODUCTION_TEMP_DISABLED = true;
const MOOLRE_TEMP_DISABLED_MESSAGE =
    'Mobile Money direct payment is temporarily unavailable. Please use Paystack to complete your order.';

function isProductionMoolreTemporarilyDisabled(): boolean {
    return MOOLRE_PRODUCTION_TEMP_DISABLED && !isMoolreStagingMode();
}

function sendMoolreTemporarilyDisabled(res: express.Response) {
    return res.status(503).json({
        success: false,
        error: MOOLRE_TEMP_DISABLED_MESSAGE,
    });
}

// Register Moolre Payment Callback with raw body BEFORE global JSON parsing so HMAC-SHA256 verifies exact unparsed bytes
app.post('/api/payments/moolre/callback', express.raw({ type: '*/*' }), (req, res) => {
    if (isProductionMoolreTemporarilyDisabled()) {
        return sendMoolreTemporarilyDisabled(res);
    }
    return moolreCallbackService.handleRawCallback(req, res);
});

app.use(express.json({
    verify: (req: any, res, buf) => {
        req.rawBody = buf;
    }
}));
app.use(express.urlencoded({ extended: true }));

// In strict Moolre staging backend-only mode, block non-staging payment/client/production-facing endpoints
// so production Paystack, production Firestore REST fallbacks, or unrelated storefront routes can never be invoked.
const STAGING_BLOCKED_API_PREFIXES = [
    '/api/paystack-public-key',
    '/api/paystack-initialize',
    '/api/paystack/initialize',
    '/api/paystack-verify',
    '/api/paystack/verify',
    '/api/paystack-webhook',
    '/api/verify-payment',
    '/verify-payment',
    '/api/booking-codes',
    '/api/airtime/orders',
    '/api/result-checker/orders',
    '/api/free-data/claim',
    '/api/ussd',
    '/api/agent-store',
    '/api/admin/settings/christmas',
    '/api/settings/christmas',
    '/downloads',
    '/download',
    '/api/apk-status',
    '/api/stream',
    '/api/seed-fc',
    '/sw.js',
    '/ads.txt',
    '/robots.txt',
    '/sitemap',
    '/sitemap.xml',
];
app.use((req, res, next) => {
    if (!isMoolreStagingMode()) return next();
    const reqPath = String(req.path || '').toLowerCase();
    if (STAGING_BLOCKED_API_PREFIXES.some((prefix) => reqPath === prefix || reqPath.startsWith(prefix + '/'))) {
        return res.status(403).json({
            success: false,
            stagingMode: true,
            error: 'This endpoint is disabled in MOOLRE_STAGING_MODE.',
        });
    }
    return next();
});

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
    const moolreReadiness = getMoolreReadiness();
    const moolreFirebaseReadiness = getMoolreFirebaseReadiness();
    res.json({ 
        status: "ok", 
        service: "King J Deals Gateway", 
        PAYSTACK_SECRET_KEY_CONFIGURED: hasPaystackSecret ? "YES" : "NO",
        PAYSTACK_PUBLIC_KEY_CONFIGURED: hasPaystackPublic ? "YES" : "NO",
        MOOLRE_ENVIRONMENT: moolreReadiness.environment,
        MOOLRE_STAGING_MODE: moolreReadiness.stagingMode ? "YES" : "NO",
        MOOLRE_CONFIGURED: moolreReadiness.collectionConfigured ? "YES" : "NO",
        MOOLRE_CALLBACK_SECRET_CONFIGURED: moolreReadiness.callbackConfigured ? "YES" : "NO",
        MOOLRE_FIREBASE_CONFIGURED: moolreFirebaseReadiness.configured ? "YES" : "NO",
        MOOLRE_STAGING_ADMIN_ALLOWLIST_CONFIGURED: getMoolreStagingAdminEmails().length > 0 ? "YES" : "NO",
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
        const fdSettingSnap = await getFirestoreDoc('settings', 'fast_delivery');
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
        if (err instanceof MoolreStorageUnavailableError) throw err;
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

function getEffectiveAdminEmails(): string[] {
    if (isMoolreStagingMode()) {
        return getMoolreStagingAdminEmails();
    }
    return ADMIN_EMAILS_LIST;
}

const serverAuthOps = {
    verifyIdToken: async (token: string): Promise<any> => {
        if (isMoolreStagingMode()) {
            return verifyMoolreStagingIdToken(token);
        }
        if (admin.apps.length > 0) {
            return admin.auth().verifyIdToken(token);
        }
        return null;
    }
};

async function verifyRequestUser(req: express.Request): Promise<{ uid: string; email: string; phoneNumber: string } | null> {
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
            phoneNumber: String(decoded.phone_number || '').trim()
        };
    } catch (err: any) {
        if (err instanceof MoolreStorageUnavailableError) throw err;
        return null;
    }
}

async function verifyAdminAuth(req: express.Request): Promise<boolean> {
    const user = await verifyRequestUser(req);
    if (!user) return false;
    return getEffectiveAdminEmails().includes(user.email.toLowerCase().trim());
}

async function calculateAuthoritativePrice(params: {
    bundleId?: string;
    recipientNetwork: string;
    isFastDelivery: boolean;
    agentId?: string;
}) {
    let basePrice = 0;
    let wholesalePrice = 0;
    let bundleName = "";
    let dataAmount = "";
    let category = "";
    let agentProfit = 0;
    let agentPrice = 0;

    let bundleDoc: any = null;
    if (params.bundleId) {
        const snap = await getFirestoreDoc('bundles', params.bundleId);
        if (snap && snap.exists) {
            bundleDoc = snap.data();
        }
    }

    if (!bundleDoc) {
        if (isMoolreStagingMode()) {
            const db = await getMoolreDbAdapter();
            const rows = await db.queryWhereEqual('bundles', 'network', params.recipientNetwork, 50);
            const found = rows.find(
                (d) =>
                    d.id === params.bundleId ||
                    (d.data?.name && params.bundleId && String(d.data.name).includes(params.bundleId))
            );
            if (found) {
                bundleDoc = found.data;
            }
        } else {
            try {
                const cRef = clientCollection(serverClientDb, 'bundles');
                const q = clientQuery(cRef, clientWhere('network', '==', params.recipientNetwork), clientLimit(50));
                const snap = await clientGetDocs(q);
                const found = snap.docs.find(d => d.id === params.bundleId || (d.data().name && params.bundleId && d.data().name.includes(params.bundleId)));
                if (found) {
                    bundleDoc = found.data();
                }
            } catch (e) {}
        }
    }

    if (bundleDoc) {
        basePrice = Number(bundleDoc.price) || 0;
        wholesalePrice = Number(bundleDoc.wholesalePrice || bundleDoc.price) || basePrice;
        bundleName = bundleDoc.name || bundleDoc.dataAmount || "";
        dataAmount = bundleDoc.dataAmount || "";
        category = bundleDoc.category || params.recipientNetwork;
    } else {
        bundleName = params.bundleId || params.recipientNetwork;
        basePrice = 0;
    }

    // Check hidden charges from settings/hidden_charges
    let hiddenFee = 0;
    try {
        const hcSnap = await getFirestoreDoc('settings', 'hidden_charges');
        if (hcSnap && hcSnap.exists) {
            const hc = hcSnap.data();
            const net = params.recipientNetwork.toUpperCase();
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
    } catch (e) {
        if (e instanceof MoolreStorageUnavailableError) throw e;
    }

    // Agent Custom Price check if applicable
    let agentDetails: any = null;
    if (params.agentId) {
        try {
            let agentSnap = await getFirestoreDoc('agents', params.agentId);
            if (!agentSnap || !agentSnap.exists) {
                agentSnap = await getFirestoreDoc('agent_stores', params.agentId);
            }
            if (agentSnap && agentSnap.exists) {
                agentDetails = agentSnap.data();
                if (agentDetails.prices && params.bundleId && agentDetails.prices[params.bundleId]) {
                    const customP = Number(agentDetails.prices[params.bundleId]);
                    if (!isNaN(customP) && customP >= wholesalePrice) {
                        basePrice = customP;
                    }
                }
            }
        } catch (e) {
            if (e instanceof MoolreStorageUnavailableError) throw e;
        }
        agentPrice = basePrice;
        agentProfit = Math.max(0, agentPrice - wholesalePrice);
    }

    // Fast Delivery calculation
    const isAgent = Boolean(params.agentId);
    const fdResult = await verifyFastDeliverySettings({
        requestedFastDelivery: params.isFastDelivery,
        network: params.recipientNetwork,
        isAgent: isAgent,
        basePrice: basePrice
    });

    const finalAmount = Math.round((fdResult.finalPrice + hiddenFee) * 100) / 100;

    return {
        bundleDoc,
        basePrice: fdResult.basePrice,
        fastDelivery: fdResult.isFastDelivery,
        fastDeliveryFee: fdResult.fastDeliveryFee,
        fastDeliveryType: fdResult.fastDeliveryType,
        hiddenFee,
        finalAmount,
        wholesalePrice,
        agentPrice,
        agentProfit,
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

        if (!recipientNetwork) {
            return res.status(400).json({ success: false, error: 'recipientNetwork is required' });
        }

        const serviceId = determineServiceId({
            recipientNetwork,
            serviceType: req.body.serviceType,
            bookingCodeId: req.body.bookingCodeId,
            metadata: req.body.metadata,
            bundleName: req.body.bundleName || req.body.bundle,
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
        const isGame = recipientNetwork.includes('FC Mobile') || recipientNetwork.includes('PUBG') || recipientNetwork === 'PC Games';
        
        if (!isGame && (!cleanPhone || !/^0[0-9]{9}$/.test(cleanPhone))) {
            return res.status(400).json({
                success: false,
                error: 'Phone must start with 0 and be 10 digits total (e.g., 05XXXXXXXX)'
            });
        }

        const pricing = await calculateAuthoritativePrice({
            bundleId,
            recipientNetwork,
            isFastDelivery: Boolean(fastDelivery),
            agentId
        });

        const stagingMode = isMoolreStagingMode();
        const stagingDb = stagingMode ? await getMoolreDbAdapter() : null;

        const authUser = await verifyRequestUser(req);
        const generatedRef = stagingMode
            ? 'DGN_STG_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex').toUpperCase()
            : 'DGN_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex').toUpperCase();
        const orderAccessToken = crypto.randomBytes(32).toString('hex');
        const orderId = stagingMode
            ? 'ord_stg_' + Date.now() + '_' + crypto.randomBytes(6).toString('hex')
            : clientDoc(clientCollection(serverClientDb, 'orders')).id;
        const effectivePaymentRef = paymentMethod === 'paystack' ? orderId : generatedRef;

        const customerEmail = (providedEmail && providedEmail.includes('@')) 
            ? providedEmail 
            : (authUser?.email && authUser.email.includes('@') ? authUser.email : (cleanPhone ? `${cleanPhone}@gmail.com` : "customer@gmail.com"));
        const customerName = providedName || (cleanPhone ? `Customer (${cleanPhone})` : "Customer");
        const customerUid = authUser?.uid || (cleanPhone ? `guest_${cleanPhone}` : `guest_${Date.now()}`);
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();

        const serializableOrderData: any = {
            id: orderId,
            reference: orderId,
            paymentReference: effectivePaymentRef,
            orderAccessToken: orderAccessToken,
            email: customerEmail,
            phone: cleanPhone || "",
            network: recipientNetwork,
            bundle: pricing.bundleName ? `${recipientNetwork} ${pricing.bundleName}` : `${recipientNetwork} Bundle`,
            bundleId: bundleId || "",
            amount: pricing.finalAmount,
            basePrice: pricing.basePrice,
            hiddenFee: pricing.hiddenFee,
            finalPrice: pricing.finalAmount,
            fastDelivery: pricing.fastDelivery,
            fastDeliveryFee: pricing.fastDeliveryFee,
            ...(pricing.fastDelivery ? { fastDeliveryType: pricing.fastDeliveryType } : {}),
            status: "pending",
            paymentStatus: "pending",
            paymentMethod: paymentMethod,
            ...(paymentMethod === 'paystack' ? { payment_provider: 'paystack' } : {}),
            userId: customerUid,
            customerName: customerName,
            verifiedByBackend: false,
            ...(referredBy ? { referredBy: String(referredBy).trim().toUpperCase() } : {}),
            ...(fcUserId ? { fcUserId } : {}),
            ...(fcUsername ? { fcUsername } : {}),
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
                    network: recipientNetwork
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
            createdAt: stagingDb ? stagingDb.serverTimestamp() : clientServerTimestamp(),
            updatedAt: stagingDb ? stagingDb.serverTimestamp() : clientServerTimestamp(),
        };

        recordLocalOrder(orderId, { ...serializableOrderData, createdAt: nowIso, updatedAt: nowIso }, serializableAgentOrderData ? { ...serializableAgentOrderData, created_at: nowIso } : undefined);

        let persistedToFirestore = false;
        if (stagingDb) {
            await stagingDb.setDoc('orders', orderId, orderData, false);
            if (serializableAgentOrderData) {
                await stagingDb.setDoc('agent_orders', orderId, {
                    ...serializableAgentOrderData,
                    created_at: stagingDb.serverTimestamp(),
                }, false);
            }
            persistedToFirestore = true;
        } else {
            persistedToFirestore = await setFirestoreDoc('orders', orderId, orderData, false);
            if (serializableAgentOrderData) {
                await setFirestoreDoc('agent_orders', orderId, {
                    ...serializableAgentOrderData,
                    created_at: clientServerTimestamp(),
                }, false);
            }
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
            network: recipientNetwork,
            bundle: serializableOrderData.bundle,
            persistedToFirestore,
            orderDocData: serializableOrderData,
            agentOrderDocData: serializableAgentOrderData
        });
    } catch (err: any) {
        if (err instanceof MoolreStorageUnavailableError) {
            return res.status(503).json({ success: false, error: err.message });
        }
        console.error('[Create Order Error]:', err.message || err);
        return res.status(400).json({ success: false, error: err.message || 'Failed to create order' });
    }
});

const VALID_RESULT_CHECKER_EXAM_TYPES = new Set(['WASSCE', 'BECE', 'NOVDEC']);

const serverResultCheckerOps = {
    getUserDoc: async (uid: string, idToken: string): Promise<{ exists: boolean; data: Record<string, any> }> => {
        if (isDefaultAdminFirestoreConfigured()) {
            const { getFirestore: getAdminFirestore } = await import('firebase-admin/firestore');
            const adminDb =
                fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                    ? getAdminFirestore(admin.app(), fbClientConfig.firestoreDatabaseId)
                    : getAdminFirestore(admin.app());
            const snap = await adminDb.collection('users').doc(uid).get();
            return { exists: snap.exists, data: snap.exists ? (snap.data() || {}) : {} };
        }
        if (idToken) {
            try {
                const { baseDocsUrl } = getFirestoreRestBaseUrl();
                const resp = await axios.get(`${baseDocsUrl}/users/${encodeURIComponent(uid)}`, {
                    headers: { Authorization: `Bearer ${idToken}` },
                    timeout: 8000,
                    validateStatus: () => true,
                });
                if (resp.status === 200 && resp.data?.fields) {
                    const parsed = parseFirestoreRestDocument(resp.data);
                    if (parsed) {
                        return { exists: true, data: parsed.data || {} };
                    }
                }
            } catch (err: any) {
                console.warn('[Result Checker] User lookup notice:', err?.message || err);
            }
        }
        const snap = await serverFirestoreOps.getDoc('users', uid);
        return { exists: Boolean(snap?.exists), data: snap?.exists ? (snap.data() || {}) : {} };
    },
    createOrderDoc: async (
        collectionName: string,
        docId: string,
        data: Record<string, any>,
        idToken: string
    ): Promise<boolean> => {
        if (isDefaultAdminFirestoreConfigured()) {
            try {
                const { getFirestore: getAdminFirestore, Timestamp: AdminTimestamp } = await import('firebase-admin/firestore');
                const adminDb =
                    fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                        ? getAdminFirestore(admin.app(), fbClientConfig.firestoreDatabaseId)
                        : getAdminFirestore(admin.app());
                const payload: Record<string, any> = {};
                for (const [key, value] of Object.entries(data)) {
                    if (value === undefined) continue;
                    if (value && typeof value === 'object' && (value as any).__firestoreTimestamp) {
                        payload[key] = AdminTimestamp.fromDate(new Date(String((value as any).__firestoreTimestamp)));
                    } else {
                        payload[key] = value;
                    }
                }
                await adminDb.collection(collectionName).doc(docId).create(payload);
                return true;
            } catch (err: any) {
                console.error(`[Result Checker] Admin create failed (${collectionName}/${docId}):`, err?.message || err);
                return false;
            }
        }

        if (idToken) {
            try {
                const { baseDocsUrl } = getFirestoreRestBaseUrl();
                const fields: Record<string, any> = {};
                for (const [key, value] of Object.entries(data)) {
                    const encoded = encodeFirestoreRestValue(value);
                    if (encoded !== undefined) {
                        fields[key] = encoded;
                    }
                }
                const resp = await axios.post(
                    `${baseDocsUrl}/${encodeURIComponent(collectionName)}?documentId=${encodeURIComponent(docId)}`,
                    { fields },
                    {
                        headers: {
                            Authorization: `Bearer ${idToken}`,
                            'Content-Type': 'application/json',
                        },
                        timeout: 10000,
                        validateStatus: () => true,
                    }
                );
                if (resp.status >= 200 && resp.status < 300) {
                    return true;
                }
                console.error(
                    `[Result Checker] REST create rejected (${collectionName}/${docId}): HTTP ${resp.status}`,
                    resp.data?.error?.message || ''
                );
                return false;
            } catch (err: any) {
                console.error(`[Result Checker] REST create failed (${collectionName}/${docId}):`, err?.message || err);
                return false;
            }
        }

        return false;
    },
};

// REST Endpoint: Authenticated Results Checker Order Creation (WASSCE, BECE, NOVDEC) with Authoritative Pricing
app.post('/api/result-checker/orders', async (req, res) => {
    try {
        if (isMoolreStagingMode()) {
            return res.status(403).json({
                success: false,
                stagingMode: true,
                error: 'Results Checker orders are disabled in MOOLRE_STAGING_MODE.',
            });
        }

        const authHeader = req.headers.authorization || '';
        const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const authUser = await verifyRequestUser(req);
        if (!authUser || !authUser.uid) {
            return res.status(401).json({
                success: false,
                error: 'Please sign in before purchasing Results Checkers.',
            });
        }

        const paymentMethodRaw = String(req.body?.paymentMethod || 'paystack').trim().toLowerCase();
        if (paymentMethodRaw === 'moolre') {
            return sendMoolreTemporarilyDisabled(res);
        }
        if (paymentMethodRaw !== 'paystack') {
            return res.status(400).json({
                success: false,
                error: 'Paystack is the only active payment method for Results Checkers.',
            });
        }

        const stocked = await isServiceStocked('checkers');
        if (!stocked) {
            return res.status(400).json({
                success: false,
                error: 'WAEC Results Checker is temporarily Out of Stock. Please try again later.',
            });
        }

        const examType = String(req.body?.examType || '').trim().toUpperCase();
        if (!VALID_RESULT_CHECKER_EXAM_TYPES.has(examType)) {
            return res.status(400).json({
                success: false,
                error: 'Please select a valid exam type (WASSCE, BECE, or NOVDEC).',
            });
        }

        const rawQty = Number(req.body?.quantity);
        if (!Number.isInteger(rawQty) || rawQty < 1 || rawQty > 100) {
            return res.status(400).json({
                success: false,
                error: 'Quantity must be a whole number between 1 and 100.',
            });
        }

        const phoneClean = String(req.body?.phone || '').replace(/\s+/g, '').trim();
        if (!/^\d{10,15}$/.test(phoneClean)) {
            return res.status(400).json({
                success: false,
                error: 'Please enter a valid recipient mobile number (10 to 15 digits).',
            });
        }

        const requestedAgentId = typeof req.body?.agentContextId === 'string'
            ? req.body.agentContextId.trim()
            : '';

        // Load authoritative pricing and charges from Firestore
        const [rcSnap, hcSnap, userRes] = await Promise.all([
            serverFirestoreOps.getDoc('settings', 'results_checker'),
            serverFirestoreOps.getDoc('settings', 'hidden_charges'),
            serverResultCheckerOps.getUserDoc(authUser.uid, idToken),
        ]);

        const rcSettings = rcSnap?.exists ? (rcSnap.data() || {}) : {};
        const retailUnitPrice = typeof rcSettings.pricePerChecker === 'number' && rcSettings.pricePerChecker > 0
            ? Number(rcSettings.pricePerChecker)
            : 25;
        const wholesaleUnitPrice = typeof rcSettings.wholesalePrice === 'number' && rcSettings.wholesalePrice > 0
            ? Number(rcSettings.wholesalePrice)
            : 19;

        const hcSettings = hcSnap?.exists ? (hcSnap.data() || {}) : {};
        const retailUnitCharge = typeof hcSettings.retailResultsCheckerCharge === 'number'
            ? Number(hcSettings.retailResultsCheckerCharge)
            : (typeof hcSettings.resultsCheckerCharge === 'number' ? Number(hcSettings.resultsCheckerCharge) : 0);
        const wholesaleUnitCharge = typeof hcSettings.wholesaleResultsCheckerCharge === 'number'
            ? Number(hcSettings.wholesaleResultsCheckerCharge)
            : 0;
        const agentStoreCharge = typeof hcSettings.agentStoreCharge === 'number'
            ? Number(hcSettings.agentStoreCharge)
            : 0;

        let agentDetails: Record<string, any> | null = null;
        if (requestedAgentId) {
            let agentSnap = await serverFirestoreOps.getDoc('agent_stores', requestedAgentId);
            if (!agentSnap || !agentSnap.exists) {
                agentSnap = await serverFirestoreOps.getDoc('agents', requestedAgentId);
            }
            if (agentSnap && agentSnap.exists) {
                agentDetails = agentSnap.data() || {};
            }
        }

        const isAgentUser = Boolean(userRes.exists && userRes.data?.isAgent);
        const isWholesaleContext = Boolean(agentDetails || isAgentUser);

        let unitPrice = isWholesaleContext ? wholesaleUnitPrice : retailUnitPrice;
        if (agentDetails) {
            const customRcPrice = agentDetails.prices?.results_checker;
            if (typeof customRcPrice === 'number' && Number.isFinite(customRcPrice) && customRcPrice >= wholesaleUnitPrice) {
                unitPrice = customRcPrice;
            }
        }

        const unitCharge = isWholesaleContext ? wholesaleUnitCharge : retailUnitCharge;
        const baseTotal = Math.round(unitPrice * rawQty * 100) / 100;
        const unitSurchargeTotal = Math.round(unitCharge * rawQty * 100) / 100;
        const agentStoreFee = agentDetails ? Math.round(agentStoreCharge * 100) / 100 : 0;
        const hiddenFeeTotal = Math.round((unitSurchargeTotal + agentStoreFee) * 100) / 100;
        const finalAmount = Math.round((baseTotal + hiddenFeeTotal) * 100) / 100;

        if (!Number.isFinite(finalAmount) || finalAmount <= 0) {
            return res.status(400).json({
                success: false,
                error: 'Invalid Results Checker order amount.',
            });
        }

        const orderId = clientDoc(clientCollection(serverClientDb, 'orders')).id;
        const orderAccessToken = crypto.randomBytes(32).toString('hex');
        const nowIso = new Date().toISOString();

        const rawEmail = authUser.email || (userRes.exists ? String(userRes.data?.email || '') : '');
        const customerEmail = rawEmail && /^[^@]+@[^@]+\.[^@]+$/.test(rawEmail)
            ? rawEmail
            : `${phoneClean}@customer.dataghananow.com`;
        const customerName =
            (userRes.exists && (userRes.data?.fullName || userRes.data?.displayName)) ||
            `Customer (${phoneClean})`;
        const bundleLabel = `${examType} Results Checker (x${rawQty})`;

        const serializableOrderData: Record<string, any> = {
            id: orderId,
            reference: orderId,
            paymentReference: orderId,
            orderAccessToken,
            email: customerEmail,
            phone: phoneClean,
            customerPhone: phoneClean,
            network: 'RESULTS CHECKER',
            bundle: bundleLabel,
            serviceType: 'results_checker',
            examType,
            quantity: rawQty,
            amount: finalAmount,
            basePrice: baseTotal,
            hiddenFee: hiddenFeeTotal,
            finalPrice: finalAmount,
            status: 'pending',
            paymentStatus: 'pending',
            paymentMethod: 'paystack',
            payment_provider: 'paystack',
            userId: authUser.uid,
            customerName,
            verifiedByBackend: false,
        };

        let serializableAgentOrderData: Record<string, any> | null = null;
        if (agentDetails) {
            const effectiveAgentId = String(agentDetails.id || requestedAgentId);
            const wholesaleTotal = Math.round(wholesaleUnitPrice * rawQty * 100) / 100;
            const agentProfit = Math.max(0, Math.round((baseTotal - wholesaleTotal) * 100) / 100);
            const agentName = String(agentDetails.agent_name || 'Agent');

            serializableOrderData.isAgentOrder = true;
            serializableOrderData.agentId = effectiveAgentId;
            serializableOrderData.agent_id = effectiveAgentId;
            serializableOrderData.agentName = agentName;
            serializableOrderData.agent_name = agentName;
            serializableOrderData.wholesalePrice = wholesaleTotal;
            serializableOrderData.wholesale_price = wholesaleTotal;
            serializableOrderData.agentPrice = baseTotal;
            serializableOrderData.agent_price = baseTotal;
            serializableOrderData.profit = agentProfit;
            serializableOrderData.agent_profit = agentProfit;
            serializableOrderData.profitAwarded = false;
            serializableOrderData.profit_credited = false;

            serializableAgentOrderData = {
                id: orderId,
                agent_id: effectiveAgentId,
                customer_details: {
                    name: customerName,
                    email: customerEmail,
                    phone: phoneClean,
                    network: 'RESULTS CHECKER',
                    examType,
                    quantity: rawQty,
                },
                wholesale_price: wholesaleTotal,
                agent_price: baseTotal,
                profit: agentProfit,
                status: 'pending',
                paymentStatus: 'pending',
                paymentReference: orderId,
                profit_credited: false,
            };
        }

        const orderWritePayload = {
            ...serializableOrderData,
            createdAt: { __firestoreTimestamp: nowIso },
            updatedAt: { __firestoreTimestamp: nowIso },
        };

        const persistedToFirestore = await serverResultCheckerOps.createOrderDoc(
            'orders',
            orderId,
            orderWritePayload,
            idToken
        );

        if (!persistedToFirestore) {
            return res.status(500).json({
                success: false,
                error: 'Could not create Results Checker order.',
            });
        }

        if (serializableAgentOrderData) {
            await serverResultCheckerOps.createOrderDoc(
                'agent_orders',
                orderId,
                {
                    ...serializableAgentOrderData,
                    created_at: { __firestoreTimestamp: nowIso },
                },
                idToken
            ).catch((agentErr: any) => {
                console.warn('[Result Checker] agent_orders write notice:', agentErr?.message || agentErr);
            });
        }

        recordLocalOrder(
            orderId,
            { ...serializableOrderData, createdAt: nowIso, updatedAt: nowIso },
            serializableAgentOrderData ? { ...serializableAgentOrderData, created_at: nowIso } : undefined
        );

        return res.status(200).json({
            success: true,
            orderId,
            orderAccessToken,
            reference: orderId,
            paymentReference: orderId,
            examType,
            quantity: rawQty,
            amount: finalAmount,
            basePrice: baseTotal,
            hiddenFee: hiddenFeeTotal,
            customerEmail,
            customerPhone: phoneClean,
            network: 'RESULTS CHECKER',
            bundle: bundleLabel,
            persistedToFirestore: true,
            orderDocData: serializableOrderData,
            agentOrderDocData: serializableAgentOrderData,
        });
    } catch (err: any) {
        console.error('[Result Checker Create Order Error]:', err?.message || err);
        return res.status(500).json({
            success: false,
            error: 'Could not create Results Checker order.',
        });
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

        const orderSnap = await getFirestoreDoc('orders', orderId);
        const rawData = (orderSnap && orderSnap.exists) ? orderSnap.data() : findLocalOrderEntry(orderId)?.orderData;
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
        if (err instanceof MoolreStorageUnavailableError) {
            return res.status(503).json({ success: false, error: err.message });
        }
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
        ...(data.fcUserId ? { fcUserId: String(data.fcUserId) } : {}),
        ...(data.fcUsername ? { fcUsername: String(data.fcUsername) } : {}),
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
        for (const entry of getActiveOrderLedger().values()) {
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
        if (err instanceof MoolreStorageUnavailableError) {
            return res.status(503).json({ success: false, error: err.message });
        }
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

        // 1. Query by authenticated uid across orders & efootballOrders
        for (const col of ['orders', 'efootballOrders']) {
            const byUid = await serverFirestoreOps.queryAllByField(col, 'userId', uid, 200);
            byUid.forEach((d) => rawDocs.push({ id: d.id, data: d.data() }));
            if (col === 'efootballOrders') {
                const byCustId = await serverFirestoreOps.queryAllByField(col, 'customerId', uid, 200);
                byCustId.forEach((d) => rawDocs.push({ id: d.id, data: d.data() }));
            }
        }

        // 2. Query by verified email across email / customerEmail / userEmail (covering guest orders placed with same email)
        if (verifiedEmailLower) {
            const emailVariants = Array.from(new Set([rawEmail.trim(), verifiedEmailLower].filter(Boolean)));
            for (const col of ['orders', 'efootballOrders']) {
                for (const emailVal of emailVariants) {
                    for (const field of ['email', 'customerEmail', 'userEmail']) {
                        const matched = await serverFirestoreOps.queryAllByField(col, field, emailVal, 150);
                        matched.forEach((d) => rawDocs.push({ id: d.id, data: d.data() }));
                    }
                }
            }
        }

        // 3. Query by verified phone linked to this user's own account (syncs pre-login guest orders for same phone)
        if (verifiedAccountPhone) {
            const phoneMatched = await queryOrdersByPhoneVariants(verifiedAccountPhone);
            rawDocs.push(...phoneMatched);
        }

        for (const entry of getActiveOrderLedger().values()) {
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
        if (err instanceof MoolreStorageUnavailableError) {
            return res.status(503).json({ success: false, error: err.message });
        }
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
        if (!getEffectiveAdminEmails().includes(authUser.email.toLowerCase().trim())) {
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
        if (err instanceof MoolreStorageUnavailableError) {
            return res.status(503).json({ success: false, error: err.message });
        }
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
        if (!getEffectiveAdminEmails().includes(authUser.email.toLowerCase().trim())) {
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
        if (err instanceof MoolreStorageUnavailableError) {
            return res.status(503).json({ success: false, error: err.message });
        }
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
    authUser: { uid: string; email: string }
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
    const isAdminCaller = getEffectiveAdminEmails().includes(authUser.email.toLowerCase().trim());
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
        let foundAgent: { id: string; agent_name: string; agent_slug: string; prices: Record<string, any> } | null = null;
        let querySucceeded = false;

        // 1. If default production Firebase Admin credentials are configured, query /agents directly
        if (isDefaultAdminFirestoreConfigured()) {
            try {
                const { getFirestore: getAdminFirestore } = await import('firebase-admin/firestore');
                const adminDb = fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                    ? getAdminFirestore(admin.app(), fbClientConfig.firestoreDatabaseId)
                    : getAdminFirestore(admin.app());
                for (const candidate of slugCandidates) {
                    const adminSnap = await adminDb.collection('agents').where('agent_slug', '==', candidate).limit(1).get();
                    if (!adminSnap.empty) {
                        const docSnap = adminSnap.docs[0];
                        const docData = docSnap.data() || {};
                        foundAgent = {
                            id: docSnap.id,
                            agent_name: String(docData.agent_name || 'Agent'),
                            agent_slug: String(docData.agent_slug || candidate),
                            prices: docData.prices || {},
                        };
                        break;
                    }
                }
                querySucceeded = true;
            } catch (adminErr: any) {
                console.warn('[Agent Store] Admin SDK fallback notice:', adminErr?.message || adminErr);
            }
        }

        // 2. Query sanitized public /agent_stores collection via serverClientDb
        if (!foundAgent) {
            try {
                const storeCol = clientCollection(serverClientDb, 'agent_stores');
                for (const candidate of slugCandidates) {
                    const q = clientQuery(storeCol, clientWhere('agent_slug', '==', candidate), clientLimit(1));
                    const snap = await clientGetDocs(q);
                    if (!snap.empty) {
                        const docSnap = snap.docs[0];
                        const docData = docSnap.data() || {};
                        foundAgent = {
                            id: docData.id || docSnap.id,
                            agent_name: String(docData.agent_name || 'Agent'),
                            agent_slug: String(docData.agent_slug || candidate),
                            prices: docData.prices || {},
                        };
                        break;
                    }
                }
                querySucceeded = true;
            } catch (storeErr: any) {
                console.warn('[Agent Store] public agent_stores query notice:', storeErr?.message || storeErr);
            }
        }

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
                    }
                }
            }
        }

        if (foundAgent) {
            // Strict data sanitization: strictly NO momo_number, momo_name, or profit_balance returned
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
    } catch (e) {
        if (e instanceof MoolreStorageUnavailableError) throw e;
    }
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

// GET /api/service-status
app.get('/api/service-status', async (req, res) => {
    try {
        const docs = await serverFirestoreOps.listCollection('service_status', 50);
        const statusMap: Record<string, any> = {};
        for (const s of ALL_SERVICES_DEF) {
            statusMap[s.id] = {
                serviceId: s.id,
                serviceName: s.name,
                status: 'in_stock',
                updatedAt: null
            };
        }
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
        return res.json({ success: true, statuses: statusMap });
    } catch (err: any) {
        if (err instanceof MoolreStorageUnavailableError) {
            return res.status(503).json({ success: false, error: err.message });
        }
        console.error('[Service Status Get Error]:', err.message || err);
        const fallback: Record<string, any> = {};
        for (const s of ALL_SERVICES_DEF) {
            fallback[s.id] = { serviceId: s.id, serviceName: s.name, status: 'in_stock' };
        }
        return res.json({ success: true, statuses: fallback });
    }
});

// PATCH /api/admin/service-status/:serviceId
app.patch('/api/admin/service-status/:serviceId', async (req, res) => {
    try {
        const authUser = await verifyRequestUser(req);
        if (!authUser) {
            return res.status(401).json({ success: false, error: 'Authentication required' });
        }
        if (!getEffectiveAdminEmails().includes(authUser.email.toLowerCase().trim())) {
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

        return res.json({ success: true, serviceId, status });
    } catch (err: any) {
        if (err instanceof MoolreStorageUnavailableError) {
            return res.status(503).json({ success: false, error: err.message });
        }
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
        let liveGatewayChecks = 0;
        const MAX_LIVE_CHECKS = 10;

        if (isMoolreStagingAdminFirestoreReady()) {
            await moolrePaymentService.reconcilePendingEvents().catch((reconcileErr: any) => {
                if (reconcileErr instanceof MoolreStorageUnavailableError) {
                    throw reconcileErr;
                }
                console.warn('[Admin Sync Payments] Moolre pending event reconcile notice:', reconcileErr?.message || reconcileErr);
            });
        }

        for (const item of pendingOrders) {
            const orderId = String(item?.id || '').trim();
            if (!orderId) continue;

            const payRef = String(item?.paymentReference || '').trim();
            const activeVerified = getActiveVerifiedPayments();
            const activeLedger = getActiveOrderLedger();
            const cached =
                activeVerified.get(orderId) ||
                (payRef ? activeVerified.get(payRef) : null);

            if (cached && cached.paymentStatus === 'success') {
                const ledgerStatus = String(activeLedger.get(orderId)?.orderData?.status || '').toLowerCase().trim();
                const cachedStatus = String(cached.status || '').toLowerCase().trim();
                const preservedStatus = ACTIVE_FULFILLMENT_STATUSES.has(ledgerStatus)
                    ? activeLedger.get(orderId)!.orderData.status
                    : (ACTIVE_FULFILLMENT_STATUSES.has(cachedStatus) ? cached.status : 'paid');
                verifiedUpdates.push({
                    orderId,
                    status: preservedStatus,
                    paymentStatus: 'success',
                    paymentMethod: cached.paymentMethod || 'Paystack',
                    payment_provider: cached.payment_provider || (String(cached.paymentMethod || '').toLowerCase().includes('moolre') ? 'moolre' : 'paystack'),
                    paymentReference: cached.paymentReference || orderId,
                    amountPaid: cached.amountPaid,
                    paymentTimestamp: cached.paymentTimestamp || new Date().toISOString(),
                    verifiedByBackend: true,
                    ...(cached.paidAfterDeclined ? {
                        paidAfterDeclined: true,
                        paymentReviewRequired: true,
                        paymentReviewStatus: cached.paymentReviewStatus || 'pending_review',
                        paymentReviewReason: cached.paymentReviewReason || 'paid_after_declined',
                    } : {}),
                });
                continue;
            }

            // Skip manual MoMo direct orders (they are confirmed manually, not via gateway)
            const methodLower = String(item?.paymentMethod || '').toLowerCase().trim();
            const providerLower = String(item?.payment_provider || '').toLowerCase().trim();
            if (methodLower === 'momo_direct' || methodLower === 'momo' || methodLower === 'manual_momo') {
                continue;
            }

            const isMoolreOrder =
                providerLower === 'moolre' ||
                methodLower.includes('moolre') ||
                payRef.startsWith('DGN_MLR_');

            // Live gateway verification for recent pending orders (within 48h)
            const ageMs = item?.createdAtMs ? (Date.now() - Number(item.createdAtMs)) : 0;
            if (ageMs > 48 * 60 * 60 * 1000) continue;
            if (liveGatewayChecks >= MAX_LIVE_CHECKS) continue;

            if (isMoolreOrder) {
                if (!isMoolreStagingAdminFirestoreReady()) {
                    continue;
                }
                const moolreRef = String(
                    item?.moolreExternalRef ||
                    item?.externalReference ||
                    payRef ||
                    getActiveOrderLedger().get(orderId)?.orderData?.externalReference ||
                    ''
                ).trim();
                if (!moolreRef) {
                    continue;
                }
                liveGatewayChecks++;
                const verifyOut = await moolrePaymentService.verifyAndSyncPayment({
                    orderId,
                    externalref: moolreRef,
                    source: 'admin_sync',
                });
                const vBody = verifyOut.body || {};
                if (verifyOut.statusCode === 200 && vBody.verified) {
                    verifiedUpdates.push({
                        orderId,
                        status: vBody.status || 'paid',
                        paymentStatus: 'success',
                        paymentMethod: vBody.paymentMethod || 'Moolre Mobile Money',
                        payment_provider: 'moolre',
                        paymentReference: moolreRef,
                        amountPaid: vBody.amountPaid,
                        paymentTimestamp: new Date().toISOString(),
                        verifiedByBackend: true,
                        ...(vBody.paidAfterDeclined ? {
                            paidAfterDeclined: true,
                            paymentReviewRequired: true,
                            paymentReviewStatus: 'pending_review',
                            paymentReviewReason: 'paid_after_declined',
                        } : {}),
                    });
                }
                continue;
            }

            if (isMoolreStagingMode()) {
                // Strict staging isolation: never invoke Paystack verification in MOOLRE_STAGING_MODE
                continue;
            }

            liveGatewayChecks++;
            let verifyResult = await verifyPaystackReference(orderId);
            if ((!verifyResult.status || verifyResult.data?.status !== 'success') && payRef && payRef !== orderId) {
                verifyResult = await verifyPaystackReference(payRef);
            }

            const psData = verifyResult?.data;
            const psStatus = String(psData?.status || '').toLowerCase().trim();
            if (verifyResult.status && psStatus === 'success') {
                const currency = String(psData?.currency || 'GHS').toUpperCase();
                if (currency !== 'GHS') continue;

                const amountPaid = psData?.amount ? Number(psData.amount) / 100 : 0;
                const expectedPesewas = item?.amount != null ? Math.round(Number(item.amount) * 100) : 0;
                const paidPesewas = Math.round(amountPaid * 100);
                if (expectedPesewas > 0 && paidPesewas < expectedPesewas - 1) {
                    continue;
                }

                const ledgerStatus = String(getActiveOrderLedger().get(orderId)?.orderData?.status || '').toLowerCase().trim();
                const preservedStatus = ACTIVE_FULFILLMENT_STATUSES.has(ledgerStatus)
                    ? getActiveOrderLedger().get(orderId)!.orderData.status
                    : 'paid';

                const updatePayload = {
                    orderId,
                    status: preservedStatus,
                    paymentStatus: 'success',
                    paymentMethod: 'Paystack',
                    payment_provider: 'paystack',
                    paymentReference: String(psData?.reference || orderId),
                    amountPaid,
                    paymentTimestamp: psData?.paid_at || new Date().toISOString(),
                    verifiedByBackend: true,
                };
                recordVerifiedPayment(orderId, updatePayload);
                verifiedUpdates.push(updatePayload);
            }
        }

        // Also surface any recent server-ledger orders not yet present in Firestore
        const missingOrders: any[] = [];
        const cutoffMs = Date.now() - 48 * 60 * 60 * 1000;
        for (const entry of getActiveOrderLedger().values()) {
            if (!entry?.id || knownOrderIds.has(entry.id)) continue;
            if ((entry.savedAtMs || 0) < cutoffMs) continue;
            const merged = getMergedOrderData(entry.id, entry.orderData) || entry.orderData;
            missingOrders.push({
                orderId: entry.id,
                orderData: merged,
                agentOrderData: entry.agentOrderData || null,
            });
        }

        return res.json({
            success: true,
            verifiedUpdates,
            missingOrders
        });
    } catch (err: any) {
        if (err instanceof MoolreStorageUnavailableError) {
            return res.status(503).json({ success: false, error: err.message });
        }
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

async function withOrderUpdateLock<T>(
    orderId: string,
    fn: (lease: OrderLockLease) => Promise<T>,
    options?: { operation?: string; requireMoolreDistributedLock?: boolean }
): Promise<T> {
    const prev = orderStatusLocks.get(orderId) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
        release = resolve;
    });
    const chained = prev.then(() => current, () => current);
    orderStatusLocks.set(orderId, chained);
    try {
        await prev.catch(() => {});
        const useMoolreDistributedLock = options?.requireMoolreDistributedLock
            ? isAdminFirestoreConfigured()
            : isMoolreStagingAdminFirestoreReady();
        if (useMoolreDistributedLock) {
            return await runWithDistributedOrderLease(
                orderId,
                options?.operation || 'order_lock',
                fn
            );
        }
        if (isMoolreStagingMode() || options?.requireMoolreDistributedLock) {
            throw new MoolreStorageUnavailableError(
                options?.requireMoolreDistributedLock
                    ? 'Distributed order lock unavailable: dedicated moolre-staging Firestore is not configured.'
                    : 'Distributed order lock unavailable in MOOLRE_STAGING_MODE: dedicated moolre-staging Firestore is not configured.'
            );
        }
        const localLease: OrderLockLease = {
            orderId,
            ownerToken: `local_${crypto.randomUUID()}`,
            generation: 0,
            leaseExpiresAtMs: Date.now() + 20_000,
            distributed: false,
            aborted: false,
            isExpired: () => localLease.aborted || Date.now() >= localLease.leaseExpiresAtMs,
            assertValid: () => {},
        };
        return await fn(localLease);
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

async function getAdminFirestoreDoc(
    collectionName: string,
    docId: string,
    idToken: string
): Promise<{ exists: boolean; id: string; data: Record<string, any>; updateTime?: string }> {
    if (isDefaultAdminFirestoreConfigured()) {
        const { getFirestore: getAdminFirestore } = await import('firebase-admin/firestore');
        const adminDb =
            fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                ? getAdminFirestore(admin.app(), fbClientConfig.firestoreDatabaseId)
                : getAdminFirestore(admin.app());
        const snap = await adminDb.collection(collectionName).doc(docId).get();
        if (!snap.exists) {
            return { exists: false, id: docId, data: {} };
        }
        return {
            exists: true,
            id: snap.id,
            data: snap.data() || {},
            updateTime: snap.updateTime ? snap.updateTime.toDate().toISOString() : undefined,
        };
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
    if (isDefaultAdminFirestoreConfigured()) {
        const { getFirestore: getAdminFirestore, Timestamp: AdminTimestamp } = await import('firebase-admin/firestore');
        const adminDb =
            fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                ? getAdminFirestore(admin.app(), fbClientConfig.firestoreDatabaseId)
                : getAdminFirestore(admin.app());
        const docRef = adminDb.collection(collectionName).doc(docId);
        const payload: Record<string, any> = {};
        for (const k of fieldKeys) {
            const v = updates[k];
            if (v && typeof v === 'object' && v.__firestoreTimestamp) {
                payload[k] = AdminTimestamp.fromDate(new Date(String(v.__firestoreTimestamp)));
            } else {
                payload[k] = v;
            }
        }
        if (expectedUpdateTime) {
            await docRef.update(payload, { lastUpdateTime: AdminTimestamp.fromDate(new Date(expectedUpdateTime)) });
        } else {
            await docRef.update(payload);
        }
        const refreshed = await docRef.get();
        return {
            id: refreshed.id,
            data: refreshed.data() || {},
            updateTime: refreshed.updateTime ? refreshed.updateTime.toDate().toISOString() : undefined,
        };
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
    if (isDefaultAdminFirestoreConfigured()) {
        const { getFirestore: getAdminFirestore, Timestamp: AdminTimestamp } = await import('firebase-admin/firestore');
        const adminDb =
            fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                ? getAdminFirestore(admin.app(), fbClientConfig.firestoreDatabaseId)
                : getAdminFirestore(admin.app());
        const docRef = adminDb.collection(collectionName).doc(docId);
        const payload: Record<string, any> = {};
        for (const k of fieldKeys) {
            const v = updates[k];
            if (v && typeof v === 'object' && v.__firestoreTimestamp) {
                payload[k] = AdminTimestamp.fromDate(new Date(String(v.__firestoreTimestamp)));
            } else {
                payload[k] = v;
            }
        }
        await docRef.set(payload, { merge: true });
        const refreshed = await docRef.get();
        return {
            id: refreshed.id,
            data: refreshed.data() || {},
            updateTime: refreshed.updateTime ? refreshed.updateTime.toDate().toISOString() : undefined,
        };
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

const serverChristmasOps = {
    getSettings: async (): Promise<{ exists: boolean; christmasEnabled: boolean; updatedAt?: any; updatedBy?: string }> => {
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
    } catch (err: any) {
        console.warn('[Christmas Settings Get Notice]:', err?.message || err);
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
        if (!getEffectiveAdminEmails().includes(authUser.email.toLowerCase().trim())) {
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

async function incrementAdminAgentProfitBalance(
    agentId: string,
    deltaAmount: number,
    idToken: string
): Promise<void> {
    if (!agentId || !Number.isFinite(deltaAmount) || deltaAmount === 0) return;

    if (isDefaultAdminFirestoreConfigured()) {
        const { getFirestore: getAdminFirestore, FieldValue } = await import('firebase-admin/firestore');
        const adminDb =
            fbClientConfig.firestoreDatabaseId && fbClientConfig.firestoreDatabaseId !== '(default)'
                ? getAdminFirestore(admin.app(), fbClientConfig.firestoreDatabaseId)
                : getAdminFirestore(admin.app());
        await adminDb.collection('agents').doc(agentId).update({
            profit_balance: FieldValue.increment(deltaAmount),
        });
        return;
    }

    const { baseDocsUrl, documentPrefix } = getFirestoreRestBaseUrl();
    const resp = await axios.post(
        `${baseDocsUrl}:commit`,
        {
            writes: [
                {
                    transform: {
                        document: `${documentPrefix}/agents/${agentId}`,
                        fieldTransforms: [
                            {
                                fieldPath: 'profit_balance',
                                increment: { doubleValue: Number(deltaAmount) },
                            },
                        ],
                    },
                },
            ],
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

    if (resp.status !== 200) {
        const errMsg = resp.data?.error?.message || `Agent balance update failed with status ${resp.status}`;
        const err: any = new Error(errMsg);
        err.httpStatus = resp.status;
        throw err;
    }
}

const serverAdminOrderOps = {
    getDoc: getAdminFirestoreDoc,
    patchDoc: patchAdminFirestoreDoc,
    incrementAgentProfit: incrementAdminAgentProfitBalance,
};

async function executeFencedAdminOrderUpdate(params: {
    orderId: string;
    requestedStatus: string;
    baseFulfillmentUpdatedAtMs: number;
    agentUnlockAction?: 'grant' | 'relock';
    revertAgentProfit: boolean;
    adminEmail: string;
    lease: OrderLockLease;
}) {
    const {
        orderId,
        requestedStatus,
        baseFulfillmentUpdatedAtMs,
        agentUnlockAction,
        revertAgentProfit,
        adminEmail,
        lease,
    } = params;

    const db = await getMoolreDbAdapter();
    const txOutcome = await db.runTransaction(async (tx) => {
        await verifyFencingLeaseInTx(tx, db, orderId, lease);

        const orderRef = db.doc('orders', orderId);
        const agentOrderRef = db.doc('agent_orders', orderId);
        const efOrderRef = db.doc('efootballOrders', orderId);

        const [existingSnap, agentOrderSnap, efOrderSnap] = await Promise.all([
            tx.get(orderRef),
            tx.get(agentOrderRef),
            tx.get(efOrderRef),
        ]);

        if (!existingSnap.exists) {
            return { statusCode: 404 as const, body: { success: false, error: `Order ${orderId} not found in Firestore` } };
        }

        const existingData = existingSnap.data() || {};
        const existingFulfillUpdatedMs = Number(existingData.fulfillmentUpdatedAtMs || 0);
        if (
            baseFulfillmentUpdatedAtMs > 0 &&
            existingFulfillUpdatedMs > baseFulfillmentUpdatedAtMs &&
            String(existingData.status || '').toLowerCase().trim() !== requestedStatus
        ) {
            return {
                statusCode: 409 as const,
                body: {
                    success: false,
                    conflict: true,
                    error: 'Order was updated more recently in the database. Latest status preserved.',
                    order: { id: orderId, ...existingData },
                },
            };
        }

        const targetUserId = String(existingData.userId || '').trim();
        const shouldReadUser =
            Boolean(targetUserId) &&
            (agentUnlockAction === 'grant' ||
                agentUnlockAction === 'relock' ||
                (requestedStatus === 'delivered' && existingData.bundle === 'AGENT ACCESS UNLOCK'));
        const userRef = shouldReadUser ? db.doc('users', targetUserId) : null;
        const userSnap = userRef ? await tx.get(userRef) : null;

        const agentIdVal = String(existingData.agent_id || existingData.agentId || '').trim();
        const agentProfitVal = Number(existingData.agent_profit || existingData.profit || 0);
        const isAlreadyCredited = existingData.profit_credited === true || existingData.profitAwarded === true;
        const willCreditProfit = requestedStatus === 'delivered' && Boolean(agentIdVal) && agentProfitVal > 0 && !isAlreadyCredited;
        const willRevertProfit = revertAgentProfit && Boolean(agentIdVal) && agentProfitVal > 0;

        const agentRef = (willCreditProfit || willRevertProfit) && agentIdVal ? db.doc('agents', agentIdVal) : null;
        const agentSnap = agentRef ? await tx.get(agentRef) : null;

        const fulfillmentStatus = ORDER_FULFILLMENT_STATUS_MAP[requestedStatus] || requestedStatus.toUpperCase();
        const nowIso = new Date().toISOString();
        const nextFulfillmentUpdatedAtMs = Math.max(Date.now(), existingFulfillUpdatedMs + 1);

        const existingRawStatus = String(existingData.status || '').toLowerCase().trim();
        const existingPayStatus = String(existingData.paymentStatus || '').toLowerCase().trim();
        const preservedPaymentStatus =
            existingPayStatus ||
            (existingRawStatus === 'paid' || existingRawStatus === 'success' || existingRawStatus === 'successful'
                ? 'success'
                : undefined);

        const orderUpdates: Record<string, any> = {
            status: requestedStatus,
            fulfillmentStatus,
            adminStatus: fulfillmentStatus,
            fulfillmentUpdatedAtMs: nextFulfillmentUpdatedAtMs,
            updatedAt: db.serverTimestamp(),
            updatedBy: adminEmail,
            ...(preservedPaymentStatus && !existingData.paymentStatus ? { paymentStatus: preservedPaymentStatus } : {}),
        };

        if (revertAgentProfit) {
            orderUpdates.profit_credited = false;
            orderUpdates.profitAwarded = false;
        }

        let profitCredited = 0;
        let profitReverted = 0;
        if (willCreditProfit) {
            orderUpdates.profit_credited = true;
            orderUpdates.profitAwarded = true;
            if (agentRef && agentSnap?.exists) {
                tx.update(agentRef, { profit_balance: db.increment(agentProfitVal) });
            }
            profitCredited = agentProfitVal;
        } else if (willRevertProfit) {
            if (agentRef && agentSnap?.exists) {
                tx.update(agentRef, { profit_balance: db.increment(-agentProfitVal) });
            }
            profitReverted = agentProfitVal;
        }

        tx.update(orderRef, orderUpdates);

        if (agentOrderSnap.exists) {
            tx.update(agentOrderRef, {
                status: requestedStatus,
                fulfillmentStatus,
                adminStatus: fulfillmentStatus,
                fulfillmentUpdatedAtMs: nextFulfillmentUpdatedAtMs,
                ...(willCreditProfit ? { profit_credited: true } : {}),
                ...(revertAgentProfit ? { profit_credited: false } : {}),
            });
        }

        if (efOrderSnap.exists) {
            tx.update(efOrderRef, {
                status: requestedStatus,
                fulfillmentStatus,
                adminStatus: fulfillmentStatus,
                fulfillmentUpdatedAtMs: nextFulfillmentUpdatedAtMs,
                updatedAt: db.serverTimestamp(),
            });
        }

        let agentUnlocked = false;
        let agentRelocked = false;
        if (userRef && userSnap?.exists) {
            if (agentUnlockAction === 'grant' || (requestedStatus === 'delivered' && existingData.bundle === 'AGENT ACCESS UNLOCK')) {
                tx.update(userRef, { isAgent: true });
                agentUnlocked = true;
            } else if (agentUnlockAction === 'relock') {
                tx.update(userRef, { isAgent: false });
                agentRelocked = true;
            }
        }

        const confirmedOrderData: Record<string, any> = {
            id: orderId,
            ...existingData,
            ...orderUpdates,
            updatedAt: nowIso,
        };

        return {
            statusCode: 200 as const,
            confirmedOrderData,
            fulfillmentStatus,
            nextFulfillmentUpdatedAtMs,
            agentUnlocked,
            agentRelocked,
            profitCredited,
            profitReverted,
        };
    });

    if (txOutcome.statusCode !== 200) {
        return { statusCode: txOutcome.statusCode, body: txOutcome.body };
    }

    recordAdminOrderStatusInLedger(orderId, {
        status: txOutcome.confirmedOrderData.status || requestedStatus,
        fulfillmentStatus: txOutcome.fulfillmentStatus,
        adminStatus: txOutcome.fulfillmentStatus,
        fulfillmentUpdatedAtMs: txOutcome.nextFulfillmentUpdatedAtMs,
        ...(txOutcome.confirmedOrderData.paymentStatus ? { paymentStatus: txOutcome.confirmedOrderData.paymentStatus } : {}),
        ...(txOutcome.confirmedOrderData.profit_credited !== undefined ? { profit_credited: txOutcome.confirmedOrderData.profit_credited } : {}),
        ...(txOutcome.confirmedOrderData.profitAwarded !== undefined ? { profitAwarded: txOutcome.confirmedOrderData.profitAwarded } : {}),
    });

    return {
        statusCode: 200,
        body: {
            success: true,
            confirmed: true,
            orderId,
            order: txOutcome.confirmedOrderData,
            agentUnlocked: txOutcome.agentUnlocked,
            agentRelocked: txOutcome.agentRelocked,
            profitCredited: txOutcome.profitCredited,
            profitReverted: txOutcome.profitReverted,
        },
    };
}

async function handleAdminUpdateOrderStatus(req: express.Request, res: express.Response) {
    try {
        const authUser = await verifyRequestUser(req);
        if (!authUser) {
            return res.status(401).json({ success: false, error: 'Authentication required' });
        }
        if (!getEffectiveAdminEmails().includes(authUser.email.toLowerCase().trim())) {
            return res.status(403).json({ success: false, error: 'Admin authorization required' });
        }

        const idToken = String(req.headers['authorization'] || '').slice(7).trim();
        const orderId = String(req.params.orderId || '').trim();
        if (!orderId || !/^[a-zA-Z0-9_-]{1,128}$/.test(orderId)) {
            return res.status(400).json({ success: false, error: 'Invalid orderId format' });
        }

        const requestedStatus = String(req.body?.status || '').toLowerCase().trim();
        if (!ALLOWED_ADMIN_ORDER_STATUSES.has(requestedStatus)) {
            return res.status(400).json({
                success: false,
                error: `Invalid order status "${requestedStatus}". Allowed: ${Array.from(ALLOWED_ADMIN_ORDER_STATUSES).join(', ')}`,
            });
        }

        const baseFulfillmentUpdatedAtMs = Number(req.body?.baseFulfillmentUpdatedAtMs || 0);
        const agentUnlockAction = req.body?.agentUnlockAction as 'grant' | 'relock' | undefined;
        const revertAgentProfit = Boolean(req.body?.revertAgentProfit);

        const result = await withOrderUpdateLock(
            orderId,
            async (lease) => {
                if (lease.distributed && isMoolreStagingAdminFirestoreReady()) {
                    return executeFencedAdminOrderUpdate({
                        orderId,
                        requestedStatus,
                        baseFulfillmentUpdatedAtMs,
                        agentUnlockAction,
                        revertAgentProfit,
                        adminEmail: authUser.email,
                        lease,
                    });
                }

                if (isMoolreStagingMode()) {
                    throw new MoolreStorageUnavailableError(
                        'Admin order updates in MOOLRE_STAGING_MODE require distributed moolre-staging Firestore storage.'
                    );
                }

                const existingSnap = await serverAdminOrderOps.getDoc('orders', orderId, idToken);
                if (!existingSnap.exists) {
                    return { statusCode: 404, body: { success: false, error: `Order ${orderId} not found in Firestore` } };
                }

                const existingData = existingSnap.data || {};
                const existingFulfillUpdatedMs = Number(existingData.fulfillmentUpdatedAtMs || 0);
                if (
                    baseFulfillmentUpdatedAtMs > 0 &&
                    existingFulfillUpdatedMs > baseFulfillmentUpdatedAtMs &&
                    String(existingData.status || '').toLowerCase().trim() !== requestedStatus
                ) {
                    return {
                        statusCode: 409,
                        body: {
                            success: false,
                            conflict: true,
                            error: 'Order was updated more recently in the database. Latest status preserved.',
                            order: { id: orderId, ...existingData },
                        },
                    };
                }

                const fulfillmentStatus = ORDER_FULFILLMENT_STATUS_MAP[requestedStatus] || requestedStatus.toUpperCase();
                const nowIso = new Date().toISOString();
                const nextFulfillmentUpdatedAtMs = Math.max(Date.now(), existingFulfillUpdatedMs + 1);

                // Preserve paymentStatus separately from fulfillment status
                const existingRawStatus = String(existingData.status || '').toLowerCase().trim();
                const existingPayStatus = String(existingData.paymentStatus || '').toLowerCase().trim();
                const preservedPaymentStatus =
                    existingPayStatus ||
                    (existingRawStatus === 'paid' || existingRawStatus === 'success' || existingRawStatus === 'successful'
                        ? 'success'
                        : undefined);

                const orderUpdates: Record<string, any> = {
                    status: requestedStatus,
                    fulfillmentStatus,
                    adminStatus: fulfillmentStatus,
                    fulfillmentUpdatedAtMs: nextFulfillmentUpdatedAtMs,
                    updatedAt: { __firestoreTimestamp: nowIso },
                    updatedBy: authUser.email,
                    ...(preservedPaymentStatus && !existingData.paymentStatus ? { paymentStatus: preservedPaymentStatus } : {}),
                };

                if (revertAgentProfit) {
                    orderUpdates.profit_credited = false;
                    orderUpdates.profitAwarded = false;
                }

                const patchedOrder = await serverAdminOrderOps.patchDoc(
                    'orders',
                    orderId,
                    orderUpdates,
                    idToken,
                    existingSnap.updateTime
                );

                let confirmedOrderData: Record<string, any> = {
                    id: patchedOrder.id,
                    ...patchedOrder.data,
                };

                // Sync agent_orders if document exists
                try {
                    const agentOrderSnap = await serverAdminOrderOps.getDoc('agent_orders', orderId, idToken);
                    if (agentOrderSnap.exists) {
                        const agentOrderUpdates: Record<string, any> = {
                            status: requestedStatus,
                            fulfillmentStatus,
                            adminStatus: fulfillmentStatus,
                            fulfillmentUpdatedAtMs: nextFulfillmentUpdatedAtMs,
                            ...(revertAgentProfit ? { profit_credited: false } : {}),
                        };
                        await serverAdminOrderOps.patchDoc(
                            'agent_orders',
                            orderId,
                            agentOrderUpdates,
                            idToken,
                            agentOrderSnap.updateTime
                        );
                    }
                } catch (agentOrderErr: any) {
                    console.warn(`[Admin Order Status] agent_orders sync notice for ${orderId}:`, agentOrderErr?.message || agentOrderErr);
                }

                // Sync efootballOrders if document exists
                try {
                    const efOrderSnap = await serverAdminOrderOps.getDoc('efootballOrders', orderId, idToken);
                    if (efOrderSnap.exists) {
                        await serverAdminOrderOps.patchDoc(
                            'efootballOrders',
                            orderId,
                            {
                                status: requestedStatus,
                                fulfillmentStatus,
                                adminStatus: fulfillmentStatus,
                                fulfillmentUpdatedAtMs: nextFulfillmentUpdatedAtMs,
                                updatedAt: { __firestoreTimestamp: nowIso },
                            },
                            idToken,
                            efOrderSnap.updateTime
                        );
                    }
                } catch (efErr: any) {
                    console.warn(`[Admin Order Status] efootballOrders sync notice for ${orderId}:`, efErr?.message || efErr);
                }

                // Handle Agent Access Unlock / Relock
                let agentUnlocked = false;
                let agentRelocked = false;
                const targetUserId = String(existingData.userId || '').trim();
                if (targetUserId && (agentUnlockAction === 'grant' || (requestedStatus === 'delivered' && existingData.bundle === 'AGENT ACCESS UNLOCK'))) {
                    await serverAdminOrderOps.patchDoc('users', targetUserId, { isAgent: true }, idToken);
                    agentUnlocked = true;
                } else if (targetUserId && agentUnlockAction === 'relock') {
                    await serverAdminOrderOps.patchDoc('users', targetUserId, { isAgent: false }, idToken);
                    agentRelocked = true;
                }

                // Handle Agent profit crediting or reverting atomically
                let profitCredited = 0;
                let profitReverted = 0;
                const agentIdVal = String(existingData.agent_id || existingData.agentId || '').trim();
                const agentProfitVal = Number(existingData.agent_profit || existingData.profit || 0);
                const isAlreadyCredited = existingData.profit_credited === true || existingData.profitAwarded === true;

                if (requestedStatus === 'delivered' && agentIdVal && agentProfitVal > 0 && !isAlreadyCredited) {
                    await serverAdminOrderOps.incrementAgentProfit(agentIdVal, agentProfitVal, idToken);
                    const profitPatched = await serverAdminOrderOps.patchDoc(
                        'orders',
                        orderId,
                        { profit_credited: true, profitAwarded: true },
                        idToken
                    );
                    confirmedOrderData = { id: profitPatched.id, ...profitPatched.data };
                    try {
                        const agentOrderSnap = await serverAdminOrderOps.getDoc('agent_orders', orderId, idToken);
                        if (agentOrderSnap.exists) {
                            await serverAdminOrderOps.patchDoc('agent_orders', orderId, { profit_credited: true }, idToken);
                        }
                    } catch {}
                    profitCredited = agentProfitVal;
                } else if (revertAgentProfit && agentIdVal && agentProfitVal > 0) {
                    await serverAdminOrderOps.incrementAgentProfit(agentIdVal, -agentProfitVal, idToken);
                    profitReverted = agentProfitVal;
                }

                // Keep server-side localOrderLedger & localVerifiedPayments in sync so background sync never reverts status
                recordAdminOrderStatusInLedger(orderId, {
                    status: confirmedOrderData.status || requestedStatus,
                    fulfillmentStatus: confirmedOrderData.fulfillmentStatus || fulfillmentStatus,
                    adminStatus: confirmedOrderData.adminStatus || fulfillmentStatus,
                    fulfillmentUpdatedAtMs: confirmedOrderData.fulfillmentUpdatedAtMs || nextFulfillmentUpdatedAtMs,
                    ...(confirmedOrderData.paymentStatus ? { paymentStatus: confirmedOrderData.paymentStatus } : {}),
                    ...(confirmedOrderData.profit_credited !== undefined ? { profit_credited: confirmedOrderData.profit_credited } : {}),
                    ...(confirmedOrderData.profitAwarded !== undefined ? { profitAwarded: confirmedOrderData.profitAwarded } : {}),
                });

                return {
                    statusCode: 200,
                    body: {
                        success: true,
                        confirmed: true,
                        orderId,
                        order: confirmedOrderData,
                        agentUnlocked,
                        agentRelocked,
                        profitCredited,
                        profitReverted,
                    },
                };
            },
            { operation: 'admin_order_status_update' }
        );

        return res.status(result.statusCode).json(result.body);
    } catch (err: any) {
        if (err instanceof MoolreStorageUnavailableError) {
            return res.status(503).json({
                success: false,
                error: err.message,
            });
        }
        const httpStatus = err instanceof FencingLockError ? 409 : Number(err?.httpStatus || 500);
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

// Endpoint to initialize a Paystack transaction and get a direct redirect URL
async function handlePaystackInitialize(req: express.Request, res: express.Response) {
    try {
        const { email, amount, reference, callback_url, currency, bookingCodeId, userId, customerName, customerPhone, metadata } = req.body;
        if (!email || !reference || !callback_url) {
            return res.status(400).json({ success: false, error: 'Email, reference, and callback_url are required' });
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
                const airtimeSettingsSnap = await getFirestoreDoc('settings', 'airtime');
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
    paymentStatus: "success" | "failed" | "cancelled" | "pending" = "success",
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

        // Guard: Never downgrade or mark failed/cancelled an order already verified as paid/processing/accepted/delivered/completed
        if (orderData && isProtectedPaidOrFulfilledState(orderData)) {
            if (paymentStatus === "failed" || paymentStatus === "cancelled" || paymentStatus === "pending") {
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
                newStatus = ACTIVE_FULFILLMENT_STATUSES.has(currentStatus) ? orderData.status : "paid";
            } else if (paymentStatus === "failed") {
                newStatus = "failed";
            } else if (paymentStatus === "cancelled") {
                newStatus = "cancelled";
            } else {
                newStatus = orderData?.status || "pending";
            }

            await updateFirestoreDoc('orders', targetId, {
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
            console.log(`[Server Firestore] Updated order ${targetId} to status: ${newStatus}`);

            // Instantly grant Agent Access if this was an Agent Unlock order and payment is successful
            if (paymentStatus === "success" && orderData?.bundle === "AGENT ACCESS UNLOCK" && orderData?.userId) {
                await updateFirestoreDoc('users', orderData.userId, { isAgent: true });
                console.log(`[Server Firestore] Successfully unlocked Agent Access for user: ${orderData.userId}`);
            }
        } else if (agentData && paymentStatus === "success") {
            // Order existed in agent_orders but not in orders collection - create it in orders
            await setFirestoreDoc('orders', targetId, {
                id: targetId,
                reference: targetId,
                paymentStatus: "success",
                status: "paid",
                email: agentData.customer_details?.email || "",
                phone: agentData.customer_details?.phone || "",
                customerName: agentData.customer_details?.name || "Agent Store Customer",
                network: agentData.customer_details?.network || "Data Bundle",
                bundle: agentData.bundle || "Agent Store Bundle",
                amount: agentData.finalPrice || agentData.agent_price || 0,
                agentId: agentData.agent_id,
                agent_id: agentData.agent_id,
                wholesalePrice: agentData.wholesale_price || 0,
                wholesale_price: agentData.wholesale_price || 0,
                agentPrice: agentData.agent_price || 0,
                agent_price: agentData.agent_price || 0,
                profit: agentData.profit || 0,
                agent_profit: agentData.profit || 0,
                isAgentOrder: true,
                fastDelivery: Boolean(agentData.fastDelivery),
                ...(agentData.fastDelivery ? {
                    fastDeliveryType: agentData.fastDeliveryType || "agent",
                    fastDeliveryFee: Number(agentData.fastDeliveryFee ?? 1.00),
                    basePrice: Number(agentData.basePrice || agentData.agent_price || 0),
                    finalPrice: Number(agentData.finalPrice || agentData.amount || agentData.agent_price || 0),
                } : {}),
                ...(extraMeta || {}),
                createdAt: agentData.created_at || clientServerTimestamp(),
                updatedAt: clientServerTimestamp()
            }, true);
            console.log(`[Server Firestore] Reconstructed order ${targetId} from agent_orders doc`);
        } else {
            console.log(`[Server Firestore] Order document ${targetId} not found in Firestore.`);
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
                await updateFirestoreDoc('agent_orders', targetId, {
                    status: preservedAgentStatus,
                    paymentStatus: paymentStatus,
                    ...(extraMeta?.payment_provider ? { payment_provider: extraMeta.payment_provider } : {}),
                    ...(extraMeta?.paymentMethod ? { paymentMethod: extraMeta.paymentMethod } : {}),
                    ...(extraMeta?.paymentReference ? { paymentReference: extraMeta.paymentReference } : {}),
                });
                console.log(`[Server Firestore] Successfully updated agent_orders document ${targetId} to status: ${preservedAgentStatus}`);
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
                        ...(extraMeta?.payment_provider ? { payment_provider: extraMeta.payment_provider } : {}),
                        ...(extraMeta?.paymentMethod ? { paymentMethod: extraMeta.paymentMethod } : {}),
                        ...(extraMeta?.paymentReference ? { paymentReference: extraMeta.paymentReference } : {}),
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

            recordVerifiedPayment(resolvedId, {
                ...orderPayload,
                orderId: resolvedId
            });

            if (resolvedOrder.snap && resolvedOrder.snap.exists) {
                await updateFirestoreDoc('orders', resolvedId, orderPayload);
                console.log(`[Server Firestore] Order ${resolvedId} updated to paymentStatus: success (status: ${preservedStatus})`);

                if (existingData?.bundle === "AGENT ACCESS UNLOCK" && existingData?.userId) {
                    await updateFirestoreDoc('users', existingData.userId, { isAgent: true });
                    console.log(`[Server Firestore] Unlocked Agent Access for user: ${existingData.userId}`);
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
            verifiedPayment: getActiveVerifiedPayments().get(resolvedId) || {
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

// REST Endpoint: Paystack Webhook Event Receiver
app.post('/api/paystack-webhook', async (req, res) => {
    try {
        const secretKey = getPaystackSecretKey();
        const signature = req.headers['x-paystack-signature'] as string;

        console.log('[Paystack Webhook] Incoming webhook call with signature header:', signature ? 'Present' : 'None');

        // 1. Mandatory Header and Secret Key Check: Reject missing signatures
        if (!signature) {
            console.warn('[Paystack Webhook Security Warning] Rejected webhook: Missing x-paystack-signature header.');
            return res.status(400).json({ status: false, message: 'Missing x-paystack-signature header' });
        }

        if (!secretKey) {
            console.error('[Paystack Webhook Error] PAYSTACK_SECRET_KEY is not configured on server.');
            return res.status(500).json({ status: false, message: 'Webhook receiver configuration error' });
        }

        // 2. Strict timing-safe HMAC-SHA512 verification against raw body buffer
        const rawBody = (req as any).rawBody || (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
        const computedSignature = crypto.createHmac('sha512', secretKey)
            .update(rawBody)
            .digest('hex');

        if (!timingSafeCompareStrings(signature, computedSignature)) {
            console.warn('[Paystack Webhook Security Alert] Signature verification failed! Mismatched HMAC.');
            return res.status(401).json({ status: false, message: 'Invalid webhook signature' });
        }
        console.log('[Paystack Webhook] Signature verified successfully.');

        const payload = req.body;
        const event = String(payload?.event || '').toLowerCase().trim();
        const data = payload?.data || {};
        const reference = data.reference || data.id;
        const gatewayStatus = String(data.status || '').toLowerCase().trim();

        console.log(`[Paystack Webhook Details] Event: ${event}, Reference: ${reference}, Status: ${gatewayStatus}`);

        if (event === 'charge.success' && (gatewayStatus === 'success' || gatewayStatus === 'paid')) {
            if (reference) {
                // Currency validation: GHS only
                const currency = (data.currency || 'GHS').toUpperCase();
                if (currency !== 'GHS') {
                    console.warn(`[Paystack Webhook Warning] Webhook reference ${reference} has invalid currency: ${currency}`);
                    return res.status(400).json({ status: false, message: 'Invalid currency' });
                }

                const amountInGHS = Number(data.amount) / 100;
                const resolved = await resolveOrderDocByReference(String(reference));
                const resolvedId = resolved.docId || String(reference);
                const existingOrder = resolved.data;

                // Idempotency: skip if already paid / processing / accepted / delivered / completed
                if (isProtectedPaidOrFulfilledState(existingOrder)) {
                    console.log(`[Paystack Webhook] Order ${resolvedId} was already verified/fulfilled (${existingOrder?.status}).`);
                    if (existingOrder) {
                        await creditReferralIfEligible(resolvedId, existingOrder);
                    }
                    return res.status(200).json({ status: true, message: 'Already fulfilled' });
                }

                // Amount validation: strictly reject underpayment
                if (existingOrder && existingOrder.amount != null) {
                    const expectedAmount = Number(existingOrder.amount);
                    if (expectedAmount > 0 && amountInGHS < expectedAmount - 0.05) {
                        console.warn(`[Paystack Webhook Security Alert] Underpayment on reference ${reference}: paid ${amountInGHS}, expected ${expectedAmount}`);
                        await updateFirestoreDoc('orders', resolvedId, {
                            paymentStatus: 'underpaid',
                            status: 'failed',
                            amountPaid: amountInGHS,
                            failureReason: `Underpayment: paid ${amountInGHS} GHS, expected ${expectedAmount} GHS`,
                            updatedAt: clientServerTimestamp()
                        });
                        return res.status(400).json({ status: false, message: 'Underpayment rejected' });
                    }
                }

                const resolvedPaymentMethod = existingOrder?.paymentMethod === 'momo' ? 'momo' : (existingOrder?.paymentMethod || "Paystack");
                recordVerifiedPayment(resolvedId, {
                    orderId: resolvedId,
                    status: ACTIVE_FULFILLMENT_STATUSES.has(String(existingOrder?.status || '').toLowerCase().trim()) ? existingOrder.status : "paid",
                    paymentStatus: "success",
                    payment_provider: "paystack",
                    paymentMethod: resolvedPaymentMethod,
                    paymentReference: String(reference),
                    amountPaid: amountInGHS,
                    paymentTimestamp: data.paid_at || new Date().toISOString(),
                    verifiedByBackend: true,
                    verifiedByWebhook: true,
                });
                await updateFirestoreOrderPaymentStatus(resolvedId, "success", {
                    payment_provider: "paystack",
                    paymentMethod: resolvedPaymentMethod,
                    paymentReference: String(reference),
                    amountPaid: amountInGHS,
                    paidAt: existingOrder?.paidAt || clientServerTimestamp(),
                    verifiedByWebhook: true,
                });

                if (existingOrder) {
                    await creditReferralIfEligible(resolvedId, existingOrder);
                }

                console.log(`[Paystack Webhook Success] Processed charge.success for ${resolvedId}`);
            }
        } else if (event === 'charge.abandoned' || gatewayStatus === 'abandoned') {
            if (reference) {
                const resolved = await resolveOrderDocByReference(String(reference));
                const resolvedId = resolved.docId || String(reference);
                if (isProtectedPaidOrFulfilledState(resolved.data)) {
                    console.warn(`[Paystack Webhook Guard] Ignoring abandoned event for already paid/fulfilled order ${resolvedId}`);
                } else {
                    await updateFirestoreOrderPaymentStatus(resolvedId, "cancelled", {
                        cancellationReason: data.gateway_response || 'Payment abandoned in checkout'
                    });
                    console.log(`[Paystack Webhook Cancelled] Processed abandoned checkout for ${resolvedId}`);
                }
            }
        } else if (event === 'charge.failed' || gatewayStatus === 'failed' || gatewayStatus === 'reversed') {
            if (reference) {
                const resolved = await resolveOrderDocByReference(String(reference));
                const resolvedId = resolved.docId || String(reference);
                if (isProtectedPaidOrFulfilledState(resolved.data)) {
                    console.warn(`[Paystack Webhook Guard] Ignoring delayed charge.failed for already paid/fulfilled order ${resolvedId}`);
                } else {
                    await updateFirestoreOrderPaymentStatus(resolvedId, "failed", {
                        failureReason: data.gateway_response || payload?.message || 'Paystack charge.failed'
                    });
                    console.log(`[Paystack Webhook Failed] Processed charge.failed for ${resolvedId}`);
                }
            }
        }

        return res.status(200).json({ status: true, message: 'Webhook processed' });
    } catch (err: any) {
        console.error('[Paystack Webhook Exception]:', err.message || err);
        return res.status(500).json({ status: false, error: err.message || 'Internal webhook error' });
    }
});

// ============================================================================
// MOOLRE MOBILE MONEY COLLECTION INTEGRATION (Second Provider Alongside Paystack)
// ============================================================================

const moolreHttpClient: MoolreHttpClient = {
    post: (url: string, data?: any, config?: any) => defaultMoolreHttpClient.post(url, data, config),
};

async function moolreCreditReferralAtomicHelper(orderId: string, orderData: any): Promise<void> {
    const referralCode = orderData?.referredBy;
    const purchaserUid = orderData?.userId;
    if (!referralCode || !purchaserUid) {
        // Permanent business-rule skip: order has no referral attribution
        return;
    }

    const cleanRefCode = String(referralCode).trim().toUpperCase();
    const db = await getMoolreDbAdapter();
    const matches = await db.queryWhereEqual('users', 'referralCode', cleanRefCode, 1);
    if (!matches.length) {
        // Permanent business-rule skip: referral code does not match any referrer account
        return;
    }

    const referrerUid = matches[0].id;
    if (!referrerUid || referrerUid === purchaserUid) {
        // Permanent business-rule skip: invalid or self-referral
        return;
    }

    const referralRecordId = `ref_${referrerUid}_${purchaserUid}`;
    await db.runTransaction(async (tx) => {
        const refDoc = db.doc('referrals', referralRecordId);
        const referrerDoc = db.doc('users', referrerUid);
        const [existingRef, referrerSnap] = await Promise.all([tx.get(refDoc), tx.get(referrerDoc)]);
        // Idempotent guard: already credited for this referrer + purchaser pair
        if (existingRef.exists) return;

        tx.set(refDoc, {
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
            createdAt: db.serverTimestamp(),
        }, { merge: false });

        if (referrerSnap.exists) {
            tx.update(referrerDoc, {
                referralCount: db.increment(1),
                updatedAt: db.serverTimestamp(),
            });
        }
    });
}

async function moolreFulfillBookingCodeHelper(params: {
    orderId: string;
    orderData: any;
    externalref: string;
    paymentMethod: string;
    amountPaid: number;
}): Promise<void> {
    const targetBcId = params.orderData?.bookingCodeId;
    if (!targetBcId) return;

    const db = await getMoolreDbAdapter();
    await db.runTransaction(async (tx) => {
        const bcRef = db.doc('booking_codes', targetBcId);
        const purchaseRef = db.doc('booking_code_purchases', params.orderId);
        const orderRef = db.doc('orders', params.orderId);

        const [bcSnap, purchaseSnap, orderSnap] = await Promise.all([
            tx.get(bcRef),
            tx.get(purchaseRef),
            tx.get(orderRef),
        ]);

        // Permanent business-rule skip: booking code product does not exist
        if (!bcSnap.exists) {
            console.warn(`[Moolre Booking Code] Permanent skip: booking_codes/${targetBcId} not found for order ${params.orderId}.`);
            return;
        }

        // Idempotent guard inside transaction: never create duplicate purchase or double-increment totalPurchases
        if (purchaseSnap.exists) {
            if (orderSnap.exists && orderSnap.data()?.bookingCodeRevealed !== true) {
                tx.update(orderRef, { bookingCodeRevealed: true });
            }
            return;
        }

        const bcData = bcSnap.data() || {};
        tx.set(purchaseRef, {
            id: params.orderId,
            bookingCodeId: bcSnap.id,
            userId: params.orderData.userId || '',
            customerName: params.orderData.customerName || 'Royal Customer',
            customerEmail: params.orderData.email || '',
            customerPhone: params.orderData.phone || '',
            title: bcData.title || 'VIP Booking Code',
            bookmaker: bcData.bookmaker || 'SportyBet',
            code: bcData.code || '',
            odds: Number(bcData.odds) || 1.0,
            price: params.amountPaid || Number(bcData.price) || 0,
            paymentMethod: params.paymentMethod,
            payment_provider: 'moolre',
            paymentReference: params.externalref,
            status: 'paid',
            verifiedByBackend: true,
            createdAt: db.serverTimestamp(),
        }, { merge: true });

        tx.set(bcRef, {
            totalPurchases: db.increment(1),
            updatedAt: db.serverTimestamp(),
        }, { merge: true });

        if (orderSnap.exists) {
            tx.update(orderRef, { bookingCodeRevealed: true });
        }
    });
}

const moolrePaymentService = new MoolrePaymentService({
    getConfig: getMoolreConfig,
    httpClient: moolreHttpClient,
    resolveOrderDocByReference,
    withOrderUpdateLock: (orderId, fn, options) =>
        withOrderUpdateLock(orderId, fn, { ...options, requireMoolreDistributedLock: true }),
    recordVerifiedPayment,
    recordAdminOrderStatusInLedger,
    syncPendingMoolreOrderMeta: async (orderId, meta) => {
        const db = await getMoolreDbAdapter();
        const ledgerEntry = getActiveOrderLedger().get(orderId);
        if (ledgerEntry?.orderData && !isProtectedPaidOrFulfilledState(ledgerEntry.orderData)) {
            ledgerEntry.orderData.payment_provider = 'moolre';
            ledgerEntry.orderData.paymentMethod = meta.paymentMethod;
            ledgerEntry.orderData.paymentReference = meta.externalref;
            ledgerEntry.orderData.externalReference = meta.externalref;
            ledgerEntry.orderData.moolreExternalRef = meta.externalref;
            ledgerEntry.orderData.updatedAtIso = new Date().toISOString();
            persistLocalLedgerToDisk();
        }
        await db.runTransaction(async (tx) => {
            const orderRef = db.doc('orders', orderId);
            const snap = await tx.get(orderRef);
            if (!snap.exists) return;
            const d = snap.data() || {};
            if (isProtectedPaidOrFulfilledState(d)) return;
            tx.update(orderRef, {
                payment_provider: 'moolre',
                paymentMethod: meta.paymentMethod,
                paymentReference: meta.externalref,
                externalReference: meta.externalref,
                moolreExternalRef: meta.externalref,
                updatedAt: db.serverTimestamp(),
            });
        });
    },
    creditReferralIfEligible: moolreCreditReferralAtomicHelper,
    fulfillBookingCodePurchase: moolreFulfillBookingCodeHelper,
    isServiceStocked: (network) => isServiceStocked(network),
    timingSafeCompareStrings,
});

const moolreCallbackService = new MoolreCallbackService(moolrePaymentService);

app.use(
    '/api/payments/moolre',
    (req, res, next) => {
        if (!isProductionMoolreTemporarilyDisabled()) {
            return next();
        }
        const subPath = String(req.path || '').toLowerCase().replace(/\/+$/, '') || '/';
        if (
            subPath === '/initialize' ||
            subPath === '/verify-otp' ||
            subPath === '/verify' ||
            subPath === '/status' ||
            subPath.startsWith('/status/') ||
            subPath === '/callback'
        ) {
            return sendMoolreTemporarilyDisabled(res);
        }
        return next();
    },
    createMoolreRouter({
        paymentService: moolrePaymentService,
        callbackService: moolreCallbackService,
        resolveOrderDocByReference,
        verifyRequestUser,
        isAdminEmail: (email?: string) => getEffectiveAdminEmails().includes(String(email || '').toLowerCase().trim()),
        timingSafeCompareStrings,
        checkRateLimit,
        getClientIpKey,
    })
);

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



// REST Endpoint: Seed Silver & FC
app.get('/api/seed-fc', (req, res) => {
    res.json({ success: true, message: 'Seeding is now handled client-side.' });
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

app.get('/robots.txt', (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const robotsPath = path.join(process.cwd(), 'public', 'robots.txt');
  if (fs.existsSync(robotsPath)) {
    return res.sendFile(robotsPath);
  }

  res.send(`User-agent: *
Allow: /

# Private & Administrative Routes
Disallow: /admin
Disallow: /api/

# Sitemap Indexing
Sitemap: https://kingjdeals.site/sitemap.xml`);
});

// Explicit sitemap routes and trailing slash / extensionless redirects
app.get(['/sitemap', '/sitemap/'], (req, res) => {
  res.redirect(301, 'https://kingjdeals.site/sitemap.xml');
});

app.get(['/sitemap.xml', '/sitemap.xml/'], (req, res) => {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const sitemapPath = path.join(process.cwd(), 'public', 'sitemap.xml');
  if (fs.existsSync(sitemapPath)) {
    return res.sendFile(sitemapPath);
  }

  const today = new Date().toISOString().split('T')[0];
  res.send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <!-- Homepage -->
  <url>
    <loc>https://kingjdeals.site/</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>1.0</priority>
  </url>

  <!-- Category Hubs -->
  <url>
    <loc>https://kingjdeals.site/data-bundles</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.9</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/results-checker</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.9</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/booking-codes</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/game-coins</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/pc-games</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/premium-apps</loc>
    <lastmod>${today}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.7</priority>
  </url>

  <!-- Specific Service Pages -->
  <url>
    <loc>https://kingjdeals.site/mtn-data-bundles</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.9</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/telecel-data-bundles</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/airteltigo-data-bundles</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/wassce-results-checker</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.9</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/bece-results-checker</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/novdec-results-checker</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/fc-mobile-points</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/pubg-mobile-uc</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/fc-26</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>
  </url>

  <!-- Informational and Policy Pages -->
  <url>
    <loc>https://kingjdeals.site/about</loc>
    <lastmod>${today}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.6</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/contact</loc>
    <lastmod>${today}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.6</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/privacy</loc>
    <lastmod>${today}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.4</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/terms</loc>
    <lastmod>${today}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.4</priority>
  </url>
  <url>
    <loc>https://kingjdeals.site/refund-policy</loc>
    <lastmod>${today}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.4</priority>
  </url>
</urlset>`);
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

// Cached Firestore bundle retrieval for SEO server-rendered HTML
let cachedSeoBundles: any[] = [];
let lastSeoBundleFetch = 0;
async function getLiveBundlesForSeo() {
  const now = Date.now();
  if (cachedSeoBundles.length > 0 && (now - lastSeoBundleFetch) < 30000) {
    return cachedSeoBundles;
  }
  try {
    const snap = await clientGetDocs(clientCollection(serverClientDb, "bundles"));
    cachedSeoBundles = snap.docs.map(doc => ({ id: doc.id, ...doc.data() as any }));
    lastSeoBundleFetch = now;
  } catch (err: any) {
    console.warn("[SEO Server Bundles] Notice fetching live bundles:", err.message || err);
  }
  return cachedSeoBundles;
}

// React App Serving
async function startServer() {
  console.log("[Startup] Checking payment gateway configuration...");
  const hasPaystackSecret = Boolean(getPaystackSecretKey());
  const hasPaystackPublic = Boolean(getPaystackPublicKey());
  const moolreReadiness = getMoolreReadiness();
  const moolreFirebaseReadiness = getMoolreFirebaseReadiness();
  console.log(`[Startup] PAYSTACK_SECRET_KEY Configured: ${hasPaystackSecret ? "YES" : "NO"}`);
  console.log(`[Startup] PAYSTACK_PUBLIC_KEY Configured: ${hasPaystackPublic ? "YES" : "NO"}`);
  console.log(`[Startup] MOOLRE_ENVIRONMENT: ${moolreReadiness.environment}, STAGING_MODE: ${moolreReadiness.stagingMode ? "YES" : "NO"}, Collection Configured: ${moolreReadiness.collectionConfigured ? "YES" : "NO"}, Callback Secret: ${moolreReadiness.callbackConfigured ? "YES" : "NO"}`);
  console.log(`[Startup] Moolre Firebase Isolation: App=${moolreFirebaseReadiness.appName}, Configured=${moolreFirebaseReadiness.configured ? "YES" : "NO"}, Project=${moolreFirebaseReadiness.projectId || "UNCONFIGURED"}, Database=${moolreFirebaseReadiness.databaseId}`);

  if (isMoolreStagingMode()) {
    console.log("[Startup] Frontend SPA serving DISABLED (backend-only Moolre staging mode).");
    app.use((req, res) => {
      return res.status(403).json({
        success: false,
        stagingMode: true,
        error: "Frontend SPA is disabled in MOOLRE_STAGING_MODE (backend-only staging service).",
      });
    });
    app.listen(3000, "0.0.0.0", () => console.log('Moolre staging backend-only server running on 3000'));
    return;
  }

  const isProd = process.env.NODE_ENV === "production" || (typeof __filename !== 'undefined' && __filename.includes('dist'));

  if (!isProd) {
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: "spa" });
    
    // SEO Routes Middleware in Development
    app.use(async (req, res, next) => {
      if (req.method !== 'GET') return next();
      const seo = getSeoPageData(req.path);
      if (!seo) return next();
      try {
        const indexPath = path.join(process.cwd(), 'index.html');
        if (fs.existsSync(indexPath)) {
          let template = fs.readFileSync(indexPath, 'utf8');
          template = await vite.transformIndexHtml(req.url, template);
          const liveBundles = await getLiveBundlesForSeo();
          const html = renderSeoHtml(template, seo, liveBundles);
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          return res.status(200).send(html);
        }
      } catch (err) {
        console.warn("[Dev SEO Route Middleware Error]", err);
      }
      next();
    });

    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', async (req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      const seo = getSeoPageData(req.path);
      const indexPath = path.join(distPath, 'index.html');
      const fileExists = fs.existsSync(indexPath);

      if (seo && fileExists) {
        try {
          const template = fs.readFileSync(indexPath, 'utf8');
          const liveBundles = await getLiveBundlesForSeo();
          const html = renderSeoHtml(template, seo, liveBundles);
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          return res.status(200).send(html);
        } catch (err) {
          console.error("[Prod SEO Serve Error]", err);
        }
      }

      if (!fileExists) {
        console.error("[Production HTML Fallback Error] dist/index.html missing at path:", indexPath);
        return res.status(503).json({
          success: false,
          error: "Service Unavailable: Application build output missing (dist/index.html). Please run 'npm run build'.",
          timestamp: new Date().toISOString()
        });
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
  app.listen(3000, "0.0.0.0", () => console.log('Server running on 3000'));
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
  moolreHttpClient,
  moolrePaymentService,
  moolreCallbackService,
  withOrderUpdateLock,
  executeFencedAdminOrderUpdate,
  initializeFirebaseAdminFromEnv,
  initializeDefaultFirebaseAdmin,
  isDefaultAdminFirestoreConfigured,
  isMoolreStagingAdminFirestoreReady,
  isProtectedPaidOrFulfilledState,
  resetRateLimits,
  sanitizeOrderForCustomerHistory,
  deriveSeparatedOrderStatuses,
  localOrderLedger,
  localVerifiedPayments,
  stagingOrderLedger,
  stagingVerifiedPayments,
  STAGING_ORDER_LEDGER_FILE,
  getEffectiveAdminEmails,
  calculateAuthoritativePrice,
  isServiceStocked,
  resolveOrderDocByReference,
  recordLocalOrder,
  recordVerifiedPayment,
  recordAdminOrderStatusInLedger,
  serverChristmasOps,
  serverResultCheckerOps
};
