import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import pricing from '../../shared/booking-pricing.js';
import { getProperty } from '../src/properties.js';
import { fmtDateLong, fmtMoney } from '../src/util.js';
import { insertBlockingBookingAtomic } from '../src/availability.js';
import { icalLink } from '../src/links.js';
import {
    SKIP_REASON, TODAY, plus, makeHarness, defaultPrices, post, get, bookBody, signedWebhook,
    sessionCompletedEvent, getRow, insertBooking, ics, FEED_URLS, EMPTY_ICS, centralDate
} from './support/harness.js';
import { runScheduled } from '../src/cron.js';

const OWNER = 'FloridaRental2020@gmail.com';

describe('worker API flows (in-memory D1, fake Stripe/Resend/OTA)', { skip: SKIP_REASON }, () => {
    let h;
    beforeEach(() => {
        h = makeHarness();
    });
    afterEach(() => h.restore());

    const call = (req) => worker.fetch(req, h.env, h.ctx);
    const json = async (res) => res.json();
    const expectedQuote = (propertyId, checkIn, checkOut) =>
        pricing.computeQuote({ property: getProperty(propertyId), prices: defaultPrices().prices, checkIn, checkOut, today: TODAY });

    async function bookCard(over = {}) {
        const res = await call(post('/api/book', bookBody(over)));
        const body = await json(res);
        return { res, body };
    }
    async function bookTransfer(over = {}) {
        return bookCard({ method: 'transfer', ...over });
    }
    async function paidCardBooking(over = {}) {
        const { body } = await bookCard(over);
        assert.equal(body.ok, true, JSON.stringify(body));
        const row = await getRow(h.env, body.bookingId);
        const wh = await call(signedWebhook(h.env, sessionCompletedEvent(row)));
        assert.equal(wh.status, 200);
        return getRow(h.env, body.bookingId);
    }
    const attachmentIsPdf = (att) => {
        const bytes = Buffer.from(att.content, 'base64');
        return bytes.subarray(0, 5).toString('latin1') === '%PDF-' && bytes.subarray(-6).toString('latin1') === '%%EOF\n';
    };

    // ------------------------------------------------------------ a. quote
    describe('a. POST /api/quote', () => {
        test('same-day check-in => 422 same_day', async () => {
            const res = await call(post('/api/quote', { propertyId: 4, checkIn: TODAY, checkOut: plus(2) }));
            assert.equal(res.status, 422);
            const b = await json(res);
            assert.equal(b.ok, false);
            assert.equal(b.code, 'same_day');
        });

        test('tomorrow is OK and returns card + transfer totals', async () => {
            const res = await call(post('/api/quote', { propertyId: 4, checkIn: plus(1), checkOut: plus(4) }));
            assert.equal(res.status, 200);
            const b = await json(res);
            const exp = expectedQuote(4, plus(1), plus(4));
            assert.equal(b.ok, true);
            assert.equal(b.quote.card.totalCents, exp.card.totalCents);
            assert.equal(b.quote.transfer.totalCents, exp.transfer.totalCents);
            assert.ok(b.quote.card.totalCents > b.quote.transfer.totalCents);
            assert.equal(b.quote.nights, 3);
            // 3 nights x $200 + $100 uplift (property 4)
            assert.equal(b.quote.transfer.nightlyCents, 70000);
            // inside the 60-day window => pay in full
            assert.equal(b.quote.scheduleCard.full, true);
        });

        test('GET works too; unknown property 404; min-stay and bad dates are 422', async () => {
            const g = await call(get(`/api/quote?propertyId=5&checkIn=${plus(10)}&checkOut=${plus(12)}`));
            assert.equal(g.status, 200);
            const bad = await call(post('/api/quote', { propertyId: 1, checkIn: plus(10), checkOut: plus(12) }));
            assert.equal(bad.status, 404);
            const min = await call(post('/api/quote', { propertyId: 4, checkIn: plus(300), checkOut: plus(301) }));
            assert.equal(min.status, 422);
            assert.equal((await json(min)).code, 'min_stay');
            const past = await call(post('/api/quote', { propertyId: 4, checkIn: plus(-3), checkOut: plus(2) }));
            assert.equal((await json(past)).code, 'past');
            const garbage = await call(post('/api/quote', { propertyId: 4, checkIn: 'x', checkOut: 'y' }));
            assert.equal((await json(garbage)).code, 'bad_dates');
        });

        test('CORS only for SITE_ORIGIN', async () => {
            const ok = await call(get('/api/health', { Origin: 'https://stayatflorida.com' }));
            assert.equal(ok.headers.get('Access-Control-Allow-Origin'), 'https://stayatflorida.com');
            const no = await call(get('/api/health', { Origin: 'https://evil.example' }));
            assert.equal(no.headers.get('Access-Control-Allow-Origin'), null);
            const pre = await call(new Request('https://w.example/api/book', { method: 'OPTIONS', headers: { Origin: 'https://stayatflorida.com' } }));
            assert.equal(pre.status, 204);
            assert.equal(pre.headers.get('Access-Control-Allow-Origin'), 'https://stayatflorida.com');
        });
    });

    // ------------------------------------------------------------ b. card booking
    describe('b. POST /api/book (card)', () => {
        test('missing LINK_SECRET => 503 not_configured, nothing inserted, no Stripe call', async () => {
            delete h.env.LINK_SECRET;
            const { res, body } = await bookCard();
            assert.equal(res.status, 503);
            assert.equal(body.ok, false);
            assert.equal(body.code, 'not_configured');
            assert.equal(h.stripe.length, 0);
            const rows = await h.env.DB.prepare('SELECT COUNT(*) AS n FROM bookings').first();
            assert.equal(rows.n, 0);
        });

        test('inserts pending_payment row and creates a Stripe session for the 50% deposit', async () => {
            const { res, body } = await bookCard();
            assert.equal(res.status, 200, JSON.stringify(body));
            assert.equal(body.ok, true);
            assert.equal(body.method, 'card');
            assert.match(body.url, /^https:\/\/checkout\.stripe\.com\//);

            const row = await getRow(h.env, body.bookingId);
            assert.equal(row.status, 'pending_payment');
            assert.equal(row.payment_method, 'card');
            assert.ok(row.hold_expires_at > new Date().toISOString());
            assert.equal(row.guest_email, 'jane@example.com');
            assert.equal(row.balance_status, 'scheduled');
            assert.equal(row.balance_due_date, plus(90 - pricing.BALANCE_DAYS_BEFORE_CHECKIN));

            const exp = expectedQuote(4, plus(90), plus(93));
            assert.equal(row.total_cents, exp.card.totalCents);
            assert.equal(row.pay_now_cents, Math.ceil(exp.card.totalCents / 2));
            assert.equal(row.balance_cents, exp.card.totalCents - row.pay_now_cents);
            assert.equal(row.security_deposit_cents, 30000);

            const sessions = h.stripeCalls('POST', /^\/checkout\/sessions$/);
            assert.equal(sessions.length, 1);
            const p = sessions[0].params;
            assert.equal(Number(p['line_items[0][price_data][unit_amount]']), row.pay_now_cents);
            assert.equal(p['payment_intent_data[setup_future_usage]'], 'off_session');
            assert.equal(p.customer_creation, 'always');
            assert.equal(p.mode, 'payment');
            assert.equal(p['metadata[booking_id]'], body.bookingId);
            assert.equal(p.customer_email, 'jane@example.com');
            assert.ok(Number(p.expires_at) - Date.now() / 1000 >= 30 * 60, 'Stripe needs expires_at >= 30 min out');
            assert.equal(row.stripe_session_id, 'cs_test_1');
            // the 50% includes tax (it is half the tax-inclusive total)
            assert.ok(row.pay_now_cents > exp.card.subtotalCents / 2);
        });

        test('inside the 60-day window the guest pays in full', async () => {
            const { body } = await bookCard({ checkIn: plus(20), checkOut: plus(23) });
            const row = await getRow(h.env, body.bookingId);
            assert.equal(row.pay_now_cents, row.total_cents);
            assert.equal(row.balance_cents, 0);
            assert.equal(row.balance_status, 'none');
            assert.equal(row.balance_due_date, null);
        });

        test('exactly 60 days out is paid in full; 61 days out is a deposit', async () => {
            const a = (await bookCard({ checkIn: plus(60), checkOut: plus(61) })).body;
            const b = (await bookCard({ checkIn: plus(61), checkOut: plus(62), guest: { name: 'Other Guest', email: 'o@example.com', phone: '555-000-1111' } })).body;
            assert.equal((await getRow(h.env, a.bookingId)).balance_cents, 0);
            assert.ok((await getRow(h.env, b.bookingId)).balance_cents > 0);
        });

        test('overlapping card booking => 409 dates_taken; back-to-back is allowed', async () => {
            const first = await bookCard();
            assert.equal(first.res.status, 200);
            const overlap = await bookCard({ checkIn: plus(92), checkOut: plus(95), guest: { name: 'Bob Two', email: 'b@example.com', phone: '555-222-3333' } });
            assert.equal(overlap.res.status, 409);
            assert.equal(overlap.body.code, 'dates_taken');
            const inside = await bookCard({ checkIn: plus(91), checkOut: plus(92), guest: { name: 'Bob Two', email: 'b@example.com', phone: '555-222-3333' } });
            assert.equal(inside.res.status, 409);
            const adjacent = await bookCard({ checkIn: plus(93), checkOut: plus(95), guest: { name: 'Bob Two', email: 'b@example.com', phone: '555-222-3333' } });
            assert.equal(adjacent.res.status, 200, JSON.stringify(adjacent.body));
            const before = await bookCard({ checkIn: plus(87), checkOut: plus(90), guest: { name: 'Cy Three', email: 'c@example.com', phone: '555-333-4444' } });
            assert.equal(before.res.status, 200, JSON.stringify(before.body));
            // different property is unaffected
            const other = await bookCard({ propertyId: 5 });
            assert.equal(other.res.status, 200);
        });

        test('two simultaneous requests for the same dates: exactly one wins (atomic insert)', async () => {
            const mk = (n) => post('/api/book', bookBody({ guest: { name: `Guest ${n}`, email: `g${n}@example.com`, phone: '555-123-456' + n } }));
            const results = await Promise.all([call(mk(1)), call(mk(2)), call(mk(3))]);
            const statuses = results.map((r) => r.status).sort();
            assert.deepEqual(statuses, [200, 409, 409]);
            const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM bookings WHERE status = 'pending_payment'").first();
            assert.equal(n.n, 1);
        });

        test('insertBlockingBookingAtomic refuses a conflicting row even when the pre-check was skipped', async () => {
            await bookCard();
            const base = {
                id: 'SAF-RACE01', property_id: 4, check_in: plus(91), check_out: plus(94), nights: 3, guests: 2,
                status: 'pending_payment', payment_method: 'card', guest_name: 'X Y', guest_email: 'x@example.com', guest_phone: '5551234567',
                price_json: '{}', total_cents: 1, pay_now_cents: 1, agreement_json: '{}', hold_expires_at: new Date(Date.now() + 600000).toISOString(),
                created_at: new Date().toISOString()
            };
            assert.equal(await insertBlockingBookingAtomic(h.env, base), false);
            assert.equal(await insertBlockingBookingAtomic(h.env, { ...base, check_in: plus(100), check_out: plus(102) }), true);
        });

        test('expired hold no longer blocks', async () => {
            const first = await bookCard();
            await h.env.DB.prepare('UPDATE bookings SET hold_expires_at = ? WHERE id = ?').bind(new Date(Date.now() - 60000).toISOString(), first.body.bookingId).run();
            const again = await bookCard({ guest: { name: 'Bob Two', email: 'b@example.com', phone: '555-222-3333' } });
            assert.equal(again.res.status, 200);
        });

        test('dates blocked by an OTA feed => 409 (either feed)', async () => {
            h.feeds[FEED_URLS[4][0]] = ics([{ start: plus(100), end: plus(102) }]);
            const a = await bookCard({ checkIn: plus(99), checkOut: plus(101) });
            assert.equal(a.res.status, 409);
            assert.equal(a.body.code, 'dates_taken');
            h.feeds[FEED_URLS[4][1]] = ics([{ start: plus(80), end: plus(81) }]);
            const b = await bookCard({ checkIn: plus(80), checkOut: plus(82) });
            assert.equal(b.res.status, 409);
            // the checkout day of an OTA stay is free
            const c = await bookCard({ checkIn: plus(102), checkOut: plus(104) });
            assert.equal(c.res.status, 200, JSON.stringify(c.body));
            // transfer requests are refused for taken dates too
            const t = await bookTransfer({ checkIn: plus(100), checkOut: plus(101) });
            assert.equal(t.res.status, 409);
        });

        test('OTA feed fails with no cached copy => 503 availability_unknown, nothing inserted', async () => {
            h.feeds[FEED_URLS[4][1]] = new Error('network down');
            const r = await bookCard();
            assert.equal(r.res.status, 503);
            assert.equal(r.body.code, 'availability_unknown');
            const n = await h.env.DB.prepare('SELECT COUNT(*) AS n FROM bookings').first();
            assert.equal(n.n, 0);
            h.feeds[FEED_URLS[4][1]] = 500;
            assert.equal((await bookCard()).res.status, 503);
        });

        test('feed failure falls back to the last good copy (<= 90 min), but not a stale one', async () => {
            h.feeds[FEED_URLS[4][0]] = ics([{ start: plus(90), end: plus(92) }]);
            assert.equal((await bookCard({ checkIn: plus(120), checkOut: plus(122) })).res.status, 200); // fills the cache
            h.feeds[FEED_URLS[4][0]] = new Error('down');
            // cached block still applies
            assert.equal((await bookCard({ checkIn: plus(91), checkOut: plus(93) })).res.status, 409);
            // cached copy still lets other dates through
            assert.equal((await bookCard({ checkIn: plus(130), checkOut: plus(132) })).res.status, 200);
            // age the cache beyond 90 minutes
            await h.env.DB.prepare('UPDATE ota_cache SET fetched_at = ?').bind(new Date(Date.now() - 100 * 60000).toISOString()).run();
            assert.equal((await bookCard({ checkIn: plus(140), checkOut: plus(142) })).res.status, 503);
        });

        test('without feed secrets the site availability file is used', async () => {
            const h2 = makeHarness({ CALENDAR_FEEDS_JSON: '' });
            try {
                h2.siteAvailability[4] = [plus(90)];
                const r = await worker.fetch(post('/api/book', bookBody()), h2.env, h2.ctx);
                assert.equal(r.status, 409);
                const r2 = await worker.fetch(post('/api/book', bookBody({ checkIn: plus(91), checkOut: plus(93) })), h2.env, h2.ctx);
                assert.equal(r2.status, 200);
            } finally {
                h2.restore();
                h.install();
            }
        });

        test('input validation', async () => {
            const cases = [
                [{ agreement: { typedName: 'Jane Tester', over25: false, accepted: true } }, 'age'],
                [{ agreement: { typedName: 'Jane Tester', over25: true, accepted: false } }, 'agreement'],
                [{ agreement: { typedName: '', over25: true, accepted: true } }, 'agreement'],
                [{ guest: { name: 'Jane', email: 'not-an-email', phone: '555-123-4567' } }, 'bad_email'],
                [{ guest: { name: 'Jane', email: 'j@example.com', phone: '12' } }, 'bad_phone'],
                [{ guests: 9 }, 'bad_guests'],
                [{ guests: 0 }, 'bad_guests'],
                [{ method: 'bitcoin' }, 'bad_method'],
                [{ website: 'http://spam.example' }, 'bot'],
                [{ propertyId: 5, guests: 7 }, 'bad_guests']
            ];
            for (const [over, code] of cases) {
                const { res, body } = await bookCard(over);
                assert.equal(res.status, 400, `${code}: ${JSON.stringify(body)}`);
                assert.equal(body.code, code);
            }
            const same = await bookCard({ checkIn: TODAY, checkOut: plus(2) });
            assert.equal(same.res.status, 422);
            assert.equal(same.body.code, 'same_day');
            const bad = await call(new Request('https://w.example/api/book', { method: 'POST', body: 'not json' }));
            assert.equal(bad.status, 400);
            const n = await h.env.DB.prepare('SELECT COUNT(*) AS n FROM bookings').first();
            assert.equal(n.n, 0);
        });

        test('HTML angle brackets are stripped from the guest name before storage (owner alerts embed it)', async () => {
            const { body } = await bookTransfer({ guest: { name: '<a href="http://evil.example">Bob</a> Smith', email: 'b@example.com', phone: '555-123-4567' }, agreement: { typedName: '<b>Bob Smith</b>', over25: true, accepted: true } });
            const row = await getRow(h.env, body.bookingId);
            assert.ok(!/[<>]/.test(row.guest_name), row.guest_name);
            assert.ok(!/[<>]/.test(row.agreement_json));
            assert.ok(row.guest_name.includes('Bob'));
        });

        test('Stripe session failure marks the booking failed and frees the dates', async () => {
            h.stripeBehavior.failSession = true;
            const r = await bookCard();
            assert.equal(r.res.status, 502);
            assert.equal((await getRow(h.env, (await h.env.DB.prepare('SELECT id FROM bookings').first()).id)).status, 'failed');
            h.stripeBehavior.failSession = false;
            assert.equal((await bookCard()).res.status, 200);
        });

        test('rate limit per IP (12/hour)', async () => {
            for (let i = 0; i < 12; i++) {
                await insertBooking(h.env, { check_in: plus(200 + i * 3), check_out: plus(201 + i * 3), status: 'expired', client_ip: '203.0.113.9' });
            }
            const r = await bookCard();
            assert.equal(r.res.status, 429);
        });

        test('availability endpoint lists held and confirmed nights only', async () => {
            await bookCard();
            await bookTransfer({ checkIn: plus(100), checkOut: plus(102) });
            const res = await call(get('/api/availability/4'));
            const b = await json(res);
            assert.deepEqual(b.dates, [plus(90), plus(91), plus(92)]);
            assert.equal((await call(get('/api/availability/9'))).status, 404);
        });
    });

    // ------------------------------------------------------------ c. webhook
    describe('c. Stripe webhook checkout.session.completed', () => {
        test('confirms booking, saves card + customer, emails guest (PDF) and owner (all details)', async () => {
            const { body } = await bookCard();
            const before = await getRow(h.env, body.bookingId);
            const res = await call(signedWebhook(h.env, sessionCompletedEvent(before)));
            assert.equal(res.status, 200);

            const row = await getRow(h.env, body.bookingId);
            assert.equal(row.status, 'confirmed');
            assert.equal(row.paid_cents, row.pay_now_cents);
            assert.equal(row.stripe_customer_id, 'cus_test_1');
            assert.equal(row.stripe_payment_method_id, 'pm_test_1');
            assert.equal(row.stripe_payment_intent_id, 'pi_dep_1');
            assert.equal(row.hold_expires_at, null);
            assert.ok(row.agreement_json.includes('Jane Tester'));

            const guestMail = h.emails.filter((e) => e.to.includes('jane@example.com'));
            const ownerMail = h.emails.filter((e) => e.to.includes(OWNER));
            assert.equal(guestMail.length, 1);
            assert.equal(ownerMail.length, 1);
            assert.match(guestMail[0].subject, /Booking confirmed/);
            assert.equal(guestMail[0].attachments.length, 1);
            assert.equal(guestMail[0].attachments[0].filename, `Rental-Agreement-${row.id}.pdf`);
            assert.ok(attachmentIsPdf(guestMail[0].attachments[0]));
            assert.equal(guestMail[0].reply_to, OWNER);

            const o = ownerMail[0];
            assert.match(o.subject, new RegExp(`^New booking: Jane Tester - Twenty First, .* \\(3 nights\\) \\[${row.id}\\]$`));
            for (const needle of [
                'Jane Tester', '(555) 123-4567', 'jane@example.com',
                fmtDateLong(row.check_in), fmtDateLong(row.check_out),
                fmtMoney(row.total_cents), fmtMoney(row.pay_now_cents), fmtMoney(row.balance_cents),
                'Signed by', '25 or older: yes', `/admin/b/${row.id}?t=`
            ]) {
                assert.ok(o.html.includes(needle), `owner email missing "${needle}"`);
            }
            assert.ok(attachmentIsPdf(o.attachments[0]));
            assert.equal(o.reply_to, 'jane@example.com');
            assert.equal(h.mail(/conflict|CHECK DATES/i).length, 0);
            // the Stripe payment method lookup used the payment intent
            assert.equal(h.stripeCalls('GET', /^\/payment_intents\/pi_dep_1$/).length, 1);
        });

        test('replaying the same webhook is idempotent (no duplicate emails or changes)', async () => {
            const row = await paidCardBooking();
            const count = h.emails.length;
            const snapshot = JSON.stringify(row);
            const again = await call(signedWebhook(h.env, sessionCompletedEvent(row)));
            assert.equal(again.status, 200);
            assert.equal(h.emails.length, count);
            assert.equal(JSON.stringify(await getRow(h.env, row.id)), snapshot);
        });

        test('two identical webhooks delivered at the same time still send one set of emails', async () => {
            const { body } = await bookCard();
            const row = await getRow(h.env, body.bookingId);
            const rs = await Promise.all([
                call(signedWebhook(h.env, sessionCompletedEvent(row))),
                call(signedWebhook(h.env, sessionCompletedEvent(row)))
            ]);
            assert.deepEqual(rs.map((r) => r.status), [200, 200]);
            assert.equal(h.emails.filter((e) => e.to.includes('jane@example.com')).length, 1, 'guest emails');
            assert.equal(h.emails.filter((e) => e.to.includes(OWNER)).length, 1, 'owner emails');
        });

        test('bad signature, wrong secret, stale timestamp, no header => 400, nothing changes', async () => {
            const { body } = await bookCard();
            const row = await getRow(h.env, body.bookingId);
            const ev = sessionCompletedEvent(row);
            assert.equal((await call(signedWebhook(h.env, ev, { secret: 'whsec_other' }))).status, 400);
            assert.equal((await call(signedWebhook(h.env, ev, { t: Math.floor(Date.now() / 1000) - 3600 }))).status, 400);
            const raw = JSON.stringify(ev);
            const bad = new Request('https://w.example/api/webhook/stripe', { method: 'POST', headers: { 'Stripe-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` }, body: raw });
            assert.equal((await call(bad)).status, 400);
            const none = new Request('https://w.example/api/webhook/stripe', { method: 'POST', body: raw });
            assert.equal((await call(none)).status, 400);
            assert.equal((await getRow(h.env, row.id)).status, 'pending_payment');
            assert.equal(h.emails.length, 0);
        });

        test('amount mismatch alerts owner but still confirms', async () => {
            const { body } = await bookCard();
            const row = await getRow(h.env, body.bookingId);
            await call(signedWebhook(h.env, sessionCompletedEvent(row, { amount_total: row.pay_now_cents - 100 })));
            assert.equal((await getRow(h.env, row.id)).status, 'confirmed');
            assert.equal(h.mail(/CHECK AMOUNT/).length, 1);
        });

        test('unpaid session and unknown booking are ignored safely', async () => {
            const { body } = await bookCard();
            const row = await getRow(h.env, body.bookingId);
            assert.equal((await call(signedWebhook(h.env, sessionCompletedEvent(row, { payment_status: 'unpaid' })))).status, 200);
            assert.equal((await getRow(h.env, row.id)).status, 'pending_payment');
            const unknown = sessionCompletedEvent(row, { metadata: { booking_id: 'SAF-NOPE', type: 'deposit' } });
            assert.equal((await call(signedWebhook(h.env, unknown))).status, 200);
            assert.equal(h.emails.length, 0);
        });

        test('checkout.session.expired frees the hold', async () => {
            const { body } = await bookCard();
            const ev = { id: 'evt_x', type: 'checkout.session.expired', data: { object: { id: 'cs_test_1', metadata: { booking_id: body.bookingId } } } };
            assert.equal((await call(signedWebhook(h.env, ev))).status, 200);
            assert.equal((await getRow(h.env, body.bookingId)).status, 'expired');
            assert.equal((await bookCard()).res.status, 200);
        });

        test('payment arriving after the hold lapsed (but dates still free) still confirms', async () => {
            const { body } = await bookCard();
            await h.env.DB.prepare("UPDATE bookings SET status = 'expired', hold_expires_at = NULL WHERE id = ?").bind(body.bookingId).run();
            const row = await getRow(h.env, body.bookingId);
            await call(signedWebhook(h.env, sessionCompletedEvent(row)));
            assert.equal((await getRow(h.env, row.id)).status, 'confirmed');
            assert.equal(h.mail(/CHECK DATES/).length, 0);
        });

        test('dispute opens an owner alert', async () => {
            const ev = { id: 'evt_d', type: 'charge.dispute.created', data: { object: { amount: 5000, charge: 'ch_1', reason: 'fraudulent', metadata: {} } } };
            assert.equal((await call(signedWebhook(h.env, ev))).status, 200);
            assert.equal(h.mail(/DISPUTE/, OWNER).length, 1);
        });
    });

    // ------------------------------------------------------------ pay-balance link
    describe('pay-balance link', () => {
        test('valid token redirects to a Stripe session for the balance; webhook marks paid + receipts', async () => {
            const row = await paidCardBooking();
            h.emails.length = 0;
            const { payBalanceLink } = await import('../src/links.js');
            const link = await payBalanceLink(h.env, null, row.id);
            const res = await call(get(link.replace('https://w.example', '')));
            assert.equal(res.status, 303);
            assert.match(res.headers.get('location'), /checkout\.stripe\.com/);
            const s = h.stripeCalls('POST', /checkout\/sessions/).at(-1).params;
            assert.equal(Number(s['line_items[0][price_data][unit_amount]']), row.balance_cents);
            assert.equal(s['metadata[type]'], 'balance');
            assert.equal(s.customer, 'cus_test_1');

            const ev = sessionCompletedEvent(row, { amount_total: row.balance_cents, payment_intent: 'pi_bal_1', metadata: { booking_id: row.id, type: 'balance' } });
            assert.equal((await call(signedWebhook(h.env, ev))).status, 200);
            const paid = await getRow(h.env, row.id);
            assert.equal(paid.balance_status, 'paid');
            assert.equal(paid.paid_cents, row.paid_cents + row.balance_cents);
            assert.equal(h.mail(/Receipt: balance paid/, 'jane@example.com').length, 1);
            assert.equal(h.mail(/Balance paid/, OWNER).length, 1);
            // replay
            await call(signedWebhook(h.env, ev));
            assert.equal(h.mail(/Receipt: balance paid/).length, 1);
            // link now says already paid
            const again = await call(get(link.replace('https://w.example', '')));
            assert.equal(again.status, 200);
        });

        test('duplicate simultaneous balance webhooks count the payment once', async () => {
            const row = await paidCardBooking();
            h.emails.length = 0;
            const ev = sessionCompletedEvent(row, { amount_total: row.balance_cents, payment_intent: 'pi_bal_2', metadata: { booking_id: row.id, type: 'balance' } });
            await Promise.all([call(signedWebhook(h.env, ev)), call(signedWebhook(h.env, ev))]);
            const paid = await getRow(h.env, row.id);
            assert.equal(paid.paid_cents, row.paid_cents + row.balance_cents);
            assert.equal(h.mail(/Receipt: balance paid/).length, 1);
        });

        test('wrong token => 404', async () => {
            const row = await paidCardBooking();
            const res = await call(get(`/pay-balance/${row.id}?t=deadbeef`));
            assert.equal(res.status, 404);
        });
    });

    // ------------------------------------------------------------ e. transfer
    describe('e. transfer requests and admin page', () => {
        const adminTokenFrom = (mail) => {
            const m = /\/admin\/b\/(SAF-[A-Z0-9]+)\?t=([a-f0-9]+)/.exec(mail.html);
            assert.ok(m, 'admin link missing from owner email');
            return { id: m[1], token: m[2] };
        };
        const adminPost = (id, token, action, extra = {}) =>
            new Request(`https://w.example/admin/b/${id}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ t: token, action, ...extra })
            });

        test('creates transfer_request, does not block, emails guest handles + owner admin link', async () => {
            const { res, body } = await bookTransfer();
            assert.equal(res.status, 200, JSON.stringify(body));
            assert.equal(body.method, 'transfer');
            const row = await getRow(h.env, body.bookingId);
            assert.equal(row.status, 'transfer_request');
            assert.equal(row.hold_expires_at, null);
            assert.equal(row.balance_status, 'manual');
            const exp = expectedQuote(4, plus(90), plus(93));
            assert.equal(row.total_cents, exp.transfer.totalCents, 'transfer uses the transfer price');
            assert.equal(body.payNowCents, Math.ceil(exp.transfer.totalCents / 2));
            assert.equal(h.stripe.length, 0, 'no Stripe calls for transfers');

            // Does not block: availability empty, and a card booking for the same dates succeeds.
            assert.deepEqual((await json(await call(get('/api/availability/4')))).dates, []);
            const card = await bookCard({ guest: { name: 'Card Guest', email: 'card@example.com', phone: '555-777-8888' } });
            assert.equal(card.res.status, 200, JSON.stringify(card.body));

            const guest = h.mail(/Next step: pay by Zelle/, 'jane@example.com')[0];
            assert.ok(guest, 'guest instructions email');
            for (const handle of ['281-706-1652', '@Simone-Khalil', '$SimoneKhalil']) assert.ok(guest.html.includes(handle), handle);
            assert.ok(guest.html.includes(row.id));
            assert.ok(guest.html.includes('not held'));
            assert.equal(guest.attachments.length, 1);

            const owner = h.mail(/^Transfer request:/, OWNER)[0];
            assert.ok(owner, 'owner transfer request email');
            assert.ok(owner.html.includes('Jane Tester') && owner.html.includes('(555) 123-4567'));
            const { id } = adminTokenFrom(owner);
            assert.equal(id, row.id);
            assert.ok(owner.html.includes('Nothing is blocked yet'));
        });

        test('admin GET: valid token renders, invalid/missing/other-booking token 403, unknown booking 404', async () => {
            const { body } = await bookTransfer();
            const { id, token } = adminTokenFrom(h.mail(/^Transfer request:/)[0]);
            const ok = await call(get(`/admin/b/${id}?t=${token}`));
            assert.equal(ok.status, 200);
            const html = await ok.text();
            assert.ok(html.includes('Mark ') && html.includes('as paid'));
            assert.ok(html.includes('Jane Tester'));
            assert.equal((await call(get(`/admin/b/${id}?t=${'0'.repeat(40)}`))).status, 403);
            assert.equal((await call(get(`/admin/b/${id}`))).status, 403);
            assert.equal((await call(get(`/admin/b/SAF-NOBODY?t=${token}`))).status, 403);
            assert.equal(body.bookingId, id);
            const other = await insertBooking(h.env, { check_in: plus(10), check_out: plus(12) });
            assert.equal((await call(get(`/admin/b/${other.id}?t=${token}`))).status, 403);
        });

        test('mark_paid => confirmed, blocks dates, guest confirmation email; repeat is a no-op', async () => {
            await bookTransfer();
            const { id, token } = adminTokenFrom(h.mail(/^Transfer request:/)[0]);
            h.emails.length = 0;
            const res = await call(adminPost(id, token, 'mark_paid'));
            assert.equal(res.status, 200);
            const row = await getRow(h.env, id);
            assert.equal(row.status, 'confirmed');
            assert.equal(row.paid_cents, row.pay_now_cents);
            assert.equal(row.balance_status, 'manual');
            assert.deepEqual((await json(await call(get('/api/availability/4')))).dates, [plus(90), plus(91), plus(92)]);
            const mail = h.mail(/Booking confirmed/, 'jane@example.com');
            assert.equal(mail.length, 1);
            assert.ok(attachmentIsPdf(mail[0].attachments[0]));
            assert.ok(mail[0].html.includes('payment is confirmed'));
            // the next card guest is now refused
            assert.equal((await bookCard({ guest: { name: 'Late Guest', email: 'l@example.com', phone: '555-777-9999' } })).res.status, 409);
            const n = h.emails.length;
            await call(adminPost(id, token, 'mark_paid'));
            assert.equal(h.emails.length, n);
            // wrong token cannot act
            const bad = await call(adminPost(id, '0'.repeat(40), 'cancel'));
            assert.equal(bad.status, 403);
            assert.equal((await getRow(h.env, id)).status, 'confirmed');
        });

        test('mark_paid refused when the dates were meanwhile taken by a card guest', async () => {
            await bookTransfer();
            const { id, token } = adminTokenFrom(h.mail(/^Transfer request:/)[0]);
            const card = await bookCard({ guest: { name: 'Card Guest', email: 'card@example.com', phone: '555-777-8888' } });
            assert.equal(card.res.status, 200);
            h.emails.length = 0;
            const res = await call(adminPost(id, token, 'mark_paid'));
            const html = await res.text();
            assert.ok(/no longer free|Another booking/.test(html), html.slice(0, 400));
            assert.equal((await getRow(h.env, id)).status, 'transfer_request');
            assert.equal(h.emails.length, 0, 'no confirmation email');
            const avail = (await json(await call(get('/api/availability/4')))).dates;
            // only the card guest's hold exists (3 nights), nothing extra from the transfer
            assert.equal(avail.length, 3);
        });

        test('mark_paid refused when an OTA block appeared; nothing blocked', async () => {
            await bookTransfer();
            const { id, token } = adminTokenFrom(h.mail(/^Transfer request:/)[0]);
            h.feeds[FEED_URLS[4][1]] = ics([{ start: plus(92), end: plus(94) }]);
            h.emails.length = 0;
            await call(adminPost(id, token, 'mark_paid'));
            assert.equal((await getRow(h.env, id)).status, 'transfer_request');
            assert.equal(h.emails.length, 0);
            assert.deepEqual((await json(await call(get('/api/availability/4')))).dates, []);
        });

        test('mark_paid refused when OTA feeds cannot be read', async () => {
            await bookTransfer();
            const { id, token } = adminTokenFrom(h.mail(/^Transfer request:/)[0]);
            await h.env.DB.prepare('DELETE FROM ota_cache').run(); // no recent copy to fall back on
            h.feeds[FEED_URLS[4][0]] = new Error('down');
            await call(adminPost(id, token, 'mark_paid'));
            assert.equal((await getRow(h.env, id)).status, 'transfer_request');
        });

        test('transfer balance can be marked paid; cancel frees dates', async () => {
            await bookTransfer();
            const { id, token } = adminTokenFrom(h.mail(/^Transfer request:/)[0]);
            await call(adminPost(id, token, 'mark_paid'));
            h.emails.length = 0;
            await call(adminPost(id, token, 'mark_balance_paid'));
            const row = await getRow(h.env, id);
            assert.equal(row.balance_status, 'paid');
            assert.equal(row.paid_cents, row.total_cents);
            assert.equal(h.mail(/Receipt: balance paid/).length, 1);
            // a browser refresh re-submits the POST: must not double count or re-email
            await call(adminPost(id, token, 'mark_balance_paid'));
            assert.equal((await getRow(h.env, id)).paid_cents, row.total_cents);
            assert.equal(h.mail(/Receipt: balance paid/).length, 1);
            await call(adminPost(id, token, 'cancel'));
            assert.equal((await getRow(h.env, id)).status, 'cancelled');
            assert.deepEqual((await json(await call(get('/api/availability/4')))).dates, []);
        });

        test('admin: capture deposit amount limits, release hold', async () => {
            const row = await paidCardBooking();
            await h.env.DB.prepare("UPDATE bookings SET deposit_hold_status = 'held', deposit_hold_pi = 'pi_hold_1' WHERE id = ?").bind(row.id).run();
            h.pis.pi_hold_1 = { id: 'pi_hold_1', status: 'requires_capture' };
            const { makeToken } = await import('../src/links.js');
            const token = await makeToken(h.env, 'admin', row.id);
            await call(adminPost(row.id, token, 'capture_deposit', { amount: '999', reason: 'broken lamp' }));
            assert.equal((await getRow(h.env, row.id)).deposit_hold_status, 'held');
            assert.equal(h.stripeCalls('POST', /capture/).length, 0);
            await call(adminPost(row.id, token, 'capture_deposit', { amount: '125.50', reason: 'broken lamp' }));
            const after = await getRow(h.env, row.id);
            assert.equal(after.deposit_hold_status, 'captured');
            assert.equal(after.deposit_captured_cents, 12550);
            assert.equal(h.stripeCalls('POST', /capture/)[0].params.amount_to_capture, '12550');
            assert.equal(h.mail(/Damage deposit charge/, 'jane@example.com').length, 1);
        });

        test('admin setup page needs the key and shows iCal URLs', async () => {
            assert.equal((await call(get('/admin/setup?k=wrong'))).status, 403);
            const ok = await call(get('/admin/setup?k=k'));
            assert.equal(ok.status, 200);
            const html = await ok.text();
            assert.match(html, /\/ical\/4\/[a-f0-9]{40}\.ics/);
            assert.match(html, /\/ical\/5\/[a-f0-9]{40}\.ics/);
        });
    });

    describe('admin refunds and cancel email', () => {
        const adminPostForm = (id, token, action, extra = {}) =>
            new Request(`https://w.example/admin/b/${id}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ t: token, action, ...extra })
            });
        const tokenFor = async (id) => (await import('../src/links.js')).makeToken(h.env, 'admin', id);
        const paidInFull = (over = {}) => insertBooking(h.env, { balance_status: 'none', balance_cents: 0, balance_due_date: null, pay_now_cents: 100000, total_cents: 100000, paid_cents: 100000, ...over });

        test('refund: partial amount goes to Stripe, guest is emailed, same form twice refunds once', async () => {
            const row = await paidInFull();
            const token = await tokenFor(row.id);
            const page = await (await call(get(`/admin/b/${row.id}?t=${token}`))).text();
            assert.ok(page.includes('Refund to card'));
            const res = await call(adminPostForm(row.id, token, 'refund', { amount: '100.00', nonce: 'nonce-aaaa-1111', notify: '1' }));
            assert.equal(res.status, 200);
            const calls = h.stripeCalls('POST', /^\/refunds$/);
            assert.equal(calls.length, 1);
            assert.equal(calls[0].params.payment_intent, 'pi_dep_1');
            assert.equal(calls[0].params.amount, '10000');
            assert.equal((await getRow(h.env, row.id)).refunded_cents, 10000);
            assert.equal(h.mail(/Refund issued/, 'jane@example.com').length, 1);
            // refreshing the page re-sends the same form
            await call(adminPostForm(row.id, token, 'refund', { amount: '100.00', nonce: 'nonce-aaaa-1111', notify: '1' }));
            assert.equal(h.stripeCalls('POST', /^\/refunds$/).length, 1);
            assert.equal((await getRow(h.env, row.id)).refunded_cents, 10000);
            assert.equal(h.mail(/Refund issued/).length, 1);
        });

        test('refund: more than what is left is refused with no Stripe call', async () => {
            const row = await paidInFull();
            const token = await tokenFor(row.id);
            await call(adminPostForm(row.id, token, 'refund', { amount: '1000.01', nonce: 'nonce-bbbb-2222' }));
            assert.equal(h.stripeCalls('POST', /^\/refunds$/).length, 0);
            await call(adminPostForm(row.id, token, 'refund', { amount: '900.00', nonce: 'nonce-bbbb-3333' }));
            await call(adminPostForm(row.id, token, 'refund', { amount: '100.01', nonce: 'nonce-bbbb-4444' }));
            assert.equal(h.stripeCalls('POST', /^\/refunds$/).length, 1);
            assert.equal((await getRow(h.env, row.id)).refunded_cents, 90000);
        });

        test('refund: spans the balance payment and the first payment', async () => {
            const row = await insertBooking(h.env, { balance_status: 'paid', balance_payment_intent_id: 'pi_bal_1', paid_cents: 100000, pay_now_cents: 50000, balance_cents: 50000, total_cents: 100000 });
            const token = await tokenFor(row.id);
            await call(adminPostForm(row.id, token, 'refund', { amount: '700.00', nonce: 'nonce-cccc-5555' }));
            const calls = h.stripeCalls('POST', /^\/refunds$/);
            assert.deepEqual(calls.map((c) => [c.params.payment_intent, c.params.amount]), [['pi_bal_1', '50000'], ['pi_dep_1', '20000']]);
            assert.equal((await getRow(h.env, row.id)).refunded_cents, 70000);
            // the rest is only what remains of the first payment
            await call(adminPostForm(row.id, token, 'refund', { amount: '300.01', nonce: 'nonce-cccc-6666' }));
            assert.equal(h.stripeCalls('POST', /^\/refunds$/).length, 2);
            await call(adminPostForm(row.id, token, 'refund', { amount: '300.00', nonce: 'nonce-cccc-7777' }));
            assert.equal((await getRow(h.env, row.id)).refunded_cents, 100000);
        });

        test('cancel with full refund and email: cancels, refunds, emails once; refresh does nothing more', async () => {
            const row = await paidInFull();
            const token = await tokenFor(row.id);
            const form = { refund: 'full', notify: '1', nonce: 'nonce-dddd-8888' };
            const res = await call(adminPostForm(row.id, token, 'cancel', form));
            assert.equal(res.status, 200);
            const after = await getRow(h.env, row.id);
            assert.equal(after.status, 'cancelled');
            assert.equal(after.refunded_cents, 100000);
            assert.equal(h.stripeCalls('POST', /^\/refunds$/).length, 1);
            const mails = h.mail(/Reservation cancelled/, 'jane@example.com');
            assert.equal(mails.length, 1);
            assert.ok(mails[0].html.includes('$1,000.00') || mails[0].html.includes('1000.00'));
            await call(adminPostForm(row.id, token, 'cancel', form));
            assert.equal(h.stripeCalls('POST', /^\/refunds$/).length, 1);
            assert.equal(h.mail(/Reservation cancelled/).length, 1);
        });

        test('cancel without refund or email does neither', async () => {
            const row = await paidInFull();
            const token = await tokenFor(row.id);
            await call(adminPostForm(row.id, token, 'cancel', { refund: 'none', nonce: 'nonce-eeee-9999' }));
            assert.equal((await getRow(h.env, row.id)).status, 'cancelled');
            assert.equal(h.stripeCalls('POST', /^\/refunds$/).length, 0);
            assert.equal(h.mail(/Reservation cancelled/).length, 0);
        });

        test('cancel still cancels when Stripe refuses the refund, and says so', async () => {
            const row = await paidInFull();
            const token = await tokenFor(row.id);
            h.stripeBehavior.failRefund = true;
            const html = await (await call(adminPostForm(row.id, token, 'cancel', { refund: 'full', notify: '1', nonce: 'nonce-ffff-0000' }))).text();
            const after = await getRow(h.env, row.id);
            assert.equal(after.status, 'cancelled');
            assert.equal(after.refunded_cents, 0);
            assert.ok(html.includes('Stripe could not refund'));
            // the guest is not told a refund happened
            assert.ok(!h.mail(/Reservation cancelled/)[0].html.includes('was issued to the card'));
        });

        test('transfer booking: no refund option, cancel email works, no Stripe calls', async () => {
            const row = await insertBooking(h.env, { payment_method: 'transfer', balance_status: 'manual', stripe_payment_intent_id: null, stripe_customer_id: null, stripe_payment_method_id: null });
            const token = await tokenFor(row.id);
            const page = await (await call(get(`/admin/b/${row.id}?t=${token}`))).text();
            assert.ok(!page.includes('Refund to card'));
            assert.ok(page.includes('Zelle, Venmo or Cash App'));
            await call(adminPostForm(row.id, token, 'cancel', { refund: 'full', notify: '1', nonce: 'nonce-gggg-1234' }));
            assert.equal((await getRow(h.env, row.id)).status, 'cancelled');
            assert.equal(h.stripe.length, 0);
            assert.equal(h.mail(/Reservation cancelled/, 'jane@example.com').length, 1);
        });
    });

    describe('admin bookings list', () => {
        test('needs the key and renders a table with booking links', async () => {
            assert.equal((await call(get('/admin/bookings?k=wrong'))).status, 403);
            const ok = await call(get('/admin/bookings?k=k'));
            assert.equal(ok.status, 200);
            const html = await ok.text();
            assert.match(html, /All bookings \(\d+\)/);
        });
    });

    // ------------------------------------------------------------ guest messages (admin buttons + editor)
    describe('guest messages: editor, buttons, flags, list', () => {
        // Fake, obviously non-real arrival text. Real text lives only in D1.
        const CHECKIN_TEXT = 'Hello {first_name}! TESTARRIVE for {unit}.\nStep one: fake gate.\n\nStep two: fake lobby on {check_in}.';
        const CHECKOUT_TEXT = 'Bye {first_name}. TESTDEPART by {check_out}.\n- fake step one\n- fake step two';
        const msgPost = (id, token, kind, extra = {}) =>
            new Request(`https://w.example/admin/b/${id}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ t: token, action: 'send_msg', kind, nonce: `nonce-${kind}-${Math.random().toString(36).slice(2, 12)}`, ...extra })
            });
        const tokenFor = async (id) => (await import('../src/links.js')).makeToken(h.env, 'admin', id);
        const saveText = (over = {}) =>
            call(new Request('https://w.example/admin/messages', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ k: 'k', property_id: '4', checkin: CHECKIN_TEXT, checkout: CHECKOUT_TEXT, ...over })
            }));
        // No balance charge or deposit hold, so the daily cron only does guest messages.
        const stayRow = (over) => insertBooking(h.env, { balance_status: 'none', balance_cents: 0, balance_due_date: null, pay_now_cents: 100000, total_cents: 100000, paid_cents: 100000, security_deposit_cents: 0, ...over });
        const flagsOf = async (id) => JSON.parse((await getRow(h.env, id)).sent_flags);
        const events = async (id, type) => (await h.env.DB.prepare('SELECT * FROM events WHERE booking_id = ? AND type = ? ORDER BY id').bind(id, type).all()).results;
        const guestMail = (re) => h.mail(re, 'jane@example.com');

        test('editor: key required for GET and POST, saves, reads back, escapes HTML, rejects over-long text', async () => {
            assert.equal((await call(get('/admin/messages?k=wrong'))).status, 403);
            assert.equal((await call(get('/admin/messages'))).status, 403);
            const bad = await call(new Request('https://w.example/admin/messages', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ k: 'wrong', property_id: '4', checkin: 'x', checkout: 'y' })
            }));
            assert.equal(bad.status, 403);
            assert.equal((await h.env.DB.prepare('SELECT COUNT(*) AS n FROM property_messages').first()).n, 0);

            const empty = await (await call(get('/admin/messages?k=k'))).text();
            assert.ok(empty.includes('Twenty First') && empty.includes('Westlight'), 'both condos listed');
            assert.ok(empty.includes('{first_name}') && empty.includes('{check_out}'), 'placeholder help shown');
            assert.ok(empty.includes('Guests get the short generic email'), 'empty warning');

            const saved = await saveText({ checkin: '<script>alert(1)</script> & more\r\nline two' });
            assert.equal(saved.status, 200);
            const html = await saved.text();
            assert.ok(html.includes('Saved the guest messages for Twenty First'));
            assert.ok(!html.includes('<script>alert(1)</script>'), 'raw HTML must not appear');
            assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; more'));
            const row = await h.env.DB.prepare("SELECT body FROM property_messages WHERE property_id = 4 AND kind = 'checkin'").first();
            assert.ok(row.body.startsWith('<script>') && !row.body.includes('\r'), 'stored as typed, line breaks normalised');
            // other condo untouched
            assert.equal((await h.env.DB.prepare('SELECT COUNT(*) AS n FROM property_messages WHERE property_id = 5').first()).n, 0);
            assert.ok((await (await call(get('/admin/messages?k=k'))).text()).includes('line two'));

            const tooLong = await saveText({ checkin: 'x'.repeat(8001) });
            assert.ok((await tooLong.text()).includes('Nothing was saved'));
            const kept = await h.env.DB.prepare("SELECT body FROM property_messages WHERE property_id = 4 AND kind = 'checkin'").first();
            assert.ok(kept.body.startsWith('<script>'), 'over-long text did not overwrite');
            assert.equal((await saveText({ property_id: '9' })).status, 200);
            assert.equal((await h.env.DB.prepare('SELECT COUNT(*) AS n FROM property_messages WHERE property_id = 9').first()).n, 0);
        });

        test('setup page and bookings list link to the messages editor', async () => {
            assert.match(await (await call(get('/admin/setup?k=k'))).text(), /\/admin\/messages\?k=k/);
            assert.match(await (await call(get('/admin/bookings?k=k'))).text(), /\/admin\/messages\?k=k/);
        });

        test('check-in info: emails the guest with stored text and a highlighted note, logs the event, sets the cron flag', async () => {
            await saveText();
            const row = await insertBooking(h.env, { check_in: plus(5), check_out: plus(8) });
            const token = await tokenFor(row.id);
            const page = await (await call(get(`/admin/b/${row.id}?t=${token}`))).text();
            assert.ok(page.includes('Guest messages') && page.includes('Send check-in info') && page.includes('Send check-out info') && page.includes('Send thank-you'));
            assert.equal((page.match(/Not sent yet/g) || []).length, 3);

            const res = await call(msgPost(row.id, token, 'checkin', { note: 'Door code 0000 (fake)\nsecond <b>line</b>' }));
            assert.equal(res.status, 200);
            const html = await res.text();
            assert.ok(html.includes('Sent check-in info to jane@example.com'));
            assert.match(html, /Sent \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
            assert.ok(html.includes('Send check-in info again'));

            const mails = guestMail(/Your check-in information/);
            assert.equal(mails.length, 1);
            assert.equal(mails[0].reply_to, OWNER);
            assert.ok(mails[0].subject.includes('Twenty First'));
            assert.ok(mails[0].html.includes('TESTARRIVE for Twenty First'), 'placeholders filled');
            assert.ok(mails[0].html.includes('Hello Jane!'));
            assert.ok(mails[0].html.includes(fmtDateLong(plus(5))));
            assert.ok(mails[0].html.includes('Your door code / note from Simone'));
            assert.ok(mails[0].html.includes('Door code 0000 (fake)'));
            assert.ok(mails[0].html.includes('&lt;b&gt;line&lt;/b&gt;') && !mails[0].html.includes('<b>line</b>'));
            assert.ok(mails[0].text.includes('Door code 0000 (fake)') && mails[0].text.includes('TESTARRIVE'));

            const ev = await events(row.id, 'guest_msg');
            assert.equal(ev.length, 1);
            assert.equal(JSON.parse(ev[0].detail).kind, 'checkin');
            assert.ok(!ev[0].detail.includes('Door code'), 'the personal note is not written to the events log');
            assert.ok((await flagsOf(row.id)).pre_arrival);
        });

        test('check-out info and thank-you: each emails the guest, logs its kind and sets its own flag', async () => {
            await saveText();
            const row = await insertBooking(h.env, { check_in: plus(-3), check_out: plus(-1) });
            const token = await tokenFor(row.id);
            await call(msgPost(row.id, token, 'checkout'));
            const out = guestMail(/Check-out information/);
            assert.equal(out.length, 1);
            assert.equal(out[0].reply_to, OWNER);
            assert.ok(out[0].html.includes('TESTDEPART by ' + fmtDateLong(plus(-1))));
            assert.ok(!out[0].html.includes('Your door code / note'));
            assert.deepEqual(Object.keys(await flagsOf(row.id)), ['checkout_reminder']);

            const html = await (await call(msgPost(row.id, token, 'thanks'))).text();
            assert.ok(html.includes('Sent thank-you to jane@example.com'));
            const thanks = guestMail(/Thank you for staying at Twenty First/);
            assert.equal(thanks.length, 1);
            assert.ok(thanks[0].html.includes('reply to this email'));
            assert.ok(thanks[0].html.includes('stayatflorida.com'));
            assert.ok(!/discount|coupon|promo code/i.test(thanks[0].html), 'no invented offers');
            assert.deepEqual(Object.keys(await flagsOf(row.id)).sort(), ['checkout_reminder', 'review_request']);
            assert.deepEqual((await events(row.id, 'guest_msg')).map((e) => JSON.parse(e.detail).kind), ['checkout', 'thanks']);
        });

        test('works for transfer bookings too', async () => {
            const row = await insertBooking(h.env, { payment_method: 'transfer', balance_status: 'manual', stripe_payment_intent_id: null, stripe_customer_id: null, stripe_payment_method_id: null });
            const token = await tokenFor(row.id);
            await call(msgPost(row.id, token, 'checkin'));
            assert.equal(guestMail(/check-in information|One week to go/i).length, 1);
            assert.ok((await flagsOf(row.id)).pre_arrival);
        });

        test('double submit of the same form sends once (sequential and concurrent); a new form can send again', async () => {
            await saveText();
            const row = await insertBooking(h.env);
            const token = await tokenFor(row.id);
            const nonce = 'nonce-double-0001';
            const post1 = () => call(msgPost(row.id, token, 'checkin', { nonce }));
            const [a, b] = await Promise.all([post1(), post1()]);
            assert.equal(a.status, 200);
            assert.equal(b.status, 200);
            assert.equal(guestMail(/check-in information/i).length, 1, 'concurrent double-click sends once');
            await post1(); // browser refresh
            assert.equal(guestMail(/check-in information/i).length, 1);
            assert.equal((await events(row.id, 'guest_msg')).length, 1);

            const again = await (await call(msgPost(row.id, token, 'checkin', { nonce: 'nonce-double-0002' }))).text();
            assert.ok(again.includes('Sent check-in info to jane@example.com'));
            assert.equal(guestMail(/check-in information/i).length, 2, 'resending on purpose is allowed');
            assert.equal((await events(row.id, 'guest_msg')).length, 2);
        });

        test('missing or malformed nonce sends nothing', async () => {
            const row = await insertBooking(h.env);
            const token = await tokenFor(row.id);
            for (const nonce of ['', 'short', 'bad nonce with spaces!!']) {
                const html = await (await call(msgPost(row.id, token, 'checkin', { nonce }))).text();
                assert.ok(html.includes('Reload the page'));
            }
            assert.equal(h.emails.length, 0);
            assert.deepEqual(await flagsOf(row.id), {});
        });

        test('disabled with a reason for pending, transfer-request, cancelled and expired bookings; POST sends nothing', async () => {
            const cases = [
                await insertBooking(h.env, { status: 'pending_payment', hold_expires_at: new Date(Date.now() + 600000).toISOString() }),
                await insertBooking(h.env, { status: 'transfer_request', payment_method: 'transfer', check_in: plus(100), check_out: plus(102) }),
                await insertBooking(h.env, { status: 'cancelled', check_in: plus(80), check_out: plus(82) }),
                await insertBooking(h.env, { status: 'expired', check_in: plus(90), check_out: plus(92) })
            ];
            for (const row of cases) {
                const token = await tokenFor(row.id);
                const page = await (await call(get(`/admin/b/${row.id}?t=${token}`))).text();
                assert.ok(page.includes('Only confirmed bookings can be messaged'), `${row.status}: reason shown`);
                assert.ok(/<button disabled>Send check-in info<\/button>/.test(page), `${row.status}: button disabled`);
                const html = await (await call(msgPost(row.id, token, 'thanks'))).text();
                assert.ok(html.includes('Only confirmed bookings can be messaged'));
                assert.deepEqual(await flagsOf(row.id), {});
                assert.equal((await events(row.id, 'guest_msg')).length, 0);
            }
            assert.equal(h.emails.length, 0);
        });

        test('a failed email is reported, not marked as sent, and the same form can be retried', async () => {
            const row = await insertBooking(h.env);
            const token = await tokenFor(row.id);
            h.resendFails = true;
            const nonce = 'nonce-retry-0001';
            const bad = await (await call(msgPost(row.id, token, 'checkout', { nonce }))).text();
            assert.ok(bad.includes('could not be sent'));
            assert.deepEqual(await flagsOf(row.id), {});
            assert.equal((await events(row.id, 'guest_msg')).length, 0);
            assert.equal((await events(row.id, 'guest_msg_failed')).length, 1);
            h.resendFails = false;
            const good = await (await call(msgPost(row.id, token, 'checkout', { nonce }))).text();
            assert.ok(good.includes('Sent check-out info'));
            assert.ok((await flagsOf(row.id)).checkout_reminder);
        });

        test('empty stored text: booking page warns and the guest gets the generic email', async () => {
            const row = await insertBooking(h.env, { check_in: plus(5), check_out: plus(8) });
            const token = await tokenFor(row.id);
            const page = await (await call(get(`/admin/b/${row.id}?t=${token}`))).text();
            assert.ok(page.includes('No check-in info text is saved') && page.includes('No check-out info text is saved'));
            await call(msgPost(row.id, token, 'checkin'));
            await call(msgPost(row.id, token, 'checkout'));
            assert.equal(guestMail(/One week to go/).length, 1, 'generic pre-arrival fallback');
            assert.equal(guestMail(/Checkout tomorrow/).length, 1, 'generic checkout fallback');
            await saveText();
            const after = await (await call(get(`/admin/b/${row.id}?t=${token}`))).text();
            assert.ok(!after.includes('No check-in info text is saved'));
        });

        test('manual sends stop the automatic emails (cron sends no duplicate)', async () => {
            await saveText();
            const soon = await stayRow({ check_in: plus(3), check_out: plus(5) });
            const leaving = await stayRow({ check_in: plus(-2), check_out: plus(1), id: 'SAF-TLEAV1' });
            const gone = await stayRow({ check_in: plus(-5), check_out: plus(-2), id: 'SAF-TGONE1' });
            await call(msgPost(soon.id, await tokenFor(soon.id), 'checkin'));
            await call(msgPost(leaving.id, await tokenFor(leaving.id), 'checkout'));
            await call(msgPost(gone.id, await tokenFor(gone.id), 'thanks'));
            const before = h.emails.length;
            assert.equal(before, 3);
            await runScheduled(h.env, centralDate(TODAY, 12));
            assert.equal(h.emails.length, before, 'cron adds nothing: no pre-arrival, no owner alert, no checkout, no thank-you');
        });

        test('cron: day-before check-out uses the stored text; thank-you uses the new template; both logged as auto', async () => {
            await saveText();
            const leaving = await stayRow({ check_in: plus(-2), check_out: plus(1) });
            const gone = await stayRow({ check_in: plus(-5), check_out: plus(-2), id: 'SAF-TGONE2' });
            await runScheduled(h.env, centralDate(TODAY, 12));
            const out = guestMail(/Check-out information/);
            assert.equal(out.length, 1);
            assert.ok(out[0].html.includes('TESTDEPART'));
            assert.equal(guestMail(/Thank you for staying at Twenty First/).length, 1);
            const ev = await events(leaving.id, 'guest_msg');
            assert.deepEqual(ev.map((e) => JSON.parse(e.detail)), [{ kind: 'checkout', by: 'auto' }]);
            assert.deepEqual((await events(gone.id, 'guest_msg')).map((e) => JSON.parse(e.detail).kind), ['thanks']);
            // the booking page now shows both as sent
            const page = await (await call(get(`/admin/b/${gone.id}?t=${await tokenFor(gone.id)}`))).text();
            assert.ok(page.includes('Send thank-you again'));
        });

        test('cron: 7-day pre-arrival email and owner alert still go out; the alert links to the booking page', async () => {
            const soon = await stayRow({ check_in: plus(5), check_out: plus(8) });
            await runScheduled(h.env, centralDate(TODAY, 12));
            assert.equal(guestMail(/One week to go/).length, 1);
            const alert = h.mail(/Send arrival instructions/, OWNER);
            assert.equal(alert.length, 1);
            assert.ok(alert[0].html.includes(`/admin/b/${soon.id}?t=`));
            assert.ok(alert[0].html.includes('Send check-in info'));
            // the generic reminder does not count as the check-in info being sent
            const page = await (await call(get(`/admin/b/${soon.id}?t=${await tokenFor(soon.id)}`))).text();
            assert.ok(page.includes('Send check-in info') && !page.includes('Send check-in info again'));
        });

        test('bookings list: Messages column shows sent dates and quick-send buttons only for confirmed bookings', async () => {
            const empty = await (await call(get('/admin/bookings?k=k'))).text();
            assert.ok(empty.includes('Messages') && empty.includes('No bookings yet.') && empty.includes('All bookings (0)'));

            await saveText();
            const ok = await insertBooking(h.env, { id: 'SAF-TLIST1' });
            const cancelled = await insertBooking(h.env, { id: 'SAF-TLIST2', status: 'cancelled', check_in: plus(80), check_out: plus(82) });
            const token = await tokenFor(ok.id);
            await call(msgPost(ok.id, token, 'checkin'));
            const html = await (await call(get('/admin/bookings?k=k'))).text();
            const rowOf = (id) => html.split('<tr').find((r) => r.includes(`>${id}</a>`));
            const okRow = rowOf(ok.id);
            assert.ok(okRow.includes(new Date().toISOString().slice(0, 10)), 'sent date shown');
            assert.ok(okRow.includes('In:') && okRow.includes('Out:') && okRow.includes('Thanks:'));
            assert.equal((okRow.match(/name="action" value="send_msg"/g) || []).length, 3, 'three quick-send forms');
            assert.ok(okRow.includes(`action="/admin/b/${ok.id}"`) && okRow.includes('confirm('));
            assert.ok(okRow.includes('>again</button>') && okRow.includes('>send</button>'));
            const cancelledRow = rowOf(cancelled.id);
            assert.ok(!cancelledRow.includes('send_msg'), 'no quick send for cancelled');

            // a quick-send form posts to the booking action with its token and sends the email
            const m = /<form method="post" action="\/admin\/b\/SAF-TLIST1"[^>]*>(.*?)<\/form>/s.exec(okRow.split('Out:')[1]);
            const fields = Object.fromEntries([...m[1].matchAll(/name="(\w+)" value="([^"]*)"/g)].map((x) => [x[1], x[2]]));
            assert.equal(fields.kind, 'checkout');
            const res = await call(new Request('https://w.example/admin/b/SAF-TLIST1', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) }));
            assert.ok((await res.text()).includes('Sent check-out info'));
            assert.equal(guestMail(/Check-out information/).length, 1);
        });
    });

    // ------------------------------------------------------------ g. ical export
    describe('g. iCal export route', () => {
        test('contains confirmed direct bookings only', async () => {
            const confirmed = await insertBooking(h.env, { check_in: plus(90), check_out: plus(93) });
            await insertBooking(h.env, { check_in: plus(100), check_out: plus(102), status: 'transfer_request', payment_method: 'transfer' });
            await insertBooking(h.env, { check_in: plus(80), check_out: plus(82), status: 'pending_payment', hold_expires_at: new Date(Date.now() + 600000).toISOString() });
            await insertBooking(h.env, { check_in: plus(90), check_out: plus(92), status: 'cancelled' });
            await insertBooking(h.env, { check_in: plus(100), check_out: plus(102), status: 'expired' });
            const otherCondo = await insertBooking(h.env, { property_id: 5, check_in: plus(90), check_out: plus(93) });

            const link = await icalLink(h.env, null, 4);
            assert.match(link, /^https:\/\/w\.example\/ical\/4\/[a-f0-9]{40}\.ics$/);
            const res = await call(get(link.replace('https://w.example', '')));
            assert.equal(res.status, 200);
            assert.match(res.headers.get('Content-Type'), /text\/calendar/);
            const text = await res.text();
            assert.equal((text.match(/BEGIN:VEVENT/g) || []).length, 1);
            assert.ok(text.includes(`UID:${confirmed.id}@stayatflorida.com`));
            assert.ok(text.includes(`DTSTART;VALUE=DATE:${plus(90).replace(/-/g, '')}`));
            assert.ok(text.includes(`DTEND;VALUE=DATE:${plus(93).replace(/-/g, '')}`));
            assert.ok(!text.includes(otherCondo.id));
            assert.ok(!text.includes('Jane') && !text.includes('example.com'), 'no guest data in the public feed');
        });

        test('wrong token, token for another property, unknown property => 404', async () => {
            await insertBooking(h.env);
            assert.equal((await call(get(`/ical/4/${'0'.repeat(40)}.ics`))).status, 404);
            const link5 = await icalLink(h.env, null, 5);
            const token5 = /\/ical\/5\/([a-f0-9]+)\.ics/.exec(link5)[1];
            assert.equal((await call(get(`/ical/4/${token5}.ics`))).status, 404);
            const link9 = await icalLink(h.env, null, 9);
            assert.equal((await call(get(link9.replace('https://w.example', '')))).status, 404);
        });

        test('the feed we publish is parseable by our own parser', async () => {
            await insertBooking(h.env, { check_in: plus(90), check_out: plus(92) });
            const link = await icalLink(h.env, null, 4);
            const text = await (await call(get(link.replace('https://w.example', '')))).text();
            const { parseIcsBlockedNights } = await import('../src/ical.js');
            assert.deepEqual(parseIcsBlockedNights(text), [plus(90), plus(91)]);
            void EMPTY_ICS;
        });
    });

    test('unknown routes 404, health ok, scheduled() runs without throwing', async () => {
        assert.equal((await call(get('/nope'))).status, 404);
        assert.equal((await call(get('/api/health'))).status, 200);
        let waited;
        await worker.scheduled({}, h.env, { waitUntil: (p) => (waited = p) });
        await waited;
    });
});
