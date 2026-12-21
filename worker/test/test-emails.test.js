// Owner "test copies of all guest emails": goes only to OWNER_EMAIL, sample data, nothing persisted.
// Every text, code and file here is fake test data.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { TEST_EMAILS, TEST_SEND_DELAY_MS, TEST_BANNER_TEXT, sampleBooking, markAsTest } from '../src/test-emails.js';
import { SKIP_REASON, plus, makeHarness, makeR2, get, insertBooking } from './support/harness.js';

const OWNER = 'FloridaRental2020@gmail.com';
const PDF = (extra = '') => new TextEncoder().encode(`%PDF-1.4 fake test file ${extra}`);

describe('test emails (units)', () => {
    test('catalog covers every guest email once, delay is 700 ms, banner and prefix are applied', () => {
        assert.equal(TEST_SEND_DELAY_MS, 700);
        assert.equal(new Set(TEST_EMAILS.map((e) => e.id)).size, TEST_EMAILS.length);
        assert.equal(TEST_EMAILS.length, 31);
        const b = sampleBooking(4);
        assert.equal(b.guest_name, 'Sample Guest');
        assert.equal(b.check_in, '2027-06-01');
        assert.equal(b.check_out, '2027-06-04');
        assert.equal(b.guests, 2);
        assert.ok(b.id.startsWith('SAF-SAMPLE'));
        const m = markAsTest({ subject: 'Hello', html: '<!doctype html><html><body style="x"><p>hi</p></body></html>', text: 'hi' });
        assert.equal(m.subject, '[TEST] Hello');
        assert.ok(m.html.includes(`<body style="x"><div`) && m.html.includes(TEST_BANNER_TEXT));
        assert.ok(m.text.startsWith(TEST_BANNER_TEXT));
    });
});

