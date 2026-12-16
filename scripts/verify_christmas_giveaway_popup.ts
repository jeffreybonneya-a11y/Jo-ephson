import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { WHATSAPP_CHANNEL_URL } from '../src/constants/links';
import {
  CHRISTMAS_GIVEAWAY_DELAY_MS,
  CHRISTMAS_GIVEAWAY_OPT_OUT_KEY,
  CHRISTMAS_GIVEAWAY_SESSION_KEY,
  hasActivePaymentReturnParam,
  isChristmasGiveawayDismissedInSession,
  isChristmasGiveawayOptedOut,
  markChristmasGiveawayDismissedInSession,
  openChristmasWhatsAppChannel,
  setChristmasGiveawayOptOut,
  shouldScheduleChristmasGiveawayPopup,
} from '../src/lib/christmasGiveawayPromo';
import {
  WHATSAPP_FOLLOW_SUPPRESSED_KEY,
  isPostPurchaseWhatsAppSuppressed,
} from '../src/lib/postPurchaseWhatsApp';

const ROOT = process.cwd();

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function createStorageMock(map: Map<string, string>) {
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

function runLogicAndStorageTests() {
  const localMap = new Map<string, string>();
  const sessionMap = new Map<string, string>();
  const openCalls: Array<{ url: string; target: string; features: string }> = [];
  let anchorClicks = 0;

  const mockWindow: any = {
    location: { href: 'https://kingjdeals.site/', search: '' },
    localStorage: createStorageMock(localMap),
    sessionStorage: createStorageMock(sessionMap),
    open: (url: string, target: string, features: string) => {
      openCalls.push({ url, target, features });
      return { closed: false };
    },
  };

  (globalThis as any).window = mockWindow;

  // 1. Verify exact 5-second delay constant and official WhatsApp URL
  assert.equal(CHRISTMAS_GIVEAWAY_DELAY_MS, 5000, 'Popup delay must be exactly 5000ms (5 seconds)');
  assert.equal(
    WHATSAPP_CHANNEL_URL,
    'https://whatsapp.com/channel/0029Vb807HG6mYPM5A6jPL1j',
    'Official WhatsApp channel URL must match specification'
  );

  // 2. Fresh storefront visit schedules popup (after 5s delay, never opted out by default)
  assert.equal(isChristmasGiveawayOptedOut(), false);
  assert.equal(isChristmasGiveawayDismissedInSession(), false);
  assert.equal(shouldScheduleChristmasGiveawayPopup(), true);

  // 3. Follow WhatsApp Channel opens externally while keeping DataGhanaNow URL intact
  assert.equal(openChristmasWhatsAppChannel(), true);
  assert.equal(openCalls.length, 1);
  assert.equal(openCalls[0].url, WHATSAPP_CHANNEL_URL);
  assert.equal(openCalls[0].target, '_blank');
  assert.equal(openCalls[0].features, 'noopener,noreferrer');
  assert.equal(mockWindow.location.href, 'https://kingjdeals.site/');

  // 3b. Popup-blocked fallback uses hidden anchor click without altering location.href
  mockWindow.open = () => null;
  const appended: any[] = [];
  (globalThis as any).document = {
    body: {
      appendChild: (el: any) => appended.push(el),
      contains: (el: any) => appended.includes(el),
      removeChild: (el: any) => {
        const idx = appended.indexOf(el);
        if (idx >= 0) appended.splice(idx, 1);
      },
    },
    createElement: (tag: string) => {
      assert.equal(tag, 'a');
      return {
        href: '',
        target: '',
        rel: '',
        style: {},
        click: () => {
          anchorClicks += 1;
        },
      };
    },
  };
  assert.equal(openChristmasWhatsAppChannel(), true);
  assert.equal(anchorClicks, 1);
  assert.equal(mockWindow.location.href, 'https://kingjdeals.site/');

  // 4. Ordinary dismissal (X or "Already a Follower") blocks reopening within same session only
  assert.equal(markChristmasGiveawayDismissedInSession(), true);
  assert.equal(sessionMap.get(CHRISTMAS_GIVEAWAY_SESSION_KEY), 'true');
  assert.equal(isChristmasGiveawayDismissedInSession(), true);
  assert.equal(shouldScheduleChristmasGiveawayPopup(), false);
  assert.equal(
    isChristmasGiveawayOptedOut(),
    false,
    'Session dismissal or X close must NOT enable permanent opt-out'
  );

  // 5. Simulate new browsing session (sessionStorage cleared) -> eligible again unless permanently opted out
  sessionMap.clear();
  assert.equal(shouldScheduleChristmasGiveawayPopup(), true);

  // 6. Permanent opt-out ("Don't show this again") persists via campaign-specific localStorage key
  assert.equal(setChristmasGiveawayOptOut(true), true);
  assert.equal(localMap.get(CHRISTMAS_GIVEAWAY_OPT_OUT_KEY), 'true');
  assert.notEqual(
    CHRISTMAS_GIVEAWAY_OPT_OUT_KEY,
    WHATSAPP_FOLLOW_SUPPRESSED_KEY,
    'Christmas giveaway opt-out key must be distinct from post-purchase WhatsApp key'
  );
  assert.equal(
    isPostPurchaseWhatsAppSuppressed(),
    false,
    'Opting out of Christmas giveaway must NOT suppress post-purchase WhatsApp dialogue'
  );
  assert.equal(shouldScheduleChristmasGiveawayPopup(), false);

  // Unchecking removes opt-out cleanly
  assert.equal(setChristmasGiveawayOptOut(false), true);
  assert.equal(isChristmasGiveawayOptedOut(), false);
  assert.equal(shouldScheduleChristmasGiveawayPopup(), true);

  // 7. Payment return callback detection prevents interfering with Paystack redirect verification
  assert.equal(hasActivePaymentReturnParam(''), false);
  assert.equal(hasActivePaymentReturnParam('?ref=DGN-12345'), false);
  assert.equal(hasActivePaymentReturnParam('?reference=DGN_1796080010353_B4641C47'), true);
  assert.equal(hasActivePaymentReturnParam('?trxref=TRX_123'), true);

  // 8. Private browsing / disabled storage resilience
  mockWindow.localStorage = {
    getItem: () => {
      throw new Error('SecurityError');
    },
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {
      throw new Error('SecurityError');
    },
  };
  mockWindow.sessionStorage = mockWindow.localStorage;
  assert.equal(isChristmasGiveawayOptedOut(), false);
  assert.equal(setChristmasGiveawayOptOut(true), false);
  assert.equal(markChristmasGiveawayDismissedInSession(), false);
  assert.equal(shouldScheduleChristmasGiveawayPopup(), true);

  delete (globalThis as any).window;
  delete (globalThis as any).document;
}

function runSourceAndRegressionAudit() {
  const modalSrc = readSrc('src/components/ChristmasGiveawayModal.tsx');
  const appSrc = readSrc('src/App.tsx');
  const cssSrc = readSrc('src/index.css');

  // 1. Exact copy verification & no guaranteed-data claim
  assert.ok(modalSrc.includes('🎄 CHRISTMAS DATA GIVEAWAY!'), 'Missing exact promotional heading');
  assert.ok(modalSrc.includes('Christmas Promo Is Ongoing!'), 'Missing promo ongoing copy');
  assert.ok(
    modalSrc.includes('Follow our official WhatsApp Channel for a chance to receive') &&
      modalSrc.includes('FREE 5GB – 10GB data!'),
    'Missing 5GB-10GB chance promotional copy'
  );
  assert.ok(
    modalSrc.includes(
      "Stay connected, follow our channel and don&apos;t miss out on our exciting Christmas giveaways, special discounts and upcoming promotions."
    ),
    'Missing promotional supporting copy'
  );
  assert.equal(
    /guarantee/i.test(modalSrc),
    false,
    'Popup copy must NOT promise guaranteed free data'
  );

  // 2. Exact required interactive controls
  assert.ok(modalSrc.includes('Follow WhatsApp Channel'), 'Missing Follow WhatsApp Channel button');
  assert.ok(modalSrc.includes('Already a Follower'), 'Missing Already a Follower button');
  assert.ok(modalSrc.includes("Don&apos;t show this again"), "Missing Don't show this again control");
  assert.ok(modalSrc.includes('btn-close-christmas-giveaway-x'), 'Missing top-right X close button');
  assert.ok(modalSrc.includes('setDontShowAgain(false)'), 'Checkbox must default to unchecked');

  // 3. Exact 5-second timer & proper cleanup & dialog overlap check
  assert.ok(
    modalSrc.includes('setTimeout(') && modalSrc.includes('CHRISTMAS_GIVEAWAY_DELAY_MS'),
    'Modal must schedule display using CHRISTMAS_GIVEAWAY_DELAY_MS (5000ms)'
  );
  assert.ok(
    modalSrc.includes('clearTimeout(timerRef.current)'),
    'Modal must clean up timer on unmount or state transitions'
  );
  assert.ok(
    modalSrc.includes("document.querySelector('[role=\"dialog\"]')"),
    'Modal must avoid opening over an already active modal/dialog'
  );
  assert.ok(
    modalSrc.includes('!enabled || isOpen || !shouldScheduleChristmasGiveawayPopup()'),
    'Timer must not be scheduled when disabled or opted-out/session-dismissed'
  );

  // 4. Shared ViewportModal reuse & zero blinking/pulsing dots
  assert.ok(modalSrc.includes('<ViewportModal'), 'Must reuse shared ViewportModal');
  assert.equal(
    /animate-pulse|animate-ping|animate-bounce/.test(modalSrc),
    false,
    'Modal must NOT include blinking or pulsing decorative indicators'
  );

  // 5. Mounted ONLY on main customer storefront in App.tsx (never Admin, Agent Store, Orders, Download, SEO, Payment Return)
  assert.ok(appSrc.includes('<ChristmasGiveawayModal'), 'App.tsx must render ChristmasGiveawayModal');
  const mountMatch = appSrc.match(/<ChristmasGiveawayModal[\s\S]*?\/>/);
  assert.ok(mountMatch, 'ChristmasGiveawayModal JSX block must exist in App.tsx');
  const mountBlock = mountMatch[0];
  for (const requiredGuard of [
    '!currentSeoPage',
    '!isAdminView',
    '!isHistoryView',
    '!isStreamView',
    '!isDownloadView',
    '!isAgentStoreView',
    '!hasActivePaymentReturnParam()',
  ]) {
    assert.ok(
      mountBlock.includes(requiredGuard),
      `ChristmasGiveawayModal enabled prop must exclude non-storefront condition: ${requiredGuard}`
    );
  }

  // 6. Verify #root still has zero filter/transform/perspective containment regressions
  const rootRuleMatch = cssSrc.match(/#root\s*\{[^}]*\}/);
  if (rootRuleMatch) {
    assert.equal(
      /filter\s*:|transform\s*:|perspective\s*:|contain\s*:/.test(rootRuleMatch[0]),
      false,
      '#root CSS rule must not trap fixed-position modal portals'
    );
  }

  // 7. Verify untouched payment, backend, and post-purchase WhatsApp files
  for (const untouched of [
    'src/components/PostPurchaseWhatsAppModal.tsx',
    'src/lib/postPurchaseWhatsApp.ts',
    'src/components/ReferralPromoModal.tsx',
    'src/components/WhatsAppChannelAdModal.tsx',
    'src/components/CheckoutForm.tsx',
    'src/lib/paystack.ts',
    'server.ts',
    'firestore.rules',
  ]) {
    const src = readSrc(untouched);
    assert.equal(
      src.includes('ChristmasGiveawayModal') || src.includes('christmasGiveawayPromo'),
      false,
      `${untouched} must remain completely unaffected by the Christmas giveaway popup`
    );
  }
}

runLogicAndStorageTests();
runSourceAndRegressionAudit();
console.log('✅ All Christmas giveaway WhatsApp promo verification checks passed.');
