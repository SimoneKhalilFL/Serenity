// The Worker reads the site's own config.js so prices, fees, deposit and rules can never drift
// from what the website shows. config.js is a plain script that also exports for CommonJS.
import siteConfig from '../../config.js';

const BOOKABLE_IDS = [4, 5];

export function getProperty(id) {
    const n = Number(id);
    if (!BOOKABLE_IDS.includes(n)) return null;
    return siteConfig.PROPERTIES.find((p) => p.id === n) || null;
}

export function bookableIds() {
    return BOOKABLE_IDS.slice();
}

/** Guest-facing property name. Westlight's operational name ("Majestic Sun") never goes in guest copy. */
export function guestTitle(property) {
    return property.title;
}

export function checkInTime(property) {
    const rule = (property.houseRules || []).find((r) => /^Check-in:/i.test(r.name));
    return rule ? rule.name.replace(/^Check-in:\s*/i, '') : '4:00 PM';
}

export function checkOutTime(property) {
    const rule = (property.houseRules || []).find((r) => /^Check-out:/i.test(r.name));
    return rule ? rule.name.replace(/^Check-out:\s*/i, '') : '10:00 AM';
}

export function quietHours(property) {
    const rule = (property.houseRules || []).find((r) => /^Quiet Hours:/i.test(r.name));
    return rule ? rule.name.replace(/^Quiet Hours:\s*/i, '') : '10 PM - 8 AM';
}

export function cancellationText() {
    return siteConfig.SITE_CONTACT.cancellationNote;
}

/** Card refunds: Stripe keeps its processing fee, so it is deducted from the refund. Shown to guests before they pay and in card emails. */
export function cancellationFeeText() {
    return siteConfig.SITE_CONTACT.cancellationFeeNote || '';
}

export function paymentHandles() {
    return siteConfig.PAYMENT_HANDLES;
}
