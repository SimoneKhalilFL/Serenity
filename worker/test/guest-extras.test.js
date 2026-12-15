// Access-code placeholders and message attachments. Every text, code and file here is fake test data.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { sendEmail } from '../src/email.js';
import { fillMessageText, guestCheckinInfo, codeKeysUsed } from '../src/templates.js';
import { getProperty } from '../src/properties.js';
import { sanitizeFilename } from '../src/attachments.js';
import { SKIP_REASON, TODAY, plus, makeHarness, makeR2, get, getRow, insertBooking, centralDate } from './support/harness.js';
import { runScheduled } from '../src/cron.js';

const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const PDF = (extra = '') => new TextEncoder().encode(`%PDF-1.4 fake test file ${extra}`);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const DOCX = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 9, 9]);
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

describe('code placeholders (units)', () => {
    const prop = getProperty(5);
    const booking = { id: 'SAF-X', guest_name: 'Jane Tester', check_in: '2027-03-10', check_out: '2027-03-13' };

    test('fillMessageText substitutes the code placeholders and codeKeysUsed finds them', () => {
        const text = 'Pool {pool_code}. Gym {fitness_code}. Garage {garage_code}. Net {wifi_network} / {wifi_password}. {pool_code} again. {other}';
        assert.deepEqual(codeKeysUsed(text), ['pool_code', 'fitness_code', 'garage_code', 'wifi_network', 'wifi_password']);
        const out = fillMessageText(text, prop, booking, { pool_code: 'P-1', fitness_code: 'F-2', garage_code: 'G-3', wifi_network: 'Net X', wifi_password: 'pw 4' });
        assert.equal(out, 'Pool P-1. Gym F-2. Garage G-3. Net Net X / pw 4. P-1 again. {other}');
        assert.deepEqual(codeKeysUsed('nothing here {first_name}'), []);
    });

    test('code values are HTML-escaped in the email and kept literal in the plain text', () => {
        const m = guestCheckinInfo(prop, booking, 'Code: {pool_code}', '', { pool_code: '<b>1&2</b>' });
        assert.ok(m.html.includes('&lt;b&gt;1&amp;2&lt;/b&gt;') && !m.html.includes('<b>1&2</b>'));
        assert.ok(m.text.includes('<b>1&2</b>'));
    });
});

describe('email attachments format (units)', () => {
    let h;
    beforeEach(() => {
        h = makeHarness();
    });
    afterEach(() => h.restore());

    test('sendEmail passes {filename, content (base64), content_type} to Resend and base64-encodes big byte arrays safely', async () => {
        const big = new Uint8Array(6 * 1024 * 1024);
        for (let i = 0; i < big.length; i += 4099) big[i] = i % 251;
        const res = await sendEmail(h.env, {
            to: 'jane@example.com',
            subject: 'x',
            html: '<p>x</p>',
            text: 'x',
            attachments: [{ filename: 'big.pdf', content: big, content_type: 'application/pdf' }, { filename: 'small.png', content: 'AAEC' }]
        });
        assert.equal(res.ok, true);
        const att = h.emails[0].attachments;
        assert.deepEqual(Object.keys(att[0]).sort(), ['content', 'content_type', 'filename']);
        assert.equal(att[0].filename, 'big.pdf');
        assert.equal(att[0].content, Buffer.from(big).toString('base64'));
        assert.deepEqual(att[1], { filename: 'small.png', content: 'AAEC' });
        await sendEmail(h.env, { to: 'a@example.com', subject: 'y', html: 'y', text: 'y', attachments: [] });
        assert.equal(h.emails[1].attachments, undefined, 'no attachments key when there are none');
    });

    test('sanitizeFilename drops paths and odd characters, keeps a real extension, rejects others', () => {
        assert.equal(sanitizeFilename('..\\..\\evil/Guide <1>.PDF'), 'Guide _1_.pdf');
        assert.equal(sanitizeFilename('C:\\x\\Caf\u00e9 menu.docx'), 'Cafe menu.docx');
        assert.equal(sanitizeFilename('.hidden.png'), 'hidden.png');
        assert.equal(sanitizeFilename('run.exe'), null);
        assert.equal(sanitizeFilename('noext'), null);
        assert.equal(sanitizeFilename('.pdf'), null);
        assert.equal(sanitizeFilename('a.pdf.exe'), null);
    });
});

