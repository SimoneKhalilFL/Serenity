// (A) Owner emails name the guest in subject AND heading. (B) Stripe fee notice + "refund minus Stripe fee" on cancel.
// Everything here is fake test data: no real guest, card or Stripe call.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import worker from '../src/index.js';
import * as T from '../src/templates.js';
import siteConfig from '../../config.js';
import rentalAgreement from '../../shared/rental-agreement.js';
import { getProperty } from '../src/properties.js';
import { fmtDateRange } from '../src/util.js';
import { agreementTerms } from '../src/agreement.js';
import { runScheduled } from '../src/cron.js';
import { sampleBooking } from '../src/test-emails.js';
import {
    SKIP_REASON, TODAY, plus, makeHarness, post, bookBody, signedWebhook, sessionCompletedEvent, getRow, insertBooking, centralDate, stripeFee
} from './support/harness.js';

const OWNER = 'FloridaRental2020@gmail.com';
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const westlight = getProperty(5);
const twentyFirst = getProperty(4);
const heading = (mail) => /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(mail.html)[1];
const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

// ---------------------------------------------------------------- A. owner emails
describe('stay range for subjects and headings', () => {
    test('same month, month change, year change, and bad input', () => {
        assert.equal(fmtDateRange('2027-09-09', '2027-09-12'), 'Sep 9-12, 2027');
        assert.equal(fmtDateRange('2027-09-29', '2027-10-02'), 'Sep 29 - Oct 2, 2027');
        assert.equal(fmtDateRange('2027-12-30', '2028-01-02'), 'Dec 30, 2027 - Jan 2, 2028');
        assert.equal(fmtDateRange('2027-09-09', ''), 'Sep 9, 2027');
        assert.equal(fmtDateRange('2027-09-09', '2027-09-09'), 'Sep 9, 2027');
    });
});

describe('owner emails carry the guest name in subject and heading', () => {
    const booking = (over = {}) => sampleBooking(5, 'card', { id: 'SAF-S5HJBT', guest_name: 'Simone Khalil', check_in: '2027-09-09', check_out: '2027-09-12', ...over });

    test('new card booking: exact subject and heading, name + phone + email + guest count in the table', () => {
        const b = booking();
        const m = T.ownerNewBooking(westlight, b, 'https://w.example/admin/b/x', null);
        assert.equal(m.subject, 'New booking: Simone Khalil - Westlight, Sep 9-12, 2027 (3 nights) [SAF-S5HJBT]');
        assert.equal(heading(m), 'New booking: Simone Khalil - Westlight, Sep 9-12, 2027 (3 nights)');
        for (const part of ['Guest name', 'Simone Khalil', 'Phone', '(555) 010-0000', 'Email', 'sample.guest@example.com', 'Guests', 'SAF-S5HJBT']) {
            assert.ok(m.html.includes(part), `html has ${part}`);
        }
        assert.ok(m.text.includes('Simone Khalil') && m.text.includes('Guest name: Simone Khalil'));
    });

    test('transfer request: subject and heading', () => {
        const b = booking({ payment_method: 'transfer', status: 'transfer_request' });
        const m = T.ownerTransferRequest(westlight, b, 'https://w.example/admin/b/x');
        assert.equal(m.subject, 'Transfer request: Simone Khalil - Westlight, Sep 9-12, 2027 (3 nights) [SAF-S5HJBT]');
        assert.equal(heading(m), 'Transfer request: Simone Khalil - Westlight, Sep 9-12, 2027 (3 nights)');
        assert.ok(m.html.includes('Guest name') && m.html.includes('(555) 010-0000') && m.html.includes('sample.guest@example.com'));
    });

    test('conflict alert and generic booking alert (cancellation, dispute, reminders) use the same pattern', () => {
        const b = booking();
        const c = T.ownerConflict(westlight, b, ['2027-09-10'], 'https://w.example/x');
        assert.equal(c.subject, 'CHECK DATES: possible double-booking: Simone Khalil - Westlight, Sep 9-12, 2027 (3 nights) [SAF-S5HJBT]');
        assert.ok(heading(c).startsWith('CHECK DATES: possible double-booking: Simone Khalil - Westlight'));
        const x = T.ownerBookingAlert('CANCELLED (balance not paid)', westlight, b, 'The balance could not be charged.', [['Reason', 'card declined']], 'https://w.example/x');
        assert.equal(x.subject, 'CANCELLED (balance not paid): Simone Khalil - Westlight, Sep 9-12, 2027 (3 nights) [SAF-S5HJBT]');
        assert.equal(heading(x), 'CANCELLED (balance not paid): Simone Khalil - Westlight, Sep 9-12, 2027 (3 nights)');
        assert.ok(x.html.includes('card declined') && x.html.includes('Guest name'));
    });

    test('guest name is HTML-escaped in the heading and table; subject stays plain text and one line', () => {
        const b = booking({ guest_name: '<img src=x onerror=alert(1)> & "Co"\r\nBcc: evil@example.com', guest_phone: '<b>555</b>' });
        for (const m of [T.ownerNewBooking(westlight, b, 'https://w.example/x', null), T.ownerBookingAlert('Balance paid', westlight, b, 'x <i>y</i>', [['Note', '<u>z</u>']], null)]) {
            assert.ok(!m.html.includes('<img src=x'), 'no raw tag');
            assert.ok(!m.html.includes('<b>555</b>') && !m.html.includes('<i>y</i>') && !m.html.includes('<u>z</u>'));
            assert.ok(heading(m).includes('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;Co&quot;'));
            assert.ok(!/[\r\n]/.test(m.subject), 'subject has no line break');
        }
    });

    test('missing guest name still gives a clear subject and heading', () => {
        for (const name of ['', '   ', null, undefined]) {
            const m = T.ownerNewBooking(westlight, booking({ guest_name: name }), 'https://w.example/x', null);
            assert.ok(m.subject.startsWith('New booking: Guest (name missing) - Westlight, Sep 9-12, 2027'), m.subject);
            assert.ok(heading(m).includes('Guest (name missing)'));
        }
        assert.equal(T.ownerGuestName(null), 'Guest (name missing)');
    });

    test('one-night stay says "1 night"; Twenty First works too', () => {
        const m = T.ownerNewBooking(twentyFirst, booking({ property_id: 4, check_in: '2027-03-01', check_out: '2027-03-02', nights: 1 }), 'https://w.example/x', null);
        assert.ok(m.subject.startsWith('New booking: Simone Khalil - Twenty First, Mar 1-2, 2027 (1 night) ['), m.subject);
    });
});

