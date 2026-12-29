// Specials email list: public sign-up, one-click unsubscribe, and the owner's broadcast sender.
// Single opt-in: guests type their own address, so they are added at once and get a welcome email.
// Guests who only booked are NOT added here (marketing needs their own sign-up).
import { jsonResponse, htmlResponse, escapeHtml as h, isEmail, nowIso } from './util.js';
import { makeToken, checkToken, workerBase } from './links.js';
import { sendEmail, sendEmailBatch } from './email.js';
import { getSetting, setSetting } from './db.js';
import * as T from './templates.js';

export const SETTING_MAIL_ADDRESS = 'marketing_postal_address';
export const ADDRESS_MAX = 300;
/** Sign-ups allowed per IP per hour. */
const SIGNUPS_PER_IP_PER_HOUR = 10;
/** Emails per Resend batch call. */
const BATCH_SIZE = 100;
/** Emails per "Send" click. Resend's free plan allows about 100 a day; raise BROADCAST_MAX_PER_SEND on a paid plan. */
export const DEFAULT_MAX_PER_SEND = 100;

export function normalizeEmail(value) {
    return String(value == null ? '' : value).trim().toLowerCase();
}

function cleanSource(value) {
    const s = String(value == null ? '' : value).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 30);
    return s || 'footer';
}

export function maxPerSend(env) {
    const n = Number(env.BROADCAST_MAX_PER_SEND);
    return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 1000) : DEFAULT_MAX_PER_SEND;
}

export async function getMailAddress(env) {
    return getSetting(env, SETTING_MAIL_ADDRESS);
}

export async function saveMailAddress(env, value) {
    const v = String(value == null ? '' : value).replace(/\r\n?/g, '\n').trim();
    if (v.length > ADDRESS_MAX) return { ok: false, message: `The address can be at most ${ADDRESS_MAX} characters.` };
    await setSetting(env, SETTING_MAIL_ADDRESS, v);
    return { ok: true, value: v };
}

export async function unsubscribeLink(env, request, id) {
    const t = await makeToken(env, 'unsub', String(id));
    return `${workerBase(env, request)}/unsubscribe/${id}?t=${t}`;
}

async function readJson(request) {
    try {
        const text = await request.text();
        if (text.length > 4000) return null;
        return JSON.parse(text);
    } catch {
        return null;
    }
}

const THANKS = 'Thank you! You are on the list.';

/** POST /api/subscribe  { email, source?, website? }  (website is a hidden honeypot field). */
export async function handleSubscribe(env, request) {
    const body = await readJson(request);
    if (!body || typeof body !== 'object') return jsonResponse({ ok: false, code: 'bad_request', message: 'Please enter a valid email address.' }, 400);
    // Honeypot: real visitors never see this field. Pretend it worked and store nothing.
    if (String(body.website || '').trim() !== '') return jsonResponse({ ok: true, message: THANKS });
    const email = normalizeEmail(body.email);
    if (!isEmail(email)) return jsonResponse({ ok: false, code: 'bad_email', message: 'Please enter a valid email address.' }, 422);

    const ip = request.headers.get('CF-Connecting-IP') || '';
    if (ip) {
        const since = new Date(Date.now() - 3600 * 1000).toISOString();
        const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM subscribers WHERE client_ip = ? AND created_at > ?').bind(ip, since).first();
        if (row && row.n >= SIGNUPS_PER_IP_PER_HOUR) {
            return jsonResponse({ ok: false, code: 'rate_limited', message: 'Too many sign-ups from this connection. Please try again later.' }, 429);
        }
    }

    const source = cleanSource(body.source);
    const now = nowIso();
    const existing = await env.DB.prepare('SELECT id, status FROM subscribers WHERE email = ?').bind(email).first();
    let id;
    if (!existing) {
        const res = await env.DB
            .prepare('INSERT INTO subscribers (email, status, source, client_ip, created_at) VALUES (?, ?, ?, ?, ?)')
            .bind(email, 'active', source, ip || null, now)
            .run();
        id = res.meta && res.meta.last_row_id;
    } else if (existing.status === 'unsubscribed') {
        await env.DB
            .prepare("UPDATE subscribers SET status = 'active', unsubscribed_at = NULL, source = ?, client_ip = ?, created_at = ? WHERE id = ?")
            .bind(source, ip || null, now, existing.id)
            .run();
        id = existing.id;
    } else {
        // Already on the list: say thanks but send nothing, so nobody can use this box to mail-bomb an address.
        return jsonResponse({ ok: true, message: THANKS });
    }

    const unsub = await unsubscribeLink(env, request, id);
    const mail = T.subscriberWelcome(unsub, await getMailAddress(env));
    const sent = await sendEmail(env, { to: email, ...mail });
    if (sent.ok) await env.DB.prepare('UPDATE subscribers SET welcome_sent_at = ? WHERE id = ?').bind(nowIso(), id).run();
    return jsonResponse({ ok: true, message: THANKS });
}

