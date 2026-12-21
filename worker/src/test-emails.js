// Owner-only "test copies" of every guest email. Pure sample data; nothing is stored (no bookings, events,
// flags or cron marks). Every message goes ONLY to env.OWNER_EMAIL: the recipient is never taken from a request.
import { getProperty } from './properties.js';
import { sendEmail } from './email.js';
import * as T from './templates.js';
import { buildAgreementPdf, AGREEMENT_VERSION } from './agreement.js';
import { buildGuestMessage, loadAttachments, TEST_FAKE_REVIEW_URL } from './guest-messages.js';
import { claimDailyJob, getReviewUrl } from './db.js';
import { isEmail, nowIso, escapeHtml } from './util.js';

export const TEST_SUBJECT_PREFIX = '[TEST] ';
export const TEST_BANNER_TEXT = 'Test copy - sample data, not sent to a guest';
/** Pause between sends so Resend's rate limit is not hit. */
export const TEST_SEND_DELAY_MS = 700;
const NONCE_RE = /^[A-Za-z0-9-]{8,64}$/;
const SAMPLE_NOTE = 'Sample door code 0000';
const FAKE_PAY_LINK = 'https://example.invalid/sample-pay-link-does-not-work';
const FAKE_ADMIN_LINK = 'https://example.invalid/sample-admin-link-does-not-work';

/**
 * A made-up booking: fake guest and e-mail, 2027-06-01 to 2027-06-04, 2 guests, realistic money.
 * `method` 'card' (card price, about 3% higher) or 'transfer'. Never written anywhere.
 */
export function sampleBooking(propertyId, method = 'card', over = {}) {
    const card = method === 'card';
    const price = card
        ? { nightlyCents: 66000, cleaningCents: 15000, subtotalCents: 81000, taxCents: 9720, taxBreakdown: { state: 4860, local: 810, county: 4050 }, totalCents: 90720 }
        : { nightlyCents: 64000, cleaningCents: 15000, subtotalCents: 79000, taxCents: 9480, taxBreakdown: { state: 4740, local: 790, county: 3950 }, totalCents: 88480 };
    const payNow = Math.ceil(price.totalCents / 2);
    return {
        id: `SAF-SAMPLE-${Number(propertyId)}`,
        property_id: Number(propertyId),
        check_in: '2027-06-01',
        check_out: '2027-06-04',
        nights: 3,
        guests: 2,
        status: 'confirmed',
        payment_method: card ? 'card' : 'transfer',
        guest_name: 'Sample Guest',
        guest_email: 'sample.guest@example.com',
        guest_phone: '(555) 010-0000',
        price_json: JSON.stringify(price),
        total_cents: price.totalCents,
        pay_now_cents: payNow,
        paid_cents: payNow,
        refunded_cents: 0,
        balance_cents: price.totalCents - payNow,
        balance_due_date: '2027-04-02',
        balance_status: card ? 'scheduled' : 'manual',
        security_deposit_cents: 30000,
        deposit_hold_status: 'none',
        agreement_json: JSON.stringify({ typedName: 'Sample Guest', over25: true, accepted: true, acceptedAt: nowIso(), ip: '203.0.113.1', version: AGREEMENT_VERSION }),
        ...over
    };
}

