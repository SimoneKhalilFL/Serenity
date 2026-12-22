import { bookableIds, getProperty } from './properties.js';
import { fetchOtaBlocked } from './availability.js';
import { claimDailyJob, getBooking, updateBooking, logEvent, sentFlags, markSent } from './db.js';
import { chargeSavedCard, createDepositHold, cancelPaymentIntent } from './stripe.js';
import { sendEmail } from './email.js';
import { adminLink, payBalanceLink } from './links.js';
import { alertOwnerConflict, notifyBalancePaid } from './service.js';
import { sendGuestMessage, loadCodeContext, missingCodes, missingCodesMessage } from './guest-messages.js';
import * as T from './templates.js';
import { nowIso, todayCentral, centralHour, pricing } from './util.js';

const GRACE_ATTEMPTS = 4; // day of due date + 3 retry days
const GRACE_DAYS = 3;
const HOLD_REAUTH_DAYS = 6;

async function safely(name, fn) {
    try {
        await fn();
    } catch (e) {
        console.error(`job ${name} failed`, e && e.stack ? e.stack : e);
    }
}

export async function runScheduled(env, now = new Date()) {
    await safely('expire-holds', () => expireHolds(env));
    await safely('poll-calendars', () => pollCalendars(env));
    if (centralHour(now) >= 9) {
        const today = todayCentral(now);
        if (await claimDailyJob(env, 'daily', today)) {
            await safely('balances', () => chargeBalances(env, today));
            await safely('transfer-balances', () => remindTransferBalances(env, today));
            await safely('transfer-deposits', () => remindTransferDeposits(env, today));
            await safely('deposit-holds', () => manageDepositHolds(env, today));
            await safely('guest-messages', () => sendGuestMessages(env, today));
            await safely('missing-codes', () => alertMissingCodes(env, today));
            if (today.endsWith('-01')) await safely('tax-report', () => sendTaxReport(env, today));
        }
    }
}

async function expireHolds(env) {
    // 10 min of grace so a slightly late Stripe webhook still finds a pending row.
    const cutoff = new Date(Date.now() - 10 * 60000).toISOString();
    await env.DB
        .prepare("UPDATE bookings SET status = 'expired', hold_expires_at = NULL WHERE status = 'pending_payment' AND hold_expires_at < ?")
        .bind(cutoff)
        .run();
}

/**
 * Every 15 min: read the OTA feeds (keeps the cached copy fresh) and look for blocks that appear on
 * nights of a confirmed direct booking. Email only. Never cancels or refunds anything.
 */
async function pollCalendars(env) {
    const today = todayCentral();
    for (const propertyId of bookableIds()) {
        const ota = await fetchOtaBlocked(env, propertyId);
        if (!ota.ok) {
            if (await claimDailyJob(env, `ota-problem-${propertyId}`, today)) {
                const mail = T.ownerAlert(
                    `Calendar sync problem: ${getProperty(propertyId).title}`,
                    'The Worker could not read one or more Airbnb / VRBO / Booking.com calendar feeds and has no recent copy. Online booking for this condo pauses until the feeds work again.',
                    ota.problems.map((p, i) => [`Problem ${i + 1}`, p])
                );
                await sendEmail(env, { to: env.OWNER_EMAIL, ...mail });
            }
            continue;
        }
        const rows = await env.DB
            .prepare("SELECT * FROM bookings WHERE property_id = ? AND status = 'confirmed' AND check_out >= ?")
            .bind(propertyId, today)
            .all();
        for (const b of rows.results || []) {
            const nights = pricing.nightsList(b.check_in, b.check_out).filter((d) => ota.dates.has(d));
            if (nights.length) await alertOwnerConflict(env, null, b, nights);
        }
    }
}

// ---------------------------------------------------------------- balances (card)
async function chargeBalances(env, today) {
    const rows = await env.DB
        .prepare(
            `SELECT * FROM bookings
             WHERE status = 'confirmed' AND payment_method = 'card' AND balance_cents > 0
               AND balance_status IN ('scheduled','failed')
               AND balance_due_date <= ? AND check_in > ?
               AND (balance_last_attempt IS NULL OR substr(balance_last_attempt, 1, 10) < ?)`
        )
        .bind(today, today, today)
        .all();
    for (const b of rows.results || []) {
        await safely(`balance ${b.id}`, () => chargeOneBalance(env, b));
    }
}