describe('owner emails, end to end', { skip: SKIP_REASON }, () => {
    let h;
    beforeEach(() => {
        h = makeHarness();
    });
    afterEach(() => h.restore());
    const call = (req) => worker.fetch(req, h.env, h.ctx);
    const run = (ymd, hour = 12) => runScheduled(h.env, centralDate(ymd, hour));
    const NAME = 'Jane Tester';

    test('card booking webhook: owner subject and heading name the guest, dates and condo', async () => {
        const res = await call(post('/api/book', bookBody()));
        const { bookingId } = await res.json();
        await call(signedWebhook(h.env, sessionCompletedEvent(await getRow(h.env, bookingId))));
        const mail = h.mail(/^New booking:/, OWNER);
        assert.equal(mail.length, 1);
        assert.match(mail[0].subject, new RegExp(`^New booking: ${NAME} - Twenty First, .+, \\d{4} \\(3 nights\\) \\[${bookingId}\\]$`));
        assert.ok(decode(heading(mail[0])).startsWith(`New booking: ${NAME} - Twenty First, `));
        assert.ok(mail[0].html.includes('(555) 123-4567') && mail[0].html.includes('jane@example.com'));
    });

    test('transfer request: owner subject and heading name the guest', async () => {
        const res = await call(post('/api/book', bookBody({ method: 'transfer' })));
        const { bookingId } = await res.json();
        const mail = h.mail(/^Transfer request:/, OWNER);
        assert.equal(mail.length, 1);
        assert.match(mail[0].subject, new RegExp(`^Transfer request: ${NAME} - Twenty First, .+ \\[${bookingId}\\]$`));
        assert.ok(heading(mail[0]).startsWith(`Transfer request: ${NAME} - Twenty First, `));
    });

    test('balance auto-cancel and balance-failed alerts to the owner name the guest', async () => {
        h.stripeBehavior.declineOffSession = true;
        const D = plus(10);
        const b = await insertBooking(h.env, {
            check_in: plus(70), check_out: plus(73), balance_due_date: D, total_cents: 100000, pay_now_cents: 50000, balance_cents: 50000, paid_cents: 50000, balance_status: 'scheduled'
        });
        await run(D);
        const failed = h.mail(/^Balance failed \(try 1 of 4\):/, OWNER);
        assert.equal(failed.length, 1);
        assert.ok(failed[0].subject.includes(`${NAME} - Twenty First`) && failed[0].subject.endsWith(`[${b.id}]`));
        assert.ok(heading(failed[0]).startsWith(`Balance failed (try 1 of 4): ${NAME} - Twenty First`));
        for (const n of [1, 2, 3]) await run(plus(n, D));
        const cancelled = h.mail(/^CANCELLED \(balance not paid\):/, OWNER);
        assert.equal(cancelled.length, 1);
        assert.ok(cancelled[0].subject.includes(`${NAME} - Twenty First`) && cancelled[0].subject.endsWith(`[${b.id}]`));
        assert.ok(heading(cancelled[0]).startsWith(`CANCELLED (balance not paid): ${NAME} - Twenty First`));
        assert.ok(cancelled[0].html.includes('(555-123-4567)') || cancelled[0].html.includes('555-123-4567'));
    });

    test('dispute alert finds the booking from the disputed payment and names the guest', async () => {
        const b = await insertBooking(h.env, { stripe_payment_intent_id: 'pi_disputed_1' });
        const ev = { id: 'evt_dd', type: 'charge.dispute.created', data: { object: { amount: 5000, charge: 'ch_1', payment_intent: 'pi_disputed_1', reason: 'fraudulent', metadata: {} } } };
        await call(signedWebhook(h.env, ev));
        const mail = h.mail(/^DISPUTE OPENED/, OWNER);
        assert.equal(mail.length, 1);
        assert.ok(mail[0].subject.includes(`${NAME} - Twenty First`) && mail[0].subject.endsWith(`[${b.id}]`), mail[0].subject);
        const unknown = { id: 'evt_dd2', type: 'charge.dispute.created', data: { object: { amount: 100, charge: 'ch_<x>', payment_intent: 'pi_none', metadata: {} } } };
        await call(signedWebhook(h.env, unknown));
        assert.equal(h.mail(/^DISPUTE OPENED/, OWNER).length, 2, 'still alerts when no booking matches');
        assert.ok(!h.mail(/^DISPUTE OPENED/, OWNER)[1].html.includes('ch_<x>'), 'charge id escaped');
    });
});

