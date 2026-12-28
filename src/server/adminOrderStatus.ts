import crypto from 'node:crypto';
import {
  FULFILLMENT_ACTION_STATUSES,
  evaluateOrderPaymentGate,
  isAgentCommissionAlreadyCredited,
  isAgentUnlockOrderRecord,
  type PaymentGateResult,
} from '../lib/orderPaymentGate.ts';

export interface AdminOrderDocSnapshot {
  exists: boolean;
  id: string;
  data: Record<string, any>;
  updateTime?: string;
}

export type AtomicWriteOp =
  | {
      type: 'create';
      collection: string;
      docId: string;
      data: Record<string, any>;
    }
  | {
      type: 'update';
      collection: string;
      docId: string;
      data: Record<string, any>;
      expectedUpdateTime?: string;
    }
  | {
      type: 'upsert';
      collection: string;
      docId: string;
      data: Record<string, any>;
    }
  | {
      type: 'increment';
      collection: string;
      docId: string;
      field: string;
      delta: number;
    };

export interface AdminOrderStatusAdapter {
  getDoc: (
    collectionName: string,
    docId: string,
    idToken: string
  ) => Promise<AdminOrderDocSnapshot>;
  commitAtomic: (
    ops: AtomicWriteOp[],
    idToken: string
  ) => Promise<void>;
  withLock: <T>(orderId: string, fn: () => Promise<T>) => Promise<T>;
  recordLedger?: (orderId: string, statusFields: Record<string, any>) => void;
  generateAuditId?: (orderId: string, action: string) => string;
}

export interface ExecuteAdminOrderStatusParams {
  orderId: string;
  requestedStatus: string;
  adminEmail: string;
  adminUid?: string;
  idToken: string;
  baseFulfillmentUpdatedAtMs?: number;
  agentUnlockAction?: 'grant' | 'relock';
  revertAgentProfit?: boolean;
  allowedStatuses: Set<string>;
  fulfillmentStatusMap: Record<string, string>;
  adapter: AdminOrderStatusAdapter;
}

export interface ExecuteAdminOrderStatusResult {
  statusCode: number;
  body: Record<string, any>;
}

function isPreconditionConflictError(err: any): boolean {
  const status = Number(err?.httpStatus || 0);
  const code = err?.code;
  const msg = String(err?.message || '');
  return (
    status === 409 ||
    status === 412 ||
    code === 6 ||
    code === 9 ||
    code === 10 ||
    /ALREADY_EXISTS|FAILED_PRECONDITION|ABORTED|update time/i.test(msg)
  );
}

export function isAmbiguousCommitError(err: any): boolean {
  const status = Number(err?.httpStatus || 0);
  const code = String(err?.code || '').toUpperCase();
  const msg = String(err?.message || '');
  if (
    status === 408 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  ) {
    return true;
  }
  return (
    code === 'ECONNABORTED' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'DEADLINE_EXCEEDED' ||
    code === 'UNAVAILABLE' ||
    code === 'UNKNOWN' ||
    /timeout|timed out|socket hang up|network error|ECONNRESET|ECONNABORTED|ETIMEDOUT|UNAVAILABLE|DEADLINE_EXCEEDED/i.test(
      msg
    )
  );
}

function getPaymentGateHttpStatus(gate: PaymentGateResult): number {
  if (gate.code === 'ORDER_MISSING') return 404;
  if (gate.code === 'TERMINAL_ORDER_STATE' || gate.code === 'ARCHIVED_ORDER') return 409;
  return 403;
}

function buildSafeAuditLogId(orderId: string, action: string): string {
  const prefix = action === 'manual_agent_unlock_relock' ? 'relock' : 'unlock';
  const suffix = crypto.randomBytes(6).toString('hex');
  const trimmedOrderId = orderId.slice(0, 64);
  return `${prefix}_${trimmedOrderId}_${Date.now()}_${suffix}`;
}

