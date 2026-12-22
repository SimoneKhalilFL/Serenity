// Monthly access-code schedule (property_code_schedule). Every code, text and booking here is fake test data (1111, 2222, ...).
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { monthsOfStay, resolveStayCode, resolveBookingCodes, describeMonths, monthsWithoutCode } from '../src/code-schedule.js';
import { buildGuestMessage, loadCodeContext, missingCodes, TEST_EMPTY_CODE_TEXT } from '../src/guest-messages.js';
import { sampleBooking } from '../src/test-emails.js';
import { runScheduled } from '../src/cron.js';
import { SKIP_REASON, TODAY, plus, makeHarness, get, insertBooking, centralDate } from './support/harness.js';

const ROWS = { '2027-01': '1111', '2027-02': '2222', '2027-03': '3333', '2027-04': '3333', '2027-12': '4444', '2028-01': '5555' };

describe('code schedule (units)', () => {
    test('monthsOfStay: nights decide the months (check-out day does not count)', () => {
        const ym = (a, b) => monthsOfStay(a, b).map((m) => `${m.year}-${m.month}`);
        assert.deepEqual(ym('2027-01-10', '2027-01-14'), ['2027-1']);
        assert.deepEqual(ym('2027-01-30', '2027-02-01'), ['2027-1'], 'last night is Jan 31');
        assert.deepEqual(ym('2027-01-31', '2027-02-02'), ['2027-1', '2027-2']);
        assert.deepEqual(ym('2027-01-30', '2027-03-02'), ['2027-1', '2027-2', '2027-3']);
        assert.deepEqual(ym('2027-12-30', '2028-01-03'), ['2027-12', '2028-1']);
        assert.deepEqual(ym('2027-05-05', '2027-05-05'), ['2027-5'], 'zero nights still the check-in month');
        assert.deepEqual(monthsOfStay('nope', 'nope'), []);
    });

    test('check-in month decides; no change note when the stay stays inside one month or the code is the same', () => {
        assert.deepEqual(resolveStayCode('', ROWS, '2027-01-10', '2027-01-14'), { text: '1111', missing: false });
        assert.deepEqual(resolveStayCode('', ROWS, '2027-01-30', '2027-02-01'), { text: '1111', missing: false });
        assert.deepEqual(resolveStayCode('', ROWS, '2027-03-30', '2027-04-03'), { text: '3333', missing: false }, 'April has the same code');
    });

    test('month crossing: "(changes to X on <month> 1)", more changes listed, year added across New Year', () => {
        assert.equal(resolveStayCode('', ROWS, '2027-01-30', '2027-02-02').text, '1111 (changes to 2222 on February 1)');
        assert.equal(resolveStayCode('', ROWS, '2027-01-30', '2027-03-02').text, '1111 (changes to 2222 on February 1, then to 3333 on March 1)');
        assert.equal(resolveStayCode('', ROWS, '2027-12-29', '2028-01-04').text, '4444 (changes to 5555 on January 1, 2028)');
        // Feb->Mar->Apr: only real changes are listed (April repeats March)
        assert.equal(resolveStayCode('', ROWS, '2027-02-27', '2027-04-02').text, '2222 (changes to 3333 on March 1)');
    });

    test('fallback to the single value; a scheduled check-in month never guesses the next month', () => {
        assert.deepEqual(resolveStayCode('9999', ROWS, '2027-06-10', '2027-06-12'), { text: '9999', missing: false }, 'no row => single value');
        assert.deepEqual(resolveStayCode('9999', ROWS, '2027-06-30', '2027-07-02'), { text: '9999', missing: false }, 'single value, no change');
        assert.equal(resolveStayCode('9999', ROWS, '2027-05-30', '2027-06-02').text, '9999', 'both months on the single value');
        assert.deepEqual(resolveStayCode('9999', ROWS, '2027-04-30', '2027-05-02'), { text: '', missing: true }, 'April is scheduled, May has no row: never guess May with the single value');
        assert.deepEqual(resolveStayCode('', {}, '2027-06-10', '2027-06-12'), { text: '', missing: true });
        assert.deepEqual(resolveStayCode('  ', { '2027-06': ' ' }, '2027-06-10', '2027-06-12'), { text: '', missing: true }, 'blank rows count as unset');
    });

    test('a later month with no code at all makes the stay missing (never half a code)', () => {
        assert.deepEqual(resolveStayCode('', ROWS, '2027-04-30', '2027-05-02'), { text: '', missing: true }, 'Apr is loaded, May is not, no single value');
        assert.deepEqual(resolveStayCode('', ROWS, '2027-12-30', '2028-01-02'), { text: '4444 (changes to 5555 on January 1, 2028)', missing: false });
        assert.deepEqual(resolveStayCode('', ROWS, '2028-01-30', '2028-02-02'), { text: '', missing: true }, '2028-02 not loaded');
    });

    test('resolveBookingCodes covers every key; generic for any key', () => {
        const r = resolveBookingCodes({ garage_code: 'GG' }, { pool_code: ROWS, other_key: { '2027-01': '7' } }, { check_in: '2027-01-30', check_out: '2027-02-02' });
        assert.equal(r.values.garage_code, 'GG');
        assert.equal(r.values.pool_code, '1111 (changes to 2222 on February 1)');
        assert.equal(r.values.other_key, '');
        assert.deepEqual(r.missing, ['other_key'], 'other_key has Jan but not Feb');
    });

    test('describeMonths and monthsWithoutCode', () => {
        assert.equal(describeMonths([]), 'none');
        assert.equal(describeMonths([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), 'Jan-Dec');
        assert.equal(describeMonths([1, 2, 3, 6, 8, 9]), 'Jan-Mar, Jun, Aug-Sep');
        assert.deepEqual(monthsWithoutCode('', { '2027-01': 'a', '2027-02': 'b' }, '2027-01-20', 60).map((m) => `${m.year}-${m.month}`), ['2027-3']);
        assert.deepEqual(monthsWithoutCode('x', {}, '2027-01-20', 60), [], 'a single value covers every month');
    });
});

describe('code schedule in guest messages, admin and cron (in-memory D1)', { skip: SKIP_REASON }, () => {
    let h;
    beforeEach(() => {
        h = makeHarness();
    });
    afterEach(() => h.restore());

    const call = (req) => worker.fetch(req, h.env, h.ctx);
    const OWNER = 'FloridaRental2020@gmail.com';
    const tokenFor = async (id) => (await import('../src/links.js')).makeToken(h.env, 'admin', id);
    const urlPost = (path, fields) =>
        new Request(`https://w.example${path}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
    const msgPost = (id, token, kind) => urlPost(`/admin/b/${id}`, { t: token, action: 'send_msg', kind, nonce: `nonce-${kind}-${Math.random().toString(36).slice(2, 12)}` });
    const saveText = (pid, over = {}) => call(urlPost('/admin/messages', { k: 'k', property_id: String(pid), checkin: 'Hi {first_name}.', checkout: 'Bye {first_name}.', ...over }));
    const saveCodes = (pid, fields) => call(urlPost('/admin/messages', { k: 'k', property_id: String(pid), section: 'codes', ...fields }));
    const sched = (pid, key, year, month, code) =>
        h.env.DB.prepare('INSERT OR REPLACE INTO property_code_schedule (property_id, code_key, year, month, code) VALUES (?, ?, ?, ?, ?)').bind(pid, key, year, month, code).run();
    const loadYear = async (pid, year, prefix) => {
        for (let m = 1; m <= 12; m++) {
            await sched(pid, 'pool_code', year, m, `${prefix}P${m}`);
            await sched(pid, 'fitness_code', year, m, `${prefix}F${m}`);
        }
    };
    const westlight = (over) => insertBooking(h.env, { property_id: 5, ...over });
    const TEXT = 'Pool {pool_code}. Gym {fitness_code}.';

    test('the schedule table exists in the schema (and the 006 migration is idempotent SQL)', async () => {
        const r = await h.env.DB.prepare("SELECT name FROM sqlite_master WHERE name = 'property_code_schedule'").all();
        assert.equal(r.results.length, 1);
        await assert.rejects(() => sched(5, 'pool_code', 2027, 1, null), 'code is NOT NULL');
        await sched(5, 'pool_code', 2027, 1, '1111');
        await sched(5, 'pool_code', 2027, 1, '1112');
        assert.equal((await h.env.DB.prepare('SELECT COUNT(*) AS n FROM property_code_schedule').first()).n, 1, 'one row per property/key/year/month');
    });

    test('real send uses the check-in month; a month crossing gets the change note (text and html); both keys', async () => {
        await saveText(5, { checkin: TEXT });
        await sched(5, 'pool_code', 2027, 1, '1111');
        await sched(5, 'pool_code', 2027, 2, '2222');
        await sched(5, 'fitness_code', 2027, 1, '6666');
        await sched(5, 'fitness_code', 2027, 2, '7777');
        const inside = await westlight({ check_in: '2027-01-10', check_out: '2027-01-14' });
        const crossing = await westlight({ check_in: '2027-01-30', check_out: '2027-02-03' });
        for (const b of [inside, crossing]) {
            const r = await (await call(msgPost(b.id, await tokenFor(b.id), 'checkin'))).text();
            assert.ok(r.includes('Sent check-in info to jane@example.com'), r.slice(0, 300));
        }
        const mails = h.mail(/check-in information/i, 'jane@example.com');
        assert.equal(mails.length, 2);
        assert.ok(mails[0].html.includes('Pool 1111. Gym 6666.') && mails[0].text.includes('Pool 1111. Gym 6666.'));
        assert.ok(!mails[0].html.includes('changes to'));
        assert.ok(mails[1].html.includes('Pool 1111 (changes to 2222 on February 1). Gym 6666 (changes to 7777 on February 1).'));
        assert.ok(mails[1].text.includes('Pool 1111 (changes to 2222 on February 1). Gym 6666 (changes to 7777 on February 1).'));
    });

    test('check-out email resolves the same way', async () => {
        await saveText(5, { checkout: 'Pool {pool_code}. Bye {first_name}.' });
        await sched(5, 'pool_code', 2027, 3, '3333');
        const b = await westlight({ check_in: '2027-03-05', check_out: '2027-03-08' });
        await call(msgPost(b.id, await tokenFor(b.id), 'checkout'));
        assert.ok(h.mail(/Check-out information/i)[0].html.includes('Pool 3333. Bye Jane.'));
    });

    test('no schedule row for the month: the single property_codes value is used', async () => {
        await saveText(5, { checkin: TEXT });
        await saveCodes(5, { code_pool_code: '9001', code_fitness_code: '9002' });
        await sched(5, 'pool_code', 2027, 1, '1111');
        const feb = await westlight({ check_in: '2027-02-10', check_out: '2027-02-12' }); // no Feb row
        const jan = await westlight({ check_in: '2027-01-10', check_out: '2027-01-12' }); // pool scheduled, fitness falls back
        for (const b of [feb, jan]) await call(msgPost(b.id, await tokenFor(b.id), 'checkin'));
        const mails = h.mail(/check-in information/i, 'jane@example.com');
        assert.ok(mails[0].html.includes('Pool 9001. Gym 9002.'));
        assert.ok(mails[1].html.includes('Pool 1111. Gym 9002.'));
    });

    test('Tidewater (condo 4) single quarterly code still works with no schedule', async () => {
        await saveText(4, { checkin: 'Garage {garage_code}' });
        await saveCodes(4, { code_garage_code: 'G-FAKE' });
        const b = await insertBooking(h.env, { check_in: '2027-02-27', check_out: '2027-03-03' });
        await call(msgPost(b.id, await tokenFor(b.id), 'checkin'));
        assert.ok(h.mail(/check-in information/i)[0].html.includes('Garage G-FAKE'), 'crossing a month with one value shows no change note');
        assert.ok(!h.mail(/check-in information/i)[0].html.includes('changes to'));
    });

    test('missing code (no row, no single value): refuses, sends nothing, names the code; the button is disabled', async () => {
        await saveText(5, { checkin: TEXT });
        await sched(5, 'pool_code', 2027, 1, '1111');
        await sched(5, 'fitness_code', 2027, 1, '6666');
        const b = await westlight({ check_in: '2027-06-10', check_out: '2027-06-12' });
        const token = await tokenFor(b.id);
        const refused = await (await call(msgPost(b.id, token, 'checkin'))).text();
        assert.ok(refused.includes('Add the pool code and fitness code in Messages first.'));
        assert.equal(h.emails.length, 0);
        assert.equal((await h.env.DB.prepare("SELECT * FROM job_runs WHERE name LIKE 'guestmsg-%'").all()).results.length, 0);
        const page = await (await call(get(`/admin/b/${b.id}?t=${token}`))).text();
        assert.ok(/<button disabled>Send check-in info<\/button>/.test(page));
        // a stay that starts in a loaded month but runs into an unloaded one is refused too
        const edge = await westlight({ check_in: '2027-01-30', check_out: '2027-02-02' });
        const r2 = await (await call(msgPost(edge.id, await tokenFor(edge.id), 'checkin'))).text();
        assert.ok(r2.includes('Add the pool code and fitness code in Messages first.'));
        assert.equal(h.emails.length, 0);
        // load June and the same booking can go out
        await sched(5, 'pool_code', 2027, 6, '2222');
        await sched(5, 'fitness_code', 2027, 6, '8888');
        assert.ok((await (await call(msgPost(b.id, token, 'checkin'))).text()).includes('Sent check-in info'));
    });

    test('missingCodes: per stay with a booking, single value only without one', async () => {
        await saveText(5, { checkin: TEXT });
        await sched(5, 'pool_code', 2027, 6, '1111');
        const ctx = await loadCodeContext(h.env, 5);
        const june = { property_id: 5, check_in: '2027-06-01', check_out: '2027-06-04' };
        assert.deepEqual(await missingCodes(h.env, 5, 'checkin', { ...ctx, booking: june }), ['fitness_code']);
        assert.deepEqual(await missingCodes(h.env, 5, 'checkin', { ...ctx }), ['pool_code', 'fitness_code'], 'no booking => single values only');
        assert.deepEqual(await missingCodes(h.env, 5, 'thanks', { ...ctx, booking: june }), []);
    });

    test('owner test copies: scheduled month shows its code; unloaded shows the marker; never refuses', async () => {
        await saveText(5, { checkin: TEXT });
        const sample = sampleBooking(5, 'card'); // 2027-06-01 .. 2027-06-04
        const empty = await buildGuestMessage(h.env, sample, 'checkin', '', { testMode: true });
        assert.ok(empty.html.includes(`Pool ${TEST_EMPTY_CODE_TEXT}. Gym ${TEST_EMPTY_CODE_TEXT}.`));
        await sched(5, 'pool_code', 2027, 6, '1111');
        await sched(5, 'fitness_code', 2027, 6, '2222');
        const ok = await buildGuestMessage(h.env, sample, 'checkin', '', { testMode: true });
        assert.ok(ok.html.includes('Pool 1111. Gym 2222.') && !ok.html.includes(TEST_EMPTY_CODE_TEXT));
    });

    test('/admin/messages: loaded months per key, no code values, no warning when this and next year are loaded', async () => {
        const year = Number(TODAY.slice(0, 4));
        await saveText(5, { checkin: TEXT });
        await loadYear(5, year, 'SECRET-A');
        await loadYear(5, year + 1, 'SECRET-B');
        const page = await (await call(get('/admin/messages?k=k'))).text();
        assert.ok(page.includes('Monthly codes loaded'));
        assert.ok(page.includes(`Pool code: ${year}: Jan-Dec loaded; ${year + 1}: Jan-Dec loaded`), 'pool line');
        assert.ok(page.includes(`Fitness code: ${year}: Jan-Dec loaded; ${year + 1}: Jan-Dec loaded`), 'fitness line');
        assert.ok(!page.includes('SECRET-A') && !page.includes('SECRET-B'), 'no scheduled code value is ever shown');
        assert.ok(!page.includes('Next 60 days'), 'no warning');
        assert.ok(page.includes('no monthly schedule loaded'), 'condo 4 garage has none');
    });

    test('/admin/messages: partial year shown as ranges; warning when the next 60 days have no code', async () => {
        const year = Number(TODAY.slice(0, 4));
        await saveText(5, { checkin: TEXT });
        for (const m of [1, 2, 3, 6]) await sched(5, 'pool_code', year + 1, m, 'x');
        const page = await (await call(get('/admin/messages?k=k'))).text();
        assert.ok(page.includes(`Pool code: ${year}: none; ${year + 1}: Jan-Mar, Jun loaded`));
        assert.ok(page.includes('Next 60 days: ') && page.includes('No pool code for'), 'now and next 60 days are not covered');
        assert.ok(page.includes('No fitness code for'), 'text uses the fitness code and none is loaded');
        // a single value covers every month => no warning for that key
        await saveCodes(5, { code_pool_code: 'FALLBACK', code_fitness_code: 'FALLBACK2' });
        const after = await (await call(get('/admin/messages?k=k'))).text();
        assert.ok(!after.includes('Next 60 days'), 'single values cover the window');
    });

    test('cron: upcoming stay whose text needs an unloaded code => owner emailed once per booking (no code values), none once loaded', async () => {
        await saveText(5, { checkin: TEXT, checkout: 'Bye {first_name}.' });
        const soon = await westlight({ check_in: plus(10), check_out: plus(13), id: 'SAF-XCODE1' });
        const far = await westlight({ check_in: plus(120), check_out: plus(123), id: 'SAF-XCODE2' });
        const ok4 = await insertBooking(h.env, { check_in: plus(10), check_out: plus(13), id: 'SAF-XCODE3' });
        await runScheduled(h.env, centralDate(TODAY, 12));
        const alerts = h.mail(/Access code not loaded/i, OWNER);
        assert.equal(alerts.length, 1, 'only the near Westlight stay');
        assert.ok(alerts[0].html.includes('fitness code') && alerts[0].html.includes('pool code'));
        assert.ok(alerts[0].html.includes(soon.id) || alerts[0].html.includes('Jane'), 'identifies the booking');
        for (const b of [far, ok4]) assert.ok(!alerts[0].html.includes(b.id));
        await h.env.DB.prepare("DELETE FROM job_runs WHERE name = 'daily'").run();
        await runScheduled(h.env, centralDate(TODAY, 12));
        assert.equal(h.mail(/Access code not loaded/i, OWNER).length, 1, 'not repeated');

        // loaded for the stay's month => a new booking in that month is not alerted
        for (const [yy, mm] of [plus(10), plus(14)].map((d) => d.split('-').map(Number))) {
            await sched(5, 'pool_code', yy, mm, '1111');
            await sched(5, 'fitness_code', yy, mm, '2222');
        }
        const later = await westlight({ check_in: plus(11), check_out: plus(14), id: 'SAF-XCODE4' });
        await h.env.DB.prepare("DELETE FROM job_runs WHERE name = 'daily'").run();
        const before = h.mail(/Access code not loaded/i, OWNER).length;
        await runScheduled(h.env, centralDate(TODAY, 12));
        assert.equal(h.mail(/Access code not loaded/i, OWNER).length, before, `no alert for ${later.id}`);
    });
});
