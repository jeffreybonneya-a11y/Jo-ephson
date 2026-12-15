import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { WHATSAPP_CHANNEL_URL } from '../src/constants/links';
import {
  WHATSAPP_FOLLOW_SUPPRESSED_KEY,
  POST_PURCHASE_WHATSAPP_EVENT,
  isPostPurchaseWhatsAppSuppressed,
  suppressPostPurchaseWhatsApp,
  shouldTriggerPostPurchaseWhatsApp,
  notifyPostPurchasePaymentVerified,
  openWhatsAppChannelExternally,
  resetPostPurchaseWhatsAppSessionCache,
} from '../src/lib/postPurchaseWhatsApp';

const ROOT = process.cwd();

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function runMockWindowTests() {
  const storageMap = new Map<string, string>();
  const listeners = new Map<string, Array<(e: any) => void>>();
  let openCalls: Array<{ url: string; target: string; features: string }> = [];
  let anchorClicks = 0;

  const mockWindow: any = {
    location: { href: 'https://kingjdeals.site/?orders=1' },
    localStorage: {
      getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
      setItem: (k: string, v: string) => {
        storageMap.set(k, String(v));
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    },
    addEventListener: (name: string, fn: (e: any) => void) => {
      const arr = listeners.get(name) || [];
      arr.push(fn);
      listeners.set(name, arr);
    },
    dispatchEvent: (evt: any) => {
      const arr = listeners.get(evt.type) || [];
      for (const fn of arr) fn(evt);
      return true;
    },
    open: (url: string, target: string, features: string) => {
      openCalls.push({ url, target, features });
      return { closed: false };
    },
  };

  class MockCustomEvent {
    type: string;
    detail: any;
    constructor(type: string, init?: { detail?: any }) {
      this.type = type;
      this.detail = init?.detail;
    }
  }

  (globalThis as any).window = mockWindow;
  (globalThis as any).CustomEvent = MockCustomEvent;

  // Test 1: Exact WhatsApp URL
  assert.equal(
    WHATSAPP_CHANNEL_URL,
    'https://whatsapp.com/channel/0029Vb807HG6mYPM5A6jPL1j',
    'Official WhatsApp Channel URL must match specification'
  );

  // Test 2: Verified payment triggers event once per reference
  resetPostPurchaseWhatsAppSessionCache();
  const firedRefs: string[] = [];
  mockWindow.addEventListener(POST_PURCHASE_WHATSAPP_EVENT, (e: any) => {
    firedRefs.push(e.detail.reference);
  });

  assert.equal(notifyPostPurchasePaymentVerified(''), false, 'Empty ref must not trigger');
  assert.equal(notifyPostPurchasePaymentVerified('   '), false, 'Whitespace ref must not trigger');
  assert.equal(notifyPostPurchasePaymentVerified('DGN_ORDER_001'), true, 'First verified ref triggers');
  assert.equal(notifyPostPurchasePaymentVerified('DGN_ORDER_001'), false, 'Duplicate ref must not re-trigger');
  assert.deepEqual(firedRefs, ['DGN_ORDER_001']);

  // Test 3: Second distinct purchase still triggers when opt-out is NOT checked
  assert.equal(notifyPostPurchasePaymentVerified('DGN_ORDER_002'), true, 'Second distinct purchase triggers');
  assert.deepEqual(firedRefs, ['DGN_ORDER_001', 'DGN_ORDER_002']);

  // Test 4: Opening WhatsApp channel externally preserves current page & order view
  const opened = openWhatsAppChannelExternally();
  assert.equal(opened, true);
  assert.equal(openCalls.length, 1);
  assert.equal(openCalls[0].url, WHATSAPP_CHANNEL_URL);
  assert.equal(openCalls[0].target, '_blank');
  assert.equal(openCalls[0].features, 'noopener,noreferrer');
  assert.equal(
    mockWindow.location.href,
    'https://kingjdeals.site/?orders=1',
    'Current site URL must remain intact when opening WhatsApp channel'
  );

  // Test 4b: Popup-blocked fallback uses temporary anchor without throwing or navigating current tab
  mockWindow.open = () => null;
  const appended: any[] = [];
  (globalThis as any).document = {
    body: {
      appendChild: (el: any) => appended.push(el),
      contains: (el: any) => appended.includes(el),
      removeChild: (el: any) => {
        const i = appended.indexOf(el);
        if (i >= 0) appended.splice(i, 1);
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
  assert.equal(openWhatsAppChannelExternally(), true);
  assert.equal(anchorClicks, 1);
  assert.equal(mockWindow.location.href, 'https://kingjdeals.site/?orders=1');

  // Test 5: Opt-out checkbox checked -> suppresses subsequent verified purchases
  assert.equal(isPostPurchaseWhatsAppSuppressed(), false);
  assert.equal(suppressPostPurchaseWhatsApp(), true);
  assert.equal(storageMap.get(WHATSAPP_FOLLOW_SUPPRESSED_KEY), 'true');
  assert.equal(isPostPurchaseWhatsAppSuppressed(), true);
  assert.equal(shouldTriggerPostPurchaseWhatsApp('DGN_ORDER_003'), false);
  assert.equal(notifyPostPurchasePaymentVerified('DGN_ORDER_003'), false);
  assert.deepEqual(firedRefs, ['DGN_ORDER_001', 'DGN_ORDER_002']);

  // Test 6: Resilient if localStorage throws (private mode / blocked storage)
  mockWindow.localStorage = {
    getItem: () => {
      throw new Error('SecurityError: storage disabled');
    },
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
  };
  assert.equal(isPostPurchaseWhatsAppSuppressed(), false);
  assert.equal(suppressPostPurchaseWhatsApp(), false);
  assert.equal(notifyPostPurchasePaymentVerified('DGN_ORDER_004'), true);

  delete (globalThis as any).window;
  delete (globalThis as any).CustomEvent;
  delete (globalThis as any).document;
}

function runSourceAuditTests() {
  // 1. Verify PostPurchaseWhatsAppModal copy, actions, opt-out, and mobile safe-area responsiveness
  const postPurchaseSrc = readSrc('src/components/PostPurchaseWhatsAppModal.tsx');
  assert.ok(postPurchaseSrc.includes('Stay Connected with DataGhanaNow!'));
  assert.ok(
    postPurchaseSrc.includes(
      'Join our official WhatsApp Channel to stay updated on your orders, get exclusive discounts, discover upcoming promotions and never miss an exciting deal!'
    )
  );
  assert.ok(postPurchaseSrc.includes('Okay, Follow Channel'));
  assert.ok(postPurchaseSrc.includes('Already Joined, Exit'));
  assert.ok(postPurchaseSrc.includes("Don&apos;t show this message again"));
  assert.ok(postPurchaseSrc.includes('setDontShowAgain(false)'), 'Opt-out checkbox must reset to unchecked by default');
  assert.ok(postPurchaseSrc.includes('<ViewportModal'), 'Post-purchase dialog must render via shared <ViewportModal>');

  const viewportModalSrc = readSrc('src/components/ViewportModal.tsx');
  assert.ok(viewportModalSrc.includes('100dvh'), 'ViewportModal must size to dynamic mobile viewport height');
  assert.ok(viewportModalSrc.includes('safe-area-inset-top') && viewportModalSrc.includes('safe-area-inset-bottom'));
  assert.ok(viewportModalSrc.includes('createPortal'), 'ViewportModal must render via document.body portal');

  // 2. Verify all customer promotional & announcement modals use ViewportModal for safe-area + 100dvh mobile guards
  const modalPaths = [
    'src/components/ReferralPromoModal.tsx',
    'src/components/WhatsAppChannelAdModal.tsx',
    'src/components/AppDownloadModal.tsx',
    'src/components/GetFreeDataWidget.tsx',
    'src/components/FreeDataFloatingWidget.tsx',
  ];
  for (const mPath of modalPaths) {
    const src = readSrc(mPath);
    assert.ok(src.includes('<ViewportModal'), `${mPath} must use <ViewportModal> for mobile Safari / Chrome viewport compatibility`);
  }

  // 3. Verify payment confirmation triggers ONLY appear inside verified payment branches
  const appSrc = readSrc('src/App.tsx');
  assert.ok(appSrc.includes('<PostPurchaseWhatsAppModal />'), 'App.tsx must mount PostPurchaseWhatsAppModal');
  const verifiedBlockMatch = appSrc.match(
    /if \(response\.ok && resData\.success && resData\.verified !== false\)[\s\S]*?else if \(resData\.cancelled/
  );
  assert.ok(verifiedBlockMatch, 'App.tsx verified payment block must exist');
  assert.ok(
    verifiedBlockMatch[0].includes('notifyPostPurchasePaymentVerified(trimmedReference)'),
    'App.tsx must call notifyPostPurchasePaymentVerified inside the verified branch'
  );
  const cancelledFailPart = appSrc.slice(appSrc.indexOf('else if (resData.cancelled'));
  assert.equal(
    cancelledFailPart.includes('notifyPostPurchasePaymentVerified'),
    false,
    'App.tsx must NEVER trigger WhatsApp prompt in cancelled, pending, or failed branches'
  );

  const bookingSrc = readSrc('src/components/BookingCodesSection.tsx');
  assert.ok(
    bookingSrc.includes('if (res.ok && data.success && data.verified && data.bookingCode)'),
    'BookingCodesSection redirect branch checks verified success'
  );
  assert.ok(
    bookingSrc.includes('notifyPostPurchasePaymentVerified(ref)') &&
      bookingSrc.includes('notifyPostPurchasePaymentVerified(finalRef)'),
    'BookingCodesSection triggers prompt for verified booking code purchases'
  );

  const airtimeSrc = readSrc('src/components/AirtimeSection.tsx');
  assert.ok(
    airtimeSrc.includes('if (vRes.ok && vData.success && vData.verified !== false)') &&
      airtimeSrc.includes('notifyPostPurchasePaymentVerified(verifiedRef || generatedRef)'),
    'AirtimeSection triggers prompt only after backend /api/verify-payment succeeds'
  );

  // 4. Verify Paystack checkout initiators & server backend were NOT altered with WhatsApp logic
  for (const untouched of ['server.ts', 'src/lib/paystack.ts', 'src/components/CheckoutForm.tsx', 'firestore.rules']) {
    const uSrc = readSrc(untouched);
    assert.equal(
      uSrc.includes('postPurchaseWhatsApp') || uSrc.includes('notifyPostPurchasePaymentVerified'),
      false,
      `${untouched} must remain untouched by post-purchase WhatsApp prompt`
    );
  }
}

runMockWindowTests();
runSourceAuditTests();
console.log('✅ All 10 post-purchase WhatsApp channel & mobile modal checks passed.');
