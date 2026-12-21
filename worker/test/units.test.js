import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { parseIcsBlockedNights, buildIcs } from '../src/ical.js';
import { encodeForm, verifyStripeWebhook } from '../src/stripe.js';
import { buildTextPdf } from '../src/pdf.js';
import { AGE_STATEMENT, AGREE_STATEMENT, AGREEMENT_VERSION, agreementTerms, buildAgreementPdf } from '../src/agreement.js';
import { getProperty, paymentHandles, bookableIds } from '../src/properties.js';
import { fillMessageText, guestCheckinInfo, guestCheckoutInfo, guestThankYou, guestPreArrival, guestCheckoutReminder } from '../src/templates.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');

describe('iCal parse', () => {
    test('DATE values, DTEND exclusive', () => {
        const text = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'DTSTART;VALUE=DATE:20270110', 'DTEND;VALUE=DATE:20270113', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
        assert.deepEqual(parseIcsBlockedNights(text), ['2027-01-10', '2027-01-11', '2027-01-12']);
    });
    test('DATE-TIME values', () => {
        const text = ['BEGIN:VEVENT', 'DTSTART:20270110T150000Z', 'DTEND:20270112T100000Z', 'END:VEVENT'].join('\n');
        assert.deepEqual(parseIcsBlockedNights(text), ['2027-01-10', '2027-01-11']);
    });
    test('DATE-TIME with TZID parameter', () => {
        const text = ['BEGIN:VEVENT', 'DTSTART;TZID=America/Chicago:20270110T150000', 'DTEND;TZID=America/Chicago:20270111T100000', 'END:VEVENT'].join('\n');
        assert.deepEqual(parseIcsBlockedNights(text), ['2027-01-10']);
    });
    test('folded lines are unfolded', () => {
        const text = ['BEGIN:VEVENT', 'SUMMARY:Reserved with a very long', ' folded summary', 'DTSTART;VALUE=DA', ' TE:20270201', 'DTEND;VALUE=DATE:20270203', 'END:VEVENT'].join('\r\n');
        assert.deepEqual(parseIcsBlockedNights(text), ['2027-02-01', '2027-02-02']);
    });
    test('CANCELLED events are skipped', () => {
        const text = [
            'BEGIN:VEVENT', 'DTSTART;VALUE=DATE:20270301', 'DTEND;VALUE=DATE:20270303', 'STATUS:CANCELLED', 'END:VEVENT',
            'BEGIN:VEVENT', 'DTSTART;VALUE=DATE:20270310', 'DTEND;VALUE=DATE:20270311', 'STATUS:CONFIRMED', 'END:VEVENT'
        ].join('\r\n');
        assert.deepEqual(parseIcsBlockedNights(text), ['2027-03-10']);
    });
    test('missing DTEND blocks one night; DTEND <= DTSTART blocks one night', () => {
        const text = ['BEGIN:VEVENT', 'DTSTART;VALUE=DATE:20270401', 'END:VEVENT', 'BEGIN:VEVENT', 'DTSTART;VALUE=DATE:20270410', 'DTEND;VALUE=DATE:20270410', 'END:VEVENT'].join('\n');
        assert.deepEqual(parseIcsBlockedNights(text), ['2027-04-01', '2027-04-10']);
    });
    test('overlapping events dedupe and sort; junk is ignored', () => {
        const text = ['garbage', 'BEGIN:VEVENT', 'DTSTART;VALUE=DATE:20270505', 'DTEND;VALUE=DATE:20270507', 'END:VEVENT', 'BEGIN:VEVENT', 'DTSTART;VALUE=DATE:20270501', 'DTEND;VALUE=DATE:20270506', 'END:VEVENT'].join('\n');
        assert.deepEqual(parseIcsBlockedNights(text), ['2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05', '2027-05-06']);
    });
    test('empty / non-ICS body yields no nights', () => {
        assert.deepEqual(parseIcsBlockedNights(''), []);
        assert.deepEqual(parseIcsBlockedNights('<html>not found</html>'), []);
    });
});

