import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { SEO_CONFIG, buildRobotsTxt, canonicalizeUrl, getSeoSiteUrl } from '../src/lib/seoConfig';
import {
  SEO_PAGES,
  getSeoPageData,
  resolveSeoRedirect,
  getAllStaticSeoPaths,
  getAllSitemapSeoPaths,
} from '../src/data/seoPages';
import { BLOG_POSTS, getBlogPostBySlug, getBlogPostUrl } from '../src/data/blogPosts';
import {
  renderSeoHtml,
  renderBlogIndexHtml,
  renderBlogArticleHtml,
  renderNotFoundHtml,
  buildDynamicSitemapXml,
} from '../src/lib/serverSeoHtml';

const indexTemplate = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');

let passed = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`FAIL: ${name} -> ${err?.message || err}`);
    process.exitCode = 1;
  }
}

// 1. Centralized SEO config & future-domain migration support
check('Centralized site URL defaults to https://kingjdeals.site', () => {
  assert.strictEqual(getSeoSiteUrl(), 'https://kingjdeals.site');
  assert.strictEqual(canonicalizeUrl('/'), 'https://kingjdeals.site/');
  assert.strictEqual(canonicalizeUrl('/mtn-data-bundles'), 'https://kingjdeals.site/mtn-data-bundles');
  assert.strictEqual(SEO_CONFIG.whatsappChannelUrl, 'https://whatsapp.com/channel/0029Vb807HG6mYPM5A6jPL1j');
});

// 2. Homepage exact metadata, single H1, compact storefront (NO SEO clutter), and 4-column footer
check('Homepage title, meta description, canonical, and single H1 match requirements with compact body and 4-column footer', () => {
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'App.tsx'), 'utf8');
  assert.ok(!appSrc.includes('HomeSeoContent'), 'App.tsx must not import or render HomeSeoContent');

  const html = renderSeoHtml(indexTemplate, SEO_PAGES['home']);
  assert.ok(html.includes('<title>Cheap Data Bundles in Ghana | MTN, Telecel &amp; AT | DataGhanaNow</title>'));
  assert.ok(
    html.includes(
      '<meta name="description" content="Buy affordable MTN, Telecel and AT data bundles online in Ghana with DataGhanaNow. Purchase mobile data using Mobile Money without registration." />'
    )
  );
  assert.ok(html.includes('<link rel="canonical" href="https://kingjdeals.site/" />'));
  const h1Matches = html.match(/<h1[^>]*>.*?<\/h1>/gis) || [];
  assert.strictEqual(h1Matches.length, 1, `Expected 1 H1, got ${h1Matches.length}`);
  assert.ok(h1Matches[0].includes('Cheap Data Bundles in Ghana'));

  // Removed sections MUST NOT appear in homepage SSR HTML
  const removedHomepagePhrases = [
    'Why Choose DataGhanaNow',
    'How to Buy Data Bundles Online',
    'Before You Place an Order',
    'Frequently Asked Questions',
    'Become a Data Agent in Ghana',
    'Helpful Guides &amp; Tutorials',
    'Explore Ghana Data Bundles',
    'Price Comparison List',
    'Related Services &amp; Guides',
    'MTN, Telecel &amp; AT Non-Expiry Data Bundles in Ghana',
  ];
  for (const phrase of removedHomepagePhrases) {
    assert.ok(!html.includes(phrase), `Removed section leaked into homepage SSR HTML: ${phrase}`);
  }
  assert.ok(!html.includes('"@type":"FAQPage"'), 'Homepage should not emit FAQPage JSON-LD without visible FAQs');

  // 4-column footer links & WhatsApp channel MUST remain
  assert.ok(html.includes('Join Our WhatsApp Channel'));
  assert.ok(html.includes('https://whatsapp.com/channel/0029Vb807HG6mYPM5A6jPL1j'));
  assert.ok(html.includes('href="/?network=mtn#bundle-tabs"') && html.includes('>MTN UP2U<'));
  assert.ok(html.includes('href="/?network=airteltigo#bundle-tabs"') && html.includes('>AirtelTigo iShare<'));
  assert.ok(html.includes('href="/?network=telecel#bundle-tabs"') && html.includes('>Telecel Bundle<'));
  assert.ok(!html.includes('/mtn-data-prices'));
  assert.ok(!html.includes('/telecel-data-prices'));
  assert.ok(!html.includes('/at-data-prices'));
  assert.ok(!html.includes('/non-expiry-data-bundles'));
  assert.ok(!html.includes('/buy-data-with-momo'));
  assert.ok(html.includes('/blog'));
  assert.ok(html.includes('/tutorials'));
  assert.ok(html.includes('/faqs'));
});

