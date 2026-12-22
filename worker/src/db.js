import { nowIso, safeJsonParse } from './util.js';
import { ymKey } from './code-schedule.js';

export async function getBooking(env, id) {
    return env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(id).first();
}

export async function getBookingBySession(env, sessionId) {
    return env.DB.prepare('SELECT * FROM bookings WHERE stripe_session_id = ?').bind(sessionId).first();
}

export async function logEvent(env, bookingId, type, detail) {
    const text = typeof detail === 'string' ? detail : JSON.stringify(detail || {});
    await env.DB
        .prepare('INSERT INTO events (booking_id, type, detail, created_at) VALUES (?, ?, ?, ?)')
        .bind(bookingId || null, type, text.slice(0, 2000), nowIso())
        .run();
}

export async function hasEvent(env, bookingId, type) {
    const row = await env.DB
        .prepare('SELECT 1 AS x FROM events WHERE booking_id = ? AND type = ? LIMIT 1')
        .bind(bookingId, type)
        .first();
    return !!row;
}

/** Update an arbitrary set of columns. Column names come from code, never from user input. */
export async function updateBooking(env, id, fields) {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    const sets = keys.map((k) => `${k} = ?`).join(', ');
    const values = keys.map((k) => fields[k]);
    await env.DB.prepare(`UPDATE bookings SET ${sets} WHERE id = ?`).bind(...values, id).run();
}

export function sentFlags(booking) {
    return safeJsonParse(booking.sent_flags, {});
}

export async function markSent(env, booking, flag) {
    const flags = sentFlags(booking);
    flags[flag] = nowIso();
    await updateBooking(env, booking.id, { sent_flags: JSON.stringify(flags) });
    booking.sent_flags = JSON.stringify(flags);
}

/** Bookings that block dates: confirmed, or a card checkout whose 30-minute hold is still live. */
export async function listBlockingBookings(env, propertyId, { excludeId, now } = {}) {
    const rows = await env.DB
        .prepare(
            `SELECT id, property_id, check_in, check_out, status, payment_method, hold_expires_at
             FROM bookings
             WHERE property_id = ?
               AND (status = 'confirmed' OR (status = 'pending_payment' AND hold_expires_at > ?))
               AND check_out >= date('now', '-1 day')`
        )
        .bind(propertyId, now || nowIso())
        .all();
    const list = rows.results || [];
    return excludeId ? list.filter((b) => b.id !== excludeId) : list;
}

export async function listConfirmedForIcal(env, propertyId) {
    const rows = await env.DB
        .prepare(
            `SELECT id, check_in, check_out FROM bookings
             WHERE property_id = ? AND status = 'confirmed' AND check_out >= date('now', '-7 day')
             ORDER BY check_in`
        )
        .bind(propertyId)
        .all();
    return rows.results || [];
}

// ---------------------------------------------------------------- owner-editable guest message text
export const MESSAGE_TEXT_KINDS = ['checkin', 'checkout'];
export const MESSAGE_TEXT_MAX = 8000;

/** Stored check-in / check-out text for a property. Missing table or row => empty string. */
export async function getPropertyMessages(env, propertyId) {
    const out = { checkin: '', checkout: '', updated: {} };
    try {
        const rows = (await env.DB.prepare('SELECT kind, body, updated_at FROM property_messages WHERE property_id = ?').bind(Number(propertyId)).all()).results || [];
        for (const r of rows) {
            if (MESSAGE_TEXT_KINDS.includes(r.kind)) {
                out[r.kind] = String(r.body || '');
                out.updated[r.kind] = r.updated_at || '';
            }
        }
    } catch (e) {
        console.error('property_messages unavailable', e && e.message);
    }
    return out;
}

export async function savePropertyMessage(env, propertyId, kind, body) {
    if (!MESSAGE_TEXT_KINDS.includes(kind)) throw new Error('bad message kind');
    const text = String(body || '').replace(/\r\n?/g, '\n').trim().slice(0, MESSAGE_TEXT_MAX);
    await env.DB
        .prepare('INSERT OR REPLACE INTO property_messages (property_id, kind, body, updated_at) VALUES (?, ?, ?, ?)')
        .bind(Number(propertyId), kind, text, nowIso())
        .run();
}

// ---------------------------------------------------------------- rotating access codes (D1 only, never in the repo)
/** Code placeholders per condo, in editor order. The values are typed by the owner on /admin/messages. */
export const CODE_FIELDS = {
    4: [
        { key: 'garage_code', label: 'Parking garage code', hint: 'changes quarterly', short: 'garage code', rotates: true },
        { key: 'wifi_network', label: 'Wi-Fi network name', short: 'Wi-Fi network' },
        { key: 'wifi_password', label: 'Wi-Fi password', short: 'Wi-Fi password' }
    ],
    5: [
        { key: 'fitness_code', label: 'Fitness center code', hint: 'changes monthly', short: 'fitness code', rotates: true },
        { key: 'pool_code', label: 'Pool and B lobby code', hint: 'changes monthly', short: 'pool code', rotates: true }
    ]
};
export const CODE_VALUE_MAX = 200;
export const ALL_CODE_KEYS = [...new Set(Object.values(CODE_FIELDS).flat().map((f) => f.key))];

export function codeFieldsFor(propertyId) {
    return CODE_FIELDS[Number(propertyId)] || [];
}

export function codeShortName(key) {
    for (const list of Object.values(CODE_FIELDS)) {
        const f = list.find((x) => x.key === key);
        if (f) return f.short;
    }
    return key;
}

