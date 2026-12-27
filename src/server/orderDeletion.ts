import {
  buildOrderArchivePatch,
  hasFinancialOrCommissionRecords,
  isOrderArchivedOrDeleted,
  type OrderAuditEntry,
} from '../lib/orderArchive';

export interface OrderDocSnapshot {
  exists: boolean;
  id: string;
  data: Record<string, any>;
}

export interface OrderDeletionAdapter {
  getDoc: (collectionName: 'orders' | 'agent_orders', docId: string) => Promise<OrderDocSnapshot>;
  findOrderDocByField: (
    fieldName: 'id' | 'reference' | 'orderId' | 'paymentReference',
    value: string
  ) => Promise<OrderDocSnapshot | null>;
  patchDoc: (
    collectionName: 'orders' | 'agent_orders',
    docId: string,
    updates: Record<string, any>
  ) => Promise<void>;
  deleteDoc: (collectionName: 'orders' | 'agent_orders', docId: string) => Promise<void>;
  isTombstoned: (orderId: string) => boolean;
  recordTombstone: (keys: string[], entry: OrderAuditEntry) => void;
  withLock: <T>(orderId: string, fn: () => Promise<T>) => Promise<T>;
}

export interface AdminOrderDeletionResult {
  statusCode: number;
  body: {
    success: boolean;
    confirmed?: boolean;
    action?: 'archived' | 'deleted' | 'already_archived' | 'already_deleted';
    orderId?: string;
    firestoreDocId?: string;
    agentOrderDocId?: string | null;
    archived?: boolean;
    deleted?: boolean;
    auditEntry?: OrderAuditEntry;
    error?: string;
  };
}

/**
 * Concurrency-safe, idempotent admin order deletion / archiving workflow.
 * - Resolves mismatches between logical `order.id` and actual Firestore document ID.
 * - Soft-deletes (archives) any order with payment, verification, fulfillment, or
 *   commission records so financial history and references are preserved intact.
 * - Never modifies agent `profit_balance`, customer `walletBalance`, or commission flags.
 * - Coordinates both `orders` and `agent_orders` collections.
 * - Always writes a persistent tombstone so background payment sync never resurrects it.
 */
