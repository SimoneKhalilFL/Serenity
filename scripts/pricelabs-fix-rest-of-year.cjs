/**
 * Correct rest-of-year market banding for channel Pricing Offsets.
 *
 * Prior DSOs set the intended FINAL guest price, but Airbnb (+20%) and VRBO
 * (+5%) offsets stack on fixed prices. This rewrite sets:
 *   Airbnb DSO = intendedFinal / 1.20
 *   VRBO   DSO = intendedFinal / 1.05
 * and refreshes the direct-site feed to intendedFinal (VRBO guest lodging).
 *
 * Usage:
 *   $env:PRICELABS_API_KEY = "..."
 *   node scripts/pricelabs-fix-rest-of-year.cjs
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const REASON = 'Band to market p50–p75 pre-offset (owner 2026-12-15)';
const AIRBNB_OFFSET = 1.2;
const VRBO_OFFSET = 1.05;

const LISTINGS = [
  {
    name: 'MS811',
    airbnbId: '42299567',
    vrboId: '_units_0004_74da9c7d-c5ca-45a1-b948-f42678784ca1',
    file: 'pricing-5.json',
  },
  {
    name: 'TW2111',
    airbnbId: '1102297481087079379',
    vrboId: '_units_0004_e58699ad-892c-4f78-867f-266ff7b8c186',
    file: 'pricing-4.json',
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

async function fetchBandDsos(airbnbId) {
  const j = await api('GET', `/v1/listings/${airbnbId}/overrides?pms=airbnb`);
  const all = j.overrides || [];
  return all.filter(
    (o) =>
      o.price &&
      ((o.reason || '').includes('Band to market') ||
        (o.reason || '').includes('owner 2026-12-15'))
  );
}

async function postOverridesBatched(listingId, pms, overrides) {
  const size = 60;
  for (let i = 0; i < overrides.length; i += size) {
    const chunk = overrides.slice(i, i + size);
    const result = await api('POST', `/v1/listings/${listingId}/overrides`, {
      overrides: chunk,
      pms,
      update_children: false,
    });
    console.log(
      `  ${pms} posted ${chunk.length} (${i + 1}-${i + chunk.length})`,
      result?.overrides?.length ?? ''
    );
  }
}

async function main() {
  for (const listing of LISTINGS) {
    console.log(`\n=== ${listing.name} rewrite DSOs pre-offset ===`);
    const dsos = await fetchBandDsos(listing.airbnbId);
    console.log(`band DSOs found: ${dsos.length}`);
    if (!dsos.length) continue;

    const plan = dsos.map((o) => {
      const intendedFinal = Number(o.price);
      return {
        d: o.date,
        intendedFinal,
        airbnbDso: Math.max(100, round5(intendedFinal / AIRBNB_OFFSET)),
        vrboDso: Math.max(100, round5(intendedFinal / VRBO_OFFSET)),
      };
    });

    const byM = {};
    for (const row of plan) {
      const m = row.d.slice(0, 7);
      byM[m] = byM[m] || { n: 0, final: 0, a: 0, v: 0 };
      byM[m].n += 1;
      byM[m].final += row.intendedFinal;
      byM[m].a += row.airbnbDso;
      byM[m].v += row.vrboDso;
    }
    for (const m of Object.keys(byM).sort()) {
      const b = byM[m];
      console.log(
        `  ${m}: ${b.n} nights  final~${Math.round(b.final / b.n)}  AB DSO~${Math.round(b.a / b.n)}  VRBO DSO~${Math.round(b.v / b.n)}`
      );
    }

    await postOverridesBatched(
      listing.airbnbId,
      'airbnb',
      plan.map((row) => ({
        date: row.d,
        price: String(row.airbnbDso),
        price_type: 'fixed',
        currency: 'USD',
        reason: REASON,
      }))
    );
    await postOverridesBatched(
      listing.vrboId,
      'vrbo',
      plan.map((row) => ({
        date: row.d,
        price: String(row.vrboDso),
        price_type: 'fixed',
        currency: 'USD',
        reason: REASON,
      }))
    );

    const file = path.join(ROOT, 'data', listing.file);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const localPrices = data.prices || {};
    for (const row of plan) localPrices[row.d] = row.intendedFinal;
    data.prices = localPrices;
    data.restOfYearFix = {
      appliedAt: new Date().toISOString(),
      nights: plan.length,
      note: REASON,
      airbnbOffset: AIRBNB_OFFSET,
      vrboOffset: VRBO_OFFSET,
    };
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    console.log(`updated ${listing.file}`);
  }
  console.log('\nDone. Sync Now on both Airbnb + VRBO listings.');
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