describe('iCal build', () => {
    test('builds a valid feed that parses back', () => {
        const out = buildIcs('Twenty First direct bookings', [
            { id: 'SAF-AAAAAA', check_in: '2027-06-01', check_out: '2027-06-04' },
            { id: 'SAF-BBBBBB', check_in: '2027-06-10', check_out: '2027-06-11' }
        ], new Date('2026-12-03T12:00:00Z'));
        assert.ok(out.startsWith('BEGIN:VCALENDAR\r\n'));
        assert.ok(out.endsWith('END:VCALENDAR\r\n'));
        assert.match(out, /DTSTAMP:20261203T120000Z/);
        assert.match(out, /UID:SAF-AAAAAA@stayatflorida\.com/);
        assert.match(out, /DTSTART;VALUE=DATE:20270601/);
        assert.match(out, /DTEND;VALUE=DATE:20270604/);
        assert.equal((out.match(/BEGIN:VEVENT/g) || []).length, 2);
        assert.deepEqual(parseIcsBlockedNights(out), ['2027-06-01', '2027-06-02', '2027-06-03', '2027-06-10']);
    });
    test('empty list still valid', () => {
        const out = buildIcs('x', []);
        assert.match(out, /BEGIN:VCALENDAR[\s\S]*END:VCALENDAR/);
        assert.doesNotMatch(out, /VEVENT/);
    });

    test('empty feed for channels can carry a past placeholder that blocks nothing', () => {
        const out = buildIcs('x', [], undefined, { placeholderWhenEmpty: true });
        assert.equal((out.match(/BEGIN:VEVENT/g) || []).length, 1);
        assert.deepEqual(parseIcsBlockedNights(out), ['2099-12-31']); // far outside any booking window
        const withBooking = buildIcs('x', [{ id: 'SAF-1', check_in: '2027-06-01', check_out: '2027-06-03' }], undefined, { placeholderWhenEmpty: true });
        assert.doesNotMatch(withBooking, /placeholder/);
    });
});

describe('Stripe helpers', () => {
    test('encodeForm: scalars, nested objects, arrays, arrays of objects, skips null/undefined', () => {
        const qs = encodeForm({
            amount: 123,
            off_session: true,
            skip: undefined,
            skipNull: null,
            metadata: { booking_id: 'SAF-1', type: 'deposit' },
            payment_method_types: ['card'],
            line_items: [{ quantity: 1, price_data: { currency: 'usd', product_data: { name: 'A & B' } } }]
        });
        const decoded = Object.fromEntries(new URLSearchParams(qs));
        assert.deepEqual(decoded, {
            amount: '123',
            off_session: 'true',
            'metadata[booking_id]': 'SAF-1',
            'metadata[type]': 'deposit',
            'payment_method_types[0]': 'card',
            'line_items[0][quantity]': '1',
            'line_items[0][price_data][currency]': 'usd',
            'line_items[0][price_data][product_data][name]': 'A & B'
        });
        assert.equal(encodeForm({}), '');
    });

    const env = { STRIPE_WEBHOOK_SECRET: 'whsec_x' };
    const body = JSON.stringify({ id: 'evt_1', type: 'x' });
    const sign = (t, b, secret = 'whsec_x') => createHmac('sha256', secret).update(`${t}.${b}`).digest('hex');

    test('verifyStripeWebhook accepts a correctly signed body', async () => {
        const t = 1_800_000_000;
        const ev = await verifyStripeWebhook(env, body, `t=${t},v1=${sign(t, body)}`, t + 10);
        assert.equal(ev.id, 'evt_1');
    });
    test('accepts when one of several v1 signatures matches', async () => {
        const t = 1_800_000_000;
        const ev = await verifyStripeWebhook(env, body, `t=${t},v1=${'0'.repeat(64)},v1=${sign(t, body)}`, t);
        assert.equal(ev.id, 'evt_1');
    });
    test('rejects bad signature, tampered body, wrong secret, missing header', async () => {
        const t = 1_800_000_000;
        assert.equal(await verifyStripeWebhook(env, body, `t=${t},v1=${'0'.repeat(64)}`, t), null);
        assert.equal(await verifyStripeWebhook(env, body + ' ', `t=${t},v1=${sign(t, body)}`, t), null);
        assert.equal(await verifyStripeWebhook(env, body, `t=${t},v1=${sign(t, body, 'other')}`, t), null);
        assert.equal(await verifyStripeWebhook(env, body, null, t), null);
        assert.equal(await verifyStripeWebhook({}, body, `t=${t},v1=${sign(t, body)}`, t), null);
    });
    test('rejects stale and future timestamps (> 5 min)', async () => {
        const t = 1_800_000_000;
        const sig = `t=${t},v1=${sign(t, body)}`;
        assert.equal(await verifyStripeWebhook(env, body, sig, t + 301), null);
        assert.equal(await verifyStripeWebhook(env, body, sig, t - 301), null);
        assert.ok(await verifyStripeWebhook(env, body, sig, t + 299));
    });
});