// ---------------------------------------------------------------- B. Stripe fee notice
describe('card refund fee notice: wording is the same everywhere', () => {
    const NOTE = 'Card payments: the card processing fee Stripe charges us (about 2.9% + $0.30 on each payment) is not returned when a payment is refunded, so that fee is deducted from the amount we refund to you.';

    test('config.js SITE_CONTACT, the shared agreement and the card confirmation email carry it', () => {
        assert.equal(siteConfig.SITE_CONTACT.cancellationFeeNote, NOTE);
        assert.equal(rentalAgreement.CARD_FEE_NOTE, NOTE);
        const card = sampleBooking(4, 'card');
        const m = T.guestConfirmation(twentyFirst, card);
        assert.ok(m.html.includes('processing fee Stripe charges us') && m.html.includes('deducted from the amount we refund to you'));
        assert.ok(m.text.includes(NOTE));
    });

    test('agreement text v7: card wording has the fee sentence, transfer wording does not, form (both) has it', () => {
        assert.equal(rentalAgreement.VERSION, '2026-12-v7');
        const text = (p) => p.flatMap((s) => s.items).join('\n');
        assert.ok(text(agreementTerms(twentyFirst, sampleBooking(4, 'card'))).includes(NOTE));
        assert.ok(!text(agreementTerms(twentyFirst, sampleBooking(4, 'transfer'))).includes('processing fee'));
        // booking form: no payment method given => shows the card sentence, with or without the config value passed in
        assert.ok(text(rentalAgreement.terms(twentyFirst, {})).includes(NOTE));
        assert.ok(text(rentalAgreement.terms(twentyFirst, { cancellationFeeNote: 'CUSTOM FEE NOTE' })).includes('CUSTOM FEE NOTE'));
    });

    test('transfer guests are not told about a card fee', () => {
        const t = sampleBooking(4, 'transfer');
        for (const m of [T.guestTransferInstructions(twentyFirst, t), T.guestTransferConfirmed(twentyFirst, t)]) {
            assert.ok(!m.html.includes('processing fee'), m.subject);
        }
        assert.ok(!T.guestCancelledByOwner(twentyFirst, sampleBooking(4, 'transfer', { paid_cents: 5000 }), 0).html.includes('processing fee'));
    });

    test('terms.html and the payments doc mention it', () => {
        const terms = readFileSync(join(root, 'terms.html'), 'utf8');
        assert.ok(/processing fee[^<]*not returned when a payment is refunded/i.test(terms));
        const doc = readFileSync(join(root, 'docs', 'payments', 'DIRECT-BOOKING.md'), 'utf8');
        assert.ok(doc.includes('2026-12-v7') && /processing fee/i.test(doc));
    });
});

