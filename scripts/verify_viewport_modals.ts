import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  acquireBodyScrollLock,
  getActiveModalLockCount,
  resetModalLockStateForTests,
} from '../src/lib/modalLock';

const ROOT = process.cwd();

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function testScrollLockLifecycle() {
  resetModalLockStateForTests();

  const htmlStyle: Record<string, string> = {
    overflow: '',
    overflowX: '',
    overflowY: '',
    overscrollBehavior: '',
    scrollBehavior: 'smooth',
  };
  const bodyStyle: Record<string, string> = {
    position: '',
    top: '',
    left: '',
    right: '',
    width: '',
    overflow: '',
    overflowX: '',
    overflowY: '',
    paddingRight: '0px',
    overscrollBehavior: '',
    boxSizing: '',
  };

  let currentScrollX = 0;
  let currentScrollY = 1850;
  const scrollToCalls: Array<{ x: number; y: number; behaviorWhenCalled: string }> = [];

  (globalThis as any).document = {
    documentElement: {
      style: htmlStyle,
      clientWidth: 390,
      scrollLeft: 0,
      scrollTop: 1850,
    },
    body: {
      style: bodyStyle,
    },
  };

  (globalThis as any).window = {
    innerWidth: 390,
    get scrollX() {
      return currentScrollX;
    },
    get scrollY() {
      return currentScrollY;
    },
    get pageXOffset() {
      return currentScrollX;
    },
    get pageYOffset() {
      return currentScrollY;
    },
    getComputedStyle: () => ({ paddingRight: '0px' }),
    scrollTo: (x: number, y: number) => {
      scrollToCalls.push({ x, y, behaviorWhenCalled: htmlStyle.scrollBehavior });
      currentScrollX = x;
      currentScrollY = y;
    },
  };

  // Test 1 & 2: Scroll far down (y=1850) -> lock background without moving page
  const releaseFirst = acquireBodyScrollLock();
  assert.equal(getActiveModalLockCount(), 1);
  assert.equal(htmlStyle.overflow, 'hidden');
  assert.equal(htmlStyle.overscrollBehavior, 'none');
  assert.equal(bodyStyle.position, 'fixed');
  assert.equal(bodyStyle.top, '-1850px');
  assert.equal(bodyStyle.width, '100%');
  assert.equal(bodyStyle.overflow, 'hidden');

  // Test 3: Stacked modal (e.g. Revealed Code Dialog + PostPurchaseWhatsAppModal)
  currentScrollY = 0; // browser resets scrollY visually while body is fixed
  const releaseSecond = acquireBodyScrollLock();
  assert.equal(getActiveModalLockCount(), 2);

  // Closing top modal keeps underlying modal scroll lock active
  releaseSecond();
  assert.equal(getActiveModalLockCount(), 1);
  assert.equal(bodyStyle.position, 'fixed');
  assert.equal(bodyStyle.top, '-1850px');

  // Calling releaseSecond again is idempotent and does not corrupt lockCount
  releaseSecond();
  assert.equal(getActiveModalLockCount(), 1);

  // Closing last modal restores original styles & exact scrollY=1850 with instant scrollBehavior
  releaseFirst();
  assert.equal(getActiveModalLockCount(), 0);
  assert.equal(bodyStyle.position, '');
  assert.equal(bodyStyle.top, '');
  assert.equal(bodyStyle.overflow, '');
  assert.equal(htmlStyle.overflow, '');
  assert.equal(htmlStyle.scrollBehavior, 'smooth');
  assert.equal(scrollToCalls.length, 1);
  assert.deepEqual(scrollToCalls[0], { x: 0, y: 1850, behaviorWhenCalled: 'auto' });
  assert.equal(currentScrollY, 1850);

  // Test bottom-of-page scroll restoration with desktop scrollbar compensation
  (globalThis as any).window.innerWidth = 1440;
  (globalThis as any).document.documentElement.clientWidth = 1425; // 15px scrollbar
  currentScrollY = 4120;
  const releaseBottom = acquireBodyScrollLock();
  assert.equal(bodyStyle.paddingRight, '15px');
  assert.equal(bodyStyle.top, '-4120px');
  releaseBottom();
  assert.equal(bodyStyle.paddingRight, '0px');
  assert.equal(currentScrollY, 4120);

  delete (globalThis as any).window;
  delete (globalThis as any).document;
}

