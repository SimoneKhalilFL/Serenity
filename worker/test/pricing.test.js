import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import pricing from '../../shared/booking-pricing.js';
import siteConfig from '../../config.js';

const P4 = siteConfig.PROPERTIES.find((p) => p.id === 4);
const P5 = siteConfig.PROPERTIES.find((p) => p.id === 5);
const TODAY = '2026-12-03';

function flatPrices(from, days, rate) {
    const out = {};
    for (let i = 0; i < days; i++) out[pricing.addDays(from, i)] = rate;
    return out;
}

describe('pricing: card vs transfer', () => {
    const prices = flatPrices('2027-02-01', 30, 250);
    const q = pricing.computeQuote({ property: P4, prices, checkIn: '2027-02-10', checkOut: '2027-02-14', today: TODAY });

    test('transfer = nightly + cleaning, tax 12% (no extended-stay uplift)', () => {
        // 4 nights x 250 = 1000 (uplift removed 2026-12-23)
        assert.equal(q.transfer.nightlyCents, 100000);
        assert.equal(q.transfer.cleaningCents, Math.round(P4.cleaningFee * 100));
        assert.equal(q.transfer.subtotalCents, q.transfer.nightlyCents + q.transfer.cleaningCents);
        assert.equal(q.transfer.taxCents, Math.round(q.transfer.subtotalCents * 0.12));
        assert.equal(q.transfer.totalCents, q.transfer.subtotalCents + q.transfer.taxCents);
    });

    test('card = transfer + 3% on nightly and cleaning before tax', () => {
        assert.equal(q.card.nightlyCents, Math.round(q.transfer.nightlyCents * 1.03));
        assert.equal(q.card.cleaningCents, Math.round(q.transfer.cleaningCents * 1.03));
        assert.equal(q.card.taxCents, Math.round(q.card.subtotalCents * 0.12));
        const ratio = q.card.totalCents / q.transfer.totalCents;
        assert.ok(Math.abs(ratio - 1.03) < 0.0005, `ratio ${ratio}`);
        assert.equal(q.transferSavingsCents, q.card.totalCents - q.transfer.totalCents);
        assert.ok(q.transferSavingsCents > 0);
    });

    test('tax split 6 / 1 / 5 sums exactly to total tax (many subtotals)', () => {
        for (let sub = 1; sub < 5000; sub += 7) {
            const v = pricing.priceVariant(sub, 0, 0.12);
            const b = v.taxBreakdown;
            assert.equal(b.state + b.local + b.county, v.taxCents, `subtotal ${sub}`);
            assert.ok(Math.abs(b.state - sub * 0.06) <= 1);
            assert.ok(Math.abs(b.local - sub * 0.01) <= 1);
            assert.ok(Math.abs(b.county - sub * 0.05) <= 3);
        }
    });

    test('TAX_PARTS rates add to 12%', () => {
        const sum = pricing.TAX_PARTS.reduce((s, p) => s + p.rate, 0);
        assert.ok(Math.abs(sum - 0.12) < 1e-9);
        assert.deepEqual(pricing.TAX_PARTS.map((p) => p.key), ['state', 'local', 'county']);
    });
});

describe('pricing: extended-stay uplift matches config', () => {
    test('config values', () => {
        assert.deepEqual({ ...P4.extendedStayUplift }, { thresholdNights: 3, amount: 0 });
        assert.deepEqual({ ...P5.extendedStayUplift }, { thresholdNights: 3, amount: 0 });
    });
    test('uplift mechanism still works when an amount is configured', () => {
        const prop = { ...P4, extendedStayUplift: { thresholdNights: 3, amount: 100 } };
        const prices = flatPrices('2027-03-01', 20, 200);
        const three = pricing.computeQuote({ property: prop, prices, checkIn: '2027-03-01', checkOut: '2027-03-04', today: TODAY });
        assert.equal(three.transfer.nightlyCents, (3 * 200 + 100) * 100);
    });
    for (const [prop, uplift] of [[P4, 0], [P5, 0]]) {
        test(`property ${prop.id}: uplift $${uplift} at 3+ nights only`, () => {
            const prices = flatPrices('2027-03-01', 20, 200);
            const two = pricing.computeQuote({ property: prop, prices, checkIn: '2027-03-01', checkOut: '2027-03-03', today: TODAY });
            const three = pricing.computeQuote({ property: prop, prices, checkIn: '2027-03-01', checkOut: '2027-03-04', today: TODAY });
            assert.equal(two.transfer.nightlyCents, 2 * 200 * 100);
            assert.equal(three.transfer.nightlyCents, (3 * 200 + uplift) * 100);
        });
    }
});

