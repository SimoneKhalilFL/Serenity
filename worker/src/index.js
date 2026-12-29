import { jsonResponse, htmlResponse, escapeHtml, pricing } from './util.js';
import { getProperty, bookableIds } from './properties.js';
import { listBlockingBookings, listConfirmedForIcal, getBooking, logEvent } from './db.js';
import { buildIcs } from './ical.js';
import { checkToken, icalLink } from './links.js';
import { verifyStripeWebhook, createCheckoutSession } from './stripe.js';
import { sendEmail } from './email.js';
import * as T from './templates.js';
import { adminLink } from './links.js';
import { handleAdmin } from './admin.js';
import { handleSubscribe, handleUnsubscribe } from './subscribers.js';
import { runScheduled } from './cron.js';
import { quoteFor, createBooking, onDepositPaid, onBalancePaid, onCheckoutExpired } from './service.js';

function corsHeaders(env, request) {
    const origin = request.headers.get('Origin') || '';
    const allowed =
        origin === env.SITE_ORIGIN ||
        (env.ALLOW_LOCAL === '1' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));
    if (!allowed) return {};
    return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
        Vary: 'Origin'
    };
}

function withCors(env, request, response) {
    const extra = corsHeaders(env, request);
    for (const [k, v] of Object.entries(extra)) response.headers.set(k, v);
    return response;
}

async function readJson(request) {
    try {
        const text = await request.text();
        if (text.length > 20000) return null;
        return JSON.parse(text);
    } catch {
        return null;
    }
}

async function handleQuote(env, request, url) {
    let body = {};
    if (request.method === 'POST') body = (await readJson(request)) || {};
    const propertyId = Number(body.propertyId || url.searchParams.get('propertyId'));
    const checkIn = String(body.checkIn || url.searchParams.get('checkIn') || '');
    const checkOut = String(body.checkOut || url.searchParams.get('checkOut') || '');
    const q = await quoteFor(env, propertyId, checkIn, checkOut, {});
    if (q.error) return jsonResponse({ ok: false, ...q.error }, q.error.status);
    return jsonResponse({ ok: true, quote: q.quote, today: q.today });
}

async function handleAvailability(env, propertyId) {
    if (!getProperty(propertyId)) return jsonResponse({ ok: false, message: 'Unknown property.' }, 404);
    const direct = await listBlockingBookings(env, propertyId);
    const nights = new Set();
    for (const b of direct) pricing.nightsList(b.check_in, b.check_out).forEach((d) => nights.add(d));
    return jsonResponse({ ok: true, propertyId, dates: Array.from(nights).sort() }, 200, { 'Cache-Control': 'public, max-age=30' });
}

async function handleIcal(env, request, propertyId, token) {
    if (!bookableIds().includes(propertyId) || !(await checkToken(env, 'ical', String(propertyId), token))) {
        return new Response('Not found', { status: 404 });
    }
    const property = getProperty(propertyId);
    const bookings = await listConfirmedForIcal(env, propertyId);
    const ics = buildIcs(`${property.title} direct bookings`, bookings, undefined, { placeholderWhenEmpty: true });
    return new Response(request.method === 'HEAD' ? null : ics, {
        headers: { 'Content-Type': 'text/calendar', 'Cache-Control': 'public, max-age=300' }
    });
}

async function handleStripeWebhook(env, request) {
    const raw = await request.text();
    const event = await verifyStripeWebhook(env, raw, request.headers.get('Stripe-Signature'));
    if (!event) return new Response('Bad signature', { status: 400 });
    const obj = event.data && event.data.object;
    try {
        if (event.type === 'checkout.session.completed') {
            const type = obj.metadata && obj.metadata.type;
            if (type === 'balance') await onBalancePaid(env, request, obj);
            else await onDepositPaid(env, request, obj);
        } else if (event.type === 'checkout.session.expired') {
            await onCheckoutExpired(env, obj);
        } else if (event.type === 'charge.dispute.created') {
            let bookingId = obj.metadata && obj.metadata.booking_id;
            let booking = bookingId ? await getBooking(env, bookingId) : null;
            if (!booking && obj.payment_intent) {
                // Stripe's dispute object rarely carries our metadata: find the booking by the disputed payment so the alert names the guest.
                booking = await env.DB
                    .prepare('SELECT * FROM bookings WHERE stripe_payment_intent_id = ? OR balance_payment_intent_id = ? LIMIT 1')
                    .bind(String(obj.payment_intent), String(obj.payment_intent))
                    .first();
                if (booking) bookingId = booking.id;
            }
            const intro = `A card dispute (chargeback) was opened for ${pricing.formatMoney(obj.amount || 0)}. Respond with evidence in Stripe before the deadline. The signed agreement PDF is stored with the booking.`;
            const property = booking ? getProperty(booking.property_id) : null;
            const mail =
                booking && property
                    ? T.ownerBookingAlert('DISPUTE OPENED, respond in Stripe', property, booking, intro, [['Charge', obj.charge || '']], await adminLink(env, request, booking.id))
                    : T.ownerAlert('DISPUTE OPENED: respond in Stripe', intro, [['Charge', escapeHtml(obj.charge || '')]], null);
            await sendEmail(env, { to: env.OWNER_EMAIL, ...mail });
            await logEvent(env, bookingId, 'dispute', { amount: obj.amount, reason: obj.reason });
        }
    } catch (e) {
        console.error('webhook handler error', e && e.stack ? e.stack : e);
        // 500 makes Stripe retry, and every handler is idempotent.
        return new Response('Handler error', { status: 500 });
    }
    return new Response('ok');
}

