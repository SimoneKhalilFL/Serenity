import { checkInTime, checkOutTime, guestTitle, paymentHandles, cancellationText, cancellationFeeText } from './properties.js';
import { escapeHtml as h, fmtDateLong, fmtDateRange, fmtMoney, safeJsonParse, pricing, todayCentral } from './util.js';
import * as L from './message-layout.js';

const BRAND = 'StayAtFlorida';
const PHONE = '(281) 706-1652';

function layout(heading, bodyHtml, footerNote) {
    return `<!doctype html><html><body style="margin:0;background:#f4f1ea;font-family:Arial,Helvetica,sans-serif;color:#1d2b2f">
<div style="max-width:620px;margin:0 auto;padding:24px">
<div style="background:#fff;border-radius:10px;padding:28px;border:1px solid #e3ddd0">
<div style="font-size:12px;letter-spacing:1.5px;text-transform:uppercase;color:#2f7f86;font-weight:bold">${BRAND}</div>
<h1 style="font-size:22px;margin:8px 0 16px">${h(heading)}</h1>
${bodyHtml}
</div>
<p style="font-size:12px;color:#6b7478;text-align:center;margin:16px 0 0">${footerNote || `Questions? Call or text Simone at ${PHONE}.`}</p>
</div></body></html>`;
}

function p(text) {
    return `<p style="font-size:15px;line-height:1.5;margin:0 0 14px">${text}</p>`;
}

function rows(pairs) {
    const body = pairs
        .filter(Boolean)
        .map(([k, v, strong]) => `<tr><td style="padding:6px 10px 6px 0;color:#6b7478;font-size:14px;vertical-align:top;white-space:nowrap">${h(k)}</td><td style="padding:6px 0;font-size:14px;${strong ? 'font-weight:bold;' : ''}">${v}</td></tr>`)
        .join('');
    return `<table style="border-collapse:collapse;margin:0 0 16px;width:100%">${body}</table>`;
}

function button(label, url) {
    return `<p style="margin:18px 0"><a href="${h(url)}" style="background:#2f7f86;color:#fff;text-decoration:none;padding:12px 20px;border-radius:6px;font-size:15px;font-weight:bold;display:inline-block">${h(label)}</a></p>`;
}

function textOf(pairs, lead) {
    return [lead, '', ...pairs.filter(Boolean).map(([k, v]) => `${k}: ${String(v).replace(/<[^>]+>/g, '')}`)].join('\n');
}

function priceRows(booking) {
    const price = safeJsonParse(booking.price_json, {});
    // Guests see ONE 'Taxes' line (the total). The state / local / county split stays in price_json for the owner's tax report.
    return [
        ['Lodging', fmtMoney(price.nightlyCents || 0)],
        ['Cleaning fee', fmtMoney(price.cleaningCents || 0)],
        ['Taxes', fmtMoney(price.taxCents || 0)],
        ['Total', fmtMoney(booking.total_cents), true]
    ];
}

/** Day the refundable deposit is due for a transfer booking: 2 days before check-in. */
export function transferDepositDueDate(booking) {
    return pricing.addDays(booking.check_in, -2);
}

/** "due 2 days before check-in (June 1, 2027)", or "due now, with your payment" when that day has passed. */
function depositDueWords(booking) {
    const due = transferDepositDueDate(booking);
    return due > todayCentral() ? `due 2 days before check-in (${fmtDateLong(due)})` : 'due now, together with your payment';
}

/** One line for a transfer guest: amount, when, that it comes back, and that it is not part of the total. */
function transferDepositSentence(booking) {
    return `${fmtMoney(booking.security_deposit_cents)}, ${depositDueWords(booking)}. It is returned 2 days after check-out if nothing is damaged or missing, and it is not part of your rental total.`;
}

/** How a transfer guest sends the deposit: same handles, with the booking number as the note. */
function transferDepositHowHtml(booking) {
    const handles = paymentHandles();
    return `Send the <strong>${fmtMoney(booking.security_deposit_cents)}</strong> deposit with the note <strong>${h(booking.id)}</strong> by Zelle ${h(handles.zelle)}, Venmo ${h(handles.venmo)} or Cash App ${h(handles.cashapp)}.`;
}

function paymentSummaryRows(booking) {
    const isCard = booking.payment_method === 'card';
    const out = [['Paid now', fmtMoney(booking.pay_now_cents), true]];
    if (booking.balance_cents > 0) {
        out.push([
            'Balance',
            `${fmtMoney(booking.balance_cents)} due ${fmtDateLong(booking.balance_due_date)}${isCard ? ' (charged automatically to your card)' : ' (by Zelle, Venmo or Cash App)'}`
        ]);
    }
    if (booking.security_deposit_cents > 0) {
        out.push([
            'Refundable damage deposit',
            isCard
                ? `${fmtMoney(booking.security_deposit_cents)} hold placed on your card about 2 days before check-in, released about 2 days after check-out`
                : `${fmtMoney(booking.security_deposit_cents)}, ${depositDueWords(booking)}; returned 2 days after check-out. Not part of your rental total.`
        ]);
    }
    return out;
}

function stayRows(property, booking) {
    return [
        ['Property', h(guestTitle(property))],
        ['Check-in', `${fmtDateLong(booking.check_in)} from ${checkInTime(property)}`],
        ['Check-out', `${fmtDateLong(booking.check_out)} by ${checkOutTime(property)}`],
        ['Guests', String(booking.guests)],
        ['Booking number', h(booking.id)]
    ];
}

// ------------------------------ guest emails ------------------------------