describe('pricing: equals app.js getSelectedStayPricing math', () => {
    // Replicates app.js getAdjustedRate / applyExtendedStayUplift / getSelectedStayPricing (dollars, floats).
    function appJsTotal(property, prices, checkIn, checkOut) {
        const [y1, m1, d1] = checkIn.split('-').map(Number);
        const [y2, m2, d2] = checkOut.split('-').map(Number);
        const start = new Date(y1, m1 - 1, d1);
        const end = new Date(y2, m2 - 1, d2);
        const nights = Math.round(Math.abs((end - start) / 86400000));
        const dateToString = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        const rate = (date) => {
            const s = dateToString(date);
            if (prices && typeof prices[s] === 'number' && Number.isFinite(prices[s])) return Math.round(prices[s]);
            let r = property.baseNightlyRate;
            for (const a of property.seasonalAdjustments) {
                if (s >= a.startDate && s <= a.endDate) {
                    r *= a.adjustment;
                    break;
                }
            }
            return Math.round(r);
        };
        let nightly = 0;
        const cur = new Date(start);
        while (cur < end) {
            nightly += rate(cur);
            cur.setDate(cur.getDate() + 1);
        }
        const cfg = property.extendedStayUplift;
        if (cfg && nights >= cfg.thresholdNights) nightly += cfg.amount;
        const subtotal = nightly + property.cleaningFee;
        return subtotal + subtotal * property.taxRate;
    }

    const stays = [
        ['2027-02-10', '2027-02-12'],
        ['2027-02-10', '2027-02-14'],
        ['2027-06-20', '2027-06-27'],
        ['2027-07-02', '2027-07-05'],
        ['2027-11-01', '2027-11-30']
    ];
    for (const prop of [P4, P5]) {
        for (const [ci, co] of stays) {
            test(`property ${prop.id} ${ci} -> ${co} (config rates)`, () => {
                const q = pricing.computeQuote({ property: prop, prices: {}, checkIn: ci, checkOut: co, today: TODAY });
                const expected = appJsTotal(prop, {}, ci, co);
                assert.ok(Math.abs(q.transfer.totalCents / 100 - expected) <= 0.011, `${q.transfer.totalCents / 100} vs ${expected}`);
            });
            test(`property ${prop.id} ${ci} -> ${co} (PriceLabs rates)`, () => {
                const prices = {};
                for (let i = 0; i < 40; i++) prices[pricing.addDays(ci, i)] = 180 + (i % 5) * 17;
                const q = pricing.computeQuote({ property: prop, prices, checkIn: ci, checkOut: co, today: TODAY });
                const expected = appJsTotal(prop, prices, ci, co);
                assert.ok(Math.abs(q.transfer.totalCents / 100 - expected) <= 0.011, `${q.transfer.totalCents / 100} vs ${expected}`);
            });
        }
    }
});

