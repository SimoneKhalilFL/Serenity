// Test harness: in-memory D1 shim (node:sqlite) + fake network (Stripe, Resend, OTA iCal, site data).
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pricing from '../../../shared/booking-pricing.js';

const here = dirname(fileURLToPath(import.meta.url));
export const SCHEMA_SQL = readFileSync(join(here, '..', '..', 'schema.sql'), 'utf8');

/** Returns DatabaseSync or null when node:sqlite is unavailable on this Node. */
export async function loadSqlite() {
    try {
        const mod = await import('node:sqlite');
        return mod.DatabaseSync;
    } catch {
        return null;
    }
}

const SQLITE = await loadSqlite();
export const SQLITE_AVAILABLE = !!SQLITE;
export const SKIP_REASON = SQLITE_AVAILABLE
    ? false
    : 'node:sqlite is unavailable on this Node (use Node 22.5+; on 22.5-22.12 run with --experimental-sqlite)';

function norm(v) {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v;
}

/**
 * Minimal Cloudflare D1 look-alike on top of node:sqlite.
 * Every call yields to the event loop first (like a network round trip) so that concurrent requests
 * really interleave and races (double webhooks, double bookings) show up in tests.
 */
export function makeD1() {
    const db = new SQLITE(':memory:');
    db.exec(SCHEMA_SQL);
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    return {
        _db: db,
        prepare(sql) {
            const stmt = db.prepare(sql);
            const make = (args) => ({
                bind: (...more) => make(more.map(norm)),
                async first() {
                    await tick();
                    const row = stmt.get(...args);
                    return row ? { ...row } : null;
                },
                async all() {
                    await tick();
                    return { results: stmt.all(...args).map((r) => ({ ...r })), success: true };
                },
                async run() {
                    await tick();
                    const r = stmt.run(...args);
                    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
                }
            });
            return make([]);
        }
    };
}

/** Stripe's standard US card fee: 2.9% + 30 cents, rounded to the cent. */
export const stripeFee = (amountCents) => Math.round(amountCents * 0.029 + 30);

// ---------------------------------------------------------------- dates
export const TODAY = pricing.todayInTz(new Date(), pricing.TIMEZONE);
export const plus = (n, from) => pricing.addDays(from || TODAY, n);

// ---------------------------------------------------------------- ICS builders
export function ics(events) {
    const out = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN'];
    for (const e of events) {
        out.push('BEGIN:VEVENT', `DTSTART;VALUE=DATE:${e.start.replace(/-/g, '')}`, `DTEND;VALUE=DATE:${e.end.replace(/-/g, '')}`, 'SUMMARY:Reserved', 'END:VEVENT');
    }
    out.push('END:VCALENDAR');
    return out.join('\r\n');
}

export const EMPTY_ICS = ics([]);
export const FEED_URLS = {
    4: ['https://ota.example/airbnb-4.ics', 'https://ota.example/vrbo-4.ics'],
    5: ['https://ota.example/airbnb-5.ics', 'https://ota.example/vrbo-5.ics']
};

// ---------------------------------------------------------------- harness
/**
 * Builds a fresh env + fake network. `h.install()` swaps globalThis.fetch; `h.restore()` puts it back.
 * h.emails: captured Resend payloads. h.stripe: captured Stripe calls.
 */