export function guestConfirmation(property, booking) {
    // Only card payments carry a Stripe fee; a Zelle / Venmo / Cash App refund has nothing to deduct.
    const feeNote = booking.payment_method === 'card' ? cancellationFeeText() : '';
    const pairs = [...stayRows(property, booking), ...priceRows(booking), ...paymentSummaryRows(booking)];
    const html = layout(
        `You're booked at ${guestTitle(property)}`,
        p(`Hi ${h(booking.guest_name.split(' ')[0])}, your direct booking is confirmed. Your signed rental agreement is attached.`) +
            rows(pairs) +
            p(`<strong>Cancellation policy:</strong> ${h(cancellationText())}`) +
            (feeNote ? p(`<strong>Refunds and the card fee:</strong> ${h(feeNote)}`) : '') +
            p('About a week before check-in we will send a reminder, and Simone will send arrival instructions and access details before you arrive. Reply to this email or call/text any time.')
    );
    return {
        subject: `Booking confirmed: ${guestTitle(property)}, ${fmtDateLong(booking.check_in)}`,
        html,
        text: textOf(pairs, `Your booking is confirmed. Rental agreement attached.\n\nCancellation policy: ${cancellationText()}${feeNote ? `\n${feeNote}` : ''}`)
    };
}

export function guestTransferInstructions(property, booking) {
    const handles = paymentHandles();
    const pairs = [
        ...stayRows(property, booking),
        ...priceRows(booking),
        ['Pay now', `${fmtMoney(booking.pay_now_cents)}`, true]
    ];
    if (booking.balance_cents > 0) {
        pairs.push(['Balance', `${fmtMoney(booking.balance_cents)} due ${fmtDateLong(booking.balance_due_date)}`]);
    }
    const hasDeposit = booking.security_deposit_cents > 0;
    if (hasDeposit) {
        pairs.push(['Refundable damage deposit', `${fmtMoney(booking.security_deposit_cents)}, ${depositDueWords(booking)}. Not part of your rental total.`]);
    }
    const html = layout(
        'Complete your booking by transfer',
        p(`Hi ${h(booking.guest_name.split(' ')[0])}, thanks for your request. <strong>Your dates are not held until your payment is received and confirmed by Simone.</strong> Another guest could book them in the meantime.`) +
            rows(pairs) +
            p(`Send <strong>${fmtMoney(booking.pay_now_cents)}</strong> with the note <strong>${h(booking.id)}</strong> to any one of:`) +
            rows([
                ['Zelle', h(handles.zelle)],
                ['Venmo', h(handles.venmo)],
                ['Cash App', h(handles.cashapp)]
            ]) +
            (hasDeposit
                ? p(`<strong>Refundable damage deposit:</strong> ${h(transferDepositSentence(booking))} ${transferDepositHowHtml(booking)} We will remind you before check-in.`)
                : '') +
            p('After you pay, Simone will confirm your dates by email. Your rental agreement copy is attached.') +
            p(`<strong>Cancellation policy:</strong> ${h(cancellationText())}`)
    );
    const depositText = hasDeposit ? ` Separately, the refundable damage deposit is ${transferDepositSentence(booking)} Send it with the same note by Zelle, Venmo or Cash App.` : '';
    return {
        subject: `Next step: pay by Zelle, Venmo or Cash App (${booking.id})`,
        html,
        text: textOf(pairs, `Send ${fmtMoney(booking.pay_now_cents)} with note ${booking.id} by Zelle ${handles.zelle}, Venmo ${handles.venmo} or Cash App ${handles.cashapp}. Dates are held only after Simone confirms payment.${depositText}`)
    };
}

export function guestTransferConfirmed(property, booking) {
    const handles = paymentHandles();
    const hasDeposit = booking.security_deposit_cents > 0;
    const pairs = [...stayRows(property, booking), ...paymentSummaryRows(booking)];
    const html = layout(
        `Payment received: ${guestTitle(property)} is yours`,
        p(`Hi ${h(booking.guest_name.split(' ')[0])}, your payment is confirmed and your dates are now reserved.`) +
            rows(pairs) +
            (hasDeposit
                ? p(`<strong>Refundable damage deposit:</strong> ${h(transferDepositSentence(booking))} ${transferDepositHowHtml(booking)}`)
                : '') +
            p(`<strong>Cancellation policy:</strong> ${h(cancellationText())}`)
    );
    const depositText = hasDeposit
        ? ` Please also send the refundable damage deposit: ${transferDepositSentence(booking)} Use the same note (${booking.id}) by Zelle ${handles.zelle}, Venmo ${handles.venmo} or Cash App ${handles.cashapp}.`
        : '';
    return { subject: `Booking confirmed: ${guestTitle(property)}, ${fmtDateLong(booking.check_in)}`, html, text: textOf(pairs, `Payment received and dates reserved.${depositText}`) };
}

/** Reminder (sent a few days before the deposit is due) for transfer bookings. */
export function guestTransferDepositReminder(property, booking) {
    const handles = paymentHandles();
    const html = layout(
        'Your refundable deposit is due soon',
        p(`Hi ${h(booking.guest_name.split(' ')[0])}, your stay at ${h(guestTitle(property))} starts ${fmtDateLong(booking.check_in)}. One last step: the refundable damage deposit is ${h(transferDepositSentence(booking))}`) +
            p(transferDepositHowHtml(booking)) +
            p(`Questions? Call or text Simone at ${PHONE}.`)
    );
    return {
        subject: `Refundable damage deposit for your stay (${booking.id})`,
        html,
        text: `Please send the refundable damage deposit: ${transferDepositSentence(booking)} Use note ${booking.id} by Zelle ${handles.zelle}, Venmo ${handles.venmo} or Cash App ${handles.cashapp}.`
    };
}

