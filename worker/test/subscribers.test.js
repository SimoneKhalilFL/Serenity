// Specials email list: public sign-up, unsubscribe, owner page (address, test, broadcast, CSV). All addresses are fake.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../src/index.js';
import { makeToken } from '../src/links.js';
import * as T from '../src/templates.js';
import { SKIP_REASON, makeHarness, get, post } from './support/harness.js';

describe('marketing email templates (units)', () => {
    test('broadcast body: escapes HTML, paragraphs, line breaks, https links', () => {
        const html = T.marketingBodyHtml('Hi <b>there</b>\nline two\n\nSee https://stayatflorida.com/deals. Thanks & bye');
        assert.ok(!html.includes('<b>there</b>'), 'raw html is escaped');
        assert.ok(html.includes('&lt;b&gt;there&lt;/b&gt;'));
        assert.ok(html.includes('<br>line two'));
        assert.equal((html.match(/<p /g) || []).length, 2, 'blank line = new paragraph');
        assert.ok(html.includes('<a href="https://stayatflorida.com/deals" style="color:#2f7f86">https://stayatflorida.com/deals</a>.'), 'trailing dot stays outside the link');
        assert.ok(html.includes('Thanks &amp; bye'));
        assert.equal(T.marketingBodyHtml('   '), '');
    });

    test('welcome and broadcast carry unsubscribe link, headers and the postal address', () => {
        const unsub = 'https://w.example/unsubscribe/5?t=abc';
        const w = T.subscriberWelcome(unsub, '1 Sample St\nTown, FL 32000');
        assert.ok(w.html.includes(unsub) && w.text.includes(unsub));
        assert.ok(w.html.includes('1 Sample St<br>Town, FL 32000') && w.text.includes('Town, FL 32000'));
        assert.equal(w.headers['List-Unsubscribe'], `<${unsub}>`);
        assert.equal(w.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
        const b = T.specialsBroadcast('Fall special', 'Save 10%.', unsub, 'PO Box 1');
        assert.equal(b.subject, 'Fall special');
        assert.ok(b.html.includes('Fall special') && b.html.includes('Save 10%.') && b.html.includes(unsub) && b.html.includes('PO Box 1'));
        assert.ok(b.text.includes('Save 10%.') && b.text.includes(unsub));
    });
});

describe('specials list (in-memory D1)', { skip: SKIP_REASON }, () => {
    let h;
    beforeEach(() => {
        h = makeHarness();
    });
    afterEach(() => h.restore());

    const call = (req) => worker.fetch(req, h.env, h.ctx);
    const sub = (email, over = {}, headers = {}) => call(post('/api/subscribe', { email, source: 'footer', website: '', ...over }, headers));
    const formPost = (path, fields) =>
        new Request(`https://w.example${path}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
    const rows = async () => (await h.env.DB.prepare('SELECT * FROM subscribers ORDER BY id').all()).results;
    const unsubUrl = async (id) => `/unsubscribe/${id}?t=${await makeToken(h.env, 'unsub', String(id))}`;
    const ADDRESS = 'StayAtFlorida\n1 Sample Street\nTown, FL 32000';
    const saveAddress = () => call(formPost('/admin/subscribers', { k: 'k', section: 'address', address: ADDRESS }));

    test('schema has the subscribers table and the 007 migration is plain idempotent SQL', async () => {
        const r = await h.env.DB.prepare("SELECT name FROM sqlite_master WHERE name = 'subscribers'").all();
        assert.equal(r.results.length, 1);
        const { readFileSync } = await import('node:fs');
        const sql = readFileSync(new URL('../migrations/007-subscribers.sql', import.meta.url), 'utf8');
        h.env.DB._db.exec(sql);
        h.env.DB._db.exec(sql);
    });

    test('valid sign-up: stored lowercased, welcome email with working unsubscribe link', async () => {
        const res = await sub('  Jane.Guest@Example.COM ', { source: 'Footer Box!!' });
        assert.equal(res.status, 200);
        assert.equal((await res.json()).ok, true);
        const [r] = await rows();
        assert.equal(r.email, 'jane.guest@example.com');
        assert.equal(r.status, 'active');
        assert.equal(r.source, 'footerbox');
        assert.ok(r.welcome_sent_at);
        const mail = h.mail(/specials list/i, 'jane.guest@example.com');
        assert.equal(mail.length, 1);
        assert.ok(mail[0].html.includes(`/unsubscribe/${r.id}?t=`));
        assert.equal(mail[0].headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    });

    test('invalid emails and junk bodies are rejected; nothing stored or sent', async () => {
        for (const email of ['', 'nope', 'a@b', 'a b@c.com', 'x'.repeat(260) + '@example.com']) {
            const res = await sub(email);
            assert.equal(res.status, 422, email);
            assert.equal((await res.json()).code, 'bad_email');
        }
        const junk = await call(new Request('https://w.example/api/subscribe', { method: 'POST', body: 'not json' }));
        assert.equal(junk.status, 400);
        assert.equal((await rows()).length, 0);
        assert.equal(h.emails.length, 0);
    });

    test('honeypot: looks successful but stores nothing and sends nothing', async () => {
        const res = await sub('bot@example.com', { website: 'http://spam.example' });
        assert.equal(res.status, 200);
        assert.equal((await rows()).length, 0);
        assert.equal(h.emails.length, 0);
    });

    test('duplicate sign-up says thanks but sends no second email', async () => {
        await sub('dup@example.com');
        const again = await sub('DUP@example.com');
        assert.equal(again.status, 200);
        assert.equal((await rows()).length, 1);
        assert.equal(h.mail(/specials list/i).length, 1);
    });

    test('rate limit: 10 sign-ups per IP per hour, then 429', async () => {
        for (let i = 0; i < 10; i++) assert.equal((await sub(`u${i}@example.com`)).status, 200);
        const res = await sub('u10@example.com');
        assert.equal(res.status, 429);
        assert.equal((await res.json()).code, 'rate_limited');
        assert.equal((await rows()).length, 10);
        // another address is not blocked
        assert.equal((await sub('other@example.com', {}, { 'CF-Connecting-IP': '198.51.100.7' })).status, 200);
    });

    test('a mail failure does not break sign-up (welcome_sent_at stays empty)', async () => {
        h.resendFails = true;
        const res = await sub('mailfail@example.com');
        assert.equal(res.status, 200);
        const [r] = await rows();
        assert.equal(r.status, 'active');
        assert.equal(r.welcome_sent_at, null);
    });

    test('CORS: sign-up works from the site origin and is denied for others', async () => {
        const ok = await call(post('/api/subscribe', { email: 'c@example.com' }, { Origin: 'https://stayatflorida.com' }));
        assert.equal(ok.headers.get('Access-Control-Allow-Origin'), 'https://stayatflorida.com');
        const no = await call(post('/api/subscribe', { email: 'd@example.com' }, { Origin: 'https://evil.example' }));
        assert.equal(no.headers.get('Access-Control-Allow-Origin'), null);
    });

    test('unsubscribe: GET asks first (no change), POST unsubscribes, bad token is refused, re-subscribe reactivates', async () => {
        await sub('leave@example.com');
        const [r] = await rows();
        const url = await unsubUrl(r.id);
        const page = await call(get(url));
        assert.equal(page.status, 200);
        assert.ok((await page.text()).includes('Unsubscribe me'));
        assert.equal((await rows())[0].status, 'active', 'a GET (mail scanner prefetch) changes nothing');

        const bad = await call(get(`/unsubscribe/${r.id}?t=wrong`));
        assert.equal(bad.status, 404);
        const badPost = await call(new Request(`https://w.example/unsubscribe/${r.id}?t=wrong`, { method: 'POST' }));
        assert.equal(badPost.status, 404);
        assert.equal((await rows())[0].status, 'active');
        assert.equal((await call(get('/unsubscribe/9999?t=x'))).status, 404);

        const done = await call(new Request(`https://w.example${url}`, { method: 'POST', body: 'List-Unsubscribe=One-Click' }));
        assert.equal(done.status, 200);
        assert.ok((await done.text()).includes('You are unsubscribed'));
        const after = (await rows())[0];
        assert.equal(after.status, 'unsubscribed');
        assert.ok(after.unsubscribed_at);

        h.emails.length = 0;
        await sub('leave@example.com');
        assert.equal((await rows())[0].status, 'active');
        assert.equal(h.mail(/specials list/i).length, 1, 'welcome again after a deliberate re-subscribe');
    });

    test('admin page needs the key; CSV export lists everyone and neutralizes formulas', async () => {
        assert.equal((await call(get('/admin/subscribers'))).status, 403);
        assert.equal((await call(get('/admin/subscribers?k=bad'))).status, 403);
        assert.equal((await call(formPost('/admin/subscribers', { k: 'bad', section: 'send' }))).status, 403);
        await sub('one@example.com');
        await sub('two@example.com', {}, { 'CF-Connecting-IP': '198.51.100.8' });
        await h.env.DB.prepare("INSERT INTO subscribers (email, status, source, created_at) VALUES ('=cmd@example.com', 'unsubscribed', 'x', '2026-12-01T00:00:00Z')").run();
        const csv = await call(get('/admin/subscribers?k=k&format=csv'));
        assert.equal(csv.status, 200);
        assert.ok(csv.headers.get('Content-Type').startsWith('text/csv'));
        const text = await csv.text();
        assert.ok(text.startsWith('email,status,source,subscribed_at,unsubscribed_at,last_emailed_at'));
        assert.ok(text.includes('one@example.com,active,footer'));
        assert.ok(text.includes('two@example.com'));
        assert.ok(text.includes("'=cmd@example.com,unsubscribed"), 'formula prefix neutralized');
        const page = await (await call(get('/admin/subscribers?k=k'))).text();
        assert.ok(page.includes('<strong>2</strong> active') && page.includes('1 unsubscribed') && page.includes('3 total'));
    });

    test('broadcast is blocked until the mailing address is saved, then reaches active subscribers only', async () => {
        await sub('a@example.com');
        await sub('b@example.com');
        await sub('gone@example.com');
        const gone = (await rows()).find((r) => r.email === 'gone@example.com');
        await call(new Request(`https://w.example${await unsubUrl(gone.id)}`, { method: 'POST' }));
        h.emails.length = 0;

        const fields = { k: 'k', section: 'send', subject: 'Fall special', body: 'Save 10% this fall.\n\nhttps://stayatflorida.com', campaign: 'camp-1' };
        const blocked = await (await call(formPost('/admin/subscribers', fields))).text();
        assert.ok(blocked.includes('Save your mailing address first'));
        assert.equal(h.emails.length, 0);

        await saveAddress();
        const ok = await (await call(formPost('/admin/subscribers', fields))).text();
        assert.ok(ok.includes('Sent to 2 subscribers'));
        const sent = h.emails.filter((e) => e.batch);
        assert.deepEqual(sent.map((e) => e.to[0]).sort(), ['a@example.com', 'b@example.com']);
        for (const e of sent) {
            assert.equal(e.subject, 'Fall special');
            assert.ok(e.html.includes('Save 10% this fall.') && e.html.includes('1 Sample Street'));
            assert.ok(/\/unsubscribe\/\d+\?t=[a-f0-9]{40}/.test(e.html), 'personal unsubscribe link');
            assert.ok(e.headers['List-Unsubscribe'].startsWith('<https://w.example/unsubscribe/'));
        }
        const ids = new Set(sent.map((e) => /unsubscribe\/(\d+)/.exec(e.html)[1]));
        assert.equal(ids.size, 2, 'each recipient has their own link');
        const after = await rows();
        assert.ok(after.filter((r) => r.status === 'active').every((r) => r.last_campaign === 'camp-1' && r.last_sent_at));
        assert.equal(after.find((r) => r.email === 'gone@example.com').last_campaign, null);
    });

    test('sending the same campaign twice (double click) does not email anyone twice', async () => {
        await saveAddress();
        await sub('a@example.com');
        const fields = { k: 'k', section: 'send', subject: 'S', body: 'B', campaign: 'camp-2' };
        await call(formPost('/admin/subscribers', fields));
        h.emails.length = 0;
        const again = await (await call(formPost('/admin/subscribers', fields))).text();
        assert.ok(again.includes('already has this email'));
        assert.equal(h.emails.length, 0);
    });

    test('big list continues in batches under the per-send limit, nobody twice', async () => {
        h.env.BROADCAST_MAX_PER_SEND = '120';
        await saveAddress();
        for (let i = 0; i < 250; i++) {
            await h.env.DB.prepare("INSERT INTO subscribers (email, status, source, created_at) VALUES (?, 'active', 'x', '2026-12-01T00:00:00Z')").bind(`bulk${i}@example.com`).run();
        }
        const fields = { k: 'k', section: 'send', subject: 'Big', body: 'Hello', campaign: 'camp-3' };
        const r1 = await (await call(formPost('/admin/subscribers', fields))).text();
        assert.ok(r1.includes('Sent to 120. 130 more'));
        assert.equal(h.batches, 2, '120 = one batch of 100 + one of 20');
        const r2 = await (await call(formPost('/admin/subscribers', fields))).text();
        assert.ok(r2.includes('Sent to 120. 10 more'));
        const r3 = await (await call(formPost('/admin/subscribers', fields))).text();
        assert.ok(r3.includes('Sent to 10 subscribers. That is everyone'));
        const to = h.emails.filter((e) => e.batch).map((e) => e.to[0]);
        assert.equal(to.length, 250);
        assert.equal(new Set(to).size, 250, 'nobody got it twice');
    });

    test('a Resend failure stops the send, marks nobody as sent, and a retry works', async () => {
        await saveAddress();
        await sub('a@example.com');
        const fields = { k: 'k', section: 'send', subject: 'S', body: 'B', campaign: 'camp-4' };
        h.resendFails = true;
        const fail = await (await call(formPost('/admin/subscribers', fields))).text();
        assert.ok(fail.includes('Sending stopped after 0 emails'));
        assert.equal((await rows())[0].last_campaign, null);
        h.resendFails = false;
        const retry = await (await call(formPost('/admin/subscribers', fields))).text();
        assert.ok(retry.includes('Sent to 1 subscriber.'));
    });

    test('broadcast validation: subject and message required, test send goes only to the owner', async () => {
        await saveAddress();
        await sub('a@example.com');
        h.emails.length = 0;
        const noSubject = await (await call(formPost('/admin/subscribers', { k: 'k', section: 'send', subject: '', body: 'x', campaign: 'c' }))).text();
        assert.ok(noSubject.includes('Write a subject first'));
        const noBody = await (await call(formPost('/admin/subscribers', { k: 'k', section: 'send', subject: 'x', body: ' ', campaign: 'c' }))).text();
        assert.ok(noBody.includes('Write the message first'));
        assert.equal(h.emails.length, 0);

        const test = await (await call(formPost('/admin/subscribers', { k: 'k', section: 'test', subject: 'Hello', body: 'Body text', campaign: 'c' }))).text();
        assert.ok(test.includes('Test sent to FloridaRental2020@gmail.com'));
        assert.equal(h.emails.length, 1);
        assert.deepEqual(h.emails[0].to, ['FloridaRental2020@gmail.com']);
        assert.equal(h.emails[0].subject, '[TEST] Hello');
        assert.equal((await rows())[0].last_campaign, null, 'a test never marks a subscriber as sent');
    });

    test('mailing address save: too long is refused, empty clears it and blocks sends again', async () => {
        const long = await (await call(formPost('/admin/subscribers', { k: 'k', section: 'address', address: 'x'.repeat(400) }))).text();
        assert.ok(long.includes('at most 300 characters'));
        await saveAddress();
        assert.ok((await (await call(get('/admin/subscribers?k=k'))).text()).includes('1 Sample Street'));
        await call(formPost('/admin/subscribers', { k: 'k', section: 'address', address: '' }));
        await sub('a@example.com');
        const blocked = await (await call(formPost('/admin/subscribers', { k: 'k', section: 'send', subject: 'S', body: 'B', campaign: 'c9' }))).text();
        assert.ok(blocked.includes('Save your mailing address first'));
    });

    test('setup and bookings pages link to the specials list', async () => {
        assert.ok((await (await call(get('/admin/setup?k=k'))).text()).includes('/admin/subscribers?k=k'));
        assert.ok((await (await call(get('/admin/bookings?k=k'))).text()).includes('/admin/subscribers?k=k'));
    });
});

