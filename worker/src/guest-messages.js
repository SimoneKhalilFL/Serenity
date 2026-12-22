// Owner-triggered (admin buttons) and automatic (cron) guest messages: check-in info, check-out info, thank-you.
import { getProperty } from './properties.js';
import { getPropertyMessages, getPropertyCodes, getCodeSchedule, listAttachments, logEvent, markSent, sentFlags, claimDailyJob, codeShortName, getReviewUrl } from './db.js';
import { sendEmail } from './email.js';
import * as T from './templates.js';
import { safeJsonParse, base64FromBytes } from './util.js';
import { resolveBookingCodes } from './code-schedule.js';

/** kind -> the cron flag that keeps the automatic email from sending the same message again. */
export const MESSAGE_KINDS = {
    checkin: { flag: 'pre_arrival', label: 'Check-in info', short: 'In' },
    checkout: { flag: 'checkout_reminder', label: 'Check-out info', short: 'Out' },
    thanks: { flag: 'review_request', label: 'Thank-you', short: 'Thanks' }
};

export const MESSAGE_ORDER = ['checkin', 'checkout', 'thanks'];

/** Shown in place of an empty code placeholder in owner TEST copies only. */
export const TEST_EMPTY_CODE_TEXT = '[CODE NOT SET YET]';

/** Placeholder link used ONLY in owner test copies while no real Google review link is saved. Never sent to a guest. */
export const TEST_FAKE_REVIEW_URL = 'https://example.com/your-google-review-link';

/** Message kind -> kind name used in `message_attachments`. */
export const ATTACH_KIND = { checkin: 'checkin', checkout: 'checkout', thanks: 'thankyou' };

const NONCE_RE = /^[A-Za-z0-9-]{8,64}$/;

export function canSendMessages(booking) {
    return booking.status === 'confirmed';
}

export function cannotSendReason(booking) {
    if (canSendMessages(booking)) return '';
    return `Only confirmed bookings can be messaged (this one is "${booking.status}").`;
}

/** Everything needed to turn code placeholders into text for a stay: saved text, single values, monthly schedule. */
export async function loadCodeContext(env, propertyId) {
    return {
        stored: await getPropertyMessages(env, propertyId),
        codes: await getPropertyCodes(env, propertyId),
        schedule: await getCodeSchedule(env, propertyId)
    };
}

/**
 * Code text for one stay, from a context loaded by loadCodeContext: { values: {key: text}, missing: [keys] }.
 * A key with schedule rows uses the CHECK-IN month's row and shows "(changes to X on <month> 1)" when a later
 * month of the stay has a different code. No row => the single value in property_codes. Neither => missing.
 */
export function resolveCodesFor(ctx, booking) {
    return resolveBookingCodes(ctx.codes.values, ctx.schedule, booking);
}

/**
 * Code placeholders the stored text of this kind uses that have no usable value. Thank-you has no stored text.
 * With `booking` the check is for that stay (monthly schedule, then the single value); without it only the single value counts.
 */
export async function missingCodes(env, propertyId, kind, { stored, codes, schedule, booking } = {}) {
    if (kind !== 'checkin' && kind !== 'checkout') return [];
    const ctx = {
        stored: stored || (await getPropertyMessages(env, propertyId)),
        codes: codes || (await getPropertyCodes(env, propertyId)),
        schedule: schedule || (booking ? await getCodeSchedule(env, propertyId) : {})
    };
    const used = T.codeKeysUsed(ctx.stored[kind]);
    if (!booking) return used.filter((k) => !String(ctx.codes.values[k] || '').trim());
    const missing = resolveCodesFor(ctx, booking).missing;
    return used.filter((k) => missing.includes(k) || !(k in ctx.codes.values || k in ctx.schedule));
}

/** "Add the pool code in Messages first." */
export function missingCodesMessage(keys) {
    const names = keys.map(codeShortName);
    const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
    return `Add the ${list} in Messages first.`;
}

/** Build the email for one kind. Stored text is read from D1; empty text falls back to the generic template. */
export async function buildGuestMessage(env, booking, kind, personalNote, { testMode = false } = {}) {
    const property = getProperty(booking.property_id);
    if (kind === 'thanks') {
        // Real sends only ever use the owner's saved link. The made-up link is for owner TEST copies and only while none is saved.
        const saved = await getReviewUrl(env);
        return T.guestThankYou(property, booking, saved || (testMode ? TEST_FAKE_REVIEW_URL : ''));
    }
    const ctx = await loadCodeContext(env, booking.property_id);
    const stored = ctx.stored;
    const codes = { ...resolveCodesFor(ctx, booking).values };
    if (testMode) {
        // TEST COPIES ONLY (owner's own inbox): an empty code shows a visible marker so the email can be previewed.
        // Real sends never come here with testMode; they refuse while a code is empty (see sendGuestMessage).
        for (const k of T.codeKeysUsed(stored[kind])) if (!String(codes[k] || '').trim()) codes[k] = TEST_EMPTY_CODE_TEXT;
    }
    if (kind === 'checkin') return T.guestCheckinInfo(property, booking, stored.checkin, personalNote, codes);
    return T.guestCheckoutInfo(property, booking, stored.checkout, codes);
}

/**
 * Fetch the files attached to this message kind from R2. A file that cannot be read is skipped and reported:
 * the email still goes out. Returns { files: [{filename, content (base64), content_type}], sent: [names], missing: [names] }.
 */
