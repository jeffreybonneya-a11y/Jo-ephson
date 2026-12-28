import {
  buildOrderArchivePatch,
  evaluateOrderDeletionEligibility,
  isOrderArchivedOrDeleted,
  type OrderAuditEntry,
  type OrderDeletionEligibilityCode,
} from '../lib/orderArchive';

export interface OrderDocSnapshot {
  exists: boolean;
  id: string;
  data: Record<string, any>;
}

export interface OrderDeletionAdapter {
  getDoc: (collectionName: 'orders' | 'agent_orders', docId: string) => Promise<OrderDocSnapshot>;
  findOrderDocByField: (
    fieldName: 'id' | 'reference' | 'orderId' | 'paymentReference' | 'paystackReference',
    value: string
  ) => Promise<OrderDocSnapshot | null>;
  findAgentOrderDocByField?: (
    fieldName: 'id' | 'reference' | 'orderId' | 'paymentReference',
    value: string
  ) => Promise<OrderDocSnapshot | null>;
  hasCommissionLedger?: (orderId: string) => Promise<boolean>;
  patchDoc: (
    collectionName: 'orders' | 'agent_orders',
    docId: string,
    updates: Record<string, any>
  ) => Promise<void>;
  deleteDoc: (collectionName: 'orders' | 'agent_orders', docId: string) => Promise<void>;
  verifyDocDeleted?: (collectionName: 'orders' | 'agent_orders', docId: string) => Promise<boolean>;
  isTombstoned: (orderId: string) => boolean;
  isDurableTombstoned?: (keys: string[]) => Promise<boolean>;
  writeDurableTombstone?: (
    primaryDocId: string,
    keys: string[],
    entry: OrderAuditEntry
  ) => Promise<void>;
  recordTombstone: (keys: string[], entry: OrderAuditEntry) => void;
  withLock: <T>(orderId: string, fn: () => Promise<T>) => Promise<T>;
}

export interface AdminOrderDeletionResult {
  statusCode: number;
  body: {
    success: boolean;
    confirmed?: boolean;
    blocked?: boolean;
    code?: OrderDeletionEligibilityCode | string;
    action?: 'archived' | 'deleted' | 'already_archived' | 'already_deleted';
    orderId?: string;
    firestoreDocId?: string;
    agentOrderDocId?: string | null;
    archived?: boolean;
    deleted?: boolean;
    remainingWaitHours?: number;
    auditEntry?: OrderAuditEntry;
    error?: string;
  };
}

/**
 * Concurrency-safe, idempotent admin order deletion / archiving workflow.
 * - Resolves mismatches between logical `order.id`, payment reference, and actual Firestore doc ID.
 * - Enforces permanent deletion eligibility strictly:
 *     - Paid, delivered, processing, accepted, credited-commission, and requires_review orders are protected.
 *     - Pending and abandoned unpaid orders require a 48-hour waiting period.
 *     - Failed and cancelled unpaid orders are eligible immediately.
 * - Writes a durable tombstone before deleting so restarts, sync loops, delayed webhooks,
 *   or background reconciliation can never resurrect a permanently deleted order.
 * - Confirms Firestore deletion before reporting success.
 * - Never touches `agent_commissions`, `audit_logs`, customer `walletBalance`, or agent `profit_balance`.
 */
