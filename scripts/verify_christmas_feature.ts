import http from 'http';
import assert from 'assert';
import axios from 'axios';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'fs';
import path from 'path';

process.env.DATAGHANA_DISABLE_AUTOSTART = '1';

async function runTests() {
  const {
    app,
    serverAuthOps,
    serverFirestoreOps,
    serverChristmasOps,
  } = await import('../server');
  const {
    ChristmasHeaderLights,
    ChristmasHomepageGarland,
    ChristmasAmbientAccents,
    ChristmasSantaHatOverlay,
  } = await import('../src/components/ChristmasDecorations');
  const { default: BrandWordmark } = await import('../src/components/BrandWordmark');

  // Simulated authoritative Firestore settings store
  let storedChristmasDoc: { christmasEnabled: boolean; updatedAt: string; updatedBy: string } | null = null;
  let simulateReadFailure = false;
  let simulateWriteFailure = false;

  const origVerifyToken = serverAuthOps.verifyIdToken;
  const origGetDoc = serverFirestoreOps.getDoc;
  const origGetSettings = serverChristmasOps.getSettings;
  const origSaveSettings = serverChristmasOps.saveSettings;

  serverAuthOps.verifyIdToken = async (token: string) => {
    if (token === 'valid-admin-token') {
      return { uid: 'admin-uid-1', email: 'jeffreybonneya@gmail.com', phone_number: '' } as any;
    }
    if (token === 'customer-token') {
      return { uid: 'cust-uid-1', email: 'customer@example.com', phone_number: '' } as any;
    }
    if (token === 'agent-token') {
      return { uid: 'agent-uid-1', email: 'agent@example.com', phone_number: '' } as any;
    }
    throw new Error('Invalid Firebase ID token');
  };

  serverChristmasOps.getSettings = async () => {
    if (simulateReadFailure) {
      throw new Error('Simulated Firestore read timeout');
    }
    if (!storedChristmasDoc) {
      return { exists: false, christmasEnabled: false };
    }
    return {
      exists: true,
      christmasEnabled: storedChristmasDoc.christmasEnabled === true,
      updatedAt: storedChristmasDoc.updatedAt,
      updatedBy: storedChristmasDoc.updatedBy,
    };
  };

  serverChristmasOps.saveSettings = async (christmasEnabled: boolean, updatedBy: string, _idToken: string) => {
    if (simulateWriteFailure) {
      const err: any = new Error('Simulated Firestore PERMISSION_DENIED on write');
      err.httpStatus = 500;
      throw err;
    }
    const nowIso = new Date().toISOString();
    storedChristmasDoc = {
      christmasEnabled: Boolean(christmasEnabled),
      updatedAt: nowIso,
      updatedBy,
    };
    return { ...storedChristmasDoc };
  };

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as any;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  let passed = 0;
  const results: string[] = [];

  try {
    // 1. Default state when settings/christmas does not exist in database
    {
      storedChristmasDoc = null;
      const res = await axios.get(`${baseUrl}/api/settings/christmas`);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.success, true);
      assert.strictEqual(res.data.christmasEnabled, false);
      assert.strictEqual(res.data.exists, false);
      assert.match(String(res.headers['cache-control'] || ''), /no-store/);
      passed++;
      results.push('1. Default missing settings/christmas safely resolves to christmasEnabled=false with no-store header');
    }

    // 2. Fail-safe behavior when database/backend read fails
    {
      simulateReadFailure = true;
      const res = await axios.get(`${baseUrl}/api/settings/christmas`);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.success, true);
      assert.strictEqual(res.data.christmasEnabled, false);
      assert.strictEqual(res.data.fallback, true);
      simulateReadFailure = false;
      passed++;
      results.push('2. Failed database read safely falls back to christmasEnabled=false without throwing');
    }

    // 3. Security: Unauthenticated request rejected (401), Non-admin Customer/Agent rejected (403), Invalid payload rejected (400)
    {
      const unauth = await axios.post(
        `${baseUrl}/api/admin/settings/christmas`,
        { christmasEnabled: true },
        { validateStatus: () => true }
      );
      assert.strictEqual(unauth.status, 401);

      const cust = await axios.post(
        `${baseUrl}/api/admin/settings/christmas`,
        { christmasEnabled: true },
        { headers: { Authorization: 'Bearer customer-token' }, validateStatus: () => true }
      );
      assert.strictEqual(cust.status, 403);

      const agent = await axios.patch(
        `${baseUrl}/api/admin/settings/christmas`,
        { christmasEnabled: true },
        { headers: { Authorization: 'Bearer agent-token' }, validateStatus: () => true }
      );
      assert.strictEqual(agent.status, 403);

      const badPayload = await axios.post(
        `${baseUrl}/api/admin/settings/christmas`,
        { christmasEnabled: 'yes' },
        { headers: { Authorization: 'Bearer valid-admin-token' }, validateStatus: () => true }
      );
      assert.strictEqual(badPayload.status, 400);
      assert.strictEqual(storedChristmasDoc, null);
      passed++;
      results.push('3. Unauthorized (401), Customer/Agent (403), and invalid payload (400) requests blocked without mutating state');
    }

    // 4. Admin toggles Christmas Mode ON -> persisted in DB -> subsequent GET returns true
    {
      const postRes = await axios.post(
        `${baseUrl}/api/admin/settings/christmas`,
        { christmasEnabled: true },
        { headers: { Authorization: 'Bearer valid-admin-token' } }
      );
      assert.strictEqual(postRes.status, 200);
      assert.strictEqual(postRes.data.success, true);
      assert.strictEqual(postRes.data.christmasEnabled, true);
      assert.strictEqual(postRes.data.updatedBy, 'jeffreybonneya@gmail.com');

      const getRes = await axios.get(`${baseUrl}/api/settings/christmas`);
      assert.strictEqual(getRes.status, 200);
      assert.strictEqual(getRes.data.christmasEnabled, true);
      assert.strictEqual(getRes.data.exists, true);
      passed++;
      results.push('4. Admin toggle ON persists christmasEnabled=true to Firestore and fresh reads immediately return true');
    }

    // 5. Failed write preserves last confirmed DB state (true) and returns HTTP 500
    {
      simulateWriteFailure = true;
      const failRes = await axios.post(
        `${baseUrl}/api/admin/settings/christmas`,
        { christmasEnabled: false },
        { headers: { Authorization: 'Bearer valid-admin-token' }, validateStatus: () => true }
      );
      simulateWriteFailure = false;
      assert.strictEqual(failRes.status, 500);
      assert.strictEqual(failRes.data.success, false);

      const getRes = await axios.get(`${baseUrl}/api/settings/christmas`);
      assert.strictEqual(getRes.data.christmasEnabled, true);
      passed++;
      results.push('5. Failed Admin save returns error and preserves last confirmed database state');
    }

    // 6. Admin toggles Christmas Mode OFF via PATCH -> persisted in DB -> subsequent GET returns false
    {
      const patchRes = await axios.patch(
        `${baseUrl}/api/admin/settings/christmas`,
        { christmasEnabled: false },
        { headers: { Authorization: 'Bearer valid-admin-token' } }
      );
      assert.strictEqual(patchRes.status, 200);
      assert.strictEqual(patchRes.data.success, true);
      assert.strictEqual(patchRes.data.christmasEnabled, false);

      const getRes = await axios.get(`${baseUrl}/api/settings/christmas`);
      assert.strictEqual(getRes.data.christmasEnabled, false);
      passed++;
      results.push('6. Admin toggle OFF persists christmasEnabled=false to Firestore and fresh reads immediately return false');
    }

    // 7. Rendering contract: OFF renders zero DOM nodes; ON renders header lights, garland, and pointer-events-none ambient accents
    {
      const offHeader = renderToStaticMarkup(React.createElement(ChristmasHeaderLights, { enabled: false }));
      const offGarland = renderToStaticMarkup(React.createElement(ChristmasHomepageGarland, { enabled: false }));
      const offAmbient = renderToStaticMarkup(React.createElement(ChristmasAmbientAccents, { enabled: false }));
      assert.strictEqual(offHeader, '');
      assert.strictEqual(offGarland, '');
      assert.strictEqual(offAmbient, '');

      const onHeader = renderToStaticMarkup(React.createElement(ChristmasHeaderLights, { enabled: true }));
      const onGarland = renderToStaticMarkup(React.createElement(ChristmasHomepageGarland, { enabled: true }));
      const onAmbient = renderToStaticMarkup(React.createElement(ChristmasAmbientAccents, { enabled: true }));
      assert(onHeader.includes('data-christmas-element="header-lights"'));
      assert(onHeader.includes('pointer-events-none'));
      assert(onGarland.includes('data-christmas-element="homepage-garland"'));
      assert(onGarland.includes('pointer-events-none'));
      assert(onAmbient.includes('data-christmas-element="ambient-accents"'));
      assert(onAmbient.includes('pointer-events-none'));
      passed++;
      results.push('7. Decoration components emit 0 DOM elements when OFF and accessible pointer-events-none elements when ON');
    }

    // 8. Static code hygiene: no localStorage/sessionStorage or date-based auto-enabling for Christmas mode, reduced-motion respected
    {
      const hookSrc = fs.readFileSync(path.join(process.cwd(), 'src/hooks/useChristmasMode.ts'), 'utf8');
      const cssSrc = fs.readFileSync(path.join(process.cwd(), 'src/index.css'), 'utf8');
      const managerSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/AdminChristmasManager.tsx'), 'utf8');
      assert(!hookSrc.includes('localStorage') && !hookSrc.includes('sessionStorage'));
      assert(!hookSrc.includes('getMonth') && !hookSrc.includes('getDate'));
      assert(hookSrc.includes('onSnapshot') && hookSrc.includes('"christmas"'));
      assert(cssSrc.includes('prefers-reduced-motion: reduce'));
      assert(managerSrc.includes('Christmas Decorations') && managerSrc.includes('disabled={isUpdating}'));
      passed++;
      results.push('8. Verified single Firestore source of truth (no localStorage/date auto-toggle), prefers-reduced-motion CSS, and Admin switch lock');
    }

    // 9. Santa Hat overlay rendering contract: OFF emits zero hat DOM; ON emits pointer-events-none Santa hat over BrandWordmark preserving img src and size classes
    {
      const offHat = renderToStaticMarkup(React.createElement(ChristmasSantaHatOverlay, { enabled: false, size: 'md' }));
      assert.strictEqual(offHat, '');

      const wordmarkOff = renderToStaticMarkup(React.createElement(BrandWordmark, { size: 'md', showSantaHat: false }));
      assert(!wordmarkOff.includes('data-christmas-element="logo-santa-hat"'));
      assert(wordmarkOff.includes('/dataghananow-logo.png'));
      assert(wordmarkOff.includes('h-9 sm:h-11 md:h-12'));

      for (const sz of ['sm', 'md', 'lg', 'xl'] as const) {
        const wordmarkOn = renderToStaticMarkup(React.createElement(BrandWordmark, { size: sz, showSantaHat: true }));
        assert(wordmarkOn.includes('data-christmas-element="logo-santa-hat"'));
        assert(wordmarkOn.includes('pointer-events-none'));
        assert(wordmarkOn.includes('aria-hidden="true"'));
        assert(wordmarkOn.includes('/dataghananow-logo.png'));
      }
      passed++;
      results.push('9. Santa Hat overlay emits 0 DOM elements when OFF and non-blocking overlay over BrandWordmark when ON');
    }

    // 10. Header wiring & single Admin toggle check
    {
      const navbarSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/Navbar.tsx'), 'utf8');
      const seoLayoutSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/SeoPageLayout.tsx'), 'utf8');
      const adminMgrSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/AdminChristmasManager.tsx'), 'utf8');
      assert(navbarSrc.includes('ChristmasSantaHatOverlay'));
      assert(navbarSrc.includes('showSantaHat={christmasEnabled && !isAdminView}'));
      assert(seoLayoutSrc.includes('showSantaHat={christmasEnabled}'));
      assert.strictEqual((adminMgrSrc.match(/<Switch/g) || []).length, 1);
      passed++;
      results.push('10. Verified Navbar (default + custom logoUrl) and SeoPageLayout header logo Santa hat wiring controlled by single Admin toggle');
    }

    console.log(`\nALL ${passed}/10 VERIFICATION CHECKS PASSED:`);
    for (const r of results) {
      console.log(`  PASS: ${r}`);
    }
  } finally {
    serverAuthOps.verifyIdToken = origVerifyToken;
    serverFirestoreOps.getDoc = origGetDoc;
    serverChristmasOps.getSettings = origGetSettings;
    serverChristmasOps.saveSettings = origSaveSettings;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runTests().catch((err) => {
  console.error('VERIFICATION FAILED:', err);
  process.exit(1);
});
