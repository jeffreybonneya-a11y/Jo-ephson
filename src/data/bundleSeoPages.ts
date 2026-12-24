import { SeoPageData } from './seoPages';
import { getNetworkSeoBundles, SeoBundleRow } from '../lib/seoPriceTables';
import { canonicalizeUrl, SEO_CONFIG } from '../lib/seoConfig';

export interface BundleOfferMeta {
  id: string;
  network: 'MTN' | 'Telecel' | 'AirtelTigo';
  networkLabel: string;
  dataAmount: string;
  sizeSlug: string;
  price: number;
  priceCurrency: 'GHS';
  pricePerGb: string;
  active: boolean;
  targetTab: 'MTN' | 'Telecel' | 'AirtelTigo';
}

const NETWORK_ROUTE_CONFIG: Record<
  'MTN' | 'Telecel' | 'AirtelTigo',
  {
    prefix: string;
    hubPath: string;
    pricePath: string;
    hubLabel: string;
    shortLabel: string;
    paymentNote: string;
    balanceCodeHint: string;
    deliveryNote: string;
    blogSlug: string;
  }
> = {
  MTN: {
    prefix: 'mtn-data-bundles',
    hubPath: '/mtn-data-bundles',
    pricePath: '/mtn-data-prices',
    hubLabel: 'MTN Data Bundles',
    shortLabel: 'MTN',
    paymentNote: 'Pay with MTN MoMo, Telecel Cash, or AT Money via our verified checkout gateways.',
    balanceCodeHint: 'Dial *124# or open the myMTN app to verify your active MTN data balance after delivery.',
    deliveryNote: 'Processed straight to the recipient MTN Ghana SIM card without requiring registration.',
    blogSlug: 'how-to-buy-cheap-mtn-data-bundles-in-ghana',
  },
  Telecel: {
    prefix: 'telecel-data-bundles',
    hubPath: '/telecel-data-bundles',
    pricePath: '/telecel-data-prices',
    hubLabel: 'Telecel Data Bundles',
    shortLabel: 'Telecel',
    paymentNote: 'Pay securely with Mobile Money (MTN MoMo, Telecel Cash, AT Money) without creating an account.',
    balanceCodeHint: 'Dial *126# or use the Telecel Play app to view your delivered data balance.',
    deliveryNote: 'Delivered directly to your Telecel Ghana (formerly Vodafone) number.',
    blogSlug: 'how-to-buy-telecel-data-bundles-online-in-ghana',
  },
  AirtelTigo: {
    prefix: 'airteltigo-data-bundles',
    hubPath: '/airteltigo-data-bundles',
    pricePath: '/at-data-prices',
    hubLabel: 'AT (AirtelTigo) Data Bundles',
    shortLabel: 'AT',
    paymentNote: 'Complete payment easily using Mobile Money with instant order reference confirmation.',
    balanceCodeHint: 'Dial *124# or *504# on your AT (AirtelTigo) SIM to check your remaining data balance.',
    deliveryNote: 'Credited directly to your AT (AirtelTigo) Ghana phone number.',
    blogSlug: 'how-to-buy-airteltigo-data-bundles-online-in-ghana',
  },
};

