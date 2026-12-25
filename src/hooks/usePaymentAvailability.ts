import { useEffect, useState, useCallback, useMemo } from 'react';
import { doc, onSnapshot } from 'firebase/firestore';
import { auth, db } from '@/src/lib/firebase';
import { getApiUrl } from '@/src/lib/api';
import { isFirestoreQuotaCoolingDown, logFirestoreNotice } from '@/src/lib/publicStoreCache';
import type { PaymentGatewayChoice } from '@/src/lib/moolre';
import {
  CHECKING_PAYMENT_AVAILABILITY_MESSAGE,
  DEFAULT_PAYMENT_GATEWAY_AVAILABILITY,
  PAYMENT_AVAILABILITY_ERROR_MESSAGE,
  PAYMENTS_UNAVAILABLE_MESSAGE,
  type PaymentAvailabilityStatus,
  type PaymentGatewayAvailability,
  getOrderedPaymentGateways,
  getGatewayUnavailableMessage,
  isGatewayAvailable,
  normalizePaymentTimestamp,
  parsePaymentGatewayAvailabilityDoc,
  parsePaymentMethodsApiResponse,
  resolveSelectedGateway,
} from '@/src/lib/paymentAvailability';

interface PaymentAvailabilityStoreState {
  availability: PaymentGatewayAvailability | null;
  status: PaymentAvailabilityStatus;
  loading: boolean;
  error: string | null;
}

const FETCH_TIMEOUT_MS = 10000;

let storeState: PaymentAvailabilityStoreState = {
  availability: null,
  status: 'loading',
  loading: true,
  error: null,
};

let initialized = false;
let hasRealtimeSnapshot = false;
let snapshotUnsubscribe: (() => void) | null = null;
let inFlightApiFetch: Promise<PaymentGatewayAvailability | null> | null = null;
const listeners = new Set<(state: PaymentAvailabilityStoreState) => void>();

function notifyListeners() {
  for (const listener of listeners) {
    listener(storeState);
  }
}

async function fetchPaymentMethodsFromApi(): Promise<PaymentGatewayAvailability | null> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller
    ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    : null;

  try {
    const res = await fetch(getApiUrl('/api/settings/payment-methods'), {
      cache: 'no-store',
      ...(controller ? { signal: controller.signal } : {}),
    });
    const data = await res.json().catch(() => null);
    return parsePaymentMethodsApiResponse(res.ok, data);
  } catch {
    return null;
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

function attachRealtimeListener() {
  if (typeof window === 'undefined' || snapshotUnsubscribe || isFirestoreQuotaCoolingDown()) return;
  try {
    snapshotUnsubscribe = onSnapshot(
      doc(db, 'settings', 'payment_methods'),
      (snapshot) => {
        hasRealtimeSnapshot = true;
        const parsed = snapshot.exists()
          ? parsePaymentGatewayAvailabilityDoc(snapshot.data() || {})
          : { ...DEFAULT_PAYMENT_GATEWAY_AVAILABILITY };
        storeState = {
          availability: parsed,
          status: 'ready',
          loading: false,
          error: null,
        };
        notifyListeners();
      },
      (err) => {
        logFirestoreNotice('[Payment Methods]', err);
        hasRealtimeSnapshot = false;
        if (snapshotUnsubscribe) {
          snapshotUnsubscribe();
          snapshotUnsubscribe = null;
        }
        if (storeState.status !== 'ready' && !inFlightApiFetch) {
          storeState = {
            availability: null,
            status: 'error',
            loading: false,
            error: PAYMENT_AVAILABILITY_ERROR_MESSAGE,
          };
          notifyListeners();
        }
      }
    );
  } catch {
    snapshotUnsubscribe = null;
  }
}

function runApiBootstrapOrRetry(): Promise<PaymentGatewayAvailability | null> {
  if (inFlightApiFetch) {
    return inFlightApiFetch;
  }

  inFlightApiFetch = (async () => {
    const fresh = await fetchPaymentMethodsFromApi();
    if (hasRealtimeSnapshot && storeState.status === 'ready' && storeState.availability) {
      return storeState.availability;
    }
    if (fresh) {
      storeState = {
        availability: fresh,
        status: 'ready',
        loading: false,
        error: null,
      };
      notifyListeners();
      return fresh;
    }
    if (!hasRealtimeSnapshot) {
      storeState = {
        availability: null,
        status: 'error',
        loading: false,
        error: PAYMENT_AVAILABILITY_ERROR_MESSAGE,
      };
      notifyListeners();
    }
    return null;
  })().finally(() => {
    inFlightApiFetch = null;
  });

  return inFlightApiFetch;
}

function initSharedPaymentAvailabilityListener() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  attachRealtimeListener();
  void runApiBootstrapOrRetry();
}

/**
 * Retries loading payment availability settings after a load failure,
 * keeping existing form state (phone number, selected product) intact.
 */