function unsubPage(title, bodyHtml, status = 200) {
    return htmlResponse(
        `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${h(title)}</title></head>
<body style="margin:0;background:#f4f1ea;font-family:Arial,sans-serif;color:#1d2b2f"><div style="max-width:480px;margin:40px auto;padding:0 16px"><div style="background:#fff;border:1px solid #e3ddd0;border-radius:10px;padding:24px">
<div style="font-size:12px;letter-spacing:1.5px;text-transform:uppercase;color:#2f7f86;font-weight:bold">StayAtFlorida</div>${bodyHtml}</div></div></body></html>`,
        status
    );
}

/**
 * GET shows a confirm button (so mail scanners that prefetch links do not unsubscribe anyone);
 * POST unsubscribes. POST also serves the mail client's one-click List-Unsubscribe request.
 */
export async function handleUnsubscribe(env, request, id, token) {
    const row = await env.DB.prepare('SELECT id, status FROM subscribers WHERE id = ?').bind(Number(id)).first();
    if (!row || !(await checkToken(env, 'unsub', String(id), token))) {
        return unsubPage('Link not valid', '<h1 style="font-size:20px">This link is not valid</h1><p style="font-size:15px">Please reply to any of our emails and we will remove you by hand.</p>', 404);
    }
    if (request.method === 'POST') {
        if (row.status !== 'unsubscribed') {
            await env.DB.prepare("UPDATE subscribers SET status = 'unsubscribed', unsubscribed_at = ? WHERE id = ?").bind(nowIso(), row.id).run();
        }
        return unsubPage('Unsubscribed', '<h1 style="font-size:20px">You are unsubscribed</h1><p style="font-size:15px;line-height:1.5">You will not get any more specials emails from us. Changed your mind? You can sign up again any time at <a href="https://stayatflorida.com" style="color:#2f7f86">stayatflorida.com</a>.</p>');
    }
    if (row.status === 'unsubscribed') {
        return unsubPage('Unsubscribed', '<h1 style="font-size:20px">You are already unsubscribed</h1><p style="font-size:15px">You will not get any more specials emails from us.</p>');
    }
    return unsubPage(
        'Unsubscribe',
        `<h1 style="font-size:20px">Unsubscribe from specials?</h1><p style="font-size:15px;line-height:1.5">Press the button to stop getting specials emails from StayAtFlorida.</p>
<form method="post" action="/unsubscribe/${h(String(row.id))}?t=${h(token)}"><button style="background:#2f7f86;color:#fff;border:0;border-radius:6px;padding:12px 20px;font-size:15px;font-weight:bold;cursor:pointer">Unsubscribe me</button></form>`
    );
}

// ---------------------------------------------------------------- owner side

export async function subscriberCounts(env) {
    const row = await env.DB
        .prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN status = 'unsubscribed' THEN 1 ELSE 0 END) AS unsub FROM subscribers")
        .first();
    return { total: Number((row && row.total) || 0), active: Number((row && row.active) || 0), unsubscribed: Number((row && row.unsub) || 0) };
}

export async function listSubscribers(env, limit = 500) {
    return (await env.DB.prepare('SELECT * FROM subscribers ORDER BY id DESC LIMIT ?').bind(limit).all()).results || [];
}