function testCssContainingBlockFix() {
  const indexHtml = readSrc('index.html');
  assert.ok(
    indexHtml.includes('viewport-fit=cover'),
    'index.html viewport meta must include viewport-fit=cover for iOS safe-area insets'
  );

  const css = readSrc('src/index.css');
  const rootBlockMatch = css.match(/#root\s*\{[^}]*\}/);
  assert.ok(rootBlockMatch, '#root rule must exist in src/index.css');
  assert.equal(
    rootBlockMatch[0].includes('filter:'),
    false,
    '#root must NOT have filter CSS rule (filter creates a containing block that traps fixed descendants)'
  );
  assert.ok(
    css.includes('#root main') && css.includes('#root footer'),
    'Theme filter variable must be scoped strictly to main and footer content'
  );

  const useThemeSrc = readSrc('src/hooks/useTheme.ts');
  assert.ok(
    useThemeSrc.includes("isDefaultFilter ? 'none'") &&
      useThemeSrc.includes("root.style.filter = 'none'") &&
      useThemeSrc.includes("document.body.style.filter = 'none'"),
    'useTheme must set --royal-filter to none at defaults and never apply filter directly on root/body'
  );
}

function testWebsiteWideModalsAndDialogs() {
  const viewportModalSrc = readSrc('src/components/ViewportModal.tsx');
  assert.ok(viewportModalSrc.includes('createPortal(modalNode, document.body)'));
  assert.ok(viewportModalSrc.includes('useViewportScrollLock(isOpen)'));
  assert.ok(viewportModalSrc.includes('fixed inset-0'));
  assert.ok(viewportModalSrc.includes('100dvh'));
  assert.ok(viewportModalSrc.includes('safe-area-inset-top') && viewportModalSrc.includes('safe-area-inset-bottom'));
  assert.ok(viewportModalSrc.includes('overflow-y-auto overflow-x-hidden overscroll-contain'));

  const shadcnDialogSrc = readSrc('components/ui/dialog.tsx');
  assert.ok(shadcnDialogSrc.includes('useViewportScrollLock'));
  assert.ok(shadcnDialogSrc.includes('fixed inset-0'));
  assert.ok(shadcnDialogSrc.includes('100dvh'));
  assert.ok(shadcnDialogSrc.includes('safe-area-inset-top') && shadcnDialogSrc.includes('safe-area-inset-bottom'));
  assert.equal(
    shadcnDialogSrc.includes('-translate-y-1/2'),
    false,
    'DialogContent must center via viewport flex container rather than top-1/2 -translate-y-1/2'
  );

  // Every custom modal & announcement component must use ViewportModal (portaled + scroll-locked)
  const viewportModalConsumers = [
    'src/components/ReferralPromoModal.tsx',
    'src/components/WhatsAppChannelAdModal.tsx',
    'src/components/AppDownloadModal.tsx',
    'src/components/PostPurchaseWhatsAppModal.tsx',
    'src/components/GetFreeDataWidget.tsx',
    'src/components/FreeDataFloatingWidget.tsx',
    'src/components/ResultCheckerSection.tsx',
  ];
  for (const file of viewportModalConsumers) {
    const src = readSrc(file);
    assert.ok(src.includes('<ViewportModal'), `${file} must render via shared <ViewportModal>`);
  }

  // Drawers and floating overlays must portal into document.body
  const portaledDrawersAndPills = [
    'src/components/Navbar.tsx',
    'src/components/ThemeCustomizer.tsx',
    'src/components/WhatsAppChannelButton.tsx',
    'src/components/FreeDataFloatingWidget.tsx',
  ];
  for (const file of portaledDrawersAndPills) {
    const src = readSrc(file);
    assert.ok(src.includes('createPortal('), `${file} must portal fixed drawer/overlay into document.body`);
  }

  // GetFreeDataWidget intentionally removed its floating promo pill so it never overlaps checkout
  const freeDataWidgetSrc = readSrc('src/components/GetFreeDataWidget.tsx');
  assert.equal(freeDataWidgetSrc.includes('DAILY PROMO'), false, 'GetFreeDataWidget must not render the floating DAILY PROMO pill');
  assert.equal(freeDataWidgetSrc.includes('fixed bottom-28'), false, 'GetFreeDataWidget must not render a fixed floating button');

  // All DialogContent consumers must not override dynamic 100dvh cap with legacy vh values
  const dialogConsumers = [
    'src/components/CheckoutForm.tsx',
    'src/components/AuthModal.tsx',
    'src/components/SupportModal.tsx',
    'src/components/PolicyModal.tsx',
    'src/components/BookingCodesSection.tsx',
    'src/components/EFootballOrderModal.tsx',
    'src/components/KonamiIdGuideModal.tsx',
  ];
  for (const file of dialogConsumers) {
    const src = readSrc(file);
    assert.equal(
      /max-h-\[\d+vh\]/.test(src),
      false,
      `${file} must not hardcode legacy max-h-[...vh] overriding DialogContent dynamic viewport cap`
    );
  }
}

testScrollLockLifecycle();
testCssContainingBlockFix();
testWebsiteWideModalsAndDialogs();
console.log('✅ All website-wide viewport modal, portal, scroll lock, and safe-area checks passed.');
