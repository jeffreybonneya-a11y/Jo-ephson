import { WHATSAPP_CHANNEL_URL } from '@/src/constants/links';

export const WHATSAPP_FOLLOW_SUPPRESSED_KEY = 'dgn_wa_post_purchase_hide';
export const POST_PURCHASE_WHATSAPP_EVENT = 'DGN_POST_PURCHASE_WHATSAPP_FOLLOW';

const dispatchedReferences = new Set<string>();

export function isPostPurchaseWhatsAppSuppressed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage?.getItem(WHATSAPP_FOLLOW_SUPPRESSED_KEY) === 'true';
  } catch {
    return false;
  }
}

export function suppressPostPurchaseWhatsApp(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage?.setItem(WHATSAPP_FOLLOW_SUPPRESSED_KEY, 'true');
    return true;
  } catch {
    return false;
  }
}

export function shouldTriggerPostPurchaseWhatsApp(reference: string): boolean {
  const cleanRef = String(reference || '').trim();
  if (!cleanRef) return false;
  if (isPostPurchaseWhatsAppSuppressed()) return false;
  if (dispatchedReferences.has(cleanRef)) return false;
  return true;
}

export function notifyPostPurchasePaymentVerified(reference: string): boolean {
  if (typeof window === 'undefined') return false;
  const cleanRef = String(reference || '').trim();
  if (!shouldTriggerPostPurchaseWhatsApp(cleanRef)) {
    return false;
  }

  dispatchedReferences.add(cleanRef);
  window.dispatchEvent(
    new CustomEvent(POST_PURCHASE_WHATSAPP_EVENT, {
      detail: { reference: cleanRef },
    })
  );
  return true;
}

export function openWhatsAppChannelExternally(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const win = window.open(WHATSAPP_CHANNEL_URL, '_blank', 'noopener,noreferrer');
    if (win) return true;

    // Fallback opening in a new tab/external app without disturbing current order confirmation state
    const link = document.createElement('a');
    link.href = WHATSAPP_CHANNEL_URL;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    setTimeout(() => {
      if (typeof document !== 'undefined' && document.body?.contains(link)) {
        document.body.removeChild(link);
      }
    }, 250);
    return true;
  } catch {
    return false;
  }
}

// Utility exported strictly for verification/testing harnesses
export function resetPostPurchaseWhatsAppSessionCache() {
  dispatchedReferences.clear();
}