describe('guest cancellation email states refund and fee', () => {
    test('refund minus fee: paid, fee kept, refunded, and the reason', () => {
        const m = T.guestCancelledByOwner(twentyFirst, sampleBooking(4, 'card', { status: 'cancelled', paid_cents: 3057 }), 2938, { feeCents: 119 });
        for (const part of ['$29.38', '$1.19', '$30.57', 'Amount paid', 'Card processing fee (kept by Stripe)', 'Refunded to your card', 'deducted from your refund']) {
            assert.ok(m.html.includes(part), `html: ${part}`);
        }
        assert.ok(m.text.includes('Amount paid $30.57') && m.text.includes('refunded $29.38'));
    });

    test('full refund (no fee) keeps the old wording; no refund on a card booking carries the fee note', () => {
        const full = T.guestCancelledByOwner(twentyFirst, sampleBooking(4, 'card', { status: 'cancelled' }), 45360);
        assert.ok(full.html.includes('$453.60') && !full.html.includes('processing fee'));
        const none = T.guestCancelledByOwner(twentyFirst, sampleBooking(4, 'card', { status: 'cancelled', paid_cents: 45360 }), 0);
        assert.ok(none.html.includes('will be in touch about any refund') || none.html.includes('be in touch about any refund'));
        assert.ok(none.html.includes('processing fee'));
    });
});

