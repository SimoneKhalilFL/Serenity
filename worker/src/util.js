import pricing from '../../shared/booking-pricing.js';

const encoder = new TextEncoder();

export function bytesToHex(buf) {
    return Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
}

export async function hmacHex(secret, message) {
    const key = await crypto.subtle.importKey(
        'raw',
        encoder.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
    return bytesToHex(sig);
}

export function timingSafeEqual(a, b) {
    const x = String(a);
    const y = String(b);
    if (x.length !== y.length) return false;
    let diff = 0;
    for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
    return diff === 0;
}

const ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function randomBookingId() {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    let out = 'SAF-';
    for (const b of bytes) out += ID_ALPHABET[b % ID_ALPHABET.length];
    return out;
}

export function nowIso() {
    return new Date().toISOString();
}

export function todayCentral(now) {
    return pricing.todayInTz(now || new Date(), pricing.TIMEZONE);
}

/** Current hour (0-23) in Central time. */
export function centralHour(now) {
    const h = new Intl.DateTimeFormat('en-US', {
        timeZone: pricing.TIMEZONE,
        hour: '2-digit',
        hour12: false
    }).format(now || new Date());
    return Number(h) % 24;
}

export function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function fmtMoney(cents) {
    return pricing.formatMoney(cents);
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export function fmtDateLong(ymd) {
    const [y, m, d] = ymd.split('-').map(Number);
    return `${MONTHS[m - 1]} ${d}, ${y}`;
}

export function jsonResponse(data, status = 200, headers = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }
    });
}

export function htmlResponse(html, status = 200) {
    return new Response(html, {
        status,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Robots-Tag': 'noindex, nofollow',
            'Referrer-Policy': 'no-referrer'
        }
    });
}

export function base64FromBytes(bytes) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
}

export function safeJsonParse(text, fallback) {
    try {
        return JSON.parse(text);
    } catch {
        return fallback;
    }
}

export function isEmail(s) {
    return typeof s === 'string' && s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

export { pricing };