async function chargeOneBalance(env, b) {
    const property = getProperty(b.property_id);
    const attempt = b.balance_attempts + 1;
    let ok = false;
    let reason = 'no saved card';
    let chargeId = null;
    if (b.stripe_customer_id && b.stripe_payment_method_id) {
        const res = await chargeSavedCard(env, {
            bookingId: b.id,
            amountCents: b.balance_cents,
            customerId: b.stripe_customer_id,
            paymentMethodId: b.stripe_payment_method_id,
            description: `${property.title} balance (${b.id})`,
            attempt
        });
        if (res.ok && res.data.status === 'succeeded') {
            ok = true;
            chargeId = res.data.id || null;
        } else reason = (res.data && res.data.error && res.data.error.message) || (res.data && res.data.status) || `HTTP ${res.status}`;
    }
    if (ok) {
        await updateBooking(env, b.id, {
            balance_status: 'paid',
            balance_attempts: attempt,
            balance_last_attempt: nowIso(),
            paid_cents: b.paid_cents + b.balance_cents,
            balance_payment_intent_id: chargeId
        });
        await logEvent(env, b.id, 'balance_charged', { attempt });
        await notifyBalancePaid(env, await getBooking(env, b.id));
        return;
    }
    await updateBooking(env, b.id, { balance_status: 'failed', balance_attempts: attempt, balance_last_attempt: nowIso() });
    await logEvent(env, b.id, 'balance_failed', { attempt, reason });
    const fresh = await getBooking(env, b.id);
    if (attempt >= GRACE_ATTEMPTS) {
        await updateBooking(env, b.id, { status: 'cancelled', cancelled_at: nowIso(), cancel_reason: 'balance_failed', balance_status: 'failed' });
        await logEvent(env, b.id, 'cancelled', { reason: 'balance_failed' });
        const owner = T.ownerBookingAlert(
            'CANCELLED (balance not paid)',
            property,
            fresh,
            `The ${pricing.formatMoney(b.balance_cents)} balance could not be charged after ${GRACE_ATTEMPTS} tries, so the booking was cancelled and the dates released. Decide on any refund of the ${pricing.formatMoney(b.paid_cents)} already paid under your policy (the guest was told the Stripe card fee is deducted from card refunds). Last error: ${reason}`,
            [],
            await adminLink(env, null, b.id)
        );
        await Promise.all([
            sendEmail(env, { to: b.guest_email, replyTo: env.OWNER_EMAIL, ...T.guestBalanceCancelled(property, fresh) }),
            sendEmail(env, { to: env.OWNER_EMAIL, replyTo: b.guest_email, ...owner })
        ]);
        return;
    }
    const link = await payBalanceLink(env, null, b.id);
    const owner = T.ownerBookingAlert(
        `Balance failed (try ${attempt} of ${GRACE_ATTEMPTS})`,
        property,
        fresh,
        `The card on file was declined for the ${pricing.formatMoney(b.balance_cents)} balance. The guest was emailed a link to pay with another card, and we retry daily. Reason: ${reason}`,
        [],
        await adminLink(env, null, b.id)
    );
    await Promise.all([
        sendEmail(env, { to: b.guest_email, replyTo: env.OWNER_EMAIL, ...T.guestBalanceFailed(property, fresh, link, GRACE_DAYS) }),
        sendEmail(env, { to: env.OWNER_EMAIL, replyTo: b.guest_email, ...owner })
    ]);
}

