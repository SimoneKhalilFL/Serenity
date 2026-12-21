import rentalAgreement from '../../shared/rental-agreement.js';
import { buildTextPdf } from './pdf.js';
import { checkInTime, checkOutTime, cancellationText, cancellationFeeText, guestTitle } from './properties.js';
import { fmtDateLong, fmtMoney, safeJsonParse } from './util.js';

/** Comes from the shared terms file, so the version always matches the wording the guest read. */
export const AGREEMENT_VERSION = rentalAgreement.VERSION;

/** The exact acceptance statements shown next to the checkboxes on the Book now form. */
export const AGE_STATEMENT = 'I confirm I am 25 years of age or older and I am the primary guest staying at the property.';
export const AGREE_STATEMENT = 'I have read and agree to this Rental Agreement and the cancellation policy.';

/** Standard terms for the property, with the deposit wording for the payment method the guest chose. */
export function agreementTerms(property, booking) {
    return rentalAgreement.terms(property, {
        formatMoney: fmtMoney,
        depositCents: booking.security_deposit_cents,
        cancellationNote: cancellationText(),
        cancellationFeeNote: cancellationFeeText() || undefined,
        paymentMethod: booking.payment_method === 'card' ? 'card' : 'transfer'
    });
}

export function agreementBlocks(property, booking) {
    const price = safeJsonParse(booking.price_json, {});
    const acceptance = safeJsonParse(booking.agreement_json, {});
    const title = guestTitle(property);
    const unitLabel = (property.rentalAgreement && property.rentalAgreement.unitLabel) || title;
    const isCard = booking.payment_method === 'card';
    const nights = Number(booking.nights) || 0;

    const priceRows = [
        { label: 'Lodging (nightly rate)', value: fmtMoney(price.nightlyCents || 0) },
        { label: 'Cleaning fee', value: fmtMoney(price.cleaningCents || 0) }
    ];
    // One 'Taxes' line with the total only. The breakdown stays in price_json for the owner's tax report.
    if (price.taxCents) priceRows.push({ label: 'Taxes', value: fmtMoney(price.taxCents) });
    priceRows.push({ label: 'Total', value: fmtMoney(booking.total_cents), strong: true });
    priceRows.push({ label: isCard ? 'Charged at booking' : 'Due now', value: fmtMoney(booking.pay_now_cents) });
    if (booking.balance_cents > 0) {
        priceRows.push({ label: `Balance due ${fmtDateLong(booking.balance_due_date)}`, value: fmtMoney(booking.balance_cents) });
    }
    if (booking.security_deposit_cents > 0) {
        priceRows.push({
            label: 'Refundable damage deposit (not part of total)',
            value: fmtMoney(booking.security_deposit_cents)
        });
    }

    const balanceLine = booking.balance_cents > 0
        ? `${isCard ? 'Amount charged now' : 'Amount due now'}: ${fmtMoney(booking.pay_now_cents)}. The balance of ${fmtMoney(booking.balance_cents)} is due on ${fmtDateLong(booking.balance_due_date)}${isCard ? ' and is charged automatically to the card used at booking' : ' and is paid by Zelle, Venmo or Cash App'}.`
        : `Paid in full at booking: ${fmtMoney(booking.pay_now_cents)}.`;

    const blocks = [
        {
            type: 'banner',
            brand: 'StayAtFlorida',
            title: 'Vacation Rental Agreement',
            subtitle: `${title}  |  ${unitLabel}  |  ${property.location}`,
            meta: `Booking ${booking.id}   |   Accepted ${acceptance.acceptedAt || ''}`
        },

        { type: 'heading', number: 1, text: 'Booking details' },
        {
            type: 'kv',
            rows: [
                ['Host', `${rentalAgreement.HOST_NAME}  |  ${rentalAgreement.HOST_PHONE}`],
                ['Property', `${title} (${unitLabel}), ${property.location}`],
                ['Primary guest', booking.guest_name || ''],
                ['Guest contact', `${booking.guest_email || ''}  |  ${booking.guest_phone || ''}`],
                ['Check-in', `${fmtDateLong(booking.check_in)} from ${checkInTime(property)}`],
                ['Check-out', `${fmtDateLong(booking.check_out)} by ${checkOutTime(property)}`],
                ['Stay', `${nights} night${nights === 1 ? '' : 's'}  |  ${booking.guests} guest${Number(booking.guests) === 1 ? '' : 's'} (maximum ${property.maxGuests})`]
            ]
        },

        { type: 'heading', number: 2, text: 'Price and payment' },
        { type: 'table', rows: priceRows },
        { type: 'para', text: balanceLine },
        {
            type: 'note',
            text: isCard
                ? 'You are paying by card. The card price includes about 3% to cover card processing. Paying by Zelle, Venmo or Cash App instead lowers the price by about 3%.'
                : 'You are paying by Zelle, Venmo or Cash App, which carries the lower transfer price. Your dates are held only after the Host confirms your payment.'
        }
    ];

    let n = 3;
    for (const section of agreementTerms(property, booking)) {
        blocks.push({ type: 'heading', number: n, text: section.title });
        for (const item of section.items) {
            if (item.startsWith('- ')) blocks.push({ type: 'bullet', text: item.slice(2), label: true, after: 2.5 });
            else blocks.push({ type: 'para', text: item, label: true });
        }
        n++;
    }

    blocks.push(
        { type: 'heading', number: n, text: 'Acceptance and signature' },
        { type: 'para', text: 'By typing their name and submitting payment, the Guest confirms having read, understood and agreed to all terms, policies and rules in this agreement.' },
        { type: 'bullet', text: AGE_STATEMENT, after: 2.5 },
        { type: 'bullet', text: AGREE_STATEMENT },
        { type: 'spacer', h: 4 },
        {
            type: 'signature',
            name: acceptance.typedName || '',
            rows: [
                ['Date and time', acceptance.acceptedAt || ''],
                ['Age confirmation', acceptance.over25 ? 'Yes, confirmed 25 or older' : 'Not confirmed'],
                ['Agreement version', acceptance.version || AGREEMENT_VERSION],
                ['Recorded from IP', acceptance.ip || 'unknown']
            ]
        }
    );
    return blocks;
}

export function buildAgreementPdf(property, booking) {
    return buildTextPdf(agreementBlocks(property, booking), {
        footer: `StayAtFlorida   |   Vacation Rental Agreement   |   Booking ${booking.id}`
    });
}

/**
 * Store the PDF in R2 (if bound) and return its bytes. Once saved, the stored copy is returned as it is, so a
 * resent email always carries exactly what the guest signed even if the wording changes later.
 */
export async function ensureAgreementPdf(env, property, booking, updateKey) {
    if (env.AGREEMENTS && booking.agreement_r2_key) {
        try {
            const stored = await env.AGREEMENTS.get(booking.agreement_r2_key);
            if (stored) return new Uint8Array(await stored.arrayBuffer());
        } catch (e) {
            console.error('R2 get failed', e && e.message);
        }
    }
    const bytes = buildAgreementPdf(property, booking);
    if (env.AGREEMENTS) {
        const key = booking.agreement_r2_key || `agreements/${booking.id}.pdf`;
        try {
            await env.AGREEMENTS.put(key, bytes, { httpMetadata: { contentType: 'application/pdf' } });
            if (!booking.agreement_r2_key && updateKey) await updateKey(key);
        } catch (e) {
            console.error('R2 put failed', e && e.message);
        }
    }
    return bytes;
}