// 2b. Dedicated SEO pages retain full tables, guides, FAQs, and agent info
check('Dedicated SEO pages retain full pricing tables, FAQs, guides, and reseller content', () => {
  const pricesHtml = renderSeoHtml(indexTemplate, getSeoPageData('/data-bundle-prices')!);
  assert.ok(pricesHtml.includes('Price Comparison List'));
  assert.ok(pricesHtml.includes('MTN Ghana Data Bundles'));
  assert.ok(pricesHtml.includes('Telecel Ghana Data Bundles'));
  assert.ok(pricesHtml.includes('AT (AirtelTigo) Ghana Data Bundles'));

  const faqsHtml = renderSeoHtml(indexTemplate, getSeoPageData('/faqs')!);
  assert.ok(faqsHtml.includes('Frequently Asked Questions'));
  assert.ok(faqsHtml.includes('"@type":"FAQPage"'));

  const resellerHtml = renderSeoHtml(indexTemplate, getSeoPageData('/data-reseller-ghana')!);
  assert.ok(resellerHtml.includes('Become a Data Reseller in Ghana'));
  assert.ok(resellerHtml.includes('Agent Store'));
});

// 3. Unique titles & descriptions across all static SEO pages
check('All static SEO pages have unique titles, descriptions, and canonicals', () => {
  const paths = getAllStaticSeoPaths();
  assert.ok(paths.length >= 29, `Expected >=29 static SEO pages, got ${paths.length}`);
  const titles = new Set<string>();
  const descs = new Set<string>();
  const canonicals = new Set<string>();
  for (const p of paths) {
    const data = getSeoPageData(p);
    assert.ok(data, `Missing data for ${p}`);
    assert.ok(!titles.has(data!.metaTitle), `Duplicate title on ${p}: ${data!.metaTitle}`);
    assert.ok(!descs.has(data!.metaDescription), `Duplicate description on ${p}`);
    assert.ok(!canonicals.has(data!.canonicalUrl), `Duplicate canonical on ${p}`);
    titles.add(data!.metaTitle);
    descs.add(data!.metaDescription);
    canonicals.add(data!.canonicalUrl);
  }
});

// 4. Individual bundle SEO pages + Product/Offer schema (zero fake ratings!)
check('Active individual bundle pages render Product + Offer schema with real GHS pricing', () => {
  for (const p of ['/mtn-data-bundles/1gb', '/mtn-data-bundles/10gb', '/mtn-data-bundles/100gb', '/telecel-data-bundles/10gb', '/airteltigo-data-bundles/1gb']) {
    const data = getSeoPageData(p);
    assert.ok(data && data.bundleOffer, `Bundle page missing offer metadata: ${p}`);
    const html = renderSeoHtml(indexTemplate, data!);
    assert.ok(html.includes('"@type":"Product"'), `Missing Product schema on ${p}`);
    assert.ok(html.includes('"priceCurrency":"GHS"'), `Missing GHS currency on ${p}`);
    assert.ok(!html.includes('aggregateRating'), `Must NOT include fake aggregateRating on ${p}`);
    assert.ok(!html.includes('"Review"'), `Must NOT include fake reviews on ${p}`);
    assert.ok(html.includes(`<link rel="canonical" href="https://kingjdeals.site${p}" />`));
  }
});

// 5. Duplicate alias 301 redirects
check('Alias redirects prevent duplicate URLs', () => {
  assert.strictEqual(resolveSeoRedirect('/at-data-bundles'), '/airteltigo-data-bundles');
  assert.strictEqual(resolveSeoRedirect('/at-data-bundles/5gb'), '/airteltigo-data-bundles/5gb');
  assert.strictEqual(resolveSeoRedirect('/result-checkers'), '/results-checker');
  assert.strictEqual(resolveSeoRedirect('/mtn-data-bundles'), null);
});

