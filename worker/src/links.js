import { hmacHex, timingSafeEqual } from './util.js';

function secretOf(env) {
    return env.LINK_SECRET || '';
}

export async function makeToken(env, purpose, id) {
    const full = await hmacHex(secretOf(env), `${purpose}:${id}`);
    return full.slice(0, 40);
}

export async function checkToken(env, purpose, id, token) {
    if (!secretOf(env) || !token) return false;
    const expected = await makeToken(env, purpose, id);
    return timingSafeEqual(expected, String(token));
}

export function workerBase(env, request) {
    if (env.WORKER_URL) return String(env.WORKER_URL).replace(/\/$/, '');
    if (request) return new URL(request.url).origin;
    return '';
}

/** Owner page for one booking: mark paid, cancel, charge/release deposit. */
export async function adminLink(env, request, bookingId) {
    const t = await makeToken(env, 'admin', bookingId);
    return `${workerBase(env, request)}/admin/b/${bookingId}?t=${t}`;
}

/** Guest link to pay a failed balance with a fresh Stripe page. */
export async function payBalanceLink(env, request, bookingId) {
    const t = await makeToken(env, 'pay', bookingId);
    return `${workerBase(env, request)}/pay-balance/${bookingId}?t=${t}`;
}

/** Secret iCal URL for a property (paste once into Airbnb / VRBO / Booking.com). */
export async function icalLink(env, request, propertyId) {
    const t = await makeToken(env, 'ical', String(propertyId));
    return `${workerBase(env, request)}/ical/${propertyId}/${t}.ics`;
}