export function guestBalancePaid(property, booking) {
    const pairs = [...stayRows(property, booking), ['Balance paid', fmtMoney(booking.balance_cents), true], ['Total paid', fmtMoney(booking.paid_cents)]];
    const html = layout('Balance paid, thank you', p('Your remaining balance was charged to your card. You are paid in full.') + rows(pairs));
    return { subject: `Receipt: balance paid (${booking.id})`, html, text: textOf(pairs, 'Balance paid.') };
}

export function guestBalanceFailed(property, booking, payLink, graceDays) {
    const html = layout(
        'We could not charge your balance',
        p(`Hi ${h(booking.guest_name.split(' ')[0])}, the balance of <strong>${fmtMoney(booking.balance_cents)}</strong> for your stay at ${h(guestTitle(property))} could not be charged to your card.`) +
            p(`Please pay it with a new card here within ${graceDays} days to keep your reservation:`) +
            button('Pay balance', payLink) +
            p(`Or call/text Simone at ${PHONE}.`)
    );
    return { subject: `Action needed: balance for your stay (${booking.id})`, html, text: `Balance ${fmtMoney(booking.balance_cents)} could not be charged. Pay here: ${payLink}` };
}

export function guestBalanceCancelled(property, booking) {
    const html = layout(
        'Your reservation was cancelled',
        p(`Hi ${h(booking.guest_name.split(' ')[0])}, the balance for your stay at ${h(guestTitle(property))} (${fmtDateLong(booking.check_in)} to ${fmtDateLong(booking.check_out)}) was not received, so the reservation has been released.`) +
            p(`Simone will contact you about any refund under the cancellation policy. You can also call/text ${PHONE}.`) +
            (booking.payment_method === 'card' && cancellationFeeText() ? p(h(cancellationFeeText())) : '')
    );
    return { subject: `Reservation cancelled (${booking.id})`, html, text: 'Reservation released because the balance was not received.' };
}

/**
 * Cancelled by the owner. `refundCents` is what was just refunded to the card (0 if none).
 * `opts.feeCents` > 0 means Stripe's processing fee was deducted ("refund minus fee"): the email then shows paid, fee kept and refunded.
 * With no fee (full refund, e.g. the cancellation was on the host's side) the wording is unchanged.
 */
export function guestCancelledByOwner(property, booking, refundCents, opts) {
    const name = h(String(booking.guest_name || '').trim().split(/\s+/)[0] || 'there');
    const feeCents = Math.max(0, Number(opts && opts.feeCents) || 0);
    const isCard = booking.payment_method === 'card';
    const feeNote = isCard ? cancellationFeeText() : '';
    let moneyLine = '';
    let feeText = '';
    if (refundCents > 0 && feeCents > 0) {
        const paid = refundCents + feeCents;
        feeText = ` Amount paid ${fmtMoney(paid)}, card processing fee kept by Stripe ${fmtMoney(feeCents)}, refunded ${fmtMoney(refundCents)}.`;
        moneyLine =
            p(`A refund of <strong>${fmtMoney(refundCents)}</strong> was issued to the card you paid with. Banks usually show it within 5 to 10 business days.`) +
            rows([
                ['Amount paid', fmtMoney(paid)],
                ['Card processing fee (kept by Stripe)', `- ${fmtMoney(feeCents)}`],
                ['Refunded to your card', fmtMoney(refundCents), true]
            ]) +
            p('Stripe keeps the card processing fee it charged us when a payment is refunded, so that fee is deducted from your refund.');
    } else if (refundCents > 0) {
        moneyLine = p(`A refund of <strong>${fmtMoney(refundCents)}</strong> was issued to the card you paid with. Banks usually show it within 5 to 10 business days.`);
    } else if (booking.paid_cents > 0) {
        moneyLine =
            p(`Simone will be in touch about any refund of the ${fmtMoney(booking.paid_cents)} you paid, under the cancellation policy.`) +
            (feeNote ? p(h(feeNote)) : '');
        if (feeNote) feeText = ` ${feeNote}`;
    }
    const pairs = stayRows(property, booking);
    const html = layout(
        'Your reservation was cancelled',
        p(`Hi ${name}, your reservation at ${h(guestTitle(property))} for ${fmtDateLong(booking.check_in)} to ${fmtDateLong(booking.check_out)} has been cancelled.`) +
            moneyLine +
            rows(pairs) +
            p(`Questions? Reply to this email or call/text Simone at ${PHONE}.`)
    );
    const lead = `Your reservation was cancelled.${refundCents > 0 ? ` A refund of ${fmtMoney(refundCents)} was issued to your card.` : ''}${feeText}`;
    return { subject: `Reservation cancelled (${booking.id})`, html, text: textOf(pairs, lead) };
}

/** Owner refunded part or all of a card payment without cancelling. */
export function guestRefunded(property, booking, refundCents) {
    const pairs = [...stayRows(property, booking), ['Refund', fmtMoney(refundCents), true]];
    const html = layout(
        'Refund issued',
        p(`Hi ${h(booking.guest_name.split(' ')[0])}, a refund of <strong>${fmtMoney(refundCents)}</strong> for your stay at ${h(guestTitle(property))} was issued to the card you paid with. Banks usually show it within 5 to 10 business days.`) +
            rows(pairs)
    );
    return { subject: `Refund issued (${booking.id})`, html, text: textOf(pairs, `A refund of ${fmtMoney(refundCents)} was issued to your card.`) };
}

