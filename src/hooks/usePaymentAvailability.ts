import { useEffect, useState, useCallback, useMemo } from 'react';
import { doc, onSnapshot } from 'firebase/firestore';
import { auth, db } from '@/src/lib/firebase';
import { getApiUrl } from '@/src/lib/api';
import type { PaymentGatewayChoice } from '@/src/lib/moolre';
import {
  DEFAULT_PAYMENT_GATEWAY_AVAILABILITY,
  PAYMENTS_UNAVAILABLE_MESSAGE,
  type PaymentGatewayAvailability,
  getOrderedPaymentGateways,
  getGatewayUnavailableMessage,
  isGatewayAvailable,
  normalizePaymentTimestamp,
  parsePaymentGatewayAvailabilityDoc,
  resolveSelectedGateway,
} from '@/src/lib/paymentAvailability';

interface PaymentAvailabilityStoreState {
  availability: PaymentGatewayAvailability;
  loading: boolean;
}

let storeState: PaymentAvailabilityStoreState = {
  availability: { ...DEFAULT_PAYMENT_GATEWAY_AVAILABILITY },
  loading: true,
};

let initialized = false;
let hasRealtimeSnapshot = false;
const listeners = new Set<(state: PaymentAvailabilityStoreState) => void>();

function notifyListeners() {
  for (const listener of listeners) {
    listener(storeState);
  }
}

function initSharedPaymentAvailabilityListener() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  // 1. Non-blocking no-store bootstrap fetch
  fetch(getApiUrl('/api/settings/payment-methods'), { cache: 'no-store' })
    .then((res) => res.json().then((data) => ({ ok: res.ok, data })))
    .then(({ ok, data }) => {
      if (hasRealtimeSnapshot) return;
      if (ok && data?.success) {
        storeState = {
          availability: {
            paystack: data.paystack === false ? false : true,
            moolre: data.moolre === false ? false : true,
            updatedAt: normalizePaymentTimestamp(data.updatedAt),
            updatedBy: data.updatedBy ? String(data.updatedBy) : null,
          },
          loading: false,
        };
      } else {
        storeState = { ...storeState, loading: false };
      }
      notifyListeners();
    })
    .catch(() => {
      if (!hasRealtimeSnapshot) {
        storeState = { ...storeState, loading: false };
        notifyListeners();
      }
    });

  // 2. Real-time Firestore listener on `settings/payment_methods`
  try {
    onSnapshot(
      doc(db, 'settings', 'payment_methods'),
      (snapshot) => {
        hasRealtimeSnapshot = true;
        if (!snapshot.exists()) {
          storeState = {
            availability: { ...DEFAULT_PAYMENT_GATEWAY_AVAILABILITY },
            loading: false,
          };
          notifyListeners();
          return;
        }
        storeState = {
          availability: parsePaymentGatewayAvailabilityDoc(snapshot.data() || {}),
          loading: false,
        };
        notifyListeners();
      },
      (err) => {
        console.warn('[Payment Methods] Real-time listener notice:', err?.message || err);
        storeState = { ...storeState, loading: false };
        notifyListeners();
      }
    );
  } catch {
    storeState = { ...storeState, loading: false };
    notifyListeners();
  }
}

/**
 * Fetches live payment method availability from the backend right before opening
 * a client-initiated popup (e.g. Paystack Inline). Falls back to current known
 * client state only if the request itself fails to connect.
 */
export async function fetchLivePaymentAvailability(): Promise<PaymentGatewayAvailability> {
  try {
    const res = await fetch(getApiUrl('/api/settings/payment-methods'), {
      cache: 'no-store',
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.success) {
      const fresh: PaymentGatewayAvailability = {
        paystack: data.paystack === false ? false : true,
        moolre: data.moolre === false ? false : true,
        updatedAt: normalizePaymentTimestamp(data.updatedAt),
        updatedBy: data.updatedBy ? String(data.updatedBy) : null,
      };
      storeState = { availability: fresh, loading: false };
      notifyListeners();
      return fresh;
    }
  } catch {
    // Fall back to latest snapshot already held in memory
  }
  return storeState.availability;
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
  storeState = { availability: confirmed, loading: false };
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

  const { availability } = state;
  const isPaystackAvailable = availability.paystack !== false;
  const isMoolreAvailable = availability.moolre !== false;
  const bothUnavailable = !isPaystackAvailable && !isMoolreAvailable;
  const anyAvailable = !bothUnavailable;

  const orderedGateways = useMemo(
    () => getOrderedPaymentGateways(availability),
    [availability.paystack, availability.moolre]
  );

  const checkAvailable = useCallback(
    (gateway: PaymentGatewayChoice) => isGatewayAvailable(gateway, availability),
    [availability.paystack, availability.moolre]
  );

  const resolveGateway = useCallback(
    (current: PaymentGatewayChoice) => resolveSelectedGateway(current, availability),
    [availability.paystack, availability.moolre]
  );

  const getUnavailableMessage = useCallback(
    (gateway: PaymentGatewayChoice) => getGatewayUnavailableMessage(gateway, availability),
    [availability.paystack, availability.moolre]
  );

  return {
    availability,
    loading: state.loading,
    isPaystackAvailable,
    isMoolreAvailable,
    anyAvailable,
    bothUnavailable,
    orderedGateways,
    unavailableMessage: PAYMENTS_UNAVAILABLE_MESSAGE,
    isGatewayAvailable: checkAvailable,
    resolveGateway,
    getUnavailableMessage,
  };
}
