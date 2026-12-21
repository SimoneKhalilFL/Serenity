import { hmacHex, timingSafeEqual } from './util.js';

const API = 'https://api.stripe.com/v1';

/** Stripe expects application/x-www-form-urlencoded with bracketed nested keys. */
export function encodeForm(obj, prefix, out) {
    const pairs = out || [];
    for (const [k, v] of Object.entries(obj || {})) {
        if (v === undefined || v === null) continue;
        const key = prefix ? `${prefix}[${k}]` : k;
        if (Array.isArray(v)) {
            v.forEach((item, i) => {
                if (item !== null && typeof item === 'object') encodeForm(item, `${key}[${i}]`, pairs);
                else pairs.push([`${key}[${i}]`, String(item)]);
            });
        } else if (typeof v === 'object') {
            encodeForm(v, key, pairs);
        } else {
            pairs.push([key, String(v)]);
        }
    }
    return out ? pairs : pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

export async function stripeRequest(env, method, path, params, opts = {}) {
    if (!env.STRIPE_SECRET_KEY) {
        return { ok: false, status: 500, data: { error: { message: 'STRIPE_SECRET_KEY is not configured' } } };
    }
    const headers = {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        'Stripe-Version': '2024-06-20'
    };
    let url = `${API}${path}`;
    let body;
    if (method === 'GET') {
        const qs = encodeForm(params);
        if (qs) url += `?${qs}`;
    } else {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        body = encodeForm(params);
    }
    if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
    const res = await fetch(url, { method, headers, body });
    let data = {};
    try {
        data = await res.json();
    } catch {
        /* non-JSON */
    }
    return { ok: res.ok, status: res.status, data };
}

/** Hosted Checkout for the deposit / full amount. Saves the card for later off-session charges. */
export function createCheckoutSession(env, input) {
    const {
        bookingId,
        type,
        amountCents,
        productName,
        description,
        customerEmail,
        customerId,
        saveCard,
        successUrl,
        cancelUrl,
        expiresAtSec
    } = input;
    const params = {
        mode: 'payment',
        client_reference_id: bookingId,
        success_url: successUrl,
        cancel_url: cancelUrl,
        'payment_method_types': ['card'],
        line_items: [
            {
                quantity: 1,
                price_data: {
                    currency: 'usd',
                    unit_amount: amountCents,
                    product_data: { name: productName, description }
                }
            }
        ],
        metadata: { booking_id: bookingId, type },
        payment_intent_data: {
            description: `${productName} (${bookingId})`,
            metadata: { booking_id: bookingId, type },
            ...(saveCard ? { setup_future_usage: 'off_session' } : {})
        },
        expires_at: expiresAtSec
    };
    if (customerId) params.customer = customerId;
    else {
        params.customer_creation = 'always';
        if (customerEmail) params.customer_email = customerEmail;
    }
    return stripeRequest(env, 'POST', '/checkout/sessions', params, { idempotencyKey: `cs-${bookingId}-${type}-${expiresAtSec}` });
}

export function getPaymentIntent(env, id) {
    return stripeRequest(env, 'GET', `/payment_intents/${id}`, {});
}

/**
 * The Stripe processing fee actually charged on a payment: PaymentIntent -> latest_charge -> balance_transaction.fee.
 * Returns { ok: true, feeCents } or { ok: false, message } (never throws). Stripe keeps this fee when the payment is refunded.
 */
export async function getPaymentIntentFee(env, id) {
    const res = await stripeRequest(env, 'GET', `/payment_intents/${id}`, { expand: ['latest_charge.balance_transaction'] });
    if (!res.ok) {
        return { ok: false, message: (res.data && res.data.error && res.data.error.message) || `HTTP ${res.status}` };
    }
    const charge = res.data && res.data.latest_charge;
    const tx = charge && typeof charge === 'object' ? charge.balance_transaction : null;
    if (!tx || typeof tx !== 'object' || !Number.isInteger(tx.fee) || tx.fee < 0) {
        return { ok: false, message: 'Stripe has not reported the processing fee for this payment yet' };
    }
    return { ok: true, feeCents: tx.fee };
}

/** Charge the saved card with no guest present (balance). */
export function chargeSavedCard(env, input) {
    const { bookingId, amountCents, customerId, paymentMethodId, description, attempt } = input;
    return stripeRequest(
        env,
        'POST',
        '/payment_intents',
        {
            amount: amountCents,
            currency: 'usd',
            customer: customerId,
            payment_method: paymentMethodId,
            off_session: true,
            confirm: true,
            description,
            metadata: { booking_id: bookingId, type: 'balance' }
        },
        { idempotencyKey: `balance-${bookingId}-${attempt}` }
    );
}

/** Authorization hold (not captured) for the refundable damage deposit. */
export function createDepositHold(env, input) {
    const { bookingId, amountCents, customerId, paymentMethodId, nonce } = input;
    return stripeRequest(
        env,
        'POST',
        '/payment_intents',
        {
            amount: amountCents,
            currency: 'usd',
            customer: customerId,
            payment_method: paymentMethodId,
            off_session: true,
            confirm: true,
            capture_method: 'manual',
            description: `Refundable damage deposit hold (${bookingId})`,
            payment_method_options: { card: { request_extended_authorization: 'if_available' } },
            metadata: { booking_id: bookingId, type: 'deposit_hold' }
        },
        { idempotencyKey: `hold-${bookingId}-${nonce}` }
    );
}

export function cancelPaymentIntent(env, id) {
    return stripeRequest(env, 'POST', `/payment_intents/${id}/cancel`, {});
}

export function capturePaymentIntent(env, id, amountCents) {
    return stripeRequest(env, 'POST', `/payment_intents/${id}/capture`, { amount_to_capture: amountCents });
}

/** Refund (part of) a card payment. The idempotency key makes a double click or page refresh harmless. */
export function createRefund(env, input) {
    const { bookingId, paymentIntentId, amountCents, idempotencyKey } = input;
    return stripeRequest(
        env,
        'POST',
        '/refunds',
        { payment_intent: paymentIntentId, amount: amountCents, metadata: { booking_id: bookingId } },
        { idempotencyKey }
    );
}

/** Verify a Stripe webhook. Returns the parsed event or null. */
export async function verifyStripeWebhook(env, rawBody, sigHeader, nowSec) {
    if (!env.STRIPE_WEBHOOK_SECRET || !sigHeader) return null;
    const parts = {};
    for (const piece of String(sigHeader).split(',')) {
        const idx = piece.indexOf('=');
        if (idx > 0) {
            const k = piece.slice(0, idx).trim();
            (parts[k] = parts[k] || []).push(piece.slice(idx + 1).trim());
        }
    }
    const t = parts.t && parts.t[0];
    const sigs = parts.v1 || [];
    if (!t || sigs.length === 0) return null;
    const now = nowSec || Math.floor(Date.now() / 1000);
    if (Math.abs(now - Number(t)) > 300) return null;
    const expected = await hmacHex(env.STRIPE_WEBHOOK_SECRET, `${t}.${rawBody}`);
    if (!sigs.some((s) => timingSafeEqual(s, expected))) return null;
    try {
        return JSON.parse(rawBody);
    } catch {
        return null;
    }
}
