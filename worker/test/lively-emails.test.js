// Owner requests of Dec 2026: no tax split for guests, transfer deposit shown, lively check-in/check-out emails,
// Google review link, filter for the owner test copies. All names, codes and links below are made up.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { runScheduled } from '../src/cron.js';
import { getProperty } from '../src/properties.js';
import * as T from '../src/templates.js';
import * as L from '../src/message-layout.js';
import { makeToken } from '../src/links.js';
import { getReviewUrl, validateReviewUrl } from '../src/db.js';
import { sampleBooking, TEST_EMAILS, TEST_GROUPS, resolveOnly } from '../src/test-emails.js';
import { TEST_FAKE_REVIEW_URL } from '../src/guest-messages.js';
import { buildAgreementPdf, agreementTerms } from '../src/agreement.js';
import rentalAgreement from '../../shared/rental-agreement.js';
import { SKIP_REASON, TODAY, plus, makeHarness, makeR2, post, bookBody, get, getRow, insertBooking, centralDate } from './support/harness.js';

const OWNER = 'FloridaRental2020@gmail.com';
const TAX_WORDS = /surtax|tourist|sales tax|county|state \$|local \$|state tax/i;
const ASCII = /^[\x20-\x7e\r\n\t]*$/;

const booking = (over = {}) => ({
    id: 'SAF-TEST01',
    guest_name: 'Jane Tester',
    guest_email: 'jane@example.com',
    check_in: '2027-03-10',
    check_out: '2027-03-13',
    guests: 2,
    ...over
});

const FULL_TEXT = [
    'Hi {first_name},',
    '',
    'Welcome! Fake intro line.',
    '',
    'WHERE',
    'Fake Resort, Unit 1, Faketown',
    '1 Fake Road, Faketown, FL 00000',
    '',
    'BEFORE YOU ARRIVE: FAKE REGISTRATION',
    'Please do this first.',
    '',
    'WHEN YOU ARRIVE',
    '1. Park somewhere.',
    'Parking garage code: {garage_code}',
    '2. Go to the desk. Call (850) 555-0100 if lost.',
    '3. Open the door.',
    '',
    'WI-FI',
    'Wi-Fi network: {wifi_network}',
    'Password: {wifi_password}',
    'Ask Simone if you cannot find the card.',
    '',
    'GOOD TO KNOW',
    '- No smoking.',
    '- No pets.',
    '',
    'MYSTERY TOPIC',
    'Something odd & unusual.',
    '',
    'RESORT ACCESS CODES (registered guests only)',
    'Pool code: {pool_code}',
    '',
    'IF SOMETHING GOES WRONG',
    'Call or text Simone at (281) 706-1652.',
    '',
    'Safe travels, and see you soon!',
    'Simone, StayAtFlorida'
].join('\n');
const CODES = { garage_code: 'G-FAKE1', wifi_network: 'FakeNet', wifi_password: 'FakePass9', pool_code: 'P-FAKE2' };
const prop = getProperty(4);

