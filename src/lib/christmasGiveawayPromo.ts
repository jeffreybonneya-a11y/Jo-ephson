import { WHATSAPP_CHANNEL_URL } from '@/src/constants/links';

export const CHRISTMAS_GIVEAWAY_OPT_OUT_KEY = 'dgn_xmas_giveaway_wa_hide';
export const CHRISTMAS_GIVEAWAY_SESSION_KEY = 'dgn_xmas_giveaway_wa_seen_session';
export const CHRISTMAS_GIVEAWAY_DELAY_MS = 5000;

export function isChristmasGiveawayOptedOut(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage?.getItem(CHRISTMAS_GIVEAWAY_OPT_OUT_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setChristmasGiveawayOptOut(optedOut: boolean): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (optedOut) {
      window.localStorage?.setItem(CHRISTMAS_GIVEAWAY_OPT_OUT_KEY, 'true');
    } else {
      window.localStorage?.removeItem(CHRISTMAS_GIVEAWAY_OPT_OUT_KEY);
    }
    return true;
  } catch {
    return false;
  }
}

export function isChristmasGiveawayDismissedInSession(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.sessionStorage?.getItem(CHRISTMAS_GIVEAWAY_SESSION_KEY) === 'true';
  } catch {
    return false;
  }
}

export function markChristmasGiveawayDismissedInSession(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    window.sessionStorage?.setItem(CHRISTMAS_GIVEAWAY_SESSION_KEY, 'true');
    return true;
  } catch {
    return false;
  }
}

export function shouldScheduleChristmasGiveawayPopup(): boolean {
  if (typeof window === 'undefined') return false;
  if (isChristmasGiveawayOptedOut()) return false;
  if (isChristmasGiveawayDismissedInSession()) return false;
  return true;
}

export function hasActivePaymentReturnParam(search?: string): boolean {
  const query =
    search !== undefined
      ? search
      : typeof window !== 'undefined'
        ? window.location.search
        : '';
  if (!query) return false;
  try {
    const params = new URLSearchParams(query);
    return Boolean(
      params.get('reference') ||
        params.get('trxref') ||
        params.get('orderId') ||
        params.get('order_id')
    );
  } catch {
    return false;
  }
}

export function openChristmasWhatsAppChannel(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const opened = window.open(WHATSAPP_CHANNEL_URL, '_blank', 'noopener,noreferrer');
    if (opened) return true;

    if (typeof document !== 'undefined' && document.body) {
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
    }
    return false;
  } catch {
    return false;
  }
}