export async function executeAdminOrderDeletion(params: {
  requestedOrderId: string;
  firestoreDocIdHint?: string;
  adminEmail: string;
  adminUid: string;
  reason?: string;
  forceArchive?: boolean;
  nowIso?: string;
  nowMs?: number;
  adapter: OrderDeletionAdapter;
}): Promise<AdminOrderDeletionResult> {
  const requestedId = String(params.requestedOrderId || '').trim();
  const hintDocId = String(params.firestoreDocIdHint || '').trim();
  const primaryId = hintDocId || requestedId;
  const nowIso = params.nowIso || new Date().toISOString();
  const nowMs = params.nowMs ?? Date.parse(nowIso);
  const { adapter, adminEmail, adminUid } = params;

  if (!primaryId || !/^[a-zA-Z0-9_-]{1,128}$/.test(primaryId)) {
    return {
      statusCode: 400,
      body: { success: false, error: 'Invalid orderId format' },
    };
  }

  return adapter.withLock(primaryId, async () => {
    // 1. Resolve authoritative `orders` document ID (handles order.id / paymentReference vs doc.id mismatch)
    let orderSnap = await adapter.getDoc('orders', primaryId);
    if (!orderSnap.exists && requestedId && requestedId !== primaryId) {
      orderSnap = await adapter.getDoc('orders', requestedId);
    }
    if (!orderSnap.exists) {
      const lookupValues = Array.from(new Set([requestedId, primaryId].filter(Boolean)));
      for (const lookupValue of lookupValues) {
        for (const field of ['id', 'reference', 'orderId', 'paymentReference', 'paystackReference'] as const) {
          const matched = await adapter.findOrderDocByField(field, lookupValue);
          if (matched && matched.exists) {
            orderSnap = matched;
            break;
          }
        }
        if (orderSnap.exists) break;
      }
    }

    const resolvedDocId = orderSnap.exists ? orderSnap.id : primaryId;

    // 2. Resolve matching `agent_orders` document (direct ID + field fallback)
    let agentOrderSnap = await adapter.getDoc('agent_orders', resolvedDocId);
    if (!agentOrderSnap.exists && requestedId && requestedId !== resolvedDocId) {
      agentOrderSnap = await adapter.getDoc('agent_orders', requestedId);
    }
    if (!agentOrderSnap.exists && adapter.findAgentOrderDocByField) {
      const lookupValues = Array.from(
        new Set(
          [
            resolvedDocId,
            requestedId,
            primaryId,
            String(orderSnap.data?.id || '').trim(),
            String(orderSnap.data?.reference || '').trim(),
            String(orderSnap.data?.paymentReference || '').trim(),
            String(orderSnap.data?.paystackReference || '').trim(),
          ].filter(Boolean)
        )
      );
      for (const lookupValue of lookupValues) {
        for (const field of ['id', 'paymentReference', 'orderId', 'reference'] as const) {
          const matched = await adapter.findAgentOrderDocByField(field, lookupValue);
          if (matched && matched.exists) {
            agentOrderSnap = matched;
            break;
          }
        }
        if (agentOrderSnap.exists) break;
      }
    }
    const agentOrderDocId = agentOrderSnap.exists ? agentOrderSnap.id : null;

    // Gather all keys associated with this order so tombstones block any sync/webhook resurrection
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
          String(orderSnap.data?.paymentReference || '').trim(),
          String(orderSnap.data?.paystackReference || '').trim(),
          String(orderSnap.data?.transactionReference || '').trim(),
          String(agentOrderSnap.data?.id || '').trim(),
          String(agentOrderSnap.data?.paymentReference || '').trim(),
        ].filter(Boolean)
      )
    );

    // 3. Handle missing documents idempotently
    if (!orderSnap.exists && !agentOrderSnap.exists) {
      const isLocallyTombstoned = tombstoneKeys.some((k) => adapter.isTombstoned(k));
      const isDurablyTombstoned = adapter.isDurableTombstoned
        ? await adapter.isDurableTombstoned(tombstoneKeys)
        : false;
      if (isLocallyTombstoned || isDurablyTombstoned) {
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

    // 5. Explicit opt-in archiving (if caller requests forceArchive: true)
    if (params.forceArchive) {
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
          archiveReason: auditEntry.reason,
          previousStatus: String(agentOrderSnap.data.previousStatus || agentOrderSnap.data.status || ''),
        });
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

    // 6. Check commission ledger existence so credited commissions can never be orphaned
    const hasCommissionLedger = adapter.hasCommissionLedger
      ? await adapter.hasCommissionLedger(resolvedDocId)
      : false;

    const eligibility = evaluateOrderDeletionEligibility(
      orderSnap.exists ? orderSnap.data : null,
      agentOrderSnap.exists ? agentOrderSnap.data : null,
      {
        docId: resolvedDocId,
        hasCommissionLedger,
        nowMs,
      }
    );

    if (!eligibility.eligible) {
      return {
        statusCode: 409,
        body: {
          success: false,
          confirmed: false,
          blocked: true,
          code: eligibility.code,
          orderId: requestedId || resolvedDocId,
          firestoreDocId: resolvedDocId,
          agentOrderDocId,
          deleted: false,
          ...(eligibility.remainingWaitHours !== undefined
            ? { remainingWaitHours: eligibility.remainingWaitHours }
            : {}),
          error: eligibility.reason,
        },
      };
    }

    // 7. Extra safety invariant: confirm no confirmed external transaction ID exists on unpaid pending/abandoned orders
    const externalTxId = String(
      orderSnap.data?.externalTransactionId ||
        agentOrderSnap.data?.externalTransactionId ||
        orderSnap.data?.moolreReference ||
        agentOrderSnap.data?.moolreReference ||
        ''
    ).trim();
    if (externalTxId) {
      return {
        statusCode: 409,
        body: {
          success: false,
          confirmed: false,
          blocked: true,
          code: 'PROTECTED_PAYMENT_RECORD',
          orderId: requestedId || resolvedDocId,
          firestoreDocId: resolvedDocId,
          agentOrderDocId,
          deleted: false,
          error: 'Cannot permanently delete: this order contains an external payment transaction reference that must be preserved.',
        },
      };
    }

    // 8. Build audit metadata and persist durable tombstone FIRST before deleting documents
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

    if (adapter.writeDurableTombstone) {
      await adapter.writeDurableTombstone(resolvedDocId, tombstoneKeys, auditEntry);
    }

    // 9. Permanently delete from `orders` and `agent_orders`
    if (orderSnap.exists) {
      await adapter.deleteDoc('orders', resolvedDocId);
    }
    if (agentOrderSnap.exists) {
      await adapter.deleteDoc('agent_orders', agentOrderSnap.id);
    }

    // 10. Confirm deletion in Firestore before reporting success
    if (adapter.verifyDocDeleted) {
      if (orderSnap.exists) {
        const orderGone = await adapter.verifyDocDeleted('orders', resolvedDocId);
        if (!orderGone) {
          throw new Error(`Order ${resolvedDocId} could not be confirmed deleted from Firestore orders collection.`);
        }
      }
      if (agentOrderSnap.exists) {
        const agentGone = await adapter.verifyDocDeleted('agent_orders', agentOrderSnap.id);
        if (!agentGone) {
          throw new Error(`Agent order ${agentOrderSnap.id} could not be confirmed deleted from Firestore agent_orders collection.`);
        }
      }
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
