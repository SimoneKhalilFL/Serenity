// Monthly access-code schedule: which code applies to a stay, and what to show a guest whose stay crosses a month change.
// Pure functions only (no D1 here). Real codes live in D1 `property_code_schedule` / `property_codes`, never in the repo.

export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const ymKey = (year, month) => `${Number(year)}-${String(Number(month)).padStart(2, '0')}`;

function parseYmd(ymd) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ''));
    return m ? { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) } : null;
}

function lastNightOf(checkIn, checkOut) {
    const out = parseYmd(checkOut);
    const inn = parseYmd(checkIn);
    if (!out || !inn) return inn;
    const t = Date.UTC(out.y, out.m - 1, out.d) - 86400000;
    const dt = new Date(t);
    const last = { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
    // A zero-night or backwards range still counts as the check-in month.
    return Date.UTC(last.y, last.m - 1, last.d) < Date.UTC(inn.y, inn.m - 1, inn.d) ? inn : last;
}

/** Every {year, month} that has at least one night of the stay (check-in month through the month of the last night). */
export function monthsOfStay(checkIn, checkOut) {
    const first = parseYmd(checkIn);
    if (!first) return [];
    const last = lastNightOf(checkIn, checkOut);
    const out = [];
    let y = first.y;
    let m = first.m;
    for (let guard = 0; guard < 1200; guard++) {
        out.push({ year: y, month: m });
        if (y === last.y && m === last.m) break;
        m += 1;
        if (m > 12) {
            m = 1;
            y += 1;
        }
    }
    return out;
}

const clean = (v) => String(v == null ? '' : v).trim();

/**
 * The code text for one key and one stay.
 * `fallback`: the single value from property_codes ('' if none). `rows`: { 'YYYY-MM': code } for this key.
 *  - Check-in month: the schedule row, else the fallback.
 *  - Later months of the stay: the schedule row. With no row they use the fallback only when the check-in month
 *    also came from the fallback; if the check-in month had a scheduled code we cannot guess the next one (missing).
 * Returns { text, missing }. When any month has no code at all, missing is true and text is ''.
 * A change shows as "1111 (changes to 2222 on February 1)"; further changes: "..., then to 3333 on March 1".
 */
export function resolveStayCode(fallback, rows, checkIn, checkOut) {
    const fb = clean(fallback);
    const sched = rows || {};
    const months = monthsOfStay(checkIn, checkOut);
    if (!months.length) return { text: fb, missing: !fb };
    const firstScheduled = !!clean(sched[ymKey(months[0].year, months[0].month)]);
    const codes = months.map((mo, i) => {
        const row = clean(sched[ymKey(mo.year, mo.month)]);
        if (row) return row;
        return i === 0 || !firstScheduled ? fb : '';
    });
    if (codes.some((c) => !c)) return { text: '', missing: true };
    const changes = [];
    for (let i = 1; i < codes.length; i++) {
        if (codes[i] === codes[i - 1]) continue;
        const mo = months[i];
        const when = `${MONTH_NAMES[mo.month - 1]} 1${mo.year !== months[0].year ? `, ${mo.year}` : ''}`;
        changes.push({ code: codes[i], when });
    }
    if (!changes.length) return { text: codes[0], missing: false };
    const parts = changes.map((c, i) => `${i === 0 ? 'changes to' : 'then to'} ${c.code} on ${c.when}`);
    return { text: `${codes[0]} (${parts.join(', ')})`, missing: false };
}

/**
 * Resolve every code key for one booking.
 * `values`: { key: single value } from property_codes. `schedule`: { key: { 'YYYY-MM': code } }.
 * Returns { values: { key: text }, missing: [keys with no usable code for this stay] }.
 */
export function resolveBookingCodes(values, schedule, booking) {
    const out = { values: {}, missing: [] };
    const keys = new Set([...Object.keys(values || {}), ...Object.keys(schedule || {})]);
    for (const key of keys) {
        const r = resolveStayCode((values || {})[key], (schedule || {})[key], booking.check_in, booking.check_out);
        out.values[key] = r.text;
        if (r.missing) out.missing.push(key);
    }
    return out;
}

/** Does this key have a code (schedule row or single value) for every month from `fromYmd` for `days` days? Returns the months lacking one. */
export function monthsWithoutCode(fallback, rows, fromYmd, days) {
    const from = parseYmd(fromYmd);
    if (!from) return [];
    const end = new Date(Date.UTC(from.y, from.m - 1, from.d) + days * 86400000);
    const endYmd = `${end.getUTCFullYear()}-${String(end.getUTCMonth() + 1).padStart(2, '0')}-${String(end.getUTCDate()).padStart(2, '0')}`;
    const fb = clean(fallback);
    const lacking = [];
    for (const mo of monthsOfStay(fromYmd, endYmd)) {
        if (!clean((rows || {})[ymKey(mo.year, mo.month)]) && !fb) lacking.push(mo);
    }
    return lacking;
}

/** "Jan-Dec", "Jan-Mar, Jun" or "none" for the months (1-12) that have a code in one year. */
export function describeMonths(monthNumbers) {
    const ms = [...new Set(monthNumbers)].filter((m) => m >= 1 && m <= 12).sort((a, b) => a - b);
    if (!ms.length) return 'none';
    const runs = [];
    for (const m of ms) {
        const last = runs[runs.length - 1];
        if (last && last[1] === m - 1) last[1] = m;
        else runs.push([m, m]);
    }
    const label = (r) => (r[0] === r[1] ? MONTH_SHORT[r[0] - 1] : `${MONTH_SHORT[r[0] - 1]}-${MONTH_SHORT[r[1] - 1]}`);
    return runs.map(label).join(', ');
}