export function guestTransferBalanceReminder(property, booking) {
    const handles = paymentHandles();
    const hasDeposit = booking.security_deposit_cents > 0;
    const html = layout(
        'Your balance is due',
        p(`Hi ${h(booking.guest_name.split(' ')[0])}, the balance of <strong>${fmtMoney(booking.balance_cents)}</strong> for ${h(guestTitle(property))} is due ${fmtDateLong(booking.balance_due_date)}.`) +
            p(`Send it with the note <strong>${h(booking.id)}</strong> by Zelle ${h(handles.zelle)}, Venmo ${h(handles.venmo)} or Cash App ${h(handles.cashapp)}.`) +
            (hasDeposit ? p(`<strong>Also coming up, your refundable damage deposit:</strong> ${h(transferDepositSentence(booking))}`) : '')
    );
    const depositText = hasDeposit ? ` Also coming up: refundable damage deposit ${transferDepositSentence(booking)}` : '';
    return { subject: `Balance due for your stay (${booking.id})`, html, text: `Balance ${fmtMoney(booking.balance_cents)} due. Zelle ${handles.zelle}, Venmo ${handles.venmo}, Cash App ${handles.cashapp}. Note: ${booking.id}.${depositText}` };
}

export function guestDepositHold(property, booking) {
    const html = layout(
        'Refundable damage deposit hold',
        p(`A hold of <strong>${fmtMoney(booking.security_deposit_cents)}</strong> was placed on your card for your stay at ${h(guestTitle(property))}. This is not a charge. It is released about 2 days after check-out unless damage or a missing item is reported.`)
    );
    return { subject: `Deposit hold placed (${booking.id})`, html, text: 'A refundable damage deposit hold was placed on your card.' };
}

export function guestDepositReleased(property, booking) {
    const html = layout('Deposit hold released', p(`Your ${fmtMoney(booking.security_deposit_cents)} damage deposit hold for ${h(guestTitle(property))} has been released. Your bank may take a few days to show it.`));
    return { subject: `Deposit hold released (${booking.id})`, html, text: 'Your deposit hold was released.' };
}

export function guestDepositCharged(property, booking, amountCents, reason) {
    const html = layout(
        'Damage deposit charge',
        p(`Hi ${h(booking.guest_name.split(' ')[0])}, ${fmtMoney(amountCents)} of your ${fmtMoney(booking.security_deposit_cents)} damage deposit for ${h(guestTitle(property))} was charged.`) +
            p(`<strong>Reason:</strong> ${h(reason)}`) +
            p(`Any remaining amount on the hold was released. Questions? Call/text Simone at ${PHONE}.`)
    );
    return { subject: `Damage deposit charge (${booking.id})`, html, text: `${fmtMoney(amountCents)} of your damage deposit was charged. Reason: ${reason}` };
}

export function guestPreArrival(property, booking) {
    const pairs = stayRows(property, booking);
    const html = layout(
        `One week until ${guestTitle(property)}`,
        p(`Hi ${h(booking.guest_name.split(' ')[0])}, your stay starts ${fmtDateLong(booking.check_in)}. Check-in is from ${h(checkInTime(property))}.`) +
            rows(pairs) +
            p(`Simone will send arrival instructions and access details before you arrive. If your plans change or you have questions, call/text ${PHONE}.`)
    );
    return { subject: `One week to go: ${guestTitle(property)}`, html, text: textOf(pairs, 'Your stay starts in one week.') };
}

export function guestCheckoutReminder(property, booking) {
    const html = layout(
        'Checkout tomorrow',
        p(`Hi ${h(booking.guest_name.split(' ')[0])}, check-out is tomorrow by <strong>${h(checkOutTime(property))}</strong>. Please follow the departure checklist posted in the condo. Thank you for staying with us.`)
    );
    return { subject: `Checkout tomorrow: ${guestTitle(property)}`, html, text: `Check-out is tomorrow by ${checkOutTime(property)}.` };
}

// ------------------------------ owner-written message text (stored in D1, never in the repo) ------------------------------

/** Code placeholders the owner maintains on /admin/messages (values come from D1 `property_codes`). */
export const CODE_PLACEHOLDERS = ['garage_code', 'fitness_code', 'pool_code', 'wifi_network', 'wifi_password'];

/** Which code placeholders appear in this text (each once, in order of first use). */
export function codeKeysUsed(text) {
    const found = [];
    for (const m of String(text || '').matchAll(/\{(garage_code|fitness_code|pool_code|wifi_network|wifi_password)\}/g)) {
        if (!found.includes(m[1])) found.push(m[1]);
    }
    return found;
}

/**
 * Replace {first_name} {check_in} {check_out} {unit} and the code placeholders in the owner's text.
 * `codes` is {key: value}. Unknown {words} stay as typed. The result is plain text: callers HTML-escape it,
 * so a code typed with markup in it cannot inject anything.
 */
export function fillMessageText(text, property, booking, codes) {
    const values = {
        first_name: String(booking.guest_name || '').trim().split(/\s+/)[0] || 'there',
        check_in: fmtDateLong(booking.check_in),
        check_out: fmtDateLong(booking.check_out),
        unit: guestTitle(property)
    };
    for (const k of CODE_PLACEHOLDERS) values[k] = String((codes && codes[k]) || '');
    return String(text || '')
        .replace(/\r\n?/g, '\n')
        .replace(/\{(first_name|check_in|check_out|unit|garage_code|fitness_code|pool_code|wifi_network|wifi_password)\}/g, (_, k) => values[k])
        .trim();
}

function cleanNote(note) {
    return String(note || '').replace(/\r\n?/g, '\n').trim().slice(0, 1000);
}

function firstNameOf(booking) {
    return String(booking.guest_name || '').trim().split(/\s+/)[0] || 'there';
}

function livelyFooter() {
    return `Questions? Call or text Simone at ${L.linkifyPhones(PHONE)}.`;
}