export async function executeAdminOrderDeletion(params: {
  requestedOrderId: string;
  firestoreDocIdHint?: string;
  adminEmail: string;
  adminUid: string;
  reason?: string;
  forceArchive?: boolean;
  nowIso?: string;
  adapter: OrderDeletionAdapter;
}): Promise<AdminOrderDeletionResult> {
  const requestedId = String(params.requestedOrderId || '').trim();
  const hintDocId = String(params.firestoreDocIdHint || '').trim();
  const primaryId = hintDocId || requestedId;
  const nowIso = params.nowIso || new Date().toISOString();
  const { adapter, adminEmail, adminUid } = params;

  if (!primaryId || !/^[a-zA-Z0-9_-]{1,128}$/.test(primaryId)) {
    return {
      statusCode: 400,
      body: { success: false, error: 'Invalid orderId format' },
    };
  }

  return adapter.withLock(primaryId, async () => {
    // 1. Resolve authoritative `orders` document ID (handles order.id vs doc.id mismatch)
    let orderSnap = await adapter.getDoc('orders', primaryId);
    if (!orderSnap.exists && requestedId && requestedId !== primaryId) {
      orderSnap = await adapter.getDoc('orders', requestedId);
    }
    if (!orderSnap.exists) {
      const lookupValue = requestedId || primaryId;
      for (const field of ['id', 'reference', 'orderId', 'paymentReference'] as const) {
        const matched = await adapter.findOrderDocByField(field, lookupValue);
        if (matched && matched.exists) {
          orderSnap = matched;
          break;
        }
      }
    }

    const resolvedDocId = orderSnap.exists ? orderSnap.id : primaryId;

    // 2. Resolve matching `agent_orders` document (if any)
    let agentOrderSnap = await adapter.getDoc('agent_orders', resolvedDocId);
    if (!agentOrderSnap.exists && requestedId && requestedId !== resolvedDocId) {
      agentOrderSnap = await adapter.getDoc('agent_orders', requestedId);
    }
    const agentOrderDocId = agentOrderSnap.exists ? agentOrderSnap.id : null;

    // Gather all keys associated with this order so tombstones block any sync resurrection
    const tombstoneKeys = Array.from(
      new Set(
        [
          primaryId,
          requestedId,
          resolvedDocId,
          agentOrderDocId || '',
          String(orderSnap.data?.id || '').trim(),
          String(orderSnap.data?.reference || '').trim(),
          String(orderSnap.data?.orderId || '').trim(),
        ].filter(Boolean)
      )
    );

    // 3. Handle missing documents idempotently
    if (!orderSnap.exists && !agentOrderSnap.exists) {
      if (tombstoneKeys.some((k) => adapter.isTombstoned(k))) {
        return {
          statusCode: 200,
          body: {
            success: true,
            confirmed: true,
            action: 'already_deleted',
            orderId: requestedId || primaryId,
            firestoreDocId: resolvedDocId,
            agentOrderDocId: null,
            deleted: true,
          },
        };
      }
      return {
        statusCode: 404,
        body: {
          success: false,
          error: `Order ${requestedId || primaryId} was not found in Firestore.`,
        },
      };
    }

    // 4. Idempotent guard if already archived
    if (orderSnap.exists && isOrderArchivedOrDeleted(orderSnap.data)) {
      const existingAudit: OrderAuditEntry = {
        action: 'archived',
        orderId: requestedId || resolvedDocId,
        firestoreDocId: resolvedDocId,
        actorEmail: String(orderSnap.data.archivedBy || adminEmail),
        actorUid: String(orderSnap.data.archivedByUid || adminUid),
        timestampIso: String(orderSnap.data.archivedAtIso || nowIso),
        reason: String(orderSnap.data.archiveReason || params.reason || 'admin_deleted'),
        previousStatus: String(orderSnap.data.previousStatus || orderSnap.data.status || ''),
        previousPaymentStatus: String(
          orderSnap.data.previousPaymentStatus || orderSnap.data.paymentStatus || ''
        ),
        hadFinancialRecords: true,
      };
      // Ensure agent_orders mirror is also marked archived if it slipped out of sync
      if (agentOrderSnap.exists && !isOrderArchivedOrDeleted(agentOrderSnap.data)) {
        await adapter.patchDoc('agent_orders', agentOrderSnap.id, {
          isArchived: true,
          archived: true,
          isDeleted: true,
          deleted: true,
          archiveStatus: 'archived',
          deletionMode: 'archived',
          archivedAt: { __firestoreTimestamp: nowIso },
          archivedAtIso: nowIso,
          archivedBy: adminEmail,
          archivedByUid: adminUid,
          previousStatus: String(agentOrderSnap.data.previousStatus || agentOrderSnap.data.status || ''),
        });
      }
      adapter.recordTombstone(tombstoneKeys, existingAudit);
      return {
        statusCode: 200,
        body: {
          success: true,
          confirmed: true,
          action: 'already_archived',
          orderId: requestedId || resolvedDocId,
          firestoreDocId: resolvedDocId,
          agentOrderDocId,
          archived: true,
          auditEntry: existingAudit,
        },
      };
    }

    // 5. Decide between soft-delete archive vs permanent delete
    const mustArchive =
      Boolean(params.forceArchive) ||
      hasFinancialOrCommissionRecords(
        orderSnap.exists ? orderSnap.data : null,
        agentOrderSnap.exists ? agentOrderSnap.data : null,
        resolvedDocId
      );

    if (mustArchive) {
      const baseData = orderSnap.exists ? orderSnap.data : agentOrderSnap.data;
      const { patch, auditEntry } = buildOrderArchivePatch({
        existingOrder: baseData,
        orderId: requestedId || resolvedDocId,
        firestoreDocId: resolvedDocId,
        adminEmail,
        adminUid,
        nowIso,
        reason: params.reason,
      });

      if (orderSnap.exists) {
        await adapter.patchDoc('orders', resolvedDocId, patch);
      }

      if (agentOrderSnap.exists) {
        const agentPatch: Record<string, any> = {
          isArchived: true,
          archived: true,
          isDeleted: true,
          deleted: true,
          archiveStatus: 'archived',
          deletionMode: 'archived',
          archivedAt: { __firestoreTimestamp: nowIso },
          archivedAtIso: nowIso,
          archivedBy: adminEmail,
          archivedByUid: adminUid,
          archiveReason: auditEntry.reason,
          previousStatus: String(agentOrderSnap.data.previousStatus || agentOrderSnap.data.status || ''),
        };
        await adapter.patchDoc('agent_orders', agentOrderSnap.id, agentPatch);
      }

      adapter.recordTombstone(tombstoneKeys, auditEntry);

      return {
        statusCode: 200,
        body: {
          success: true,
          confirmed: true,
          action: 'archived',
          orderId: requestedId || resolvedDocId,
          firestoreDocId: resolvedDocId,
          agentOrderDocId,
          archived: true,
          auditEntry,
        },
      };
    }

    // Unpaid / declined / cancelled order with NO payment, verification, or commission records
    const baseData = orderSnap.exists ? orderSnap.data : agentOrderSnap.data;
    const auditEntry: OrderAuditEntry = {
      action: 'deleted',
      orderId: requestedId || resolvedDocId,
      firestoreDocId: resolvedDocId,
      actorEmail: adminEmail,
      actorUid: adminUid,
      timestampIso: nowIso,
      reason: String(params.reason || 'admin_deleted').trim() || 'admin_deleted',
      previousStatus: String(baseData?.status || ''),
      previousPaymentStatus: String(baseData?.paymentStatus || ''),
      hadFinancialRecords: false,
    };

    if (orderSnap.exists) {
      await adapter.deleteDoc('orders', resolvedDocId);
    }
    if (agentOrderSnap.exists) {
      await adapter.deleteDoc('agent_orders', agentOrderSnap.id);
    }

    adapter.recordTombstone(tombstoneKeys, auditEntry);

    return {
      statusCode: 200,
      body: {
        success: true,
        confirmed: true,
        action: 'deleted',
        orderId: requestedId || resolvedDocId,
        firestoreDocId: resolvedDocId,
        agentOrderDocId,
        deleted: true,
        auditEntry,
      },
    };
  });
}
