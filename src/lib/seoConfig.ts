/**
 * Centralized SEO & site identity configuration for DataGhanaNow.
 * Single source of truth for canonical base URL, brand metadata,
 * official WhatsApp channel, and verified business contact details.
 *
 * To migrate to a future domain (e.g. https://dataghananow.com) after purchase,
 * set PUBLIC_SITE_URL (server) and VITE_PUBLIC_SITE_URL (client build) — no
 * scattered URL edits required.
 */

export const DEFAULT_PUBLIC_SITE_URL = 'https://kingjdeals.site';

export function getSeoSiteUrl(): string {
  let envUrl = '';

  // Server-side explicit public SEO site URL overrides only (never APP_URL preview hosts)
  try {
    if (typeof process !== 'undefined' && process?.env) {
      envUrl =
        process.env.PUBLIC_SITE_URL ||
        process.env.VITE_PUBLIC_SITE_URL ||
        process.env.SITE_URL ||
        '';
    }
  } catch {
    // Ignore in restricted runtimes
  }

  // Client-side Vite environment variables
  if (!envUrl) {
    try {
      if (typeof import.meta !== 'undefined' && (import.meta as any)?.env) {
        envUrl =
          (import.meta as any).env.VITE_PUBLIC_SITE_URL ||
          (import.meta as any).env.VITE_SITE_URL ||
          '';
      }
    } catch {
      // Ignore outside Vite
    }
  }

  const trimmed = (envUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return DEFAULT_PUBLIC_SITE_URL;

  // Guard against localhost or temporary preview/hosting URLs leaking into canonicals or sitemaps
  if (
    /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(trimmed) ||
    /\.(run\.app|onrender\.com|webcontainer\.io|local-credentialless\.webcontainer\.io)(\/|$)/i.test(trimmed) ||
    !trimmed.startsWith('https://')
  ) {
    return DEFAULT_PUBLIC_SITE_URL;
  }

  return trimmed;
}

export function canonicalizeUrl(path: string = '/'): string {
  const base = getSeoSiteUrl();
  const cleanPath = (path || '/').trim();
  if (!cleanPath || cleanPath === '/') return `${base}/`;
  const normalized = cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`;
  return `${base}${normalized.replace(/\/+$/, '')}`;
}

export const SEO_CONFIG = {
  brandName: 'DataGhanaNow',
  brandDescription:
    'DataGhanaNow is your online marketplace for affordable mobile data bundles in Ghana. Buy MTN, Telecel and AT data packages with Mobile Money without registration.',
  homeTitle: 'Cheap Data Bundles in Ghana | MTN, Telecel & AT | DataGhanaNow',
  homeDescription:
    'Buy affordable MTN, Telecel and AT data bundles online in Ghana with DataGhanaNow. Purchase mobile data using Mobile Money without registration.',
  homeH1: 'Cheap Data Bundles in Ghana',
  logoPath: '/dataghananow-logo.png',
  whatsappChannelUrl: 'https://whatsapp.com/channel/0029Vb807HG6mYPM5A6jPL1j',
  whatsappChannelDescription: 'Get exclusive data offers, promotions and service updates.',
  // Verified existing contact details from repository (Footer.tsx, SupportModal.tsx, seoPages.ts, index.html)
  contact: {
    phoneDisplay: '+233 53 588 4851',
    phoneHref: 'tel:+233535884851',
    phoneLocal: '0535884851',
    secondaryLocal: '0541557530',
    whatsappUrl: 'https://wa.me/233535884851',
    whatsappSecondaryUrl: 'https://wa.me/233541557530',
    email: 'support@dataghananow.com',
    location: 'Accra, Ghana',
    supportHours: '7:00 AM – 10:00 PM daily',
  },
  // Routes excluded from crawling and XML sitemaps
  disallowedPaths: [
    '/admin',
    '/api/',
    '/store/',
    '/orders',
    '/order-history',
    '/auth',
    '/login',
    '/callback',
    '/payment-cancelled',
    '/payment/',
    '/downloads/',
  ],
} as const;

export function buildRobotsTxt(): string {
  const siteUrl = getSeoSiteUrl();
  const disallowLines = SEO_CONFIG.disallowedPaths.map((p) => `Disallow: ${p}`).join('\n');
  return `User-agent: *
Allow: /

# Private, Administrative, Auth, Agent Dashboard & Payment Callback Routes
${disallowLines}

# Sitemap Indexing
Sitemap: ${siteUrl}/sitemap.xml
`;
}

export function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeJsonLd(obj: unknown): string {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}