// ---------------------------------------------------------------- balances (transfer)
async function remindTransferBalances(env, today) {
    const rows = await env.DB
        .prepare(
            `SELECT * FROM bookings
             WHERE status = 'confirmed' AND payment_method = 'transfer' AND balance_cents > 0
               AND balance_status = 'manual' AND balance_due_date <= ? AND check_in > ?`
        )
        .bind(today, today)
        .all();
    for (const b of rows.results || []) {
        await safely(`transfer-balance ${b.id}`, async () => {
            const flags = sentFlags(b);
            const property = getProperty(b.property_id);
            const overdueDays = pricing.diffDays(b.balance_due_date, today);
            if (!flags.balance_reminder_1) {
                await sendEmail(env, { to: b.guest_email, replyTo: env.OWNER_EMAIL, ...T.guestTransferBalanceReminder(property, b) });
                await markSent(env, b, 'balance_reminder_1');
            } else if (overdueDays >= 3 && !flags.balance_reminder_2) {
                await sendEmail(env, { to: b.guest_email, replyTo: env.OWNER_EMAIL, ...T.guestTransferBalanceReminder(property, b) });
                await markSent(env, b, 'balance_reminder_2');
            } else if (overdueDays >= 5 && !flags.balance_owner_alert) {
                const mail = T.ownerBookingAlert(
                    'Transfer balance still unpaid',
                    property,
                    b,
                    `The guest has not paid the ${pricing.formatMoney(b.balance_cents)} balance (due ${b.balance_due_date}). Nothing was cancelled.`,
                    [],
                    await adminLink(env, null, b.id)
                );
                await sendEmail(env, { to: env.OWNER_EMAIL, ...mail });
                await markSent(env, b, 'balance_owner_alert');
            }
        });
    }
}

// ---------------------------------------------------------------- refundable deposit (transfer)
/**
 * Transfer guests send the refundable deposit themselves, due 2 days before check-in. One reminder goes out once,
 * from 5 days before check-in (3 days of notice). Nothing is held or charged automatically.
 */
async function remindTransferDeposits(env, today) {
    const rows = await env.DB
        .prepare(
            `SELECT * FROM bookings
             WHERE status = 'confirmed' AND payment_method = 'transfer' AND security_deposit_cents > 0
               AND check_in > ? AND check_in <= ?`
        )
        .bind(today, pricing.addDays(today, 5))
        .all();
    for (const b of rows.results || []) {
        await safely(`transfer-deposit ${b.id}`, async () => {
            if (sentFlags(b).deposit_reminder) return;
            const res = await sendEmail(env, { to: b.guest_email, replyTo: env.OWNER_EMAIL, ...T.guestTransferDepositReminder(getProperty(b.property_id), b) });
            if (res && res.ok) {
                await markSent(env, b, 'deposit_reminder');
                await logEvent(env, b.id, 'deposit_reminder', {});
            }
        });
    }
}

// ---------------------------------------------------------------- damage deposit holds (card)
async function manageDepositHolds(env, today) {
    // Place
    const place = await env.DB
        .prepare(
            `SELECT * FROM bookings
             WHERE status = 'confirmed' AND payment_method = 'card' AND security_deposit_cents > 0
               AND deposit_hold_status IN ('none','failed')
               AND check_in <= ? AND check_out > ?`
        )
        .bind(pricing.addDays(today, 2), today)
        .all();
    for (const b of place.results || []) {
        await safely(`hold ${b.id}`, async () => {
            const res = await placeHold(env, b, `a${b.balance_attempts}-${today}`);
            const property = getProperty(b.property_id);
            if (res.ok) {
                await updateBooking(env, b.id, { deposit_hold_status: 'held', deposit_hold_pi: res.id, deposit_hold_at: nowIso() });
                await logEvent(env, b.id, 'hold_placed', {});
                await sendEmail(env, { to: b.guest_email, replyTo: env.OWNER_EMAIL, ...T.guestDepositHold(property, b) });
                await sendEmail(env, { to: env.OWNER_EMAIL, ...T.ownerDepositHold(property, b, 'placed', await adminLink(env, null, b.id)) });
            } else {
                await updateBooking(env, b.id, { deposit_hold_status: 'failed' });
                await logEvent(env, b.id, 'hold_failed', { reason: res.reason });
                const flags = sentFlags(b);
                if (!flags[`hold_fail_${today}`]) {
                    const mail = T.ownerBookingAlert(
                        'Deposit hold failed',
                        property,
                        b,
                        `The ${pricing.formatMoney(b.security_deposit_cents)} damage deposit hold could not be placed on the guest's card. We retry daily. Reason: ${res.reason}`,
                        [],
                        await adminLink(env, null, b.id)
                    );
                    await sendEmail(env, { to: env.OWNER_EMAIL, ...mail });
                    await markSent(env, b, `hold_fail_${today}`);
                }
            }
        });
    }

    // Re-authorise long stays (card holds can expire after about 7 days)
    const held = await env.DB
        .prepare("SELECT * FROM bookings WHERE status = 'confirmed' AND deposit_hold_status = 'held' AND deposit_hold_pi IS NOT NULL")
        .all();
    for (const b of held.results || []) {
        await safely(`hold-maint ${b.id}`, async () => {
            const releaseDay = pricing.addDays(b.check_out, 2);
            if (today >= releaseDay) {
                await cancelPaymentIntent(env, b.deposit_hold_pi);
                await updateBooking(env, b.id, { deposit_hold_status: 'released' });
                await logEvent(env, b.id, 'hold_released', {});
                await sendEmail(env, { to: b.guest_email, replyTo: env.OWNER_EMAIL, ...T.guestDepositReleased(getProperty(b.property_id), b) });
                await sendEmail(env, { to: env.OWNER_EMAIL, ...T.ownerDepositHold(getProperty(b.property_id), b, 'released', await adminLink(env, null, b.id)) });
                return;
            }
            const ageDays = (Date.now() - Date.parse(b.deposit_hold_at)) / 86400000;
            if (ageDays >= HOLD_REAUTH_DAYS) {
                const res = await placeHold(env, b, `re-${today}`);
                if (res.ok) {
                    await cancelPaymentIntent(env, b.deposit_hold_pi);
                    await updateBooking(env, b.id, { deposit_hold_pi: res.id, deposit_hold_at: nowIso() });
                    await logEvent(env, b.id, 'hold_reauthorised', {});
                } else {
                    await logEvent(env, b.id, 'hold_reauth_failed', { reason: res.reason });
                }
            }
        });
    }

    // Bookings cancelled while a hold exists: release it.
    const orphan = await env.DB
        .prepare("SELECT * FROM bookings WHERE status = 'cancelled' AND deposit_hold_status = 'held' AND deposit_hold_pi IS NOT NULL")
        .all();
    for (const b of orphan.results || []) {
        await cancelPaymentIntent(env, b.deposit_hold_pi);
        await updateBooking(env, b.id, { deposit_hold_status: 'released' });
    }
}

