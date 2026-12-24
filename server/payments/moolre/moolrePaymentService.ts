import crypto from 'crypto';
import { normalizeGhanaPhone } from '../../../src/lib/phoneUtils';
import { isFcDetailsProduct } from '../../../src/lib/orderDisplay';
import { getPcGameCatalogItem, isPcGameIdentifier } from '../../../src/lib/pcGamesCatalog';
import {
  getGatewayUnavailableMessage,
  parsePaymentGatewayAvailabilityDoc,
} from '../../../src/lib/paymentAvailability';
import {
  MOOLRE_PAYMENT_CHARGE,
  MOOLRE_PAYMENT_CHARGE_LABEL,
} from '../../../src/lib/paymentFees';
import {
  MoolreError,
  normalizeMoolreChannel,
  detectGhanaNetworkChannel,
  type MoolreChannel,
} from './moolreConfig';
import {
  moolreClient,
  MoolreTimeoutError,
  type MoolreClientInterface,
  type MoolreStatusData,
} from './moolreClient';
import {
  getMoolreDb,
  withMoolreOrderLock,
  ACTIVE_FULFILLMENT_STATUSES,
} from './moolreFirestore';

export interface MoolreOrderLedgerHooks {
  recordLocalOrder?: (orderId: string, orderData: any, agentOrderData?: any) => void;
  recordVerifiedPayment?: (orderId: string, verifiedUpdate: Record<string, any>) => void;
  determineServiceId?: (payload: any) => string | null;
}

let activeClient: MoolreClientInterface = moolreClient;
let ledgerHooks: MoolreOrderLedgerHooks = {};

export function configureMoolreLedgerHooks(hooks: MoolreOrderLedgerHooks): void {
  ledgerHooks = { ...ledgerHooks, ...hooks };
}

export function setMoolreClientForTests(client: MoolreClientInterface | null): void {
  activeClient = client || moolreClient;
}

export type MoolreProductType =
  | 'data'
  | 'pc_game'
  | 'results_checker'
  | 'booking_code'
  | 'efootball'
  | 'airtime'
  | 'agent_unlock';

export interface MoolreInitializeInput {
  productType: MoolreProductType;
  payerPhone: string;
  moolreNetwork?: string;
  recipientPhone?: string;
  recipientNetwork?: string;
  bundleId?: string;
  fastDelivery?: boolean;
  fcUserId?: string;
  fcUsername?: string;
  referredBy?: string;
  agentId?: string;
  customerEmail?: string;
  customerName?: string;
  // Results checker fields
  examType?: string;
  quantity?: number;
  // Booking code fields
  bookingCodeId?: string;
  // eFootball fields
  efootballProductId?: string;
  platform?: string;
  accountIdentifier?: string;
  // Airtime fields
  airtimeAmount?: number;
  // Optional pre-created pending order ID (supported strictly for agent_unlock retry/reuse)
  existingOrderId?: string;
  // Auth user resolved from verified Firebase ID token (optional for guest data checkout)
  authUser?: { uid: string; email: string; phoneNumber: string } | null;
}

export interface MoolrePublicStatusResult {
  success: boolean;
  orderId: string;
  externalref: string;
  orderAccessToken?: string;
  stage: 'otp_required' | 'awaiting_pin' | 'paid' | 'failed' | 'pending' | 'review_required';
  paymentStatus: string;
  fulfillmentStatus: string;
  status: string;
  amount: number;
  channel?: string;
  message: string;
  code?: string;
  paymentReviewRequired?: boolean;
  paymentReviewReason?: string;
  unlockedAgent?: boolean;
  bookingCode?: {
    code: string;
    title: string;
    bookmaker: string;
    odds: number;
    price: number;
    reference: string;
  } | null;
}

