import { getSeoPageData } from '../src/data/seoPages';
import { renderSeoHtml } from '../src/lib/serverSeoHtml';
import { computePricePerGb, getNetworkSeoBundles } from '../src/lib/seoPriceTables';

console.log("=== SEO PHASE 3 PRICE TABLES VERIFICATION ===");

function check(cond: boolean, passMsg: string, failMsg: string) {
  if (cond) {
    console.log(`PASS: ${passMsg}`);
  } else {
    console.error(`FAIL: ${failMsg}`);
    process.exitCode = 1;
  }
}

// 1. Verify MTN bundles count, corrected fallback prices & rate/GB calculations
const mtnBundles = getNetworkSeoBundles('MTN');
console.log(`MTN active offers count: ${mtnBundles.length}`);
check(mtnBundles.length === 15, "15 MTN active offers verified.", `Expected 15 MTN bundles, got ${mtnBundles.length}`);

const expectedMtnPrices: Record<string, number> = {
  "1GB": 4.50,
  "2GB": 10.50,
  "3GB": 14.50,
  "4GB": 19.50,
  "5GB": 24.50,
  "6GB": 30.00,
  "8GB": 40.00,
  "10GB": 45.50,
  "15GB": 70.00,
  "20GB": 100.00,
  "25GB": 110.00,
  "30GB": 130.00,
  "40GB": 165.00,
  "50GB": 250.00,
  "100GB": 500.00,
};
for (const [amt, expPrice] of Object.entries(expectedMtnPrices)) {
  const row = mtnBundles.find((b) => b.dataAmount === amt);
  check(
    Boolean(row && row.price === expPrice && row.pricePerGb === computePricePerGb(expPrice, row.volumeGb)),
    `MTN ${amt} fallback base price GH₵${expPrice.toFixed(2)} (${row?.pricePerGb}) verified.`,
    `MTN ${amt} mismatch: got price=${row?.price}, rate=${row?.pricePerGb}, expected GH₵${expPrice.toFixed(2)}`
  );
}

// 2. Verify Telecel bundles count, pricing & >= 10GB exclusion rule
const telecelBundles = getNetworkSeoBundles('Telecel');
console.log(`Telecel active offers count: ${telecelBundles.length}`);
check(telecelBundles.length === 8, "8 Telecel active offers verified.", `Expected 8 Telecel bundles, got ${telecelBundles.length}`);
check(
  telecelBundles.filter((b) => b.volumeGb < 10).length === 0,
  "Telecel 1GB-5GB offers are completely excluded.",
  "Found small Telecel offers (<10GB) in SEO fallback data!"
);

// 3. Verify AirtelTigo bundles count & corrected fallback prices
const atBundles = getNetworkSeoBundles('AirtelTigo');
console.log(`AirtelTigo active offers count: ${atBundles.length}`);
check(atBundles.length === 8, "8 AirtelTigo active offers verified.", `Expected 8 AirtelTigo bundles, got ${atBundles.length}`);

const expectedAtPrices: Record<string, number> = {
  "1GB": 4.50,
  "2GB": 9.00,
  "3GB": 14.00,
  "4GB": 20.00,
  "5GB": 25.00,
  "6GB": 30.00,
  "7GB": 35.00,
  "8GB": 40.00,
};
for (const [amt, expPrice] of Object.entries(expectedAtPrices)) {
  const row = atBundles.find((b) => b.dataAmount === amt);
  check(
    Boolean(row && row.price === expPrice && row.pricePerGb === computePricePerGb(expPrice, row.volumeGb)),
    `AirtelTigo ${amt} fallback base price GH₵${expPrice.toFixed(2)} (${row?.pricePerGb}) verified.`,
    `AirtelTigo ${amt} mismatch: got price=${row?.price}, rate=${row?.pricePerGb}, expected GH₵${expPrice.toFixed(2)}`
  );
}

// 4. Verify Server-Rendered HTML generation on representative routes & base-price disclosure
const template = '<!DOCTYPE html><html><head><title>Title</title><meta name="description" content="Desc"/><link rel="canonical" href="http://test"/></head><body><div id="root"></div></body></html>';

const mtnHtml = renderSeoHtml(template, getSeoPageData('/mtn-data-bundles')!);
check(
  mtnHtml.includes('<table') &&
    mtnHtml.includes('MTN Ghana Data Bundles') &&
    mtnHtml.includes('Base Price') &&
    mtnHtml.includes('GH₵ 4.50') &&
    mtnHtml.includes('GH₵ 45.50') &&
    mtnHtml.includes('GH₵ 130.00') &&
    mtnHtml.includes('Final checkout totals may include applicable payment charges'),
  "Server-rendered HTML for /mtn-data-bundles contains crawlable <table> with corrected base prices & checkout-charge disclosure.",
  "Server HTML for /mtn-data-bundles missing expected table, prices, or disclosure!"
);

const telecelHtml = renderSeoHtml(template, getSeoPageData('/telecel-data-bundles')!);
check(
  telecelHtml.includes('<table') && telecelHtml.includes('Telecel Ghana Data Bundles') && telecelHtml.includes('10GB'),
  "Server-rendered HTML for /telecel-data-bundles contains crawlable <table> starting at 10GB.",
  "Server HTML for /telecel-data-bundles missing table!"
);

const atHtml = renderSeoHtml(template, getSeoPageData('/airteltigo-data-bundles')!);
check(
  atHtml.includes('<table') &&
    atHtml.includes('AT (AirtelTigo) Ghana Data Bundles') &&
    atHtml.includes('GH₵ 4.50') &&
    atHtml.includes('GH₵ 9.00') &&
    atHtml.includes('GH₵ 14.00'),
  "Server-rendered HTML for /airteltigo-data-bundles contains crawlable <table> with corrected AT base prices.",
  "Server HTML for /airteltigo-data-bundles missing table or corrected prices!"
);

const homeHtml = renderSeoHtml(template, getSeoPageData('/')!);
check(
  !homeHtml.includes('<table'),
  "Server-rendered HTML for Homepage omits large comparison tables (moved to /data-bundle-prices & network pages).",
  "Server HTML for Homepage unexpectedly contains a price table!"
);

const pricesHtml = renderSeoHtml(template, getSeoPageData('/data-bundle-prices')!);
check(
  pricesHtml.includes('<table') && pricesHtml.includes('MTN') && pricesHtml.includes('Telecel') && pricesHtml.includes('AirtelTigo'),
  "Server-rendered HTML for /data-bundle-prices contains crawlable multi-network comparison tables.",
  "Server HTML for /data-bundle-prices missing comparison tables!"
);

if (!process.exitCode) {
  console.log("\nALL SEO PHASE 3 PRICE COMPARISON TABLE TESTS PASSED SUCCESSFULLY!");
}