/** { values: {key: value}, updated: {key: iso} } for one condo. Missing table or row => empty. */
export async function getPropertyCodes(env, propertyId) {
    const out = { values: {}, updated: {} };
    try {
        const rows = (await env.DB.prepare('SELECT key, value, updated_at FROM property_codes WHERE property_id = ?').bind(Number(propertyId)).all()).results || [];
        for (const r of rows) {
            out.values[r.key] = String(r.value || '');
            out.updated[r.key] = r.updated_at || '';
        }
    } catch (e) {
        console.error('property_codes unavailable', e && e.message);
    }
    return out;
}

/**
 * Monthly code schedule for one condo: { key: { 'YYYY-MM': code } } (rows with an empty code are left out).
 * Missing table => empty, so older databases keep working with the single values in property_codes.
 */
export async function getCodeSchedule(env, propertyId) {
    const out = {};
    try {
        const rows = (await env.DB.prepare('SELECT code_key, year, month, code FROM property_code_schedule WHERE property_id = ?').bind(Number(propertyId)).all()).results || [];
        for (const r of rows) {
            if (!String(r.code || '').trim()) continue;
            (out[r.code_key] = out[r.code_key] || {})[ymKey(r.year, r.month)] = String(r.code).trim();
        }
    } catch (e) {
        console.error('property_code_schedule unavailable', e && e.message);
    }
    return out;
}

/** Save the codes that changed. `input` is {key: value}; only keys that belong to this condo are accepted. */
export async function savePropertyCodes(env, propertyId, input) {
    const current = await getPropertyCodes(env, propertyId);
    for (const f of codeFieldsFor(propertyId)) {
        if (!Object.prototype.hasOwnProperty.call(input, f.key)) continue;
        const value = String(input[f.key] == null ? '' : input[f.key]).replace(/[\r\n]+/g, ' ').trim().slice(0, CODE_VALUE_MAX);
        if (value === (current.values[f.key] || '') && current.updated[f.key]) continue;
        await env.DB
            .prepare('INSERT OR REPLACE INTO property_codes (property_id, key, value, updated_at) VALUES (?, ?, ?, ?)')
            .bind(Number(propertyId), f.key, value, nowIso())
            .run();
    }
}

// ---------------------------------------------------------------- global settings (key/value in D1, never in the repo)
export const SETTING_REVIEW_URL = 'google_review_url';
export const SETTING_VALUE_MAX = 500;

/** The saved value for a key, or '' when unset (or the table does not exist yet). */
export async function getSetting(env, key) {
    try {
        const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(String(key)).first();
        return row ? String(row.value || '') : '';
    } catch (e) {
        console.error('settings unavailable', e && e.message);
        return '';
    }
}

export async function setSetting(env, key, value) {
    await env.DB
        .prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
        .bind(String(key), String(value || ''), nowIso())
        .run();
}

/** Owner's Google review link (https only), or '' when not set. */
export async function getReviewUrl(env) {
    const v = await getSetting(env, SETTING_REVIEW_URL);
    return /^https:\/\/[^/\s]/i.test(v) ? v : '';
}

/** { ok, value, message }: empty clears the link; anything else must be a plain https:// URL. */
export function validateReviewUrl(input) {
    const v = String(input == null ? '' : input).trim();
    if (!v) return { ok: true, value: '' };
    if (v.length > SETTING_VALUE_MAX) return { ok: false, message: `The link can be at most ${SETTING_VALUE_MAX} characters.` };
    if (!/^https:\/\//i.test(v)) return { ok: false, message: 'The link must start with https://' };
    if (/[\s<>"'\\\u0000-\u001f]/.test(v)) return { ok: false, message: 'The link must not contain spaces or quotes.' };
    try {
        const u = new URL(v);
        if (u.protocol !== 'https:' || !u.hostname.includes('.')) return { ok: false, message: 'That does not look like a web address.' };
    } catch {
        return { ok: false, message: 'That does not look like a web address.' };
    }
    return { ok: true, value: v };
}

// ---------------------------------------------------------------- message attachments (files in R2, rows in D1)
export const ATTACH_KINDS = ['checkin', 'checkout', 'thankyou'];

export async function listAttachments(env, propertyId, kind) {
    try {
        const sql = kind
            ? 'SELECT * FROM message_attachments WHERE property_id = ? AND kind = ? ORDER BY id'
            : 'SELECT * FROM message_attachments WHERE property_id = ? ORDER BY id';
        const stmt = env.DB.prepare(sql);
        return (await (kind ? stmt.bind(Number(propertyId), kind) : stmt.bind(Number(propertyId))).all()).results || [];
    } catch (e) {
        console.error('message_attachments unavailable', e && e.message);
        return [];
    }
}

export async function getAttachment(env, id) {
    return env.DB.prepare('SELECT * FROM message_attachments WHERE id = ?').bind(Number(id)).first();
}

export async function insertAttachment(env, row) {
    const res = await env.DB
        .prepare('INSERT INTO message_attachments (property_id, kind, filename, r2_key, size, content_type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(Number(row.property_id), row.kind, row.filename, row.r2_key, row.size, row.content_type, nowIso())
        .run();
    return res.meta && res.meta.last_row_id;
}

export async function deleteAttachmentRow(env, id) {
    await env.DB.prepare('DELETE FROM message_attachments WHERE id = ?').bind(Number(id)).run();
}

export async function claimDailyJob(env, name, day) {
    const res = await env.DB
        .prepare('INSERT OR IGNORE INTO job_runs (name, run_day, ran_at) VALUES (?, ?, ?)')
        .bind(name, day, nowIso())
        .run();
    return !!(res.meta && res.meta.changes > 0);
}
