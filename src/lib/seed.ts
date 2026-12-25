import { auth } from '@/src/lib/firebase';
import { getApiUrl } from './api';
import { logFirestoreNotice } from './publicStoreCache';

let isSeeding = false;

/**
 * Triggers the idempotent, concurrency-safe server-side FC Mobile Points seed endpoint.
 * Browser-local guards (`localStorage`) and limited client queries have been removed so
 * duplicate checks always execute atomically on the server against the full catalog.
 */
export async function seedFC() {
  if (isSeeding) return;
  const user = auth.currentUser;
  if (!user || user.isAnonymous) return;

  isSeeding = true;
  try {
    const idToken = await user.getIdToken();
    const res = await fetch(getApiUrl('/api/admin/seed-bundles'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ catalog: 'fc_mobile_points' }),
    });
    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      console.warn('[seedFC] Server seed request skipped:', payload?.error || res.statusText);
    }
  } catch (err) {
    logFirestoreNotice('seedFC', err);
  } finally {
    isSeeding = false;
  }
}
