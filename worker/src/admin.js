import { getBooking, updateBooking, logEvent, getPropertyMessages, savePropertyMessage, MESSAGE_TEXT_MAX, getPropertyCodes, getCodeSchedule, savePropertyCodes, codeFieldsFor, CODE_VALUE_MAX, listAttachments, getReviewUrl, setSetting, validateReviewUrl, SETTING_REVIEW_URL } from './db.js';
import { getProperty, bookableIds } from './properties.js';
import { checkToken, makeToken, icalLink, adminLink } from './links.js';
import { cancelPaymentIntent, capturePaymentIntent } from './stripe.js';
import { sendEmail } from './email.js';
import { confirmTransferPaid, cancelBookingByOwner, sendConfirmationEmails, notifyBalancePaid, refundCapacity, issueRefund, issueNetRefund, planNetRefund, netRefundWords } from './service.js';
import { MESSAGE_KINDS, MESSAGE_ORDER, ATTACH_KIND, canSendMessages, cannotSendReason, sendGuestMessage, messageStatus, messageStatusMap, missingCodes, missingCodesMessage, loadCodeContext } from './guest-messages.js';
import { MONTH_SHORT, ymKey, describeMonths, monthsWithoutCode } from './code-schedule.js';
import { addAttachment, removeAttachment, fmtSize, KIND_LABELS, MAX_UPLOAD_BODY, MAX_FILE_BYTES, MAX_FILES_PER_KIND, MAX_TOTAL_BYTES, ALLOWED_EXTENSIONS } from './attachments.js';
import { runTestSend, TEST_EMAILS } from './test-emails.js';
import { subscriberCounts, listSubscribers, subscribersCsv, getMailAddress, saveMailAddress, sendBroadcast, sendBroadcastTest, maxPerSend, ADDRESS_MAX } from './subscribers.js';
import * as T from './templates.js';
import { htmlResponse, escapeHtml as h, fmtMoney, fmtDateLong, safeJsonParse, nowIso, pricing, todayCentral } from './util.js';