function csvCell(v) {
    let s = String(v == null ? '' : v);
    // Stop spreadsheet formula injection from a hostile "email".
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function subscribersCsv(env) {
    const rows = (await env.DB.prepare('SELECT * FROM subscribers ORDER BY id').all()).results || [];
    const head = ['email', 'status', 'source', 'subscribed_at', 'unsubscribed_at', 'last_emailed_at'];
    const lines = [head.join(',')];
    for (const r of rows) {
        lines.push([r.email, r.status, r.source, r.created_at, r.unsubscribed_at, r.last_sent_at].map(csvCell).join(','));
    }
    return lines.join('\r\n') + '\r\n';
}

/** Subject and message must be filled in and sane before anything is sent. */
export function validateBroadcast(subject, body) {
    const s = String(subject == null ? '' : subject).replace(/[\r\n]+/g, ' ').trim();
    const b = String(body == null ? '' : body).replace(/\r\n?/g, '\n').trim();
    if (!s) return { ok: false, message: 'Write a subject first.' };
    if (s.length > 150) return { ok: false, message: 'The subject can be at most 150 characters.' };
    if (!b) return { ok: false, message: 'Write the message first.' };
    if (b.length > 8000) return { ok: false, message: 'The message can be at most 8000 characters.' };
    return { ok: true, subject: s, body: b };
}

/** One test copy to the owner (with a working unsubscribe-style link to the owner's own row if present, else the site). */
export async function sendBroadcastTest(env, request, subject, body) {
    const v = validateBroadcast(subject, body);
    if (!v.ok) return v;
    const address = await getMailAddress(env);
    const mail = T.specialsBroadcast(`[TEST] ${v.subject}`, v.body, `${workerBase(env, request)}/unsubscribe/0?t=test`, address);
    const res = await sendEmail(env, { to: env.OWNER_EMAIL, ...mail });
    return res.ok ? { ok: true, message: `Test sent to ${env.OWNER_EMAIL}. The unsubscribe link in a test does nothing.` } : { ok: false, message: 'The test email could not be sent. Check the Resend key.' };
}

/**
 * Send to active subscribers who have not yet had this campaign, up to the per-click limit.
 * `campaign` is an id the form carries, so pressing Send again continues where it stopped and nobody gets it twice.
 * Refuses until the postal address is saved (CAN-SPAM).
 */
export async function sendBroadcast(env, request, { subject, body, campaign }) {
    const v = validateBroadcast(subject, body);
    if (!v.ok) return v;
    const camp = String(campaign || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
    if (!camp) return { ok: false, message: 'Missing campaign id. Reload the page and try again.' };
    const address = await getMailAddress(env);
    if (!address) return { ok: false, message: 'Save your mailing address first (it is required in every marketing email by law).' };

    const limit = maxPerSend(env);
    const pending = (
        await env.DB
            .prepare("SELECT id, email FROM subscribers WHERE status = 'active' AND (last_campaign IS NULL OR last_campaign != ?) ORDER BY id LIMIT ?")
            .bind(camp, limit)
            .all()
    ).results || [];
    if (!pending.length) {
        const left = await countRemaining(env, camp);
        return { ok: true, sent: 0, remaining: left, message: left ? 'Nothing to send right now.' : 'Everyone on the list already has this email.' };
    }

    let sent = 0;
    for (let i = 0; i < pending.length; i += BATCH_SIZE) {
        const chunk = pending.slice(i, i + BATCH_SIZE);
        const messages = [];
        for (const r of chunk) {
            const unsub = await unsubscribeLink(env, request, r.id);
            messages.push({ to: r.email, ...T.specialsBroadcast(v.subject, v.body, unsub, address) });
        }
        const res = await sendEmailBatch(env, messages);
        if (!res.ok) {
            const left = await countRemaining(env, camp);
            return {
                ok: false,
                sent,
                remaining: left,
                message: `Sending stopped after ${sent} email${sent === 1 ? '' : 's'}: ${res.error || 'the email service said no'}. Nothing was sent twice; press Send again to retry the rest.`
            };
        }
        const ids = chunk.map((r) => r.id);
        await env.DB
            .prepare(`UPDATE subscribers SET last_campaign = ?, last_sent_at = ? WHERE id IN (${ids.map(() => '?').join(',')})`)
            .bind(camp, nowIso(), ...ids)
            .run();
        sent += chunk.length;
    }
    const remaining = await countRemaining(env, camp);
    return {
        ok: true,
        sent,
        remaining,
        message: remaining
            ? `Sent to ${sent}. ${remaining} more still to go: press Send again to continue (your email plan limits how many go out per send/day).`
            : `Sent to ${sent} subscriber${sent === 1 ? '' : 's'}. That is everyone on the list.`
    };
}

async function countRemaining(env, camp) {
    const row = await env.DB
        .prepare("SELECT COUNT(*) AS n FROM subscribers WHERE status = 'active' AND (last_campaign IS NULL OR last_campaign != ?)")
        .bind(camp)
        .first();
    return Number((row && row.n) || 0);
}
