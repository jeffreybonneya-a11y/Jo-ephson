import { SeoPageData, getAllSitemapSeoPaths } from '../data/seoPages';
import { BlogPost, getAllPublishedBlogPosts, getBlogPostUrl } from '../data/blogPosts';
import { SeoBundleRow, getNetworkSeoBundles } from './seoPriceTables';
import { toBundleSizeSlug } from '../data/bundleSeoPages';
import {
  SEO_CONFIG,
  canonicalizeUrl,
  escapeHtml,
  escapeJsonLd,
  getSeoSiteUrl,
} from './seoConfig';

function buildServerFooterHtml(): string {
  const year = new Date().getFullYear();
  return `
    <footer style="margin-top: 3.5rem; background: #060B1A; border-top: 1px solid #1e293b; color: #cbd5e1; padding: 3rem 1rem 2rem; font-family: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif;">
      <div style="max-width: 72rem; margin: 0 auto;">
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 2rem; margin-bottom: 2.5rem;">
          <div>
            <a href="/" style="display: inline-block; margin-bottom: 0.75rem; text-decoration: none;">
              <img src="${escapeHtml(SEO_CONFIG.logoPath)}" alt="${escapeHtml(SEO_CONFIG.brandName)}" style="height: 36px; width: auto;" />
            </a>
            <p style="font-size: 0.9rem; font-weight: 800; color: #ffffff; margin: 0 0 0.5rem;">${escapeHtml(SEO_CONFIG.brandName)}</p>
            <p style="font-size: 0.85rem; color: #94a3b8; line-height: 1.55; margin: 0 0 1rem;">${escapeHtml(SEO_CONFIG.brandDescription)}</p>
            <a href="${escapeHtml(SEO_CONFIG.whatsappChannelUrl)}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background: #16A34A; color: #ffffff; font-weight: 700; font-size: 0.825rem; padding: 0.6rem 1rem; border-radius: 0.5rem; text-decoration: none;">Join Our WhatsApp Channel</a>
            <p style="font-size: 0.75rem; color: #94a3b8; margin: 0.5rem 0 0;">${escapeHtml(SEO_CONFIG.whatsappChannelDescription)}</p>
          </div>
          <div>
            <h3 style="color: #fbbf24; font-size: 0.75rem; font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em; margin: 0 0 1rem;">Quick Links</h3>
            <ul style="list-style: none; padding: 0; margin: 0; display: grid; gap: 0.55rem; font-size: 0.875rem;">
              <li><a href="/" style="color: #cbd5e1; text-decoration: none;">Home</a></li>
              <li><a href="/?track=1" style="color: #cbd5e1; text-decoration: none;">Track Order</a></li>
              <li><a href="/data-reseller-ghana" style="color: #cbd5e1; text-decoration: none;">Agent Store</a></li>
              <li><a href="/blog" style="color: #cbd5e1; text-decoration: none;">Blog</a></li>
              <li><a href="/tutorials" style="color: #cbd5e1; text-decoration: none;">Tutorials</a></li>
              <li><a href="/faqs" style="color: #cbd5e1; text-decoration: none;">FAQs</a></li>
              <li><a href="/about" style="color: #cbd5e1; text-decoration: none;">About Us</a></li>
              <li><a href="/contact" style="color: #cbd5e1; text-decoration: none;">Contact Us</a></li>
            </ul>
          </div>
          <div>
            <h3 style="color: #fbbf24; font-size: 0.75rem; font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em; margin: 0 0 1rem;">Data Bundles</h3>
            <ul style="list-style: none; padding: 0; margin: 0; display: grid; gap: 0.55rem; font-size: 0.875rem;">
              <li><a href="/?network=mtn#bundle-tabs" style="color: #cbd5e1; text-decoration: none;">MTN UP2U</a></li>
              <li><a href="/?network=airteltigo#bundle-tabs" style="color: #cbd5e1; text-decoration: none;">AirtelTigo iShare</a></li>
              <li><a href="/?network=telecel#bundle-tabs" style="color: #cbd5e1; text-decoration: none;">Telecel Bundle</a></li>
            </ul>
          </div>
          <div>
            <h3 style="color: #fbbf24; font-size: 0.75rem; font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em; margin: 0 0 1rem;">Contact Us</h3>
            <ul style="list-style: none; padding: 0; margin: 0; display: grid; gap: 0.65rem; font-size: 0.875rem;">
              <li><a href="mailto:${escapeHtml(SEO_CONFIG.contact.email)}" style="color: #cbd5e1; text-decoration: none;">${escapeHtml(SEO_CONFIG.contact.email)}</a></li>
              <li><a href="${escapeHtml(SEO_CONFIG.contact.phoneHref)}" style="color: #cbd5e1; text-decoration: none;">${escapeHtml(SEO_CONFIG.contact.phoneDisplay)}</a></li>
              <li><a href="${escapeHtml(SEO_CONFIG.contact.whatsappUrl)}" target="_blank" rel="noopener noreferrer" style="color: #34d399; text-decoration: none; font-weight: 700;">WhatsApp: ${escapeHtml(SEO_CONFIG.contact.phoneLocal)}</a></li>
              <li style="color: #cbd5e1;">${escapeHtml(SEO_CONFIG.contact.location)}</li>
              <li style="color: #94a3b8; font-size: 0.8rem;">${escapeHtml(SEO_CONFIG.contact.supportHours)}</li>
            </ul>
          </div>
        </div>
        <div style="padding-top: 1.5rem; border-top: 1px solid #1e293b; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 1rem; font-size: 0.78rem; color: #94a3b8;">
          <p style="margin: 0;">&copy; ${year} ${escapeHtml(SEO_CONFIG.brandName)}. All rights reserved.</p>
          <nav aria-label="Legal" style="display: flex; flex-wrap: wrap; gap: 1rem;">
            <a href="/terms" style="color: #94a3b8; text-decoration: none;">Terms and Conditions</a>
            <a href="/privacy" style="color: #94a3b8; text-decoration: none;">Privacy Policy</a>
            <a href="/refund-policy" style="color: #94a3b8; text-decoration: none;">Refund Policy</a>
          </nav>
        </div>
      </div>
    </footer>
  `;
}