export async function loadAttachments(env, propertyId, kind) {
    const rows = await listAttachments(env, propertyId, ATTACH_KIND[kind]);
    const out = { files: [], sent: [], missing: [] };
    for (const row of rows) {
        let bytes = null;
        try {
            const obj = env.AGREEMENTS ? await env.AGREEMENTS.get(row.r2_key) : null;
            if (obj) bytes = new Uint8Array(await obj.arrayBuffer());
        } catch (e) {
            console.error('attachment fetch failed', row.filename, e && e.message);
        }
        if (!bytes) {
            out.missing.push(row.filename);
            continue;
        }
        out.files.push({ filename: row.filename, content: base64FromBytes(bytes), content_type: row.content_type || undefined });
        out.sent.push(row.filename);
    }
    return out;
}

/**
 * Send one message to the guest (reply-to the owner). On success: logs a `guest_msg` event and sets the cron flag.
 * `nonce` (admin forms) makes a double-click or refresh send once. Resending later with a new nonce is allowed.
 * The personal note (door code) is emailed but never written to the events log.
 * Refuses (sends nothing, marks nothing) while the text uses a code placeholder whose value is empty.
 * The kind's attachments are included; one that cannot be read from R2 is logged and the email still goes out.
 */
export async function sendGuestMessage(env, booking, kind, { personalNote = '', nonce = null, by = 'owner' } = {}) {
    if (!MESSAGE_KINDS[kind]) return { ok: false, message: 'Unknown message.' };
    if (!canSendMessages(booking)) return { ok: false, message: cannotSendReason(booking) };

    const missing = await missingCodes(env, booking.property_id, kind, { booking });
    if (missing.length) return { ok: false, missingCodes: missing, message: missingCodesMessage(missing) };

    let claimName = null;
    if (nonce !== null) {
        if (!NONCE_RE.test(String(nonce))) return { ok: false, message: 'Reload the page and try again.' };
        // Atomic claim (primary key on job_runs): two submits of the same form cannot both pass.
        claimName = `guestmsg-${nonce}`;
        if (!(await claimDailyJob(env, claimName, booking.id))) {
            return { ok: false, duplicate: true, message: 'That message was already sent. Use the button again to send it a second time.' };
        }
    }

    const mail = await buildGuestMessage(env, booking, kind, personalNote);
    const att = await loadAttachments(env, booking.property_id, kind);
    for (const name of att.missing) {
        console.warn(`attachment missing: ${name}`);
        await logEvent(env, booking.id, 'guest_msg_attachment_missing', { kind, filename: name });
    }
    const res = await sendEmail(env, { to: booking.guest_email, replyTo: env.OWNER_EMAIL, ...mail, attachments: att.files });
    const label = MESSAGE_KINDS[kind].label.toLowerCase();
    if (!(res && res.ok)) {
        if (claimName) await env.DB.prepare('DELETE FROM job_runs WHERE name = ? AND run_day = ?').bind(claimName, booking.id).run();
        await logEvent(env, booking.id, 'guest_msg_failed', { kind, by });
        return { ok: false, message: `The ${label} email could not be sent. Nothing was marked as sent. Try again in a moment.` };
    }
    await logEvent(env, booking.id, 'guest_msg', { kind, by, ...(att.sent.length ? { attachments: att.sent.length } : {}) });
    await markSent(env, booking, MESSAGE_KINDS[kind].flag);
    let message = `Sent ${label} to ${booking.guest_email}.`;
    if (att.sent.length) message += ` Attached: ${att.sent.join(', ')}.`;
    if (att.missing.length) message += ` ${att.missing.map((n) => `Attachment missing: ${n}`).join('. ')} (sent without it).`;
    return { ok: true, message, attached: att.sent, attachmentsMissing: att.missing };
}

/** Latest sent time per kind (ISO string or null) for one booking. */
export async function messageStatus(env, booking) {
    const rows = (await env.DB.prepare("SELECT detail, created_at FROM events WHERE booking_id = ? AND type = 'guest_msg' ORDER BY id").bind(booking.id).all()).results || [];
    return statusFrom(booking, rows);
}

/** Same for many bookings with one query: Map<bookingId, status>. */
export async function messageStatusMap(env, bookings) {
    const rows = (await env.DB.prepare("SELECT booking_id, detail, created_at FROM events WHERE type = 'guest_msg' ORDER BY id").all()).results || [];
    const byBooking = new Map();
    for (const r of rows) {
        if (!byBooking.has(r.booking_id)) byBooking.set(r.booking_id, []);
        byBooking.get(r.booking_id).push(r);
    }
    const out = new Map();
    for (const b of bookings) out.set(b.id, statusFrom(b, byBooking.get(b.id) || []));
    return out;
}

function statusFrom(booking, eventRows) {
    const status = { checkin: null, checkout: null, thanks: null };
    for (const r of eventRows) {
        const kind = (safeJsonParse(r.detail, {}) || {}).kind;
        if (kind in status) status[kind] = r.created_at;
    }
    // Messages the cron sent before the events existed only left a flag. pre_arrival is the generic
    // one-week reminder, not the check-in info, so it is not counted.
    const flags = sentFlags(booking);
    if (!status.checkout && flags.checkout_reminder) status.checkout = flags.checkout_reminder;
    if (!status.thanks && flags.review_request) status.thanks = flags.review_request;
    return status;
}
