import { base64FromBytes } from './util.js';

/**
 * Send through Resend (https://resend.com). Free tier covers this volume.
 * Never throws: callers log the result so a mail problem cannot break a booking.
 */
export async function sendEmail(env, msg) {
    if (!env.RESEND_API_KEY) {
        console.warn('RESEND_API_KEY not set; email skipped:', msg.subject);
        return { ok: false, skipped: true };
    }
    const payload = {
        from: env.FROM_EMAIL,
        to: Array.isArray(msg.to) ? msg.to : [msg.to],
        subject: msg.subject,
        html: msg.html,
        text: msg.text
    };
    if (msg.replyTo) payload.reply_to = msg.replyTo;
    if (msg.attachments && msg.attachments.length) {
        // Resend: attachments: [{ filename, content (base64 string), content_type? }]. Total email size limit is 40 MB.
        payload.attachments = msg.attachments.map((a) => {
            const out = {
                filename: a.filename,
                content: typeof a.content === 'string' ? a.content : base64FromBytes(a.content)
            };
            if (a.content_type) out.content_type = a.content_type;
            return out;
        });
    }
    try {
        const res = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        if (!res.ok) {
            const body = await res.text();
            console.error('Resend error', res.status, body.slice(0, 300));
            return { ok: false, status: res.status, error: body.slice(0, 300) };
        }
        return { ok: true };
    } catch (e) {
        console.error('Resend fetch failed', e && e.message);
        return { ok: false, error: String((e && e.message) || e) };
    }
}