function buildServerTableHtml(networkTitle: string, rows: SeoBundleRow[]): string {
  const prefix = (network: SeoBundleRow['network']) =>
    network === 'MTN'
      ? 'mtn-data-bundles'
      : network === 'Telecel'
      ? 'telecel-data-bundles'
      : 'airteltigo-data-bundles';

  return `
    <section style="margin-bottom: 2.5rem;">
      <h2 style="font-size: 1.4rem; font-weight: 800; color: #ffffff; margin-bottom: 0.85rem;">
        ${escapeHtml(networkTitle)} Price Comparison List
      </h2>
      <div style="overflow-x: auto; background: #0D1527; border: 1px solid #1e293b; border-radius: 0.75rem; padding: 0.5rem;">
        <table style="width: 100%; border-collapse: collapse; text-align: left; font-size: 0.875rem; color: #f8fafc;">
          <thead>
            <tr style="border-bottom: 2px solid #1e293b; color: #fbbf24; font-weight: 800;">
              <th scope="col" style="padding: 0.75rem;">Network</th>
              <th scope="col" style="padding: 0.75rem;">Bundle Size</th>
              <th scope="col" style="padding: 0.75rem;">Base Price</th>
              <th scope="col" style="padding: 0.75rem;">Rate / GB</th>
              <th scope="col" style="padding: 0.75rem; text-align: right;">Action</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .map((r) => {
                const bundleHref = `/${prefix(r.network)}/${toBundleSizeSlug(r.dataAmount)}`;
                return `
              <tr style="border-bottom: 1px solid #1e293b;">
                <td style="padding: 0.75rem; font-weight: 700;">${escapeHtml(r.network)}</td>
                <td style="padding: 0.75rem; font-weight: 800;"><a href="${escapeHtml(bundleHref)}" style="color: #fde047; text-decoration: underline;">${escapeHtml(r.dataAmount)}</a></td>
                <td style="padding: 0.75rem; font-weight: 800; color: #34d399;">GH₵ ${r.price.toFixed(2)}</td>
                <td style="padding: 0.75rem; color: #cbd5e1;">${escapeHtml(r.pricePerGb)}</td>
                <td style="padding: 0.75rem; text-align: right;">
                  <a href="${escapeHtml(bundleHref)}" style="display: inline-block; background: #fbbf24; color: #020617; font-weight: 800; padding: 0.35rem 0.75rem; border-radius: 0.5rem; text-decoration: none; font-size: 0.75rem;">View Bundle</a>
                </td>
              </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>
      <p style="font-size: 0.75rem; color: #94a3b8; margin-top: 0.5rem;">
        Listed prices are base retail prices in GH₵. Final checkout totals may include applicable payment charges (such as Moolre or gateway fees) or optional Fast Delivery shown before you pay.
      </p>
    </section>
  `;
}

function applyHeadMeta(
  template: string,
  meta: {
    title: string;
    description: string;
    canonicalUrl: string;
    robots?: string;
    ogType?: string;
    jsonLdBlock?: string;
    rootHtml: string;
  }
): string {
  const safeTitle = escapeHtml(meta.title);
  const safeDesc = escapeHtml(meta.description);
  const safeUrl = escapeHtml(meta.canonicalUrl);
  const safeRobots = escapeHtml(
    meta.robots || 'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1'
  );
  const safeOgType = escapeHtml(meta.ogType || 'website');

  let result = template;
  result = result.replace(/<title>.*?<\/title>/is, `<title>${safeTitle}</title>`);
  result = result.replace(
    /<meta\s+name="description"\s+content=".*?"\s*\/?>/is,
    `<meta name="description" content="${safeDesc}" />`
  );
  result = result.replace(
    /<meta\s+name="robots"\s+content=".*?"\s*\/?>/is,
    `<meta name="robots" content="${safeRobots}" />`
  );
  result = result.replace(
    /<link\s+rel="canonical"\s+href=".*?"\s*\/?>/is,
    `<link rel="canonical" href="${safeUrl}" />`
  );
  result = result.replace(
    /<meta\s+property="og:type"\s+content=".*?"\s*\/?>/is,
    `<meta property="og:type" content="${safeOgType}" />`
  );
  result = result.replace(
    /<meta\s+property="og:title"\s+content=".*?"\s*\/?>/is,
    `<meta property="og:title" content="${safeTitle}" />`
  );
  result = result.replace(
    /<meta\s+property="og:description"\s+content=".*?"\s*\/?>/is,
    `<meta property="og:description" content="${safeDesc}" />`
  );
  result = result.replace(
    /<meta\s+property="og:url"\s+content=".*?"\s*\/?>/is,
    `<meta property="og:url" content="${safeUrl}" />`
  );
  result = result.replace(
    /<meta\s+name="twitter:title"\s+content=".*?"\s*\/?>/is,
    `<meta name="twitter:title" content="${safeTitle}" />`
  );
  result = result.replace(
    /<meta\s+name="twitter:description"\s+content=".*?"\s*\/?>/is,
    `<meta name="twitter:description" content="${safeDesc}" />`
  );
  result = result.replace(
    /<meta\s+name="twitter:url"\s+content=".*?"\s*\/?>/is,
    `<meta name="twitter:url" content="${safeUrl}" />`
  );

  if (meta.jsonLdBlock) {
    result = result.replace('</head>', `${meta.jsonLdBlock}\n</head>`);
  }

  result = result.replace(/<div id="root">.*?<\/div>/s, `<div id="root">${meta.rootHtml}</div>`);
  return result;
}

export function renderSeoHtml(template: string, seo: SeoPageData, liveBundles?: any[]): string {
  const canonicalUrl = canonicalizeUrl(seo.path);

  const breadcrumbSchema = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: canonicalizeUrl('/') },
      ...(seo.categoryPath !== seo.path
        ? [
            {
              '@type': 'ListItem',
              position: 2,
              name: seo.category,
              item: canonicalizeUrl(seo.categoryPath),
            },
            { '@type': 'ListItem', position: 3, name: seo.h1, item: canonicalUrl },
          ]
        : seo.path !== '/'
        ? [{ '@type': 'ListItem', position: 2, name: seo.h1, item: canonicalUrl }]
        : []),
    ],
  };

  const webPageSchema = {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    name: seo.metaTitle,
    description: seo.metaDescription,
    url: canonicalUrl,
    isPartOf: {
      '@id': `${getSeoSiteUrl()}/#website`,
    },
  };

  const faqSchema =
    seo.faqs.length > 0
      ? {
          '@context': 'https://schema.org',
          '@type': 'FAQPage',
          mainEntity: seo.faqs.map((faq) => ({
            '@type': 'Question',
            name: faq.question,
            acceptedAnswer: { '@type': 'Answer', text: faq.answer },
          })),
        }
      : null;

  const productSchema = seo.bundleOffer
    ? {
        '@context': 'https://schema.org',
        '@type': 'Product',
        name: `${seo.bundleOffer.networkLabel} ${seo.bundleOffer.dataAmount} Data Bundle`,
        description: seo.metaDescription,
        sku: seo.bundleOffer.id,
        brand: { '@type': 'Brand', name: seo.bundleOffer.networkLabel },
        offers: {
          '@type': 'Offer',
          url: canonicalUrl,
          priceCurrency: seo.bundleOffer.priceCurrency,
          price: seo.bundleOffer.price.toFixed(2),
          availability: seo.bundleOffer.active
            ? 'https://schema.org/InStock'
            : 'https://schema.org/OutOfStock',
          seller: {
            '@type': 'Organization',
            name: SEO_CONFIG.brandName,
            url: canonicalizeUrl('/'),
          },
        },
      }
    : null;

  const serviceSchema = !productSchema
    ? {
        '@context': 'https://schema.org',
        '@type': 'Service',
        name: seo.h1,
        description: seo.metaDescription,
        provider: {
          '@type': 'Organization',
          name: SEO_CONFIG.brandName,
          url: canonicalizeUrl('/'),
          logo: canonicalizeUrl(SEO_CONFIG.logoPath),
        },
        areaServed: { '@type': 'Country', name: 'Ghana' },
        url: canonicalUrl,
      }
    : null;

  const jsonLdBlock = `
    <script type="application/ld+json">${escapeJsonLd(webPageSchema)}</script>
    <script type="application/ld+json">${escapeJsonLd(breadcrumbSchema)}</script>
    ${faqSchema ? `<script type="application/ld+json">${escapeJsonLd(faqSchema)}</script>` : ''}
    ${productSchema ? `<script type="application/ld+json">${escapeJsonLd(productSchema)}</script>` : ''}
    ${serviceSchema ? `<script type="application/ld+json">${escapeJsonLd(serviceSchema)}</script>` : ''}
  `;

  // Determine live pricing tables to render (dedicated network/pricing pages only — NOT homepage)
  const tableKey =
    seo.path === '/'
      ? undefined
      : seo.priceTableNetwork ||
        (seo.slug === 'mtn-data-bundles'
          ? 'MTN'
          : seo.slug === 'telecel-data-bundles'
          ? 'Telecel'
          : seo.slug === 'airteltigo-data-bundles'
          ? 'AirtelTigo'
          : seo.slug === 'data-bundles'
          ? 'ALL'
          : undefined);

  let tablesHtml = '';
  if (tableKey === 'MTN') {
    tablesHtml = buildServerTableHtml('MTN Ghana Data Bundles', getNetworkSeoBundles('MTN', liveBundles));
  } else if (tableKey === 'Telecel') {
    tablesHtml = buildServerTableHtml('Telecel Ghana Data Bundles', getNetworkSeoBundles('Telecel', liveBundles));
  } else if (tableKey === 'AirtelTigo') {
    tablesHtml = buildServerTableHtml('AT (AirtelTigo) Ghana Data Bundles', getNetworkSeoBundles('AirtelTigo', liveBundles));
  } else if (tableKey === 'ALL') {
    tablesHtml =
      buildServerTableHtml('MTN Ghana Data Bundles', getNetworkSeoBundles('MTN', liveBundles)) +
      buildServerTableHtml('Telecel Ghana Data Bundles', getNetworkSeoBundles('Telecel', liveBundles)) +
      buildServerTableHtml('AT (AirtelTigo) Ghana Data Bundles', getNetworkSeoBundles('AirtelTigo', liveBundles));
  }

  const offerBoxHtml = seo.bundleOffer
    ? `
      <section style="background: #0D1527; border: 1px solid rgba(251,191,36,0.35); border-radius: 1rem; padding: 1.5rem; margin-bottom: 2rem;">
        <p style="font-size: 0.78rem; color: #fbbf24; font-weight: 700; margin: 0 0 0.5rem;">${escapeHtml(seo.bundleOffer.networkLabel)} · Non-Expiry Data</p>
        <p style="font-size: 1.75rem; font-weight: 900; color: #ffffff; margin: 0 0 0.35rem;">${escapeHtml(seo.bundleOffer.dataAmount)} — <span style="color: #34d399;">GH₵${seo.bundleOffer.price.toFixed(2)}</span></p>
        <p style="font-size: 0.85rem; color: #94a3b8; margin: 0 0 1rem;">Rate: ${escapeHtml(seo.bundleOffer.pricePerGb)} · Pay with Mobile Money · No login required</p>
        <a href="/" style="display: inline-block; background: #fbbf24; color: #020617; font-weight: 800; padding: 0.75rem 1.5rem; border-radius: 0.75rem; text-decoration: none; font-size: 0.9rem;">Order ${escapeHtml(seo.bundleOffer.dataAmount)} Now</a>
      </section>`
    : '';

  const isHome = seo.path === '/';

  const rootHtml = isHome
    ? `
    <div style="min-height: 100vh; background-color: #070D1E; color: #f8fafc; font-family: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif; display: flex; flex-direction: column;">
      <main style="max-width: 58rem; margin: 0 auto; padding: 3.5rem 1rem 2rem; text-align: center; flex: 1;">
        <h1 style="font-size: 2.25rem; font-weight: 900; line-height: 1.2; margin: 0 0 0.75rem; color: #ffffff;">${escapeHtml(seo.h1)}</h1>
        <p style="font-size: 1rem; color: #cbd5e1; line-height: 1.6; max-width: 36rem; margin: 0 auto;">${escapeHtml(seo.leadText)}</p>
      </main>
      ${buildServerFooterHtml()}
    </div>
  `
    : `
    <div style="min-height: 100vh; background-color: #070D1E; color: #f8fafc; font-family: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif;">
      <main style="max-width: 58rem; margin: 0 auto; padding: 2rem 1rem;">
        <nav aria-label="Breadcrumb" style="font-size: 0.85rem; color: #94a3b8; margin-bottom: 1.25rem;">
          <a href="/" style="color: #fbbf24; text-decoration: none;">Home</a>
          ${seo.categoryPath !== seo.path ? ` &gt; <a href="${escapeHtml(seo.categoryPath)}" style="color: #fbbf24; text-decoration: none;">${escapeHtml(seo.category)}</a>` : ''}
          &gt; <span>${escapeHtml(seo.h1)}</span>
        </nav>
        <article>
          ${seo.badge ? `<p style="font-size: 0.75rem; font-weight: 800; color: #fbbf24; text-transform: uppercase; letter-spacing: 0.08em; margin: 0 0 0.75rem;">${escapeHtml(seo.badge)}</p>` : ''}
          <h1 style="font-size: 2.25rem; font-weight: 900; line-height: 1.2; margin: 0 0 1rem; color: #ffffff;">${escapeHtml(seo.h1)}</h1>
          <p style="font-size: 1.075rem; color: #cbd5e1; line-height: 1.65; margin: 0 0 1.75rem;">${escapeHtml(seo.leadText)}</p>
          ${offerBoxHtml}
          ${
            seo.overviewParagraphs.length > 0
              ? `<section style="margin-bottom: 2.25rem;">
                  <h2 style="font-size: 1.4rem; font-weight: 800; color: #ffffff; margin: 0 0 0.75rem;">${escapeHtml(seo.overviewHeading)}</h2>
                  ${seo.overviewParagraphs.map((p) => `<p style="font-size: 1rem; color: #cbd5e1; line-height: 1.65; margin: 0 0 0.75rem;">${escapeHtml(p)}</p>`).join('')}
                </section>`
              : ''
          }
          ${tablesHtml}
          ${
            seo.features.length > 0
              ? `<section style="margin-bottom: 2.25rem;">
                  <h2 style="font-size: 1.4rem; font-weight: 800; color: #ffffff; margin: 0 0 0.75rem;">${escapeHtml(seo.featuresHeading)}</h2>
                  <ul style="list-style: none; padding: 0; margin: 0; display: grid; gap: 0.75rem;">
                    ${seo.features
                      .map(
                        (f) => `<li style="background: #0D1527; border: 1px solid #1e293b; padding: 1rem; border-radius: 0.75rem;">
                          <strong style="color: #fbbf24; display: block; margin-bottom: 0.25rem;">${escapeHtml(f.title)}</strong>
                          <span style="color: #cbd5e1; font-size: 0.9rem; line-height: 1.5;">${escapeHtml(f.desc)}</span>
                        </li>`
                      )
                      .join('')}
                  </ul>
                </section>`
              : ''
          }
          ${
            seo.howItWorksSteps.length > 0
              ? `<section style="margin-bottom: 2.25rem;">
                  <h2 style="font-size: 1.4rem; font-weight: 800; color: #ffffff; margin: 0 0 0.75rem;">${escapeHtml(seo.howItWorksHeading)}</h2>
                  <ol style="padding-left: 1.25rem; color: #cbd5e1; line-height: 1.7;">
                    ${seo.howItWorksSteps.map((s) => `<li style="margin-bottom: 0.6rem;"><strong style="color: #ffffff;">${escapeHtml(s.title)}:</strong> ${escapeHtml(s.desc)}</li>`).join('')}
                  </ol>
                </section>`
              : ''
          }
          ${
            seo.faqs.length > 0
              ? `<section style="margin-bottom: 2.25rem;">
                  <h2 style="font-size: 1.4rem; font-weight: 800; color: #ffffff; margin: 0 0 0.75rem;">Frequently Asked Questions</h2>
                  <dl style="display: grid; gap: 0.75rem;">
                    ${seo.faqs
                      .map(
                        (faq) => `<div style="background: #0D1527; border: 1px solid #1e293b; padding: 1rem; border-radius: 0.75rem;">
                          <dt style="font-weight: 800; color: #ffffff; margin-bottom: 0.35rem;">${escapeHtml(faq.question)}</dt>
                          <dd style="color: #cbd5e1; font-size: 0.9rem; line-height: 1.6; margin: 0;">${escapeHtml(faq.answer)}</dd>
                        </div>`
                      )
                      .join('')}
                  </dl>
                </section>`
              : ''
          }
          ${
            seo.relatedLinks.length > 0
              ? `<section style="margin-bottom: 1.5rem;">
                  <h2 style="font-size: 1.4rem; font-weight: 800; color: #ffffff; margin: 0 0 0.75rem;">Related Services &amp; Guides</h2>
                  <ul style="list-style: none; padding: 0; margin: 0; display: grid; gap: 0.6rem;">
                    ${seo.relatedLinks
                      .map(
                        (l) => `<li>
                          <a href="${escapeHtml(l.href)}" style="color: #fbbf24; font-weight: 700; text-decoration: underline;">${escapeHtml(l.label)}</a>
                          <span style="color: #94a3b8; font-size: 0.875rem; margin-left: 0.5rem;">- ${escapeHtml(l.description)}</span>
                        </li>`
                      )
                      .join('')}
                  </ul>
                </section>`
              : ''
          }
        </article>
      </main>
      ${buildServerFooterHtml()}
    </div>
  `;

  return applyHeadMeta(template, {
    title: seo.metaTitle,
    description: seo.metaDescription,
    canonicalUrl,
    jsonLdBlock,
    rootHtml,
  });
}