describe('test emails (in-memory D1, fake R2/Resend)', { skip: SKIP_REASON }, () => {
    let h;
    beforeEach(() => {
        h = makeHarness({ TEST_EMAIL_DELAY_MS: '0' });
        h.env.AGREEMENTS = makeR2();
    });
    afterEach(() => h.restore());

    const call = (req) => worker.fetch(req, h.env, h.ctx);
    const urlPost = (path, fields) =>
        new Request(`https://w.example${path}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
    const testSend = (over = {}) => urlPost('/admin/messages', { k: 'k', section: 'test_emails', nonce: `nonce-${Math.random().toString(36).slice(2, 12)}`, ...over });
    const saveText = (pid, over = {}) => call(urlPost('/admin/messages', { k: 'k', property_id: String(pid), checkin: 'Hi {first_name}.', checkout: 'Bye {first_name}.', ...over }));
    const upload = (pid, kind, name, bytes) => {
        const fd = new FormData();
        fd.set('k', 'k');
        fd.set('property_id', String(pid));
        fd.set('section', 'upload');
        fd.set('kind', kind);
        fd.set('file', new File([bytes], name, { type: 'application/pdf' }));
        return call(new Request('https://w.example/admin/messages', { method: 'POST', body: fd }));
    };
    const count = async (table) => (await h.env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n;
    const subjects = () => h.emails.map((e) => e.subject);

    async function seed() {
        await saveText(4, { checkin: 'Garage {garage_code}. Net {wifi_network} / {wifi_password}. TESTARRIVE4', checkout: 'Leave. TESTDEPART4' });
        await saveText(5, { property_id: '5', checkin: 'Gym {fitness_code}, pool {pool_code}. TESTARRIVE5', checkout: 'Leave. TESTDEPART5' });
        for (const pid of [4, 5]) {
            await upload(pid, 'checkin', `in-${pid}.pdf`, PDF(`in${pid}`));
            await upload(pid, 'checkout', `out-${pid}.pdf`, PDF(`out${pid}`));
            await upload(pid, 'thankyou', `thx-${pid}.pdf`, PDF(`thx${pid}`));
        }
    }

    test('wrong or missing key: 403 and nothing is sent', async () => {
        assert.equal((await call(testSend({ k: 'wrong' }))).status, 403);
        assert.equal((await call(testSend({ k: '' }))).status, 403);
        assert.equal(h.emails.length, 0);
        assert.equal(await count('job_runs'), 0);
    });

    test('the page has the button, a one-time nonce, and the key-gated POST form', async () => {
        const page = await (await call(get('/admin/messages?k=k'))).text();
        assert.ok(page.includes('Send me test copies of all guest emails'));
        assert.match(page, /name="section" value="test_emails"><input type="hidden" name="nonce" value="[0-9a-f-]{36}"/);
    });

    test('sends all 31 samples ONLY to the owner, [TEST] subjects, banner, attachments, real texts; nothing persisted', async () => {
        await seed();
        h.emails.length = 0;
        const res = await call(testSend({ to: 'evil@example.com', guest_email: 'evil@example.com', OWNER_EMAIL: 'evil@example.com' }));
        assert.equal(res.status, 200);
        const html = await res.text();
        assert.ok(html.includes('31 of 31 sent'));

        assert.equal(h.emails.length, 31);
        for (const e of h.emails) {
            assert.deepEqual(e.to, [OWNER]);
            assert.equal(e.reply_to, OWNER);
            assert.ok(e.subject.startsWith('[TEST] '), e.subject);
            assert.ok(e.html.includes(TEST_BANNER_TEXT) && e.text.includes(TEST_BANNER_TEXT));
            assert.ok(!JSON.stringify(e).toLowerCase().includes('evil@example.com'));
            assert.ok(!JSON.stringify(e.to).includes('sample.guest@example.com'), 'the fake guest address is never a recipient');
        }

        const one = (re) => {
            const m = h.emails.filter((e) => re.test(e.subject));
            assert.equal(m.length, 1, String(re));
            return m[0];
        };
        // agreement PDFs on the confirmations (built, not read from storage)
        const confirmations = h.emails.filter((e) => /^\[TEST\] Booking confirmed/.test(e.subject));
        assert.equal(confirmations.length, 3, 'card x2 + transfer-confirmed');
        for (const c of confirmations) {
            assert.equal(c.attachments.length, 1);
            assert.match(c.attachments[0].filename, /^Rental-Agreement-SAF-SAMPLE-\d\.pdf$/);
            assert.ok(Buffer.from(c.attachments[0].content, 'base64').toString('latin1').startsWith('%PDF'));
        }
        assert.ok(confirmations.some((c) => c.subject.includes('Westlight')));
        assert.equal(one(/Next step: pay by Zelle/).attachments.length, 1);

        // the generic ones
        for (const re of [/Receipt: balance paid/, /Action needed: balance/, /Balance due for your stay/, /Refund issued/, /Deposit hold placed/, /Deposit hold released/, /Damage deposit charge/, /One week to go/]) one(re);
        assert.equal(h.emails.filter((e) => /Reservation cancelled/.test(e.subject)).length, 4, 'balance-cancelled + owner-cancelled with, without and minus-fee refund');
        const failed = one(/Action needed: balance/);
        assert.ok(failed.html.includes('example.invalid') && failed.text.includes('example.invalid'));
        assert.ok(h.emails.some((e) => /Reservation cancelled/.test(e.subject) && e.html.includes('A refund of')));
        assert.ok(h.emails.some((e) => /Reservation cancelled/.test(e.subject) && e.html.includes('will be in touch about any refund')));

        // real stored text + real attachments, both condos
        const ci4 = h.emails.find((e) => /Your check-in information: Twenty First/.test(e.subject));
        const ci5 = h.emails.find((e) => /Your check-in information: Westlight/.test(e.subject));
        assert.ok(ci4.html.includes('TESTARRIVE4') && ci5.html.includes('TESTARRIVE5'));
        assert.ok(ci4.html.includes('Sample door code 0000') && ci5.html.includes('Sample door code 0000'));
        assert.deepEqual(ci4.attachments.map((a) => a.filename), ['in-4.pdf']);
        assert.deepEqual(ci5.attachments.map((a) => a.filename), ['in-5.pdf']);
        const co4 = h.emails.find((e) => /Check-out information: Twenty First/.test(e.subject));
        const co5 = h.emails.find((e) => /Check-out information: Westlight/.test(e.subject));
        assert.ok(co4.html.includes('TESTDEPART4') && co5.html.includes('TESTDEPART5'));
        assert.deepEqual(co4.attachments.map((a) => a.filename), ['out-4.pdf']);
        assert.deepEqual(co5.attachments.map((a) => a.filename), ['out-5.pdf']);
        assert.deepEqual(one(/Thank you for staying at Twenty First/).attachments.map((a) => a.filename), ['thx-4.pdf']);
        assert.deepEqual(one(/Thank you for staying at Westlight/).attachments.map((a) => a.filename), ['thx-5.pdf']);
        assert.equal(Buffer.from(ci4.attachments[0].content, 'base64').toString(), '%PDF-1.4 fake test file in4');

        // empty codes show the visible marker in test mode only
        for (const e of [ci4, ci5]) assert.ok(e.html.includes('[CODE NOT SET YET]') && e.text.includes('[CODE NOT SET YET]'));
        assert.ok(!ci4.html.includes('{garage_code}') && !ci5.html.includes('{pool_code}'));

        // nothing persisted: no bookings, events, flags; only the one-time form marker
        assert.equal(await count('bookings'), 0);
        assert.equal(await count('events'), 0);
        assert.equal(await count('property_codes'), 0, 'codes untouched');
        assert.equal(await count('property_messages'), 4, 'stored texts untouched (2 per condo)');
        const jobs = (await h.env.DB.prepare('SELECT name FROM job_runs').all()).results;
        assert.equal(jobs.length, 1);
        assert.ok(jobs[0].name.startsWith('testemails-'));
        assert.equal(h.stripe.length, 0);
        assert.deepEqual(h.env.AGREEMENTS.keys().filter((k) => k.startsWith('agreements/')), [], 'sample agreements are not stored');
    });

    test('a code that IS set is used as-is; only the empty ones get the marker', async () => {
        await saveText(5, { checkin: 'Gym {fitness_code}, pool {pool_code}.' });
        await call(urlPost('/admin/messages', { k: 'k', property_id: '5', section: 'codes', code_pool_code: 'POOL-77' }));
        h.emails.length = 0;
        await call(testSend({ only: 'checkin-5' }));
        assert.equal(h.emails.length, 1);
        assert.ok(h.emails[0].html.includes('Gym [CODE NOT SET YET], pool POOL-77.'));
    });

    test('real sends still refuse while a code is empty (and never show the marker)', async () => {
        await saveText(5, { checkin: 'Gym {fitness_code}, pool {pool_code}.' });
        const row = await insertBooking(h.env, { property_id: 5, check_in: plus(5), check_out: plus(8) });
        const token = await (await import('../src/links.js')).makeToken(h.env, 'admin', row.id);
        const r = await (await call(urlPost(`/admin/b/${row.id}`, { t: token, action: 'send_msg', kind: 'checkin', nonce: 'nonce-refuse-0001' }))).text();
        assert.ok(r.includes('Add the fitness code and pool code in Messages first.'));
        assert.equal(h.emails.length, 0);
        // and a test send afterwards does not change that
        await call(testSend({ only: 'checkin-5' }));
        h.emails.length = 0;
        const again = await (await call(urlPost(`/admin/b/${row.id}`, { t: token, action: 'send_msg', kind: 'checkin', nonce: 'nonce-refuse-0002' }))).text();
        assert.ok(again.includes('Add the fitness code and pool code in Messages first.'));
        assert.equal(h.emails.length, 0);
    });

    test('double submit with one nonce sends one set; a new nonce sends a new set', async () => {
        const req = () => testSend({ nonce: 'nonce-double-0001' });
        const [a, b] = await Promise.all([call(req()), call(req())]);
        const texts = [await a.text(), await b.text()];
        assert.equal(texts.filter((t) => t.includes('31 of 31 sent')).length, 1);
        assert.equal(texts.filter((t) => t.includes('already sent')).length, 1);
        assert.equal(h.emails.length, 31);
        assert.ok((await (await call(req())).text()).includes('already sent'));
        assert.equal(h.emails.length, 31);
        await call(testSend({ nonce: 'nonce-double-0002' }));
        assert.equal(h.emails.length, 62);
        assert.ok((await (await call(testSend({ nonce: 'x' }))).text()).includes('Reload the page'));
        assert.equal(h.emails.length, 62);
    });

    test('failures are listed with a retry form that resends only the failed ones, still to the owner only', async () => {
        h.resendFails = true;
        const page = await (await call(testSend())).text();
        assert.ok(page.includes('0 of 31 sent') && page.includes('31 failed') && page.includes('FAILED'));
        const m = /name="only" value="([^"]+)"/.exec(page);
        assert.ok(m, 'retry form present');
        assert.equal(m[1].split(',').length, 31);
        h.resendFails = false;
        h.emails.length = 0;
        const retried = await (await call(testSend({ only: 'checkin-4,thanks-5,not-a-real-id', nonce: 'nonce-retry-0001' }))).text();
        assert.ok(retried.includes('2 of 2 sent'));
        assert.equal(h.emails.length, 2);
        assert.ok(h.emails.every((e) => e.to.length === 1 && e.to[0] === OWNER));
        h.emails.length = 0;
        await call(testSend({ only: 'not-a-real-id', nonce: 'nonce-retry-0002' }));
        assert.equal(h.emails.length, 0, 'an unknown id sends nothing');
        assert.equal(subjects().length, 0);
    });

    test('with no owner email configured nothing is sent', async () => {
        h.env.OWNER_EMAIL = '';
        const page = await (await call(testSend())).text();
        assert.ok(page.includes('owner email is not configured'));
        assert.equal(h.emails.length, 0);
    });
});
