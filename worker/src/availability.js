import { parseIcsBlockedNights } from './ical.js';
import { listBlockingBookings } from './db.js';
import { nowIso, safeJsonParse, pricing } from './util.js';

const PRICE_CACHE_MS = 10 * 60 * 1000;
const OTA_CACHE_MAX_AGE_MS = 90 * 60 * 1000;
const priceCache = new Map(); // propertyId -> { at, data }

/** PriceLabs day prices + min-stay map, published by the site's own sync workflow. */
export async function loadPrices(env, propertyId) {
    const hit = priceCache.get(propertyId);
    if (hit && Date.now() - hit.at < PRICE_CACHE_MS) return hit.data;
    let data = { prices: {}, minStay: {} };
    try {
        const res = await fetch(`${env.SITE_URL}/data/pricing-${propertyId}.json`, { cf: { cacheTtl: 300 } });
        if (res.ok) {
            const json = await res.json();
            data = {
                prices: json && typeof json.prices === 'object' && json.prices ? json.prices : {},
                minStay: json && typeof json.minStay === 'object' && json.minStay ? json.minStay : {}
            };
        }
    } catch {
        /* fall back to config seasonal rates */
    }
    priceCache.set(propertyId, { at: Date.now(), data });
    return data;
}

function feedUrlsFor(env, propertyId) {
    const parsed = safeJsonParse(env.CALENDAR_FEEDS_JSON || '', null);
    const entry = parsed && parsed.listings && parsed.listings[String(propertyId)];
    const feeds = entry && Array.isArray(entry.feeds) ? entry.feeds : [];
    return feeds.filter((u) => typeof u === 'string' && u.trim());
}

async function fetchText(url, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(url, { redirect: 'follow', signal: ctrl.signal, headers: { 'User-Agent': 'StayAtFlorida-booking/1.0' } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.text();
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Nights blocked on Airbnb / VRBO / Booking.com.
 * Live fetch of every OTA feed. A failed feed falls back to its last good copy (up to 90 min old).
 * Returns { ok, dates:Set, mode, problems:[] }. ok=false means we cannot be sure => do not take a booking.
 */
export async function fetchOtaBlocked(env, propertyId) {
    const urls = feedUrlsFor(env, propertyId);
    const dates = new Set();
    const problems = [];
    if (urls.length === 0) {
        // No feed secret configured: use the site's synced availability file (up to ~30 min old).
        try {
            const res = await fetch(`${env.SITE_URL}/data/availability-${propertyId}.json`, { cf: { cacheTtl: 60 } });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const json = await res.json();
            (json.unavailableDates || []).forEach((d) => dates.add(d));
            return { ok: true, dates, mode: 'site-data', problems };
        } catch (e) {
            return { ok: false, dates, mode: 'site-data', problems: [`site availability file: ${e.message}`] };
        }
    }
    let ok = true;
    for (let i = 0; i < urls.length; i++) {
        const key = `${propertyId}:${i}`;
        try {
            const text = await fetchText(urls[i], 8000);
            const nights = parseIcsBlockedNights(text);
            nights.forEach((d) => dates.add(d));
            await env.DB
                .prepare('INSERT INTO ota_cache (feed_key, dates_json, fetched_at) VALUES (?, ?, ?) ON CONFLICT(feed_key) DO UPDATE SET dates_json = excluded.dates_json, fetched_at = excluded.fetched_at')
                .bind(key, JSON.stringify(nights), nowIso())
                .run();
        } catch (e) {
            const cached = await env.DB.prepare('SELECT dates_json, fetched_at FROM ota_cache WHERE feed_key = ?').bind(key).first();
            const age = cached ? Date.now() - Date.parse(cached.fetched_at) : Infinity;
            if (cached && age <= OTA_CACHE_MAX_AGE_MS) {
                safeJsonParse(cached.dates_json, []).forEach((d) => dates.add(d));
                problems.push(`feed ${i + 1} failed (${e.message}); used copy from ${Math.round(age / 60000)} min ago`);
            } else {
                ok = false;
                problems.push(`feed ${i + 1} failed (${e.message}) and no recent copy`);
            }
        }
    }
    return { ok, dates, mode: 'live', problems };
}

/** All blocked nights: OTA feeds + our own confirmed or in-progress direct bookings. */
export async function getBlockedNights(env, propertyId, opts = {}) {
    const ota = await fetchOtaBlocked(env, propertyId);
    const direct = await listBlockingBookings(env, propertyId, { excludeId: opts.excludeId });
    const directNights = new Set();
    for (const b of direct) pricing.nightsList(b.check_in, b.check_out).forEach((d) => directNights.add(d));
    const blocked = new Set([...ota.dates, ...directNights]);
    return { ok: ota.ok, blocked, ota, directNights, problems: ota.problems };
}

export function firstBlockedNight(blocked, checkIn, checkOut) {
    for (const d of pricing.nightsList(checkIn, checkOut)) {
        if (blocked.has(d)) return d;
    }
    return null;
}

/**
 * Insert a booking row only if no other direct booking overlaps (atomic in D1).
 * Returns true when the row was inserted.
 */
export async function insertBlockingBookingAtomic(env, fields) {
    const cols = Object.keys(fields);
    const placeholders = cols.map(() => '?').join(', ');
    const sql = `INSERT INTO bookings (${cols.join(', ')})
        SELECT ${placeholders}
        WHERE NOT EXISTS (
            SELECT 1 FROM bookings
            WHERE property_id = ?
              AND (status = 'confirmed' OR (status = 'pending_payment' AND hold_expires_at > ?))
              AND check_in < ? AND check_out > ?
        )`;
    const res = await env.DB
        .prepare(sql)
        .bind(...cols.map((c) => fields[c]), fields.property_id, nowIso(), fields.check_out, fields.check_in)
        .run();
    return !!(res.meta && res.meta.changes > 0);
}
