import {
    getBooking,
    updateBooking,
    logEvent,
    hasEvent,
    markSent
} from './db.js';
import {
    getBlockedNights,
    firstBlockedNight,
    insertBlockingBookingAtomic,
    loadPrices
} from './availability.js';
import { getProperty } from './properties.js';
import { ensureAgreementPdf, AGREEMENT_VERSION } from './agreement.js';
import { createCheckoutSession, getPaymentIntent, getPaymentIntentFee, cancelPaymentIntent, createRefund } from './stripe.js';
import { sendEmail } from './email.js';
import { adminLink } from './links.js';
import * as T from './templates.js';
import { nowIso, todayCentral, randomBookingId, isEmail, pricing, safeJsonParse } from './util.js';

const HOLD_MINUTES = 32;

function cleanText(s, max) {
    return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

/** Validate and normalise a booking request body. */
export function validateBookInput(body, property) {
    const b = body || {};
    if (b.website) return { error: { code: 'bot', message: 'Request rejected.' } };
    const method = b.method === 'transfer' ? 'transfer' : b.method === 'card' ? 'card' : null;
    if (!method) return { error: { code: 'bad_method', message: 'Choose how you will pay.' } };
    const guest = b.guest || {};
    // No angle brackets in free-text names: several owner alert emails interpolate the name into HTML unescaped.
    const name = cleanText(String(guest.name == null ? '' : guest.name).replace(/[<>]/g, ''), 100);
    const email = cleanText(guest.email, 254).toLowerCase();
    const phone = cleanText(guest.phone, 30);
    const digits = phone.replace(/\D/g, '');
    if (name.length < 2) return { error: { code: 'bad_name', message: 'Please enter your full name.' } };
    if (!isEmail(email)) return { error: { code: 'bad_email', message: 'Please enter a valid email address.' } };
    if (digits.length < 7 || digits.length > 15) return { error: { code: 'bad_phone', message: 'Please enter a valid phone number.' } };
    const guests = Number(b.guests);
    if (!Number.isInteger(guests) || guests < 1 || guests > property.maxGuests) {
        return { error: { code: 'bad_guests', message: `Guests must be between 1 and ${property.maxGuests}.` } };
    }
    const ag = b.agreement || {};
    const typedName = cleanText(String(ag.typedName == null ? '' : ag.typedName).replace(/[<>]/g, ''), 100);
    if (typedName.length < 2) return { error: { code: 'agreement', message: 'Please type your full name to sign the agreement.' } };
    if (ag.over25 !== true) return { error: { code: 'age', message: 'You must confirm you are 25 or older.' } };
    if (ag.accepted !== true) return { error: { code: 'agreement', message: 'Please accept the rental agreement.' } };
    return { data: { method, name, email, phone, guests, typedName } };
}

async function rateLimited(env, ip) {
    if (!ip) return false;
    const since = new Date(Date.now() - 3600 * 1000).toISOString();
    const row = await env.DB
        .prepare('SELECT COUNT(*) AS n FROM bookings WHERE client_ip = ? AND created_at > ?')
        .bind(ip, since)
        .first();
    return !!(row && row.n >= 12);
}

/** Price + availability + rule checks shared by /api/quote and /api/book. */
export async function quoteFor(env, propertyId, checkIn, checkOut, opts = {}) {
    const property = getProperty(propertyId);
    if (!property) return { error: { status: 404, code: 'no_property', message: 'Unknown property.' } };
    const today = todayCentral();
    const { prices, minStay } = await loadPrices(env, property.id);
    const v = pricing.validateStay({ checkIn, checkOut, today, prices, minStayMap: minStay });
    if (!v.ok) return { error: { status: 422, code: v.code, message: v.message, minStay: v.minStay } };
    const quote = pricing.computeQuote({ property, prices, checkIn, checkOut, today });
    if (opts.checkAvailability) {
        const avail = await getBlockedNights(env, property.id, { excludeId: opts.excludeId });
        if (!avail.ok) {
            return { error: { status: 503, code: 'availability_unknown', message: 'We could not confirm availability right now. Please try again in a minute or call (281) 706-1652.' } };
        }
        const clash = firstBlockedNight(avail.blocked, checkIn, checkOut);
        if (clash) {
            return { error: { status: 409, code: 'dates_taken', message: 'Those dates are no longer available. Please pick different dates.' } };
        }
    }
    return { property, quote, today };
}

export async function createBooking(env, request, body) {
    const propertyId = Number(body && body.propertyId);
    const property = getProperty(propertyId);
    if (!property) return { status: 404, json: { ok: false, code: 'no_property', message: 'Unknown property.' } };

    const parsed = validateBookInput(body, property);
    if (parsed.error) return { status: 400, json: { ok: false, ...parsed.error } };
    const input = parsed.data;

    const ip = request.headers.get('CF-Connecting-IP') || '';
    if (await rateLimited(env, ip)) {
        return { status: 429, json: { ok: false, code: 'rate_limited', message: 'Too many attempts. Please call (281) 706-1652.' } };
    }

    const checkIn = String(body.checkIn || '');
    const checkOut = String(body.checkOut || '');
    const q = await quoteFor(env, propertyId, checkIn, checkOut, { checkAvailability: true });
    if (q.error) return { status: q.error.status, json: { ok: false, ...q.error } };
    const { quote } = q;

    const isCard = input.method === 'card';
    const variant = isCard ? quote.card : quote.transfer;
    const schedule = isCard ? quote.scheduleCard : quote.scheduleTransfer;
    const now = nowIso();
    const id = randomBookingId();
    const holdUntil = new Date(Date.now() + HOLD_MINUTES * 60000).toISOString();

    const row = {
        id,
        property_id: property.id,
        check_in: checkIn,
        check_out: checkOut,
        nights: quote.nights,
        guests: input.guests,
        status: isCard ? 'pending_payment' : 'transfer_request',
        payment_method: input.method,
        guest_name: input.name,
        guest_email: input.email,
        guest_phone: input.phone,
        price_json: JSON.stringify(variant),
        total_cents: variant.totalCents,
        pay_now_cents: schedule.payNowCents,
        balance_cents: schedule.balanceCents,
        balance_due_date: schedule.balanceDueDate,
        balance_status: schedule.balanceCents > 0 ? (isCard ? 'scheduled' : 'manual') : 'none',
        security_deposit_cents: quote.securityDepositCents,
        deposit_hold_status: isCard ? 'none' : 'manual',
        agreement_json: JSON.stringify({
            typedName: input.typedName,
            over25: true,
            accepted: true,
            acceptedAt: now,
            ip,
            userAgent: cleanText(request.headers.get('User-Agent'), 300),
            version: AGREEMENT_VERSION
        }),
        client_ip: ip,
        hold_expires_at: isCard ? holdUntil : null,
        created_at: now
    };

    if (isCard) {
        // Atomic: only inserts if no other booking overlaps. Two guests can never both hold the same nights.
        const inserted = await insertBlockingBookingAtomic(env, row);
        if (!inserted) {
            return { status: 409, json: { ok: false, code: 'dates_taken', message: 'Those dates were just taken. Please pick different dates.' } };
        }
        const base = String(env.SITE_URL).replace(/\/$/, '');
        const session = await createCheckoutSession(env, {
            bookingId: id,
            type: 'deposit',
            amountCents: schedule.payNowCents,
            productName: `${property.title}: ${schedule.full ? 'full payment' : '50% deposit'} (${checkIn} to ${checkOut})`,
            description: schedule.full
                ? 'Total for your stay including taxes.'
                : `Balance of ${pricing.formatMoney(schedule.balanceCents)} is charged automatically on ${schedule.balanceDueDate}.`,
            customerEmail: input.email,
            saveCard: true,
            successUrl: `${base}/?booking=success&id=${id}`,
            cancelUrl: `${base}/?booking=cancelled&id=${id}`,
            expiresAtSec: Math.floor(Date.now() / 1000) + 31 * 60
        });
        if (!session.ok) {
            await updateBooking(env, id, { status: 'failed', hold_expires_at: null, notes: JSON.stringify(session.data).slice(0, 500) });
            await logEvent(env, id, 'stripe_session_failed', session.data);
            return { status: 502, json: { ok: false, code: 'stripe', message: 'Card payment is unavailable right now. Please try again or call (281) 706-1652.' } };
        }
        await updateBooking(env, id, { stripe_session_id: session.data.id });
        await logEvent(env, id, 'checkout_started', { amount: schedule.payNowCents });
        return { status: 200, json: { ok: true, method: 'card', bookingId: id, url: session.data.url } };
    }

    // Transfer request: does NOT block dates.
    await env.DB
        .prepare(`INSERT INTO bookings (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`)
        .bind(...Object.values(row))
        .run();
    const booking = await getBooking(env, id);
    await logEvent(env, id, 'transfer_requested', { payNow: schedule.payNowCents });
    const pdf = await ensureAgreementPdf(env, property, booking, (key) => updateBooking(env, id, { agreement_r2_key: key }));
    const adminUrl = await adminLink(env, request, id);
    const g = T.guestTransferInstructions(property, booking);
    const o = T.ownerTransferRequest(property, booking, adminUrl);
    const results = await Promise.all([
        sendEmail(env, { to: booking.guest_email, replyTo: env.OWNER_EMAIL, ...g, attachments: [{ filename: `Rental-Agreement-${id}.pdf`, content: pdf }] }),
        sendEmail(env, { to: env.OWNER_EMAIL, replyTo: booking.guest_email, ...o, attachments: [{ filename: `Rental-Agreement-${id}.pdf`, content: pdf }] })
    ]);
    await logEvent(env, id, 'transfer_emails', results.map((r) => (r.ok ? 'ok' : r.skipped ? 'skipped' : 'failed')).join(','));
    return { status: 200, json: { ok: true, method: 'transfer', bookingId: id, payNowCents: schedule.payNowCents } };
}

/** Nights where this booking overlaps a calendar block (OTA feeds or another direct booking). */
export async function conflictNights(env, booking) {
    const avail = await getBlockedNights(env, booking.property_id, { excludeId: booking.id });
    if (!avail.ok) return { unknown: true, nights: [] };
    const nights = pricing.nightsList(booking.check_in, booking.check_out).filter((d) => avail.blocked.has(d));
    return { unknown: false, nights };
}

export async function alertOwnerConflict(env, request, booking, nights) {
    if (await hasEvent(env, booking.id, 'conflict_alert')) return;
    const property = getProperty(booking.property_id);
    const adminUrl = await adminLink(env, request, booking.id);
    const mail = T.ownerConflict(property, booking, nights, adminUrl);
    const r = await sendEmail(env, { to: env.OWNER_EMAIL, ...mail });
    await logEvent(env, booking.id, 'conflict_alert', { nights, email: r.ok ? 'ok' : 'failed' });
}

/** Everything sent after a booking becomes confirmed (card or marked-paid transfer). */
export async function sendConfirmationEmails(env, request, booking) {
    const property = getProperty(booking.property_id);
    const pdf = await ensureAgreementPdf(env, property, booking, (key) => updateBooking(env, booking.id, { agreement_r2_key: key }));
    const attachments = [{ filename: `Rental-Agreement-${booking.id}.pdf`, content: pdf }];
    const adminUrl = await adminLink(env, request, booking.id);
    const isCard = booking.payment_method === 'card';
    const stripeBase = String(env.STRIPE_SECRET_KEY || '').startsWith('sk_test') ? 'https://dashboard.stripe.com/test' : 'https://dashboard.stripe.com';
    const stripeUrl = booking.stripe_payment_intent_id ? `${stripeBase}/payments/${booking.stripe_payment_intent_id}` : null;
    const guestMail = isCard ? T.guestConfirmation(property, booking) : T.guestTransferConfirmed(property, booking);
    const results = [await sendEmail(env, { to: booking.guest_email, replyTo: env.OWNER_EMAIL, ...guestMail, attachments })];
    if (isCard) {
        const ownerMail = T.ownerNewBooking(property, booking, adminUrl, stripeUrl);
        results.push(await sendEmail(env, { to: env.OWNER_EMAIL, replyTo: booking.guest_email, ...ownerMail, attachments }));
    }
    await logEvent(env, booking.id, 'confirmation_emails', results.map((r) => (r.ok ? 'ok' : r.skipped ? 'skipped' : 'failed')).join(','));
    return { guestOk: !!(results[0] && results[0].ok) };
}

/** Stripe: checkout.session.completed for the deposit (or full) payment. */
export async function onDepositPaid(env, request, session) {
    const bookingId = session.metadata && session.metadata.booking_id;
    const booking = bookingId ? await getBooking(env, bookingId) : null;
    if (!booking) {
        await logEvent(env, bookingId, 'webhook_unknown_booking', { session: session.id });
        return;
    }
    if (booking.status === 'confirmed' && booking.paid_cents > 0) return; // idempotent
    if (session.payment_status !== 'paid') return;

    let paymentMethodId = null;
    if (session.payment_intent) {
        const pi = await getPaymentIntent(env, session.payment_intent);
        if (pi.ok) paymentMethodId = pi.data.payment_method || null;
    }
    const wasLapsed = booking.status !== 'pending_payment';
    // Atomic claim: Stripe can deliver the same event twice at once. Only the delivery that actually flips the row
    // continues (and sends the emails); the other one stops here.
    const claim = await env.DB
        .prepare(
            `UPDATE bookings SET status = 'confirmed', confirmed_at = ?, hold_expires_at = NULL, paid_cents = ?, stripe_session_id = ?,
                    stripe_customer_id = ?, stripe_payment_method_id = ?, stripe_payment_intent_id = ?
             WHERE id = ? AND NOT (status = 'confirmed' AND paid_cents > 0)`
        )
        .bind(
            nowIso(),
            session.amount_total || booking.pay_now_cents,
            session.id,
            session.customer || null,
            paymentMethodId,
            session.payment_intent || null,
            booking.id
        )
        .run();
    if (!(claim.meta && claim.meta.changes > 0)) return;
    await logEvent(env, booking.id, 'paid_deposit', { amount: session.amount_total, wasLapsed });
    const fresh = await getBooking(env, booking.id);

    if (session.amount_total !== booking.pay_now_cents) {
        const mail = T.ownerBookingAlert(
            'CHECK AMOUNT',
            getProperty(booking.property_id),
            fresh,
            `Stripe charged ${pricing.formatMoney(session.amount_total || 0)} but the booking expected ${pricing.formatMoney(booking.pay_now_cents)}.`,
            [],
            await adminLink(env, request, booking.id)
        );
        await sendEmail(env, { to: env.OWNER_EMAIL, ...mail });
    }

    const conflict = await conflictNights(env, fresh);
    if (!conflict.unknown && conflict.nights.length) {
        await alertOwnerConflict(env, request, fresh, conflict.nights);
    } else if (conflict.unknown && wasLapsed) {
        await alertOwnerConflict(env, request, fresh, ['(could not verify calendars)']);
    }
    await sendConfirmationEmails(env, request, fresh);
}

/** Stripe: checkout.session.completed for a balance paid through the "pay balance" link. */
export async function onBalancePaid(env, request, session) {
    const bookingId = session.metadata && session.metadata.booking_id;
    const booking = bookingId ? await getBooking(env, bookingId) : null;
    if (!booking || booking.balance_status === 'paid') return;
    if (session.payment_status !== 'paid') return;
    // The guest may have used a new card: keep it for the damage-deposit hold.
    let paymentMethodId = booking.stripe_payment_method_id;
    if (session.payment_intent) {
        const pi = await getPaymentIntent(env, session.payment_intent);
        if (pi.ok && pi.data.payment_method) paymentMethodId = pi.data.payment_method;
    }
    // Atomic claim (see onDepositPaid): a duplicate delivery must not add the amount or send receipts twice.
    const claim = await env.DB
        .prepare(
            `UPDATE bookings SET balance_status = 'paid', paid_cents = paid_cents + ?, stripe_customer_id = ?, stripe_payment_method_id = ?,
                    balance_payment_intent_id = ?
             WHERE id = ? AND balance_status != 'paid'`
        )
        .bind(
            session.amount_total || booking.balance_cents,
            session.customer || booking.stripe_customer_id || null,
            paymentMethodId,
            session.payment_intent || null,
            booking.id
        )
        .run();
    if (!(claim.meta && claim.meta.changes > 0)) return;
    await logEvent(env, booking.id, 'balance_paid_link', { amount: session.amount_total });
    await notifyBalancePaid(env, await getBooking(env, booking.id));
}

export async function notifyBalancePaid(env, booking) {
    const property = getProperty(booking.property_id);
    const g = T.guestBalancePaid(property, booking);
    const o = T.ownerBookingAlert('Balance paid', property, booking, `The ${pricing.formatMoney(booking.balance_cents)} balance was paid.`, [['Total paid', pricing.formatMoney(booking.paid_cents)]]);
    await Promise.all([
        sendEmail(env, { to: booking.guest_email, replyTo: env.OWNER_EMAIL, ...g }),
        sendEmail(env, { to: env.OWNER_EMAIL, ...o })
    ]);
}

export async function onCheckoutExpired(env, session) {
    const bookingId = session.metadata && session.metadata.booking_id;
    const booking = bookingId ? await getBooking(env, bookingId) : null;
    if (booking && booking.status === 'pending_payment') {
        await updateBooking(env, booking.id, { status: 'expired', hold_expires_at: null });
        await logEvent(env, booking.id, 'checkout_expired', {});
    }
}

/**
 * Owner clicked "Mark as paid" on a transfer request. Atomic: only confirms when no other
 * booking overlaps. OTA calendars are re-checked live first.
 */
export async function confirmTransferPaid(env, request, booking) {
    if (booking.payment_method !== 'transfer') return { ok: false, message: 'This is not a transfer booking.' };
    if (booking.status === 'confirmed') return { ok: true, message: 'Already confirmed.' };
    if (booking.status !== 'transfer_request' && booking.status !== 'expired' && booking.status !== 'cancelled') {
        return { ok: false, message: `Booking status is ${booking.status}.` };
    }
    const avail = await getBlockedNights(env, booking.property_id, { excludeId: booking.id });
    if (!avail.ok) return { ok: false, message: 'Could not read the Airbnb / VRBO / Booking calendars right now. Try again in a minute.' };
    const clash = pricing.nightsList(booking.check_in, booking.check_out).filter((d) => avail.blocked.has(d));
    if (clash.length) {
        return { ok: false, conflict: true, message: `These dates are no longer free (${clash.join(', ')}). Nothing was blocked. Refund the guest and let them know.` };
    }
    const res = await env.DB
        .prepare(
            `UPDATE bookings SET status = 'confirmed', confirmed_at = ?, paid_cents = pay_now_cents, cancelled_at = NULL, cancel_reason = NULL,
                balance_status = CASE WHEN balance_cents > 0 THEN 'manual' ELSE 'none' END
             WHERE id = ? AND status IN ('transfer_request','expired','cancelled')
               AND NOT EXISTS (
                   SELECT 1 FROM bookings o
                   WHERE o.property_id = bookings.property_id AND o.id != bookings.id
                     AND (o.status = 'confirmed' OR (o.status = 'pending_payment' AND o.hold_expires_at > ?))
                     AND o.check_in < bookings.check_out AND o.check_out > bookings.check_in
               )`
        )
        .bind(nowIso(), booking.id, nowIso())
        .run();
    if (!(res.meta && res.meta.changes > 0)) {
        return { ok: false, conflict: true, message: 'Another booking holds those dates. Nothing was blocked.' };
    }
    await logEvent(env, booking.id, 'transfer_marked_paid', {});
    const fresh = await getBooking(env, booking.id);
    const sent = await sendConfirmationEmails(env, request, fresh);
    // Only the call that actually flipped the row gets here (the UPDATE above is atomic), so this goes out once.
    await sendEmail(env, { to: env.OWNER_EMAIL, ...T.ownerTransferPaid(getProperty(fresh.property_id), fresh, !!(sent && sent.guestOk), await adminLink(env, request, fresh.id)) });
    return { ok: true, message: 'Marked paid. Dates are blocked and the guest was emailed their confirmation.' };
}

/**
 * How much of a card booking can still be refunded through Stripe, split per payment.
 * Refunds use up the balance payment first, then the deposit/first payment. Refunds made only in the
 * Stripe dashboard are not known here (Stripe itself rejects refunding more than was paid).
 */
export function refundCapacity(booking) {
    if (!booking || booking.payment_method !== 'card') return { total: 0, parts: [] };
    const paid = Math.max(0, booking.paid_cents || 0);
    const balanceCap = booking.balance_status === 'paid' && booking.balance_payment_intent_id ? Math.min(booking.balance_cents || 0, paid) : 0;
    const firstCap = booking.stripe_payment_intent_id ? Math.min(Math.max(0, paid - balanceCap), booking.pay_now_cents || paid) : 0;
    let used = Math.max(0, booking.refunded_cents || 0);
    const fromBalance = Math.min(used, balanceCap);
    used -= fromBalance;
    const fromFirst = Math.min(used, firstCap);
    const parts = [
        { pi: booking.balance_payment_intent_id, cap: balanceCap - fromBalance },
        { pi: booking.stripe_payment_intent_id, cap: firstCap - fromFirst }
    ].filter((x) => x.pi && x.cap > 0);
    return { total: parts.reduce((s, x) => s + x.cap, 0), parts };
}

/**
 * "Refund minus Stripe fee": per payment (balance payment first, then the first payment) the refund is what is still
 * refundable on that payment minus the processing fee Stripe actually charged on it (read from Stripe, never guessed).
 * Stripe keeps its fee when a payment is refunded, so the fee comes out of the guest's refund.
 * Returns { ok, paidCents, feeCents, refundCents, parts: [{ pi, cap, fee, feeKept, refund }] } or { ok: false, message }.
 */
export async function planNetRefund(env, booking) {
    const cap = refundCapacity(booking);
    if (cap.total <= 0) return { ok: false, message: 'There is nothing left to refund through Stripe.' };
    const parts = [];
    for (const part of cap.parts) {
        const f = await getPaymentIntentFee(env, part.pi);
        if (!f.ok) {
            return { ok: false, message: `Could not read the Stripe fee (${f.message}). Choose "Full refund" or try again in a minute.` };
        }
        const feeKept = Math.min(f.feeCents, part.cap);
        parts.push({ pi: part.pi, cap: part.cap, fee: f.feeCents, feeKept, refund: part.cap - feeKept });
    }
    const sum = (k) => parts.reduce((s, x) => s + x[k], 0);
    return { ok: true, paidCents: sum('cap'), feeCents: sum('feeKept'), refundCents: sum('refund'), parts };
}

/** "Paid $30.57 minus Stripe fee $1.19" wording used on the admin screen and in the result message. */
export function netRefundWords(paidCents, feeCents) {
    return `paid ${pricing.formatMoney(paidCents)} minus Stripe fee ${pricing.formatMoney(feeCents)}`;
}

/** Refund each part in order; stops at the first Stripe error. Returns what was refunded. */
async function refundParts(env, booking, safeNonce, takes) {
    let done = 0;
    let paidDone = 0;
    let feeDone = 0;
    let error = '';
    for (const t of takes) {
        if (t.refund <= 0) continue;
        const res = await createRefund(env, { bookingId: booking.id, paymentIntentId: t.pi, amountCents: t.refund, idempotencyKey: `refund-${booking.id}-${safeNonce}-${t.pi}` });
        if (!res.ok) {
            error = (res.data && res.data.error && res.data.error.message) || `HTTP ${res.status}`;
            break;
        }
        done += t.refund;
        paidDone += t.cap || t.refund;
        feeDone += t.feeKept || 0;
    }
    return { done, paidDone, feeDone, error };
}

/** Same as issueRefund but refunds paid minus the Stripe fee on each payment. `nonce` makes a resubmitted form a no-op. */
export async function issueNetRefund(env, booking, nonce) {
    const fail = (message) => ({ ok: false, refundedCents: 0, feeCents: 0, paidCents: 0, message });
    if (booking.payment_method !== 'card') {
        return fail('Transfer payments cannot be refunded here. Send the money back by Zelle, Venmo or Cash App.');
    }
    const safeNonce = /^[A-Za-z0-9-]{8,64}$/.test(String(nonce || '')) ? String(nonce) : '';
    if (!safeNonce) return fail('Reload the page and try again.');
    const dup = await env.DB
        .prepare("SELECT 1 AS x FROM events WHERE booking_id = ? AND type = 'refunded' AND detail LIKE ? LIMIT 1")
        .bind(booking.id, `%"nonce":"${safeNonce}"%`)
        .first();
    if (dup) return fail('That refund was already processed.');

    const plan = await planNetRefund(env, booking);
    if (!plan.ok) {
        await logEvent(env, booking.id, 'refund_failed', { mode: 'net', error: plan.message });
        return fail(plan.message);
    }
    if (plan.refundCents <= 0) {
        return fail(`The Stripe fee (${pricing.formatMoney(plan.feeCents)}) is as much as what was paid (${pricing.formatMoney(plan.paidCents)}), so nothing is left to refund.`);
    }
    const r = await refundParts(env, booking, safeNonce, plan.parts);
    if (r.done > 0) {
        await env.DB.prepare('UPDATE bookings SET refunded_cents = refunded_cents + ? WHERE id = ?').bind(r.done, booking.id).run();
        await logEvent(env, booking.id, 'refunded', { cents: r.done, nonce: safeNonce, mode: 'net', paid_cents: r.paidDone, fee_cents: r.feeDone });
    } else if (r.error) {
        await logEvent(env, booking.id, 'refund_failed', { mode: 'net', cents: plan.refundCents, error: r.error });
    }
    const words = netRefundWords(r.paidDone, r.feeDone);
    if (r.done < plan.refundCents) {
        return {
            ok: false,
            refundedCents: r.done,
            feeCents: r.feeDone,
            paidCents: r.paidDone,
            message: `Stripe could not refund ${pricing.formatMoney(plan.refundCents - r.done)}: ${r.error}${r.done ? ` (${pricing.formatMoney(r.done)} was refunded, ${words})` : ''}`
        };
    }
    return { ok: true, refundedCents: r.done, feeCents: r.feeDone, paidCents: r.paidDone, message: `Refunded ${pricing.formatMoney(r.done)} to the guest's card (${words}).` };
}

/** Refund card money through Stripe. `nonce` makes a resubmitted form a no-op. */
export async function issueRefund(env, booking, amountCents, nonce) {
    if (booking.payment_method !== 'card') {
        return { ok: false, refundedCents: 0, message: 'Transfer payments cannot be refunded here. Send the money back by Zelle, Venmo or Cash App.' };
    }
    const safeNonce = /^[A-Za-z0-9-]{8,64}$/.test(String(nonce || '')) ? String(nonce) : '';
    if (!safeNonce) return { ok: false, refundedCents: 0, message: 'Reload the page and try again.' };
    const dup = await env.DB
        .prepare("SELECT 1 AS x FROM events WHERE booking_id = ? AND type = 'refunded' AND detail LIKE ? LIMIT 1")
        .bind(booking.id, `%"nonce":"${safeNonce}"%`)
        .first();
    if (dup) return { ok: false, refundedCents: 0, message: 'That refund was already processed.' };

    const cap = refundCapacity(booking);
    if (!(amountCents > 0) || amountCents > cap.total) {
        return { ok: false, refundedCents: 0, message: `Enter an amount between $0.01 and ${pricing.formatMoney(cap.total)}.` };
    }
    let left = amountCents;
    let done = 0;
    let error = '';
    for (const part of cap.parts) {
        const take = Math.min(left, part.cap);
        if (take <= 0) continue;
        const res = await createRefund(env, { bookingId: booking.id, paymentIntentId: part.pi, amountCents: take, idempotencyKey: `refund-${booking.id}-${safeNonce}-${part.pi}` });
        if (!res.ok) {
            error = (res.data && res.data.error && res.data.error.message) || `HTTP ${res.status}`;
            break;
        }
        done += take;
        left -= take;
    }
    if (done > 0) {
        await env.DB.prepare('UPDATE bookings SET refunded_cents = refunded_cents + ? WHERE id = ?').bind(done, booking.id).run();
        await logEvent(env, booking.id, 'refunded', { cents: done, nonce: safeNonce });
    } else if (error) {
        await logEvent(env, booking.id, 'refund_failed', { cents: amountCents, error });
    }
    if (left > 0) {
        return { ok: false, refundedCents: done, message: `Stripe could not refund ${pricing.formatMoney(left)}: ${error}${done ? ` (${pricing.formatMoney(done)} was refunded)` : ''}` };
    }
    return { ok: true, refundedCents: done, message: `Refunded ${pricing.formatMoney(done)} to the guest's card.` };
}

export async function cancelBookingByOwner(env, booking, reason) {
    if (booking.deposit_hold_status === 'held' && booking.deposit_hold_pi) {
        await cancelPaymentIntent(env, booking.deposit_hold_pi);
    }
    await updateBooking(env, booking.id, {
        status: 'cancelled',
        cancelled_at: nowIso(),
        cancel_reason: reason || 'owner',
        hold_expires_at: null,
        deposit_hold_status: booking.deposit_hold_status === 'held' ? 'released' : booking.deposit_hold_status,
        balance_status: booking.balance_status === 'scheduled' ? 'none' : booking.balance_status
    });
    await logEvent(env, booking.id, 'cancelled', { reason });
}

export { markSent, safeJsonParse };
