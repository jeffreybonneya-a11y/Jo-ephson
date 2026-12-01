import { useEffect, useState } from "react";
import { doc, onSnapshot } from "firebase/firestore";
import { auth, db } from "@/src/lib/firebase";
import { getApiUrl } from "@/src/lib/api";

interface ChristmasModeState {
  christmasEnabled: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
}

let christmasStoreState: ChristmasModeState = {
  christmasEnabled: false,
  updatedAt: null,
  updatedBy: null,
};

let initialized = false;
let hasRealtimeSnapshot = false;
const listeners = new Set<(state: ChristmasModeState) => void>();

function notifyListeners() {
  for (const listener of listeners) {
    listener(christmasStoreState);
  }
}

function normalizeTimestamp(val: any): string | null {
  if (!val) return null;
  if (typeof val === "string") return val;
  if (typeof val?.toDate === "function") {
    try {
      return val.toDate().toISOString();
    } catch {
      return null;
    }
  }
  if (typeof val?.seconds === "number") {
    return new Date(val.seconds * 1000).toISOString();
  }
  return null;
}

function initSharedChristmasListener() {
  if (initialized || typeof window === "undefined") return;
  initialized = true;

  // 1. Non-blocking bootstrap fetch (never blocks initial storefront render)
  fetch(getApiUrl("/api/settings/christmas"), { cache: "no-store" })
    .then((res) => res.json().then((data) => ({ ok: res.ok, data })))
    .then(({ ok, data }) => {
      if (hasRealtimeSnapshot) return;
      if (ok && data?.success) {
        christmasStoreState = {
          christmasEnabled: data.christmasEnabled === true,
          updatedAt: normalizeTimestamp(data.updatedAt),
          updatedBy: data.updatedBy ? String(data.updatedBy) : null,
        };
        notifyListeners();
      }
    })
    .catch(() => {
      // Fail-safe default remains false without disrupting page render
    });

  // 2. Real-time Firestore listener on `settings/christmas` (no cache/reload needed)
  try {
    onSnapshot(
      doc(db, "settings", "christmas"),
      (snapshot) => {
        hasRealtimeSnapshot = true;
        if (!snapshot.exists()) {
          christmasStoreState = {
            christmasEnabled: false,
            updatedAt: null,
            updatedBy: null,
          };
          notifyListeners();
          return;
        }
        const data = snapshot.data() || {};
        christmasStoreState = {
          christmasEnabled: data.christmasEnabled === true,
          updatedAt: normalizeTimestamp(data.updatedAt),
          updatedBy: data.updatedBy ? String(data.updatedBy) : null,
        };
        notifyListeners();
      },
      (err) => {
        console.warn("[Christmas Mode] Real-time listener notice:", err?.message || err);
        // Keep last confirmed state or safe false default
      }
    );
  } catch {
    // Keep safe false default
  }
}

export async function updateChristmasModeSetting(
  nextEnabled: boolean
): Promise<ChristmasModeState> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error("Admin session required. Please sign in again.");
  }

  const idToken = await currentUser.getIdToken(true);
  const res = await fetch(getApiUrl("/api/admin/settings/christmas"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({ christmasEnabled: Boolean(nextEnabled) }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || "Failed to save Christmas decorations setting.");
  }

  const confirmedState: ChristmasModeState = {
    christmasEnabled: data.christmasEnabled === true,
    updatedAt: normalizeTimestamp(data.updatedAt),
    updatedBy: data.updatedBy ? String(data.updatedBy) : currentUser.email || null,
  };

  hasRealtimeSnapshot = true;
  christmasStoreState = confirmedState;
  notifyListeners();
  return confirmedState;
}

export function useChristmasMode() {
  const [state, setState] = useState<ChristmasModeState>(() => {
    initSharedChristmasListener();
    return christmasStoreState;
  });

  useEffect(() => {
    initSharedChristmasListener();
    const listener = (nextState: ChristmasModeState) => {
      setState(nextState);
    };
    listeners.add(listener);
    setState(christmasStoreState);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  return {
    christmasEnabled: state.christmasEnabled,
    updatedAt: state.updatedAt,
    updatedBy: state.updatedBy,
  };
}