describe('pricing: payment schedule', () => {
    test('50% deposit rounded up, balance = remainder', () => {
        const s = pricing.paymentSchedule(100001, '2027-06-01', '2026-12-03');
        assert.equal(s.payNowCents, 50001);
        assert.equal(s.balanceCents, 50000);
        assert.equal(s.full, false);
    });
    test('balance due = check-in minus 60 days', () => {
        const s = pricing.paymentSchedule(100000, '2027-06-01', '2026-12-03');
        assert.equal(s.balanceDueDate, '2027-04-02');
        assert.equal(pricing.diffDays(s.balanceDueDate, '2027-06-01'), 60);
        assert.equal(pricing.BALANCE_DAYS_BEFORE_CHECKIN, 60);
    });
    test('full payment when today >= due date; deposit the day before', () => {
        const due = '2027-04-02';
        assert.equal(pricing.paymentSchedule(100000, '2027-06-01', due).full, true);
        assert.equal(pricing.paymentSchedule(100000, '2027-06-01', '2027-04-03').full, true);
        assert.equal(pricing.paymentSchedule(100000, '2027-06-01', '2027-04-01').full, false);
        const full = pricing.paymentSchedule(100000, '2027-06-01', due);
        assert.equal(full.payNowCents, 100000);
        assert.equal(full.balanceCents, 0);
        assert.equal(full.balanceDueDate, null);
    });
    test('computeQuote gives both schedules', () => {
        const q = pricing.computeQuote({ property: P5, prices: {}, checkIn: '2027-05-01', checkOut: '2027-05-04', today: TODAY });
        assert.equal(q.scheduleCard.payNowCents, Math.ceil(q.card.totalCents / 2));
        assert.equal(q.scheduleTransfer.payNowCents, Math.ceil(q.transfer.totalCents / 2));
        assert.equal(q.securityDepositCents, 30000);
    });
});

describe('pricing: validateStay', () => {
    const v = (checkIn, checkOut, extra = {}) => pricing.validateStay({ checkIn, checkOut, today: TODAY, ...extra });
    test('same-day is rejected with code same_day', () => {
        const r = v(TODAY, '2026-12-05');
        assert.equal(r.ok, false);
        assert.equal(r.code, 'same_day');
    });
    test('next-day check-in is OK', () => {
        const r = v('2026-12-04', '2026-12-06');
        assert.equal(r.ok, true);
        assert.equal(r.nights, 2);
    });
    test('past check-in', () => assert.equal(v('2026-12-01', '2026-12-04').code, 'past'));
    test('bad / reversed dates', () => {
        assert.equal(v('nope', '2026-12-04').code, 'bad_dates');
        assert.equal(v('2027-01-05', '2027-01-05').code, 'bad_dates');
        assert.equal(v('2027-01-05', '2027-01-04').code, 'bad_dates');
        assert.equal(v('2027-02-30', '2027-03-04').code, 'bad_dates');
    });
    test('more than 12 months out', () => {
        assert.equal(v('2027-12-03', '2027-12-06').ok, true);
        assert.equal(v('2027-12-04', '2027-12-07').code, 'too_far');
    });
    test('over 30 nights', () => {
        assert.equal(v('2027-01-10', '2027-02-09').ok, true); // 30 nights
        assert.equal(v('2027-01-10', '2027-02-10').code, 'too_long'); // 31 nights
    });
    test('min-stay map', () => {
        const map = { '2027-01-10': 3 };
        const short = v('2027-01-10', '2027-01-12', { minStayMap: map });
        assert.equal(short.code, 'min_stay');
        assert.equal(short.minStay, 3);
        assert.equal(v('2027-01-10', '2027-01-13', { minStayMap: map }).ok, true);
        assert.equal(v('2027-01-11', '2027-01-12', { minStayMap: map }).ok, true);
    });
    test('addMonths clamps month ends', () => {
        assert.equal(pricing.addMonths('2026-08-31', 6), '2027-02-28');
        assert.equal(pricing.addMonths('2027-01-31', 1), '2027-02-28');
    });
    test('todayInTz returns YYYY-MM-DD in Central', () => {
        // 2026-12-04T03:00Z is still Dec 3 in Central (UTC-6).
        assert.equal(pricing.todayInTz(new Date('2026-12-04T03:00:00Z')), '2026-12-03');
        assert.equal(pricing.todayInTz(new Date('2026-12-04T07:00:00Z')), '2026-12-04');
    });
});