describe('no tax breakdown for guests', () => {
    const card = sampleBooking(4, 'card');
    const transfer = sampleBooking(4, 'transfer');

    test('guest emails show one Taxes line with the total only', () => {
        const mails = [
            T.guestConfirmation(prop, card),
            T.guestTransferInstructions(prop, transfer),
            T.guestTransferConfirmed(prop, transfer),
            T.ownerNewBooking(prop, card, 'https://w.example/x', null),
            T.ownerTransferRequest(prop, transfer, 'https://w.example/x')
        ];
        for (const m of mails) {
            assert.ok(!TAX_WORDS.test(m.html + m.text), `no breakdown in "${m.subject}"`);
            if (m !== mails[2]) assert.ok(m.html.includes('>Taxes<'), m.subject);
        }
        assert.ok(mails[0].html.includes('$97.20'), 'card tax total');
        assert.ok(mails[1].html.includes('$94.80'), 'transfer tax total');
    });

    test('the stored price_json keeps the breakdown and the owner tax report still shows it', () => {
        assert.ok(JSON.parse(card.price_json).taxBreakdown.county > 0);
        const r = T.ownerTaxReport('December 2026', [{ id: 'A', condo: 'C', stay: 's', subtotal: 1000, state: 60, local: 10, county: 50 }], { subtotal: 1000, state: 60, local: 10, county: 50 });
        assert.ok(r.html.includes('<th>State</th>') && r.html.includes('<th>Local</th>') && r.html.includes('<th>County</th>'));
    });

    test('agreement terms and signed PDF: one Taxes row, version bumped', () => {
        assert.equal(rentalAgreement.VERSION, '2026-12-v7');
        for (const id of [4, 5]) {
            const text = agreementTerms(getProperty(id), card).map((s) => [s.title, ...s.items].join('\n')).join('\n');
            assert.ok(text.includes('Taxes are collected by the Host and paid to the taxing authorities.'));
            assert.ok(!/surtax|tourist tax|sales tax/i.test(text));
            const pdf = Buffer.from(buildAgreementPdf(getProperty(id), id === 4 ? card : transfer)).toString('latin1');
            assert.ok(!/surtax|tourist tax|sales tax/i.test(pdf), 'PDF has no breakdown wording');
            assert.ok(pdf.includes('Taxes'));
        }
    });
});

describe('refundable deposit on transfer bookings', () => {
    const t = sampleBooking(4, 'transfer', { id: 'SAF-XFER01' });

    test('transfer instructions: amount, due date, how to send, returned, not in the total', () => {
        const m = T.guestTransferInstructions(prop, t);
        for (const part of ['$300.00', 'due 2 days before check-in', 'May 30, 2027', 'SAF-XFER01', 'returned 2 days after check-out', 'not part of your rental total', 'Refundable damage deposit']) {
            assert.ok(m.html.includes(part), `html: ${part}`);
        }
        assert.ok(m.text.includes('$300.00') && m.text.includes('May 30, 2027') && m.text.includes('refundable damage deposit'), 'plain text too');
        assert.ok(m.html.includes('Zelle') && m.html.includes('Venmo') && m.html.includes('Cash App'));
        // "Pay now" is still just half of the rental total, deposit not added to it
        assert.ok(m.html.includes('$442.40'), 'pay now = half of 88480');
    });

    test('transfer confirmed explains how and when to send the deposit', () => {
        const m = T.guestTransferConfirmed(prop, t);
        assert.ok(m.html.includes('$300.00') && m.html.includes('May 30, 2027') && m.html.includes('SAF-XFER01') && m.html.includes('Zelle'));
        assert.ok(m.html.includes('returned 2 days after check-out'));
        assert.ok(m.text.includes('$300.00') && m.text.includes('Please also send the refundable damage deposit'));
    });

    test('balance reminder, dedicated deposit reminder and owner email carry it too', () => {
        assert.ok(T.guestTransferBalanceReminder(prop, t).html.includes('$300.00'));
        const r = T.guestTransferDepositReminder(prop, t);
        assert.ok(r.subject.includes('SAF-XFER01') && r.html.includes('$300.00') && r.html.includes('May 30, 2027') && r.text.includes('$300.00'));
        const o = T.ownerTransferRequest(prop, t, 'https://w.example/x');
        assert.ok(o.html.includes('Damage deposit') && o.html.includes('$300.00') && o.html.includes('you collect and return it yourself'));
    });

    test('card bookings keep the hold wording, no deposit line when the amount is 0', () => {
        const c = T.guestConfirmation(prop, sampleBooking(4, 'card'));
        assert.ok(c.html.includes('hold placed on your card'));
        const none = T.guestTransferInstructions(prop, { ...t, security_deposit_cents: 0 });
        assert.ok(!none.html.includes('Refundable damage deposit'));
    });

    test('the agreement says transfer guests send the deposit 2 days before check-in', () => {
        const terms = agreementTerms(prop, { ...t });
        const text = JSON.stringify(terms);
        assert.ok(text.includes('by the same method 2 days before check-in'), text.slice(0, 300));
        const pdf = Buffer.from(buildAgreementPdf(prop, t)).toString('latin1');
        assert.ok(pdf.includes('Refundable damage deposit \\(not part of total\\)'), 'PDF strings escape parentheses');
    });

    test('when the due day has already passed the email says to send it with the payment', () => {
        const late = sampleBooking(4, 'transfer', { check_in: plus(1), check_out: plus(3) });
        assert.ok(T.guestTransferInstructions(prop, late).html.includes('due now, together with your payment'));
    });
});