/**
 * Check-in email. `body` is the owner's stored text for this property, `personalNote` an optional
 * one-off note (door code etc.) shown in a big highlighted box. No stored text and no note => the generic pre-arrival email.
 * Layout: colored header, greeting, "Quick facts" card, then one card per UPPERCASE heading of the stored text.
 */
export function guestCheckinInfo(property, booking, body, personalNote, codes) {
    const text = fillMessageText(body, property, booking, codes);
    const note = cleanNote(personalNote);
    if (!text && !note) return guestPreArrival(property, booking);
    const pairs = stayRows(property, booking);
    const first = h(firstNameOf(booking));
    const parsed = L.parseMessage(text);
    const where = parsed.sections.find((s) => s.core && /^(WHERE|ADDRESS|LOCATION)\b/.test(s.core));
    const addressLines = where ? where.body.split('\n').map((l) => l.trim()).filter(Boolean) : [];
    const wifi = L.extractWifi(text);
    const facts = [
        ['Check-in', `${h(fmtDateLong(booking.check_in))} <span style="font-weight:normal">from ${h(checkInTime(property))}</span>`],
        ['Check-out', `${h(fmtDateLong(booking.check_out))} <span style="font-weight:normal">by ${h(checkOutTime(property))}</span>`]
    ];
    const intro = parsed.intro
        ? L.renderBody(parsed.intro)
        : L.greetingParagraph(`Here is everything you need to arrive at ${h(guestTitle(property))}. Check-in is ${h(fmtDateLong(booking.check_in))} from ${h(checkInTime(property))}.`);
    const sections = parsed.sections.length
        ? L.sectionCards(parsed.sections, { fallbackTitle: 'Your arrival details', fallbackEmoji: '\u{1F511}' })
        : L.sectionCards([{ core: null, sub: '', body: `Simone will send any remaining access details before you arrive. Call or text ${PHONE} with any question.` }], {
              fallbackTitle: 'Arrival details',
              fallbackEmoji: '\u{1F511}'
          });
    const html = L.livelyPage({
        brand: BRAND,
        heading: 'Your check-in information',
        subheading: `${guestTitle(property)} - ${fmtDateLong(booking.check_in)}`,
        greetingHtml: L.greetingBlock(L.greetingParagraph(`Hi ${first}! We are so glad you are coming.`) + intro),
        inner:
            L.quickFactsCard({ facts, note, addressLines, wifi, bookingId: booking.id }) +
            sections +
            L.signoffCard(parsed.signoff),
        footerNote: livelyFooter()
    });
    const textOut = [
        textOf(pairs, `Your check-in information for ${guestTitle(property)}.`),
        note ? `\nYOUR DOOR CODE / NOTE FROM SIMONE:\n${note}` : '',
        text ? `\n${text}` : ''
    ].join('\n');
    return { subject: `Your check-in information: ${guestTitle(property)}, ${fmtDateLong(booking.check_in)}`, html, text: textOut };
}

/** Check-out email with the owner's stored departure steps (same lively card layout). Empty text => the generic checkout reminder. */
export function guestCheckoutInfo(property, booking, body, codes) {
    const text = fillMessageText(body, property, booking, codes);
    if (!text) return guestCheckoutReminder(property, booking);
    const pairs = stayRows(property, booking);
    const first = h(firstNameOf(booking));
    const parsed = L.parseMessage(text);
    const facts = [['Check-out', `${h(fmtDateLong(booking.check_out))} <span style="font-weight:normal">by ${h(checkOutTime(property))}</span>`], ['Property', h(guestTitle(property))]];
    const intro = parsed.intro
        ? L.renderBody(parsed.intro)
        : L.greetingParagraph(`Check-out is ${h(fmtDateLong(booking.check_out))} by <strong>${h(checkOutTime(property))}</strong>. Here is how departure works.`);
    const html = L.livelyPage({
        brand: BRAND,
        heading: 'Check-out information',
        subheading: `${guestTitle(property)} - ${fmtDateLong(booking.check_out)}`,
        greetingHtml: L.greetingBlock(L.greetingParagraph(`Hi ${first}! Thank you for staying with us.`) + (parsed.sections.length && !parsed.sections[0].core ? '' : intro)),
        inner:
            L.quickFactsCard({ facts, bookingId: booking.id }) +
            L.sectionCards(parsed.sections, { fallbackTitle: 'Before you leave', fallbackEmoji: '\u{1F9F3}' }) +
            L.signoffCard(parsed.signoff),
        footerNote: livelyFooter()
    });
    return {
        subject: `Check-out information: ${guestTitle(property)}, ${fmtDateLong(booking.check_out)}`,
        html,
        text: [textOf(pairs, `Check-out is ${fmtDateLong(booking.check_out)} by ${checkOutTime(property)}.`), '', text].join('\n')
    };
}