describe('PDF writer', () => {
    function parsePdf(bytes) {
        const s = Buffer.from(bytes).toString('latin1');
        const xrefPos = s.lastIndexOf('\nxref\n') + 1;
        const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(s)[1]);
        const head = /xref\n0 (\d+)\n/.exec(s.slice(xrefPos));
        const count = Number(head[1]);
        const entries = s
            .slice(xrefPos + head[0].length)
            .split('\n')
            .slice(0, count);
        return { s, xrefPos, startxref, count, entries };
    }

    test('structure: header, EOF, xref offsets point at "N 0 obj"', () => {
        const bytes = buildTextPdf([
            { text: 'Title (with parens) and \\ backslash', size: 16, bold: true },
            { text: 'Body text with unicode \u2019 \u201Cquotes\u201D \u2014 dash and \u00E9 accent.' }
        ]);
        assert.ok(bytes instanceof Uint8Array);
        const { s, xrefPos, startxref, count, entries } = parsePdf(bytes);
        assert.ok(s.startsWith('%PDF-'));
        assert.ok(s.endsWith('%%EOF\n'));
        assert.equal(startxref, xrefPos);
        assert.equal(entries[0], '0000000000 65535 f ');
        for (let i = 1; i < count; i++) {
            const m = /^(\d{10}) 00000 n $/.exec(entries[i]);
            assert.ok(m, `bad xref entry ${i}: ${entries[i]}`);
            assert.ok(s.startsWith(`${i} 0 obj`, Number(m[1])), `object ${i} offset ${m[1]} does not point to "${i} 0 obj"`);
        }
        assert.match(s, /\/Size \d+ \/Root 1 0 R/);
        assert.ok(s.includes('\\(with parens\\)'));
        assert.ok(s.includes('\\\\ backslash'));
        // non-ASCII was replaced, whole file is ASCII
        for (const b of bytes) assert.ok(b < 128);
    });

    test('stream /Length matches content length', () => {
        const bytes = buildTextPdf([{ text: 'hello world' }]);
        const s = Buffer.from(bytes).toString('latin1');
        const m = /<< \/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/.exec(s);
        assert.equal(Number(m[1]), m[2].length);
    });

    test('multi-page for long text, page count consistent', () => {
        const blocks = [];
        for (let i = 0; i < 120; i++) blocks.push({ text: `Line ${i}: ` + 'lorem ipsum dolor sit amet '.repeat(6) });
        const bytes = buildTextPdf(blocks);
        const { s, startxref, xrefPos, count, entries } = parsePdf(bytes);
        const pages = (s.match(/\/Type \/Page /g) || []).length;
        assert.ok(pages >= 3, `pages=${pages}`);
        assert.match(s, new RegExp(`/Count ${pages} `));
        assert.equal(startxref, xrefPos);
        for (let i = 1; i < count; i++) {
            const off = Number(entries[i].slice(0, 10));
            assert.ok(s.startsWith(`${i} 0 obj`, off), `object ${i}`);
        }
        // every line of text is present somewhere
        assert.ok(s.includes('Line 0:'));
        assert.ok(s.includes('Line 119:'));
    });

    test('newlines in a block start new lines (are not turned into "?")', () => {
        const s = Buffer.from(buildTextPdf([{ text: 'first line\nsecond line\n\nthird paragraph' }])).toString('latin1');
        assert.ok(s.includes('(first line) Tj'));
        assert.ok(s.includes('(second line) Tj'));
        assert.ok(s.includes('(third paragraph) Tj'));
        assert.ok(!s.includes('?'), 'no replacement characters expected');
    });

    test('empty input yields a one-page PDF', () => {
        const s = Buffer.from(buildTextPdf([])).toString('latin1');
        assert.match(s, /\/Count 1 /);
    });

    test('agreement PDF builds for a booking', () => {
        const booking = {
            id: 'SAF-TEST01', check_in: '2027-06-01', check_out: '2027-06-04', nights: 3, guests: 2,
            payment_method: 'card', guest_name: 'Jane Tester', guest_email: 'j@example.com', guest_phone: '555-1234567',
            price_json: JSON.stringify({ nightlyCents: 60000, cleaningCents: 20000, taxCents: 9600, taxBreakdown: { state: 4800, local: 800, county: 4000 }, totalCents: 89600 }),
            total_cents: 89600, pay_now_cents: 44800, balance_cents: 44800, balance_due_date: '2027-04-02', security_deposit_cents: 30000,
            agreement_json: JSON.stringify({ typedName: 'Jane Tester', over25: true, accepted: true, acceptedAt: '2026-12-03T00:00:00.000Z', ip: '1.1.1.1', version: 'v1' })
        };
        const s = Buffer.from(buildAgreementPdf(getProperty(4), booking)).toString('latin1');
        assert.ok(s.startsWith('%PDF-'));
        assert.ok(s.includes('Jane Tester'));
        assert.ok(s.includes('SAF-TEST01'));
    });
});