function roundMoney(value: number): number {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

export function generateMoolreExternalRef(orderId: string): string {
  const shortId = String(orderId).replace(/[^a-zA-Z0-9]/g, '').slice(0, 12).toUpperCase();
  const rand = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `MOO_${shortId}_${rand}`;
}

function generateOrderAccessToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

function safeCompareToken(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function assertServiceInStock(serviceId: string | null): Promise<void> {
  if (!serviceId) return;
  const db = getMoolreDb();
  const snap = await db.doc('service_status', serviceId).get();
  if (!snap.exists) return;
  const data = snap.data() || {};
  const rawStatus = String(data.status || '').trim().toLowerCase();
  if (
    rawStatus === 'out_of_stock' ||
    rawStatus === 'unavailable' ||
    rawStatus === 'disabled' ||
    rawStatus === 'off' ||
    data.inStock === false ||
    data.isOutOfStock === true ||
    data.outOfStock === true
  ) {
    throw new MoolreError(
      'This service is temporarily Out of Stock. Please try again later or choose another service.',
      400,
      'SERVICE_OUT_OF_STOCK',
      false
    );
  }
}

async function assertMoolreGatewayAvailable(): Promise<void> {
  const db = getMoolreDb();
  const snap = await db.doc('settings', 'payment_methods').get();
  if (!snap.exists) return;
  const availability = parsePaymentGatewayAvailabilityDoc(snap.data() || {});
  if (!availability.moolre) {
    throw new MoolreError(
      getGatewayUnavailableMessage('moolre', availability),
      503,
      'PAYMENT_GATEWAY_UNAVAILABLE',
      false
    );
  }
}

async function computeFastDelivery(params: {
  requestedFastDelivery: boolean;
  isAgent: boolean;
  basePrice: number;
}): Promise<{ fastDelivery: boolean; fastDeliveryFee: number; fastDeliveryType: string; finalPrice: number }> {
  const userType = params.isAgent ? 'agent' : 'customer';
  if (!params.requestedFastDelivery) {
    return {
      fastDelivery: false,
      fastDeliveryFee: 0,
      fastDeliveryType: userType,
      finalPrice: params.basePrice,
    };
  }

  let customerEnabled = true;
  let customerFee = 1.5;
  let agentEnabled = true;
  let agentFee = 1.0;

  const db = getMoolreDb();
  const fdSnap = await db.doc('settings', 'fast_delivery').get();
  if (fdSnap.exists) {
    const fd = fdSnap.data() || {};
    if (fd.customerEnabled !== undefined) customerEnabled = Boolean(fd.customerEnabled);
    if (fd.customerFee != null && !isNaN(Number(fd.customerFee)) && Number(fd.customerFee) >= 0) {
      customerFee = Number(fd.customerFee);
    } else if (fd.fee != null && !isNaN(Number(fd.fee)) && Number(fd.fee) >= 0) {
      customerFee = Number(fd.fee);
    }
    if (fd.agentEnabled !== undefined) agentEnabled = Boolean(fd.agentEnabled);
    if (fd.agentFee != null && !isNaN(Number(fd.agentFee)) && Number(fd.agentFee) >= 0) {
      agentFee = Number(fd.agentFee);
    }
  }

  const enabled = params.isAgent ? agentEnabled : customerEnabled;
  const fee = params.isAgent ? agentFee : customerFee;
  if (!enabled) {
    return {
      fastDelivery: false,
      fastDeliveryFee: 0,
      fastDeliveryType: userType,
      finalPrice: params.basePrice,
    };
  }

  return {
    fastDelivery: true,
    fastDeliveryFee: fee,
    fastDeliveryType: userType,
    finalPrice: roundMoney(params.basePrice + fee),
  };
}

async function resolveAgentDetails(agentId: string | undefined): Promise<Record<string, any> | null> {
  if (!agentId) return null;
  const cleanId = String(agentId).trim();
  if (!cleanId || !/^[a-zA-Z0-9_-]{1,128}$/.test(cleanId)) return null;
  const db = getMoolreDb();
  let snap = await db.doc('agents', cleanId).get();
  if (!snap.exists) {
    snap = await db.doc('agent_stores', cleanId).get();
  }
  return snap.exists ? { id: snap.id, ...(snap.data() || {}) } : null;
}

async function buildAuthoritativeOrder(input: MoolreInitializeInput): Promise<{
  orderId: string;
  externalref: string;
  orderAccessToken: string;
  orderData: Record<string, any>;
  agentOrderData: Record<string, any> | null;
  efootballOrderData: Record<string, any> | null;
  bookingOrderData: Record<string, any> | null;
  referenceLabel: string;
  reusedExistingOrder?: boolean;
}> {
  const db = getMoolreDb();
  const authUser = input.authUser || null;
  let orderId = db.generateId('orders');
  let reusedExistingOrder = false;
  let preservedCreatedAt: any = null;
  let preservedCreatedAtIso: string | null = null;

  if (input.productType === 'agent_unlock' && input.existingOrderId) {
    if (!authUser) {
      throw new MoolreError('Please sign in to unlock Agent Access.', 401, 'AUTH_REQUIRED');
    }
    const cleanExistingId = String(input.existingOrderId).trim();
    if (cleanExistingId) {
      const existingSnap = await db.doc('orders', cleanExistingId).get();
      if (existingSnap.exists) {
        const existingData = existingSnap.data() || {};
        if (existingData.userId && existingData.userId !== authUser.uid) {
          throw new MoolreError('You are not authorized to reuse this order.', 403, 'FORBIDDEN');
        }
        const isAgentUnlockOrder =
          existingData.serviceType === 'agent_unlock' ||
          existingData.bundle === 'AGENT ACCESS UNLOCK';
        if (!isAgentUnlockOrder) {
          throw new MoolreError('Order cannot be reused for Agent Access unlock.', 400, 'INVALID_ORDER_TYPE');
        }
        const existingStatus = String(existingData.status || '').toLowerCase().trim();
        const existingPayStatus = String(existingData.paymentStatus || '').toLowerCase().trim();
        const nonReusableAgentUnlockStatuses = new Set(['paid', 'processing', 'accepted', 'delivered', 'completed']);
        if (
          existingPayStatus === 'success' ||
          existingPayStatus === 'paid' ||
          nonReusableAgentUnlockStatuses.has(existingStatus)
        ) {
          throw new MoolreError('This Agent Access order has already been paid.', 409, 'ORDER_ALREADY_PAID');
        }
        orderId = cleanExistingId;
        reusedExistingOrder = true;
        preservedCreatedAt = existingData.createdAt || null;
        preservedCreatedAtIso = existingData.createdAtIso || null;
      }
    }
  }

  const externalref = generateMoolreExternalRef(orderId);
  const orderAccessToken = generateOrderAccessToken();
  const nowTs = db.serverTimestamp();
  const nowIso = new Date().toISOString();

  const payerPhone = normalizeGhanaPhone(input.payerPhone);
  if (!payerPhone) {
    throw new MoolreError('Please enter a valid Ghanaian Mobile Money number (e.g. 0241234567).', 400, 'INVALID_PAYER_PHONE');
  }

  const channel: MoolreChannel | null =
    normalizeMoolreChannel(input.moolreNetwork) || detectGhanaNetworkChannel(payerPhone);
  if (!channel) {
    throw new MoolreError('Please select a supported Mobile Money network (MTN, Telecel, or AT).', 400, 'INVALID_CHANNEL');
  }

  const providedEmail = String(input.customerEmail || '').trim();
  const customerPhoneClean = normalizeGhanaPhone(input.recipientPhone) || payerPhone;
  const customerEmail =
    providedEmail && providedEmail.includes('@')
      ? providedEmail
      : authUser?.email && authUser.email.includes('@')
      ? authUser.email
      : `${customerPhoneClean}@gmail.com`;
  const customerName =
    String(input.customerName || '').trim() ||
    (customerPhoneClean ? `Customer (${customerPhoneClean})` : 'Customer');
  const userId = authUser?.uid || `guest_${customerPhoneClean}`;
  const referredBy = String(input.referredBy || '').trim().toUpperCase();

  let orderData: Record<string, any>;
  let agentOrderData: Record<string, any> | null = null;
  let efootballOrderData: Record<string, any> | null = null;
  let bookingOrderData: Record<string, any> | null = null;
  let referenceLabel = 'DataGhanaNow Order';

  const isPcGameRequest =
    input.productType === 'pc_game' ||
    (input.productType === 'data' &&
      isPcGameIdentifier({
        recipientNetwork: input.recipientNetwork,
        bundleId: input.bundleId,
      }));

  if (isPcGameRequest) {
    await assertServiceInStock('pc_games');

    const recipPhone = normalizeGhanaPhone(input.recipientPhone);
    if (!recipPhone) {
      throw new MoolreError('Phone must start with 0 and be 10 digits total (e.g., 05XXXXXXXX).', 400, 'INVALID_RECIPIENT_PHONE');
    }

    const requestedGameId = String(input.bundleId || '').trim();
    if (!requestedGameId) {
      throw new MoolreError('A valid PC Game product ID is required.', 400, 'MISSING_BUNDLE_ID');
    }

    // 1. Always check authoritative Firestore `bundles` collection first
    let gameDoc: Record<string, any> | null = null;
    let resolvedGameId = requestedGameId;
    const directSnap = await db.doc('bundles', requestedGameId).get();
    if (directSnap.exists) {
      gameDoc = directSnap.data() || null;
      resolvedGameId = directSnap.id;
    } else {
      const pcMatches = await db.queryByField('bundles', 'network', 'PC Games', 100);
      const reqLower = requestedGameId.toLowerCase();
      const matched = pcMatches.find((d) => {
        const data = d.data() || {};
        return (
          d.id.toLowerCase() === reqLower ||
          String(data.productId || '').trim().toLowerCase() === reqLower ||
          String(data.slug || '').trim().toLowerCase() === reqLower ||
          String(data.name || '').trim().toLowerCase() === reqLower ||
          String(data.dataAmount || '').trim().toLowerCase() === reqLower
        );
      });
      if (matched) {
        gameDoc = matched.data() || null;
        resolvedGameId = matched.id;
      }
    }

    // 2. Fallback to single shared authoritative PC Games catalog registry
    //    (used when Firestore `bundles` does not yet contain the storefront catalog doc)
    if (!gameDoc) {
      const catalogItem = getPcGameCatalogItem(requestedGameId);
      if (catalogItem) {
        gameDoc = { ...catalogItem };
        resolvedGameId = catalogItem.id;
      }
    }

    if (!gameDoc) {
      throw new MoolreError('Selected PC Game could not be found or is unavailable.', 404, 'BUNDLE_NOT_FOUND');
    }

    if (
      gameDoc.active === false ||
      gameDoc.inStock === false ||
      gameDoc.isOutOfStock === true ||
      gameDoc.outOfStock === true ||
      gameDoc.available === false
    ) {
      throw new MoolreError('Selected PC Game is currently unavailable.', 400, 'GAME_UNAVAILABLE');
    }

    let basePrice = roundMoney(Number(gameDoc.price || 0));
    if (!Number.isFinite(basePrice) || basePrice <= 0) {
      throw new MoolreError('Selected PC Game has an invalid price or is unavailable.', 400, 'INVALID_AMOUNT');
    }
    const wholesalePrice = roundMoney(Number(gameDoc.wholesalePrice || gameDoc.price) || basePrice);
    const gameName = String(gameDoc.name || gameDoc.dataAmount || resolvedGameId).trim();
    const gameCategory = String(gameDoc.category || 'PC Games').trim();

    // Moolre applies a flat GHS 1.30 payment charge per order, replacing gateway-specific charges.
    const hiddenFee = MOOLRE_PAYMENT_CHARGE;

    const agentDetails = await resolveAgentDetails(input.agentId);
    let agentPrice = 0;
    let agentProfit = 0;
    if (agentDetails) {
      const customP = Number(agentDetails.prices?.[resolvedGameId]);
      if (!isNaN(customP) && customP >= wholesalePrice) {
        basePrice = customP;
      }
      agentPrice = basePrice;
      agentProfit = roundMoney(Math.max(0, agentPrice - wholesalePrice));
    }

    const finalAmount = roundMoney(basePrice + hiddenFee);
    if (finalAmount <= 0) {
      throw new MoolreError('Calculated order total must be greater than zero.', 400, 'INVALID_AMOUNT');
    }
    referenceLabel = gameName.slice(0, 60);

    orderData = {
      id: orderId,
      reference: orderId,
      paymentReference: externalref,
      moolreExternalRef: externalref,
      moolreChannel: channel,
      moolrePayerPhone: payerPhone,
      moolreStage: 'init_pending',
      orderAccessToken,
      email: customerEmail,
      phone: recipPhone,
      customerPhone: recipPhone,
      network: 'PC Games',
      category: gameCategory,
      serviceType: 'pc_games',
      bundle: gameName,
      bundleName: gameName,
      bundleId: resolvedGameId,
      amount: finalAmount,
      basePrice,
      hiddenFee,
      paymentCharge: MOOLRE_PAYMENT_CHARGE,
      paymentChargeLabel: MOOLRE_PAYMENT_CHARGE_LABEL,
      finalPrice: finalAmount,
      fastDelivery: false,
      fastDeliveryFee: 0,
      status: 'pending',
      paymentStatus: 'pending',
      fulfillmentStatus: 'AWAITING_FULFILLMENT',
      adminStatus: 'AWAITING_FULFILLMENT',
      paymentMethod: 'Moolre',
      payment_provider: 'moolre',
      userId,
      customerName,
      verifiedByBackend: false,
      ...(referredBy ? { referredBy } : {}),
      createdAt: nowTs,
      updatedAt: nowTs,
      createdAtIso: nowIso,
    };

    if (agentDetails) {
      const resolvedAgentId = String(agentDetails.id || input.agentId);
      const resolvedAgentName = String(agentDetails.agent_name || 'Agent');
      orderData.isAgentOrder = true;
      orderData.agentId = resolvedAgentId;
      orderData.agent_id = resolvedAgentId;
      orderData.agentName = resolvedAgentName;
      orderData.agent_name = resolvedAgentName;
      orderData.wholesalePrice = wholesalePrice;
      orderData.wholesale_price = wholesalePrice;
      orderData.agentPrice = agentPrice;
      orderData.agent_price = agentPrice;
      orderData.profit = agentProfit;
      orderData.agent_profit = agentProfit;
      orderData.profitAwarded = false;
      orderData.profit_credited = false;

      agentOrderData = {
        id: orderId,
        agent_id: resolvedAgentId,
        customer_details: {
          name: customerName,
          email: customerEmail,
          phone: recipPhone,
          network: 'PC Games',
        },
        wholesale_price: wholesalePrice,
        agent_price: agentPrice,
        profit: agentProfit,
        basePrice,
        finalPrice: finalAmount,
        status: 'pending',
        paymentStatus: 'pending',
        paymentMethod: 'Moolre',
        payment_provider: 'moolre',
        paymentReference: externalref,
        profit_credited: false,
        created_at: nowTs,
      };
    }
  } else if (input.productType === 'data') {
    const recipientNetwork = String(input.recipientNetwork || '').trim();
    if (!recipientNetwork) {
      throw new MoolreError('recipientNetwork is required.', 400, 'MISSING_NETWORK');
    }
    const isGame =
      recipientNetwork.includes('FC Mobile') ||
      recipientNetwork.includes('PUBG') ||
      recipientNetwork === 'PC Games';

    if (!isGame && !normalizeGhanaPhone(input.recipientPhone)) {
      throw new MoolreError('Phone must start with 0 and be 10 digits total (e.g., 05XXXXXXXX).', 400, 'INVALID_RECIPIENT_PHONE');
    }

    const svcId = ledgerHooks.determineServiceId
      ? ledgerHooks.determineServiceId({
          recipientNetwork,
          bundleId: input.bundleId,
        })
      : null;
    await assertServiceInStock(svcId);

    const bundleId = String(input.bundleId || '').trim();
    if (!bundleId) {
      throw new MoolreError('A valid bundleId is required.', 400, 'MISSING_BUNDLE_ID');
    }

    let bundleSnap = await db.doc('bundles', bundleId).get();
    let bundleDoc = bundleSnap.exists ? bundleSnap.data() || null : null;
    if (!bundleDoc) {
      const matches = await db.queryByField('bundles', 'network', recipientNetwork, 100);
      const found = matches.find(
        (d) => d.id === bundleId || (d.data()?.name && String(d.data()?.name).includes(bundleId))
      );
      if (found) bundleDoc = found.data() || null;
    }

    if (!bundleDoc || Number(bundleDoc.price) <= 0) {
      throw new MoolreError('Selected bundle could not be found or is unavailable.', 404, 'BUNDLE_NOT_FOUND');
    }
    if (bundleDoc.active === false) {
      throw new MoolreError('Selected bundle is currently inactive.', 400, 'BUNDLE_INACTIVE');
    }

    let basePrice = Number(bundleDoc.price);
    const wholesalePrice = Number(bundleDoc.wholesalePrice || bundleDoc.price) || basePrice;
    const bundleName = String(bundleDoc.name || bundleDoc.dataAmount || bundleId);

    // Moolre applies a flat GHS 1.30 payment charge per order, replacing network/gateway-specific charges.
    const hiddenFee = MOOLRE_PAYMENT_CHARGE;

    const agentDetails = await resolveAgentDetails(input.agentId);
    let agentPrice = 0;
    let agentProfit = 0;
    if (agentDetails) {
      const customP = Number(agentDetails.prices?.[bundleId]);
      if (!isNaN(customP) && customP >= wholesalePrice) {
        basePrice = customP;
      }
      agentPrice = basePrice;
      agentProfit = roundMoney(Math.max(0, agentPrice - wholesalePrice));
    }

    const fd = await computeFastDelivery({
      requestedFastDelivery: Boolean(input.fastDelivery),
      isAgent: Boolean(agentDetails),
      basePrice,
    });
    const finalAmount = roundMoney(fd.finalPrice + hiddenFee);
    if (finalAmount <= 0) {
      throw new MoolreError('Calculated order total must be greater than zero.', 400, 'INVALID_AMOUNT');
    }

    const fullBundleTitle = `${recipientNetwork} ${bundleName}`.trim();
    referenceLabel = fullBundleTitle.slice(0, 60);

    const allowsFcDetails = isFcDetailsProduct({
      network: recipientNetwork,
      category: bundleDoc.category,
      bundle: fullBundleTitle,
    });
    const cleanFcUserId = allowsFcDetails && input.fcUserId ? String(input.fcUserId).trim().slice(0, 120) : '';
    const cleanFcUsername = allowsFcDetails && input.fcUsername ? String(input.fcUsername).trim().slice(0, 120) : '';

    orderData = {
      id: orderId,
      reference: orderId,
      paymentReference: externalref,
      moolreExternalRef: externalref,
      moolreChannel: channel,
      moolrePayerPhone: payerPhone,
      moolreStage: 'init_pending',
      orderAccessToken,
      email: customerEmail,
      phone: isGame ? '' : customerPhoneClean,
      network: recipientNetwork,
      bundle: fullBundleTitle,
      bundleId,
      amount: finalAmount,
      basePrice: fd.finalPrice - fd.fastDeliveryFee,
      hiddenFee,
      paymentCharge: MOOLRE_PAYMENT_CHARGE,
      paymentChargeLabel: MOOLRE_PAYMENT_CHARGE_LABEL,
      finalPrice: finalAmount,
      fastDelivery: fd.fastDelivery,
      fastDeliveryFee: fd.fastDeliveryFee,
      ...(fd.fastDelivery ? { fastDeliveryType: fd.fastDeliveryType } : {}),
      status: 'pending',
      paymentStatus: 'pending',
      fulfillmentStatus: 'AWAITING_FULFILLMENT',
      adminStatus: 'AWAITING_FULFILLMENT',
      paymentMethod: 'Moolre',
      payment_provider: 'moolre',
      userId,
      customerName,
      verifiedByBackend: false,
      ...(referredBy ? { referredBy } : {}),
      ...(cleanFcUserId ? { fcUserId: cleanFcUserId } : {}),
      ...(cleanFcUsername ? { fcUsername: cleanFcUsername } : {}),
      createdAt: nowTs,
      updatedAt: nowTs,
      createdAtIso: nowIso,
    };

    if (agentDetails) {
      const resolvedAgentId = String(agentDetails.id || input.agentId);
      const resolvedAgentName = String(agentDetails.agent_name || 'Agent');
      orderData.isAgentOrder = true;
      orderData.agentId = resolvedAgentId;
      orderData.agent_id = resolvedAgentId;
      orderData.agentName = resolvedAgentName;
      orderData.agent_name = resolvedAgentName;
      orderData.wholesalePrice = wholesalePrice;
      orderData.wholesale_price = wholesalePrice;
      orderData.agentPrice = agentPrice;
      orderData.agent_price = agentPrice;
      orderData.profit = agentProfit;
      orderData.agent_profit = agentProfit;
      orderData.profitAwarded = false;
      orderData.profit_credited = false;

      agentOrderData = {
        id: orderId,
        agent_id: resolvedAgentId,
        customer_details: {
          name: customerName,
          email: customerEmail,
          phone: customerPhoneClean,
          network: recipientNetwork,
        },
        wholesale_price: wholesalePrice,
        agent_price: agentPrice,
        profit: agentProfit,
        fastDelivery: fd.fastDelivery,
        fastDeliveryFee: fd.fastDeliveryFee,
        ...(fd.fastDelivery ? { fastDeliveryType: fd.fastDeliveryType } : {}),
        basePrice: orderData.basePrice,
        finalPrice: finalAmount,
        status: 'pending',
        paymentStatus: 'pending',
        paymentMethod: 'Moolre',
        payment_provider: 'moolre',
        paymentReference: externalref,
        profit_credited: false,
        created_at: nowTs,
      };
    }
  } else if (input.productType === 'results_checker') {
    if (!authUser) {
      throw new MoolreError('Please sign in before purchasing Results Checkers.', 401, 'AUTH_REQUIRED');
    }
    await assertServiceInStock('checkers');

    const examType = String(input.examType || '').trim().toUpperCase();
    if (!['WASSCE', 'BECE', 'NOVDEC'].includes(examType)) {
      throw new MoolreError('Invalid exam type. Choose WASSCE, BECE, or NOVDEC.', 400, 'INVALID_EXAM_TYPE');
    }

    const quantity = Number(input.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
      throw new MoolreError('Quantity must be a whole number between 1 and 100.', 400, 'INVALID_QUANTITY');
    }

    let unitPrice = 25;
    let wholesaleUnit = 19;
    const rcSnap = await db.doc('settings', 'results_checker').get();
    if (rcSnap.exists) {
      const rc = rcSnap.data() || {};
      if (rc.inStock === false || rc.isOutOfStock === true || rc.outOfStock === true) {
        throw new MoolreError('Results Checkers are temporarily Out of Stock.', 400, 'SERVICE_OUT_OF_STOCK');
      }
      if (typeof rc.pricePerChecker === 'number' && rc.pricePerChecker > 0) unitPrice = rc.pricePerChecker;
      if (typeof rc.wholesalePrice === 'number' && rc.wholesalePrice > 0) wholesaleUnit = rc.wholesalePrice;
    }

    const userSnap = await db.doc('users', authUser.uid).get();
    const isAgentUser = Boolean(userSnap.exists && userSnap.data()?.isAgent === true);
    const agentDetails = await resolveAgentDetails(input.agentId);

    if (agentDetails) {
      const customPrice = Number(agentDetails.prices?.results_checker);
      if (!isNaN(customPrice) && customPrice >= wholesaleUnit) {
        unitPrice = customPrice;
      } else {
        unitPrice = wholesaleUnit;
      }
    } else if (isAgentUser) {
      unitPrice = wholesaleUnit;
    }

    // Moolre applies a flat GHS 1.30 payment charge per order (never multiplied by quantity).
    const basePrice = roundMoney(unitPrice * quantity);
    const hiddenFee = MOOLRE_PAYMENT_CHARGE;
    const finalAmount = roundMoney(basePrice + hiddenFee);
    const bundleLabel = `${examType} Results Checker (x${quantity})`;
    referenceLabel = bundleLabel;

    orderData = {
      id: orderId,
      reference: orderId,
      paymentReference: externalref,
      moolreExternalRef: externalref,
      moolreChannel: channel,
      moolrePayerPhone: payerPhone,
      moolreStage: 'init_pending',
      orderAccessToken,
      email: customerEmail,
      phone: customerPhoneClean,
      customerPhone: customerPhoneClean,
      network: 'RESULTS CHECKER',
      bundle: bundleLabel,
      serviceType: 'results_checker',
      examType,
      quantity,
      amount: finalAmount,
      basePrice,
      hiddenFee,
      paymentCharge: MOOLRE_PAYMENT_CHARGE,
      paymentChargeLabel: MOOLRE_PAYMENT_CHARGE_LABEL,
      finalPrice: finalAmount,
      status: 'pending',
      paymentStatus: 'pending',
      fulfillmentStatus: 'AWAITING_FULFILLMENT',
      adminStatus: 'AWAITING_FULFILLMENT',
      paymentMethod: 'Moolre',
      payment_provider: 'moolre',
      userId: authUser.uid,
      customerName,
      verifiedByBackend: false,
      createdAt: nowTs,
      updatedAt: nowTs,
      createdAtIso: nowIso,
    };

    if (agentDetails) {
      const resolvedAgentId = String(agentDetails.id || input.agentId);
      const totalWholesale = roundMoney(wholesaleUnit * quantity);
      const agentProfit = roundMoney(Math.max(0, basePrice - totalWholesale));
      orderData.isAgentOrder = true;
      orderData.agentId = resolvedAgentId;
      orderData.agent_id = resolvedAgentId;
      orderData.agentName = String(agentDetails.agent_name || 'Agent');
      orderData.agent_name = String(agentDetails.agent_name || 'Agent');
      orderData.wholesalePrice = totalWholesale;
      orderData.wholesale_price = totalWholesale;
      orderData.agentPrice = basePrice;
      orderData.agent_price = basePrice;
      orderData.profit = agentProfit;
      orderData.agent_profit = agentProfit;
      orderData.profitAwarded = false;
      orderData.profit_credited = false;

      agentOrderData = {
        id: orderId,
        agent_id: resolvedAgentId,
        customer_details: {
          name: customerName,
          email: customerEmail,
          phone: customerPhoneClean,
          network: 'RESULTS CHECKER',
        },
        wholesale_price: totalWholesale,
        agent_price: basePrice,
        profit: agentProfit,
        basePrice,
        finalPrice: finalAmount,
        status: 'pending',
        paymentStatus: 'pending',
        paymentMethod: 'Moolre',
        payment_provider: 'moolre',
        paymentReference: externalref,
        profit_credited: false,
        created_at: nowTs,
      };
    }
  } else if (input.productType === 'booking_code') {
    if (!authUser) {
      throw new MoolreError('Please sign in before purchasing a booking code.', 401, 'AUTH_REQUIRED');
    }
    await assertServiceInStock('booking_codes');

    const bookingCodeId = String(input.bookingCodeId || '').trim();
    if (!bookingCodeId || !/^[a-zA-Z0-9_-]{1,128}$/.test(bookingCodeId)) {
      throw new MoolreError('Valid bookingCodeId is required.', 400, 'INVALID_BOOKING_CODE_ID');
    }

    const bcSnap = await db.doc('booking_codes', bookingCodeId).get();
    if (!bcSnap.exists) {
      throw new MoolreError('Booking code not found.', 404, 'BOOKING_CODE_NOT_FOUND');
    }
    const bcData = bcSnap.data() || {};
    if (bcData.active === false || bcData.isExpired === true) {
      throw new MoolreError('This booking code is no longer available.', 400, 'BOOKING_CODE_UNAVAILABLE');
    }
    const price = roundMoney(Number(bcData.price || 0));
    if (price <= 0) {
      throw new MoolreError('Free booking codes do not require payment.', 400, 'INVALID_AMOUNT');
    }

    const hiddenFee = MOOLRE_PAYMENT_CHARGE;
    const finalAmount = roundMoney(price + hiddenFee);
    const title = String(bcData.title || bcData.bookmaker || 'Booking Code');
    const bookmaker = String(bcData.bookmaker || 'SportyBet');
    referenceLabel = `Booking Code ${bookmaker}`.slice(0, 60);

    // Strictly NEVER store or return the secret `code` value in the pending order payload!
    orderData = {
      id: orderId,
      reference: orderId,
      paymentReference: externalref,
      moolreExternalRef: externalref,
      moolreChannel: channel,
      moolrePayerPhone: payerPhone,
      moolreStage: 'init_pending',
      orderAccessToken,
      email: customerEmail,
      phone: customerPhoneClean,
      network: 'BOOKING CODES',
      bundle: `${bookmaker} - ${title}`,
      serviceType: 'booking_code',
      bookingCodeId,
      amount: finalAmount,
      basePrice: price,
      hiddenFee,
      paymentCharge: MOOLRE_PAYMENT_CHARGE,
      paymentChargeLabel: MOOLRE_PAYMENT_CHARGE_LABEL,
      finalPrice: finalAmount,
      status: 'pending',
      paymentStatus: 'pending',
      fulfillmentStatus: 'AWAITING_FULFILLMENT',
      adminStatus: 'AWAITING_FULFILLMENT',
      paymentMethod: 'Moolre',
      payment_provider: 'moolre',
      userId: authUser.uid,
      customerName,
      verifiedByBackend: false,
      createdAt: nowTs,
      updatedAt: nowTs,
      createdAtIso: nowIso,
    };

    bookingOrderData = {
      id: orderId,
      orderId,
      reference: orderId,
      paymentReference: externalref,
      bookingCodeId,
      title,
      bookmaker,
      odds: Number(bcData.odds || 1),
      price,
      basePrice: price,
      hiddenFee,
      paymentCharge: MOOLRE_PAYMENT_CHARGE,
      paymentChargeLabel: MOOLRE_PAYMENT_CHARGE_LABEL,
      amount: finalAmount,
      userId: authUser.uid,
      email: customerEmail,
      phone: customerPhoneClean,
      status: 'pending',
      paymentStatus: 'pending',
      paymentMethod: 'Moolre',
      payment_provider: 'moolre',
      createdAt: nowTs,
      updatedAt: nowTs,
    };
  } else if (input.productType === 'efootball') {
    if (!authUser) {
      throw new MoolreError('Please sign in before purchasing eFootball Coins.', 401, 'AUTH_REQUIRED');
    }
    await assertServiceInStock('game_coins');

    const productId = String(input.efootballProductId || '').trim();
    const accountIdentifier = String(input.accountIdentifier || '').trim();
    const platform = String(input.platform || 'Mobile').trim();
    if (!productId || !accountIdentifier) {
      throw new MoolreError('Product ID and account identifier are required.', 400, 'INVALID_EFOOTBALL_INPUT');
    }

    const pSnap = await db.doc('efootballProducts', productId).get();
    if (!pSnap.exists) {
      throw new MoolreError('Selected eFootball package was not found.', 404, 'PRODUCT_NOT_FOUND');
    }
    const pData = pSnap.data() || {};
    if (pData.active === false || pData.inStock === false) {
      throw new MoolreError('Selected eFootball package is currently out of stock.', 400, 'SERVICE_OUT_OF_STOCK');
    }
    const price = roundMoney(Number(pData.price || 0));
    if (price <= 0) {
      throw new MoolreError('Invalid eFootball package price.', 400, 'INVALID_AMOUNT');
    }

    const hiddenFee = MOOLRE_PAYMENT_CHARGE;
    const finalAmount = roundMoney(price + hiddenFee);
    const coinAmount = Number(pData.coinAmount || 0);
    const productName = String(pData.name || `${coinAmount} eFootball Coins`);
    const accountIdentifierType = accountIdentifier.includes('@') ? 'email' : 'konami_id';
    referenceLabel = `${productName}`.slice(0, 60);

    orderData = {
      id: orderId,
      orderId,
      reference: orderId,
      paymentReference: externalref,
      moolreExternalRef: externalref,
      moolreChannel: channel,
      moolrePayerPhone: payerPhone,
      moolreStage: 'init_pending',
      orderAccessToken,
      userId: authUser.uid,
      customerId: authUser.uid,
      customerName,
      customerEmail,
      email: customerEmail,
      customerPhone: customerPhoneClean,
      phone: customerPhoneClean,
      productId,
      productName,
      bundle: `${productName} (${platform})`,
      bundleName: productName,
      coinAmount,
      platform,
      accountIdentifier,
      accountIdentifierType,
      konamiId: accountIdentifier,
      amount: finalAmount,
      basePrice: price,
      hiddenFee,
      paymentCharge: MOOLRE_PAYMENT_CHARGE,
      paymentChargeLabel: MOOLRE_PAYMENT_CHARGE_LABEL,
      finalPrice: finalAmount,
      currency: 'GHS',
      network: 'Game Coins',
      category: 'eFootball Coins',
      serviceType: 'efootball',
      status: 'pending',
      paymentStatus: 'pending',
      fulfillmentStatus: 'AWAITING_FULFILLMENT',
      adminStatus: 'AWAITING_FULFILLMENT',
      paymentMethod: 'Moolre',
      payment_provider: 'moolre',
      verifiedByBackend: false,
      createdAt: nowTs,
      updatedAt: nowTs,
      createdAtIso: nowIso,
    };
    efootballOrderData = { ...orderData };
  } else if (input.productType === 'airtime') {
    if (!authUser) {
      throw new MoolreError('Please sign in before purchasing MTN Airtime.', 401, 'AUTH_REQUIRED');
    }
    const recipPhone = normalizeGhanaPhone(input.recipientPhone);
    if (!recipPhone) {
      throw new MoolreError('Enter a valid MTN phone number.', 400, 'INVALID_RECIPIENT_PHONE');
    }
    if (!['024', '025', '053', '054', '055', '059'].includes(recipPhone.slice(0, 3))) {
      throw new MoolreError('Only valid MTN Ghana numbers are supported for MTN Airtime.', 400, 'INVALID_MTN_PREFIX');
    }

    const airtimeAmount = roundMoney(Number(input.airtimeAmount || 0));
    if (!Number.isFinite(airtimeAmount) || airtimeAmount < 1 || airtimeAmount > 5000) {
      throw new MoolreError('Airtime amount must be between GH₵1.00 and GH₵5,000.00.', 400, 'INVALID_AMOUNT');
    }

    const settingsSnap = await db.doc('settings', 'airtime').get();
    if (settingsSnap.exists) {
      const s = settingsSnap.data() || {};
      if (s.enabled === false) {
        throw new MoolreError('Airtime service is currently unavailable.', 400, 'SERVICE_OUT_OF_STOCK');
      }
    }

    // Moolre applies a flat GHS 1.30 payment charge, replacing gateway/service charge.
    const serviceCharge = MOOLRE_PAYMENT_CHARGE;
    const total = roundMoney(airtimeAmount + serviceCharge);
    referenceLabel = `MTN Airtime GHS ${airtimeAmount.toFixed(2)}`;

    orderData = {
      id: orderId,
      orderId,
      reference: orderId,
      referenceCode: orderId,
      paymentReference: externalref,
      moolreExternalRef: externalref,
      moolreChannel: channel,
      moolrePayerPhone: payerPhone,
      moolreStage: 'init_pending',
      orderAccessToken,
      userId: authUser.uid,
      customerId: authUser.uid,
      customerName,
      customerEmail,
      email: customerEmail,
      customerPhone: recipPhone,
      phone: recipPhone,
      recipientPhone: recipPhone,
      network: 'MTN',
      recipientNetwork: 'MTN',
      bundle: `MTN Airtime - GH₵${airtimeAmount.toFixed(2)}`,
      bundleName: `MTN Airtime - GH₵${airtimeAmount.toFixed(2)}`,
      category: 'Airtime',
      serviceType: 'airtime',
      airtimeAmount,
      serviceFee: serviceCharge,
      amount: total,
      basePrice: airtimeAmount,
      hiddenFee: serviceCharge,
      paymentCharge: MOOLRE_PAYMENT_CHARGE,
      paymentChargeLabel: MOOLRE_PAYMENT_CHARGE_LABEL,
      finalPrice: total,
      currency: 'GHS',
      status: 'pending',
      paymentStatus: 'pending',
      fulfillmentStatus: 'AWAITING_FULFILLMENT',
      adminStatus: 'AWAITING_FULFILLMENT',
      paymentMethod: 'Moolre',
      payment_provider: 'moolre',
      verifiedByBackend: false,
      createdAt: nowTs,
      updatedAt: nowTs,
      createdAtIso: nowIso,
    };
  } else if (input.productType === 'agent_unlock') {
    if (!authUser) {
      throw new MoolreError('Please sign in to unlock Agent Access.', 401, 'AUTH_REQUIRED');
    }
    let unlockPrice = 50;
    const setSnap = await db.doc('settings', 'agent_store').get();
    if (setSnap.exists && typeof setSnap.data()?.price === 'number') {
      unlockPrice = Number(setSnap.data()!.price);
    }
    if (unlockPrice <= 0) {
      throw new MoolreError('Agent Access does not require payment right now.', 400, 'INVALID_AMOUNT');
    }
    const baseUnlockPrice = roundMoney(unlockPrice);
    const hiddenFee = MOOLRE_PAYMENT_CHARGE;
    const finalUnlockAmount = roundMoney(baseUnlockPrice + hiddenFee);
    referenceLabel = 'Agent Access Unlock';

    orderData = {
      id: orderId,
      orderId,
      reference: orderId,
      paymentReference: externalref,
      moolreExternalRef: externalref,
      moolreChannel: channel,
      moolrePayerPhone: payerPhone,
      moolreStage: 'init_pending',
      orderAccessToken,
      email: customerEmail,
      phone: customerPhoneClean,
      network: 'SYSTEM',
      category: 'Agent Access',
      bundle: 'AGENT ACCESS UNLOCK',
      bundleName: 'Agent Access',
      serviceType: 'agent_unlock',
      orderType: 'Agent Registration',
      amount: finalUnlockAmount,
      basePrice: baseUnlockPrice,
      hiddenFee,
      paymentCharge: MOOLRE_PAYMENT_CHARGE,
      paymentChargeLabel: MOOLRE_PAYMENT_CHARGE_LABEL,
      finalPrice: finalUnlockAmount,
      status: 'pending',
      paymentStatus: 'pending',
      fulfillmentStatus: 'AWAITING_FULFILLMENT',
      adminStatus: 'AWAITING_FULFILLMENT',
      paymentMethod: 'Moolre',
      payment_provider: 'moolre',
      userId: authUser.uid,
      customerName,
      isAgentOrder: true,
      agentId: authUser.uid,
      agent_id: authUser.uid,
      agentName: customerName,
      agent_name: customerName,
      verifiedByBackend: false,
      createdAt: preservedCreatedAt || nowTs,
      updatedAt: nowTs,
      createdAtIso: preservedCreatedAtIso || nowIso,
      updatedAtIso: nowIso,
    };
  } else {
    throw new MoolreError('Unsupported productType for Moolre checkout.', 400, 'INVALID_PRODUCT_TYPE');
  }

  return {
    orderId,
    externalref,
    orderAccessToken,
    orderData,
    agentOrderData,
    efootballOrderData,
    bookingOrderData,
    referenceLabel,
    reusedExistingOrder,
  };
}

function classifyMoolreStatusCode(statusData: MoolreStatusData | undefined): 'paid' | 'failed' | 'pending' | 'not_found' {
  if (!statusData) return 'pending';
  const raw = statusData.txstatus;
  if (raw === 1 || raw === '1') return 'paid';
  if (raw === 2 || raw === '2') return 'failed';
  if (raw === 3 || raw === '3') return 'not_found';
  return 'pending';
}

function verifyAmountMatchesOrder(paidRaw: any, expectedAmount: number): { ok: boolean; paidAmount: number } {
  const paid = Number(paidRaw);
  if (!Number.isFinite(paid) || paid <= 0) {
    return { ok: false, paidAmount: 0 };
  }
  const paidPesewas = Math.round(paid * 100);
  const expectedPesewas = Math.round(expectedAmount * 100);
  if (expectedPesewas > 0 && paidPesewas < expectedPesewas - 1) {
    return { ok: false, paidAmount: paid };
  }
  return { ok: true, paidAmount: roundMoney(paid) };
}

async function maybeBuildBookingCodeReveal(orderData: Record<string, any>): Promise<MoolrePublicStatusResult['bookingCode']> {
  if (orderData.serviceType !== 'booking_code' || !orderData.bookingCodeId) return null;
  const isPaid = String(orderData.paymentStatus || '').toLowerCase() === 'success';
  if (!isPaid) return null;

  const db = getMoolreDb();
  const bcSnap = await db.doc('booking_codes', String(orderData.bookingCodeId)).get();
  if (!bcSnap.exists) return null;
  const bc = bcSnap.data() || {};
  if (!bc.code) return null;

  return {
    code: String(bc.code),
    title: String(bc.title || orderData.bundle || 'Booking Code'),
    bookmaker: String(bc.bookmaker || 'SportyBet'),
    odds: Number(bc.odds || 1),
    price: Number(bc.price || orderData.amount || 0),
    reference: String(orderData.reference || orderData.id || ''),
  };
}

/**
 * Transitions an order in Firestore atomically under the Moolre order lock.
 * - Never auto-marks fulfillment as delivered.
 * - Never auto-credits agent profit (profit stays strictly credited on Admin delivery).
 * - Never downgrades an already-paid order or overwrites an active fulfillment status.
 */
export async function applyConfirmedMoolreOutcome(params: {
  orderId: string;
  externalref: string;
  outcome: 'paid' | 'failed';
  statusData?: MoolreStatusData;
  source: 'verify' | 'callback' | 'otp_init' | 'status_check';
}): Promise<MoolrePublicStatusResult> {
  const { orderId, externalref, outcome, statusData, source } = params;
  const db = getMoolreDb();

  return withMoolreOrderLock(orderId, async () => {
    const orderRef = db.doc('orders', orderId);
    const snap = await orderRef.get();
    if (!snap.exists) {
      throw new MoolreError(`Order ${orderId} not found.`, 404, 'ORDER_NOT_FOUND');
    }

    const existing = snap.data() || {};
    const expectedAmount = Number(existing.amount || existing.finalPrice || 0);
    const existingPayStatus = String(existing.paymentStatus || '').toLowerCase().trim();
    const existingRawStatus = String(existing.status || '').toLowerCase().trim();
    const existingFulfillStatus = String(existing.fulfillmentStatus || existing.adminStatus || '').toLowerCase().trim();
    const hasActiveFulfillment =
      ACTIVE_FULFILLMENT_STATUSES.has(existingRawStatus) ||
      ACTIVE_FULFILLMENT_STATUSES.has(existingFulfillStatus);
    const isDeclinedOrCancelled =
      existingRawStatus === 'declined' ||
      existingRawStatus === 'cancelled' ||
      existingFulfillStatus === 'declined' ||
      existingFulfillStatus === 'cancelled';

    const nowIso = new Date().toISOString();
    const nowTs = db.serverTimestamp();

    if (outcome === 'paid') {
      // Defense-in-depth amount and currency verification
      if (statusData?.currency && String(statusData.currency).toUpperCase() !== 'GHS') {
        throw new MoolreError('Currency mismatch during Moolre payment verification.', 400, 'CURRENCY_MISMATCH');
      }
      if (statusData?.amount != null) {
        const amtCheck = verifyAmountMatchesOrder(statusData.amount, expectedAmount);
        if (!amtCheck.ok) {
          throw new MoolreError(
            `Paid amount (${amtCheck.paidAmount}) is less than expected order total (${expectedAmount}).`,
            400,
            'AMOUNT_MISMATCH'
          );
        }
      }

      // Already confirmed paid -> idempotent no-op
      if (existingPayStatus === 'success') {
        const reveal = await maybeBuildBookingCodeReveal(existing);
        return {
          success: true,
          orderId,
          externalref: String(existing.moolreExternalRef || externalref),
          stage: existing.paymentReviewRequired ? 'review_required' : 'paid',
          paymentStatus: 'success',
          fulfillmentStatus: String(existing.fulfillmentStatus || 'AWAITING_FULFILLMENT'),
          status: String(existing.status || 'paid'),
          amount: expectedAmount,
          channel: existing.moolreChannel,
          message: existing.paymentReviewRequired
            ? 'Payment confirmed, flagged for admin review because the order was previously declined.'
            : 'Payment confirmed successfully.',
          paymentReviewRequired: Boolean(existing.paymentReviewRequired),
          paymentReviewReason: existing.paymentReviewReason,
          bookingCode: reveal,
        };
      }

      const paidAmount = statusData?.amount != null ? roundMoney(Number(statusData.amount)) : expectedAmount;
      const moolreTxId = statusData?.transactionid != null ? String(statusData.transactionid) : '';
      const updates: Record<string, any> = {
        paymentStatus: 'success',
        paymentMethod: 'Moolre',
        payment_provider: 'moolre',
        paymentReference: String(existing.moolreExternalRef || externalref),
        moolreTransactionId: moolreTxId,
        moolreStage: 'paid',
        amountPaid: paidAmount,
        paymentTimestamp: nowIso,
        verifiedByBackend: true,
        moolreLastVerifiedSource: source,
        updatedAt: nowTs,
      };

      if (isDeclinedOrCancelled) {
        // Preserve declined/cancelled status and flag for manual admin review
        updates.paymentReviewRequired = true;
        updates.paymentReviewReason = 'paid_after_declined';
      } else if (!hasActiveFulfillment) {
        updates.status = 'paid';
        updates.fulfillmentStatus = 'AWAITING_FULFILLMENT';
        updates.adminStatus = 'AWAITING_FULFILLMENT';
      }

      await orderRef.update(updates);

      const merged = { ...existing, ...updates };

      // Sync agent_orders (never credits profit here — only Admin delivery credits profit!)
      if (existing.isAgentOrder || existing.agentId || existing.agent_id) {
        try {
          const agentOrderRef = db.doc('agent_orders', orderId);
          const aoSnap = await agentOrderRef.get();
          if (aoSnap.exists) {
            const aoStatus = String(aoSnap.data()?.status || '').toLowerCase().trim();
            await agentOrderRef.update({
              ...(ACTIVE_FULFILLMENT_STATUSES.has(aoStatus) ? {} : { status: 'paid' }),
              paymentStatus: 'success',
              paymentMethod: 'Moolre',
              payment_provider: 'moolre',
              paymentReference: String(existing.moolreExternalRef || externalref),
            });
          }
        } catch (err: any) {
          console.warn(`[Moolre] agent_orders sync notice for ${orderId}:`, err?.message || err);
        }
      }

      // Sync efootballOrders
      if (existing.serviceType === 'efootball') {
        try {
          const efRef = db.doc('efootballOrders', orderId);
          const efSnap = await efRef.get();
          if (efSnap.exists) {
            const efStatus = String(efSnap.data()?.status || '').toLowerCase().trim();
            await efRef.update({
              ...(ACTIVE_FULFILLMENT_STATUSES.has(efStatus) ? {} : { status: 'paid' }),
              paymentStatus: 'success',
              paymentMethod: 'Moolre',
              payment_provider: 'moolre',
              paymentReference: String(existing.moolreExternalRef || externalref),
              verifiedByBackend: true,
              updatedAt: nowTs,
            });
          }
        } catch (err: any) {
          console.warn(`[Moolre] efootballOrders sync notice for ${orderId}:`, err?.message || err);
        }
      }

      // Sync booking_code_orders + booking_code_purchases (idempotent by orderId)
      if (existing.serviceType === 'booking_code' && existing.bookingCodeId && !isDeclinedOrCancelled) {
        try {
          const bcOrderRef = db.doc('booking_code_orders', orderId);
          const bcOrderSnap = await bcOrderRef.get();
          if (bcOrderSnap.exists) {
            await bcOrderRef.update({
              status: 'paid',
              paymentStatus: 'success',
              paymentMethod: 'Moolre',
              payment_provider: 'moolre',
              verifiedByBackend: true,
              updatedAt: nowTs,
            });
          }

          const purchaseRef = db.doc('booking_code_purchases', orderId);
          const bcSnap = await db.doc('booking_codes', String(existing.bookingCodeId)).get();
          if (bcSnap.exists) {
            const bc = bcSnap.data() || {};
            await purchaseRef.set(
              {
                id: orderId,
                orderId,
                paymentReference: String(existing.moolreExternalRef || externalref),
                bookingCodeId: String(existing.bookingCodeId),
                code: String(bc.code || ''),
                title: String(bc.title || existing.bundle || 'Booking Code'),
                bookmaker: String(bc.bookmaker || 'SportyBet'),
                odds: Number(bc.odds || 1),
                price: Number(bc.price || expectedAmount),
                userId: String(existing.userId || ''),
                email: String(existing.email || ''),
                phone: String(existing.phone || ''),
                paymentMethod: 'Moolre',
                payment_provider: 'moolre',
                verifiedByBackend: true,
                createdAt: nowTs,
              },
              { merge: true }
            );
          }
        } catch (err: any) {
          console.warn(`[Moolre] booking_code fulfillment sync notice for ${orderId}:`, err?.message || err);
        }
      }

      // Sync Agent Access Unlock (mirrors existing Paystack unlock semantics on confirmed paid)
      let unlockedAgent = false;
      const isAgentUnlock =
        existing.bundle === 'AGENT ACCESS UNLOCK' || existing.serviceType === 'agent_unlock';
      if (isAgentUnlock && existing.userId && !isDeclinedOrCancelled) {
        try {
          const userRef = db.doc('users', String(existing.userId));
          const userSnap = await userRef.get();
          if (!userSnap.exists || userSnap.data()?.isAgent !== true) {
            await userRef.update({ isAgent: true });
          }
          unlockedAgent = true;
        } catch (err: any) {
          console.warn(`[Moolre] Agent unlock notice for ${orderId}:`, err?.message || err);
        }
      }

      // Keep server-side local ledger in sync for Admin Dashboard sync-payments
      if (ledgerHooks.recordVerifiedPayment) {
        ledgerHooks.recordVerifiedPayment(orderId, {
          orderId,
          status: merged.status,
          paymentStatus: 'success',
          paymentMethod: 'Moolre',
          payment_provider: 'moolre',
          paymentReference: String(existing.moolreExternalRef || externalref),
          amountPaid: paidAmount,
          paymentTimestamp: nowIso,
          verifiedByBackend: true,
        });
      }

      const reveal = await maybeBuildBookingCodeReveal(merged);
      return {
        success: true,
        orderId,
        externalref: String(existing.moolreExternalRef || externalref),
        stage: isDeclinedOrCancelled ? 'review_required' : 'paid',
        paymentStatus: 'success',
        fulfillmentStatus: String(merged.fulfillmentStatus || 'AWAITING_FULFILLMENT'),
        status: String(merged.status || 'paid'),
        amount: expectedAmount,
        channel: existing.moolreChannel,
        message: isDeclinedOrCancelled
          ? 'Payment confirmed, flagged for admin review because the order was previously declined.'
          : 'Payment confirmed! Your order is now awaiting fulfillment.',
        paymentReviewRequired: Boolean(isDeclinedOrCancelled),
        paymentReviewReason: isDeclinedOrCancelled ? 'paid_after_declined' : undefined,
        ...(unlockedAgent ? { unlockedAgent: true } : {}),
        bookingCode: reveal,
      };
    }

    // outcome === 'failed'
    if (existingPayStatus === 'success' || hasActiveFulfillment) {
      return {
        success: true,
        orderId,
        externalref: String(existing.moolreExternalRef || externalref),
        stage: existingPayStatus === 'success' ? 'paid' : 'pending',
        paymentStatus: existingPayStatus || 'pending',
        fulfillmentStatus: String(existing.fulfillmentStatus || 'AWAITING_FULFILLMENT'),
        status: String(existing.status || 'pending'),
        amount: expectedAmount,
        channel: existing.moolreChannel,
        message: 'Existing paid or fulfilled order status preserved.',
      };
    }

    await orderRef.update({
      status: 'failed',
      paymentStatus: 'failed',
      moolreStage: 'failed',
      updatedAt: nowTs,
    });

    if (existing.serviceType === 'efootball') {
      await db.doc('efootballOrders', orderId).update({
        status: 'failed',
        paymentStatus: 'failed',
        updatedAt: nowTs,
      }).catch(() => {});
    }
    if (existing.serviceType === 'booking_code') {
      await db.doc('booking_code_orders', orderId).update({
        status: 'failed',
        paymentStatus: 'failed',
        updatedAt: nowTs,
      }).catch(() => {});
    }
    if (existing.isAgentOrder || existing.agentId || existing.agent_id) {
      await db.doc('agent_orders', orderId).update({
        status: 'failed',
        paymentStatus: 'failed',
      }).catch(() => {});
    }

    return {
      success: true,
      orderId,
      externalref: String(existing.moolreExternalRef || externalref),
      stage: 'failed',
      paymentStatus: 'failed',
      fulfillmentStatus: 'FAILED',
      status: 'failed',
      amount: expectedAmount,
      channel: existing.moolreChannel,
      message: 'Mobile Money payment was cancelled, expired, or declined. No funds were captured.',
    };
  });
}

async function resolveOrderByIdentifier(identifier: string): Promise<{ id: string; data: Record<string, any> } | null> {
  const clean = String(identifier || '').trim();
  if (!clean) return null;
  const db = getMoolreDb();

  const direct = await db.doc('orders', clean).get();
  if (direct.exists) {
    return { id: direct.id, data: direct.data() || {} };
  }

  const byRef = await db.queryByField('orders', 'moolreExternalRef', clean, 1);
  if (byRef.length > 0 && byRef[0].exists) {
    return { id: byRef[0].id, data: byRef[0].data() || {} };
  }

  const byPayRef = await db.queryByField('orders', 'paymentReference', clean, 1);
  if (byPayRef.length > 0 && byPayRef[0].exists) {
    return { id: byPayRef[0].id, data: byPayRef[0].data() || {} };
  }

  return null;
}

function assertOrderOwnership(
  orderData: Record<string, any>,
  accessToken?: string,
  authUser?: { uid: string; email: string } | null,
  adminEmails: string[] = []
): void {
  const expectedToken = String(orderData.orderAccessToken || '');
  if (accessToken && safeCompareToken(accessToken, expectedToken)) {
    return;
  }
  if (authUser) {
    if (orderData.userId && orderData.userId === authUser.uid) return;
    if (orderData.agentId && orderData.agentId === authUser.uid) return;
    if (adminEmails.includes(authUser.email.toLowerCase().trim())) return;
  }
  throw new MoolreError('You are not authorized to access this order.', 403, 'FORBIDDEN');
}

export async function initializeMoolrePayment(input: MoolreInitializeInput): Promise<MoolrePublicStatusResult> {
  await assertMoolreGatewayAvailable();
  const db = getMoolreDb();
  const built = await buildAuthoritativeOrder(input);
  const { orderId, externalref, orderAccessToken, orderData, agentOrderData, efootballOrderData, bookingOrderData, referenceLabel, reusedExistingOrder } = built;

  // 1. Persist pending order durably BEFORE calling Moolre
  await db.doc('orders', orderId).set(orderData, { merge: Boolean(reusedExistingOrder) });
  if (agentOrderData) {
    await db.doc('agent_orders', orderId).set(agentOrderData, { merge: false });
  }
  if (efootballOrderData) {
    await db.doc('efootballOrders', orderId).set(efootballOrderData, { merge: false });
  }
  if (bookingOrderData) {
    await db.doc('booking_code_orders', orderId).set(bookingOrderData, { merge: false });
  }

  if (ledgerHooks.recordLocalOrder) {
    ledgerHooks.recordLocalOrder(orderId, orderData, agentOrderData || undefined);
  }

  // 2. Initiate payment collection on Moolre production API
  const amountStr = Number(orderData.amount).toFixed(2);
  let resp;
  try {
    resp = await activeClient.collectPayment({
      channel: orderData.moolreChannel as MoolreChannel,
      payer: String(orderData.moolrePayerPhone),
      amount: amountStr,
      externalref,
      reference: referenceLabel,
      idempotencyKey: `${externalref}_init`,
    });
  } catch (err: any) {
    if (err instanceof MoolreTimeoutError) {
      // Safe timeout handling: check status on existing externalref before declaring failure
      try {
        const statusResp = await activeClient.checkStatus({ id: externalref, idtype: 1 });
        const cls = classifyMoolreStatusCode(statusResp?.data);
        if (cls === 'paid') {
          const paidRes = await applyConfirmedMoolreOutcome({
            orderId,
            externalref,
            outcome: 'paid',
            statusData: statusResp.data,
            source: 'status_check',
          });
          return { ...paidRes, orderAccessToken };
        }
        if (cls === 'failed') {
          const failRes = await applyConfirmedMoolreOutcome({
            orderId,
            externalref,
            outcome: 'failed',
            statusData: statusResp.data,
            source: 'status_check',
          });
          return { ...failRes, orderAccessToken };
        }
      } catch {}
      return {
        success: true,
        orderId,
        externalref,
        orderAccessToken,
        stage: 'pending',
        paymentStatus: 'pending',
        fulfillmentStatus: 'AWAITING_FULFILLMENT',
        status: 'pending',
        amount: Number(orderData.amount),
        channel: orderData.moolreChannel,
        message: 'Moolre took longer than expected to respond. Check your phone or tap Check Payment Status below.',
      };
    }

    // Non-timeout gateway/config failure: mark order failed cleanly
    await db.doc('orders', orderId).update({
      status: 'failed',
      paymentStatus: 'failed',
      moolreStage: 'init_failed',
      moolreLastErrorCode: String(err?.code || 'INIT_FAILED'),
      updatedAt: db.serverTimestamp(),
    }).catch(() => {});
    throw err;
  }

  const code = String(resp?.code || '').trim().toUpperCase();
  const statusFlag = Number(resp?.status);

  if (code === 'TP14') {
    await db.doc('orders', orderId).update({
      moolreStage: 'otp_required',
      moolreLastCode: 'TP14',
      updatedAt: db.serverTimestamp(),
    });
    return {
      success: true,
      orderId,
      externalref,
      orderAccessToken,
      stage: 'otp_required',
      paymentStatus: 'pending',
      fulfillmentStatus: 'AWAITING_FULFILLMENT',
      status: 'pending',
      amount: Number(orderData.amount),
      channel: orderData.moolreChannel,
      code: 'TP14',
      message: resp?.message || 'Enter the SMS verification code sent to your phone to continue.',
    };
  }

  if (code === 'TR099' || (statusFlag === 1 && code !== 'P01')) {
    await db.doc('orders', orderId).update({
      moolreStage: 'awaiting_pin',
      moolreLastCode: code || 'TR099',
      updatedAt: db.serverTimestamp(),
    });
    return {
      success: true,
      orderId,
      externalref,
      orderAccessToken,
      stage: 'awaiting_pin',
      paymentStatus: 'pending',
      fulfillmentStatus: 'AWAITING_FULFILLMENT',
      status: 'pending',
      amount: Number(orderData.amount),
      channel: orderData.moolreChannel,
      code: code || 'TR099',
      message: resp?.message || 'Payment prompt sent! Please approve on your phone by entering your Mobile Money PIN.',
    };
  }

  // Never trust an initiation response alone for P01 — confirm via status API first!
  if (code === 'P01') {
    const verifyRes = await verifyMoolreOrderPayment({ orderId, orderAccessToken, authUser: input.authUser });
    return { ...verifyRes, orderAccessToken };
  }

  // Explicit gateway rejection
  await db.doc('orders', orderId).update({
    status: 'failed',
    paymentStatus: 'failed',
    moolreStage: 'failed',
    moolreLastCode: code || 'INIT_REJECTED',
    updatedAt: db.serverTimestamp(),
  });
  return {
    success: false,
    orderId,
    externalref,
    orderAccessToken,
    stage: 'failed',
    paymentStatus: 'failed',
    fulfillmentStatus: 'FAILED',
    status: 'failed',
    amount: Number(orderData.amount),
    channel: orderData.moolreChannel,
    code: code || 'INIT_REJECTED',
    message: resp?.message || 'Moolre could not initiate the payment prompt. Please check your number and try again.',
  };
}

export async function verifyMoolreOtpAndDispatchPrompt(params: {
  orderId: string;
  otpcode: string;
  orderAccessToken?: string;
  authUser?: { uid: string; email: string } | null;
}): Promise<MoolrePublicStatusResult> {
  const cleanOtp = String(params.otpcode || '').replace(/\s/g, '').trim();
  if (!/^[a-zA-Z0-9]{4,10}$/.test(cleanOtp)) {
    throw new MoolreError('Please enter a valid verification code.', 400, 'INVALID_OTP');
  }

  const found = await resolveOrderByIdentifier(params.orderId);
  if (!found) {
    throw new MoolreError('Order not found.', 404, 'ORDER_NOT_FOUND');
  }
  assertOrderOwnership(found.data, params.orderAccessToken, params.authUser);

  if (found.data.payment_provider !== 'moolre') {
    throw new MoolreError('This order is not a Moolre payment.', 400, 'WRONG_PROVIDER');
  }
  if (String(found.data.paymentStatus || '').toLowerCase() === 'success') {
    const reveal = await maybeBuildBookingCodeReveal(found.data);
    return {
      success: true,
      orderId: found.id,
      externalref: String(found.data.moolreExternalRef || found.data.paymentReference),
      stage: 'paid',
      paymentStatus: 'success',
      fulfillmentStatus: String(found.data.fulfillmentStatus || 'AWAITING_FULFILLMENT'),
      status: String(found.data.status || 'paid'),
      amount: Number(found.data.amount || 0),
      channel: found.data.moolreChannel,
      message: 'Payment is already confirmed.',
      bookingCode: reveal,
    };
  }

  const externalref = String(found.data.moolreExternalRef || found.data.paymentReference || '');
  const amountStr = Number(found.data.amount).toFixed(2);
  const channel = found.data.moolreChannel as MoolreChannel;
  const payer = String(found.data.moolrePayerPhone || found.data.phone || '');
  const refLabel = String(found.data.bundle || 'DataGhanaNow Order').slice(0, 60);
  const db = getMoolreDb();

  // Step 1: Submit OTP code to Moolre
  const otpResp = await activeClient.collectPayment({
    channel,
    payer,
    amount: amountStr,
    externalref,
    reference: refLabel,
    otpcode: cleanOtp,
  });

  const otpCode = String(otpResp?.code || '').trim().toUpperCase();

  // Step 2: If OTP verified (TP17), re-initiate payment prompt with idempotency key tied to externalref
  if (otpCode === 'TP17') {
    await db.doc('orders', found.id).update({
      moolreStage: 'otp_verified',
      moolreLastCode: 'TP17',
      updatedAt: db.serverTimestamp(),
    });

    try {
      const promptResp = await activeClient.collectPayment({
        channel,
        payer,
        amount: amountStr,
        externalref,
        reference: refLabel,
        idempotencyKey: `${externalref}_prompt`,
      });
      const promptCode = String(promptResp?.code || '').trim().toUpperCase();

      if (promptCode === 'TR099' || Number(promptResp?.status) === 1) {
        await db.doc('orders', found.id).update({
          moolreStage: 'awaiting_pin',
          moolreLastCode: promptCode || 'TR099',
          updatedAt: db.serverTimestamp(),
        });
        return {
          success: true,
          orderId: found.id,
          externalref,
          stage: 'awaiting_pin',
          paymentStatus: 'pending',
          fulfillmentStatus: 'AWAITING_FULFILLMENT',
          status: 'pending',
          amount: Number(found.data.amount),
          channel,
          code: promptCode || 'TR099',
          message: 'Phone verified! Payment prompt sent — enter your Mobile Money PIN on your phone.',
        };
      }

      if (promptCode === 'P01') {
        return verifyMoolreOrderPayment({
          orderId: found.id,
          orderAccessToken: params.orderAccessToken,
          authUser: params.authUser,
        });
      }

      return {
        success: false,
        orderId: found.id,
        externalref,
        stage: 'failed',
        paymentStatus: 'pending',
        fulfillmentStatus: 'AWAITING_FULFILLMENT',
        status: 'pending',
        amount: Number(found.data.amount),
        channel,
        code: promptCode || 'PROMPT_ERROR',
        message: promptResp?.message || 'Phone verified, but the payment prompt could not be dispatched. Please try checking status or retry.',
      };
    } catch (promptErr: any) {
      if (promptErr instanceof MoolreTimeoutError) {
        // Check status before declaring error to prevent double-charging!
        const checkResp = await activeClient.checkStatus({ id: externalref, idtype: 1 }).catch(() => null);
        const cls = classifyMoolreStatusCode(checkResp?.data);
        if (cls === 'paid') {
          return applyConfirmedMoolreOutcome({
            orderId: found.id,
            externalref,
            outcome: 'paid',
            statusData: checkResp?.data,
            source: 'otp_init',
          });
        }
        return {
          success: true,
          orderId: found.id,
          externalref,
          stage: 'awaiting_pin',
          paymentStatus: 'pending',
          fulfillmentStatus: 'AWAITING_FULFILLMENT',
          status: 'pending',
          amount: Number(found.data.amount),
          channel,
          message: 'Phone verified. Waiting for Moolre confirmation — please check your phone or tap Check Payment Status.',
        };
      }
      throw promptErr;
    }
  }

  // Some channels jump straight to TR099 right after submitting otpcode
  if (otpCode === 'TR099') {
    await db.doc('orders', found.id).update({
      moolreStage: 'awaiting_pin',
      moolreLastCode: 'TR099',
      updatedAt: db.serverTimestamp(),
    });
    return {
      success: true,
      orderId: found.id,
      externalref,
      stage: 'awaiting_pin',
      paymentStatus: 'pending',
      fulfillmentStatus: 'AWAITING_FULFILLMENT',
      status: 'pending',
      amount: Number(found.data.amount),
      channel,
      code: 'TR099',
      message: 'Payment prompt sent! Please approve on your phone by entering your Mobile Money PIN.',
    };
  }

  return {
    success: false,
    orderId: found.id,
    externalref,
    stage: 'otp_required',
    paymentStatus: 'pending',
    fulfillmentStatus: 'AWAITING_FULFILLMENT',
    status: 'pending',
    amount: Number(found.data.amount),
    channel,
    code: otpCode || 'OTP_INVALID',
    message: otpResp?.message || 'Invalid or expired verification code. Please check your SMS and try again.',
  };
}

export async function verifyMoolreOrderPayment(params: {
  orderId: string;
  orderAccessToken?: string;
  authUser?: { uid: string; email: string } | null;
  adminEmails?: string[];
}): Promise<MoolrePublicStatusResult> {
  const found = await resolveOrderByIdentifier(params.orderId);
  if (!found) {
    throw new MoolreError('Order not found.', 404, 'ORDER_NOT_FOUND');
  }
  assertOrderOwnership(found.data, params.orderAccessToken, params.authUser, params.adminEmails);

  if (found.data.payment_provider !== 'moolre') {
    throw new MoolreError('This order was not created with Moolre.', 400, 'WRONG_PROVIDER');
  }

  const externalref = String(found.data.moolreExternalRef || found.data.paymentReference || '');
  if (String(found.data.paymentStatus || '').toLowerCase() === 'success') {
    const reveal = await maybeBuildBookingCodeReveal(found.data);
    return {
      success: true,
      orderId: found.id,
      externalref,
      stage: found.data.paymentReviewRequired ? 'review_required' : 'paid',
      paymentStatus: 'success',
      fulfillmentStatus: String(found.data.fulfillmentStatus || 'AWAITING_FULFILLMENT'),
      status: String(found.data.status || 'paid'),
      amount: Number(found.data.amount || 0),
      channel: found.data.moolreChannel,
      message: 'Payment confirmed successfully.',
      paymentReviewRequired: Boolean(found.data.paymentReviewRequired),
      paymentReviewReason: found.data.paymentReviewReason,
      bookingCode: reveal,
    };
  }

  const statusResp = await activeClient.checkStatus({ id: externalref, idtype: 1 });
  const classification = classifyMoolreStatusCode(statusResp?.data);

  if (classification === 'paid') {
    return applyConfirmedMoolreOutcome({
      orderId: found.id,
      externalref,
      outcome: 'paid',
      statusData: statusResp.data,
      source: 'verify',
    });
  }

  if (classification === 'failed') {
    return applyConfirmedMoolreOutcome({
      orderId: found.id,
      externalref,
      outcome: 'failed',
      statusData: statusResp.data,
      source: 'verify',
    });
  }

  return {
    success: true,
    orderId: found.id,
    externalref,
    stage: found.data.moolreStage === 'otp_required' ? 'otp_required' : 'awaiting_pin',
    paymentStatus: 'pending',
    fulfillmentStatus: String(found.data.fulfillmentStatus || 'AWAITING_FULFILLMENT'),
    status: String(found.data.status || 'pending'),
    amount: Number(found.data.amount || 0),
    channel: found.data.moolreChannel,
    message:
      classification === 'not_found'
        ? 'Transaction is not yet visible at Moolre. Please approve the prompt on your phone and check again shortly.'
        : 'Payment is still awaiting your Mobile Money PIN confirmation.',
  };
}

export async function getMoolreOrderStatus(params: {
  orderId: string;
  orderAccessToken?: string;
  authUser?: { uid: string; email: string } | null;
  adminEmails?: string[];
}): Promise<MoolrePublicStatusResult> {
  const found = await resolveOrderByIdentifier(params.orderId);
  if (!found) {
    throw new MoolreError('Order not found.', 404, 'ORDER_NOT_FOUND');
  }
  assertOrderOwnership(found.data, params.orderAccessToken, params.authUser, params.adminEmails);

  const payStatus = String(found.data.paymentStatus || 'pending').toLowerCase();
  const stage: MoolrePublicStatusResult['stage'] =
    payStatus === 'success'
      ? found.data.paymentReviewRequired
        ? 'review_required'
        : 'paid'
      : payStatus === 'failed'
      ? 'failed'
      : found.data.moolreStage === 'otp_required'
      ? 'otp_required'
      : 'awaiting_pin';

  const reveal = await maybeBuildBookingCodeReveal(found.data);

  return {
    success: true,
    orderId: found.id,
    externalref: String(found.data.moolreExternalRef || found.data.paymentReference || ''),
    stage,
    paymentStatus: payStatus,
    fulfillmentStatus: String(found.data.fulfillmentStatus || 'AWAITING_FULFILLMENT'),
    status: String(found.data.status || 'pending'),
    amount: Number(found.data.amount || 0),
    channel: found.data.moolreChannel,
    message:
      stage === 'paid'
        ? 'Payment confirmed!'
        : stage === 'failed'
        ? 'Payment failed or was cancelled.'
        : stage === 'otp_required'
        ? 'SMS verification code required.'
        : stage === 'review_required'
        ? 'Payment confirmed and flagged for admin review.'
        : 'Waiting for Mobile Money PIN confirmation.',
    paymentReviewRequired: Boolean(found.data.paymentReviewRequired),
    paymentReviewReason: found.data.paymentReviewReason,
    bookingCode: reveal,
  };
}

export { resolveOrderByIdentifier, classifyMoolreStatusCode };