async function placeHold(env, b, nonce) {
    if (!b.stripe_customer_id || !b.stripe_payment_method_id) return { ok: false, reason: 'no saved card' };
    const res = await createDepositHold(env, {
        bookingId: b.id,
        amountCents: b.security_deposit_cents,
        customerId: b.stripe_customer_id,
        paymentMethodId: b.stripe_payment_method_id,
        nonce
    });
    if (res.ok && res.data.status === 'requires_capture') return { ok: true, id: res.data.id };
    return { ok: false, reason: (res.data && res.data.error && res.data.error.message) || (res.data && res.data.status) || `HTTP ${res.status}` };
}

// ---------------------------------------------------------------- guest messages
async function sendGuestMessages(env, today) {
    const rows = await env.DB
        .prepare("SELECT * FROM bookings WHERE status = 'confirmed' AND check_out >= ? AND check_out <= ?")
        .bind(pricing.addDays(today, -6), pricing.addDays(today, 400))
        .all();
    for (const b of rows.results || []) {
        await safely(`messages ${b.id}`, async () => {
            const flags = sentFlags(b);
            const property = getProperty(b.property_id);
            if (!flags.pre_arrival && today >= pricing.addDays(b.check_in, -7) && today < b.check_in) {
                await sendEmail(env, { to: b.guest_email, replyTo: env.OWNER_EMAIL, ...T.guestPreArrival(property, b) });
                const mail = T.ownerBookingAlert(
                    'Send arrival instructions',
                    property,
                    b,
                    `The guest checks in on ${b.check_in}. Open the booking and click "Send check-in info" (add the door code in the note box if there is one).`,
                    [],
                    await adminLink(env, null, b.id)
                );
                await sendEmail(env, { to: env.OWNER_EMAIL, ...mail });
                await markSent(env, b, 'pre_arrival');
            }
            // Day before check-out: the stored departure text (generic reminder if the owner has not written any yet).
            // sendGuestMessage refuses (nothing sent, nothing marked) while the text uses a code placeholder that is still
            // empty, so the cron just skips and tries again the next day; it also attaches the files saved for that message.
            if (!flags.checkout_reminder && today >= pricing.addDays(b.check_out, -1) && today < b.check_out) {
                await sendGuestMessage(env, b, 'checkout', { by: 'auto' });
            }
            // 1 to 5 days after: thank-you + review ask.
            if (!flags.review_request && today >= pricing.addDays(b.check_out, 1) && today <= pricing.addDays(b.check_out, 5)) {
                await sendGuestMessage(env, b, 'thanks', { by: 'auto' });
            }
        });
    }
}