export function toBundleSizeSlug(dataAmount: string): string {
  return (dataAmount || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
}

function buildBundleSeoPage(
  row: SeoBundleRow,
  allNetworkRows: SeoBundleRow[]
): SeoPageData & { bundleOffer: BundleOfferMeta } {
  const cfg = NETWORK_ROUTE_CONFIG[row.network];
  const sizeSlug = toBundleSizeSlug(row.dataAmount);
  const path = `/${cfg.prefix}/${sizeSlug}`;
  const formattedPrice = `GH₵${row.price.toFixed(2)}`;
  const displayNetwork = row.network === 'AirtelTigo' ? 'AT (AirtelTigo)' : row.network;
  const h1 = `${displayNetwork} ${row.dataAmount} Data Bundle`;
  const siblingLinks = allNetworkRows
    .filter((r) => r.dataAmount !== row.dataAmount)
    .slice(0, 6)
    .map((r) => ({
      label: `${cfg.shortLabel} ${r.dataAmount} Data Bundle`,
      href: `/${cfg.prefix}/${toBundleSizeSlug(r.dataAmount)}`,
      description: `Current price: GH₵${r.price.toFixed(2)} (${r.pricePerGb})`,
    }));

  const bundleOffer: BundleOfferMeta = {
    id: row.id,
    network: row.network,
    networkLabel: displayNetwork,
    dataAmount: row.dataAmount,
    sizeSlug,
    price: row.price,
    priceCurrency: 'GHS',
    pricePerGb: row.pricePerGb,
    active: row.active,
    targetTab: row.network,
  };

  return {
    slug: `${cfg.prefix}/${sizeSlug}`,
    path,
    metaTitle: `${displayNetwork} ${row.dataAmount} Data Bundle Price in Ghana (${formattedPrice}) | ${SEO_CONFIG.brandName}`,
    metaDescription: `Buy ${displayNetwork} ${row.dataAmount} data bundle online in Ghana for ${formattedPrice} (${row.pricePerGb}). Fast delivery with Mobile Money and no login required.`,
    canonicalUrl: canonicalizeUrl(path),
    h1,
    badge: `${cfg.shortLabel.toUpperCase()} NON-EXPIRY DATA`,
    category: cfg.hubLabel,
    categoryPath: cfg.hubPath,
    targetCategory: 'DATA_BUNDLES',
    targetTab: row.network,
    leadText: `Order the ${displayNetwork} ${row.dataAmount} mobile data bundle in Ghana at ${formattedPrice} (${row.pricePerGb}). ${cfg.deliveryNote}`,
    overviewHeading: `About the ${displayNetwork} ${row.dataAmount} Bundle`,
    overviewParagraphs: [
      `The ${displayNetwork} ${row.dataAmount} package on ${SEO_CONFIG.brandName} gives Ghanaian mobile users reliable internet data for browsing, messaging, streaming, online classes, and remote work. Priced at ${formattedPrice} (${row.pricePerGb}), this package can be purchased directly with Mobile Money without registering an account.`,
      `${cfg.paymentNote} Double-check your 10-digit recipient number before confirming checkout so your ${row.dataAmount} package is routed accurately.`,
    ],
    featuresHeading: `What You Get With ${cfg.shortLabel} ${row.dataAmount}`,
    features: [
      {
        title: `Transparent ${formattedPrice} Pricing`,
        desc: `Pay ${formattedPrice} for ${row.dataAmount} (${row.pricePerGb}) with no hidden registration fees.`,
      },
      {
        title: 'No Account Required',
        desc: 'Order directly as a guest shopper using your recipient phone number and Mobile Money.',
      },
      {
        title: 'Order Tracking Included',
        desc: 'Receive an order reference after payment so you can track delivery status anytime.',
      },
      {
        title: 'Mobile Money Checkout',
        desc: cfg.paymentNote,
      },
    ],
    howItWorksHeading: `How to Buy ${displayNetwork} ${row.dataAmount} Online`,
    howItWorksSteps: [
      {
        step: 1,
        title: 'Open the Data Store',
        desc: `Tap Order Now to go directly to the ${displayNetwork} section on ${SEO_CONFIG.brandName}.`,
      },
      {
        step: 2,
        title: `Select ${row.dataAmount}`,
        desc: `Choose the ${row.dataAmount} package priced at ${formattedPrice} and enter the recipient phone number.`,
      },
      {
        step: 3,
        title: 'Pay With Mobile Money',
        desc: 'Select your available payment gateway and approve the Mobile Money prompt on your phone.',
      },
      {
        step: 4,
        title: 'Verify Data Delivery',
        desc: cfg.balanceCodeHint,
      },
    ],
    guidelinesHeading: 'Important Before You Order',
    guidelines: [
      `Confirm the recipient number is a valid 10-digit ${displayNetwork} Ghana SIM before completing payment.`,
      'Avoid placing orders for ported SIMs unless you have confirmed the receiving network.',
      'Prices reflect the active catalog rate and may be updated whenever provider rates change.',
      'Keep your order reference handy if you need support while an order is processing.',
    ],
    faqs: [
      {
        question: `How much is ${displayNetwork} ${row.dataAmount} data bundle on ${SEO_CONFIG.brandName}?`,
        answer: `The ${displayNetwork} ${row.dataAmount} data bundle is currently listed at ${formattedPrice} (${row.pricePerGb}). Live checkout always displays the latest confirmed total including any applicable gateway fee.`,
      },
      {
        question: `Do I need an account to buy ${displayNetwork} ${row.dataAmount}?`,
        answer: `No. You can purchase ${displayNetwork} ${row.dataAmount} directly without creating an account or logging in.`,
      },
      {
        question: `How do I check my ${displayNetwork} data balance?`,
        answer: cfg.balanceCodeHint,
      },
    ],
    relatedLinks: [
      {
        label: `All ${cfg.hubLabel}`,
        href: cfg.hubPath,
        description: `Browse every active ${displayNetwork} bundle size.`,
      },
      {
        label: `${cfg.shortLabel} Data Prices`,
        href: cfg.pricePath,
        description: `Compare ${displayNetwork} price per GB across all packages.`,
      },
      {
        label: 'How to Buy Guide',
        href: `/blog/${cfg.blogSlug}`,
        description: `Step-by-step tutorial for buying ${displayNetwork} data in Ghana.`,
      },
      ...siblingLinks,
    ],
    bundleOffer,
  };
}

export function getBundleSeoPageData(
  pathOrSlug: string,
  liveBundles?: any[]
): (SeoPageData & { bundleOffer: BundleOfferMeta }) | null {
  const clean = pathOrSlug.replace(/^\/+/, '').replace(/\/+$/, '').toLowerCase();
  const match = clean.match(/^(mtn-data-bundles|telecel-data-bundles|airteltigo-data-bundles)\/([a-z0-9.]+)$/);
  if (!match) return null;

  const [, prefix, sizeSlug] = match;
  const network: 'MTN' | 'Telecel' | 'AirtelTigo' =
    prefix === 'mtn-data-bundles'
      ? 'MTN'
      : prefix === 'telecel-data-bundles'
      ? 'Telecel'
      : 'AirtelTigo';

  const rows = getNetworkSeoBundles(network, liveBundles).filter((r) => r.active !== false);
  const found = rows.find((r) => toBundleSizeSlug(r.dataAmount) === sizeSlug);
  if (!found) return null;

  return buildBundleSeoPage(found, rows);
}

export function getAllActiveBundleSeoPaths(liveBundles?: any[]): string[] {
  const paths: string[] = [];
  (['MTN', 'Telecel', 'AirtelTigo'] as const).forEach((network) => {
    const prefix = NETWORK_ROUTE_CONFIG[network].prefix;
    const rows = getNetworkSeoBundles(network, liveBundles).filter((r) => r.active !== false);
    for (const r of rows) {
      paths.push(`/${prefix}/${toBundleSizeSlug(r.dataAmount)}`);
    }
  });
  return paths;
}
