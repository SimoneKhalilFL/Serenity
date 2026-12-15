import pricing from '../../shared/booking-pricing.js';

/** Unfold RFC 5545 folded lines. */
function unfold(text) {
    return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n[ \t]/g, '');
}

function icsDate(value) {
    // 20260704 | 20260704T150000Z | 20260704T150000
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(value || '');
    return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/**
 * Blocked nights from an OTA iCal feed. Each VEVENT blocks [DTSTART, DTEND).
 * Cancelled events are skipped. Recurring events are not expanded (OTA feeds do not use them).
 */
export function parseIcsBlockedNights(text) {
    const blocked = new Set();
    const lines = unfold(text).split('\n');
    let inEvent = false;
    let start = null;
    let end = null;
    let cancelled = false;
    for (const raw of lines) {
        const line = raw.trim();
        if (line === 'BEGIN:VEVENT') {
            inEvent = true;
            start = null;
            end = null;
            cancelled = false;
        } else if (line === 'END:VEVENT') {
            if (inEvent && !cancelled && start) {
                let e = end;
                if (!e || e <= start) e = pricing.addDays(start, 1);
                for (const d of pricing.nightsList(start, e)) blocked.add(d);
            }
            inEvent = false;
        } else if (inEvent) {
            const idx = line.indexOf(':');
            if (idx < 0) continue;
            const name = line.slice(0, idx).split(';')[0].toUpperCase();
            const value = line.slice(idx + 1);
            if (name === 'DTSTART') start = icsDate(value);
            else if (name === 'DTEND') end = icsDate(value);
            else if (name === 'STATUS' && value.trim().toUpperCase() === 'CANCELLED') cancelled = true;
        }
    }
    return Array.from(blocked).sort();
}

function stamp(d) {
    return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

/** Our own direct bookings as an iCal feed that Airbnb / VRBO / Booking.com import. */
export function buildIcs(calendarName, bookings, now, options = {}) {
    const lines = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//StayAtFlorida//Direct Bookings//EN',
        'CALSCALE:GREGORIAN',
        'METHOD:PUBLISH'
    ];
    if (!options.placeholderWhenEmpty) lines.push(`X-WR-CALNAME:${calendarName}`);
    const dtstamp = stamp(now || new Date());
    for (const b of bookings) {
        lines.push(
            'BEGIN:VEVENT',
            `UID:${b.id}@stayatflorida.com`,
            `DTSTAMP:${dtstamp}`,
            `DTSTART;VALUE=DATE:${b.check_in.replace(/-/g, '')}`,
            `DTEND;VALUE=DATE:${b.check_out.replace(/-/g, '')}`,
            'SUMMARY:Reserved (direct booking)',
            'TRANSP:OPAQUE',
            'END:VEVENT'
        );
    }
    if (options.placeholderWhenEmpty && bookings.length === 0) {
        // Some channels (Booking.com) reject a feed with no events. This one-night event is far in the future,
        // outside any booking window, so it blocks nothing in practice. It looks like the channel's own exports.
        lines.push(
            'BEGIN:VEVENT',
            'UID:placeholder@stayatflorida.com',
            `DTSTAMP:${dtstamp}`,
            'DTSTART;VALUE=DATE:20991231',
            'DTEND;VALUE=DATE:21000101',
            'SUMMARY:CLOSED - Not available',
            'END:VEVENT'
        );
    }
    lines.push('END:VCALENDAR');
    return lines.join('\r\n') + '\r\n';
}