export function renderBlogIndexHtml(template: string, mode: 'blog' | 'tutorials' = 'blog'): string {
  const isTutorials = mode === 'tutorials';
  const path = isTutorials ? '/tutorials' : '/blog';
  const canonicalUrl = canonicalizeUrl(path);
  const title = isTutorials
    ? `Data & Mobile Money Tutorials | ${SEO_CONFIG.brandName}`
    : `Blog & Data Guides for Ghana | ${SEO_CONFIG.brandName}`;
  const description = isTutorials
    ? 'Step-by-step Ghana tutorials on checking MTN, Telecel, and AT data balances, buying data with Mobile Money, tracking orders, and ordering without login.'
    : 'Original mobile data guides, MTN/Telecel/AT price comparisons, Mobile Money tutorials, WAEC checker help, and reseller tips for Ghana.';
  const posts = isTutorials
    ? getAllPublishedBlogPosts().filter((p) => p.category === 'tutorial')
    : getAllPublishedBlogPosts();

  const breadcrumbSchema = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: canonicalizeUrl('/') },
      { '@type': 'ListItem', position: 2, name: isTutorials ? 'Tutorials' : 'Blog', item: canonicalUrl },
    ],
  };

  const jsonLdBlock = `<script type="application/ld+json">${escapeJsonLd(breadcrumbSchema)}</script>`;

  const rootHtml = `
    <div style="min-height: 100vh; background-color: #070D1E; color: #f8fafc; font-family: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif;">
      <main style="max-width: 64rem; margin: 0 auto; padding: 2rem 1rem;">
        <nav aria-label="Breadcrumb" style="font-size: 0.85rem; color: #94a3b8; margin-bottom: 1.25rem;">
          <a href="/" style="color: #fbbf24; text-decoration: none;">Home</a> &gt; <span>${isTutorials ? 'Tutorials' : 'Blog'}</span>
        </nav>
        <h1 style="font-size: 2.25rem; font-weight: 900; margin: 0 0 0.75rem; color: #ffffff;">${isTutorials ? 'Data & Payment Tutorials' : 'DataGhanaNow Blog & Guides'}</h1>
        <p style="font-size: 1.05rem; color: #cbd5e1; line-height: 1.6; margin: 0 0 2rem; max-width: 42rem;">${escapeHtml(description)}</p>
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 1rem;">
          ${posts
            .map(
              (p) => `<article style="background: #0D1527; border: 1px solid #1e293b; border-radius: 0.85rem; padding: 1.25rem;">
                <p style="font-size: 0.75rem; color: #fbbf24; font-weight: 700; margin: 0 0 0.5rem;">${escapeHtml(p.categoryLabel)} · ${p.readMinutes} min read</p>
                <h2 style="font-size: 1.1rem; font-weight: 800; margin: 0 0 0.5rem;"><a href="/blog/${escapeHtml(p.slug)}" style="color: #ffffff; text-decoration: none;">${escapeHtml(p.title)}</a></h2>
                <p style="font-size: 0.875rem; color: #94a3b8; line-height: 1.5; margin: 0 0 0.75rem;">${escapeHtml(p.excerpt)}</p>
                <a href="/blog/${escapeHtml(p.slug)}" style="font-size: 0.8rem; color: #fbbf24; font-weight: 700; text-decoration: none;">Read Guide →</a>
              </article>`
            )
            .join('')}
        </div>
      </main>
      ${buildServerFooterHtml()}
    </div>
  `;

  return applyHeadMeta(template, {
    title,
    description,
    canonicalUrl,
    jsonLdBlock,
    rootHtml,
  });
}