export function makeHarness(overrides = {}) {
    const originalFetch = globalThis.fetch;
    const h = {
        emails: [],
        stripe: [],
        feeds: {}, // url -> ics text | Error | number (HTTP status)
        sitePrices: {}, // propertyId -> { prices, minStay }
        siteAvailability: {}, // propertyId -> [dates]
        resendFails: false,
        stripeBehavior: {
            declineOffSession: false, // decline balance charges
            declineHold: false, // decline deposit holds
            failSession: false, // checkout session creation fails
            failRefund: false // refund requests fail
        },
        sessions: {},
        pis: {},
        stripeFees: {}, // payment intent id -> Stripe processing fee in cents (see the GET /payment_intents mock)
        refunds: [],
        refundsByKey: {},
        counters: { cs: 0, pi: 0, re: 0 }
    };
    for (const urls of Object.values(FEED_URLS)) for (const u of urls) h.feeds[u] = EMPTY_ICS;

    const db = makeD1();
    h.db = db;
    h.env = {
        DB: db,
        SITE_URL: 'https://stayatflorida.com',
        SITE_ORIGIN: 'https://stayatflorida.com',
        OWNER_EMAIL: 'FloridaRental2020@gmail.com',
        FROM_EMAIL: 'x',
        STRIPE_SECRET_KEY: 'sk_test_x',
        STRIPE_WEBHOOK_SECRET: 'whsec_x',
        RESEND_API_KEY: 're_x',
        LINK_SECRET: 'secret',
        WORKER_URL: 'https://w.example',
        ADMIN_SETUP_KEY: 'k',
        CALENDAR_FEEDS_JSON: JSON.stringify({
            listings: { 4: { feeds: FEED_URLS[4] }, 5: { feeds: FEED_URLS[5] } }
        }),
        ...overrides
    };
    h.ctx = { waitUntil() {}, passThroughOnException() {} };

    const json = (data, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

    async function fakeFetch(input, init = {}) {
        const url = typeof input === 'string' ? input : input.url;
        const method = (init.method || 'GET').toUpperCase();

        // --- Resend
        if (url === 'https://api.resend.com/emails') {
            const body = JSON.parse(init.body);
            h.emails.push(body);
            if (h.resendFails) return json({ message: 'boom' }, 500);
            return json({ id: `em_${h.emails.length}` });
        }

        // --- Resend batch (marketing sends): every message is captured like a single send, tagged with batch: true
        if (url === 'https://api.resend.com/emails/batch') {
            const list = JSON.parse(init.body);
            if (h.resendFails) return json({ message: 'boom' }, 500);
            for (const m of list) h.emails.push({ ...m, batch: true });
            h.batches = (h.batches || 0) + 1;
            return json({ data: list.map((_, i) => ({ id: `emb_${h.emails.length}_${i}` })) });
        }

        // --- Stripe
        if (url.startsWith('https://api.stripe.com/v1')) {
            const u = new URL(url);
            const path = u.pathname.replace(/^\/v1/, '');
            const params = Object.fromEntries(new URLSearchParams(method === 'GET' ? u.search : String(init.body || '')));
            const call = { method, path, params, headers: init.headers || {} };
            h.stripe.push(call);
            if (path === '/checkout/sessions' && method === 'POST') {
                if (h.stripeBehavior.failSession) return json({ error: { message: 'session failed' } }, 400);
                const id = `cs_test_${++h.counters.cs}`;
                h.sessions[id] = params;
                return json({ id, url: `https://checkout.stripe.com/c/pay/${id}`, amount_total: Number(params['line_items[0][price_data][unit_amount]']) });
            }
            let m = /^\/payment_intents\/([^/]+)\/cancel$/.exec(path);
            if (m && method === 'POST') {
                if (h.pis[m[1]]) h.pis[m[1]].status = 'canceled';
                return json({ id: m[1], status: 'canceled' });
            }
            m = /^\/payment_intents\/([^/]+)\/capture$/.exec(path);
            if (m && method === 'POST') {
                if (h.pis[m[1]]) h.pis[m[1]].status = 'succeeded';
                return json({ id: m[1], status: 'succeeded', amount_received: Number(params.amount_to_capture) });
            }
            m = /^\/payment_intents\/([^/]+)$/.exec(path);
            if (m && method === 'GET') {
                const pi = { ...(h.pis[m[1]] || { id: m[1], status: 'succeeded', payment_method: 'pm_test_1', customer: 'cus_test_1' }) };
                // h.stripeFees[pi] = fee in cents (latest_charge.balance_transaction.fee), or null for "fee not reported yet".
                // PaymentIntents without an entry come back without a charge, like a payment Stripe has not settled.
                if (Object.prototype.hasOwnProperty.call(h.stripeFees, m[1])) {
                    const fee = h.stripeFees[m[1]];
                    pi.latest_charge =
                        fee === null
                            ? { id: `ch_${m[1]}`, balance_transaction: null }
                            : { id: `ch_${m[1]}`, balance_transaction: { id: `txn_${m[1]}`, fee, currency: 'usd' } };
                }
                return json(pi);
            }
            if (path === '/payment_intents' && method === 'POST') {
                const manual = params.capture_method === 'manual';
                if (manual && h.stripeBehavior.declineHold) {
                    return json({ error: { type: 'card_error', message: 'Your card was declined.' } }, 402);
                }
                if (!manual && h.stripeBehavior.declineOffSession) {
                    return json({ error: { type: 'card_error', code: 'card_declined', message: 'Your card was declined.' } }, 402);
                }
                const id = `pi_test_${++h.counters.pi}`;
                const pi = { id, amount: Number(params.amount), status: manual ? 'requires_capture' : 'succeeded', payment_method: params.payment_method, customer: params.customer };
                h.pis[id] = pi;
                return json(pi);
            }
            if (path === '/refunds' && method === 'POST') {
                if (h.stripeBehavior.failRefund) return json({ error: { message: 'Charge has already been refunded.' } }, 400);
                const key = (init.headers || {})['Idempotency-Key'];
                if (key && h.refundsByKey[key]) return json(h.refundsByKey[key]);
                const refund = { id: `re_test_${++h.counters.re}`, status: 'succeeded', amount: Number(params.amount), payment_intent: params.payment_intent };
                if (key) h.refundsByKey[key] = refund;
                h.refunds.push(refund);
                return json(refund);
            }
            return json({ error: { message: `unmocked stripe ${method} ${path}` } }, 404);
        }

        // --- site data files
        let m = /^https:\/\/stayatflorida\.com\/data\/pricing-(\d+)\.json$/.exec(url);
        if (m) {
            const entry = h.sitePrices[m[1]] || defaultPrices();
            return json(entry);
        }
        m = /^https:\/\/stayatflorida\.com\/data\/availability-(\d+)\.json$/.exec(url);
        if (m) return json({ unavailableDates: h.siteAvailability[m[1]] || [] });

        // --- OTA feeds
        if (Object.prototype.hasOwnProperty.call(h.feeds, url)) {
            const v = h.feeds[url];
            if (v instanceof Error) throw v;
            if (typeof v === 'number') return new Response('err', { status: v });
            return new Response(v, { status: 200, headers: { 'Content-Type': 'text/calendar' } });
        }
        throw new Error(`unmocked fetch ${method} ${url}`);
    }

    h.install = () => {
        globalThis.fetch = fakeFetch;
    };
    h.restore = () => {
        globalThis.fetch = originalFetch;
    };

    /** Emails whose subject matches. */
    h.mail = (re, to) =>
        h.emails.filter((e) => re.test(e.subject) && (!to || e.to.map((x) => x.toLowerCase()).includes(to.toLowerCase())));
    h.stripeCalls = (method, pathRe) => h.stripe.filter((c) => c.method === method && pathRe.test(c.path));

    h.install();
    return h;
}

/**
 * R2 bucket look-alike (put / get / delete). `failGet` holds keys whose get() throws, `failPut` makes put() throw.
 * Not part of the default env: tests that need file storage set `h.env.AGREEMENTS = makeR2()`.
 */
export function makeR2() {
    const store = new Map();
    return {
        _store: store,
        failGet: new Set(),
        failPut: false,
        async put(key, value, opts) {
            if (this.failPut) throw new Error('r2 put failed');
            store.set(key, { bytes: new Uint8Array(value), opts: opts || {} });
        },
        async get(key) {
            if (this.failGet.has(key)) throw new Error('r2 get failed');
            const e = store.get(key);
            if (!e) return null;
            return { arrayBuffer: async () => e.bytes.slice().buffer, httpMetadata: e.opts.httpMetadata };
        },
        async delete(key) {
            store.delete(key);
        },
        keys: () => [...store.keys()]
    };
}

/** Price fixture: $200 every night for ~14 months, plus a min-stay rule far out. */
export function defaultPrices() {
    const prices = {};
    for (let i = 0; i < 430; i++) prices[plus(i)] = 200;
    return { prices, minStay: { [plus(300)]: 3 } };
}

// ---------------------------------------------------------------- request helpers
export function post(path, body, headers = {}) {
    return new Request(`https://w.example${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.9', 'User-Agent': 'test-agent', ...headers },
        body: JSON.stringify(body)
    });
}

export function get(path, headers = {}) {
    return new Request(`https://w.example${path}`, { method: 'GET', headers });
}

export function bookBody(over = {}) {
    return {
        propertyId: 4,
        checkIn: plus(90),
        checkOut: plus(93),
        guests: 2,
        method: 'card',
        guest: { name: 'Jane Tester', email: 'jane@example.com', phone: '(555) 123-4567' },
        agreement: { typedName: 'Jane Tester', over25: true, accepted: true },
        ...over
    };
}

// ---------------------------------------------------------------- Stripe webhook
export function signedWebhook(env, event, opts = {}) {
    const raw = typeof event === 'string' ? event : JSON.stringify(event);
    const t = opts.t || Math.floor(Date.now() / 1000);
    const secret = opts.secret || env.STRIPE_WEBHOOK_SECRET;
    const sig = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
    return new Request('https://w.example/api/webhook/stripe', {
        method: 'POST',
        headers: { 'Stripe-Signature': `t=${t},v1=${sig}`, 'Content-Type': 'application/json' },
        body: raw
    });
}

export function sessionCompletedEvent(booking, over = {}) {
    return {
        id: `evt_${booking.id}`,
        type: 'checkout.session.completed',
        data: {
            object: {
                id: booking.stripe_session_id || 'cs_test_x',
                payment_status: 'paid',
                amount_total: booking.pay_now_cents,
                customer: 'cus_test_1',
                payment_intent: 'pi_dep_1',
                metadata: { booking_id: booking.id, type: 'deposit' },
                ...over
            }
        }
    };
}

// ---------------------------------------------------------------- DB helpers
export async function getRow(env, id) {
    return env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(id).first();
}

let seq = 0;
/** Insert a booking row directly (bypasses the API). */
export async function insertBooking(env, over = {}) {
    const checkIn = over.check_in || plus(90);
    const checkOut = over.check_out || plus(93);
    const property = over.property_id || 4;
    const total = over.total_cents != null ? over.total_cents : 100000;
    const payNow = over.pay_now_cents != null ? over.pay_now_cents : Math.ceil(total / 2);
    const row = {
        id: over.id || `SAF-T${String(++seq).padStart(5, '0')}`,
        property_id: property,
        check_in: checkIn,
        check_out: checkOut,
        nights: pricing.diffDays(checkIn, checkOut),
        guests: 2,
        status: 'confirmed',
        payment_method: 'card',
        guest_name: 'Jane Tester',
        guest_email: 'jane@example.com',
        guest_phone: '555-123-4567',
        price_json: JSON.stringify({
            nightlyCents: 80000,
            cleaningCents: 10000,
            subtotalCents: 90000,
            taxCents: 10800,
            taxBreakdown: { state: 5400, local: 900, county: 4500 },
            totalCents: 100800
        }),
        total_cents: total,
        pay_now_cents: payNow,
        balance_cents: total - payNow,
        balance_due_date: pricing.addDays(checkIn, -pricing.BALANCE_DAYS_BEFORE_CHECKIN),
        balance_status: 'scheduled',
        security_deposit_cents: 30000,
        deposit_hold_status: 'none',
        agreement_json: JSON.stringify({ typedName: 'Jane Tester', over25: true, accepted: true, acceptedAt: '2026-12-01T00:00:00.000Z', ip: '1.2.3.4', version: 'v' }),
        paid_cents: payNow,
        stripe_customer_id: 'cus_test_1',
        stripe_payment_method_id: 'pm_test_1',
        stripe_payment_intent_id: 'pi_dep_1',
        created_at: new Date().toISOString(),
        confirmed_at: new Date().toISOString(),
        ...over
    };
    const cols = Object.keys(row);
    await env.DB
        .prepare(`INSERT INTO bookings (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .bind(...Object.values(row))
        .run();
    return row;
}

/** Date at a given Central-time hour on a given YYYY-MM-DD (uses noon-ish UTC offsets safely). */
export function centralDate(ymd, hour = 12) {
    // Central is UTC-6 (CST) or UTC-5 (CDT). Pick UTC hour that is >= `hour` in both cases.
    const d = new Date(`${ymd}T${String(hour + 6).padStart(2, '0')}:00:00Z`);
    return d;
}
