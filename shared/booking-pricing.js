/**
 * Shared booking pricing + rules. Loaded as a plain <script> on the site
 * (exposes window.StayBookingPricing) and imported by the booking Worker
 * (worker/src). Keep this file dependency-free and ES2017.
 *
 * All money here is in integer cents to avoid floating-point drift.
 *
 * Price model (see docs/payments/DIRECT-BOOKING.md):
 *   - "Transfer price" = today's site price (PriceLabs nightly rate + extended-stay
 *     uplift + cleaning fee + tax). Paid by Zelle / Venmo / Cash App.
 *   - "Card price"     = transfer price with 3% built into the nightly rate and the
 *     cleaning fee, then tax on the higher amount. Paid by card on Stripe.
 *   The card price is the price shown; paying by transfer is shown as a discount.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.StayBookingPricing = factory();
    }
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const CARD_UPLIFT = 0.03;
    /** Balance is charged this many days before check-in. Bookings inside it pay in full. */
    const BALANCE_DAYS_BEFORE_CHECKIN = 46;
    const DEPOSIT_FRACTION = 0.5;
    const BOOKABLE_HORIZON_MONTHS = 12;
    const MAX_ONLINE_NIGHTS = 30;
    const TIMEZONE = 'America/Chicago';
    /** State 6% + local 1% + county tourist tax 5% = 12%. */
    const TAX_PARTS = [
        { key: 'state', label: 'Florida sales tax', rate: 0.06 },
        { key: 'local', label: 'Local sales surtax', rate: 0.01 },
        { key: 'county', label: 'County tourist tax', rate: 0.05 }
    ];

    // ---------- date helpers (YYYY-MM-DD strings, UTC math, no DST surprises) ----------
    function isYmd(s) {
        if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
        const ms = parseYmd(s);
        return Number.isFinite(ms) && formatYmd(ms) === s;
    }
    function parseYmd(s) {
        const p = String(s).split('-').map(Number);
        return Date.UTC(p[0], p[1] - 1, p[2]);
    }
    function formatYmd(ms) {
        return new Date(ms).toISOString().slice(0, 10);
    }
    function addDays(ymd, n) {
        return formatYmd(parseYmd(ymd) + n * 86400000);
    }
    function diffDays(fromYmd, toYmd) {
        return Math.round((parseYmd(toYmd) - parseYmd(fromYmd)) / 86400000);
    }
    function addMonths(ymd, months) {
        const p = ymd.split('-').map(Number);
        const first = new Date(Date.UTC(p[0], p[1] - 1 + months, 1));
        const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
        return formatYmd(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(p[2], last)));
    }
    /** Nights occupied by a stay: [checkIn, checkOut). */
    function nightsList(checkIn, checkOut) {
        const out = [];
        for (let d = checkIn; d < checkOut; d = addDays(d, 1)) out.push(d);
        return out;
    }
    /** Today's date (YYYY-MM-DD) in Florida panhandle time (Central). */
    function todayInTz(now, tz) {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: tz || TIMEZONE,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).format(now || new Date());
        return parts; // en-CA => YYYY-MM-DD
    }

    // ---------- pricing ----------
    /** Same rule as app.js getAdjustedRate: PriceLabs day price, else base x seasonal. */
    function rateForDate(ymd, property, prices) {
        const pl = prices && prices[ymd];
        if (typeof pl === 'number' && Number.isFinite(pl)) return Math.round(pl);
        let rate = property.baseNightlyRate;
        const seasons = property.seasonalAdjustments || [];
        for (const a of seasons) {
            if (ymd >= a.startDate && ymd <= a.endDate) {
                rate *= a.adjustment;
                break;
            }
        }
        return Math.round(rate);
    }
    /** Same rule as app.js applyExtendedStayUplift. Dollars in, dollars out. */
    function applyExtendedStayUplift(nightlyTotal, nights, property) {
        const cfg = property.extendedStayUplift;
        if (!cfg || typeof cfg.amount !== 'number' || typeof cfg.thresholdNights !== 'number') return nightlyTotal;
        return nights >= cfg.thresholdNights ? nightlyTotal + cfg.amount : nightlyTotal;
    }

    function priceVariant(nightlyCents, cleaningCents, taxRate) {
        const subtotalCents = nightlyCents + cleaningCents;
        const taxCents = Math.round(subtotalCents * taxRate);
        // Split tax into jurisdictions. Last part takes the rounding remainder.
        const taxBreakdown = {};
        let used = 0;
        TAX_PARTS.forEach((part, i) => {
            const isLast = i === TAX_PARTS.length - 1;
            const amount = isLast ? taxCents - used : Math.round(subtotalCents * part.rate);
            taxBreakdown[part.key] = amount;
            used += amount;
        });
        return {
            nightlyCents,
            cleaningCents,
            subtotalCents,
            taxCents,
            taxBreakdown,
            totalCents: subtotalCents + taxCents
        };
    }

    /**
     * Payment schedule for a total.
     * Inside the balance window (or exactly on the due date) the guest pays in full.
     */
    function paymentSchedule(totalCents, checkIn, today) {
        const balanceDueDate = addDays(checkIn, -BALANCE_DAYS_BEFORE_CHECKIN);
        if (today >= balanceDueDate) {
            return { payNowCents: totalCents, balanceCents: 0, balanceDueDate: null, full: true };
        }
        const payNowCents = Math.ceil(totalCents * DEPOSIT_FRACTION);
        return {
            payNowCents,
            balanceCents: totalCents - payNowCents,
            balanceDueDate,
            full: false
        };
    }

    /**
     * Validate a requested stay. Returns { ok:true } or { ok:false, code, message }.
     * Same-day check-in is never bookable online (guest must call).
     */
    function validateStay(opts) {
        const { checkIn, checkOut, today, prices, minStayMap } = opts;
        if (!isYmd(checkIn) || !isYmd(checkOut)) {
            return { ok: false, code: 'bad_dates', message: 'Please choose valid check-in and check-out dates.' };
        }
        if (checkOut <= checkIn) {
            return { ok: false, code: 'bad_dates', message: 'Check-out must be after check-in.' };
        }
        if (checkIn < today) {
            return { ok: false, code: 'past', message: 'Check-in date is in the past.' };
        }
        if (checkIn === today) {
            return {
                ok: false,
                code: 'same_day',
                message: 'Same-day stays cannot be booked online. Please call (281) 706-1652 to confirm availability.'
            };
        }
        if (checkIn > addMonths(today, BOOKABLE_HORIZON_MONTHS)) {
            return { ok: false, code: 'too_far', message: 'Check-in is more than 12 months away. Please contact us.' };
        }
        const nights = diffDays(checkIn, checkOut);
        if (nights > MAX_ONLINE_NIGHTS) {
            return {
                ok: false,
                code: 'too_long',
                message: `Stays over ${MAX_ONLINE_NIGHTS} nights cannot be booked online. Please call (281) 706-1652.`
            };
        }
        const minStay = minStayMap && minStayMap[checkIn];
        if (typeof minStay === 'number' && minStay > nights) {
            return {
                ok: false,
                code: 'min_stay',
                message: `A ${minStay}-night minimum applies to a check-in on this date.`,
                minStay
            };
        }
        // prices param accepted for future checks; unused today
        void prices;
        return { ok: true, nights };
    }

    /** Full quote: both prices, savings, schedule per method. */
    function computeQuote(opts) {
        const { property, prices, checkIn, checkOut, today } = opts;
        const nights = diffDays(checkIn, checkOut);
        let nightlyDollars = 0;
        for (const d of nightsList(checkIn, checkOut)) {
            nightlyDollars += rateForDate(d, property, prices);
        }
        nightlyDollars = applyExtendedStayUplift(nightlyDollars, nights, property);
        const baseNightlyCents = Math.round(nightlyDollars * 100);
        const baseCleaningCents = Math.round(property.cleaningFee * 100);
        const taxRate = property.taxRate;

        const transfer = priceVariant(baseNightlyCents, baseCleaningCents, taxRate);
        const card = priceVariant(
            Math.round(baseNightlyCents * (1 + CARD_UPLIFT)),
            Math.round(baseCleaningCents * (1 + CARD_UPLIFT)),
            taxRate
        );
        const securityDepositCents = Math.round((typeof property.refundableDamageDeposit === 'number' ? property.refundableDamageDeposit : 300) * 100);
        return {
            propertyId: property.id,
            checkIn,
            checkOut,
            nights,
            card,
            transfer,
            transferSavingsCents: card.totalCents - transfer.totalCents,
            securityDepositCents,
            scheduleCard: paymentSchedule(card.totalCents, checkIn, today),
            scheduleTransfer: paymentSchedule(transfer.totalCents, checkIn, today)
        };
    }

    function formatMoney(cents) {
        const dollars = cents / 100;
        return '$' + dollars.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    return {
        CARD_UPLIFT,
        BALANCE_DAYS_BEFORE_CHECKIN,
        DEPOSIT_FRACTION,
        BOOKABLE_HORIZON_MONTHS,
        MAX_ONLINE_NIGHTS,
        TIMEZONE,
        TAX_PARTS,
        isYmd,
        parseYmd,
        formatYmd,
        addDays,
        diffDays,
        addMonths,
        nightsList,
        todayInTz,
        rateForDate,
        applyExtendedStayUplift,
        priceVariant,
        paymentSchedule,
        validateStay,
        computeQuote,
        formatMoney
    };
});