async function handlePayBalance(env, request, id, token) {
    const booking = await getBooking(env, id);
    if (!booking || !(await checkToken(env, 'pay', id, token))) {
        return htmlResponse('<p style="font-family:Arial;padding:24px">This link is not valid. Please call (281) 706-1652.</p>', 404);
    }
    if (booking.balance_status === 'paid' || booking.balance_cents <= 0) {
        return htmlResponse('<p style="font-family:Arial;padding:24px">This balance is already paid. Thank you!</p>');
    }
    if (booking.status !== 'confirmed') {
        return htmlResponse('<p style="font-family:Arial;padding:24px">This reservation is no longer active. Please call (281) 706-1652.</p>', 410);
    }
    const property = getProperty(booking.property_id);
    const base = String(env.SITE_URL).replace(/\/$/, '');
    const session = await createCheckoutSession(env, {
        bookingId: booking.id,
        type: 'balance',
        amountCents: booking.balance_cents,
        productName: `${property.title}: balance (${booking.check_in} to ${booking.check_out})`,
        description: 'Remaining balance for your stay.',
        customerEmail: booking.guest_email,
        customerId: booking.stripe_customer_id || undefined,
        saveCard: true,
        successUrl: `${base}/?booking=balance-paid&id=${booking.id}`,
        cancelUrl: `${base}/?booking=balance-cancelled&id=${booking.id}`,
        expiresAtSec: Math.floor(Date.now() / 1000) + 31 * 60
    });
    if (!session.ok || !session.data.url) {
        return htmlResponse('<p style="font-family:Arial;padding:24px">Payment is unavailable right now. Please call (281) 706-1652.</p>', 502);
    }
    return Response.redirect(session.data.url, 303);
}

async function route(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') return new Response(null, { status: 204 });

    if (path === '/api/health') return jsonResponse({ ok: true, time: new Date().toISOString() });

    if (path === '/api/quote' && (request.method === 'POST' || request.method === 'GET')) return handleQuote(env, request, url);

    if (path === '/api/subscribe' && request.method === 'POST') return handleSubscribe(env, request);

    let um = /^\/unsubscribe\/(\d+)$/.exec(path);
    if (um && (request.method === 'GET' || request.method === 'POST')) return handleUnsubscribe(env, request, um[1], url.searchParams.get('t') || '');

    if (path === '/api/book' && request.method === 'POST') {
        if (!env.LINK_SECRET || !env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET) {
            return jsonResponse({ ok: false, code: 'not_configured', message: 'Online booking is not available right now. Please call (281) 706-1652.' }, 503);
        }
        const body = await readJson(request);
        if (!body) return jsonResponse({ ok: false, code: 'bad_request', message: 'Invalid request.' }, 400);
        const r = await createBooking(env, request, body);
        return jsonResponse(r.json, r.status);
    }

    let m = /^\/api\/availability\/(\d+)$/.exec(path);
    if (m && request.method === 'GET') return handleAvailability(env, Number(m[1]));

    if (path === '/api/webhook/stripe' && request.method === 'POST') return handleStripeWebhook(env, request);

    m = /^\/ical\/(\d+)\/([a-f0-9]+)\.ics$/.exec(path);
    if (m && (request.method === 'GET' || request.method === 'HEAD')) return handleIcal(env, request, Number(m[1]), m[2]);

    m = /^\/pay-balance\/([A-Z0-9-]+)$/.exec(path);
    if (m && request.method === 'GET') return handlePayBalance(env, request, m[1], url.searchParams.get('t') || '');

    if (path.startsWith('/admin/')) return handleAdmin(env, request, url);

    if (path === '/') {
        return htmlResponse(`<p style="font-family:Arial;padding:24px">StayAtFlorida booking service.</p>`);
    }
    return new Response('Not found', { status: 404 });
}

export default {
    async fetch(request, env, ctx) {
        try {
            const response = await route(request, env, ctx);
            return withCors(env, request, response);
        } catch (e) {
            console.error('unhandled', e && e.stack ? e.stack : e);
            return withCors(env, request, jsonResponse({ ok: false, code: 'server_error', message: 'Something went wrong. Please call (281) 706-1652.' }, 500));
        }
    },
    async scheduled(event, env, ctx) {
        ctx.waitUntil(runScheduled(env));
    }
};

export { escapeHtml, icalLink };