export function renderBlogArticleHtml(template: string, post: BlogPost): string {
  const canonicalUrl = getBlogPostUrl(post.slug);

  const breadcrumbSchema = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: canonicalizeUrl('/') },
      { '@type': 'ListItem', position: 2, name: 'Blog', item: canonicalizeUrl('/blog') },
      { '@type': 'ListItem', position: 3, name: post.title, item: canonicalUrl },
    ],
  };

  const articleSchema = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: post.title,
    description: post.metaDescription,
    datePublished: post.publishedAt,
    dateModified: post.updatedAt,
    mainEntityOfPage: { '@type': 'WebPage', '@id': canonicalUrl },
    author: { '@type': 'Organization', name: post.author },
    publisher: {
      '@type': 'Organization',
      name: SEO_CONFIG.brandName,
      url: canonicalizeUrl('/'),
      logo: { '@type': 'ImageObject', url: canonicalizeUrl(SEO_CONFIG.logoPath) },
    },
    image: canonicalizeUrl(SEO_CONFIG.logoPath),
  };

  const faqSchema =
    post.faqs.length > 0
      ? {
          '@context': 'https://schema.org',
          '@type': 'FAQPage',
          mainEntity: post.faqs.map((faq) => ({
            '@type': 'Question',
            name: faq.question,
            acceptedAnswer: { '@type': 'Answer', text: faq.answer },
          })),
        }
      : null;

  const jsonLdBlock = `
    <script type="application/ld+json">${escapeJsonLd(breadcrumbSchema)}</script>
    <script type="application/ld+json">${escapeJsonLd(articleSchema)}</script>
    ${faqSchema ? `<script type="application/ld+json">${escapeJsonLd(faqSchema)}</script>` : ''}
  `;

  const sectionsHtml = post.sections
    .map(
      (sec) => `
      <section style="margin-bottom: 2rem;">
        <h2 style="font-size: 1.45rem; font-weight: 800; color: #ffffff; margin: 0 0 0.75rem;">${escapeHtml(sec.heading)}</h2>
        ${sec.paragraphs.map((p) => `<p style="font-size: 1rem; color: #cbd5e1; line-height: 1.7; margin: 0 0 0.75rem;">${escapeHtml(p)}</p>`).join('')}
        ${sec.bullets?.length ? `<ul style="padding-left: 1.25rem; color: #cbd5e1; line-height: 1.65;">${sec.bullets.map((b) => `<li style="margin-bottom: 0.45rem;">${escapeHtml(b)}</li>`).join('')}</ul>` : ''}
        ${sec.steps?.length ? `<ol style="padding-left: 1.25rem; color: #cbd5e1; line-height: 1.65;">${sec.steps.map((s) => `<li style="margin-bottom: 0.5rem;">${escapeHtml(s)}</li>`).join('')}</ol>` : ''}
        ${sec.tip ? `<p style="background: rgba(251,191,36,0.1); border: 1px solid rgba(251,191,36,0.25); padding: 0.85rem 1rem; border-radius: 0.65rem; font-size: 0.9rem; color: #fef3c7;"><strong>Tip:</strong> ${escapeHtml(sec.tip)}</p>` : ''}
      </section>`
    )
    .join('');

  const rootHtml = `
    <div style="min-height: 100vh; background-color: #070D1E; color: #f8fafc; font-family: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif;">
      <main style="max-width: 48rem; margin: 0 auto; padding: 2rem 1rem;">
        <nav aria-label="Breadcrumb" style="font-size: 0.85rem; color: #94a3b8; margin-bottom: 1.25rem;">
          <a href="/" style="color: #fbbf24; text-decoration: none;">Home</a> &gt; <a href="/blog" style="color: #fbbf24; text-decoration: none;">Blog</a> &gt; <span>${escapeHtml(post.title)}</span>
        </nav>
        <article>
          <p style="font-size: 0.8rem; color: #fbbf24; font-weight: 700; margin: 0 0 0.5rem;">${escapeHtml(post.categoryLabel)} · ${post.readMinutes} min read · Published ${escapeHtml(post.publishedAt)}</p>
          <h1 style="font-size: 2.1rem; font-weight: 900; line-height: 1.25; margin: 0 0 0.75rem; color: #ffffff;">${escapeHtml(post.title)}</h1>
          <p style="font-size: 1.05rem; color: #cbd5e1; line-height: 1.6; margin: 0 0 2rem;">${escapeHtml(post.excerpt)}</p>
          ${sectionsHtml}
          <section style="background: #0D1527; border: 1px solid rgba(251,191,36,0.3); border-radius: 0.85rem; padding: 1.25rem; margin-bottom: 2rem;">
            <h2 style="font-size: 1.2rem; font-weight: 800; color: #ffffff; margin: 0 0 0.4rem;">${escapeHtml(post.cta.label)}</h2>
            <p style="font-size: 0.9rem; color: #cbd5e1; margin: 0 0 0.85rem;">${escapeHtml(post.cta.description)}</p>
            <a href="${escapeHtml(post.cta.href)}" style="display: inline-block; background: #fbbf24; color: #020617; font-weight: 800; padding: 0.6rem 1.2rem; border-radius: 0.5rem; text-decoration: none; font-size: 0.85rem;">View Packages</a>
          </section>
          ${
            post.faqs.length > 0
              ? `<section style="margin-bottom: 2rem;">
                  <h2 style="font-size: 1.35rem; font-weight: 800; color: #ffffff; margin: 0 0 0.75rem;">Frequently Asked Questions</h2>
                  <dl style="display: grid; gap: 0.75rem;">
                    ${post.faqs
                      .map(
                        (f) => `<div style="background: #0D1527; border: 1px solid #1e293b; padding: 1rem; border-radius: 0.75rem;">
                          <dt style="font-weight: 800; color: #ffffff; margin-bottom: 0.3rem;">${escapeHtml(f.question)}</dt>
                          <dd style="color: #cbd5e1; font-size: 0.9rem; line-height: 1.55; margin: 0;">${escapeHtml(f.answer)}</dd>
                        </div>`
                      )
                      .join('')}
                  </dl>
                </section>`
              : ''
          }
          <p><a href="/blog" style="color: #fbbf24; font-weight: 700; text-decoration: none;">← Back to All Blog Articles</a></p>
        </article>
      </main>
      ${buildServerFooterHtml()}
    </div>
  `;

  return applyHeadMeta(template, {
    title: post.metaTitle,
    description: post.metaDescription,
    canonicalUrl,
    ogType: 'article',
    jsonLdBlock,
    rootHtml,
  });
}