describe('guest messages: codes and attachments (in-memory D1, fake R2/Resend)', { skip: SKIP_REASON }, () => {
    let h;
    beforeEach(() => {
        h = makeHarness();
        h.env.AGREEMENTS = makeR2();
    });
    afterEach(() => h.restore());

    const call = (req) => worker.fetch(req, h.env, h.ctx);
    const OWNER = 'FloridaRental2020@gmail.com';
    const tokenFor = async (id) => (await import('../src/links.js')).makeToken(h.env, 'admin', id);
    const urlPost = (path, fields) =>
        new Request(`https://w.example${path}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
    const msgPost = (id, token, kind, extra = {}) =>
        urlPost(`/admin/b/${id}`, { t: token, action: 'send_msg', kind, nonce: `nonce-${kind}-${Math.random().toString(36).slice(2, 12)}`, ...extra });
    const saveText = (pid, over = {}) => call(urlPost('/admin/messages', { k: 'k', property_id: String(pid), checkin: 'Hi {first_name}.', checkout: 'Bye {first_name}.', ...over }));
    const saveCodes = (pid, fields, k = 'k') => call(urlPost('/admin/messages', { k, property_id: String(pid), section: 'codes', ...fields }));
    const upload = (pid, kind, name, bytes, type = '', k = 'k', inUrl = false) => {
        const fd = new FormData();
        fd.set('k', k);
        fd.set('property_id', String(pid));
        fd.set('section', 'upload');
        fd.set('kind', kind);
        fd.set('file', new File([bytes], name, { type }));
        return call(new Request(`https://w.example/admin/messages${inUrl ? `?k=${k}` : ''}`, { method: 'POST', body: fd }));
    };
    const rows = async (sql) => (await h.env.DB.prepare(sql).all()).results;
    const flagsOf = async (id) => JSON.parse((await getRow(h.env, id)).sent_flags);
    const events = async (id, type) => (await h.env.DB.prepare('SELECT * FROM events WHERE booking_id = ? AND type = ? ORDER BY id').bind(id, type).all()).results;
    const westlight = (over) => insertBooking(h.env, { property_id: 5, ...over });
    const stay = (over) => insertBooking(h.env, { balance_status: 'none', balance_cents: 0, balance_due_date: null, pay_now_cents: 100000, total_cents: 100000, paid_cents: 100000, security_deposit_cents: 0, ...over });

    // ---------------------------------------------------------------- access codes
    describe('access codes', () => {
        test('editor: a codes box per condo with the right fields, empty warnings, saves behind the key, escapes values', async () => {
            const page = await (await call(get('/admin/messages?k=k'))).text();
            assert.ok(page.includes('Current access codes'));
            for (const name of ['code_garage_code', 'code_wifi_network', 'code_wifi_password', 'code_fitness_code', 'code_pool_code']) {
                assert.ok(page.includes(`name="${name}"`), name);
            }
            assert.equal((page.match(/Never updated/g) || []).length, 5);
            assert.ok(page.includes('Add it before you use'), 'empty warning shown');

            assert.equal((await saveCodes(5, { code_pool_code: '1111' }, 'wrong')).status, 403);
            assert.equal((await rows('SELECT * FROM property_codes')).length, 0, 'nothing saved without the key');

            const ok = await saveCodes(5, { code_pool_code: '<i>12 34</i>\n', code_fitness_code: ' 5678 ', code_garage_code: 'wrong condo' });
            assert.equal(ok.status, 200);
            const html = await ok.text();
            assert.ok(html.includes('Saved the access codes for Westlight') || html.includes('Saved the access codes for'));
            assert.ok(html.includes('value="&lt;i&gt;12 34&lt;/i&gt;"') && !html.includes('<i>12 34</i>'));
            assert.ok(html.includes('value="5678"'));
            const saved = await rows('SELECT property_id, key, value FROM property_codes ORDER BY key');
            assert.deepEqual(saved.map((r) => [r.property_id, r.key, r.value]), [[5, 'fitness_code', '5678'], [5, 'pool_code', '<i>12 34</i>']], 'condo 4 key ignored for condo 5, value trimmed');
            assert.ok(html.includes(`Last updated ${new Date().toISOString().slice(0, 10)}`));

            const before = (await rows("SELECT updated_at FROM property_codes WHERE key = 'pool_code'"))[0].updated_at;
            await saveCodes(5, { code_pool_code: '<i>12 34</i>' });
            assert.equal((await rows("SELECT updated_at FROM property_codes WHERE key = 'pool_code'"))[0].updated_at, before, 'unchanged value keeps its date');

            const tooLong = await (await saveCodes(4, { code_garage_code: 'x'.repeat(201) })).text();
            assert.ok(tooLong.includes('Nothing was saved'));
            assert.equal((await rows("SELECT * FROM property_codes WHERE property_id = 4")).length, 0);
            assert.ok((await (await saveCodes(9, { code_garage_code: 'x' })).text()).includes('Unknown condo'));
            await saveCodes(5, { code_pool_code: '' });
            assert.equal((await rows("SELECT value FROM property_codes WHERE key = 'pool_code'"))[0].value, '', 'a code can be cleared');
        });

        test('empty code in the text: booking page warns and disables the button; send, quick-send refuse and send nothing', async () => {
            await saveText(5, { checkin: 'Gym {fitness_code}, pool {pool_code}.' });
            const row = await westlight({ check_in: plus(5), check_out: plus(8) });
            const token = await tokenFor(row.id);
            const page = await (await call(get(`/admin/b/${row.id}?t=${token}`))).text();
            assert.ok(page.includes('Add the fitness code and pool code in Messages first.'));
            assert.ok(/<button disabled>Send check-in info<\/button>/.test(page));
            assert.ok(/<button >Send check-out info<\/button>/.test(page), 'check-out has no code placeholders and stays enabled');

            const refused = await (await call(msgPost(row.id, token, 'checkin'))).text();
            assert.ok(refused.includes('Add the fitness code and pool code in Messages first.'));
            assert.ok(refused.includes('class="msg bad"'));
            assert.equal(h.emails.length, 0);
            assert.deepEqual(await flagsOf(row.id), {});
            assert.equal((await events(row.id, 'guest_msg')).length, 0);
            assert.equal((await rows("SELECT * FROM job_runs WHERE name LIKE 'guestmsg-%'")).length, 0, 'the form nonce was not used up');

            const list = await (await call(get('/admin/bookings?k=k'))).text();
            const mine = list.split('<tr').find((r) => r.includes(`>${row.id}</a>`));
            assert.ok(mine.includes('Add the fitness code and pool code in Messages first.'));
            assert.equal((mine.match(/name="action" value="send_msg"/g) || []).length, 2, 'no quick-send form for the blocked kind');
            // a forged quick-send POST is refused as well
            const forged = await (await call(urlPost(`/admin/b/${row.id}`, { t: token, action: 'send_msg', kind: 'checkin', nonce: 'nonce-forged-0001' }))).text();
            assert.ok(forged.includes('Add the fitness code and pool code in Messages first.'));
            assert.equal(h.emails.length, 0);

            await saveCodes(5, { code_pool_code: 'POOL-77' });
            assert.ok((await (await call(msgPost(row.id, token, 'checkin'))).text()).includes('Add the fitness code in Messages first.'), 'one still missing');
            await saveCodes(5, { code_fitness_code: 'GYM-88' });
            const sent = await (await call(msgPost(row.id, token, 'checkin'))).text();
            assert.ok(sent.includes('Sent check-in info to jane@example.com'));
            const mail = h.mail(/check-in information/i, 'jane@example.com');
            assert.equal(mail.length, 1);
            assert.ok(mail[0].html.includes('Gym GYM-88, pool POOL-77.'));
            assert.ok(mail[0].text.includes('Gym GYM-88, pool POOL-77.'));
            assert.ok((await flagsOf(row.id)).pre_arrival);
            const after = await (await call(get(`/admin/b/${row.id}?t=${token}`))).text();
            assert.ok(!after.includes('Cannot be sent yet'));
        });

        test('Twenty First: garage code and Wi-Fi fields are refused while empty, then substituted', async () => {
            await saveText(4, { checkin: 'Garage {garage_code}. Wi-Fi: {wifi_network} / {wifi_password}' });
            const row = await insertBooking(h.env, { check_in: plus(5), check_out: plus(8) });
            const token = await tokenFor(row.id);
            const r = await (await call(msgPost(row.id, token, 'checkin'))).text();
            assert.ok(r.includes('Add the garage code, Wi-Fi network and Wi-Fi password in Messages first.'));
            await saveCodes(4, { code_garage_code: 'G-1', code_wifi_network: 'FakeNet', code_wifi_password: 'fake pass' });
            await call(msgPost(row.id, token, 'checkin'));
            assert.ok(h.mail(/check-in information/i)[0].html.includes('Garage G-1. Wi-Fi: FakeNet / fake pass'));
        });

        test('a code placeholder with an empty value never goes out as a literal; other condos codes do not leak across', async () => {
            await saveText(4, { checkin: 'Pool {pool_code}' });
            await saveCodes(5, { code_pool_code: 'WL-POOL' });
            const row = await insertBooking(h.env, { check_in: plus(5), check_out: plus(8) });
            const r = await (await call(msgPost(row.id, await tokenFor(row.id), 'checkin'))).text();
            assert.ok(r.includes('Add the pool code in Messages first.'), 'condo 4 has no pool code of its own');
            assert.equal(h.emails.length, 0);
        });

        test('cron: check-out with a missing code is skipped quietly (not marked) and sent once the code is set; thank-you and pre-arrival unaffected', async () => {
            await saveText(5, { checkin: 'Pool {pool_code}', checkout: 'Gym {fitness_code}. Bye {first_name}.' });
            const leaving = await stay({ property_id: 5, check_in: plus(-2), check_out: plus(1) });
            const gone = await stay({ property_id: 5, check_in: plus(-5), check_out: plus(-2), id: 'SAF-XGONE1' });
            const soon = await stay({ property_id: 5, check_in: plus(5), check_out: plus(8), id: 'SAF-XSOON1' });
            await runScheduled(h.env, centralDate(TODAY, 12));
            assert.equal(h.mail(/Check-out information|Checkout tomorrow/).length, 0, 'no check-out email without the code');
            assert.deepEqual(await flagsOf(leaving.id), {});
            assert.equal((await events(leaving.id, 'guest_msg')).length, 0);
            assert.equal((await events(leaving.id, 'guest_msg_failed')).length, 0, 'silent skip, no failure noise');
            assert.equal(h.mail(/Thank you for staying/).length, 1, 'thank-you has no codes');
            assert.ok((await flagsOf(gone.id)).review_request);
            assert.equal(h.mail(/One week to go/).length, 1, 'generic pre-arrival still goes out');
            assert.equal(h.mail(/Send arrival instructions/, OWNER).length, 1);
            assert.ok((await flagsOf(soon.id)).pre_arrival);

            await saveCodes(5, { code_fitness_code: 'GYM-1' });
            await h.env.DB.prepare('DELETE FROM job_runs').run();
            await runScheduled(h.env, centralDate(TODAY, 12));
            const out = h.mail(/Check-out information/);
            assert.equal(out.length, 1);
            assert.ok(out[0].html.includes('Gym GYM-1. Bye Jane.'));
            assert.ok((await flagsOf(leaving.id)).checkout_reminder);
        });
    });

    // ---------------------------------------------------------------- attachments
    describe('attachments', () => {
        test('upload: all four types accepted, stored in R2 under the prefix, listed in the editor, key required', async () => {
            const cases = [
                [4, 'checkin', 'Parking map.pdf', PDF(), 'application/pdf'],
                [4, 'checkin', 'pic.PNG', PNG, 'image/png'],
                [4, 'checkout', 'photo.jpeg', JPG, 'image/jpeg'],
                [5, 'thankyou', 'notes.docx', DOCX, DOCX_MIME]
            ];
            for (const [pid, kind, name, bytes, type] of cases) {
                const res = await upload(pid, kind, name, bytes, type);
                assert.equal(res.status, 200);
                assert.ok((await res.text()).includes('class="msg ok"'), name);
            }
            const list = await rows('SELECT * FROM message_attachments ORDER BY id');
            assert.deepEqual(list.map((r) => [r.property_id, r.kind, r.filename, r.content_type]), [
                [4, 'checkin', 'Parking map.pdf', 'application/pdf'],
                [4, 'checkin', 'pic.png', 'image/png'],
                [4, 'checkout', 'photo.jpeg', 'image/jpeg'],
                [5, 'thankyou', 'notes.docx', DOCX_MIME]
            ]);
            for (const r of list) {
                assert.match(r.r2_key, new RegExp(`^message-attachments/${r.property_id}/${r.kind}/[0-9a-f]{16}-[A-Za-z0-9._-]+$`));
                assert.ok(h.env.AGREEMENTS._store.has(r.r2_key));
                assert.ok(!r.r2_key.includes(' '));
            }
            assert.equal(list[0].size, PDF().length);
            const page = await (await call(get('/admin/messages?k=k'))).text();
            assert.ok(page.includes('Attachments') && page.includes('Parking map.pdf') && page.includes('photo.jpeg') && page.includes('notes.docx'));
            assert.ok(page.includes('enctype="multipart/form-data"') && page.includes('Remove'));

            const before = (await rows('SELECT * FROM message_attachments')).length;
            assert.equal((await upload(4, 'checkin', 'x.pdf', PDF(), 'application/pdf', 'wrong')).status, 403);
            assert.equal((await rows('SELECT * FROM message_attachments')).length, before);
            assert.equal(h.env.AGREEMENTS._store.size, before);
        });

        test('upload validation: type, content, size, count and total are enforced; nothing is stored on rejection', async () => {
            const expectBad = async (res, text) => {
                const html = await res.text();
                assert.equal(res.status, 200);
                assert.ok(html.includes('class="msg bad"') && html.includes(text), `${text} :: ${html.slice(html.indexOf('class="msg'), html.indexOf('class="msg') + 200)}`);
            };
            await expectBad(await upload(4, 'checkin', 'run.exe', PDF(), 'application/octet-stream'), 'not allowed');
            await expectBad(await upload(4, 'checkin', 'page.html', PDF(), 'text/html'), 'not allowed');
            await expectBad(await upload(4, 'checkin', 'a.pdf', PDF(), 'image/png'), 'does not look like a PDF');
            await expectBad(await upload(4, 'checkin', 'a.png', PDF(), 'image/png'), 'not a real PNG');
            await expectBad(await upload(4, 'checkin', 'a.pdf', new Uint8Array(0), 'application/pdf'), 'is empty');
            await expectBad(await upload(4, 'bogus', 'a.pdf', PDF(), 'application/pdf'), 'Unknown message');
            const tenMbPlus = new Uint8Array(10 * 1024 * 1024 + 1);
            tenMbPlus.set(PDF());
            await expectBad(await upload(4, 'checkin', 'big.pdf', tenMbPlus, 'application/pdf'), 'limit is 10.0 MB');
            assert.equal((await rows('SELECT * FROM message_attachments')).length, 0);
            assert.equal(h.env.AGREEMENTS._store.size, 0);

            // count: 5 per property + kind
            for (let i = 1; i <= 5; i++) assert.ok((await (await upload(4, 'checkout', `f${i}.pdf`, PDF(String(i)), 'application/pdf')).text()).includes('class="msg ok"'));
            await expectBad(await upload(4, 'checkout', 'f6.pdf', PDF('6'), 'application/pdf'), 'At most 5 files');
            assert.ok((await (await upload(4, 'checkin', 'other-kind.pdf', PDF(), 'application/pdf')).text()).includes('class="msg ok"'), 'another kind has its own limit');
            assert.ok((await (await upload(5, 'checkout', 'other-condo.pdf', PDF(), 'application/pdf')).text()).includes('class="msg ok"'), 'another condo has its own limit');

            // total: 25 MB per email
            const nineMb = (tag) => {
                const b = new Uint8Array(9 * 1024 * 1024);
                b.set(PDF(tag));
                return b;
            };
            assert.ok((await (await upload(5, 'thankyou', 'a.pdf', nineMb('a'), 'application/pdf')).text()).includes('class="msg ok"'));
            assert.ok((await (await upload(5, 'thankyou', 'b.pdf', nineMb('b'), 'application/pdf')).text()).includes('class="msg ok"'));
            await expectBad(await upload(5, 'thankyou', 'c.pdf', nineMb('c'), 'application/pdf'), 'at most 25.0 MB together');
            assert.equal((await rows("SELECT * FROM message_attachments WHERE property_id = 5 AND kind = 'thankyou'")).length, 2);
            assert.equal(h.env.AGREEMENTS._store.size, (await rows('SELECT * FROM message_attachments')).length, 'R2 and D1 stay in step');
        });

        test('upload: a hostile file name is sanitised; oversized request bodies need the key in the URL and are refused unread; no R2 is reported', async () => {
            await upload(4, 'checkin', '../../etc/passwd\\..\\Guide <b>1</b>.pdf', PDF(), 'application/pdf');
            const r = (await rows('SELECT * FROM message_attachments'))[0];
            assert.equal(r.filename, 'b_.pdf', 'only what follows the last slash survives');
            assert.ok(r.r2_key.startsWith('message-attachments/4/checkin/') && !r.r2_key.includes('..'));

            const big = (k) => {
                const fd = new FormData();
                fd.set('k', 'k');
                fd.set('property_id', '4');
                fd.set('section', 'upload');
                fd.set('kind', 'checkin');
                fd.set('file', new File([PDF()], 'x.pdf', { type: 'application/pdf' }));
                return new Request(`https://w.example/admin/messages${k ? `?k=${k}` : ''}`, { method: 'POST', body: fd, headers: { 'content-length': String(40 * 1024 * 1024) } });
            };
            assert.equal((await call(big(''))).status, 403, 'big body without the URL key is not read');
            const tooBig = await call(big('k'));
            assert.equal(tooBig.status, 200);
            assert.ok((await tooBig.text()).includes('That file is too large'));
            assert.equal((await rows('SELECT * FROM message_attachments')).length, 1);

            delete h.env.AGREEMENTS;
            assert.ok((await (await upload(4, 'checkin', 'x.pdf', PDF(), 'application/pdf')).text()).includes('File storage (R2) is not set up'));
        });

        test('remove: deletes the row and the R2 object, only for the right condo, and is safe to repeat', async () => {
            await upload(4, 'checkin', 'a.pdf', PDF(), 'application/pdf');
            const row = (await rows('SELECT * FROM message_attachments'))[0];
            const remove = (pid, id, k = 'k') => call(urlPost('/admin/messages', { k, property_id: String(pid), section: 'remove', attachment_id: String(id) }));
            assert.equal((await remove(4, row.id, 'wrong')).status, 403);
            assert.equal((await rows('SELECT * FROM message_attachments')).length, 1);
            assert.ok((await (await remove(5, row.id)).text()).includes('already removed'), 'another condo cannot remove it');
            assert.equal((await rows('SELECT * FROM message_attachments')).length, 1);
            const res = await (await remove(4, row.id)).text();
            assert.ok(res.includes('Removed &quot;a.pdf&quot;'));
            assert.equal((await rows('SELECT * FROM message_attachments')).length, 0);
            assert.equal(h.env.AGREEMENTS._store.size, 0);
            assert.ok((await (await remove(4, row.id)).text()).includes('already removed'));
        });

        test('every message kind attaches its own files (button, quick-send, cron); other kinds and condos do not leak', async () => {
            await saveText(4);
            await upload(4, 'checkin', 'arrive.pdf', PDF('arrive'), 'application/pdf');
            await upload(4, 'checkout', 'depart.png', PNG, 'image/png');
            await upload(4, 'thankyou', 'thanks.jpg', JPG, 'image/jpeg');
            await upload(5, 'checkin', 'westlight-only.pdf', PDF('w'), 'application/pdf');

            const row = await insertBooking(h.env, { check_in: plus(5), check_out: plus(8) });
            const token = await tokenFor(row.id);
            const page = await (await call(get(`/admin/b/${row.id}?t=${token}`))).text();
            assert.ok(page.includes('Attached when sent: arrive.pdf') && page.includes('Attached when sent: depart.png') && page.includes('Attached when sent: thanks.jpg'));
            assert.ok(!page.includes('westlight-only.pdf'));

            const html = await (await call(msgPost(row.id, token, 'checkin'))).text();
            assert.ok(html.includes('Sent check-in info to jane@example.com. Attached: arrive.pdf.'));
            const m1 = h.mail(/check-in information/i)[0];
            assert.deepEqual(m1.attachments, [{ filename: 'arrive.pdf', content: b64(PDF('arrive')), content_type: 'application/pdf' }]);

            // quick-send form from the bookings list
            const list = await (await call(get('/admin/bookings?k=k'))).text();
            const mine = list.split('<tr').find((r) => r.includes(`>${row.id}</a>`));
            const m = /<form method="post" action="\/admin\/b\/[^"]+"[^>]*>(.*?)<\/form>/s.exec(mine.split('Out:')[1]);
            const fields = Object.fromEntries([...m[1].matchAll(/name="(\w+)" value="([^"]*)"/g)].map((x) => [x[1], x[2]]));
            await call(urlPost(`/admin/b/${row.id}`, fields));
            const m2 = h.mail(/Check-out information/)[0];
            assert.deepEqual(m2.attachments, [{ filename: 'depart.png', content: b64(PNG), content_type: 'image/png' }]);

            await call(msgPost(row.id, token, 'thanks'));
            assert.deepEqual(h.mail(/Thank you for staying/)[0].attachments, [{ filename: 'thanks.jpg', content: b64(JPG), content_type: 'image/jpeg' }]);

            // cron: day-before check-out and thank-you
            const leaving = await stay({ check_in: plus(-2), check_out: plus(1), id: 'SAF-XLEAV1' });
            const gone = await stay({ check_in: plus(-5), check_out: plus(-2), id: 'SAF-XGONE2' });
            const before = h.emails.length;
            await runScheduled(h.env, centralDate(TODAY, 12));
            const cronMail = h.emails.slice(before);
            const out = cronMail.find((e) => /Check-out information/.test(e.subject));
            const thanks = cronMail.find((e) => /Thank you for staying/.test(e.subject));
            assert.equal(out.attachments[0].filename, 'depart.png');
            assert.equal(thanks.attachments[0].filename, 'thanks.jpg');
            assert.equal(out.attachments.length, 1);
            assert.ok((await flagsOf(leaving.id)).checkout_reminder && (await flagsOf(gone.id)).review_request);

            // the generic one-week reminder is not the check-in info and carries no files
            const soon = await stay({ check_in: plus(5), check_out: plus(8), id: 'SAF-XSOON2' });
            const n = h.emails.length;
            await h.env.DB.prepare('DELETE FROM job_runs').run();
            await runScheduled(h.env, centralDate(TODAY, 12));
            const reminder = h.emails.slice(n).find((e) => /One week to go/.test(e.subject) && e.to.includes(soon.guest_email));
            assert.ok(reminder && !reminder.attachments);

            // Westlight booking gets only Westlight files
            const wl = await westlight({ id: 'SAF-XWEST1', check_in: plus(5), check_out: plus(8) });
            await call(msgPost(wl.id, await tokenFor(wl.id), 'checkin'));
            const wlMail = h.emails[h.emails.length - 1];
            assert.deepEqual(wlMail.attachments.map((a) => a.filename), ['westlight-only.pdf']);
        });

        test('a file that cannot be read from R2: the email still goes out without it, the admin result and events say so', async () => {
            await saveText(4);
            await upload(4, 'checkin', 'good.pdf', PDF('g'), 'application/pdf');
            await upload(4, 'checkin', 'lost.pdf', PDF('l'), 'application/pdf');
            await upload(4, 'checkin', 'broken.pdf', PDF('b'), 'application/pdf');
            const keys = Object.fromEntries((await rows('SELECT filename, r2_key FROM message_attachments')).map((r) => [r.filename, r.r2_key]));
            h.env.AGREEMENTS._store.delete(keys['lost.pdf']);
            h.env.AGREEMENTS.failGet.add(keys['broken.pdf']);
            const row = await insertBooking(h.env, { check_in: plus(5), check_out: plus(8) });
            const token = await tokenFor(row.id);
            const html = await (await call(msgPost(row.id, token, 'checkin'))).text();
            assert.ok(html.includes('class="msg ok"'));
            assert.ok(html.includes('Attached: good.pdf.'));
            assert.ok(html.includes('Attachment missing: lost.pdf') && html.includes('Attachment missing: broken.pdf') && html.includes('sent without it'));
            const mail = h.mail(/check-in information/i);
            assert.equal(mail.length, 1);
            assert.deepEqual(mail[0].attachments.map((a) => a.filename), ['good.pdf']);
            assert.deepEqual((await events(row.id, 'guest_msg_attachment_missing')).map((e) => JSON.parse(e.detail).filename), ['lost.pdf', 'broken.pdf']);
            assert.ok((await flagsOf(row.id)).pre_arrival, 'still counts as sent');

            // all files gone: plain email without an attachments key
            h.env.AGREEMENTS.failGet.add(keys['good.pdf']);
            await call(msgPost(row.id, token, 'checkin'));
            assert.equal(h.mail(/check-in information/i)[1].attachments, undefined);
        });

        test('resend idempotency is kept: double submit sends one email with the files; a new form sends again', async () => {
            await upload(4, 'checkout', 'depart.pdf', PDF('d'), 'application/pdf');
            const row = await insertBooking(h.env);
            const token = await tokenFor(row.id);
            const nonce = 'nonce-attach-0001';
            const post = () => call(msgPost(row.id, token, 'checkout', { nonce }));
            await Promise.all([post(), post()]);
            await post();
            assert.equal(h.mail(/Check-out|Checkout tomorrow/).length, 1);
            assert.equal(h.mail(/Check-out|Checkout tomorrow/)[0].attachments[0].filename, 'depart.pdf');
            await call(msgPost(row.id, token, 'checkout', { nonce: 'nonce-attach-0002' }));
            assert.equal(h.mail(/Check-out|Checkout tomorrow/).length, 2);
        });

        test('a failed email with attachments is not marked sent and can be retried with the same form', async () => {
            await upload(4, 'thankyou', 't.pdf', PDF('t'), 'application/pdf');
            const row = await insertBooking(h.env);
            const token = await tokenFor(row.id);
            h.resendFails = true;
            const bad = await (await call(msgPost(row.id, token, 'thanks', { nonce: 'nonce-failatt-01' }))).text();
            assert.ok(bad.includes('could not be sent'));
            assert.deepEqual(await flagsOf(row.id), {});
            h.resendFails = false;
            const good = await (await call(msgPost(row.id, token, 'thanks', { nonce: 'nonce-failatt-01' }))).text();
            assert.ok(good.includes('Sent thank-you') && good.includes('Attached: t.pdf'));
        });
    });
});