/** Only an https:// link is ever used as the Google review link (anything else is ignored). */
export function cleanReviewUrl(value) {
    const v = String(value || '').trim();
    if (!v || v.length > 500 || /[\s<>"'\\\u0000-\u001f]/.test(v) || !/^https:\/\/[^/]/i.test(v)) return '';
    try {
        return new URL(v).protocol === 'https:' ? v : '';
    } catch {
        return '';
    }
}

/**
 * After the stay: thanks, a review invitation, and a nudge to book direct. No discount is promised and no rating is asked for.
 * `reviewUrl` is the owner's Google review link from the settings table. Without it the email asks for a reply instead.
 */
export function guestThankYou(property, booking, reviewUrl) {
    const first = h(firstNameOf(booking));
    const listing = `https://stayatflorida.com/listing-${property.id}.html`;
    const review = cleanReviewUrl(reviewUrl);
    const reviewPart = review
        ? p('If you enjoyed your stay, a Google review helps other travelers find us. It only takes a minute, and we read every one.') +
          `<p style="margin:22px 0;text-align:center"><a href="${h(review)}" style="background:#e0a800;color:#1d2b2f;text-decoration:none;padding:16px 30px;border-radius:10px;font-size:18px;font-weight:bold;display:inline-block">Leave us a Google review</a></p>`
        : p('If you enjoyed your stay, would you take a minute to reply to this email with a few words about it? If you booked through a travel site, a review there helps too. It helps future guests find us, and we read every one.');
    const html = layout(
        'Thank you for staying with us',
        p(`Hi ${first}, thank you for choosing ${h(guestTitle(property))}. It was a pleasure to host you, and we hope you made good memories.`) +
            reviewPart +
            p('If anything was not right, please tell us. Simone will make it right.') +
            p('We would love to host you again. You can book direct any time at stayatflorida.com.') +
            button(`Book ${guestTitle(property)} again`, listing)
    );
    const reviewText = review
        ? `If you enjoyed your stay, a Google review helps other travelers find us: ${review}`
        : 'Reply with a few words about your stay.';
    return {
        subject: `Thank you for staying at ${guestTitle(property)}`,
        html,
        text: `Thank you for staying at ${guestTitle(property)}. ${reviewText} Or book again any time at stayatflorida.com (${listing}).`
    };
}

// ------------------------------ owner emails ------------------------------

/** One plain line (no newlines or control characters), for subjects. */
function oneLine(value) {
    return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Guest name for owner emails; a booking row without a usable name still gets a clear label. */
export function ownerGuestName(booking) {
    return oneLine(booking && booking.guest_name) || 'Guest (name missing)';
}

/**
 * Owner email heading: "<label>: <guest> - <condo>, <dates> (<n> nights)".
 * Example: "New booking: Simone Khalil - Westlight, Sep 9-12, 2027 (3 nights)". Plain text; layout() escapes it for HTML.
 */
export function ownerHeadline(label, property, booking) {
    const nights = Number(booking.nights) > 0 ? ` (${Number(booking.nights)} night${Number(booking.nights) === 1 ? '' : 's'})` : '';
    return `${label}: ${ownerGuestName(booking)} - ${oneLine(property && property.title)}, ${fmtDateRange(booking.check_in, booking.check_out)}${nights}`;
}

/** Owner email subject: the heading plus the booking id, e.g. "... (3 nights) [SAF-S5HJBT]". */
export function ownerSubject(label, property, booking) {
    return `${ownerHeadline(label, property, booking)} [${oneLine(booking.id)}]`;
}

/** Table every owner booking email starts with: booking id, guest name, phone, email, number of guests, condo and dates. */
function ownerStayRows(property, booking) {
    return [
        ['Booking', `<strong>${h(booking.id)}</strong> (${booking.payment_method === 'card' ? 'CARD' : 'ZELLE / VENMO / CASH APP'})`],
        ['Guest name', `<strong>${h(ownerGuestName(booking))}</strong>`],
        ['Phone', h(booking.guest_phone || '(none given)')],
        ['Email', h(booking.guest_email || '(none given)')],
        ['Guests', h(String(booking.guests == null ? '?' : booking.guests))],
        ['Condo', h(property.title)],
        ['Check-in', fmtDateLong(booking.check_in)],
        ['Check-out', fmtDateLong(booking.check_out)],
        ['Nights', String(booking.nights)]
    ];
}

/**
 * Any owner email about one booking (alerts, reminders, cancellations, disputes). Subject and heading carry the guest name,
 * condo and dates; the table repeats the guest's contact details. `intro` and the values of `pairs` are plain text and are
 * HTML-escaped here.
 */
export function ownerBookingAlert(label, property, booking, intro, pairs, adminUrl) {
    const extra = (pairs || []).filter(Boolean).map(([k, v, strong]) => [k, h(v), strong]);
    const all = [...ownerStayRows(property, booking), ...extra];
    const heading = ownerHeadline(label, property, booking);
    const html = layout(heading, p(h(intro)) + rows(all) + (adminUrl ? button('Open booking', adminUrl) : ''), 'Sent to the owner only.');
    return { subject: ownerSubject(label, property, booking), html, text: textOf(all, `${heading}\n${intro}`) };
}

function agreementRow(booking) {
    const a = safeJsonParse(booking.agreement_json, {});
    return [
        ['Agreement', `Signed by "${h(a.typedName || '')}" ${h(a.acceptedAt || '')}. 25 or older: ${a.over25 ? 'yes' : 'NO'}. Version ${h(a.version || '')}`]
    ];
}

export function ownerNewBooking(property, booking, adminUrl, stripeUrl) {
    const price = safeJsonParse(booking.price_json, {});
    const pairs = [
        ...ownerStayRows(property, booking),
        ...priceRows(booking),
        ['Price applied', booking.payment_method === 'card' ? 'Card price (includes about 3%)' : 'Transfer price'],
        ...paymentSummaryRows(booking),
        ...agreementRow(booking),
        stripeUrl ? ['Stripe payment', `<a href="${h(stripeUrl)}">Open in Stripe</a>`] : null
    ];
    const heading = ownerHeadline('New booking', property, booking);
    const html = layout(
        heading,
        p('A guest booked and paid by card. The dates are blocked on your direct calendar feed.') +
            rows(pairs) +
            button('Open booking', adminUrl),
        'Sent to the owner only.'
    );
    void price;
    return { subject: ownerSubject('New booking', property, booking), html, text: textOf(pairs, `${heading}\nBooking ${booking.id}`) };
}

export function ownerTransferRequest(property, booking, adminUrl) {
    const handles = paymentHandles();
    const pairs = [
        ...ownerStayRows(property, booking),
        ...priceRows(booking),
        ['Guest should send', `${fmtMoney(booking.pay_now_cents)} with note ${h(booking.id)} (Zelle ${h(handles.zelle)}, Venmo ${h(handles.venmo)}, Cash App ${h(handles.cashapp)})`],
        booking.security_deposit_cents > 0
            ? ['Damage deposit', `${h(transferDepositSentence(booking))} (guest was told; you collect and return it yourself)`]
            : null,
        ...agreementRow(booking)
    ];
    const heading = ownerHeadline('Transfer request', property, booking);
    const html = layout(
        heading,
        p('A guest asked to pay by Zelle, Venmo or Cash App. <strong>Nothing is blocked yet.</strong> When the money arrives, open the booking and click "Mark as paid". That re-checks the dates, blocks them and confirms the guest.') +
            rows(pairs) +
            button('Open booking / mark as paid', adminUrl),
        'Sent to the owner only.'
    );
    return { subject: ownerSubject('Transfer request', property, booking), html, text: textOf(pairs, `${heading}\nOpen to mark paid: ${adminUrl}`) };
}

export function ownerAlert(subject, intro, pairs, adminUrl) {
    const html = layout(subject, p(intro) + (pairs && pairs.length ? rows(pairs) : '') + (adminUrl ? button('Open booking', adminUrl) : ''), 'Sent to the owner only.');
    return { subject, html, text: textOf(pairs || [], intro) };
}

export function ownerConflict(property, booking, nights, adminUrl) {
    return ownerBookingAlert(
        'CHECK DATES: possible double-booking',
        property,
        booking,
        `A calendar block appeared on Airbnb, VRBO or Booking.com during a direct booking's dates. Nothing was cancelled or refunded automatically. Please open the channels, confirm what happened, and decide. (This can also be our own block echoed back by a channel.)`,
        [['Overlapping blocked nights', nights.join(', ')]],
        adminUrl
    );
}

// Short "what just happened" notes to the owner. Same subject/heading pattern as the other owner alerts.

/** Owner clicked "Mark as paid" on a transfer booking. `guestEmailed`: did the confirmation email go out. */
export function ownerTransferPaid(property, booking, guestEmailed, adminUrl) {
    const hasDeposit = booking.security_deposit_cents > 0;
    return ownerBookingAlert(
        'Transfer marked paid',
        property,
        booking,
        'You marked this transfer as paid. The dates are now blocked on your direct calendar feed.',
        [
            ['Amount received', fmtMoney(booking.paid_cents), true],
            booking.balance_cents > 0 ? ['Balance still due', `${fmtMoney(booking.balance_cents)} on ${fmtDateLong(booking.balance_due_date)}`] : null,
            [
                'Guest was emailed',
                guestEmailed
                    ? `Booking confirmation with the signed agreement attached${hasDeposit ? ' and the refundable deposit instructions' : ''}`
                    : 'NOT SENT (the email failed). Open the booking and click "Resend guest confirmation"'
            ]
        ],
        adminUrl
    );
}

/**
 * Booking cancelled from the admin page. info: { refundCents, feeCents, guestEmailed: true | false | null (null = you chose not to email) }.
 * (A balance auto-cancel has its own alert, "CANCELLED (balance not paid)".)
 */
export function ownerCancelled(property, booking, info, adminUrl) {
    const refund = Number(info && info.refundCents) || 0;
    const fee = Number(info && info.feeCents) || 0;
    const emailed = info ? info.guestEmailed : null;
    return ownerBookingAlert(
        'Cancelled',
        property,
        booking,
        'You cancelled this booking. The dates are released on your direct calendar feed. Unblock them on Airbnb, VRBO and Booking.com if you blocked them there.',
        [
            ['Cancelled by', 'You, from the booking admin page'],
            ['Paid by the guest', fmtMoney(booking.paid_cents || 0)],
            ['Refund', refund > 0 ? `${fmtMoney(refund)} to the guest's card` : booking.payment_method === 'transfer' && booking.paid_cents > 0 ? 'None here (transfer: send it back yourself)' : 'None issued'],
            fee > 0 ? ['Stripe fee kept', fmtMoney(fee)] : null,
            ['Guest was emailed', emailed === true ? 'Yes, cancellation notice' : emailed === false ? 'NOT SENT (the email failed)' : 'No (you chose not to)'],
            booking.deposit_hold_status === 'held' ? ['Damage deposit hold', 'Released'] : null
        ],
        adminUrl
    );
}

/** Damage deposit charged (partly or fully) against the hold. */
export function ownerDepositCharged(property, booking, amountCents, reason, guestEmailed, adminUrl) {
    const left = Math.max(0, (booking.security_deposit_cents || 0) - amountCents);
    return ownerBookingAlert(
        'Deposit charged',
        property,
        booking,
        `You charged ${fmtMoney(amountCents)} of the ${fmtMoney(booking.security_deposit_cents || 0)} damage deposit.`,
        [
            ['Reason', reason],
            ['Rest of the hold', left > 0 ? `${fmtMoney(left)} released` : 'Nothing left to release'],
            ['Guest was emailed', guestEmailed ? 'Yes, with the reason' : 'NOT SENT (the email failed)']
        ],
        adminUrl
    );
}

/** Damage deposit hold placed on the guest card (cron) or released (cron after check-out, or by you). */
export function ownerDepositHold(property, booking, kind, adminUrl) {
    const amount = fmtMoney(booking.security_deposit_cents || 0);
    if (kind === 'placed') {
        return ownerBookingAlert('Damage hold placed', property, booking, `A ${amount} damage deposit hold was placed on the guest's card. The guest was emailed.`, [], adminUrl);
    }
    const by = kind === 'released_manual' ? 'You released it from the booking page. The guest was not emailed.' : 'Released automatically after check-out. The guest was emailed.';
    return ownerBookingAlert('Damage hold released', property, booking, `The ${amount} damage deposit hold was released. ${by}`, [], adminUrl);
}

export function ownerTaxReport(monthLabel, lines, totals) {
    const body = lines.length
        ? `<table style="border-collapse:collapse;width:100%;font-size:13px"><tr style="text-align:left;color:#6b7478"><th>Booking</th><th>Condo</th><th>Stay</th><th>Taxable</th><th>State</th><th>Local</th><th>County</th></tr>${lines
              .map((l) => `<tr><td>${h(l.id)}</td><td>${h(l.condo)}</td><td>${h(l.stay)}</td><td>${fmtMoney(l.subtotal)}</td><td>${fmtMoney(l.state)}</td><td>${fmtMoney(l.local)}</td><td>${fmtMoney(l.county)}</td></tr>`)
              .join('')}<tr style="font-weight:bold"><td colspan="3">Total</td><td>${fmtMoney(totals.subtotal)}</td><td>${fmtMoney(totals.state)}</td><td>${fmtMoney(totals.local)}</td><td>${fmtMoney(totals.county)}</td></tr></table>`
        : p('No direct bookings with stays in this month.');
    const html = layout(
        `Direct-booking tax report: ${monthLabel}`,
        p('Direct card and transfer bookings only (Airbnb, VRBO and Booking.com handle their own). By check-in month. File Florida DOR sales tax and the Bay County and Walton County tourist taxes yourself. Confirm treatment with your accountant.') + body,
        'Sent to the owner only.'
    );
    const text = lines.map((l) => `${l.id} ${l.condo} ${l.stay} taxable ${fmtMoney(l.subtotal)} state ${fmtMoney(l.state)} local ${fmtMoney(l.local)} county ${fmtMoney(l.county)}`).join('\n') || 'No direct bookings.';
    return { subject: `Tax report ${monthLabel} (direct bookings)`, html, text };
}

// ------------------------------ marketing emails (specials list) ------------------------------

const SITE = 'https://stayatflorida.com';

/** Footer for every marketing email: why they got it, one-click unsubscribe, and the sender's postal address (CAN-SPAM). */
function marketingFooter(unsubUrl, address) {
    const addr = String(address || '').replace(/\r\n?/g, '\n').trim();
    const addrHtml = addr ? `<br>${h(addr).replace(/\n/g, '<br>')}` : '';
    return `You are getting this because you signed up for specials at stayatflorida.com.<br><a href="${h(unsubUrl)}" style="color:#6b7478">Unsubscribe</a> any time.<br>Questions? Call or text Simone at ${PHONE}.${addrHtml}`;
}

function marketingFooterText(unsubUrl, address) {
    const addr = String(address || '').replace(/\r\n?/g, '\n').trim();
    return ['--', 'You are getting this because you signed up for specials at stayatflorida.com.', `Unsubscribe: ${unsubUrl}`, `Questions? Call or text Simone at ${PHONE}.`, addr].filter(Boolean).join('\n');
}

/** Owner's plain text to safe HTML: blank line = new paragraph, single newline = line break, https links become links. */
export function marketingBodyHtml(text) {
    const clean = String(text == null ? '' : text).replace(/\r\n?/g, '\n').trim();
    if (!clean) return '';
    return clean
        .split(/\n{2,}/)
        .map((para) => {
            const safe = h(para).replace(/(https:\/\/[^\s<]+)/g, (m) => {
                const trail = /[.,;:!?)]+$/.exec(m);
                const url = trail ? m.slice(0, m.length - trail[0].length) : m;
                return `<a href="${url}" style="color:#2f7f86">${url}</a>${trail ? trail[0] : ''}`;
            });
            return p(safe.replace(/\n/g, '<br>'));
        })
        .join('');
}

/** Headers that give mail clients a one-click unsubscribe button (RFC 8058). */
export function unsubscribeHeaders(unsubUrl) {
    return { 'List-Unsubscribe': `<${unsubUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
}

/** Sent once when someone joins the specials list. */
export function subscriberWelcome(unsubUrl, address) {
    const html = layout(
        'You are on the list',
        p('Thank you for signing up. We will email you now and then when we have specials, open dates, or news from our Florida Gulf Coast condos. No spam, and you can unsubscribe at any time.') +
            p('When you are ready to plan a stay, booking direct with the owner is the best price.') +
            button('See our condos', `${SITE}/#properties`),
        marketingFooter(unsubUrl, address)
    );
    return {
        subject: 'You are on the StayAtFlorida specials list',
        html,
        text: `Thank you for signing up. We will email you now and then when we have specials, open dates, or news from our Florida Gulf Coast condos. No spam, and you can unsubscribe at any time.\n\nSee our condos: ${SITE}/#properties\n\n${marketingFooterText(unsubUrl, address)}`,
        headers: unsubscribeHeaders(unsubUrl)
    };
}

/** A specials email written by the owner on /admin/subscribers. */
export function specialsBroadcast(subject, body, unsubUrl, address) {
    const html = layout(String(subject || '').trim(), marketingBodyHtml(body) + button('Book direct and save', SITE), marketingFooter(unsubUrl, address));
    return {
        subject: String(subject || '').trim(),
        html,
        text: `${String(body || '').trim()}\n\nBook direct: ${SITE}\n\n${marketingFooterText(unsubUrl, address)}`,
        headers: unsubscribeHeaders(unsubUrl)
    };
}
