/**
 * Band rates to market for the rest of the booking horizon:
 * - lift nights below p50 up to p50
 * - trim nights above p75×1.05 down to that cap
 * - MS811 Moon Crush / Jeepalooza keep $500–$562
 *
 * Usage:
 *   $env:PRICELABS_API_KEY = "..."
 *   node scripts/pricelabs-fix-rest-of-year.cjs
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const START = '2026-12-15';
const END = '2027-12-31';
const REASON = 'Band to market p50–p75 (owner 2026-12-15)';

const LISTINGS = [
  {
    name: 'MS811',
    id: '42299567',
    bedroom: '2',
    vrboId: '_units_0004_74da9c7d-c5ca-45a1-b948-f42678784ca1',
    file: 'pricing-5.json',
    eventBands: [
      { start: '2027-09-29', end: '2027-10-05', floor: 500, cap: 562 }, // Moon Crush
      { start: '2027-10-21', end: '2027-10-25', floor: 500, cap: 562 }, // Jeepalooza
    ],
  },
  {
    name: 'TW2111',
    id: '1102297481087079379',
    bedroom: '3',
    vrboId: '_units_0004_e58699ad-892c-4f78-867f-266ff7b8c186',
    file: 'pricing-4.json',
    eventBands: [],
  },
];

async function api(method, urlPath, body) {
  const key = process.env.PRICELABS_API_KEY;
  if (!key) throw new Error('Set PRICELABS_API_KEY');
  const res = await fetch(`https://api.pricelabs.co${urlPath}`, {
    method,
    headers: {
      'X-API-Key': key,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}: ${text.slice(0, 600)}`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

function round5(n) {
  return Math.round(n / 5) * 5;
}

function eventClamp(d, listing) {
  for (const band of listing.eventBands || []) {
    if (d >= band.start && d <= band.end) return band;
  }
  return null;
}

function buildOverrides(listing, prices, xs, ys, idx) {
  const overrides = [];
  const plan = [];
  for (const d of Object.keys(prices).sort()) {
    if (d < START || d > END) continue;
    if (!xs.includes(d)) continue;
    const i = xs.indexOf(d);
    const p50 = Number(ys[idx['50th Percentile'] ?? 1]?.[i]);
    const p75 = Number(ys[idx['75th Percentile'] ?? 2]?.[i]);
    if (!Number.isFinite(p50) || !Number.isFinite(p75)) continue;

    const our = Number(prices[d]);
    if (!Number.isFinite(our)) continue;

    let target = our;
    const marketCap = round5(p75 * 1.05);
    const marketFloor = round5(p50);

    if (our < marketFloor) target = Math.min(marketFloor, round5(p75));
    else if (our > marketCap) target = Math.max(marketCap, 180);

    const band = eventClamp(d, listing);
    if (band) {
      target = Math.min(band.cap, Math.max(band.floor, target));
      // If still far above market only because of event floor, keep event floor.
      if (our >= band.floor && our <= band.cap && target === our) {
        // no-op inside event band
      }
    }

    if (target !== our) {
      overrides.push({
        date: d,
        price: String(target),
        price_type: 'fixed',
        currency: 'USD',
        reason: REASON,
      });
      plan.push({ d, our, p50, p75, target });
    }
  }
  return { overrides, plan };
}

async function fetchVrboPrices(vrboId) {
  const j = await api('POST', '/v1/listing_prices', {
    listings: [{ id: vrboId, pms: 'vrbo' }],
  });
  const row = (j.data || j)[0] || j;
  const prices = {};
  for (const r of row.data || []) prices[r.date] = Number(r.price);
  return prices;
}

async function postOverridesBatched(listingId, overrides) {
  const size = 60;
  for (let i = 0; i < overrides.length; i += size) {
    const chunk = overrides.slice(i, i + size);
    const result = await api('POST', `/v1/listings/${listingId}/overrides`, {
      overrides: chunk,
      pms: 'airbnb',
      update_children: true,
    });
    console.log(
      `  posted ${chunk.length} DSOs (${i + 1}-${i + chunk.length})`,
      result?.overrides?.length ?? ''
    );
  }
}

async function main() {
  for (const listing of LISTINGS) {
    console.log(`\n=== ${listing.name} band to market ===`);
    const prices = await fetchVrboPrices(listing.vrboId);

    const nd = await api(
      'GET',
      `/v1/neighborhood_data?listing_id=${listing.id}&pms=airbnb`
    );
    const payload = nd.data || nd;
    const fpp = payload['Future Percentile Prices'] || {};
    const labels = fpp.Labels || [];
    const cat = (fpp.Category || {})[listing.bedroom] || {};
    const xs = cat.X_values || [];
    const ys = cat.Y_values || [];
    const idx = Object.fromEntries(labels.map((l, i) => [l, i]));

    const { overrides, plan } = buildOverrides(listing, prices, xs, ys, idx);
    console.log(`changes: ${overrides.length}`);
    if (!overrides.length) {
      console.log('no changes needed');
      continue;
    }

    const byM = {};
    for (const row of plan) {
      const m = row.d.slice(0, 7);
      byM[m] = byM[m] || { n: 0, from: 0, to: 0 };
      byM[m].n += 1;
      byM[m].from += row.our;
      byM[m].to += row.target;
    }
    for (const m of Object.keys(byM).sort()) {
      const b = byM[m];
      console.log(
        `  ${m}: ${b.n} nights  avg ${Math.round(b.from / b.n)} -> ${Math.round(b.to / b.n)}`
      );
    }

    await postOverridesBatched(listing.id, overrides);

    // Patch local feed immediately so site can ship before VRBO child refresh.
    const file = path.join(ROOT, 'data', listing.file);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const localPrices = data.prices || {};
    for (const row of plan) localPrices[row.d] = row.target;
    data.prices = localPrices;
    data.restOfYearFix = {
      appliedAt: new Date().toISOString(),
      nights: overrides.length,
      note: REASON,
    };
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    console.log(`updated ${listing.file}`);
  }
  console.log('\nDone. Save & Refresh / Sync Now in PriceLabs if children lag.');
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