export async function retryPaymentAvailability(): Promise<PaymentGatewayAvailability | null> {
  if (typeof window === 'undefined') return null;

  storeState = {
    availability: storeState.status === 'ready' ? storeState.availability : null,
    status: 'loading',
    loading: true,
    error: null,
  };
  notifyListeners();

  attachRealtimeListener();
  return runApiBootstrapOrRetry();
}

/**
 * Fetches live payment method availability from the backend right before opening
 * a client-initiated popup (e.g. Paystack Inline). Never assumes both gateways
 * are available if settings failed to load.
 */
export async function fetchLivePaymentAvailability(): Promise<PaymentGatewayAvailability | null> {
  const fresh = await fetchPaymentMethodsFromApi();
  if (fresh) {
    storeState = {
      availability: fresh,
      status: 'ready',
      loading: false,
      error: null,
    };
    notifyListeners();
    return fresh;
  }

  if (hasRealtimeSnapshot && storeState.status === 'ready' && storeState.availability) {
    return storeState.availability;
  }

  storeState = {
    availability: null,
    status: 'error',
    loading: false,
    error: PAYMENT_AVAILABILITY_ERROR_MESSAGE,
  };
  notifyListeners();
  return null;
}

export async function updatePaymentAvailabilitySetting(
  patch: Partial<Pick<PaymentGatewayAvailability, 'paystack' | 'moolre'>>
): Promise<PaymentGatewayAvailability> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('Admin session required. Please sign in again.');
  }

  const idToken = await currentUser.getIdToken(true);
  const res = await fetch(getApiUrl('/api/admin/settings/payment-methods'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify(patch),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Failed to update payment method availability.');
  }

  const confirmed: PaymentGatewayAvailability = {
    paystack: data.paystack === false ? false : true,
    moolre: data.moolre === false ? false : true,
    updatedAt: normalizePaymentTimestamp(data.updatedAt),
    updatedBy: data.updatedBy ? String(data.updatedBy) : currentUser.email || null,
  };

  hasRealtimeSnapshot = true;
  storeState = {
    availability: confirmed,
    status: 'ready',
    loading: false,
    error: null,
  };
  notifyListeners();
  return confirmed;
}

export function usePaymentAvailability() {
  const [state, setState] = useState<PaymentAvailabilityStoreState>(() => {
    initSharedPaymentAvailabilityListener();
    return storeState;
  });

  useEffect(() => {
    initSharedPaymentAvailabilityListener();
    const listener = (nextState: PaymentAvailabilityStoreState) => {
      setState(nextState);
    };
    listeners.add(listener);
    setState(storeState);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  const isReady = state.status === 'ready' && state.availability !== null;
  const isError = state.status === 'error';
  const isChecking = state.status === 'loading';
  const effectiveAvailability = state.availability ?? DEFAULT_PAYMENT_GATEWAY_AVAILABILITY;

  const isPaystackAvailable = isReady && state.availability!.paystack !== false;
  const isMoolreAvailable = isReady && state.availability!.moolre !== false;
  const bothUnavailable = isReady && !isPaystackAvailable && !isMoolreAvailable;
  const anyAvailable = isReady && (isPaystackAvailable || isMoolreAvailable);

  const orderedGateways = useMemo(
    () => getOrderedPaymentGateways(effectiveAvailability),
    [effectiveAvailability.paystack, effectiveAvailability.moolre]
  );

  const checkAvailable = useCallback(
    (gateway: PaymentGatewayChoice) =>
      isReady && state.availability !== null && isGatewayAvailable(gateway, state.availability),
    [isReady, state.availability]
  );

  const resolveGateway = useCallback(
    (current: PaymentGatewayChoice) =>
      isReady && state.availability !== null ? resolveSelectedGateway(current, state.availability) : null,
    [isReady, state.availability]
  );

  const getUnavailableMessage = useCallback(
    (gateway: PaymentGatewayChoice) => getGatewayUnavailableMessage(gateway, effectiveAvailability),
    [effectiveAvailability.paystack, effectiveAvailability.moolre]
  );

  const retry = useCallback(() => retryPaymentAvailability(), []);

  return {
    availability: effectiveAvailability,
    resolvedAvailability: state.availability,
    status: state.status,
    loading: state.loading,
    isChecking,
    isReady,
    isError,
    error: state.error,
    checkingMessage: CHECKING_PAYMENT_AVAILABILITY_MESSAGE,
    errorMessage: state.error || PAYMENT_AVAILABILITY_ERROR_MESSAGE,
    isPaystackAvailable,
    isMoolreAvailable,
    anyAvailable,
    bothUnavailable,
    orderedGateways,
    unavailableMessage: PAYMENTS_UNAVAILABLE_MESSAGE,
    isGatewayAvailable: checkAvailable,
    resolveGateway,
    getUnavailableMessage,
    retry,
  };
}
