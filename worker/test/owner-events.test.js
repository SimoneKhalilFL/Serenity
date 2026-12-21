// Short owner-only notes for: transfer marked paid, admin cancel, deposit charged, deposit hold placed / released.
// Each one names the guest, condo, dates and booking id in subject AND heading, goes only to OWNER_EMAIL, and is sent once.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import * as T from '../src/templates.js';
import { getProperty } from '../src/properties.js';
import { runScheduled } from '../src/cron.js';
import { sampleBooking, TEST_EMAILS } from '../src/test-emails.js';
import { SKIP_REASON, plus, makeHarness, getRow, insertBooking, centralDate, stripeFee } from './support/harness.js';

const OWNER = 'FloridaRental2020@gmail.com';
const GUEST = 'jane@example.com';
const NAME = 'Jane Tester';
const heading = (mail) => /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(mail.html)[1];
const prop = getProperty(4);

describe('owner event emails: templates', () => {
    const b = (over = {}) => sampleBooking(4, 'card', { id: 'SAF-OWN001', guest_name: 'Simone Khalil', check_in: '2027-09-09', check_out: '2027-09-12', ...over });
    const url = 'https://w.example/admin/b/x';

    test('every one has the guest name, condo, dates and id in subject and heading', () => {
        const mails = [
            ['Transfer marked paid', T.ownerTransferPaid(prop, b({ payment_method: 'transfer' }), true, url)],
            ['Cancelled', T.ownerCancelled(prop, b(), { refundCents: 2938, feeCents: 119, guestEmailed: true }, url)],
            ['Deposit charged', T.ownerDepositCharged(prop, b(), 12500, 'broken lamp', true, url)],
            ['Damage hold placed', T.ownerDepositHold(prop, b(), 'placed', url)],
            ['Damage hold released', T.ownerDepositHold(prop, b(), 'released', url)],
            ['Damage hold released', T.ownerDepositHold(prop, b(), 'released_manual', url)]
        ];
        for (const [label, m] of mails) {
            assert.equal(m.subject, `${label}: Simone Khalil - Twenty First, Sep 9-12, 2027 (3 nights) [SAF-OWN001]`);
            assert.equal(heading(m), `${label}: Simone Khalil - Twenty First, Sep 9-12, 2027 (3 nights)`);
            assert.ok(m.html.includes('Guest name') && m.html.includes('Phone') && m.html.includes('SAF-OWN001'));
        }
    });

    test('contents: amounts, fee, reason, what the guest was emailed', () => {
        const paid = T.ownerTransferPaid(prop, b({ payment_method: 'transfer', paid_cents: 45360 }), true, url);
        assert.ok(paid.html.includes('Amount received') && paid.html.includes('$453.60') && paid.html.includes('dates are now blocked') && paid.html.includes('signed agreement attached'));
        assert.ok(T.ownerTransferPaid(prop, b({ payment_method: 'transfer' }), false, url).html.includes('NOT SENT'));

        const c = T.ownerCancelled(prop, b({ paid_cents: 3057 }), { refundCents: 2938, feeCents: 119, guestEmailed: true }, url);
        for (const part of ['$29.38', '$1.19', 'Stripe fee kept', 'Yes, cancellation notice', 'dates are released']) assert.ok(c.html.includes(part), part);
        assert.ok(T.ownerCancelled(prop, b(), { refundCents: 0, feeCents: 0, guestEmailed: null }, url).html.includes('No (you chose not to)'));
        assert.ok(T.ownerCancelled(prop, b(), { refundCents: 0, feeCents: 0, guestEmailed: false }, url).html.includes('NOT SENT'));

        const d = T.ownerDepositCharged(prop, b(), 12500, 'broken <lamp>', true, url);
        assert.ok(d.html.includes('$125.00') && d.html.includes('$175.00 released') && d.html.includes('broken &lt;lamp&gt;') && !d.html.includes('<lamp>'));
        assert.ok(T.ownerDepositCharged(prop, b(), 30000, 'x', true, url).html.includes('Nothing left to release'));
    });

    test('name is escaped and a missing name is handled', () => {
        for (const name of ['<b>X</b> & Co', '']) {
            const m = T.ownerDepositHold(prop, b({ guest_name: name }), 'placed', url);
            assert.ok(!m.html.includes('<b>X</b>'));
            assert.ok(name ? heading(m).includes('&lt;b&gt;X&lt;/b&gt; &amp; Co') : heading(m).includes('Guest (name missing)'));
        }
    });

    test('test-email generator has all five samples, in the owner group, built from the same templates', async () => {
        const ids = ['owner-transfer-paid-4', 'owner-cancelled-4', 'owner-deposit-charged-4', 'owner-hold-placed-4', 'owner-hold-released-4'];
        for (const id of ids) {
            const e = TEST_EMAILS.find((x) => x.id === id);
            assert.ok(e, id);
            const { mail } = await e.build({ env: {}, pdfs: new Map() });
            assert.ok(mail.subject.includes('Sample Guest - Twenty First, Jun 1-4, 2027 (3 nights) [SAF-SAMPLE-4]'), mail.subject);
            assert.ok(heading(mail).includes('Sample Guest - Twenty First'));
        }
    });
});