describe('check-in / check-out layout', () => {
    test('parseMessage: greeting dropped, headings, sub-title, sign-off, intro', () => {
        const filled = T.fillMessageText(FULL_TEXT, prop, booking(), CODES);
        const p = L.parseMessage(filled);
        assert.equal(p.intro, 'Welcome! Fake intro line.');
        assert.deepEqual(p.sections.map((s) => s.core), [
            'WHERE', 'BEFORE YOU ARRIVE: FAKE REGISTRATION', 'WHEN YOU ARRIVE', 'WI-FI', 'GOOD TO KNOW', 'MYSTERY TOPIC', 'RESORT ACCESS CODES', 'IF SOMETHING GOES WRONG'
        ]);
        assert.equal(p.sections[6].sub, 'registered guests only');
        assert.deepEqual(p.signoff, ['Safe travels, and see you soon!', 'Simone, StayAtFlorida']);
        assert.ok(!p.sections[7].body.includes('Safe travels'), 'sign-off not left in the last section');
        assert.equal(L.headingTitle('BEFORE YOU ARRIVE: FAKE REGISTRATION'), 'Before you arrive: Fake registration');
        assert.equal(L.headingTitle('WI-FI'), 'Wi-Fi');
        assert.equal(L.splitHeading('NO FRONT-DESK REGISTRATION is needed for this condo.'), null, 'mixed case is not a heading');
        assert.equal(L.splitHeading('OK'), null);
        assert.equal(L.splitHeading('1. PARK HERE'), null);
    });

    const html = () => T.guestCheckinInfo(prop, booking(), FULL_TEXT, '', CODES).html;

    test('sections get headings with emoji, unknown headings get the generic icon', () => {
        const h = html();
        const heading = (title, emoji) => assert.ok(h.includes(`${emoji}</span>&nbsp;${title}`), `${title} ${emoji}`);
        heading('Where', '\u{1F4CD}');
        heading('Before you arrive: Fake registration', '\u{1F4DD}');
        heading('When you arrive', '\u{1F511}');
        heading('Wi-Fi', '\u{1F4F6}');
        heading('Good to know', '\u{1F4A1}');
        heading('Resort access codes', '\u{1F510}');
        heading('If something goes wrong', '\u{1F198}');
        heading('Mystery topic', L.GENERIC_EMOJI);
        assert.ok(h.includes('registered guests only'), 'parenthesis kept as small sub-title');
        assert.ok(h.includes('font-size:20px') && h.includes('font-size:16px;line-height:1.6'), '20px headings, 16px body');
    });

    test('numbered steps are real lists, continuation line stays under its step, bullets are real lists', () => {
        const h = html();
        assert.match(h, /<ol start="1"[^>]*>(<li[^>]*>.*?<\/li>){3}<\/ol>/s);
        assert.ok(h.includes('>Park somewhere.<br><strong>Parking garage code:</strong> G-FAKE1</li>'));
        assert.ok(h.includes('<ul ') && h.includes('>No smoking.</li>') && h.includes('>No pets.</li>'));
    });

    test('"Label: value" lines get a bold label; phone numbers are tap-to-call links', () => {
        const h = html();
        assert.ok(h.includes('<strong>Pool code:</strong> P-FAKE2'));
        assert.ok(h.includes('<strong>Password:</strong> FakePass9'));
        assert.ok(h.includes('href="tel:+18505550100"'), 'phone inside the stored text');
        assert.ok(h.includes('href="tel:+12817061652"'), 'owner phone');
        assert.ok(!h.includes('<strong>Please do this first'), 'plain sentences are not labels');
    });

    test('quick facts: dates and times, address with maps link, Wi-Fi boxes, booking number', () => {
        const h = html();
        const facts = h.slice(h.indexOf('Quick facts'), h.indexOf('Where</h2>') > 0 ? h.indexOf('\u{1F4CD}</span>&nbsp;Where') : undefined);
        assert.ok(facts.includes('March 10, 2027') && facts.includes('from 4:00 PM') && facts.includes('March 13, 2027') && facts.includes('by 10:00 AM'));
        assert.ok(facts.includes('Fake Resort, Unit 1, Faketown') && facts.includes('1 Fake Road'));
        assert.ok(facts.includes('google.com/maps/search/?api=1&amp;query=Fake%20Resort'));
        assert.ok(facts.includes('Wi-Fi network') && facts.includes('FakeNet') && facts.includes('Wi-Fi password') && facts.includes('FakePass9'));
        assert.ok(facts.includes('SAF-TEST01'));
        assert.ok(h.includes('Hi Jane!') && h.includes('Welcome! Fake intro line.'));
        assert.ok(!h.includes('Hi Jane,</p>') , 'the stored greeting line is not repeated');
    });

    test('door code / personal note: big boxed callout only when present', () => {
        const withNote = T.guestCheckinInfo(prop, booking(), FULL_TEXT, 'Door 0000 (fake)\nSecond line', CODES).html;
        assert.ok(withNote.includes('Your door code / note from Simone'));
        assert.ok(withNote.includes('Door 0000 (fake)<br>Second line'));
        assert.ok(withNote.includes('font-size:24px') && withNote.includes('border:2px solid #e0a800'));
        assert.ok(!html().includes('Your door code / note from Simone'));
    });

    test('warm sign-off with the owner phone as a call button; footer phone is a link', () => {
        const h = html();
        assert.ok(h.includes('Safe travels, and see you soon!') && h.includes('Simone, StayAtFlorida'));
        assert.ok(h.includes('Call or text Simone: (281) 706-1652'));
        assert.ok(h.includes('<a href="tel:+12817061652" style="display:inline-block'));
    });

    test('a colored header band, mobile viewport, no scripts, no external images', () => {
        const h = html();
        assert.ok(h.includes('name="viewport"') && h.includes('background:#2f7f86') && h.includes('Your check-in information'));
        assert.ok(!/<script|<img|<link|url\(/i.test(h));
        assert.ok(h.includes('max-width:620px'));
    });

    test('subject and plain-text alternative are ASCII; emoji only in the HTML', () => {
        const m = T.guestCheckinInfo(prop, booking(), FULL_TEXT, 'Door 0000 (fake)', CODES);
        assert.ok(ASCII.test(m.subject) && ASCII.test(m.text), 'ASCII subject and text');
        assert.ok(!ASCII.test(m.html), 'emoji in html');
        assert.ok(m.text.includes('Door 0000 (fake)') && m.text.includes('G-FAKE1'));
    });

    test('stored text with no headings renders as one card; unknown headings do not break it', () => {
        const m = T.guestCheckinInfo(prop, booking(), 'Hi {first_name},\n\nJust walk in.\n1. One\n2. Two\n\nSimone', '', CODES);
        assert.equal((m.html.match(/<h2 /g) || []).length, 2, 'Quick facts + one card');
        assert.ok(m.html.includes('Your arrival details') && m.html.includes('>One</li>'));
        const odd = T.guestCheckinInfo(prop, booking(), 'WEIRD ONE\nline\n\nAnother', '', CODES);
        assert.ok(odd.html.includes('Weird one') && odd.html.includes(L.GENERIC_EMOJI));
        // note only (no stored text): still a real email with a fallback card
        const noteOnly = T.guestCheckinInfo(prop, booking(), '', 'Door 1', CODES);
        assert.ok(noteOnly.html.includes('Door 1') && noteOnly.html.includes('Arrival details'));
    });

    test('all stored and personal text is escaped (no HTML injection)', () => {
        const evil = '<script>alert(1)</script> <img src=x onerror=alert(2)> "q" & \'s\'';
        const text = `Hi {first_name},\n\nWHERE\n${evil}\n\nEVIL <B>HEAD</B>\n${evil}\n\nLabel: ${evil}\n- ${evil}\n1. ${evil}`;
        const m = T.guestCheckinInfo(prop, booking({ guest_name: '<b>Eve</b> X' }), text, evil, { wifi_network: evil });
        assert.ok(!/<script|<img|<b>Eve/i.test(m.html), 'nothing raw');
        assert.ok(m.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
        assert.ok(m.html.includes('&lt;img src=x onerror=alert(2)&gt;'));
        const co = T.guestCheckoutInfo(prop, booking(), `${evil}\nWRONG: ${evil}`, {});
        assert.ok(!/<script|<img/i.test(co.html));
    });

    test('check-out email uses the same card layout', () => {
        const body = 'Hi {first_name},\n\nCheck-out is {check_out} by 10:00 AM. Please:\n\n1. Strip the beds.\n2. Run the dishwasher.\n\nCall (281) 706-1652 if needed.\n\nSafe travels!\nSimone, StayAtFlorida';
        const m = T.guestCheckoutInfo(prop, booking(), body, {});
        assert.equal(m.subject, 'Check-out information: Twenty First, March 13, 2027');
        assert.ok(m.html.includes('Quick facts') && m.html.includes('March 13, 2027') && m.html.includes('by 10:00 AM'));
        assert.ok(m.html.includes('Before you leave') && m.html.includes('\u{1F9F3}'));
        assert.match(m.html, /<ol start="1"[^>]*>(<li[^>]*>.*?<\/li>){2}<\/ol>/s);
        assert.ok(m.html.includes('href="tel:+12817061652"') && m.html.includes('Safe travels!'));
        assert.ok(ASCII.test(m.subject) && ASCII.test(m.text));
        // with headings: sections become cards
        const withHead = T.guestCheckoutInfo(prop, booking(), 'Hi {first_name},\n\nBEFORE YOU GO\n1. Lock up.\n\nTHE BEACH\nRinse chairs.', {});
        assert.ok(withHead.html.includes('Before you go') && withHead.html.includes('The beach') && withHead.html.includes('\u{1F3D6}'));
        // empty text keeps the generic reminder
        assert.equal(T.guestCheckoutInfo(prop, booking(), '', {}).subject, T.guestCheckoutReminder(prop, booking()).subject);
    });

    test('the guest text never carries the "(changes quarterly/monthly)" hints', () => {
        for (const m of [T.guestCheckinInfo(prop, booking(), 'Parking garage code: {garage_code}', '', CODES), T.guestCheckoutInfo(prop, booking(), 'Pool code: {pool_code}', CODES)]) {
            assert.ok(!/changes (quarterly|monthly)/i.test(m.html + m.text));
        }
    });
});

describe('thank-you email and the Google review link', () => {
    const link = 'https://g.page/r/FAKECODE/review';

    test('with a link: big friendly button, honest line, no rating request', () => {
        const m = T.guestThankYou(prop, booking(), link);
        assert.ok(m.html.includes('Leave us a Google review') && m.html.includes(`href="${link}"`));
        assert.ok(m.html.includes('If you enjoyed your stay, a Google review helps other travelers find us.'));
        assert.ok(m.html.includes('font-size:18px') && m.html.includes('display:inline-block'));
        assert.ok(!/five.?star|5.?star|stars?\b|rating/i.test(m.html + m.text), 'no specific rating asked');
        assert.ok(m.text.includes(link));
        assert.ok(m.html.includes('listing-4.html'), 'still invites a direct rebooking');
    });

    test('without a link (or an unsafe one): current wording, no button', () => {
        for (const bad of [undefined, '', 'http://insecure.example/x', 'javascript:alert(1)', 'https://x.example/"onclick="y', 'https://', 'ftp://x.example']) {
            const m = T.guestThankYou(prop, booking(), bad);
            assert.ok(!m.html.includes('Leave us a Google review'), String(bad));
            assert.ok(m.html.includes('reply to this email') && m.html.includes('review'));
        }
    });

    test('validateReviewUrl: https only, empty clears', () => {
        assert.deepEqual(validateReviewUrl('  '), { ok: true, value: '' });
        assert.equal(validateReviewUrl(link).ok, true);
        for (const bad of ['http://a.example', 'g.page/r/x', 'https://a b.example', 'https://nodot', 'javascript:alert(1)', `https://a.example/${'x'.repeat(600)}`]) {
            assert.equal(validateReviewUrl(bad).ok, false, bad);
        }
    });
});

describe('owner test copies: filter groups', () => {
    test('groups resolve to the intended ids, exact ids and unknown words behave', () => {
        const ids = resolveOnly(['checkin', 'thankyou', 'transfer', 'confirmation']);
        assert.deepEqual(ids.sort(), ['checkin-4', 'checkin-5', 'confirmation-4', 'confirmation-5', 'thanks-4', 'thanks-5', 'transfer-confirmed-4', 'transfer-instructions-4']);
        assert.deepEqual(resolveOnly(['CheckIn', 'checkin-4', 'nope']).sort(), ['checkin-4', 'checkin-5']);
        assert.deepEqual(resolveOnly(['nope']), []);
        for (const list of Object.values(TEST_GROUPS)) for (const id of list) assert.ok(TEST_EMAILS.some((e) => e.id === id), id);
        assert.equal(TEST_EMAILS.length, 31);
    });
});

describe('worker flows for these requests (in-memory D1, fake network)', { skip: SKIP_REASON }, () => {
    let h;
    beforeEach(() => {
        h = makeHarness({ TEST_EMAIL_DELAY_MS: '0' });
        h.env.AGREEMENTS = makeR2();
    });
    afterEach(() => h.restore());
    const call = (req) => worker.fetch(req, h.env, h.ctx);
    const urlPost = (path, fields) => new Request(`https://w.example${path}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
    const adminTokenFor = (id) => makeToken(h.env, 'admin', id);

    test('transfer booking stores the deposit and the guest + owner emails show it', async () => {
        const res = await call(post('/api/book', bookBody({ method: 'transfer' })));
        const json = await res.json();
        assert.equal(json.ok, true);
        const row = await getRow(h.env, json.bookingId);
        assert.equal(row.security_deposit_cents, 30000);
        assert.equal(row.deposit_hold_status, 'manual');
        assert.equal(row.total_cents, JSON.parse(row.price_json).totalCents, 'deposit is not part of the total');
        const guest = h.mail(/Next step: pay by Zelle/, 'jane@example.com')[0];
        assert.ok(guest.html.includes('$300.00') && guest.html.includes('due 2 days before check-in') && guest.html.includes(row.id));
        assert.ok(!TAX_WORDS.test(guest.html), 'no tax split');
        const owner = h.mail(/^Transfer request:/, OWNER)[0];
        assert.ok(owner.html.includes('$300.00') && owner.html.includes('Damage deposit'));
        // the booking page for the owner explains who sends what
        const page = await (await call(get(`/admin/b/${row.id}?t=${await adminTokenFor(row.id)}`))).text();
        assert.ok(page.includes('guest sends it by Zelle') && page.includes('Not part of the total'));
        // marking it paid sends the confirmation with the deposit instructions
        h.emails.length = 0;
        const paid = await call(urlPost(`/admin/b/${row.id}`, { t: await adminTokenFor(row.id), action: 'mark_paid' }));
        assert.equal(paid.status, 200);
        const conf = h.mail(/Booking confirmed/, 'jane@example.com')[0];
        assert.ok(conf.html.includes('$300.00') && conf.html.includes('Refundable damage deposit') && conf.html.includes('Zelle'));
    });

    test('the quote carries the deposit so the website can show it for both payment methods', async () => {
        const res = await call(post('/api/quote', { propertyId: 4, checkIn: plus(60), checkOut: plus(63) }));
        const json = await res.json();
        assert.equal(json.quote.securityDepositCents, 30000);
        assert.equal(json.quote.transfer.totalCents, json.quote.transfer.nightlyCents + json.quote.transfer.cleaningCents + json.quote.transfer.taxCents);
    });

    test('cron: one deposit reminder for confirmed transfer bookings, 5 days before check-in, once', async () => {
        const base = { payment_method: 'transfer', status: 'confirmed', balance_status: 'none', balance_cents: 0, pay_now_cents: 100000, total_cents: 100000, paid_cents: 100000, deposit_hold_status: 'manual' };
        const soon = await insertBooking(h.env, { ...base, check_in: plus(4), check_out: plus(7) });
        const far = await insertBooking(h.env, { ...base, check_in: plus(20), check_out: plus(23) });
        const card = await insertBooking(h.env, { check_in: plus(4), check_out: plus(7) });
        await runScheduled(h.env, centralDate(TODAY, 12));
        const got = h.mail(/Refundable damage deposit for your stay/, 'jane@example.com');
        assert.equal(got.length, 1);
        assert.ok(got[0].html.includes('$300.00'));
        assert.ok(JSON.parse((await getRow(h.env, soon.id)).sent_flags).deposit_reminder);
        assert.ok(!JSON.parse((await getRow(h.env, far.id)).sent_flags).deposit_reminder);
        assert.ok(!JSON.parse((await getRow(h.env, card.id)).sent_flags).deposit_reminder);
        await runScheduled(h.env, centralDate(plus(1), 12));
        assert.equal(h.mail(/Refundable damage deposit for your stay/, 'jane@example.com').length, 1, 'not sent twice');
    });

    test('/admin/messages: warns while the Google review link is not set, saves it key-gated, validates https', async () => {
        const page = await (await call(get('/admin/messages?k=k'))).text();
        assert.ok(page.includes('Google review link not set') && page.includes('name="section" value="review_link"'));
        assert.equal((await call(urlPost('/admin/messages', { k: 'wrong', section: 'review_link', review_url: 'https://g.page/r/FAKE/review' }))).status, 403);
        assert.equal(await getReviewUrl(h.env), '');
        const bad = await (await call(urlPost('/admin/messages', { k: 'k', section: 'review_link', review_url: 'http://g.page/r/FAKE/review' }))).text();
        assert.ok(bad.includes('must start with https://') && bad.includes('Nothing was saved'));
        assert.equal(await getReviewUrl(h.env), '');
        const ok = await (await call(urlPost('/admin/messages', { k: 'k', section: 'review_link', review_url: ' https://g.page/r/FAKE/review ' }))).text();
        assert.ok(ok.includes('Saved the Google review link') && !ok.includes('Google review link not set'));
        assert.equal(await getReviewUrl(h.env), 'https://g.page/r/FAKE/review');
        assert.ok(ok.includes('value="https://g.page/r/FAKE/review"'));
        const cleared = await (await call(urlPost('/admin/messages', { k: 'k', section: 'review_link', review_url: '' }))).text();
        assert.ok(cleared.includes('Removed the Google review link') && cleared.includes('Google review link not set'));
    });

    test('thank-you: button after the link is saved (button send and cron), never the fake link; booking page warns while unset', async () => {
        const row = await insertBooking(h.env, { check_in: plus(-5), check_out: plus(-2), balance_status: 'none', balance_cents: 0 });
        const token = await adminTokenFor(row.id);
        const bookingPage = await (await call(get(`/admin/b/${row.id}?t=${token}`))).text();
        assert.ok(bookingPage.includes('Google review link not set'));
        const send = (nonce) => call(urlPost(`/admin/b/${row.id}`, { t: token, action: 'send_msg', kind: 'thanks', nonce }));
        await send('nonce-thanks-0001');
        const before = h.mail(/Thank you for staying/, 'jane@example.com')[0];
        assert.ok(!before.html.includes('Leave us a Google review') && !before.html.includes('example.com'), 'real send without a link: no button, no fake');

        await call(urlPost('/admin/messages', { k: 'k', section: 'review_link', review_url: 'https://g.page/r/FAKE/review' }));
        h.emails.length = 0;
        await send('nonce-thanks-0002');
        const after = h.mail(/Thank you for staying/, 'jane@example.com')[0];
        assert.ok(after.html.includes('Leave us a Google review') && after.html.includes('href="https://g.page/r/FAKE/review"'));
        assert.ok(!(await (await call(get(`/admin/b/${row.id}?t=${token}`))).text()).includes('Google review link not set'));

        // cron-sent thank-you uses the setting too
        const gone = await insertBooking(h.env, { check_in: plus(-6), check_out: plus(-2), balance_status: 'none', balance_cents: 0, guest_email: 'cron@example.com' });
        h.emails.length = 0;
        await runScheduled(h.env, centralDate(TODAY, 12));
        const cron = h.mail(/Thank you for staying/, 'cron@example.com');
        assert.equal(cron.length, 1);
        assert.ok(cron[0].html.includes('href="https://g.page/r/FAKE/review"'));
        assert.ok(JSON.parse((await getRow(h.env, gone.id)).sent_flags).review_request);
    });

    test('test copies: only=checkin,thankyou,transfer,confirmation sends exactly 8, owner only; fake link only in test mode', async () => {
        const send = (fields) => call(urlPost('/admin/messages', { k: 'k', section: 'test_emails', nonce: `nonce-${Math.random().toString(36).slice(2, 12)}`, ...fields }));
        const page = await (await send({ only: 'checkin,thankyou,transfer,confirmation' })).text();
        assert.ok(page.includes('8 of 8 sent'));
        assert.equal(h.emails.length, 8);
        for (const e of h.emails) assert.deepEqual(e.to, [OWNER]);
        const subjects = h.emails.map((e) => e.subject);
        assert.equal(subjects.filter((s) => /^\[TEST\] Your check-in information/.test(s)).length, 2);
        assert.equal(subjects.filter((s) => /^\[TEST\] Thank you for staying/.test(s)).length, 2);
        assert.equal(subjects.filter((s) => /^\[TEST\] Booking confirmed/.test(s)).length, 3, '2 card + transfer confirmed');
        assert.equal(subjects.filter((s) => /^\[TEST\] Next step: pay by Zelle/.test(s)).length, 1);
        const thanks = h.emails.filter((e) => /Thank you for staying/.test(e.subject));
        for (const t of thanks) {
            assert.ok(t.html.includes(`href="${TEST_FAKE_REVIEW_URL}"`) && t.html.includes('made-up address'), 'fake link + note in test copy');
        }
        // once a real link is saved the test copy uses it, not the fake
        await call(urlPost('/admin/messages', { k: 'k', section: 'review_link', review_url: 'https://g.page/r/FAKE/review' }));
        h.emails.length = 0;
        await send({ only: 'thankyou' });
        assert.equal(h.emails.length, 2);
        for (const t of h.emails) assert.ok(t.html.includes('https://g.page/r/FAKE/review') && !t.html.includes('example.com'));
        // the page offers the filter and the review box
        const editor = await (await call(get('/admin/messages?k=k'))).text();
        assert.ok(editor.includes('name="only"') && editor.includes('Google review link'));
    });

    test('stored guest texts are not changed by sending tests; "(changes ...)" hints only appear as admin helper text', async () => {
        const editor = await (await call(get('/admin/messages?k=k'))).text();
        assert.ok(editor.includes('(changes quarterly)') && editor.includes('(changes monthly)'), 'helper text in the codes box');
        assert.ok(!/Parking garage code \(changes|Pool code \(changes|Fitness center code \(changes/.test(editor), 'not part of the label');
    });
});