export async function executeAdminOrderStatusUpdate(
  params: ExecuteAdminOrderStatusParams
): Promise<ExecuteAdminOrderStatusResult> {
  const {
    orderId,
    requestedStatus,
    adminEmail,
    adminUid = '',
    idToken,
    baseFulfillmentUpdatedAtMs = 0,
    agentUnlockAction,
    revertAgentProfit = false,
    allowedStatuses,
    fulfillmentStatusMap,
    adapter,
  } = params;

  if (!orderId || !/^[a-zA-Z0-9_-]{1,128}$/.test(orderId)) {
    return { statusCode: 400, body: { success: false, error: 'Invalid orderId format' } };
  }

  if (!allowedStatuses.has(requestedStatus)) {
    return {
      statusCode: 400,
      body: {
        success: false,
        error: `Invalid order status "${requestedStatus}". Allowed: ${Array.from(allowedStatuses).join(', ')}`,
      },
    };
  }

  if (
    agentUnlockAction !== undefined &&
    agentUnlockAction !== 'grant' &&
    agentUnlockAction !== 'relock'
  ) {
    return {
      statusCode: 400,
      body: { success: false, error: 'Invalid agentUnlockAction value' },
    };
  }

  return adapter.withLock(orderId, async () => {
    const existingSnap = await adapter.getDoc('orders', orderId, idToken);
    if (!existingSnap.exists) {
      return {
        statusCode: 404,
        body: { success: false, error: `Order ${orderId} not found in Firestore` },
      };
    }

    const existingData = existingSnap.data || {};
    const isAgentUnlockOrder = isAgentUnlockOrderRecord(existingData);

    // Prevent callers from abusing agentUnlockAction on standard customer/agent orders
    if (agentUnlockAction && !isAgentUnlockOrder) {
      return {
        statusCode: 403,
        body: {
          success: false,
          blocked: true,
          code: 'AGENT_UNLOCK_ACTION_FORBIDDEN',
          error: 'agentUnlockAction is only permitted for agent access unlock orders.',
        },
      };
    }

    // Read related docs inside the lock before building a single atomic commit
    let agentOrderSnap: AdminOrderDocSnapshot | null = null;
    try {
      const snap = await adapter.getDoc('agent_orders', orderId, idToken);
      if (snap && snap.exists) agentOrderSnap = snap;
    } catch (agentOrderErr: any) {
      console.warn(
        `[Admin Order Status] agent_orders read notice for ${orderId}:`,
        agentOrderErr?.message || agentOrderErr
      );
    }

    let efOrderSnap: AdminOrderDocSnapshot | null = null;
    try {
      const snap = await adapter.getDoc('efootballOrders', orderId, idToken);
      if (snap && snap.exists) efOrderSnap = snap;
    } catch (efErr: any) {
      console.warn(
        `[Admin Order Status] efootballOrders read notice for ${orderId}:`,
        efErr?.message || efErr
      );
    }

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

    const isFulfillmentTransition = FULFILLMENT_ACTION_STATUSES.has(requestedStatus);
    const isExplicitManualAgentUnlock =
      isAgentUnlockOrder &&
      agentUnlockAction === 'grant' &&
      requestedStatus === 'delivered';
    const isExplicitManualRelock =
      isAgentUnlockOrder && agentUnlockAction === 'relock';

    // Mandatory server-side fail-closed payment verification gate.
    const paymentGate = evaluateOrderPaymentGate(existingData, { orderId });
    if (isFulfillmentTransition && !isExplicitManualAgentUnlock && !paymentGate.allowed) {
      return {
        statusCode: getPaymentGateHttpStatus(paymentGate),
        body: {
          success: false,
          blocked: true,
          code: paymentGate.code,
          badge: paymentGate.badge,
          error: paymentGate.reason,
          paymentGate,
        },
      };
    }

    // Deterministic commission ledger read (agent_commissions/{orderId})
    const agentIdVal = String(existingData.agent_id || existingData.agentId || '').trim();
    const agentProfitVal = Number(existingData.agent_profit || existingData.profit || 0);
    const hasValidAgentProfit =
      !isAgentUnlockOrder &&
      Boolean(agentIdVal) &&
      Number.isFinite(agentProfitVal) &&
      agentProfitVal > 0;

    let commissionSnap: AdminOrderDocSnapshot = { exists: false, id: orderId, data: {} };
    if (hasValidAgentProfit && (requestedStatus === 'delivered' || revertAgentProfit)) {
      commissionSnap = await adapter.getDoc('agent_commissions', orderId, idToken);
    }

    const commissionStatus = String(commissionSnap.data?.status || '').toLowerCase().trim();
    const existingAlreadyCredited =
      commissionStatus === 'credited' ||
      isAgentCommissionAlreadyCredited(existingData, agentOrderSnap?.data);

    // Determine whether this atomic commit should credit or reverse commission
    const shouldCreditCommission =
      requestedStatus === 'delivered' &&
      hasValidAgentProfit &&
      paymentGate.allowed &&
      !existingAlreadyCredited &&
      commissionStatus !== 'credited';

    const shouldRevertCommission =
      revertAgentProfit &&
      hasValidAgentProfit &&
      commissionStatus !== 'reversed' &&
      existingAlreadyCredited;

    if (revertAgentProfit && !shouldRevertCommission) {
      return {
        statusCode: 409,
        body: {
          success: false,
          blocked: true,
          code: 'COMMISSION_NOT_CREDITED',
          error: 'Cannot revert agent profit because no active commission credit exists for this order.',
        },
      };
    }

    const fulfillmentStatus = fulfillmentStatusMap[requestedStatus] || requestedStatus.toUpperCase();
    const nowIso = new Date().toISOString();
    const tsObj = { __firestoreTimestamp: nowIso };
    const nextFulfillmentUpdatedAtMs = Math.max(Date.now(), existingFulfillUpdatedMs + 1);

    // Never fabricate paymentStatus from order status strings.
    const orderUpdates: Record<string, any> = {
      status: requestedStatus,
      fulfillmentStatus,
      adminStatus: fulfillmentStatus,
      fulfillmentUpdatedAtMs: nextFulfillmentUpdatedAtMs,
      updatedAt: tsObj,
      updatedBy: adminEmail,
    };

    const ops: AtomicWriteOp[] = [];
    let expectedProfitCredited = 0;
    let expectedProfitReverted = 0;
    let expectedCreditCount = 0;

    if (shouldCreditCommission) {
      const nextCreditCount =
        commissionSnap.exists && Number.isFinite(Number(commissionSnap.data?.creditCount))
          ? Number(commissionSnap.data.creditCount) + 1
          : 1;
      expectedCreditCount = nextCreditCount;
      expectedProfitCredited = agentProfitVal;

      orderUpdates.profit_credited = true;
      orderUpdates.profitAwarded = true;
      orderUpdates.profitCreditedAmount = agentProfitVal;
      orderUpdates.profitCreditedAt = tsObj;
      orderUpdates.profitCreditedBy = adminEmail;
      orderUpdates.commissionLedgerId = orderId;

      const commissionPayload: Record<string, any> = {
        id: orderId,
        orderId,
        agentId: agentIdVal,
        amount: agentProfitVal,
        amountPesewas: Math.round(agentProfitVal * 100),
        currency: 'GHS',
        status: 'credited',
        creditCount: nextCreditCount,
        paymentReference: String(existingData.paymentReference || ''),
        creditedAt: tsObj,
        creditedBy: adminEmail,
        updatedAt: tsObj,
        ...(!commissionSnap.exists ? { createdAt: tsObj } : {}),
      };

      if (commissionSnap.exists) {
        ops.push({
          type: 'update',
          collection: 'agent_commissions',
          docId: orderId,
          data: commissionPayload,
          expectedUpdateTime: commissionSnap.updateTime,
        });
      } else {
        ops.push({
          type: 'create',
          collection: 'agent_commissions',
          docId: orderId,
          data: commissionPayload,
        });
      }

      ops.push({
        type: 'increment',
        collection: 'agents',
        docId: agentIdVal,
        field: 'profit_balance',
        delta: agentProfitVal,
      });
    } else if (shouldRevertCommission) {
      expectedProfitReverted = agentProfitVal;
      orderUpdates.profit_credited = false;
      orderUpdates.profitAwarded = false;
      orderUpdates.profitRevertedAt = tsObj;
      orderUpdates.profitRevertedBy = adminEmail;

      const reversalPayload: Record<string, any> = {
        id: orderId,
        orderId,
        agentId: agentIdVal,
        amount: agentProfitVal,
        amountPesewas: Math.round(agentProfitVal * 100),
        currency: 'GHS',
        status: 'reversed',
        reversedAmount: agentProfitVal,
        reversedAt: tsObj,
        reversedBy: adminEmail,
        updatedAt: tsObj,
        ...(!commissionSnap.exists
          ? {
              creditCount: 1,
              paymentReference: String(existingData.paymentReference || ''),
              legacyReverted: true,
              createdAt: tsObj,
            }
          : {}),
      };

      if (commissionSnap.exists) {
        ops.push({
          type: 'update',
          collection: 'agent_commissions',
          docId: orderId,
          data: reversalPayload,
          expectedUpdateTime: commissionSnap.updateTime,
        });
      } else {
        ops.push({
          type: 'create',
          collection: 'agent_commissions',
          docId: orderId,
          data: reversalPayload,
        });
      }

      ops.push({
        type: 'increment',
        collection: 'agents',
        docId: agentIdVal,
        field: 'profit_balance',
        delta: -agentProfitVal,
      });
    }

    // Handle manual Agent Access Unlock / Relock with immutable audit trail
    let agentUnlocked = false;
    let agentRelocked = false;
    let auditLogId: string | null = null;
    const targetUserId = String(existingData.userId || '').trim();
    const shouldGrantAgentAccess =
      isAgentUnlockOrder &&
      Boolean(targetUserId) &&
      (isExplicitManualAgentUnlock || (requestedStatus === 'delivered' && paymentGate.allowed));

    if (shouldGrantAgentAccess || (isExplicitManualRelock && Boolean(targetUserId))) {
      const userSnap: AdminOrderDocSnapshot = await adapter
        .getDoc('users', targetUserId, idToken)
        .catch(() => ({ exists: false, id: targetUserId, data: {} as Record<string, any> }));
      const previousIsAgent = Boolean(userSnap?.exists && userSnap.data?.isAgent === true);
      const isGrant = shouldGrantAgentAccess;
      const newIsAgent = isGrant;
      const paymentBypassed = isGrant ? !paymentGate.allowed : false;
      const auditAction = isGrant ? 'manual_agent_unlock_grant' : 'manual_agent_unlock_relock';

      if (isGrant) {
        agentUnlocked = true;
        orderUpdates.manualAgentUnlock = true;
        orderUpdates.manualUnlockBy = adminEmail;
        orderUpdates.manualUnlockAt = tsObj;
        orderUpdates.manualUnlockPaymentBypassed = paymentBypassed;
        orderUpdates.manualUnlockPreviousAccess = previousIsAgent;
        orderUpdates.manualUnlockNewAccess = true;

        if (userSnap && userSnap.exists) {
          ops.push({
            type: 'upsert',
            collection: 'users',
            docId: targetUserId,
            data: {
              isAgent: true,
              manualUnlockBy: adminEmail,
              manualUnlockAt: tsObj,
              manualUnlockOrderId: orderId,
              manualUnlockPaymentBypassed: paymentBypassed,
              updatedAt: tsObj,
            },
          });
        } else {
          const rawEmail = String(existingData.email || '').trim();
          const fallbackEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)
            ? rawEmail
            : `agent-${targetUserId.slice(0, 12)}@dataghananow.com`;
          const fallbackName =
            String(
              existingData.customerName || existingData.agentName || existingData.agent_name || ''
            ).trim() || (fallbackEmail.includes('@') ? fallbackEmail.split('@')[0] : 'Agent Customer');
          const fallbackPhone = String(existingData.phone || '').trim();
          ops.push({
            type: 'upsert',
            collection: 'users',
            docId: targetUserId,
            data: {
              uid: targetUserId,
              id: targetUserId,
              email: fallbackEmail,
              fullName: fallbackName,
              displayName: fallbackName,
              ...(fallbackPhone ? { phoneNumber: fallbackPhone } : {}),
              role: 'user',
              isAgent: true,
              walletBalance: 0,
              manualUnlockBy: adminEmail,
              manualUnlockAt: tsObj,
              manualUnlockOrderId: orderId,
              manualUnlockPaymentBypassed: paymentBypassed,
              createdAt: tsObj,
              updatedAt: tsObj,
            },
          });
        }
      } else {
        agentRelocked = true;
        orderUpdates.manualRelockBy = adminEmail;
        orderUpdates.manualRelockAt = tsObj;
        orderUpdates.manualUnlockPreviousAccess = previousIsAgent;
        orderUpdates.manualUnlockNewAccess = false;

        if (userSnap && userSnap.exists) {
          ops.push({
            type: 'upsert',
            collection: 'users',
            docId: targetUserId,
            data: {
              isAgent: false,
              manualRelockBy: adminEmail,
              manualRelockAt: tsObj,
              manualRelockOrderId: orderId,
              updatedAt: tsObj,
            },
          });
        }
      }

      // Immutable admin-only audit log entry committed atomically with the access change
      auditLogId = adapter.generateAuditId
        ? adapter.generateAuditId(orderId, auditAction)
        : buildSafeAuditLogId(orderId, auditAction);

      ops.push({
        type: 'create',
        collection: 'audit_logs',
        docId: auditLogId,
        data: {
          id: auditLogId,
          action: auditAction,
          adminEmail,
          adminUid,
          targetUserId,
          orderId,
          paymentBypassed,
          previousIsAgent,
          newIsAgent,
          previousOrderStatus: String(existingData.status || ''),
          newOrderStatus: requestedStatus,
          createdAt: tsObj,
        },
      });
    }

    // Order update ALWAYS goes in the same atomic commit (with optimistic concurrency guard)
    ops.unshift({
      type: 'update',
      collection: 'orders',
      docId: orderId,
      data: orderUpdates,
      expectedUpdateTime: existingSnap.updateTime,
    });

    if (agentOrderSnap && agentOrderSnap.exists) {
      const agentOrderUpdates: Record<string, any> = {
        status: requestedStatus,
        fulfillmentStatus,
        adminStatus: fulfillmentStatus,
        fulfillmentUpdatedAtMs: nextFulfillmentUpdatedAtMs,
        ...(shouldCreditCommission
          ? {
              profit_credited: true,
              profitAwarded: true,
              profitCreditedAmount: agentProfitVal,
              profitCreditedAt: tsObj,
              commissionLedgerId: orderId,
            }
          : {}),
        ...(shouldRevertCommission
          ? {
              profit_credited: false,
              profitAwarded: false,
              profitRevertedAt: tsObj,
            }
          : {}),
      };
      ops.push({
        type: 'update',
        collection: 'agent_orders',
        docId: orderId,
        data: agentOrderUpdates,
        expectedUpdateTime: agentOrderSnap.updateTime,
      });
    }

    if (efOrderSnap && efOrderSnap.exists) {
      ops.push({
        type: 'update',
        collection: 'efootballOrders',
        docId: orderId,
        data: {
          status: requestedStatus,
          fulfillmentStatus,
          adminStatus: fulfillmentStatus,
          fulfillmentUpdatedAtMs: nextFulfillmentUpdatedAtMs,
          updatedAt: tsObj,
        },
        expectedUpdateTime: efOrderSnap.updateTime,
      });
    }

    // Execute all writes in a SINGLE atomic Firestore transaction / :commit.
    // NEVER perform separate claim + increment calls and NEVER roll back profit_credited on timeout!
    try {
      await adapter.commitAtomic(ops, idToken);
    } catch (commitErr: any) {
      // 1. Ambiguous outcome (timeout, socket drop, 502/503/504): reconcile via READ ONLY.
      if (isAmbiguousCommitError(commitErr)) {
        try {
          const [checkOrder, checkCommission] = await Promise.all([
            adapter.getDoc('orders', orderId, idToken),
            hasValidAgentProfit
              ? adapter.getDoc('agent_commissions', orderId, idToken)
              : Promise.resolve<AdminOrderDocSnapshot>({ exists: false, id: orderId, data: {} }),
          ]);

          const checkOrderData = checkOrder.data || {};
          const checkCommStatus = String(checkCommission.data?.status || '').toLowerCase().trim();
          const checkCommCount = Number(checkCommission.data?.creditCount || 0);

          const creditConfirmed =
            shouldCreditCommission &&
            checkCommission.exists &&
            checkCommStatus === 'credited' &&
            checkCommCount >= expectedCreditCount &&
            checkOrderData.profit_credited === true;

          const revertConfirmed =
            shouldRevertCommission &&
            checkCommission.exists &&
            checkCommStatus === 'reversed' &&
            checkOrderData.profit_credited === false;

          const plainStatusConfirmed =
            !shouldCreditCommission &&
            !shouldRevertCommission &&
            Number(checkOrderData.fulfillmentUpdatedAtMs || 0) === nextFulfillmentUpdatedAtMs;

          if (creditConfirmed || revertConfirmed || plainStatusConfirmed) {
            const confirmedOrderData: Record<string, any> = { id: orderId, ...checkOrderData };
            if (adapter.recordLedger) {
              adapter.recordLedger(orderId, {
                status: confirmedOrderData.status || requestedStatus,
                fulfillmentStatus: confirmedOrderData.fulfillmentStatus || fulfillmentStatus,
                adminStatus: confirmedOrderData.adminStatus || fulfillmentStatus,
                fulfillmentUpdatedAtMs:
                  confirmedOrderData.fulfillmentUpdatedAtMs || nextFulfillmentUpdatedAtMs,
                ...(confirmedOrderData.paymentStatus
                  ? { paymentStatus: confirmedOrderData.paymentStatus }
                  : {}),
                ...(confirmedOrderData.profit_credited !== undefined
                  ? { profit_credited: confirmedOrderData.profit_credited }
                  : {}),
                ...(confirmedOrderData.profitAwarded !== undefined
                  ? { profitAwarded: confirmedOrderData.profitAwarded }
                  : {}),
              });
            }
            return {
              statusCode: 200,
              body: {
                success: true,
                confirmed: true,
                reconciledFromTimeout: true,
                orderId,
                order: confirmedOrderData,
                agentUnlocked,
                agentRelocked,
                auditLogId,
                profitCredited: creditConfirmed ? expectedProfitCredited : 0,
                profitReverted: revertConfirmed ? expectedProfitReverted : 0,
              },
            };
          }
        } catch {
          // Reconciliation read also failed — keep state untouched and return retryable 503.
        }

        return {
          statusCode: 503,
          body: {
            success: false,
            retryable: true,
            code: 'COMMIT_OUTCOME_AMBIGUOUS',
            error:
              'Order update outcome could not be confirmed due to a network timeout. No commission state was rolled back; please retry safely.',
          },
        };
      }

      // 2. Precondition / ALREADY_EXISTS conflict: re-read to distinguish idempotent success from real conflict.
      if (isPreconditionConflictError(commitErr)) {
        try {
          const [checkOrder, checkCommission] = await Promise.all([
            adapter.getDoc('orders', orderId, idToken),
            hasValidAgentProfit
              ? adapter.getDoc('agent_commissions', orderId, idToken)
              : Promise.resolve<AdminOrderDocSnapshot>({ exists: false, id: orderId, data: {} }),
          ]);
          const checkCommStatus = String(checkCommission.data?.status || '').toLowerCase().trim();
          const checkOrderData = checkOrder.data || {};

          if (shouldCreditCommission && (checkCommStatus === 'credited' || checkOrderData.profit_credited === true)) {
            return {
              statusCode: 200,
              body: {
                success: true,
                confirmed: true,
                alreadyCredited: true,
                orderId,
                order: { id: orderId, ...checkOrderData },
                agentUnlocked: false,
                agentRelocked: false,
                auditLogId: null,
                profitCredited: 0,
                profitReverted: 0,
              },
            };
          }

          if (shouldRevertCommission && checkCommStatus === 'reversed') {
            return {
              statusCode: 409,
              body: {
                success: false,
                blocked: true,
                code: 'COMMISSION_NOT_CREDITED',
                error: 'Commission was already reverted for this order.',
              },
            };
          }

          return {
            statusCode: 409,
            body: {
              success: false,
              conflict: true,
              error: 'Concurrent order modification detected. Please retry.',
              ...(checkOrder.exists ? { order: { id: orderId, ...checkOrderData } } : {}),
            },
          };
        } catch {
          return {
            statusCode: 409,
            body: {
              success: false,
              conflict: true,
              error: 'Concurrent order modification detected. Please retry.',
            },
          };
        }
      }

      throw commitErr;
    }

    const confirmedOrderData: Record<string, any> = {
      id: orderId,
      ...existingData,
      ...orderUpdates,
    };

    if (adapter.recordLedger) {
      adapter.recordLedger(orderId, {
        status: confirmedOrderData.status || requestedStatus,
        fulfillmentStatus: confirmedOrderData.fulfillmentStatus || fulfillmentStatus,
        adminStatus: confirmedOrderData.adminStatus || fulfillmentStatus,
        fulfillmentUpdatedAtMs:
          confirmedOrderData.fulfillmentUpdatedAtMs || nextFulfillmentUpdatedAtMs,
        ...(confirmedOrderData.paymentStatus ? { paymentStatus: confirmedOrderData.paymentStatus } : {}),
        ...(confirmedOrderData.profit_credited !== undefined
          ? { profit_credited: confirmedOrderData.profit_credited }
          : {}),
        ...(confirmedOrderData.profitAwarded !== undefined
          ? { profitAwarded: confirmedOrderData.profitAwarded }
          : {}),
      });
    }

    return {
      statusCode: 200,
      body: {
        success: true,
        confirmed: true,
        orderId,
        order: confirmedOrderData,
        agentUnlocked,
        agentRelocked,
        auditLogId,
        profitCredited: expectedProfitCredited,
        profitReverted: expectedProfitReverted,
      },
    };
  });
}