// 6. All 20 blog posts exist, are unique, and render valid Article JSON-LD
check('All 20 original blog articles have unique metadata and valid Article SSR HTML', () => {
  assert.strictEqual(BLOG_POSTS.length, 20, `Expected 20 blog posts, got ${BLOG_POSTS.length}`);
  const slugs = new Set<string>();
  const titles = new Set<string>();
  for (const post of BLOG_POSTS) {
    assert.ok(!slugs.has(post.slug), `Duplicate slug: ${post.slug}`);
    assert.ok(!titles.has(post.metaTitle), `Duplicate blog title: ${post.metaTitle}`);
    slugs.add(post.slug);
    titles.add(post.metaTitle);
    const found = getBlogPostBySlug(post.slug);
    assert.ok(found);
    const html = renderBlogArticleHtml(indexTemplate, post);
    assert.ok(html.includes('"@type":"Article"'));
    assert.ok(html.includes('"@type":"BreadcrumbList"'));
    assert.ok(html.includes(getBlogPostUrl(post.slug)));
    assert.ok(html.includes('Join Our WhatsApp Channel'));
  }
  const indexHtml = renderBlogIndexHtml(indexTemplate, 'blog');
  assert.ok(indexHtml.includes('DataGhanaNow Blog &amp; Guides') || indexHtml.includes('DataGhanaNow Blog & Guides'));
  const tutHtml = renderBlogIndexHtml(indexTemplate, 'tutorials');
  assert.ok(tutHtml.includes('Data &amp; Payment Tutorials') || tutHtml.includes('Data & Payment Tutorials'));
});

// 7. 404 SSR page includes noindex and helpful nav
check('Nonexistent route renders genuine 404 HTML with noindex, follow', () => {
  const html = renderNotFoundHtml(indexTemplate, '/does-not-exist-xyz');
  assert.ok(html.includes('content="noindex, follow"'));
  assert.ok(html.includes('/does-not-exist-xyz'));
  assert.ok(html.includes('Go to Homepage'));
  assert.ok(html.includes('Join Our WhatsApp Channel'));
});

// 8. Dynamic robots.txt excludes private/admin/API/callback paths
check('robots.txt excludes private, admin, API, auth, store, and callback routes', () => {
  const robots = buildRobotsTxt();
  for (const disallowed of ['/admin', '/api/', '/store/', '/orders', '/auth', '/login', '/callback', '/payment/']) {
    assert.ok(robots.includes(`Disallow: ${disallowed}`), `Missing Disallow: ${disallowed}`);
  }
  assert.ok(robots.includes('Sitemap: https://kingjdeals.site/sitemap.xml'));
});

// 9. Dynamic XML sitemap valid, deduplicated, zero private routes
check('Dynamic XML sitemap contains all SEO, bundle, and blog URLs with zero private paths', () => {
  const xml = buildDynamicSitemapXml();
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(xml.includes('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'));
  const locs = Array.from(xml.matchAll(/<loc>(.*?)<\/loc>/g)).map((m) => m[1]);
  assert.strictEqual(new Set(locs).size, locs.length, 'Sitemap contains duplicate <loc> entries');
  assert.ok(locs.length >= getAllSitemapSeoPaths().length + BLOG_POSTS.length);
  for (const loc of locs) {
    assert.ok(loc.startsWith('https://kingjdeals.site/'), `Unexpected origin in sitemap: ${loc}`);
    for (const forbidden of ['/admin', '/api/', '/store/', '/orders', '/auth', '/login', '/callback']) {
      assert.ok(!loc.includes(forbidden), `Forbidden path leaked into sitemap: ${loc}`);
    }
  }
  assert.ok(locs.includes('https://kingjdeals.site/blog'));
  assert.ok(locs.includes('https://kingjdeals.site/tutorials'));
  assert.ok(locs.includes('https://kingjdeals.site/data-bundle-prices'));
  assert.ok(locs.includes('https://kingjdeals.site/mtn-data-bundles/10gb'));
});

// 10. Static fallback sitemap synced with dynamic XML
const publicSitemapPath = path.join(process.cwd(), 'public', 'sitemap.xml');
fs.writeFileSync(publicSitemapPath, buildDynamicSitemapXml(), 'utf8');
check('public/sitemap.xml fallback refreshed from dynamic builder', () => {
  const saved = fs.readFileSync(publicSitemapPath, 'utf8');
  assert.ok(saved.includes('https://kingjdeals.site/blog'));
  assert.ok(saved.includes('https://kingjdeals.site/data-bundle-prices'));
});

console.log(`\nSEO verification complete: ${passed} checks passed.`);