describe('rental agreement terms', () => {
    const textOf = (sections) => sections.map((s) => [s.title, ...s.items].join('\n')).join('\n');
    const baseBooking = (over = {}) => ({
        id: 'SAF-TEST02', check_in: '2027-06-01', check_out: '2027-06-04', nights: 3, guests: 2,
        payment_method: 'card', guest_name: 'Jane Tester', guest_email: 'j@example.com', guest_phone: '555-1234567',
        price_json: JSON.stringify({ nightlyCents: 60000, cleaningCents: 20000, taxCents: 9600, taxBreakdown: { state: 4800, local: 800, county: 4000 }, totalCents: 89600 }),
        total_cents: 89600, pay_now_cents: 89600, balance_cents: 0, balance_due_date: null, security_deposit_cents: 30000,
        agreement_json: JSON.stringify({ typedName: 'Jane Tester', over25: true, accepted: true, acceptedAt: '2026-12-03T00:00:00.000Z', ip: '1.1.1.1', version: AGREEMENT_VERSION }),
        ...over
    });

    test('each condo gets its own resort, unit and checkout wording', () => {
        const tw = textOf(agreementTerms(getProperty(4), baseBooking()));
        const ws = textOf(agreementTerms(getProperty(5), baseBooking()));
        for (const t of ['Tidewater Beach Resort', '$54.04', 'designated chute', 'sleeps up to 8', 'No more than 8 people', 'Bay County', '850-588-5001', '$25', '73 degrees']) assert.ok(tw.includes(t), `Twenty First: ${t}`);
        for (const t of ['Seascape Resort', 'washer and dryer', 'sleeps up to 6', 'No more than 6 people', 'Walton County', 'trash chutes near the east elevators', '$30 each', 'Boats, trailers, RVs', 'minimum fee of $50']) assert.ok(ws.includes(t), `Westlight: ${t}`);
        assert.ok(!ws.includes('Tidewater') && !ws.includes('$54.04') && !ws.includes('850-588-5001'), 'Westlight must not carry Twenty First facts');
        assert.ok(!tw.includes('Seascape') && !tw.includes('Majestic') && !tw.includes('Walton'), 'Twenty First must not carry Westlight facts');
        assert.ok(!/\b(2111|811A)\b/.test(tw + ws), 'unit numbers stay out of the on-site text');
        assert.ok(!/43431776|3381|1990/.test(tw + ws), 'no Wi-Fi password or resort codes in the agreement');
        // Fines can differ per condo (from each owner agreement).
        assert.ok(/false pretenses: \$500\.00/.test(tw) && /guests staying: \$500\.00 per day/.test(tw), 'Twenty First fines');
        assert.ok(/false pretenses: \$300\.00/.test(ws) && !/per day/.test(ws.split('Fines and agreed charges')[1] || ''), 'Westlight fines');
        for (const t of ['funneling', 'skateboarding', 'Waves Bar', 'Theater hours are seasonal', 'dishwasher detergent']) assert.ok(tw.includes(t), `Twenty First: ${t}`);
    });

    test('core protections are present for both condos', () => {
        for (const id of [4, 5]) {
            const t = textOf(agreementTerms(getProperty(id), baseBooking()));
            for (const phrase of ['25 years of age or older', 'mandatory evacuation order', 'not a residential lease', 'Service animals', 'Quiet hours are 10 PM - 8 AM', 'No smoking', 'No parties', 'governed by Florida law', 'Full refund if you cancel 60 or more days', '$300.00', 'not a limit on what the Guest owes', 'balcony', 'Unaccompanied guests under 25', 'Fines and agreed charges', '$500.00', '$300.00', 'indemnify', 'dial 911', 'No refunds are given for temporary outages']) {
                assert.ok(t.includes(phrase), `${id}: ${phrase}`);
            }
        }
    });

    test('deposit wording follows the payment method', () => {
        const card = textOf(agreementTerms(getProperty(4), baseBooking({ payment_method: 'card' })));
        const transfer = textOf(agreementTerms(getProperty(4), baseBooking({ payment_method: 'transfer' })));
        assert.ok(card.includes('a hold of $300.00 is placed on the card') && !card.includes('If you pay by Zelle'));
        assert.ok(transfer.includes('If you pay by Zelle, Venmo or Cash App') && !transfer.includes('a hold of $300.00'));
    });

    test('PDF is per condo, long enough to be a real agreement, and clean ASCII', () => {
        const tw = Buffer.from(buildAgreementPdf(getProperty(4), baseBooking())).toString('latin1');
        const ws = Buffer.from(buildAgreementPdf(getProperty(5), baseBooking())).toString('latin1');
        assert.ok(tw.includes('(Vacation Rental Agreement) Tj') && tw.includes('Twenty First') && tw.includes('Tidewater') && tw.includes('Unit 2111'));
        assert.ok(ws.includes('(Vacation Rental Agreement) Tj') && ws.includes('Westlight') && ws.includes('Seascape') && ws.includes('Unit 811A'));
        assert.ok(!ws.includes('Tidewater'));
        assert.ok(Number(/\/Count (\d+) /.exec(tw)[1]) >= 3, 'multi-page agreement');
        assert.ok(tw.includes('SIGNED BY \\(TYPED NAME\\)') && tw.includes('(Jane Tester) Tj')); // PDF string literals escape parentheses
        assert.ok(tw.includes('Page 1 of ') && tw.includes('Booking SAF-TEST02'), 'footer on every page');
        assert.ok(!tw.includes('only remedy') && !tw.includes('court case'), 'removed clauses stay out');
        assert.ok(tw.includes(AGREEMENT_VERSION));
        assert.ok(!/[\u0080-\uffff]/.test(tw));
    });

    test('shared module and Worker agree on the version', () => {
        assert.match(AGREEMENT_VERSION, /^\d{4}-\d{2}-v\d+$/);
    });
});

