import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { runScheduled, buildTaxReport } from '../src/cron.js';
import { fmtMoney } from '../src/util.js';
import {
    SKIP_REASON, TODAY, plus, makeHarness, get, getRow, insertBooking, ics, FEED_URLS, centralDate
} from './support/harness.js';

const OWNER = 'FloridaRental2020@gmail.com';

describe('cron jobs (fake clock)', { skip: SKIP_REASON }, () => {
    let h;
    beforeEach(() => {
        h = makeHarness();
    });
    afterEach(() => h.restore());

    // A "fake today" safely ahead of the real clock so real-time timestamps compare as earlier days.
    const D = plus(10);
    const day = (n) => plus(n, D);
    const run = (ymd, hour = 12) => runScheduled(h.env, centralDate(ymd, hour));
    const count = async (where = '1=1') => (await h.env.DB.prepare(`SELECT COUNT(*) AS n FROM bookings WHERE ${where}`).first()).n;

    // ------------------------------------------------------------ d. conflicts
    describe('d. calendar poll: conflict email only', () => {
        test('OTA block over a confirmed booking => ONE owner email, nothing else changes', async () => {
            const b = await insertBooking(h.env, { check_in: plus(10), check_out: plus(13) });
            h.feeds[FEED_URLS[4][0]] = ics([{ start: plus(11), end: plus(12) }]);
            const before = JSON.stringify(await getRow(h.env, b.id));

            await run(TODAY, 3);
            await run(TODAY, 3);
            await runScheduled(h.env, centralDate(plus(1), 4));

            const mails = h.mail(/CHECK DATES/, OWNER);
            assert.equal(mails.length, 1, 'exactly one conflict email');
            assert.equal(h.emails.length, 1, 'no other emails (no guest email)');
            assert.ok(mails[0].html.includes(b.id));
            assert.ok(mails[0].html.includes(plus(11)));
            assert.ok(mails[0].html.includes('Nothing was cancelled or refunded'));
            assert.equal(JSON.stringify(await getRow(h.env, b.id)), before, 'booking row is untouched');
            assert.equal(h.stripe.length, 0, 'no Stripe cancel / refund / charge calls');
            assert.equal((await getRow(h.env, b.id)).status, 'confirmed');
        });

        test('no overlap => no email; checkout day of an OTA stay is not a conflict', async () => {
            await insertBooking(h.env, { check_in: plus(10), check_out: plus(13) });
            h.feeds[FEED_URLS[4][0]] = ics([{ start: plus(13), end: plus(15) }, { start: plus(5), end: plus(10) }]);
            await run(TODAY, 3);
            assert.equal(h.emails.length, 0);
        });

        test('only confirmed bookings are checked; other condo unaffected', async () => {
            await insertBooking(h.env, { check_in: plus(10), check_out: plus(13), status: 'transfer_request', payment_method: 'transfer' });
            await insertBooking(h.env, { check_in: plus(20), check_out: plus(23), property_id: 5 });
            h.feeds[FEED_URLS[4][0]] = ics([{ start: plus(10), end: plus(13) }, { start: plus(20), end: plus(23) }]);
            await run(TODAY, 3);
            assert.equal(h.emails.length, 0);
        });

        test('unreadable feeds with no cache: one sync-problem email per property per day', async () => {
            h.feeds[FEED_URLS[4][1]] = new Error('down');
            await run(TODAY, 3);
            await run(TODAY, 3);
            assert.equal(h.mail(/Calendar sync problem: Twenty First/, OWNER).length, 1);
            assert.equal(h.mail(/Calendar sync problem: Westlight/).length, 0);
        });

        test('webhook-time conflict also only emails (booking stays confirmed)', async () => {
            // covered in flows; here: a payment webhook with an OTA block already present
            const { signedWebhook, sessionCompletedEvent, bookBody, post } = await import('./support/harness.js');
            const r = await worker.fetch(post('/api/book', bookBody()), h.env, h.ctx);
            const { bookingId } = await r.json();
            h.feeds[FEED_URLS[4][0]] = ics([{ start: plus(91), end: plus(92) }]);
            const row = await getRow(h.env, bookingId);
            h.stripe.length = 0;
            await worker.fetch(signedWebhook(h.env, sessionCompletedEvent(row)), h.env, h.ctx);
            assert.equal((await getRow(h.env, bookingId)).status, 'confirmed');
            assert.equal(h.mail(/CHECK DATES/, OWNER).length, 1);
            assert.equal(h.stripeCalls('POST', /cancel|refund/).length, 0);
            // the later poll does not repeat it
            await run(TODAY, 3);
            assert.equal(h.mail(/CHECK DATES/, OWNER).length, 1);
        });
    });

    // ------------------------------------------------------------ housekeeping
    describe('hold expiry and daily gate', () => {
        test('pending holds expire after a 10 minute grace period', async () => {
            const live = await insertBooking(h.env, { status: 'pending_payment', hold_expires_at: new Date(Date.now() + 60000).toISOString(), check_in: plus(80), check_out: plus(82) });
            const grace = await insertBooking(h.env, { status: 'pending_payment', hold_expires_at: new Date(Date.now() - 5 * 60000).toISOString(), check_in: plus(90), check_out: plus(92) });
            const dead = await insertBooking(h.env, { status: 'pending_payment', hold_expires_at: new Date(Date.now() - 15 * 60000).toISOString(), check_in: plus(100), check_out: plus(102) });
            await run(TODAY, 3);
            assert.equal((await getRow(h.env, live.id)).status, 'pending_payment');
            assert.equal((await getRow(h.env, grace.id)).status, 'pending_payment');
            assert.equal((await getRow(h.env, dead.id)).status, 'expired');
        });

        test('daily jobs wait until 9am Central and run once per day', async () => {
            await insertBooking(h.env, { check_in: day(60), check_out: day(63), balance_due_date: D, balance_cents: 50000, pay_now_cents: 50000, balance_status: 'scheduled' });
            await run(D, 5);
            assert.equal(h.stripe.length, 0, 'before 9am nothing is charged');
            await run(D, 12);
            assert.equal(h.stripeCalls('POST', /^\/payment_intents$/).length, 1);
            await run(D, 13);
            assert.equal(h.stripeCalls('POST', /^\/payment_intents$/).length, 1, 'no second run the same day');
        });
    });

    // ------------------------------------------------------------ f. balances
    describe('f. card balances', () => {
        const balanceBooking = (over = {}) =>
            insertBooking(h.env, {
                check_in: day(60), check_out: day(63), balance_due_date: D,
                total_cents: 100000, pay_now_cents: 50000, balance_cents: 50000, paid_cents: 50000, balance_status: 'scheduled',
                ...over
            });

        test('balance due => off-session PaymentIntent for the balance, status paid, receipts', async () => {
            const b = await balanceBooking();
            await run(D);
            const charge = h.stripeCalls('POST', /^\/payment_intents$/);
            assert.equal(charge.length, 1);
            const p = charge[0].params;
            assert.equal(p.amount, '50000');
            assert.equal(p.currency, 'usd');
            assert.equal(p.customer, 'cus_test_1');
            assert.equal(p.payment_method, 'pm_test_1');
            assert.equal(p.off_session, 'true');
            assert.equal(p.confirm, 'true');
            assert.equal(p.capture_method, undefined);
            assert.equal(p['metadata[type]'], 'balance');
            assert.ok(charge[0].headers['Idempotency-Key'].startsWith(`balance-${b.id}-1`));

            const row = await getRow(h.env, b.id);
            assert.equal(row.balance_status, 'paid');
            assert.equal(row.paid_cents, 100000);
            assert.equal(row.balance_attempts, 1);
            assert.equal(h.mail(/Receipt: balance paid/, 'jane@example.com').length, 1);
            assert.equal(h.mail(/Balance paid/, OWNER).length, 1);
            // not charged again on later days
            await run(day(1));
            await run(day(2));
            assert.equal(h.stripeCalls('POST', /^\/payment_intents$/).filter((c) => !c.params.capture_method).length, 1);
        });

        test('booked exactly 61 days out: balance due tomorrow, charged by the next daily run, not today', async () => {
            const { signedWebhook, sessionCompletedEvent, bookBody, post } = await import('./support/harness.js');
            const r = await worker.fetch(post('/api/book', bookBody({ checkIn: plus(61), checkOut: plus(64) })), h.env, h.ctx);
            const { bookingId } = await r.json();
            let row = await getRow(h.env, bookingId);
            assert.equal(row.balance_due_date, plus(1));
            assert.ok(row.balance_cents > 0);
            await worker.fetch(signedWebhook(h.env, sessionCompletedEvent(row)), h.env, h.ctx);
            h.stripe.length = 0;
            const chargeCalls = () => h.stripeCalls('POST', /^\/payment_intents$/).filter((c) => !c.params.capture_method);
            await run(TODAY);
            assert.equal(chargeCalls().length, 0, 'not charged on booking day');
            await run(plus(1));
            assert.equal(chargeCalls().length, 1, 'charged on the due date');
            row = await getRow(h.env, bookingId);
            assert.equal(row.balance_status, 'paid');
            await run(plus(2));
            assert.equal(chargeCalls().length, 1, 'never charged twice');
        });

        test('not charged before the due date, and never once check-in has arrived', async () => {
            await balanceBooking({ balance_due_date: day(5) });
            await run(D);
            assert.equal(h.stripeCalls('POST', /^\/payment_intents$/).length, 0);
            await insertBooking(h.env, { check_in: day(1), check_out: day(4), balance_due_date: day(-59), balance_status: 'scheduled', balance_cents: 50000, pay_now_cents: 50000, total_cents: 100000 });
            await run(day(1));
            assert.equal(h.stripeCalls('POST', /^\/payment_intents$/).filter((c) => !c.params.capture_method).length, 0);
        });

        test('paid-in-full, transfer and unconfirmed bookings are never charged', async () => {
            await balanceBooking({ balance_status: 'none', balance_cents: 0, balance_due_date: null });
            await balanceBooking({ check_in: day(60), check_out: day(62), payment_method: 'transfer', balance_status: 'manual' });
            await balanceBooking({ check_in: day(70), check_out: day(72), status: 'transfer_request' });
            await balanceBooking({ check_in: day(80), check_out: day(82), status: 'cancelled' });
            await run(D);
            assert.equal(h.stripeCalls('POST', /^\/payment_intents$/).length, 0);
        });

        test('declined card => balance_failed + guest pay link + owner alert; retried daily; cancelled after 4 failures; dates released', async () => {
            h.stripeBehavior.declineOffSession = true;
            const b = await balanceBooking();
            const chargeCalls = () => h.stripeCalls('POST', /^\/payment_intents$/).filter((c) => !c.params.capture_method);

            await run(D);
            let row = await getRow(h.env, b.id);
            assert.equal(row.balance_status, 'failed');
            assert.equal(row.balance_attempts, 1);
            assert.equal(row.status, 'confirmed');
            const guestFail = h.mail(/Action needed: balance/, 'jane@example.com');
            assert.equal(guestFail.length, 1);
            assert.match(guestFail[0].html, new RegExp(`https://w\\.example/pay-balance/${b.id}\\?t=[a-f0-9]{40}`));
            assert.equal(h.mail(/Balance failed \(try 1 of 4\)/, OWNER).length, 1);

            // same day again: no extra attempt
            await run(D, 14);
            assert.equal(chargeCalls().length, 1);

            // next day: attempt 2
            await run(day(1));
            row = await getRow(h.env, b.id);
            assert.equal(row.balance_attempts, 2);
            assert.equal(row.status, 'confirmed');
            assert.equal(chargeCalls().length, 2);
            assert.equal(h.mail(/Balance failed \(try 2 of 4\)/, OWNER).length, 1);

            await run(day(2));
            row = await getRow(h.env, b.id);
            assert.equal(row.balance_attempts, 3);
            assert.equal(row.status, 'confirmed');

            // 4th failure => cancelled
            await run(day(3));
            row = await getRow(h.env, b.id);
            assert.equal(row.balance_attempts, 4);
            assert.equal(row.status, 'cancelled');
            assert.equal(row.cancel_reason, 'balance_failed');
            assert.equal(h.mail(/Reservation cancelled/, 'jane@example.com').length, 1);
            assert.equal(h.mail(/CANCELLED \(balance not paid\)/, OWNER).length, 1);
            assert.equal(guestFailCount(h), 3, 'three "action needed" emails before cancel');
            // idempotency keys differ per attempt
            const keys = chargeCalls().map((c) => c.headers['Idempotency-Key']);
            assert.equal(new Set(keys).size, 4);

            // dates released: availability free and a new guest can book
            const avail = await (await worker.fetch(get('/api/availability/4'), h.env, h.ctx)).json();
            assert.deepEqual(avail.dates, []);
            await run(day(4));
            assert.equal(chargeCalls().length, 4, 'no more charges after cancel');
        });

        test('declined then succeeds on the retry day', async () => {
            h.stripeBehavior.declineOffSession = true;
            const b = await balanceBooking();
            await run(D);
            assert.equal((await getRow(h.env, b.id)).balance_status, 'failed');
            h.stripeBehavior.declineOffSession = false;
            await run(day(1));
            const row = await getRow(h.env, b.id);
            assert.equal(row.balance_status, 'paid');
            assert.equal(row.status, 'confirmed');
            assert.equal(row.balance_attempts, 2);
        });

        test('no saved card => counts as a failed attempt (guest gets a pay link)', async () => {
            const b = await balanceBooking({ stripe_payment_method_id: null });
            await run(D);
            assert.equal((await getRow(h.env, b.id)).balance_status, 'failed');
            assert.equal(h.stripeCalls('POST', /^\/payment_intents$/).length, 0);
            assert.equal(h.mail(/Action needed: balance/).length, 1);
        });

        test('transfer balance reminders: guest reminder, second reminder, owner alert; never cancelled', async () => {
            const b = await insertBooking(h.env, {
                payment_method: 'transfer', check_in: day(40), check_out: day(43), balance_due_date: D,
                balance_status: 'manual', balance_cents: 50000, pay_now_cents: 50000, total_cents: 100000, stripe_customer_id: null, stripe_payment_method_id: null
            });
            await run(D);
            assert.equal(h.mail(/Balance due for your stay/, 'jane@example.com').length, 1);
            await run(day(1));
            await run(day(2));
            assert.equal(h.mail(/Balance due for your stay/).length, 1);
            await run(day(3));
            assert.equal(h.mail(/Balance due for your stay/).length, 2);
            await run(day(5));
            assert.equal(h.mail(/Transfer balance still unpaid/, OWNER).length, 1);
            await run(day(6));
            assert.equal(h.mail(/Transfer balance still unpaid/, OWNER).length, 1);
            assert.equal((await getRow(h.env, b.id)).status, 'confirmed');
            assert.equal(h.stripe.length, 0);
        });
    });

    function guestFailCount(hh) {
        return hh.mail(/Action needed: balance/, 'jane@example.com').length;
    }

    // ------------------------------------------------------------ deposit hold
    describe('f. $300 damage deposit hold', () => {
        const holdCalls = () => h.stripeCalls('POST', /^\/payment_intents$/).filter((c) => c.params.capture_method === 'manual');
        const paidBooking = (over = {}) => insertBooking(h.env, { balance_status: 'none', balance_cents: 0, balance_due_date: null, pay_now_cents: 100000, total_cents: 100000, paid_cents: 100000, ...over });

        test('hold (manual capture) placed exactly 2 days before check-in', async () => {
            const b = await paidBooking({ check_in: day(2), check_out: day(5) });
            const early = await paidBooking({ check_in: day(3), check_out: day(6) });
            await run(D);
            assert.equal(holdCalls().length, 1);
            const p = holdCalls()[0].params;
            assert.equal(p.amount, '30000');
            assert.equal(p.capture_method, 'manual');
            assert.equal(p.off_session, 'true');
            assert.equal(p.confirm, 'true');
            assert.equal(p.customer, 'cus_test_1');
            assert.equal(p.payment_method, 'pm_test_1');
            assert.equal(p['metadata[booking_id]'], b.id);
            const row = await getRow(h.env, b.id);
            assert.equal(row.deposit_hold_status, 'held');
            assert.match(row.deposit_hold_pi, /^pi_test_/);
            assert.equal((await getRow(h.env, early.id)).deposit_hold_status, 'none');
            assert.equal(h.mail(/Deposit hold placed/, 'jane@example.com').length, 1);
            // next day the other booking gets its hold; the first is not re-held
            await run(day(1));
            assert.equal(holdCalls().length, 2);
            assert.equal((await getRow(h.env, early.id)).deposit_hold_status, 'held');
        });

        test('transfer bookings never get a card hold', async () => {
            await paidBooking({ check_in: day(1), check_out: day(4), payment_method: 'transfer', deposit_hold_status: 'manual', stripe_customer_id: null, stripe_payment_method_id: null });
            await run(D);
            assert.equal(holdCalls().length, 0);
        });

        test('hold released 2 days after check-out (not before), guest emailed', async () => {
            const b = await paidBooking({ check_in: day(-5), check_out: day(-2), deposit_hold_status: 'held', deposit_hold_pi: 'pi_hold_9', deposit_hold_at: new Date().toISOString() });
            const notYet = await paidBooking({ check_in: day(-4), check_out: day(-1), deposit_hold_status: 'held', deposit_hold_pi: 'pi_hold_8', deposit_hold_at: new Date().toISOString() });
            h.pis.pi_hold_9 = { id: 'pi_hold_9', status: 'requires_capture' };
            await run(D);
            const cancels = h.stripeCalls('POST', /\/cancel$/);
            assert.deepEqual(cancels.map((c) => c.path), ['/payment_intents/pi_hold_9/cancel']);
            assert.equal((await getRow(h.env, b.id)).deposit_hold_status, 'released');
            assert.equal((await getRow(h.env, notYet.id)).deposit_hold_status, 'held');
            assert.equal(h.mail(/Deposit hold released/, 'jane@example.com').length, 1);
            await run(day(1));
            assert.equal((await getRow(h.env, notYet.id)).deposit_hold_status, 'released');
        });

        test('declined hold => failed, one owner alert per day, retried next day', async () => {
            h.stripeBehavior.declineHold = true;
            const b = await paidBooking({ check_in: day(2), check_out: day(5) });
            await run(D);
            assert.equal((await getRow(h.env, b.id)).deposit_hold_status, 'failed');
            assert.equal(h.mail(/Deposit hold failed/, OWNER).length, 1);
            h.stripeBehavior.declineHold = false;
            await run(day(1));
            assert.equal((await getRow(h.env, b.id)).deposit_hold_status, 'held');
        });

        test('long hold is re-authorised after 6 days', async () => {
            const b = await paidBooking({ check_in: day(-1), check_out: day(12), deposit_hold_status: 'held', deposit_hold_pi: 'pi_old', deposit_hold_at: new Date(Date.now() - 7 * 86400000).toISOString() });
            h.pis.pi_old = { id: 'pi_old', status: 'requires_capture' };
            await run(D);
            const row = await getRow(h.env, b.id);
            assert.match(row.deposit_hold_pi, /^pi_test_/);
            assert.notEqual(row.deposit_hold_pi, 'pi_old');
            assert.equal(row.deposit_hold_status, 'held');
            assert.equal(h.pis.pi_old.status, 'canceled');
        });

        test('cancelled booking with a live hold gets the hold released', async () => {
            const b = await paidBooking({ status: 'cancelled', check_in: day(10), check_out: day(12), deposit_hold_status: 'held', deposit_hold_pi: 'pi_orphan' });
            h.pis.pi_orphan = { id: 'pi_orphan', status: 'requires_capture' };
            await run(D);
            assert.equal((await getRow(h.env, b.id)).deposit_hold_status, 'released');
            assert.equal(h.pis.pi_orphan.status, 'canceled');
        });
    });

    // ------------------------------------------------------------ guest messages
    describe('f. guest emails sent once each', () => {
        const stayRow = (over) => insertBooking(h.env, { balance_status: 'none', balance_cents: 0, balance_due_date: null, pay_now_cents: 100000, total_cents: 100000, paid_cents: 100000, ...over });

        test('pre-arrival (7 days), checkout reminder (day before), review request (day after) once each', async () => {
            const pre = await stayRow({ check_in: day(7), check_out: day(10) });
            const tooEarly = await stayRow({ check_in: day(9), check_out: day(12) });
            const out = await stayRow({ check_in: day(-2), check_out: day(1) });
            const review = await stayRow({ check_in: day(-5), check_out: day(-2) });
            const old = await stayRow({ check_in: day(-20), check_out: day(-12) });
            for (let i = 0; i < 4; i++) await run(day(i));
            // run again the same days (daily claim) and one more day
            await run(day(1));

            assert.equal(h.mail(/One week to go/, 'jane@example.com').length, 2, 'pre-arrival for `pre` (day 0) and `tooEarly` (day 2)');
            const sentTo = async (id) => JSON.parse((await getRow(h.env, id)).sent_flags);
            assert.ok((await sentTo(pre.id)).pre_arrival);
            assert.ok((await sentTo(tooEarly.id)).pre_arrival);
            assert.ok((await sentTo(out.id)).checkout_reminder);
            assert.ok(!(await sentTo(out.id)).pre_arrival, 'no pre-arrival after check-in');
            assert.ok((await sentTo(review.id)).review_request);
            assert.deepEqual(await sentTo(old.id), {});

            assert.equal(h.mail(/Checkout tomorrow/, 'jane@example.com').length, 1);
            // `review` on day 0 (check-out + 2) and `out` on day 2 (check-out + 1 day after leaving): once each
            assert.equal(h.mail(/Thank you for staying/, 'jane@example.com').length, 2);
            assert.ok((await sentTo(out.id)).review_request);
            assert.equal(h.mail(/Send arrival instructions/, OWNER).length, 2);
        });
    });

    // ------------------------------------------------------------ monthly tax report
    describe('f. monthly tax report', () => {
        test('sent on the 1st for the previous month: confirmed direct bookings by check-in month', async () => {
            await insertBooking(h.env, { check_in: '2026-12-10', check_out: '2026-12-13' });
            await insertBooking(h.env, { check_in: '2026-12-20', check_out: '2026-12-22', property_id: 5 });
            await insertBooking(h.env, { check_in: '2026-11-28', check_out: '2026-12-02' }); // November check-in
            await insertBooking(h.env, { check_in: '2026-12-15', check_out: '2026-12-17', status: 'transfer_request', payment_method: 'transfer' });
            await insertBooking(h.env, { check_in: '2026-12-18', check_out: '2026-12-19', status: 'cancelled' });

            const rep = await buildTaxReport(h.env, '2027-01-01');
            assert.equal(rep.monthLabel, 'December 2026');
            assert.equal(rep.lines.length, 2);
            assert.deepEqual(rep.totals, { subtotal: 180000, state: 10800, local: 1800, county: 9000 });

            await runScheduled(h.env, centralDate('2027-01-01', 12));
            const mail = h.mail(/Tax report December 2026/, OWNER);
            assert.equal(mail.length, 1);
            for (const s of [fmtMoney(10800), fmtMoney(1800), fmtMoney(9000), fmtMoney(180000), 'Twenty First', 'Westlight']) {
                assert.ok(mail[0].html.includes(s), `tax report missing ${s}`);
            }
            await runScheduled(h.env, centralDate('2027-01-01', 15));
            assert.equal(h.mail(/Tax report/).length, 1, 'only once');
        });

        test('not sent on other days; report month is the month before', async () => {
            await runScheduled(h.env, centralDate('2027-01-02', 12));
            assert.equal(h.mail(/Tax report/).length, 0);
            const rep = await buildTaxReport(h.env, '2027-03-01');
            assert.equal(rep.monthLabel, 'February 2027');
        });

        test('an empty month still sends a report saying so', async () => {
            await runScheduled(h.env, centralDate('2027-02-01', 12));
            const m = h.mail(/Tax report January 2027/, OWNER);
            assert.equal(m.length, 1);
            assert.ok(m[0].html.includes('No direct bookings'));
        });
    });

    test('count helper sanity', async () => {
        assert.equal(await count(), 0);
    });
});