describe('admin: refund minus Stripe fee on cancel', { skip: SKIP_REASON }, () => {
    let h;
    beforeEach(() => {
        h = makeHarness();
    });
    afterEach(() => h.restore());
    const call = (req) => worker.fetch(req, h.env, h.ctx);
    const getPage = (path) => call(new Request(`https://w.example${path}`));
    const adminPostForm = (id, token, action, extra = {}) =>
        new Request(`https://w.example/admin/b/${id}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ t: token, action, ...extra })
        });
    const tokenFor = async (id) => (await import('../src/links.js')).makeToken(h.env, 'admin', id);
    const refundCalls = () => h.stripeCalls('POST', /^\/refunds$/);
    /** One card payment of $30.57, paid in full (the example from the owner). */
    const small = (over = {}) => insertBooking(h.env, { balance_status: 'none', balance_cents: 0, balance_due_date: null, pay_now_cents: 3057, total_cents: 3057, paid_cents: 3057, ...over });

    test('the fee for $30.57 at 2.9% + 30c is $1.19, so the guest gets $29.38', () => {
        assert.equal(stripeFee(3057), 119);
        assert.equal(3057 - stripeFee(3057), 2938);
    });

    test('cancel + "Refund minus Stripe fee": refunds paid minus the real Stripe fee, records fee_cents, emails the guest the numbers', async () => {
        const row = await small();
        h.stripeFees.pi_dep_1 = 119;
        const token = await tokenFor(row.id);
        const html = await (await call(adminPostForm(row.id, token, 'cancel', { refund: 'net', notify: '1', nonce: 'nonce-net-0001' }))).text();
        assert.ok(html.includes('Refunded $29.38') && html.includes('paid $30.57 minus Stripe fee $1.19'), html.slice(0, 600));
        const calls = refundCalls();
        assert.equal(calls.length, 1);
        assert.equal(calls[0].params.payment_intent, 'pi_dep_1');
        assert.equal(calls[0].params.amount, '2938');
        assert.equal(calls[0].headers['Idempotency-Key'], `refund-${row.id}-nonce-net-0001-pi_dep_1`);
        // the fee was read from Stripe with the balance transaction expanded
        const feeReads = h.stripeCalls('GET', /^\/payment_intents\/pi_dep_1$/);
        assert.ok(feeReads.length >= 1 && feeReads[0].params['expand[0]'] === 'latest_charge.balance_transaction');
        const after = await getRow(h.env, row.id);
        assert.equal(after.status, 'cancelled');
        assert.equal(after.refunded_cents, 2938);
        const ev = await h.env.DB.prepare("SELECT detail FROM events WHERE booking_id = ? AND type = 'refunded'").bind(row.id).first();
        const d = JSON.parse(ev.detail);
        assert.deepEqual([d.cents, d.fee_cents, d.paid_cents, d.mode], [2938, 119, 3057, 'net']);
        const mail = h.mail(/Reservation cancelled/, 'jane@example.com');
        assert.equal(mail.length, 1);
        for (const part of ['$29.38', '$1.19', '$30.57']) assert.ok(mail[0].html.includes(part), part);
        // refresh: nothing more
        await call(adminPostForm(row.id, token, 'cancel', { refund: 'net', notify: '1', nonce: 'nonce-net-0001' }));
        assert.equal(refundCalls().length, 1);
    });

    test('two payments: each is refunded minus its own fee, balance payment first', async () => {
        const row = await insertBooking(h.env, { balance_status: 'paid', balance_payment_intent_id: 'pi_bal_1', paid_cents: 100000, pay_now_cents: 50000, balance_cents: 50000, total_cents: 100000 });
        h.stripeFees.pi_bal_1 = stripeFee(50000);
        h.stripeFees.pi_dep_1 = stripeFee(50000);
        const token = await tokenFor(row.id);
        await call(adminPostForm(row.id, token, 'cancel', { refund: 'net', nonce: 'nonce-net-0002' }));
        assert.deepEqual(refundCalls().map((c) => [c.params.payment_intent, c.params.amount]), [['pi_bal_1', String(50000 - 1480)], ['pi_dep_1', String(50000 - 1480)]]);
        assert.equal((await getRow(h.env, row.id)).refunded_cents, 100000 - 2960);
    });

    test('Full refund stays available and refunds everything (owner-caused cancellation); No refund does nothing', async () => {
        const full = await small();
        h.stripeFees.pi_dep_1 = 119;
        await call(adminPostForm(full.id, await tokenFor(full.id), 'cancel', { refund: 'full', notify: '1', nonce: 'nonce-full-0001' }));
        assert.equal(refundCalls()[0].params.amount, '3057');
        assert.equal((await getRow(h.env, full.id)).refunded_cents, 3057);
        assert.ok(!h.mail(/Reservation cancelled/)[0].html.includes('processing fee'), 'full refund email says nothing about a fee');
        h.stripe.length = 0;
        const none = await small({ check_in: plus(100), check_out: plus(102), stripe_payment_intent_id: 'pi_dep_2' });
        await call(adminPostForm(none.id, await tokenFor(none.id), 'cancel', { refund: 'none', nonce: 'nonce-none-0001' }));
        assert.equal(refundCalls().length, 0);
    });

    test('fee cannot be read from Stripe: nothing is refunded, booking is still cancelled, owner is told, guest is not told a refund happened', async () => {
        for (const fee of [undefined, null]) {
            const row = await small({ check_in: plus(fee === null ? 110 : 120), check_out: plus(fee === null ? 112 : 122), stripe_payment_intent_id: `pi_nofee_${fee === null ? 'n' : 'u'}` });
            if (fee === null) h.stripeFees[row.stripe_payment_intent_id] = null;
            const html = await (await call(adminPostForm(row.id, await tokenFor(row.id), 'cancel', { refund: 'net', notify: '1', nonce: `nonce-nofee-000${fee === null ? 1 : 2}` }))).text();
            assert.ok(html.includes('Could not read the Stripe fee'), html.slice(0, 500));
            assert.equal((await getRow(h.env, row.id)).status, 'cancelled');
            assert.equal((await getRow(h.env, row.id)).refunded_cents, 0);
        }
        assert.equal(refundCalls().length, 0);
        assert.ok(!h.mail(/Reservation cancelled/)[0].html.includes('was issued to the card'));
    });

    test('fee as large as the payment: nothing to refund; Stripe refusing the refund is reported', async () => {
        const tiny = await small({ pay_now_cents: 30, total_cents: 30, paid_cents: 30 });
        h.stripeFees.pi_dep_1 = 31;
        const html = await (await call(adminPostForm(tiny.id, await tokenFor(tiny.id), 'cancel', { refund: 'net', nonce: 'nonce-tiny-0001' }))).text();
        assert.ok(html.includes('nothing is left to refund'));
        assert.equal(refundCalls().length, 0);

        const row = await small({ check_in: plus(130), check_out: plus(132), stripe_payment_intent_id: 'pi_fail_1' });
        h.stripeFees.pi_fail_1 = 119;
        h.stripeBehavior.failRefund = true;
        const html2 = await (await call(adminPostForm(row.id, await tokenFor(row.id), 'cancel', { refund: 'net', notify: '1', nonce: 'nonce-fail-0001' }))).text();
        assert.ok(html2.includes('Stripe could not refund $29.38'));
        assert.equal((await getRow(h.env, row.id)).refunded_cents, 0);
    });

    test('a transfer booking never uses the net refund (no Stripe calls)', async () => {
        const row = await insertBooking(h.env, { payment_method: 'transfer', balance_status: 'manual', stripe_payment_intent_id: null, stripe_customer_id: null, stripe_payment_method_id: null });
        await call(adminPostForm(row.id, await tokenFor(row.id), 'cancel', { refund: 'net', notify: '1', nonce: 'nonce-xfer-0001' }));
        assert.equal(h.stripe.length, 0);
        assert.equal((await getRow(h.env, row.id)).status, 'cancelled');
    });

    test('cancel screen: shows the numbers, net is the default inside the policy window, none inside 60 days', async () => {
        const far = await small({ check_in: plus(90), check_out: plus(92) });
        h.stripeFees.pi_dep_1 = 119;
        const page = await (await getPage(`/admin/b/${far.id}?t=${await tokenFor(far.id)}`)).text();
        assert.ok(page.includes('Will refund $29.38 (paid $30.57 minus Stripe fee $1.19)'));
        assert.ok(/value="net" checked/.test(page) && !/value="none" checked/.test(page) && !/value="full" checked/.test(page));
        assert.ok(page.includes('Full refund: $30.57') && page.includes('No refund'));
        assert.ok(page.includes('data-say="Will refund $29.38 (paid $30.57 minus Stripe fee $1.19) to the guest card now."'));

        const near = await small({ check_in: plus(30), check_out: plus(32), stripe_payment_intent_id: 'pi_near_1' });
        h.stripeFees.pi_near_1 = 119;
        const page2 = await (await getPage(`/admin/b/${near.id}?t=${await tokenFor(near.id)}`)).text();
        assert.ok(/value="none" checked/.test(page2) && !/value="net" checked/.test(page2), 'inside 60 days: default is no refund');
        assert.ok(page2.includes('inside the no-refund window'));
    });

    test('cancel screen when the fee cannot be read: net option disabled with the reason, default is not a refund', async () => {
        const row = await small();
        const page = await (await getPage(`/admin/b/${row.id}?t=${await tokenFor(row.id)}`)).text();
        assert.ok(/value="net" disabled/.test(page) && page.includes('not available (Could not read the Stripe fee'));
        assert.ok(/value="none" checked/.test(page));
    });

    test('transfer booking page has no refund-minus-fee option and makes no Stripe call', async () => {
        const row = await insertBooking(h.env, { payment_method: 'transfer', balance_status: 'manual', stripe_payment_intent_id: null });
        const page = await (await getPage(`/admin/b/${row.id}?t=${await tokenFor(row.id)}`)).text();
        assert.ok(!page.includes('Refund minus Stripe fee'));
        assert.equal(h.stripe.length, 0);
        void TODAY;
    });
});