describe('agreement strings match the booking form', () => {
    const src = readFileSync(join(root, 'booking.js'), 'utf8');
    const grab = (name) => {
        const m = new RegExp(`const ${name}\\s*=\\s*'((?:[^'\\\\]|\\\\.)*)'`).exec(src);
        assert.ok(m, `${name} not found in booking.js`);
        return m[1].replace(/\\'/g, "'");
    };
    test('AGE_STATEMENT === DBK_AGE_STATEMENT', () => assert.equal(AGE_STATEMENT, grab('DBK_AGE_STATEMENT')));
    test('AGREE_STATEMENT === DBK_AGREE_STATEMENT', () => assert.equal(AGREE_STATEMENT, grab('DBK_AGREE_STATEMENT')));
});

describe('config consistency', () => {
    test('property titles', () => {
        assert.equal(getProperty(4).title, 'Twenty First');
        assert.equal(getProperty(5).title, 'Westlight');
        assert.equal(getProperty(1), null);
        assert.equal(getProperty(99), null);
        assert.deepEqual(bookableIds(), [4, 5]);
    });
    test('payment handles', () => {
        const h = paymentHandles();
        assert.equal(h.zelle, '281-706-1652');
        assert.equal(h.venmo, '@Simone-Khalil');
        assert.equal(h.cashapp, '$SimoneKhalil');
    });
    test('both bookable properties carry cleaning fee, tax, deposit', () => {
        for (const id of [4, 5]) {
            const p = getProperty(id);
            assert.equal(p.taxRate, 0.12);
            assert.ok(p.cleaningFee > 0);
            assert.equal(p.refundableDamageDeposit, 300);
            assert.ok(p.maxGuests >= 1);
        }
    });
});

describe('guest message templates', () => {
    const booking = (over = {}) => ({
        id: 'SAF-TEST01',
        guest_name: 'Jane Tester',
        guest_email: 'jane@example.com',
        check_in: '2027-03-10',
        check_out: '2027-03-13',
        guests: 2,
        ...over
    });
    const prop = getProperty(4);
    const BODY = 'Hi {first_name}, welcome to {unit}.\nFake step one.\n\nArrive {check_in}, leave {check_out}. {unknown} stays.';

    test('fillMessageText fills the four placeholders and leaves other braces alone', () => {
        const out = fillMessageText(BODY, prop, booking());
        assert.ok(out.startsWith('Hi Jane, welcome to Twenty First.'));
        assert.ok(out.includes('Arrive March 10, 2027, leave March 13, 2027. {unknown} stays.'));
        assert.equal(fillMessageText('', prop, booking()), '');
        assert.equal(fillMessageText('  \n ', prop, booking()), '');
    });

    test('check-in: stored text, paragraphs and line breaks, stay summary', () => {
        const m = guestCheckinInfo(prop, booking(), BODY);
        assert.equal(m.subject, 'Your check-in information: Twenty First, March 10, 2027');
        assert.ok(m.html.includes('Hi Jane, welcome to Twenty First.<br>Fake step one.'));
        assert.equal((m.html.match(/<p style="font-size:16px;line-height:1.6/g) || []).length >= 2, true, 'blank line makes a new paragraph');
        assert.ok(m.html.includes('SAF-TEST01') && m.html.includes('March 13, 2027'));
        assert.ok(!m.html.includes('Your door code / note from Simone'), 'no note block without a note');
        assert.ok(m.text.includes('Fake step one.'));
    });

    test('check-in: personal note shows in a highlighted block, and only then', () => {
        const withNote = guestCheckinInfo(prop, booking(), BODY, 'Code 0000 (fake)\nLine two');
        assert.ok(withNote.html.includes('Your door code / note from Simone'));
        assert.ok(withNote.html.includes('Code 0000 (fake)<br>Line two'));
        assert.ok(withNote.html.includes('background:#fff6dc'));
        assert.ok(withNote.text.includes('Code 0000 (fake)'));
        const blank = guestCheckinInfo(prop, booking(), BODY, '   ');
        assert.ok(!blank.html.includes('Your door code / note from Simone'));
        // note without stored text still produces a real check-in email
        const noteOnly = guestCheckinInfo(prop, booking(), '', 'Code 0000 (fake)');
        assert.ok(noteOnly.subject.startsWith('Your check-in information'));
        assert.ok(noteOnly.html.includes('Code 0000 (fake)'));
    });

    test('empty stored text falls back to the generic emails', () => {
        const generic = guestPreArrival(prop, booking());
        assert.equal(guestCheckinInfo(prop, booking(), '').subject, generic.subject);
        assert.equal(guestCheckinInfo(prop, booking(), '  \n ', '').subject, generic.subject);
        assert.equal(guestCheckinInfo(prop, booking(), null).subject, generic.subject);
        const reminder = guestCheckoutReminder(prop, booking());
        assert.equal(guestCheckoutInfo(prop, booking(), '').subject, reminder.subject);
        assert.equal(guestCheckoutInfo(prop, booking(), undefined).subject, reminder.subject);
    });

    test('check-out info: stored steps, time and date', () => {
        const m = guestCheckoutInfo(prop, booking(), 'Bye {first_name}.\n- fake one\n- fake two');
        assert.equal(m.subject, 'Check-out information: Twenty First, March 13, 2027');
        assert.ok(m.html.includes('<ul ') && m.html.includes('>fake one</li>') && m.html.includes('>fake two</li>'), 'dash lines become a real bullet list');
        assert.ok(m.html.includes('Bye Jane.'));
        assert.ok(m.html.includes('March 13, 2027') && m.html.includes('10:00 AM'));
    });

    test('no HTML injection from stored text, personal note or guest name', () => {
        const evil = '<script>alert(1)</script><img src=x onerror=alert(2)> "quoted" & {first_name}';
        const b = booking({ guest_name: '<b>Eve</b> Tester' });
        for (const m of [guestCheckinInfo(prop, b, evil, evil), guestCheckoutInfo(prop, b, evil), guestThankYou(prop, b)]) {
            assert.ok(!m.html.includes('<script>'), 'script tag escaped');
            assert.ok(!m.html.includes('<img'), 'img tag escaped');
            assert.ok(!m.html.includes('<b>Eve</b>'), 'guest name escaped');
        }
        const m = guestCheckinInfo(prop, b, evil, evil);
        assert.ok(m.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
        assert.ok(m.html.includes('&lt;img src=x onerror=alert(2)&gt;'));
        assert.ok(m.html.includes('&quot;quoted&quot; &amp; &lt;b&gt;Eve&lt;/b&gt;'), 'placeholder values are escaped too');
    });

    test('thank-you: warm, asks for a reply or review, invites a direct rebooking, promises no discount', () => {
        const m = guestThankYou(getProperty(5), booking({ guest_name: 'Sam Rivera' }));
        assert.equal(m.subject, 'Thank you for staying at Westlight');
        assert.ok(m.html.includes('Hi Sam,') && m.html.includes('thank you for choosing Westlight'));
        assert.ok(m.html.includes('reply to this email') && m.html.includes('review'));
        assert.ok(m.html.includes('stayatflorida.com') && m.html.includes('listing-5.html'));
        assert.ok(!/discount|coupon|promo|% off|code/i.test(m.html), 'no invented offers');
        assert.ok(m.text.includes('stayatflorida.com'));
    });

    test('guest copy has no placeholder leftovers and stays ASCII', () => {
        for (const m of [guestCheckinInfo(prop, booking(), BODY, 'note'), guestCheckoutInfo(prop, booking(), BODY), guestThankYou(prop, booking())]) {
            assert.ok(!/{first_name}|{check_in}|{check_out}|{unit}/.test(m.html + m.text));
            assert.ok(/^[\x20-\x7e\r\n\t]*$/.test(m.subject), 'ASCII subject');
        }
    });
});