function page(title, body) {
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${h(title)}</title>
<style>body{font-family:Arial,sans-serif;background:#f4f1ea;color:#1d2b2f;margin:0}main{max-width:680px;margin:0 auto;padding:20px}
.card{background:#fff;border:1px solid #e3ddd0;border-radius:10px;padding:20px;margin-bottom:16px}h1{font-size:20px;margin:0 0 12px}h2{font-size:16px;margin:0 0 10px}
table{border-collapse:collapse;width:100%}td{padding:5px 8px 5px 0;font-size:14px;vertical-align:top}td:first-child{color:#6b7478;white-space:nowrap}
button{background:#2f7f86;color:#fff;border:0;border-radius:6px;padding:10px 16px;font-size:14px;font-weight:bold;cursor:pointer}button.danger{background:#a33}button.small{padding:3px 8px;font-size:12px}button:disabled{background:#aab;cursor:not-allowed}
textarea{padding:8px;border:1px solid #bbb;border-radius:6px;font-size:14px;width:100%;box-sizing:border-box;margin:4px 0 8px;font-family:inherit}
input[type=text],input[type=number]{padding:8px;border:1px solid #bbb;border-radius:6px;font-size:14px;width:100%;box-sizing:border-box;margin:4px 0 8px}
.msg{padding:12px;border-radius:8px;margin-bottom:16px;font-size:14px}.ok{background:#e4f3e8}.bad{background:#fbe4e4}.warn{background:#fff6dc;border:1px solid #e0a800;border-radius:6px;padding:8px 10px;font-size:13px;margin:6px 0}small{color:#6b7478}hr.sep{border:0;border-top:1px solid #e3ddd0;margin:14px 0}</style></head><body><main>${body}</main></body></html>`;
}

function statusLabel(b) {
    const map = {
        pending_payment: 'Card checkout in progress',
        transfer_request: 'Transfer request (dates NOT blocked yet)',
        confirmed: 'Confirmed (dates blocked)',
        cancelled: 'Cancelled',
        expired: 'Expired',
        failed: 'Failed'
    };
    return map[b.status] || b.status;
}

/** Cancellations 60 or more days before check-in get a refund under the posted policy (config.js SITE_CONTACT.cancellationNote). */
const FULL_REFUND_DAYS = 60;

/** `net` is planNetRefund() for this booking (or null): the "refund minus Stripe fee" numbers shown on the cancel and refund cards. */
function forms(b, token, net) {
    const hidden = `<input type="hidden" name="t" value="${h(token)}">`;
    const out = [];
    const isTransfer = b.payment_method === 'transfer';
    if (isTransfer && ['transfer_request', 'expired'].includes(b.status)) {
        out.push(`<div class="card"><h2>Payment received?</h2><p style="font-size:14px">Send the guest's money to your Zelle / Venmo / Cash App first. When it has arrived, click below. The dates are re-checked on Airbnb, VRBO and Booking.com, blocked, and the guest is emailed their confirmation.</p>
<form method="post">${hidden}<input type="hidden" name="action" value="mark_paid"><button>Mark ${fmtMoney(b.pay_now_cents)} as paid</button></form></div>`);
    }
    if (isTransfer && b.status === 'confirmed' && b.balance_status === 'manual') {
        out.push(`<div class="card"><h2>Balance</h2><p style="font-size:14px">${fmtMoney(b.balance_cents)} due ${b.balance_due_date ? fmtDateLong(b.balance_due_date) : ''}.</p>
<form method="post">${hidden}<input type="hidden" name="action" value="mark_balance_paid"><button>Mark balance paid</button></form></div>`);
    }
    if (b.payment_method === 'card' && b.deposit_hold_status === 'held') {
        out.push(`<div class="card"><h2>Damage deposit hold: ${fmtMoney(b.security_deposit_cents)}</h2>
<form method="post" onsubmit="return confirm('Charge the guest card for damage?')">${hidden}<input type="hidden" name="action" value="capture_deposit">
<label>Amount to charge ($, up to ${(b.security_deposit_cents / 100).toFixed(2)})<input type="number" name="amount" step="0.01" min="1" max="${(b.security_deposit_cents / 100).toFixed(2)}" required></label>
<label>Reason (sent to the guest)<input type="text" name="reason" required maxlength="300"></label><button class="danger">Charge for damage</button></form>
<form method="post" style="margin-top:10px" onsubmit="return confirm('Release the hold now?')">${hidden}<input type="hidden" name="action" value="release_deposit"><button>Release hold now</button></form></div>`);
    }
    if (b.status === 'confirmed') {
        out.push(`<div class="card"><h2>Resend</h2><form method="post">${hidden}<input type="hidden" name="action" value="resend"><button>Resend guest confirmation</button></form></div>`);
    }
    const cap = refundCapacity(b);
    const nonce = crypto.randomUUID();
    if (['confirmed', 'transfer_request', 'pending_payment'].includes(b.status)) {
        let refundChoice = '';
        if (cap.total > 0) {
            // Inside the normal policy (60+ days before check-in) the default is "refund minus the Stripe fee", the way the guest was told.
            // Inside 60 days nothing is owed by policy, so the default is no refund; Full refund is for cancellations that are on your side.
            const netOk = !!(net && net.ok && net.refundCents > 0);
            const daysOut = pricing.diffDays(todayCentral(), b.check_in);
            const defaultMode = netOk && daysOut >= FULL_REFUND_DAYS ? 'net' : 'none';
            const netWords = netOk ? `Will refund ${fmtMoney(net.refundCents)} (${netRefundWords(net.paidCents, net.feeCents)})` : '';
            const netLabel = netOk
                ? `Refund minus Stripe fee: <strong>${h(netWords)}</strong>`
                : `Refund minus Stripe fee: not available (${h(net && net.message ? net.message : 'the fee could not be read')})`;
            const say = (text) => ` data-say="${h(text)}"`;
            refundChoice = `<p style="font-size:14px;margin:8px 0"><small>Stripe keeps its card fee when a payment is refunded, and the guest was told it is deducted from their refund.${daysOut >= FULL_REFUND_DAYS ? '' : ' This cancellation is inside the no-refund window.'}</small></p>
<p style="font-size:14px;margin:8px 0"><label><input type="radio" name="refund" value="net"${netOk ? '' : ' disabled'}${defaultMode === 'net' ? ' checked' : ''}${netOk ? say(netWords + ' to the guest card now.') : ''}> ${netLabel}</label><br>
<label><input type="radio" name="refund" value="full"${say(`FULL refund of ${fmtMoney(cap.total)} to the guest card now (you pay the Stripe fee).`)}> Full refund: ${fmtMoney(cap.total)} to the guest's card now <small>(use when the cancellation is on your side, for example a date conflict)</small></label><br>
<label><input type="radio" name="refund" value="none"${defaultMode === 'none' ? ' checked' : ''}${say('No refund now.')}> No refund (decide later)</label></p>`;
        } else if (b.paid_cents > 0 && isTransfer) {
            refundChoice = `<p style="font-size:14px;margin:8px 0"><strong>${fmtMoney(b.paid_cents)}</strong> was paid by transfer. If you owe a refund, send it back yourself by Zelle, Venmo or Cash App.</p>`;
        }
        // The confirm box repeats the numbers of the refund choice that is selected ("\n" below is typed into the HTML attribute as a JS escape).
        const confirmJs = "var r=this.querySelector('input[name=refund]:checked');return confirm('Cancel this booking?'+(r&&r.getAttribute('data-say')?'\\n\\n'+r.getAttribute('data-say'):''))";
        out.push(`<div class="card"><h2>Cancel</h2><p style="font-size:14px">Frees the dates on the direct calendar feed. Remember to unblock the dates on Airbnb, VRBO and Booking.com if you blocked them there.</p>
<form method="post" onsubmit="${h(confirmJs)}">${hidden}<input type="hidden" name="action" value="cancel"><input type="hidden" name="nonce" value="${nonce}">
${refundChoice}
<p style="font-size:14px;margin:8px 0 12px"><label><input type="checkbox" name="notify" value="1" checked> Email the guest that it was cancelled</label></p>
<button class="danger">Cancel booking</button></form></div>`);
    }
    if (cap.total > 0 && ['confirmed', 'cancelled'].includes(b.status)) {
        const netHint = net && net.ok ? ` Refund minus the Stripe fee would be ${fmtMoney(net.refundCents)} (${netRefundWords(net.paidCents, net.feeCents)}): type that amount to deduct the fee.` : '';
        out.push(`<div class="card"><h2>Refund to card</h2><p style="font-size:14px">Refunded so far: ${fmtMoney(b.refunded_cents || 0)}. You can still refund up to ${fmtMoney(cap.total)}. The money goes back to the card the guest paid with.${h(netHint)}</p>
<form method="post" onsubmit="return confirm('Refund this amount to the guest card?')">${hidden}<input type="hidden" name="action" value="refund"><input type="hidden" name="nonce" value="${crypto.randomUUID()}">
<label>Amount ($)<input type="number" name="amount" step="0.01" min="0.01" max="${(cap.total / 100).toFixed(2)}" value="${(cap.total / 100).toFixed(2)}" required></label>
<p style="font-size:14px;margin:8px 0 12px"><label><input type="checkbox" name="notify" value="1" checked> Email the guest about the refund</label></p>
<button class="danger">Refund</button></form></div>`);
    }
    return out.join('');
}

const MESSAGE_NAMES = { checkin: 'check-in info', checkout: 'check-out info', thanks: 'thank-you' };
const MESSAGE_HELP = {
    checkin: 'Arrival steps, address, Wi-Fi, access. Uses the text saved for this condo.',
    checkout: 'Departure steps. Uses the text saved for this condo.',
    thanks: 'Thanks, a Google review button (when the link is saved on the Messages page), and an invitation to book direct.'
};

const REVIEW_NOT_SET = 'Google review link not set';

/** { checkin: [keys], checkout: [keys], thanks: [] }: code placeholders the saved text uses that have no code for THIS stay. `ctx` = loadCodeContext (reused across rows). */
async function missingByKind(env, booking, ctx) {
    ctx = ctx || (await loadCodeContext(env, booking.property_id));
    return {
        checkin: await missingCodes(env, booking.property_id, 'checkin', { ...ctx, booking }),
        checkout: await missingCodes(env, booking.property_id, 'checkout', { ...ctx, booking }),
        thanks: []
    };
}

function sentLabel(iso) {
    return iso ? `Sent ${h(iso.slice(0, 16).replace('T', ' '))} UTC` : 'Not sent yet';
}

/** "Guest messages" card: three sends, each with its own one-time nonce so a double-click sends once. */
function messagesCard(b, token, status, configured, missing, attached, reviewSet) {
    const hidden = `<input type="hidden" name="t" value="${h(token)}">`;
    const allowed = canSendMessages(b);
    const blocks = MESSAGE_ORDER.map((kind) => {
        const sentAt = status[kind];
        const needs = missing[kind] || [];
        const canClick = allowed && !needs.length;
        const files = attached[kind] || [];
        const attachLine = files.length
            ? `<small>Attached when sent: ${files.map((f) => h(f.filename)).join(', ')}</small>`
            : '<small>No files attached</small>';
        const codeWarn = needs.length ? `<div class="warn">Cannot be sent yet. ${h(missingCodesMessage(needs))} (Messages page, linked from the setup page.)</div>` : '';
        const name = MESSAGE_NAMES[kind];
        const label = sentAt ? `Send ${name} again` : `Send ${name}`;
        const confirmText = sentAt ? `Send the ${name} to the guest AGAIN?` : `Send the ${name} to the guest now?`;
        const note =
            kind === 'checkin'
                ? `<label style="font-size:14px">Door code or personal note (optional, shown in a highlighted box)<textarea name="note" rows="3" maxlength="1000" ${allowed ? '' : 'disabled'}></textarea></label>`
                : '';
        const warn = (kind === 'checkin' || kind === 'checkout') && !configured[kind]
            ? `<div class="warn">No ${name} text is saved for this condo yet, so the guest would get the short generic email. Add it on the Messages page (linked from the setup page).</div>`
            : kind === 'thanks' && !reviewSet
                ? `<div class="warn"><strong>${REVIEW_NOT_SET}.</strong> The thank-you email goes without the review button until you save it on the Messages page (linked from the setup page).</div>`
                : '';
        return `<div><strong>${h(MESSAGE_KINDS[kind].label)}</strong> <small>${sentLabel(sentAt)}</small><br><small>${h(MESSAGE_HELP[kind])}</small><br>${attachLine}${warn}${codeWarn}
<form method="post" style="margin-top:6px" onsubmit="return confirm('${confirmText}')">${hidden}<input type="hidden" name="action" value="send_msg"><input type="hidden" name="kind" value="${kind}"><input type="hidden" name="nonce" value="${crypto.randomUUID()}">
${note}<button ${canClick ? '' : 'disabled'}>${h(label)}</button></form></div>`;
    });
    const reason = allowed ? '' : `<p class="warn">${h(cannotSendReason(b))}</p>`;
    return `<div class="card"><h2>Guest messages</h2><p style="font-size:14px;margin:0 0 8px">Email goes to ${h(b.guest_email)} and replies come to you. Sending here also stops the automatic version of the same email.</p>${reason}
${blocks.join('<hr class="sep">')}</div>`;
}

async function render(env, b, token, message, ok) {
    const property = getProperty(b.property_id);
    const status = await messageStatus(env, b);
    const stored = await getPropertyMessages(env, b.property_id);
    const configured = { checkin: !!stored.checkin.trim(), checkout: !!stored.checkout.trim() };
    const missing = await missingByKind(env, b);
    const reviewSet = !!(await getReviewUrl(env));
    const attached = {};
    const attachRows = await listAttachments(env, b.property_id);
    for (const kind of MESSAGE_ORDER) attached[kind] = attachRows.filter((r) => r.kind === ATTACH_KIND[kind]);
    const price = safeJsonParse(b.price_json, {});
    const agreement = safeJsonParse(b.agreement_json, {});
    // Stripe fee numbers for "Refund minus Stripe fee" (only card bookings that still have refundable money; read-only Stripe calls).
    let net = null;
    if (refundCapacity(b).total > 0 && ['confirmed', 'cancelled', 'transfer_request', 'pending_payment'].includes(b.status)) {
        try {
            net = await planNetRefund(env, b);
        } catch (e) {
            net = { ok: false, message: 'Stripe could not be reached' };
        }
    }
    const events = (await env.DB.prepare('SELECT type, detail, created_at FROM events WHERE booking_id = ? ORDER BY id DESC LIMIT 15').bind(b.id).all()).results || [];
    const stripeBase = String(env.STRIPE_SECRET_KEY || '').startsWith('sk_test') ? 'https://dashboard.stripe.com/test' : 'https://dashboard.stripe.com';
    const rowsHtml = [
        ['Booking', `<strong>${h(b.id)}</strong>`],
        ['Status', h(statusLabel(b))],
        ['Condo', h(property.title)],
        ['Dates', `${fmtDateLong(b.check_in)} to ${fmtDateLong(b.check_out)} (${b.nights} nights)`],
        ['Guests', String(b.guests)],
        ['Guest', `${h(b.guest_name)}<br>${h(b.guest_phone)}<br>${h(b.guest_email)}`],
        ['Payment', b.payment_method === 'card' ? 'Card' : 'Zelle / Venmo / Cash App'],
        ['Total', `${fmtMoney(b.total_cents)} (tax ${fmtMoney(price.taxCents || 0)})`],
        ['Paid so far', fmtMoney(b.paid_cents)],
        b.refunded_cents > 0 ? ['Refunded', fmtMoney(b.refunded_cents)] : null,
        ['Balance', b.balance_cents > 0 ? `${fmtMoney(b.balance_cents)} due ${b.balance_due_date || ''} (${h(b.balance_status)})` : 'none'],
        [
            'Damage deposit',
            b.payment_method === 'transfer' && b.security_deposit_cents > 0
                ? `${fmtMoney(b.security_deposit_cents)}: guest sends it by Zelle / Venmo / Cash App by ${fmtDateLong(T.transferDepositDueDate(b))} (2 days before check-in). You send it back 2 days after check-out if there is no damage. Not part of the total. <small>(${h(b.deposit_hold_status)})</small>`
                : `${fmtMoney(b.security_deposit_cents)} (${h(b.deposit_hold_status)})`
        ],
        ['Agreement', `signed "${h(agreement.typedName || '')}" ${h(agreement.acceptedAt || '')}; 25 or older: ${agreement.over25 ? 'yes' : 'no'}`],
        b.stripe_payment_intent_id ? ['Stripe', `<a href="${stripeBase}/payments/${h(b.stripe_payment_intent_id)}">Open payment</a>`] : null
    ]
        .filter(Boolean)
        .map(([k, v]) => `<tr><td>${h(k)}</td><td>${v}</td></tr>`)
        .join('');
    const eventHtml = events.map((e) => `<tr><td>${h(e.created_at.slice(0, 16).replace('T', ' '))}</td><td>${h(e.type)} <small>${h(String(e.detail || '').slice(0, 120))}</small></td></tr>`).join('');
    const body = `${message ? `<div class="msg ${ok ? 'ok' : 'bad'}">${h(message)}</div>` : ''}
<div class="card"><h1>Booking ${h(b.id)}</h1><table>${rowsHtml}</table></div>
${messagesCard(b, token, status, configured, missing, attached, reviewSet)}
${forms(b, token, net)}
<div class="card"><h2>Recent activity</h2><table>${eventHtml || '<tr><td>None</td></tr>'}</table></div>`;
    return htmlResponse(page(`Booking ${b.id}`, body));
}

/** One-time setup page: shows the secret iCal feed URLs to paste into Airbnb / VRBO / Booking.com. */
async function handleSetup(env, request, url) {
    const key = url.searchParams.get('k') || '';
    if (!env.ADMIN_SETUP_KEY || !(await timingEqualAsync(env.ADMIN_SETUP_KEY, key))) {
        return htmlResponse(page('Not valid', '<div class="card">This link is not valid.</div>'), 403);
    }
    const items = [];
    for (const id of bookableIds()) {
        items.push(`<tr><td>${h(getProperty(id).title)}</td><td style="word-break:break-all"><code>${h(await icalLink(env, request, id))}</code></td></tr>`);
    }
    const body = `<div class="card"><p style="margin:0;font-size:14px"><a href="/admin/bookings?k=${encodeURIComponent(key)}">View all bookings</a> &nbsp;|&nbsp; <a href="/admin/messages?k=${encodeURIComponent(key)}">Edit guest messages (check-in / check-out text)</a> &nbsp;|&nbsp; <a href="/admin/subscribers?k=${encodeURIComponent(key)}">Specials email list</a></p></div>
<div class="card"><h1>Direct-booking calendar feeds</h1>
<p style="font-size:14px">Paste each URL once into that condo's calendar import on Airbnb, VRBO and Booking.com ("Import calendar"). These feeds contain only bookings made on your own site. Keep them private.</p>
<table>${items.join('')}</table></div>
<div class="card"><h2>Checks</h2><table>
<tr><td>Stripe key</td><td>${env.STRIPE_SECRET_KEY ? (String(env.STRIPE_SECRET_KEY).startsWith('sk_live') ? 'LIVE mode' : 'TEST mode') : 'missing'}</td></tr>
<tr><td>Stripe webhook secret</td><td>${env.STRIPE_WEBHOOK_SECRET ? 'set' : 'missing'}</td></tr>
<tr><td>Email (Resend)</td><td>${env.RESEND_API_KEY ? 'set' : 'missing'}</td></tr>
<tr><td>Link secret</td><td>${env.LINK_SECRET ? 'set' : 'missing'}</td></tr>
<tr><td>OTA calendar feeds</td><td>${env.CALENDAR_FEEDS_JSON ? 'set (live)' : 'not set (using site data file, up to 30 min old)'}</td></tr>
<tr><td>Worker URL var</td><td>${env.WORKER_URL ? h(env.WORKER_URL) : 'missing (email links need it)'}</td></tr>
<tr><td>Agreement storage (R2)</td><td>${env.AGREEMENTS ? 'bound' : 'missing'}</td></tr>
</table></div>`;
    return htmlResponse(page('Setup', body));
}

/** Messages column: sent date (or dash) per message, plus a small quick-send button for confirmed bookings. */
function listMessagesCell(b, token, status, missing) {
    const allowed = canSendMessages(b);
    return MESSAGE_ORDER.map((kind) => {
        const needs = (missing && missing[kind]) || [];
        const meta = MESSAGE_KINDS[kind];
        const sentAt = status && status[kind];
        const mark = sentAt ? `<span title="${h(sentLabel(sentAt))}">${h(sentAt.slice(0, 10))}</span>` : '-';
        const noteHint = kind === 'checkin' ? ' (without a door code or personal note)' : '';
        const confirmText = `${sentAt ? 'Send AGAIN: ' : 'Send: '}${MESSAGE_NAMES[kind]}${noteHint}?`;
        const form = allowed && needs.length
            ? ` <small title="${h(missingCodesMessage(needs))}" style="color:#a33">${h(missingCodesMessage(needs))}</small>`
            : allowed
            ? ` <form method="post" action="/admin/b/${encodeURIComponent(b.id)}" style="display:inline" onsubmit="return confirm('${confirmText}')"><input type="hidden" name="t" value="${h(token)}"><input type="hidden" name="action" value="send_msg"><input type="hidden" name="kind" value="${kind}"><input type="hidden" name="nonce" value="${crypto.randomUUID()}"><button class="small" title="${h(sentAt ? 'Send again' : 'Send now')}">${sentAt ? 'again' : 'send'}</button></form>`
            : '';
        return `<div style="font-size:13px;margin:2px 0">${h(meta.short)}: ${mark}${form}</div>`;
    }).join('');
}

/** Owner list of every booking, newest first, with a link to each booking page. */
async function handleBookingsList(env, request, url) {
    const key = url.searchParams.get('k') || '';
    if (!env.ADMIN_SETUP_KEY || !(await timingEqualAsync(env.ADMIN_SETUP_KEY, key))) {
        return htmlResponse(page('Not valid', '<div class="card">This link is not valid.</div>'), 403);
    }
    const rows = (await env.DB.prepare('SELECT * FROM bookings ORDER BY created_at DESC LIMIT 300').all()).results || [];
    const today = nowIso().slice(0, 10);
    const statuses = await messageStatusMap(env, rows);
    const codeContexts = new Map();
    for (const id of new Set(rows.map((r) => r.property_id))) codeContexts.set(id, await loadCodeContext(env, id));
    const lines = [];
    for (const b of rows) {
        const t = await makeToken(env, 'admin', b.id);
        const link = `/admin/b/${encodeURIComponent(b.id)}?t=${t}`;
        const property = getProperty(b.property_id);
        const balance = b.balance_cents > 0 ? `${fmtMoney(b.balance_cents)} (${h(b.balance_status)}${b.balance_due_date ? ', due ' + h(b.balance_due_date) : ''})` : '-';
        const upcoming = b.status === 'confirmed' && b.check_out >= today;
        lines.push(`<tr${upcoming ? '' : ' style="opacity:.65"'}><td><a href="${link}">${h(b.id)}</a></td>
<td>${h(property ? property.title : String(b.property_id))}</td>
<td>${h(b.guest_name)}</td>
<td style="white-space:nowrap">${h(b.check_in)} to ${h(b.check_out)}</td>
<td>${h(statusLabel(b))}</td>
<td>${b.payment_method === 'card' ? 'Card' : 'Transfer'}</td>
<td>${fmtMoney(b.paid_cents)} / ${fmtMoney(b.total_cents)}</td>
<td>${balance}</td>
<td style="white-space:nowrap">${listMessagesCell(b, t, statuses.get(b.id), await missingByKind(env, b, codeContexts.get(b.property_id)))}</td></tr>`);
    }
    const body = `<div class="card" style="overflow-x:auto"><h1>All bookings (${rows.length})</h1>
<p style="font-size:14px"><small>Newest first. Click a booking id to open it. Faded rows are not confirmed or already past. Keep this link private.</small> <a href="/admin/messages?k=${encodeURIComponent(key)}">Edit guest messages</a> &nbsp;|&nbsp; <a href="/admin/subscribers?k=${encodeURIComponent(key)}">Specials email list</a></p>
<table class="list"><tr><td><strong>Booking</strong></td><td><strong>Condo</strong></td><td><strong>Guest</strong></td><td><strong>Dates</strong></td><td><strong>Status</strong></td><td><strong>Method</strong></td><td><strong>Paid / total</strong></td><td><strong>Balance</strong></td><td><strong>Messages</strong></td></tr>
${lines.join('') || '<tr><td colspan="9">No bookings yet.</td></tr>'}</table></div>`;
    return htmlResponse(page('Bookings', body).replace('max-width:680px', 'max-width:1100px'));
}

/**
 * Owner editor (stored in D1 / R2 only): per condo the check-in / check-out text, the current access codes
 * (garage, fitness, pool, Wi-Fi) and the files attached to each message.
 * Key-gated like the bookings list; every POST must carry the same key (hidden field, and for big uploads also the URL).
 */
function codesBox(env, id, property, codes, stored, key, schedule = {}) {
    const fields = codeFieldsFor(id);
    if (!fields.length) return '';
    const usedIn = (k) => [codeKeysUsedBy(stored.checkin, k) ? 'check-in' : '', codeKeysUsedBy(stored.checkout, k) ? 'check-out' : ''].filter(Boolean);
    const rows = fields
        .map((f) => {
            const value = codes.values[f.key] || '';
            const updated = codes.updated[f.key] ? `Last updated ${h(codes.updated[f.key].slice(0, 10))}` : 'Never updated';
            const used = usedIn(f.key);
            const scheduled = Object.keys(schedule[f.key] || {}).length > 0;
            const warn = value.trim()
                ? ''
                : scheduled
                    ? `<div class="msg-note"><small>No single value. Stays use the monthly schedule; this value is only used for months that are not in it.</small></div>`
                : used.length
                    ? `<div class="warn">Empty. The ${used.join(' and ')} text uses <code>{${h(f.key)}}</code>, so that message will NOT be sent until you add it.</div>`
                    : `<div class="warn">Empty. Add it before you use <code>{${h(f.key)}}</code> in a message.</div>`;
            return `<label><strong>${h(f.label)}</strong> <code>{${h(f.key)}}</code> <small>${f.hint ? `(${h(f.hint)}) ` : ''}${updated}</small>
<input type="text" name="code_${h(f.key)}" value="${h(value)}" maxlength="${CODE_VALUE_MAX}" autocomplete="off"></label>${warn}`;
        })
        .join('');
    return `<div style="border:1px solid #e3ddd0;border-radius:8px;padding:12px;margin:14px 0">
<h2 style="margin-bottom:4px">Current access codes</h2>
<small>Type the current values here when they change. Put the placeholder (for example <code>{${h(fields[0].key)}}</code>) in the text above and it is filled in for each guest when the message is sent. A message that uses a placeholder is not sent while its value is empty.</small>
<form method="post" action="/admin/messages"><input type="hidden" name="k" value="${h(key)}"><input type="hidden" name="property_id" value="${id}"><input type="hidden" name="section" value="codes">
${rows}<button>Save codes for ${h(property.title)}</button></form></div>`;
}

/**
 * Read-only status per condo: which months of this and next year have a monthly code loaded (never the codes themselves),
 * plus a warning when the next 60 days have no code for a key the guest messages use. `today` is YYYY-MM-DD (Central).
 */
export function codeScheduleStatus(id, codes, stored, schedule, today) {
    const fields = codeFieldsFor(id).filter((f) => f.rotates);
    if (!fields.length) return '';
    const year = Number(today.slice(0, 4));
    const lines = [];
    const warns = [];
    for (const f of fields) {
        const rows = schedule[f.key] || {};
        const label = f.short.charAt(0).toUpperCase() + f.short.slice(1);
        const hasAny = Object.keys(rows).length > 0;
        if (!hasAny) {
            lines.push(`${h(label)}: no monthly schedule loaded (the single value above is used)`);
        } else {
            const parts = [year, year + 1].map((y) => {
                const months = [];
                for (let m = 1; m <= 12; m++) if (rows[ymKey(y, m)]) months.push(m);
                return `${y}: ${describeMonths(months)}${months.length ? ' loaded' : ''}`;
            });
            lines.push(`${h(label)}: ${parts.join('; ')}`);
        }
        const used = codeKeysUsedBy(stored.checkin, f.key) || codeKeysUsedBy(stored.checkout, f.key);
        if (used || hasAny) {
            const lacking = monthsWithoutCode(codes.values[f.key], rows, today, 60);
            if (lacking.length) warns.push(`No ${h(f.short)} for ${lacking.map((m) => `${MONTH_SHORT[m.month - 1]} ${m.year}`).join(', ')}`);
        }
    }
    const warn = warns.length
        ? `<div class="warn">Next 60 days: ${warns.join('; ')}. Guest messages for stays in those months will not be sent until the codes are loaded (see docs/payments/DIRECT-BOOKING.md).</div>`
        : '';
    return `<div style="font-size:13px;margin:8px 0"><strong>Monthly codes loaded</strong> (values are never shown here)<br>${lines.join('<br>')}</div>${warn}`;
}

function codeKeysUsedBy(text, key) {
    return String(text || '').includes(`{${key}}`);
}

function attachmentsBox(id, rowsByKind, key) {
    const action = `/admin/messages?k=${encodeURIComponent(key)}`;
    const hiddenBase = `<input type="hidden" name="k" value="${h(key)}"><input type="hidden" name="property_id" value="${id}">`;
    const blocks = Object.keys(KIND_LABELS).map((kind) => {
        const rows = rowsByKind[kind] || [];
        const list = rows.length
            ? rows
                .map(
                    (r) => `<div style="font-size:14px;margin:3px 0">${h(r.filename)} <small>(${h(fmtSize(r.size))})</small>
<form method="post" action="${action}" style="display:inline" onsubmit="return confirm('Remove this file from the message?')">${hiddenBase}<input type="hidden" name="section" value="remove"><input type="hidden" name="attachment_id" value="${r.id}"><button class="small danger">Remove</button></form></div>`
                )
                .join('')
            : '<small>No files attached.</small>';
        const full = rows.length >= MAX_FILES_PER_KIND;
        return `<div style="margin:8px 0"><strong>${h(KIND_LABELS[kind])} email</strong>
${list}
<form method="post" action="${action}" enctype="multipart/form-data" style="margin-top:6px">${hiddenBase}<input type="hidden" name="section" value="upload"><input type="hidden" name="kind" value="${kind}">
<input type="file" name="file" accept="${ALLOWED_EXTENSIONS.map((e) => '.' + e).join(',')}" required ${full ? 'disabled' : ''}> <button class="small" ${full ? 'disabled' : ''}>Attach file</button></form></div>`;
    });
    return `<div style="border:1px solid #e3ddd0;border-radius:8px;padding:12px;margin:14px 0">
<h2 style="margin-bottom:4px">Attachments</h2>
<small>Attached automatically every time that email is sent (buttons and automatic sends). PDF, PNG, JPG or DOCX; up to ${fmtSize(MAX_FILE_BYTES)} each, ${MAX_FILES_PER_KIND} files and ${fmtSize(MAX_TOTAL_BYTES)} together per email.</small>
${blocks.join('')}</div>`;
}

/** Test copies of every guest email, to the owner only (key already checked by the caller). */
async function handleTestEmails(env, form, key) {
    const back = `<p style="font-size:14px"><a href="/admin/messages?k=${encodeURIComponent(key)}">Back to guest messages</a></p>`;
    const only = String(form.get('only') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    const delay = env.TEST_EMAIL_DELAY_MS !== undefined && env.TEST_EMAIL_DELAY_MS !== '' ? Number(env.TEST_EMAIL_DELAY_MS) : undefined;
    const r = await runTestSend(env, { nonce: String(form.get('nonce') || ''), only: only.length ? only : null, delayMs: Number.isFinite(delay) ? delay : undefined });
    if (!r.ok) return htmlResponse(page('Test emails', `<div class="card"><div class="msg bad">${h(r.message)}</div>${back}</div>`), r.duplicate ? 200 : 400);
    const sent = r.results.filter((x) => x.status === 'sent').length;
    const failed = r.results.filter((x) => x.status !== 'sent');
    const lines = r.results
        .map((x) => `<tr><td>${x.status === 'sent' ? 'Sent' : '<strong>FAILED</strong>'}</td><td>${h(x.subject || x.label)}${x.error ? `<br><small>${h(x.error)}</small>` : ''}${x.attached ? `<br><small>Attached: ${x.attached.map(h).join(', ')}</small>` : ''}${x.missingAttachments ? `<br><small>Attachment missing: ${x.missingAttachments.map(h).join(', ')}</small>` : ''}</td></tr>`)
        .join('');
    const retry = failed.length
        ? `<form method="post" action="/admin/messages"><input type="hidden" name="k" value="${h(key)}"><input type="hidden" name="section" value="test_emails"><input type="hidden" name="nonce" value="${crypto.randomUUID()}"><input type="hidden" name="only" value="${h(failed.map((x) => x.id).join(','))}"><button>Retry the ${failed.length} that failed</button></form>`
        : '';
    const body = `<div class="card"><h1>Test emails</h1><div class="msg ${failed.length ? 'bad' : 'ok'}">${sent} of ${r.results.length} sent to ${h(env.OWNER_EMAIL)}${failed.length ? `, ${failed.length} failed` : ''}.</div>
<table>${lines}</table>${retry}${back}</div>`;
    return htmlResponse(page('Test emails', body));
}

async function handleMessagesEditor(env, request, url) {
    const urlKey = url.searchParams.get('k') || '';
    let key = urlKey;
    let form = null;
    let tooBig = false;
    const keyOk = async (k) => !!env.ADMIN_SETUP_KEY && (await timingEqualAsync(env.ADMIN_SETUP_KEY, k));
    if (request.method === 'POST') {
        const declared = Number(request.headers.get('content-length') || 0);
        if (declared > 256 * 1024) {
            // A big upload: the key must already be in the URL, so a stranger cannot make us read a large body.
            if (!(await keyOk(urlKey))) return htmlResponse(page('Not valid', '<div class="card">This link is not valid.</div>'), 403);
            if (declared > MAX_UPLOAD_BODY) tooBig = true;
        }
        if (!tooBig) {
            form = await request.formData();
            key = String(form.get('k') || key);
        }
    }
    if (!(await keyOk(key))) {
        return htmlResponse(page('Not valid', '<div class="card">This link is not valid.</div>'), 403);
    }
    if (form && String(form.get('section') || '') === 'test_emails') return handleTestEmails(env, form, key);
    let flash = '';
    let flashOk = true;
    let draft = null;
    if (tooBig) {
        flash = `That file is too large. The limit is ${fmtSize(MAX_FILE_BYTES)} per file. Nothing was attached.`;
        flashOk = false;
    }
    if (form) {
        const pid = Number(form.get('property_id'));
        const section = String(form.get('section') || 'texts');
        const checkin = String(form.get('checkin') || '');
        const checkout = String(form.get('checkout') || '');
        if (section === 'review_link') {
            const v = validateReviewUrl(form.get('review_url'));
            if (!v.ok) {
                flash = `${v.message} Nothing was saved.`;
                flashOk = false;
            } else {
                await setSetting(env, SETTING_REVIEW_URL, v.value);
                flash = v.value ? 'Saved the Google review link. Thank-you emails now show the review button.' : 'Removed the Google review link. Thank-you emails go without the review button.';
            }
        } else if (!bookableIds().includes(pid)) {
            flash = 'Unknown condo.';
            flashOk = false;
        } else if (section === 'codes') {
            const input = {};
            let tooLong = false;
            for (const f of codeFieldsFor(pid)) {
                if (!form.has(`code_${f.key}`)) continue;
                input[f.key] = String(form.get(`code_${f.key}`) || '');
                if (input[f.key].trim().length > CODE_VALUE_MAX) tooLong = true;
            }
            if (tooLong) {
                flash = `Each code can be at most ${CODE_VALUE_MAX} characters. Nothing was saved.`;
                flashOk = false;
            } else {
                await savePropertyCodes(env, pid, input);
                flash = `Saved the access codes for ${getProperty(pid).title}.`;
            }
        } else if (section === 'upload') {
            const r = await addAttachment(env, pid, String(form.get('kind') || ''), form.get('file'));
            flash = r.message;
            flashOk = r.ok;
        } else if (section === 'remove') {
            const r = await removeAttachment(env, pid, Number(form.get('attachment_id')));
            flash = r.message;
            flashOk = r.ok;
        } else if (checkin.length > MESSAGE_TEXT_MAX || checkout.length > MESSAGE_TEXT_MAX) {
            flash = `Each text can be at most ${MESSAGE_TEXT_MAX} characters. Nothing was saved.`;
            flashOk = false;
            draft = { pid, checkin, checkout };
        } else {
            await savePropertyMessage(env, pid, 'checkin', checkin);
            await savePropertyMessage(env, pid, 'checkout', checkout);
            flash = `Saved the guest messages for ${getProperty(pid).title}.`;
        }
    }
    const reviewUrl = await getReviewUrl(env);
    const reviewBox = `<div class="card"><h2>Google review link</h2>
${reviewUrl ? `<small>Saved. The thank-you email shows a "Leave us a Google review" button that opens this link.</small>` : `<div class="warn"><strong>${REVIEW_NOT_SET}.</strong> The thank-you email goes without the review button until you save it.</div>`}
<p style="font-size:14px;margin:8px 0">Paste the link from Google Business Profile (Ask for reviews / Share review form). It must start with <code>https://</code>. Leave it empty to remove it.</p>
<form method="post" action="/admin/messages"><input type="hidden" name="k" value="${h(key)}"><input type="hidden" name="section" value="review_link">
<label>Review link<input type="text" name="review_url" value="${h(reviewUrl)}" maxlength="500" autocomplete="off" placeholder="https://"></label>
<button>Save review link</button></form></div>`;
    const cards = [];
    for (const id of bookableIds()) {
        const property = getProperty(id);
        const stored = await getPropertyMessages(env, id);
        const codes = await getPropertyCodes(env, id);
        const schedule = await getCodeSchedule(env, id);
        const attachRows = await listAttachments(env, id);
        const rowsByKind = {};
        for (const r of attachRows) (rowsByKind[r.kind] = rowsByKind[r.kind] || []).push(r);
        const useDraft = draft && draft.pid === id;
        const checkinText = useDraft ? draft.checkin : stored.checkin;
        const checkoutText = useDraft ? draft.checkout : stored.checkout;
        const status = (kind) => {
            if (!stored[kind].trim()) return '<div class="warn">Empty. Guests get the short generic email until you add text.</div>';
            return stored.updated[kind] ? `<small>Last saved ${h(stored.updated[kind].slice(0, 16).replace('T', ' '))} UTC</small>` : '';
        };
        cards.push(`<div class="card"><h2>${h(property.title)}</h2>
<form method="post" action="/admin/messages"><input type="hidden" name="k" value="${h(key)}"><input type="hidden" name="property_id" value="${id}">
<label><strong>Check-in info</strong> (sent when you click "Send check-in info")${status('checkin')}
<textarea name="checkin" rows="14" maxlength="${MESSAGE_TEXT_MAX}">${h(checkinText)}</textarea></label>
<label><strong>Check-out info</strong> (sent the day before check-out, or when you click "Send check-out info")${status('checkout')}
<textarea name="checkout" rows="12" maxlength="${MESSAGE_TEXT_MAX}">${h(checkoutText)}</textarea></label>
<button>Save ${h(property.title)}</button></form>
${codesBox(env, id, property, codes, stored, key, schedule)}
${codeScheduleStatus(id, codes, stored, schedule, todayCentral())}
${attachmentsBox(id, rowsByKind, key)}</div>`);
    }
    const body = `${flash ? `<div class="msg ${flashOk ? 'ok' : 'bad'}">${h(flash)}</div>` : ''}
<div class="card"><h1>Guest messages</h1>
<p style="font-size:14px;margin:0 0 8px">Write the text guests receive, once per condo. It is kept privately in the Worker database, not on the public website. A blank line starts a new paragraph. Put the address, Wi-Fi, codes and steps here.</p>
<p style="font-size:14px;margin:0 0 8px">Placeholders you can use: <code>{first_name}</code> <code>{check_in}</code> <code>{check_out}</code> <code>{unit}</code>, and for the codes you keep up to date below: <code>{garage_code}</code> <code>{wifi_network}</code> <code>{wifi_password}</code> (Twenty First), <code>{fitness_code}</code> <code>{pool_code}</code> (Westlight). They are filled in for each guest. Any HTML you type is shown as plain text.</p>
<p style="font-size:14px;margin:0"><a href="/admin/bookings?k=${encodeURIComponent(key)}">All bookings</a> &nbsp;|&nbsp; <a href="/admin/setup?k=${encodeURIComponent(key)}">Setup</a></p></div>
<div class="card"><h2>Test copies</h2>
<p style="font-size:14px;margin:0 0 8px">Sends a sample of every guest email plus the main owner alerts (${TEST_EMAILS.length} emails, both condos where they differ) to <strong>${h(env.OWNER_EMAIL)}</strong> only, with sample data, "[TEST]" in the subject and your real saved texts, codes and attachments. Nothing goes to a guest and nothing is saved. It takes about ${Math.ceil((TEST_EMAILS.length * 0.7) / 5) * 5} seconds.</p>
<form method="post" action="/admin/messages" onsubmit="return confirm('Send the test emails (all of them, or only the ones you listed) to your own address now?')"><input type="hidden" name="k" value="${h(key)}"><input type="hidden" name="section" value="test_emails"><input type="hidden" name="nonce" value="${crypto.randomUUID()}">
<label style="font-size:13px">Only send these (optional, comma separated: <code>checkin</code>, <code>checkout</code>, <code>thankyou</code>, <code>transfer</code>, <code>confirmation</code>; empty = all)<input type="text" name="only" value="" maxlength="200" autocomplete="off"></label>
<button>Send me test copies of all guest emails</button></form></div>
${reviewBox}
${cards.join('')}`;
    return htmlResponse(page('Guest messages', body));
}

/**
 * Specials email list: counts, CSV export, mailing address (required in every marketing email), compose + send.
 * Key-gated like the other owner pages; every POST carries the key in a hidden field.
 */
async function handleSubscribersAdmin(env, request, url) {
    let key = url.searchParams.get('k') || '';
    let form = null;
    if (request.method === 'POST') {
        form = await request.formData();
        key = String(form.get('k') || key);
    }
    if (!env.ADMIN_SETUP_KEY || !(await timingEqualAsync(env.ADMIN_SETUP_KEY, key))) {
        return htmlResponse(page('Not valid', '<div class="card">This link is not valid.</div>'), 403);
    }
    if (request.method === 'GET' && url.searchParams.get('format') === 'csv') {
        return new Response(await subscribersCsv(env), {
            headers: {
                'Content-Type': 'text/csv; charset=utf-8',
                'Content-Disposition': 'attachment; filename="stayatflorida-subscribers.csv"',
                'Cache-Control': 'no-store',
                'X-Robots-Tag': 'noindex, nofollow'
            }
        });
    }

    let flash = '';
    let flashOk = true;
    let subject = '';
    let body = '';
    let campaign = crypto.randomUUID();
    if (form) {
        const section = String(form.get('section') || '');
        subject = String(form.get('subject') || '');
        body = String(form.get('body') || '');
        campaign = String(form.get('campaign') || '') || campaign;
        if (section === 'address') {
            const r = await saveMailAddress(env, form.get('address'));
            flash = r.ok ? (r.value ? 'Saved your mailing address. It now appears at the bottom of every marketing email.' : 'Removed your mailing address. Sending to the list is blocked until you add one.') : `${r.message} Nothing was saved.`;
            flashOk = r.ok;
        } else if (section === 'test') {
            const r = await sendBroadcastTest(env, request, subject, body);
            flash = r.message;
            flashOk = r.ok;
        } else if (section === 'send') {
            const r = await sendBroadcast(env, request, { subject, body, campaign });
            flash = r.message;
            flashOk = r.ok;
            if (r.ok && !r.remaining) {
                // Finished: the next email starts a fresh campaign with an empty draft.
                subject = '';
                body = '';
                campaign = crypto.randomUUID();
            }
        }
    }

    const counts = await subscriberCounts(env);
    const rows = await listSubscribers(env, 500);
    const address = await getMailAddress(env);
    const kq = encodeURIComponent(key);
    const perSend = maxPerSend(env);
    const lines = rows
        .map(
            (r) =>
                `<tr${r.status === 'active' ? '' : ' style="opacity:.55"'}><td>${h(r.email)}</td><td>${h(r.status)}</td><td>${h(r.source || '')}</td><td style="white-space:nowrap">${h(String(r.created_at || '').slice(0, 10))}</td><td style="white-space:nowrap">${h(String(r.last_sent_at || '').slice(0, 10) || '-')}</td></tr>`
        )
        .join('');
    const pageBody = `${flash ? `<div class="msg ${flashOk ? 'ok' : 'bad'}">${h(flash)}</div>` : ''}
<div class="card"><h1>Specials email list</h1>
<p style="font-size:14px;margin:0 0 8px"><strong>${counts.active}</strong> active &nbsp;|&nbsp; ${counts.unsubscribed} unsubscribed &nbsp;|&nbsp; ${counts.total} total</p>
<p style="font-size:14px;margin:0"><a href="/admin/subscribers?k=${kq}&format=csv">Download CSV</a> &nbsp;|&nbsp; <a href="/admin/bookings?k=${kq}">All bookings</a> &nbsp;|&nbsp; <a href="/admin/messages?k=${kq}">Guest messages</a></p>
<p style="font-size:13px;margin:8px 0 0"><small>Guests join by typing their email into the box at the bottom of the site. People who only booked are not added. Every email carries an unsubscribe link and your mailing address.</small></p></div>
<div class="card"><h2>Your mailing address</h2>
<p style="font-size:13px;margin:0 0 6px"><small>Required by law (CAN-SPAM) at the bottom of every marketing email. A street address or a P.O. box both work. Sending to the list stays blocked until this is saved.</small></p>
<form method="post" action="/admin/subscribers"><input type="hidden" name="k" value="${h(key)}"><input type="hidden" name="section" value="address">
<textarea name="address" rows="3" maxlength="${ADDRESS_MAX}" placeholder="StayAtFlorida&#10;123 Example St&#10;City, FL 00000">${h(address)}</textarea>
<input type="hidden" name="subject" value="${h(subject)}"><input type="hidden" name="body" value="${h(body)}"><input type="hidden" name="campaign" value="${h(campaign)}">
<button>Save address</button></form></div>
<div class="card"><h2>Write a specials email</h2>
<form method="post" action="/admin/subscribers" id="compose"><input type="hidden" name="k" value="${h(key)}"><input type="hidden" name="campaign" value="${h(campaign)}">
<label style="font-size:14px">Subject<input type="text" name="subject" maxlength="150" value="${h(subject)}" placeholder="Fall special: 10% off Gulf-front stays"></label>
<label style="font-size:14px">Message<textarea name="body" rows="10" maxlength="8000" placeholder="Write like a normal email. A blank line starts a new paragraph. Web addresses (https://...) become links.">${h(body)}</textarea></label>
<p style="font-size:13px;margin:0 0 10px"><small>Every email gets a "Book direct and save" button, an unsubscribe link and your mailing address. Up to ${perSend} go out per Send; if the list is bigger, press Send again to continue (nobody gets it twice).</small></p>
<button name="section" value="test">Send me a test</button>
<button name="section" value="send" class="danger" onclick="return confirm('Send this email to ${Math.min(counts.active, perSend)} subscriber(s) now? This cannot be undone.')"${counts.active ? '' : ' disabled'}>Send to subscribers</button></form></div>
<div class="card" style="overflow-x:auto"><h2>Subscribers${rows.length < counts.total ? ` (latest ${rows.length} of ${counts.total})` : ''}</h2>
<table><tr><td><strong>Email</strong></td><td><strong>Status</strong></td><td><strong>From</strong></td><td><strong>Joined</strong></td><td><strong>Last emailed</strong></td></tr>${lines || '<tr><td colspan="5">Nobody has signed up yet.</td></tr>'}</table></div>`;
    return htmlResponse(page('Specials list', pageBody));
}

async function timingEqualAsync(a, b) {
    const x = await makeToken({ LINK_SECRET: 'cmp' }, 'cmp', String(a));
    const y = await makeToken({ LINK_SECRET: 'cmp' }, 'cmp', String(b));
    return x === y;
}

export async function handleAdmin(env, request, url) {
    if (url.pathname === '/admin/setup') return handleSetup(env, request, url);
    if (url.pathname === '/admin/bookings') return handleBookingsList(env, request, url);
    if (url.pathname === '/admin/messages') return handleMessagesEditor(env, request, url);
    if (url.pathname === '/admin/subscribers') return handleSubscribersAdmin(env, request, url);
    const m = /^\/admin\/b\/([A-Z0-9-]+)$/.exec(url.pathname);
    if (!m) return htmlResponse(page('Not found', '<div class="card">Not found.</div>'), 404);
    const id = m[1];
    let token = url.searchParams.get('t') || '';
    let form = null;
    if (request.method === 'POST') {
        form = await request.formData();
        token = String(form.get('t') || token);
    }
    if (!(await checkToken(env, 'admin', id, token))) {
        return htmlResponse(page('Link not valid', '<div class="card">This link is not valid.</div>'), 403);
    }
    let booking = await getBooking(env, id);
    if (!booking) return htmlResponse(page('Not found', '<div class="card">Booking not found.</div>'), 404);
    if (request.method !== 'POST') return render(env, booking, token, '', true);

    const action = String(form.get('action') || '');
    let message = '';
    let ok = true;
    const property = getProperty(booking.property_id);
    if (action === 'mark_paid') {
        const r = await confirmTransferPaid(env, request, booking);
        message = r.message;
        ok = r.ok;
    } else if (action === 'mark_balance_paid') {
        // Guard: a browser refresh re-submits this POST; only act while a transfer balance is still open.
        if (booking.payment_method !== 'transfer' || booking.status !== 'confirmed' || booking.balance_status !== 'manual') {
            message = 'There is no open transfer balance on this booking.';
            ok = false;
        } else {
            await updateBooking(env, booking.id, { balance_status: 'paid', paid_cents: booking.paid_cents + booking.balance_cents });
            await logEvent(env, booking.id, 'transfer_balance_marked_paid', {});
            await notifyBalancePaid(env, await getBooking(env, booking.id));
            message = 'Balance marked paid and the guest was emailed a receipt.';
        }
    } else if (action === 'capture_deposit') {
        const dollars = Number(form.get('amount'));
        const reason = String(form.get('reason') || '').slice(0, 300);
        const cents = Math.round(dollars * 100);
        if (!(cents > 0) || cents > booking.security_deposit_cents || !reason) {
            message = 'Enter an amount up to the deposit and a reason.';
            ok = false;
        } else if (!booking.deposit_hold_pi) {
            message = 'No hold on file.';
            ok = false;
        } else {
            const res = await capturePaymentIntent(env, booking.deposit_hold_pi, cents);
            if (res.ok) {
                await updateBooking(env, booking.id, { deposit_hold_status: 'captured', deposit_captured_cents: cents });
                await logEvent(env, booking.id, 'deposit_captured', { cents, reason });
                const guestMail = await sendEmail(env, { to: booking.guest_email, replyTo: env.OWNER_EMAIL, ...T.guestDepositCharged(property, booking, cents, reason) });
                const guestSent = !!(guestMail && guestMail.ok);
                await sendEmail(env, { to: env.OWNER_EMAIL, ...T.ownerDepositCharged(property, booking, cents, reason, guestSent, await adminLink(env, request, booking.id)) });
                message = guestSent ? `Charged ${fmtMoney(cents)}. The guest was emailed.` : `Charged ${fmtMoney(cents)}. The guest email could not be sent.`;
            } else {
                message = `Stripe could not capture: ${(res.data && res.data.error && res.data.error.message) || res.status}`;
                ok = false;
            }
        }
    } else if (action === 'release_deposit') {
        const wasHeld = booking.deposit_hold_status === 'held';
        if (booking.deposit_hold_pi) await cancelPaymentIntent(env, booking.deposit_hold_pi);
        await updateBooking(env, booking.id, { deposit_hold_status: 'released' });
        await logEvent(env, booking.id, 'hold_released_manual', {});
        // A refresh re-submits this POST: only tell the owner when a live hold was actually released.
        if (wasHeld) await sendEmail(env, { to: env.OWNER_EMAIL, ...T.ownerDepositHold(property, booking, 'released_manual', await adminLink(env, request, booking.id)) });
        message = 'Hold released.';
    } else if (action === 'send_msg') {
        const r = await sendGuestMessage(env, booking, String(form.get('kind') || ''), {
            personalNote: String(form.get('note') || ''),
            nonce: String(form.get('nonce') || ''),
            by: 'owner'
        });
        message = r.message;
        ok = r.ok;
    } else if (action === 'resend') {
        await sendConfirmationEmails(env, request, booking);
        message = 'Confirmation resent.';
    } else if (action === 'cancel') {
        // Guard: a browser refresh re-submits this POST; only cancel a booking that is still open.
        if (!['confirmed', 'transfer_request', 'pending_payment'].includes(booking.status)) {
            message = 'This booking is already cancelled or closed.';
            ok = false;
        } else {
            await cancelBookingByOwner(env, booking, 'owner');
            const notes = ['Booking cancelled. Dates are free on the direct feed.'];
            let refunded = 0;
            let feeKept = 0;
            const refundMode = String(form.get('refund') || '');
            if (refundMode === 'full') {
                // Full refund: the guest is not charged the Stripe fee (cancellation on the host's side, date conflict, goodwill).
                const cap = refundCapacity(booking);
                const r = await issueRefund(env, booking, cap.total, String(form.get('nonce') || ''));
                refunded = r.refundedCents;
                notes.push(r.message);
                if (!r.ok) ok = false;
            } else if (refundMode === 'net') {
                const r = await issueNetRefund(env, booking, String(form.get('nonce') || ''));
                refunded = r.refundedCents;
                feeKept = r.feeCents || 0;
                notes.push(r.message);
                if (!r.ok) ok = false;
            }
            let guestEmailed = null;
            if (String(form.get('notify') || '') === '1') {
                const fresh = await getBooking(env, booking.id);
                const mail = await sendEmail(env, { to: booking.guest_email, replyTo: env.OWNER_EMAIL, ...T.guestCancelledByOwner(property, fresh, refunded, { feeCents: feeKept }) });
                await logEvent(env, booking.id, 'cancel_email', mail && mail.ok ? 'sent' : 'not sent');
                notes.push(mail && mail.ok ? 'The guest was emailed.' : 'The guest email could not be sent.');
                guestEmailed = !!(mail && mail.ok);
                if (!guestEmailed) ok = false;
            }
            // One short note to the owner (the guard above means a refresh cannot send it twice).
            await sendEmail(env, { to: env.OWNER_EMAIL, ...T.ownerCancelled(property, booking, { refundCents: refunded, feeCents: feeKept, guestEmailed }, await adminLink(env, request, booking.id)) });
            message = notes.join(' ');
        }
    } else if (action === 'refund') {
        const cents = Math.round(Number(form.get('amount')) * 100);
        const r = await issueRefund(env, booking, cents, String(form.get('nonce') || ''));
        const notes = [r.message];
        ok = r.ok;
        if (r.refundedCents > 0 && String(form.get('notify') || '') === '1') {
            const mail = await sendEmail(env, { to: booking.guest_email, replyTo: env.OWNER_EMAIL, ...T.guestRefunded(property, booking, r.refundedCents) });
            notes.push(mail && mail.ok ? 'The guest was emailed.' : 'The guest email could not be sent.');
        }
        message = notes.join(' ');
    } else {
        message = 'Unknown action.';
        ok = false;
    }
    booking = await getBooking(env, id);
    return render(env, booking, token, message, ok);
}

export { makeToken, nowIso };