describe('subscribe.js in a fake browser sandbox', () => {
    const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'subscribe.js'), 'utf8');

    function load({ apiUrl, fetchImpl, emailValue = 'guest@example.com' }) {
        const listeners = {};
        const msg = { textContent: '', className: '' };
        const button = { disabled: false };
        const form = {
            elements: { email: { value: emailValue, focus() {} }, company_url: { value: '' } },
            reset() { form.elements.email.value = ''; },
            addEventListener(type, fn) { listeners[type] = fn; },
            querySelector(sel) { return sel === 'button[type="submit"]' ? button : null; }
        };
        const box = {
            hidden: false,
            getAttribute: () => 'footer-test',
            querySelector(sel) { return sel === 'form' ? form : sel === '.subscribe-msg' ? msg : null; }
        };
        const calls = [];
        const ctx = {
            document: { readyState: 'complete', querySelectorAll: () => [box] },
            fetch: (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return fetchImpl(url, init); },
            console
        };
        ctx.window = ctx;
        const prefix = apiUrl === undefined ? '' : `const BOOKING_API_URL = ${JSON.stringify(apiUrl)};`;
        vm.createContext(ctx);
        new vm.Script(prefix + SRC).runInContext(ctx);
        const submit = () => listeners.submit({ preventDefault() {} });
        return { box, msg, button, calls, submit };
    }
    const ok = (data) => () => Promise.resolve({ json: () => Promise.resolve(data) });
    const tick = () => new Promise((r) => setTimeout(r, 5));

    test('hidden when config.js says the booking service is off', () => {
        const t = load({ apiUrl: '', fetchImpl: ok({ ok: true }) });
        assert.equal(t.box.hidden, true);
    });

    test('posts the email, honeypot and source to the Worker and shows the thank-you', async () => {
        const t = load({ apiUrl: 'https://api.example/', fetchImpl: ok({ ok: true, message: 'Thank you! You are on the list.' }) });
        t.submit();
        await tick();
        assert.equal(t.calls.length, 1);
        assert.equal(t.calls[0].url, 'https://api.example/api/subscribe');
        assert.deepEqual(t.calls[0].body, { email: 'guest@example.com', source: 'footer-test', website: '' });
        assert.equal(t.msg.textContent, 'Thank you! You are on the list.');
        assert.ok(t.msg.className.includes('subscribe-ok'));
        assert.equal(t.button.disabled, false);
    });

    test('static pages without config.js fall back to the production Worker; bad email never calls the network', async () => {
        const t = load({ apiUrl: undefined, fetchImpl: ok({ ok: true }) });
        t.submit();
        await tick();
        assert.ok(t.calls[0].url.startsWith('https://stayatflorida-booking.'));
        const bad = load({ apiUrl: undefined, emailValue: 'nope', fetchImpl: ok({ ok: true }) });
        bad.submit();
        assert.equal(bad.calls.length, 0);
        assert.ok(bad.msg.className.includes('subscribe-err'));
    });

    test('server error and network failure show a friendly message and re-enable the button', async () => {
        const t = load({ apiUrl: 'https://api.example', fetchImpl: ok({ ok: false, message: 'Too many sign-ups from this connection. Please try again later.' }) });
        t.submit();
        await tick();
        assert.equal(t.msg.textContent, 'Too many sign-ups from this connection. Please try again later.');
        assert.equal(t.button.disabled, false);
        const n = load({ apiUrl: 'https://api.example', fetchImpl: () => Promise.reject(new Error('offline')) });
        n.submit();
        await tick();
        assert.ok(n.msg.textContent.includes('could not reach'));
        assert.equal(n.button.disabled, false);
    });
});