export function renderNotFoundHtml(template: string, reqPath: string): string {
  const canonicalUrl = canonicalizeUrl('/');
  const rootHtml = `
    <div style="min-height: 100vh; background-color: #070D1E; color: #f8fafc; font-family: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif;">
      <main style="max-width: 42rem; margin: 0 auto; padding: 5rem 1rem; text-align: center;">
        <p style="font-size: 0.8rem; font-weight: 800; color: #fbbf24; letter-spacing: 0.1em; text-transform: uppercase; margin: 0 0 0.75rem;">404 · Page Not Found</p>
        <h1 style="font-size: 2.25rem; font-weight: 900; margin: 0 0 1rem; color: #ffffff;">We Could Not Find That Page</h1>
        <p style="font-size: 1rem; color: #94a3b8; line-height: 1.6; margin: 0 0 2rem;">
          The URL <code style="color: #fde047;">${escapeHtml(reqPath)}</code> does not exist on ${escapeHtml(SEO_CONFIG.brandName)}.
        </p>
        <div style="display: flex; flex-wrap: wrap; gap: 0.75rem; justify-content: center;">
          <a href="/" style="background: #fbbf24; color: #020617; font-weight: 800; padding: 0.75rem 1.4rem; border-radius: 0.75rem; text-decoration: none;">Go to Homepage</a>
          <a href="/data-bundle-prices" style="background: #0D1527; color: #ffffff; border: 1px solid #334155; font-weight: 700; padding: 0.75rem 1.4rem; border-radius: 0.75rem; text-decoration: none;">Data Bundle Prices</a>
          <a href="/blog" style="background: #0D1527; color: #ffffff; border: 1px solid #334155; font-weight: 700; padding: 0.75rem 1.4rem; border-radius: 0.75rem; text-decoration: none;">Blog &amp; Tutorials</a>
        </div>
      </main>
      ${buildServerFooterHtml()}
    </div>
  `;

  return applyHeadMeta(template, {
    title: `Page Not Found (404) | ${SEO_CONFIG.brandName}`,
    description: `The requested page was not found on ${SEO_CONFIG.brandName}. Browse MTN, Telecel, and AT data bundles on our homepage.`,
    canonicalUrl,
    robots: 'noindex, follow',
    rootHtml,
  });
}