describe('owner event emails: real flows (in-memory D1, fake network)', { skip: SKIP_REASON }, () => {
    let h;
    beforeEach(() => {
        h = makeHarness();
    });
    afterEach(() => h.restore());
    const call = (req) => worker.fetch(req, h.env, h.ctx);
    const run = (ymd, hour = 12) => runScheduled(h.env, centralDate(ymd, hour));
    const adminPost = (id, token, action, extra = {}) =>
        new Request(`https://w.example/admin/b/${id}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ t: token, action, ...extra })
        });
    const tokenFor = async (id) => (await import('../src/links.js')).makeToken(h.env, 'admin', id);
    const ownerMail = (re) => h.mail(re, OWNER);
    /** Owner notes never go to the guest. */
    const notToGuest = (re) => assert.equal(h.mail(re, GUEST).length, 0, `${re} must not reach the guest`);
    const named = (m) => {
        assert.ok(m.subject.includes(`${NAME} - Twenty First, `), m.subject);
        assert.ok(heading(m).includes(`${NAME} - Twenty First, `), heading(m));
        assert.deepEqual(m.to, [OWNER]);
    };

    test('transfer marked paid: one owner note with the amount, dates blocked, guest emailed; repeat click sends nothing more', async () => {
        const row = await insertBooking(h.env, { payment_method: 'transfer', status: 'transfer_request', paid_cents: 0, balance_status: 'manual', stripe_payment_intent_id: null, stripe_customer_id: null, stripe_payment_method_id: null, check_in: plus(60), check_out: plus(63) });
        const token = await tokenFor(row.id);
        await call(adminPost(row.id, token, 'mark_paid'));
        const mail = ownerMail(/^Transfer marked paid:/);
        assert.equal(mail.length, 1);
        named(mail[0]);
        assert.ok(mail[0].subject.endsWith(`[${row.id}]`));
        assert.ok(mail[0].html.includes('Amount received') && mail[0].html.includes('$500.00') && mail[0].html.includes('now blocked'));
        assert.ok(mail[0].html.includes('Booking confirmation with the signed agreement attached'));
        notToGuest(/Transfer marked paid/);
        assert.equal(h.mail(/Booking confirmed/, GUEST).length, 1, 'the guest still gets their own confirmation');
        await call(adminPost(row.id, token, 'mark_paid'));
        assert.equal(ownerMail(/^Transfer marked paid:/).length, 1);
        // "Resend guest confirmation" does not produce another owner note
        await call(adminPost(row.id, token, 'resend'));
        assert.equal(ownerMail(/^Transfer marked paid:/).length, 1);
    });

    test('transfer marked paid when the guest email fails: the owner note says so', async () => {
        const row = await insertBooking(h.env, { payment_method: 'transfer', status: 'transfer_request', paid_cents: 0, balance_status: 'manual', stripe_payment_intent_id: null, check_in: plus(60), check_out: plus(63) });
        h.resendFails = true;
        await call(adminPost(row.id, await tokenFor(row.id), 'mark_paid'));
        const mail = ownerMail(/^Transfer marked paid:/);
        assert.equal(mail.length, 1);
        assert.ok(mail[0].html.includes('NOT SENT'));
    });

    test('admin cancel: one owner note with refund, Stripe fee kept and guest emailed; refresh does not repeat it', async () => {
        const row = await insertBooking(h.env, { balance_status: 'none', balance_cents: 0, balance_due_date: null, pay_now_cents: 3057, total_cents: 3057, paid_cents: 3057 });
        h.stripeFees.pi_dep_1 = stripeFee(3057);
        const token = await tokenFor(row.id);
        const form = { refund: 'net', notify: '1', nonce: 'nonce-own-0001' };
        await call(adminPost(row.id, token, 'cancel', form));
        const mail = ownerMail(/^Cancelled:/);
        assert.equal(mail.length, 1);
        named(mail[0]);
        for (const part of ['$29.38', '$1.19', 'Stripe fee kept', 'Yes, cancellation notice', '$30.57']) assert.ok(mail[0].html.includes(part), part);
        notToGuest(/^Cancelled:/);
        assert.equal(h.mail(/Reservation cancelled/, GUEST).length, 1, 'the guest still gets their own notice');
        await call(adminPost(row.id, token, 'cancel', form));
        assert.equal(ownerMail(/^Cancelled:/).length, 1, 'refresh sends nothing more');
    });

    test('admin cancel without a guest email or refund says so', async () => {
        const row = await insertBooking(h.env, {});
        await call(adminPost(row.id, await tokenFor(row.id), 'cancel', { refund: 'none', nonce: 'nonce-own-0002' }));
        const mail = ownerMail(/^Cancelled:/);
        assert.equal(mail.length, 1);
        assert.ok(mail[0].html.includes('No (you chose not to)') && mail[0].html.includes('None issued'));
        assert.equal(h.mail(/Reservation cancelled/, GUEST).length, 0);
    });

    test('balance auto-cancel keeps its own alert and does NOT also send the admin "Cancelled" note', async () => {
        h.stripeBehavior.declineOffSession = true;
        const D = plus(10);
        await insertBooking(h.env, { check_in: plus(70), check_out: plus(73), balance_due_date: D, total_cents: 100000, pay_now_cents: 50000, balance_cents: 50000, paid_cents: 50000, balance_status: 'scheduled' });
        for (const n of [0, 1, 2, 3]) await run(plus(n, D));
        assert.equal(ownerMail(/^CANCELLED \(balance not paid\):/).length, 1);
        assert.equal(ownerMail(/^Cancelled:/).length, 0);
    });

    test('deposit charged: one owner note (amount, reason, rest released) and the guest still gets theirs', async () => {
        const row = await insertBooking(h.env, { deposit_hold_status: 'held', deposit_hold_pi: 'pi_hold_1' });
        h.pis.pi_hold_1 = { id: 'pi_hold_1', status: 'requires_capture' };
        const token = await tokenFor(row.id);
        await call(adminPost(row.id, token, 'capture_deposit', { amount: '125.50', reason: 'broken lamp' }));
        const mail = ownerMail(/^Deposit charged:/);
        assert.equal(mail.length, 1);
        named(mail[0]);
        for (const part of ['$125.50', 'broken lamp', '$174.50 released', 'Yes, with the reason']) assert.ok(mail[0].html.includes(part), part);
        notToGuest(/^Deposit charged:/);
        assert.equal(h.mail(/Damage deposit charge/, GUEST).length, 1);
        // a second submit is refused by Stripe / status: no second owner note
        await call(adminPost(row.id, token, 'capture_deposit', { amount: '999', reason: 'again' }));
        assert.equal(ownerMail(/^Deposit charged:/).length, 1);
    });

    test('hold placed and released by the daily job: one owner note each, once, not to the guest', async () => {
        const D = plus(10);
        const row = await insertBooking(h.env, { check_in: plus(11), check_out: plus(14), deposit_hold_status: 'none' });
        await run(D);
        await run(D, 15);
        const placed = ownerMail(/^Damage hold placed:/);
        assert.equal(placed.length, 1);
        named(placed[0]);
        assert.ok(placed[0].html.includes('$300.00'));
        notToGuest(/^Damage hold placed/);
        assert.equal(h.mail(/Deposit hold placed/, GUEST).length, 1);
        assert.equal((await getRow(h.env, row.id)).deposit_hold_status, 'held');

        // two days after check-out the job releases it
        await run(plus(16, D));
        await run(plus(17, D));
        const released = ownerMail(/^Damage hold released:/);
        assert.equal(released.length, 1);
        named(released[0]);
        assert.ok(released[0].html.includes('Released automatically'));
        notToGuest(/^Damage hold released/);
        assert.equal(h.mail(/Deposit hold released/, GUEST).length, 1);
    });

    test('hold released by hand: owner note only when a live hold was released; refresh sends nothing; guest is not emailed', async () => {
        const row = await insertBooking(h.env, { deposit_hold_status: 'held', deposit_hold_pi: 'pi_hold_9' });
        h.pis.pi_hold_9 = { id: 'pi_hold_9', status: 'requires_capture' };
        const token = await tokenFor(row.id);
        await call(adminPost(row.id, token, 'release_deposit'));
        await call(adminPost(row.id, token, 'release_deposit'));
        const mail = ownerMail(/^Damage hold released:/);
        assert.equal(mail.length, 1);
        assert.ok(mail[0].html.includes('You released it') && mail[0].html.includes('not emailed'));
        assert.equal(h.emails.filter((e) => e.to.includes(GUEST)).length, 0);
    });
});