/** Put the test banner on top of the HTML and text and the [TEST] prefix on the subject. */
export function markAsTest(mail, extra = '') {
    const line = extra ? `${TEST_BANNER_TEXT}. ${extra}` : TEST_BANNER_TEXT;
    const banner = `<div style="background:#fff6dc;border-bottom:2px solid #e0a800;color:#8a6500;font-family:Arial,Helvetica,sans-serif;font-size:13px;font-weight:bold;text-align:center;padding:8px 12px">${escapeHtml(line)}</div>`;
    const html = /<body[^>]*>/i.test(mail.html) ? mail.html.replace(/<body[^>]*>/i, (tag) => tag + banner) : banner + mail.html;
    return { ...mail, subject: TEST_SUBJECT_PREFIX + mail.subject, html, text: `${line}\n\n${mail.text || ''}` };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- the list of emails (one entry per email)
const agreementFile = (ctx, booking) => {
    const key = `${booking.id}:${booking.payment_method}`;
    if (!ctx.pdfs.has(key)) ctx.pdfs.set(key, buildAgreementPdf(getProperty(booking.property_id), booking));
    return [{ filename: `Rental-Agreement-${booking.id}.pdf`, content: ctx.pdfs.get(key) }];
};

/** Template-only email on a sample booking. */
const simple = (pid, method, make, over = {}) => async () => {
    const booking = sampleBooking(pid, method, over);
    return { mail: make(getProperty(pid), booking), attachments: [] };
};

/** Same, with the signed agreement PDF attached like the real confirmation flow. */
const withAgreement = (pid, method, make) => async (ctx) => {
    const booking = sampleBooking(pid, method);
    return { mail: make(getProperty(pid), booking), attachments: agreementFile(ctx, booking) };
};

/** Check-in / check-out / thank-you: the real stored text and real R2 attachments, same code path as the booking-page buttons. */
const stored = (pid, kind) => async (ctx) => {
    const booking = sampleBooking(pid, 'card');
    const mail = await buildGuestMessage(ctx.env, booking, kind, kind === 'checkin' ? SAMPLE_NOTE : '', { testMode: true });
    const att = await loadAttachments(ctx.env, pid, kind);
    // Thank-you with no saved Google review link: the button shows a made-up address, and the banner says so.
    const fakeLink = kind === 'thanks' && !(await getReviewUrl(ctx.env));
    return {
        mail,
        attachments: att.files,
        attached: att.sent,
        missingAttachments: att.missing,
        bannerExtra: fakeLink ? `The Google review button points to a made-up address (${TEST_FAKE_REVIEW_URL}) because your real link is not saved yet.` : ''
    };
};

export const TEST_EMAILS = [
    { id: 'confirmation-4', label: 'Booking confirmation, card (Twenty First)', build: withAgreement(4, 'card', T.guestConfirmation) },
    { id: 'confirmation-5', label: 'Booking confirmation, card (Westlight)', build: withAgreement(5, 'card', T.guestConfirmation) },
    { id: 'transfer-instructions-4', label: 'Transfer instructions', build: withAgreement(4, 'transfer', T.guestTransferInstructions) },
    { id: 'transfer-confirmed-4', label: 'Transfer confirmed', build: withAgreement(4, 'transfer', T.guestTransferConfirmed) },
    { id: 'balance-paid-4', label: 'Balance paid receipt', build: simple(4, 'card', T.guestBalancePaid, { balance_status: 'paid', paid_cents: 90720 }) },
    { id: 'balance-failed-4', label: 'Balance charge failed (fake pay link)', build: async () => ({ mail: T.guestBalanceFailed(getProperty(4), sampleBooking(4, 'card'), FAKE_PAY_LINK, 3), attachments: [] }) },
    { id: 'balance-cancelled-4', label: 'Reservation released, balance not received', build: simple(4, 'card', T.guestBalanceCancelled, { status: 'cancelled' }) },
    { id: 'transfer-balance-reminder-4', label: 'Transfer balance reminder', build: simple(4, 'transfer', T.guestTransferBalanceReminder) },
    { id: 'transfer-deposit-reminder-4', label: 'Transfer deposit reminder', build: simple(4, 'transfer', T.guestTransferDepositReminder) },
    { id: 'cancelled-refund-4', label: 'Cancelled by owner, with refund', build: async () => ({ mail: T.guestCancelledByOwner(getProperty(4), sampleBooking(4, 'card', { status: 'cancelled' }), 45360), attachments: [] }) },
    { id: 'cancelled-norefund-4', label: 'Cancelled by owner, no refund yet', build: async () => ({ mail: T.guestCancelledByOwner(getProperty(4), sampleBooking(4, 'card', { status: 'cancelled' }), 0), attachments: [] }) },
    // "Refund minus Stripe fee": paid $453.60 (first payment of the sample booking), fee 2.9% + 30c = $13.45, refund $440.15.
    { id: 'cancelled-fee-4', label: 'Cancelled by owner, refund minus Stripe fee', build: async () => ({ mail: T.guestCancelledByOwner(getProperty(4), sampleBooking(4, 'card', { status: 'cancelled' }), 44015, { feeCents: 1345 }), attachments: [] }) },
    { id: 'refunded-4', label: 'Refund issued', build: async () => ({ mail: T.guestRefunded(getProperty(4), sampleBooking(4, 'card'), 20000), attachments: [] }) },
    { id: 'deposit-hold-4', label: 'Deposit hold placed', build: simple(4, 'card', T.guestDepositHold) },
    { id: 'deposit-released-4', label: 'Deposit hold released', build: simple(4, 'card', T.guestDepositReleased) },
    { id: 'deposit-charged-4', label: 'Deposit charged', build: async () => ({ mail: T.guestDepositCharged(getProperty(4), sampleBooking(4, 'card'), 12500, 'Sample reason: test charge for the preview email only.'), attachments: [] }) },
    { id: 'pre-arrival-4', label: 'One week to go (generic)', build: simple(4, 'card', T.guestPreArrival) },
    { id: 'checkin-4', label: 'Check-in info (Twenty First)', build: stored(4, 'checkin') },
    { id: 'checkout-4', label: 'Check-out info (Twenty First)', build: stored(4, 'checkout') },
    { id: 'thanks-4', label: 'Thank-you (Twenty First)', build: stored(4, 'thanks') },
    { id: 'checkin-5', label: 'Check-in info (Westlight)', build: stored(5, 'checkin') },
    { id: 'checkout-5', label: 'Check-out info (Westlight)', build: stored(5, 'checkout') },
    { id: 'thanks-5', label: 'Thank-you (Westlight)', build: stored(5, 'thanks') },
    // Owner-facing alerts (sent to the owner anyway): subject and heading carry guest name, condo, dates and the booking id.
    { id: 'owner-new-booking-5', label: 'Owner alert: new card booking (Westlight)', build: simple(5, 'card', (p, b) => T.ownerNewBooking(p, b, FAKE_ADMIN_LINK, null)) },
    { id: 'owner-transfer-request-5', label: 'Owner alert: transfer request (Westlight)', build: simple(5, 'transfer', (p, b) => T.ownerTransferRequest(p, b, FAKE_ADMIN_LINK), { status: 'transfer_request' }) },
    { id: 'owner-transfer-paid-4', label: 'Owner note: transfer marked paid', build: simple(4, 'transfer', (p, b) => T.ownerTransferPaid(p, b, true, FAKE_ADMIN_LINK)) },
    { id: 'owner-cancelled-4', label: 'Owner note: booking cancelled, refund minus fee', build: simple(4, 'card', (p, b) => T.ownerCancelled(p, b, { refundCents: 44015, feeCents: 1345, guestEmailed: true }, FAKE_ADMIN_LINK), { status: 'cancelled' }) },
    { id: 'owner-deposit-charged-4', label: 'Owner note: deposit charged', build: simple(4, 'card', (p, b) => T.ownerDepositCharged(p, b, 12500, 'Sample reason: test charge for the preview email only.', true, FAKE_ADMIN_LINK)) },
    { id: 'owner-hold-placed-4', label: 'Owner note: deposit hold placed', build: simple(4, 'card', (p, b) => T.ownerDepositHold(p, b, 'placed', FAKE_ADMIN_LINK)) },
    { id: 'owner-hold-released-4', label: 'Owner note: deposit hold released', build: simple(4, 'card', (p, b) => T.ownerDepositHold(p, b, 'released', FAKE_ADMIN_LINK)) },
    { id: 'owner-conflict-4', label: 'Owner alert: calendar conflict (Twenty First)', build: simple(4, 'card', (p, b) => T.ownerConflict(p, b, ['2027-06-02', '2027-06-03'], FAKE_ADMIN_LINK)) }
];

/**
 * Friendly names for a subset of the list, used by the optional `only` filter on the live admin form
 * (for example only=checkin,thankyou,transfer,confirmation). Exact ids from TEST_EMAILS work too.
 */
export const TEST_GROUPS = {
    checkin: ['checkin-4', 'checkin-5'],
    checkout: ['checkout-4', 'checkout-5'],
    thankyou: ['thanks-4', 'thanks-5'],
    thanks: ['thanks-4', 'thanks-5'],
    transfer: ['transfer-instructions-4', 'transfer-confirmed-4'],
    'transfer-reminders': ['transfer-balance-reminder-4', 'transfer-deposit-reminder-4'],
    confirmation: ['confirmation-4', 'confirmation-5'],
    owner: ['owner-new-booking-5', 'owner-transfer-request-5', 'owner-conflict-4', 'owner-transfer-paid-4', 'owner-cancelled-4', 'owner-deposit-charged-4', 'owner-hold-placed-4', 'owner-hold-released-4'],
    cancel: ['cancelled-refund-4', 'cancelled-norefund-4', 'cancelled-fee-4']
};

/** Group names and ids -> unique list of known test email ids (unknown words are ignored). */
export function resolveOnly(tokens) {
    const out = [];
    for (const raw of tokens || []) {
        const t = String(raw).trim().toLowerCase();
        const ids = Object.prototype.hasOwnProperty.call(TEST_GROUPS, t) ? TEST_GROUPS[t] : TEST_EMAILS.some((e) => e.id === t) ? [t] : [];
        for (const id of ids) if (!out.includes(id)) out.push(id);
    }
    return out;
}

/**
 * Build and send the test copies, one every ~700 ms. `only` (optional array of ids) limits the run, used to retry
 * just the failed ones. Returns [{id, label, subject, status: 'sent'|'failed', error?, attached?, missingAttachments?}].
 * Writes nothing to D1 and sends to env.OWNER_EMAIL only.
 */
export async function sendTestEmails(env, { only = null, delayMs = TEST_SEND_DELAY_MS } = {}) {
    const owner = String(env.OWNER_EMAIL || '').trim();
    if (!isEmail(owner)) return [];
    const list = TEST_EMAILS.filter((e) => !only || only.includes(e.id));
    const ctx = { env, pdfs: new Map() };
    const results = [];
    for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        if (i > 0 && delayMs > 0) await sleep(delayMs);
        const row = { id: entry.id, label: entry.label, subject: '', status: 'failed' };
        try {
            const built = await entry.build(ctx);
            const mail = markAsTest(built.mail, built.bannerExtra);
            row.subject = mail.subject;
            if (built.attached && built.attached.length) row.attached = built.attached;
            if (built.missingAttachments && built.missingAttachments.length) row.missingAttachments = built.missingAttachments;
            // The recipient is always the owner: set here, nowhere else.
            const res = await sendEmail(env, { to: owner, replyTo: owner, ...mail, attachments: built.attachments });
            if (res && res.ok) row.status = 'sent';
            else row.error = res && res.skipped ? 'email not configured' : `HTTP ${(res && res.status) || '?'}${res && res.error ? `: ${String(res.error).slice(0, 160)}` : ''}`;
        } catch (e) {
            row.error = `could not build: ${String((e && e.message) || e).slice(0, 160)}`;
        }
        results.push(row);
    }
    return results;
}

/**
 * Admin entry point. `nonce` is the one-time form id: a double-click or refresh cannot send twice.
 * The nonce is remembered as one `job_runs` row (the same marker the guest-message buttons use); nothing else is stored.
 */
export async function runTestSend(env, { nonce, only = null, delayMs } = {}) {
    if (!isEmail(String(env.OWNER_EMAIL || '').trim())) return { ok: false, message: 'The owner email is not configured.' };
    if (!NONCE_RE.test(String(nonce || ''))) return { ok: false, message: 'Reload the page and try again.' };
    if (!(await claimDailyJob(env, `testemails-${nonce}`, 'owner-test'))) {
        return { ok: false, duplicate: true, message: 'These test emails were already sent. Use the button again to send a new set.' };
    }
    const ids = Array.isArray(only) ? resolveOnly(only) : null;
    const results = await sendTestEmails(env, { only: ids, delayMs });
    return { ok: true, results };
}