export function buildDynamicSitemapXml(liveBundles?: any[]): string {
  const today = new Date().toISOString().split('T')[0];
  const seoPaths = getAllSitemapSeoPaths(liveBundles);
  const blogPosts = getAllPublishedBlogPosts();

  const entries: { loc: string; lastmod: string; changefreq: string; priority: string }[] = [];

  for (const p of seoPaths) {
    let priority = '0.8';
    let changefreq = 'weekly';
    if (p === '/') {
      priority = '1.0';
      changefreq = 'daily';
    } else if (
      p === '/data-bundles' ||
      p === '/data-bundle-prices' ||
      p === '/mtn-data-bundles' ||
      p === '/telecel-data-bundles' ||
      p === '/airteltigo-data-bundles' ||
      p === '/mtn-data-prices' ||
      p === '/telecel-data-prices' ||
      p === '/at-data-prices' ||
      p === '/non-expiry-data-bundles' ||
      p === '/results-checker'
    ) {
      priority = '0.9';
      changefreq = 'daily';
    } else if (
      p === '/privacy' ||
      p === '/terms' ||
      p === '/refund-policy' ||
      p === '/about' ||
      p === '/contact'
    ) {
      priority = '0.4';
      changefreq = 'monthly';
    } else if (/^\/(mtn|telecel|airteltigo)-data-bundles\/[^/]+$/.test(p)) {
      priority = '0.7';
      changefreq = 'weekly';
    }

    entries.push({
      loc: canonicalizeUrl(p),
      lastmod: today,
      changefreq,
      priority,
    });
  }

  // Blog index & tutorials hub
  entries.push(
    { loc: canonicalizeUrl('/blog'), lastmod: today, changefreq: 'weekly', priority: '0.8' },
    { loc: canonicalizeUrl('/tutorials'), lastmod: today, changefreq: 'weekly', priority: '0.8' }
  );

  // Published blog posts
  for (const post of blogPosts) {
    entries.push({
      loc: getBlogPostUrl(post.slug),
      lastmod: post.updatedAt || post.publishedAt || today,
      changefreq: 'monthly',
      priority: '0.7',
    });
  }

  // Deduplicate by exact <loc>
  const uniqueMap = new Map<string, typeof entries[number]>();
  for (const entry of entries) {
    if (!uniqueMap.has(entry.loc)) uniqueMap.set(entry.loc, entry);
  }

  const urlsXml = Array.from(uniqueMap.values())
    .map(
      (e) => `  <url>
    <loc>${escapeHtml(e.loc)}</loc>
    <lastmod>${escapeHtml(e.lastmod)}</lastmod>
    <changefreq>${escapeHtml(e.changefreq)}</changefreq>
    <priority>${escapeHtml(e.priority)}</priority>
  </url>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urlsXml}
</urlset>
`;
}