// ---------------------------------------------------------------- access codes not loaded yet
const CODE_ALERT_DAYS = 30; // warn about stays that start within this many days
const CODE_KIND_LABEL = { checkin: 'check-in info', checkout: 'check-out info' };

/**
 * Daily: for each upcoming confirmed booking whose check-in / check-out text uses a code placeholder that has no
 * code for that stay (no monthly schedule row and no single value), email the owner ONCE per booking so the
 * codes get loaded before the guest message goes out. Names the missing codes only; never any code values.
 */
export async function alertMissingCodes(env, today) {
    const rows = (await env.DB
        .prepare("SELECT * FROM bookings WHERE status = 'confirmed' AND check_out >= ? AND check_in <= ? ORDER BY check_in")
        .bind(today, pricing.addDays(today, CODE_ALERT_DAYS))
        .all()).results || [];
    const contexts = new Map();
    for (const b of rows) {
        await safely(`missing-codes ${b.id}`, async () => {
            if (!contexts.has(b.property_id)) contexts.set(b.property_id, await loadCodeContext(env, b.property_id));
            const ctx = contexts.get(b.property_id);
            const flags = sentFlags(b);
            const needed = [];
            if (b.check_in >= today) {
                const keys = await missingCodes(env, b.property_id, 'checkin', { ...ctx, booking: b });
                if (keys.length) needed.push(['checkin', keys]);
            }
            if (!flags.checkout_reminder) {
                const keys = await missingCodes(env, b.property_id, 'checkout', { ...ctx, booking: b });
                if (keys.length) needed.push(['checkout', keys]);
            }
            if (!needed.length) return;
            if (!(await claimDailyJob(env, 'codes-missing', b.id))) return;
            const property = getProperty(b.property_id);
            const mail = T.ownerBookingAlert(
                'Access code not loaded',
                property,
                b,
                'The guest message for this stay needs an access code that is not loaded for the stay dates, so it will not be sent until you add it. Open the Messages page (linked from the setup page) and add the missing code or the monthly codes.',
                needed.map(([kind, keys]) => [`${CODE_KIND_LABEL[kind]} needs`, missingCodesMessage(keys).replace(/^Add the /, '').replace(/ in Messages first\.$/, '')]),
                await adminLink(env, null, b.id)
            );
            const res = await sendEmail(env, { to: env.OWNER_EMAIL, ...mail });
            if (!(res && res.ok)) await env.DB.prepare('DELETE FROM job_runs WHERE name = ? AND run_day = ?').bind('codes-missing', b.id).run();
        });
    }
}

// ---------------------------------------------------------------- monthly tax report
export async function buildTaxReport(env, today) {
    const [y, m] = today.split('-').map(Number);
    const prevYear = m === 1 ? y - 1 : y;
    const prevMonth = m === 1 ? 12 : m - 1;
    const start = `${prevYear}-${String(prevMonth).padStart(2, '0')}-01`;
    const end = pricing.addMonths(start, 1);
    const rows = await env.DB
        .prepare("SELECT * FROM bookings WHERE status = 'confirmed' AND check_in >= ? AND check_in < ? ORDER BY check_in")
        .bind(start, end)
        .all();
    const totals = { subtotal: 0, state: 0, local: 0, county: 0 };
    const lines = (rows.results || []).map((b) => {
        const price = JSON.parse(b.price_json);
        const tb = price.taxBreakdown || {};
        const line = {
            id: b.id,
            condo: getProperty(b.property_id).title,
            stay: `${b.check_in} to ${b.check_out}`,
            subtotal: price.subtotalCents || 0,
            state: tb.state || 0,
            local: tb.local || 0,
            county: tb.county || 0
        };
        for (const k of Object.keys(totals)) totals[k] += line[k];
        return line;
    });
    const monthLabel = new Date(Date.UTC(prevYear, prevMonth - 1, 1)).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    return { monthLabel, lines, totals };
}

async function sendTaxReport(env, today) {
    const { monthLabel, lines, totals } = await buildTaxReport(env, today);
    await sendEmail(env, { to: env.OWNER_EMAIL, ...T.ownerTaxReport(monthLabel, lines, totals) });
}
