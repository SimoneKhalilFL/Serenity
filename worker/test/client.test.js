// Loads the real browser scripts (config.js, shared/booking-pricing.js, booking.js) into a node:vm sandbox with
// minimal stubs for the globals app.js normally provides, then drives the booking UI code.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import worker from '../src/index.js';
import pricing from '../../shared/booking-pricing.js';
import { getProperty } from '../src/properties.js';
import { SKIP_REASON, TODAY, plus, makeHarness, defaultPrices, getRow } from './support/harness.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (f) => readFileSync(join(root, f), 'utf8');
const CONFIG_SRC = read('config.js');
const PRICING_SRC = read('shared/booking-pricing.js');
const BOOKING_SRC = read('booking.js');
const AGREEMENT_SRC = read('shared/rental-agreement.js');

const money = (n) => '$' + Number(n).toFixed(2);

function localDate(ymd) {
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(y, m - 1, d);
}

/** Build a sandbox. apiUrl '' keeps config.js as shipped (direct booking OFF). */
function makeSandbox({ apiUrl, fetchImpl } = {}) {
    const elements = {};
    const makeEl = (id) => ({
        id, innerHTML: '', textContent: '', value: '', checked: false, disabled: false, className: '', style: {},
        focus() {}, setAttribute() {}, appendChild() {}, remove() {}
    });
    const el = (id) => (elements[id] = elements[id] || makeEl(id));
    for (const id of ['price-calculator', 'quick-pricing', 'dbk-body', 'dbk-summary', 'dbk-schedule', 'dbk-submit', 'dbk-status']) el(id);
    const tracked = [];
    const sandbox = {
        console, setTimeout, clearTimeout, URL, URLSearchParams,
        elements, tracked,
        document: {
            activeElement: null,
            body: { appendChild() {}, style: {} },
            getElementById: (id) => elements[id] || null,
            querySelector: () => null,
            createElement: () => makeEl('created'),
            addEventListener() {}
        },
        sessionStorage: { _s: {}, setItem(k, v) { this._s[k] = v; }, getItem(k) { return this._s[k] || null; }, removeItem(k) { delete this._s[k]; } },
        history: { state: null, replaceState() {} },
        location: { href: 'https://stayatflorida.com/listing', search: '' },
        fetch: fetchImpl || (async () => { throw new Error('unexpected fetch'); }),
        // app.js globals booking.js relies on
        currentProperty: null,
        selectedStartDate: null,
        selectedEndDate: null,
        syncedPricingByListingId: {},
        syncedUnavailableByListingId: {},
        lastFocusedBeforeModal: null,
        dateToString: (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
        escapeHtml: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
        formatCurrency: (n) => money(n),
        getRefundableDamageDeposit: (p) => (p && typeof p.refundableDamageDeposit === 'number' ? p.refundableDamageDeposit : 0),
        getMetaContentParams: () => ({ content_name: 'x', currency: 'USD' }),
        trackMetaEvent: (name, params) => tracked.push([name, params]),
        closeContactModal: () => {},
        showContactModal: () => {}
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    const ctx = vm.createContext(sandbox);
    const cfg = apiUrl ? CONFIG_SRC.replace("const BOOKING_API_URL = '';", `const BOOKING_API_URL = '${apiUrl}';`) : CONFIG_SRC;
    if (apiUrl) assert.notEqual(cfg, CONFIG_SRC, 'config.js BOOKING_API_URL line not found');
    new vm.Script(cfg, { filename: 'config.js' }).runInContext(ctx);
    vm.runInContext('var getSiteContact = function () { return SITE_CONTACT; };', ctx);
    new vm.Script(PRICING_SRC, { filename: 'shared/booking-pricing.js' }).runInContext(ctx);
    new vm.Script(AGREEMENT_SRC, { filename: 'shared/rental-agreement.js' }).runInContext(ctx);
    new vm.Script(BOOKING_SRC, { filename: 'booking.js' }).runInContext(ctx);
    const api = {
        ctx, sandbox, elements, tracked, el,
        run: (code) => vm.runInContext(code, ctx),
        property: (id) => vm.runInContext(`PROPERTIES.find(function (p) { return p.id === ${id}; })`, ctx),
        select(checkIn, checkOut, propertyId = 4, prices) {
            sandbox.currentProperty = api.property(propertyId);
            sandbox.selectedStartDate = localDate(checkIn);
            sandbox.selectedEndDate = localDate(checkOut);
            sandbox.syncedPricingByListingId = { [propertyId]: prices || defaultPrices().prices };
        }
    };
    return api;
}

describe('booking.js in a fake browser sandbox', { skip: SKIP_REASON }, () => {
    let h;
    beforeEach(() => {
        h = makeHarness();
    });
    afterEach(() => h.restore());

    const workerFetch = async (url, init) => worker.fetch(new Request(url, init), h.env, h.ctx);
    const expected = (propertyId, ci, co) =>
        pricing.computeQuote({ property: getProperty(propertyId), prices: defaultPrices().prices, checkIn: ci, checkOut: co, today: TODAY });

    test('scripts load without throwing and expose the expected functions', () => {
        const s = makeSandbox({ apiUrl: 'https://w.example' });
        for (const fn of ['renderDirectPriceCalculator', 'getDirectQuote', 'showDirectBookingModal', 'isDirectBookingEnabled', 'dbkSubmit', 'dbkHandleReturn', 'dbkFetchDirectBlocks']) {
            assert.equal(s.run(`typeof ${fn}`), 'function', fn);
        }
        assert.equal(s.run('typeof StayBookingPricing'), 'object');
        assert.equal(s.run('isDirectBookingEnabled()'), true);
        assert.equal(s.run('isDirectBookableProperty(PROPERTIES.find(function (p) { return p.id === 4; }))'), true);
        assert.equal(s.run('isDirectBookableProperty(PROPERTIES.find(function (p) { return p.id === 1; }))'), false);
    });

    test('disabled while BOOKING_API_URL is empty (shipped config): old flow untouched', () => {
        const s = makeSandbox({});
        assert.equal(s.run('isDirectBookingEnabled()'), false);
        s.select(plus(90), plus(93));
        assert.equal(s.run('renderDirectPriceCalculator(currentProperty, "")'), false);
        assert.equal(s.run('getDirectQuote(currentProperty)'), null);
        assert.equal(s.elements['price-calculator'].innerHTML, '');
    });

    test('getDirectQuote returns the shared-pricing numbers', () => {
        const s = makeSandbox({ apiUrl: 'https://w.example' });
        s.select(plus(90), plus(93));
        const exp = expected(4, plus(90), plus(93));
        assert.equal(s.run('getDirectQuote(currentProperty).quote.card.totalCents'), exp.card.totalCents);
        assert.equal(s.run('getDirectQuote(currentProperty).quote.transfer.totalCents'), exp.transfer.totalCents);
        assert.equal(s.run('getDirectQuote(currentProperty).sameDay'), false);
        assert.equal(s.run('getDirectQuote(currentProperty).quote.scheduleCard.balanceDueDate'), plus(90 - pricing.BALANCE_DAYS_BEFORE_CHECKIN));
    });

    test('renderDirectPriceCalculator shows the CARD price, schedule, transfer saving, Book now', () => {
        const s = makeSandbox({ apiUrl: 'https://w.example' });
        s.select(plus(90), plus(93));
        const exp = expected(4, plus(90), plus(93));
        assert.equal(s.run('renderDirectPriceCalculator(currentProperty, \'<div id="trust"></div>\')'), true);
        const calc = s.elements['price-calculator'].innerHTML;
        assert.ok(calc.includes(money(exp.card.totalCents / 100)), 'card total in calculator');
        assert.ok(calc.includes(money(exp.card.nightlyCents / 100)));
        assert.ok(calc.includes(money(exp.card.cleaningCents / 100)));
        assert.ok(calc.includes(money(exp.card.taxCents / 100)));
        assert.ok(!calc.includes(money(exp.transfer.totalCents / 100)), 'transfer total is not the headline');
        assert.ok(calc.includes('Book now'));
        assert.ok(calc.includes('save about 3%'));
        assert.ok(calc.includes(`${(exp.transferSavingsCents / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`));
        assert.ok(calc.includes('Pay <strong>'), 'deposit schedule line');
        const quick = s.elements['quick-pricing'].innerHTML;
        assert.ok(quick.includes(money(exp.card.totalCents / 100)));
        assert.ok(quick.includes('<div id="trust">'));
        assert.ok(quick.includes('$300.00'), 'refundable deposit line');
        assert.ok(!/NaN|undefined/.test(calc + quick), 'no NaN/undefined in output');
    });

    test('inside the 60-day window the sidebar says pay in full', () => {
        const s = makeSandbox({ apiUrl: 'https://w.example' });
        s.select(plus(20), plus(22), 5);
        assert.equal(s.run('renderDirectPriceCalculator(currentProperty, "")'), true);
        assert.ok(s.elements['price-calculator'].innerHTML.includes('Pay in full at booking'));
    });

    test('same-day: shows call message and no Book now button', () => {
        const s = makeSandbox({ apiUrl: 'https://w.example' });
        s.select(TODAY, plus(2));
        assert.equal(s.run('getDirectQuote(currentProperty).sameDay'), true);
        assert.equal(s.run('renderDirectPriceCalculator(currentProperty, "")'), true);
        const calc = s.elements['price-calculator'].innerHTML;
        assert.ok(calc.includes('Same-day stays: please call (281) 706-1652'));
        assert.ok(!calc.includes('Book now'));
        assert.ok(!s.elements['quick-pricing'].innerHTML.includes('Book now'));
    });

    test('invalid stays (31 nights, past) render the rule message instead of prices', () => {
        const s = makeSandbox({ apiUrl: 'https://w.example' });
        s.select(plus(10), plus(41));
        assert.equal(s.run('renderDirectPriceCalculator(currentProperty, "")'), true);
        assert.ok(s.elements['price-calculator'].innerHTML.includes('cannot be booked online'));
        s.select(plus(-5), plus(-2));
        assert.equal(s.run('renderDirectPriceCalculator(currentProperty, "")'), true);
        assert.ok(s.elements['price-calculator'].innerHTML.includes('in the past'));
    });

    test('property without direct booking falls through (returns false)', () => {
        const s = makeSandbox({ apiUrl: 'https://w.example' });
        s.select(plus(90), plus(93), 1);
        assert.equal(s.run('renderDirectPriceCalculator(currentProperty, "")'), false);
    });

    test('booking window: quote comes from the Worker, form renders; same-day shows message', async () => {
        const s = makeSandbox({ apiUrl: 'https://w.example', fetchImpl: workerFetch });
        s.select(plus(90), plus(93));
        assert.equal(s.run('showDirectBookingModal()'), true);
        await new Promise((r) => setTimeout(r, 200));
        const body = s.elements['dbk-body'].innerHTML;
        const exp = expected(4, plus(90), plus(93));
        assert.ok(body.includes('Continue to secure payment'), body.slice(0, 300));
        assert.ok(body.includes(pricing.formatMoney(exp.card.totalCents)), 'card total');
        assert.ok(body.includes(pricing.formatMoney(Math.ceil(exp.card.totalCents / 2))), 'deposit on the button');
        for (const id of ['dbk-name', 'dbk-email', 'dbk-phone', 'dbk-guests', 'dbk-age', 'dbk-agree', 'dbk-sign', 'dbk-website']) {
            assert.ok(body.includes(`id="${id}"`), id);
        }
        // acceptance statements on screen are the ones the Worker stores
        assert.ok(body.includes('I confirm I am 25 years of age or older'));
        assert.ok(body.includes('I have read and agree to this Rental Agreement and the cancellation policy.'));
        assert.ok(!/NaN|undefined/.test(body));

        const s2 = makeSandbox({ apiUrl: 'https://w.example', fetchImpl: workerFetch });
        s2.select(TODAY, plus(2));
        s2.run('showDirectBookingModal()');
        await new Promise((r) => setTimeout(r, 200));
        assert.ok(s2.elements['dbk-body'].innerHTML.includes('Same-day stays cannot be booked online'));
    });

    test('the booking form shows the full agreement for the chosen condo', async () => {
        for (const [id, mustHave, mustNot] of [[4, ['Tidewater Beach Resort', 'designated chute', '$54.04'], ['Seascape', '2111']], [5, ['Seascape Resort', 'washer and dryer', 'Boats, trailers, RVs'], ['Tidewater', '$54.04', '811A']]]) {
            const s = makeSandbox({ apiUrl: 'https://w.example', fetchImpl: workerFetch });
            s.select(plus(90), plus(93), id);
            s.run('showDirectBookingModal()');
            await new Promise((r) => setTimeout(r, 200));
            const body = s.elements['dbk-body'].innerHTML;
            assert.ok(body.includes('Vacation Rental Agreement:'), `property ${id} full agreement`);
            for (const t of mustHave) assert.ok(body.includes(t), `${id} should mention ${t}`);
            for (const t of mustNot) assert.ok(!body.includes(t), `${id} must not mention ${t}`);
            assert.ok(body.includes('$300.00'), 'deposit amount');
            assert.ok(body.includes('Full refund if you cancel 60 or more days'), 'cancellation policy text');
            assert.ok(!/NaN|undefined|\[object/.test(body), 'no broken placeholders');
        }
    });

    test('card submit posts to the Worker and redirects to Stripe Checkout', async () => {
        const s = makeSandbox({ apiUrl: 'https://w.example', fetchImpl: workerFetch });
        s.select(plus(90), plus(93));
        s.run('showDirectBookingModal()');
        await new Promise((r) => setTimeout(r, 200));
        Object.assign(s.el('dbk-name'), { value: 'Jane Tester' });
        Object.assign(s.el('dbk-email'), { value: 'jane@example.com' });
        Object.assign(s.el('dbk-phone'), { value: '(555) 123-4567' });
        Object.assign(s.el('dbk-sign'), { value: 'Jane Tester' });
        Object.assign(s.el('dbk-guests'), { value: '2' });
        Object.assign(s.el('dbk-website'), { value: '' });
        Object.assign(s.el('dbk-age'), { checked: true });
        Object.assign(s.el('dbk-agree'), { checked: true });
        await s.run('dbkSubmit({ preventDefault() {} })');
        assert.match(s.sandbox.location.href, /^https:\/\/checkout\.stripe\.com\//);
        assert.equal(s.tracked[0][0], 'InitiateCheckout');
        const row = await h.env.DB.prepare('SELECT * FROM bookings').first();
        assert.equal(row.status, 'pending_payment');
        assert.equal(row.check_in, plus(90));
        assert.equal(row.guests, 2);
        assert.ok(JSON.parse(row.agreement_json).over25 === true);
    });

    test('submit validation blocks before any request (unchecked age box)', async () => {
        let calls = 0;
        const s = makeSandbox({ apiUrl: 'https://w.example', fetchImpl: async (u, i) => { if (String(u).includes('/api/book')) calls++; return workerFetch(u, i); } });
        s.select(plus(90), plus(93));
        s.run('showDirectBookingModal()');
        await new Promise((r) => setTimeout(r, 200));
        Object.assign(s.el('dbk-name'), { value: 'Jane Tester' });
        Object.assign(s.el('dbk-email'), { value: 'jane@example.com' });
        Object.assign(s.el('dbk-phone'), { value: '5551234567' });
        Object.assign(s.el('dbk-sign'), { value: 'Jane Tester' });
        Object.assign(s.el('dbk-age'), { checked: false });
        Object.assign(s.el('dbk-agree'), { checked: true });
        await s.run('dbkSubmit({ preventDefault() {} })');
        assert.equal(calls, 0);
        assert.ok(s.el('dbk-status').textContent.includes('25 or older'));
    });

    test('transfer submit shows handles and the "not held" warning', async () => {
        const s = makeSandbox({ apiUrl: 'https://w.example', fetchImpl: workerFetch });
        s.select(plus(90), plus(93));
        s.run('showDirectBookingModal()');
        await new Promise((r) => setTimeout(r, 200));
        s.sandbox.document.querySelector = () => ({ value: 'transfer' });
        s.run('dbkMethodChanged()');
        const exp = expected(4, plus(90), plus(93));
        assert.ok(s.el('dbk-summary').innerHTML.includes(pricing.formatMoney(exp.transfer.totalCents)), 'transfer price shown after choosing transfer');
        assert.ok(s.el('dbk-submit').textContent.includes('Request to book'));
        const summary = s.el('dbk-summary').innerHTML;
        assert.ok(summary.includes('Refundable damage deposit') && summary.includes('$300.00') && summary.includes('not part of the total'), 'deposit row in the summary');
        Object.assign(s.el('dbk-name'), { value: 'Jane Tester' });
        Object.assign(s.el('dbk-email'), { value: 'jane@example.com' });
        Object.assign(s.el('dbk-phone'), { value: '5551234567' });
        Object.assign(s.el('dbk-sign'), { value: 'Jane Tester' });
        Object.assign(s.el('dbk-guests'), { value: '3' });
        Object.assign(s.el('dbk-website'), { value: '' });
        Object.assign(s.el('dbk-age'), { checked: true });
        Object.assign(s.el('dbk-agree'), { checked: true });
        await s.run('dbkSubmit({ preventDefault() {} })');
        const body = s.el('dbk-body').innerHTML;
        for (const t of ['281-706-1652', '@Simone-Khalil', '$SimoneKhalil', 'not held', '$300.00', 'Refundable damage deposit']) assert.ok(body.includes(t), t);
        const row = await h.env.DB.prepare('SELECT * FROM bookings').first();
        assert.equal(row.status, 'transfer_request');
        assert.ok(body.includes(row.id));
        assert.equal(s.tracked[0][0], 'Lead');
        assert.equal(row.total_cents, exp.transfer.totalCents);
        // transfer request left the dates open
        assert.deepEqual((await (await workerFetch('https://w.example/api/availability/4', {})).json()).dates, []);
        void getRow;
    });

    test('dbkFetchDirectBlocks reads the Worker availability feed', async () => {
        const s = makeSandbox({ apiUrl: 'https://w.example', fetchImpl: workerFetch });
        const { insertBooking } = await import('./support/harness.js');
        await insertBooking(h.env, { check_in: plus(90), check_out: plus(92) });
        const dates = await s.run('dbkFetchDirectBlocks(4)');
        assert.deepEqual(Array.from(dates), [plus(90), plus(91)]);
        assert.deepEqual(Array.from(await makeSandbox({}).run('dbkFetchDirectBlocks(4)')), []);
    });
});
