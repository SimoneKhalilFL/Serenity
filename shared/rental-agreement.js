/**
 * Shared rental agreement terms. Loaded as a plain <script> on the site (exposes window.StayRentalAgreement)
 * and imported by the booking Worker (worker/src/agreement.js). The guest reads the exact same text on the
 * booking form that is printed in the signed PDF, so keep this file dependency-free and ES2017.
 *
 * Property-specific facts live in config.js on each property (`rentalAgreement`, `houseRules`, `maxGuests`).
 * They come from the guest handbooks (handbook/*) and the owner's signed Majestic Sun agreement.
 * Booking-specific numbers (dates, price, payment schedule) are NOT here: the Worker prints them above the terms.
 *
 * Not legal advice: have a Florida attorney review this wording before relying on it.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.StayRentalAgreement = factory();
    }
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    /** Bump when any wording below (or any property `rentalAgreement` text in config.js) changes. Stored with every signed booking. */
    const VERSION = '2026-12-v7';
    /** Card refunds: Stripe keeps its fee when a payment is refunded, so it comes out of the refund. config.js SITE_CONTACT.cancellationFeeNote must equal this. */
    const CARD_FEE_NOTE = 'Card payments: the card processing fee Stripe charges us (about 2.9% + $0.30 on each payment) is not returned when a payment is refunded, so that fee is deducted from the amount we refund to you.';
    const HOST_NAME = 'Simone Khalil, doing business as StayAtFlorida';
    const HOST_PHONE = '(281) 706-1652';

    /** Agreed charges for serious rule violations (from the owner's signed agreement). */
    const FINES = {
        occupancy: 50000,
        smoking: 50000,
        pets: 50000,
        falseReservation: 30000
    };

    function ruleValue(property, re) {
        const rule = ((property && property.houseRules) || []).find((r) => re.test(r.name));
        return rule ? rule.name.replace(re, '').trim() : '';
    }

    function list(items) {
        return (items || []).filter(Boolean).map((t) => `- ${t}`);
    }

    function section(title, items) {
        return { title, items: items.filter(Boolean) };
    }

    /**
     * Returns the standard terms for a property as [{ title, items }]. Items starting with "- " are bullet points,
     * everything else is a paragraph. opts: { formatMoney, depositCents, cancellationNote, paymentMethod }.
     * paymentMethod 'card' | 'transfer' prints only that deposit wording; omit it to show both (booking form).
     */
    function terms(property, opts) {
        const o = opts || {};
        const money = o.formatMoney || ((c) => '$' + (c / 100).toFixed(2));
        const ra = (property && property.rentalAgreement) || {};
        const name = (property && property.title) || 'the Property';
        const maxGuests = (property && property.maxGuests) || 2;
        const checkIn = ruleValue(property, /^Check-in:\s*/i) || '4:00 PM';
        const checkOut = ruleValue(property, /^Check-out:\s*/i) || '10:00 AM';
        const quiet = ruleValue(property, /^Quiet Hours:\s*/i) || '10 PM - 8 AM';
        const deposit = money(o.depositCents != null ? o.depositCents : 30000);
        const resort = ra.resort || 'the resort';
        const county = ra.county || 'the county where the Property is located';
        const f = (k) => money(ra.fines && ra.fines[k] != null ? ra.fines[k] : FINES[k]);

        const depositCard = `If you pay by card, a hold of ${deposit} is placed on the card you used at booking (or a replacement card you provide) about 2 days before check-in. A hold is an authorization, not a charge. It is released about 2 days after check-out if no claim is made. Your bank may take several days to show the release.`;
        const depositTransfer = `If you pay by Zelle, Venmo or Cash App, you send the refundable deposit of ${deposit} by the same method 2 days before check-in, in addition to the rental total. It is returned by the same method about 2 days after check-out if no claim is made.`;
        const depositItems = [`A refundable damage deposit of ${deposit} secures the Guest's obligations under this agreement.`];
        if (o.paymentMethod === 'card') depositItems.push(depositCard);
        else if (o.paymentMethod === 'transfer') depositItems.push(depositTransfer);
        else depositItems.push(depositCard, depositTransfer);
        depositItems.push(
            'The deposit is released in full when all of these are true:',
            '- There is no damage to the Property, furniture or contents beyond ordinary wear and tear.',
            '- Trash and debris are put in the designated chutes or dumpsters, and dishes are loaded in the dishwasher.',
            '- All linens, bath towels, wristbands, parking passes and other items provided are accounted for.',
            `- The Guest has left by ${checkOut} on the departure date.`,
            '- Furniture and decor have not been moved, changed or rearranged.',
            'If the Host finds damage, a missing item, excessive cleaning, or a charge owed under this agreement, the Host may charge it against the deposit (up to the deposit amount) and will email you what was found and the cost. The rest of the deposit is released.',
            'The deposit is not a limit on what the Guest owes. The Guest remains responsible for damage beyond normal wear and tear even if it costs more than the deposit.'
        );

        return [
            section('About this agreement', [
                `This Vacation Rental Agreement is between the Host (${HOST_NAME}) and the primary guest named in the booking (the "Guest") for a short-term stay at ${name} (the "Property"). By signing, the Guest agrees to follow all terms, conditions and property rules in it and takes full responsibility for every member of the Guest's party and all visitors.`,
                'This is a short-term vacation rental. It is not a residential lease and does not create a landlord-tenant relationship. The Guest has a right to occupy the Property only on the dates booked.',
                'The Guest signs electronically by typing their name. Under Florida and federal law this is a legal signature, and the records saved with the booking (your typed name, date and time, and the device address you booked from) can be used to show you accepted this agreement.'
            ]),
            section('The Property', [
                ra.unit || `${name} is a vacation rental condominium.`,
                ra.resort ? `The Property is located in ${ra.resort}. The exact address and arrival details are sent before check-in.` : 'The exact address and arrival details are sent before check-in.'
            ]),
            section('Check-in, check-out and access', [
                `Check-in is from ${checkIn} on the arrival date. Check-out is by ${checkOut} on the departure date.`,
                ra.earlyLate || 'Early check-in and late check-out are not guaranteed. They are possible only if the Host agrees in writing and may cost extra.',
                'If the Guest does not leave by check-out time without the Host\'s agreement, the Host may charge for the extra time and for any resulting costs.',
                ...list(ra.accessNotes),
                'Door codes, keys and passes are for the registered guests only. Do not share them or copy them. Report any lost key, code or pass to the Host right away. The Host may charge the cost to replace anything lost.'
            ]),
            section('Who may stay', [
                'The primary guest must be 25 years of age or older, must stay at the Property for the whole booking, and is responsible for everyone in the Guest\'s party. Unaccompanied guests under 25 are not allowed.',
                `No more than ${maxGuests} people, counting adults, children and infants, may stay at the Property. Only the registered guests may sleep at the Property. Visitors are not allowed to stay overnight, and the total number of people at the Property may never go over ${maxGuests}.`,
                'The Guest may not sublet, resell or assign the booking, and may not use the Property for business, filming, events or any illegal purpose. A booking made under false pretenses is cancelled right away.'
            ]),
            section('Price, taxes and payment', [
                'The price, taxes, cleaning fee and payment schedule for this booking are shown in the booking details above. All amounts are in US dollars. Taxes are collected by the Host and paid to the taxing authorities.',
                'Fees charged by the resort or building (for example registration, parking or amenity fees) are separate, are set by them, and are paid by the Guest directly to them.',
                'If a scheduled card payment is declined, the Host will email a link to pay with another card. If the balance is still unpaid after the retry period, the Host may cancel the booking and release the dates.',
                'Please contact the Host before disputing any charge with your bank. The Host will work with you to fix any mistake. The Host may recover chargebacks and costs for amounts that are properly owed.'
            ]),
            section('Cancellation and changes', [
                `Cancellation policy: ${o.cancellationNote || 'See the booking confirmation.'}`,
                'Days are counted before the check-in date. To cancel, call or email the Host. Refunds are returned by the original method of payment.',
                o.paymentMethod === 'transfer' ? null : o.cancellationFeeNote || CARD_FEE_NOTE,
                'Leaving early, arriving late or not using all nights does not entitle the Guest to a refund.',
                'Date or guest changes need the Host\'s approval and depend on availability. The price for the new dates applies.'
            ]),
            section('Storms, hurricanes and emergencies', [
                `Refunds for weather are given only if ${county} authorities issue a mandatory evacuation order that covers the Property${ra.resort ? ` (${ra.resort})` : ''}. In that case the Host refunds the lodging and taxes for the nights affected by the order, on a pro-rated basis, starting from the night the order takes effect. Cleaning, processing and administrative fees are not refundable. Please tell the Host by email or phone.`,
                'There is no refund for a forecast, a watch or warning without a mandatory evacuation order, a voluntary evacuation, rain or rough weather, beach flags or closures, rip currents, red tide, seaweed, jellyfish, water quality, road or traffic problems, or the Guest\'s own travel problems. Travel insurance is recommended.',
                'The Host is not responsible for delay or failure caused by events outside the Host\'s control, including storms, fire, utility outages, resort or government orders, construction and acts of third parties.'
            ]),
            section('Refundable damage deposit', depositItems),
            section('House rules', [
                '- No smoking or vaping anywhere in the Property, on the balcony, or in building common areas.',
                '- No parties, events or gatherings of any kind.',
                '- No pets. Service animals that the law requires the Property to allow are welcome. Please tell the Host before you arrive.',
                `- Quiet hours are ${quiet}. No unruly behavior or loud noise at any time. Be considerate of neighbors.`,
                '- No fireworks, drugs or illegal substances, and no illegal activity.',
                '- Never throw items from the balcony or hang items from it. Do not feed birds.',
                '- No grills, candles or open flames on the balcony. Use only the resort\'s grilling areas.',
                '- Follow all resort, building and association rules and the instructions of resort staff.',
                '- Do not move, change or rearrange furniture or decor, and do not remove any item provided with the Property.',
                '- Report damage, broken items or any problem to the Host right away.',
                ...list(ra.extraRules)
            ]),
            section('Fines and agreed charges', [
                'These rules protect the Property, the neighbors and the next guests. If the Guest or the Guest\'s party breaks them, the Host may end the stay on the spot (see "Ending the stay early") and the following agreed charges apply:',
                `- More guests than allowed, or unauthorized guests staying: ${f('occupancy')}${ra.occupancyPerDay ? ' per day' : ''}.`,
                `- Smoking or vaping in the Property or on the balcony: ${f('smoking')} plus any additional cleaning fees.`,
                `- Pets, other than service animals the law requires: ${f('pets')} plus any additional cleaning fees. The Guest also forfeits the rent paid for the stay.`,
                `- Sublet or assigned booking, or a booking made under false pretenses: ${f('falseReservation')}. The Guest also forfeits the payments made.`,
                'The parties agree that these charges are a fair estimate of the extra cleaning, lost income and disruption that is hard to measure, and are not a penalty. Any fine the resort or building charges the Host because of the Guest\'s party is also owed by the Guest.',
                'The Host first applies amounts owed to the damage deposit. Anything left over is charged to the card the Guest used at booking (the Guest authorizes this when paying by card, and the Host emails the reason and amount) or is invoiced to the Guest.'
            ]),
            section(`Resort and building rules (${resort === 'the resort' ? 'resort' : resort})`, [
                `${resort === 'the resort' ? 'The resort' : resort} has its own rules and may change them, close amenities or limit access. The Host does not control them. Please follow the signs and the staff.`,
                ...list(ra.resortRules)
            ]),
            ra.parkingRules && ra.parkingRules.length ? section('Parking', list(ra.parkingRules)) : null,
            section('Linens, laundry and supplies', [
                ...list(ra.supplies),
                'The Host does not offer daily housekeeping or maid service during the stay.'
            ]),
            ra.itemFees && ra.itemFees.length
                ? section('Charges for missing or damaged items', [
                    'Please help keep these extras available for every guest. These charges can be applied to the deposit as described above:',
                    ...list(ra.itemFees)
                ])
                : null,
            section('Safety, balcony, pools and the beach', [
                'The Property has a balcony above the Gulf. Never sit or stand on railings or let children climb them. Keep furniture away from the railing and supervise children at all times.',
                'Pools, hot tubs, fitness areas, the beach and the Gulf are used at your own risk. They are run by the resort or are public areas. There may be no lifeguard. Children need active adult supervision around water. Obey the posted rules and beach warning flags. Glass is not allowed in pool areas.',
                'Do not tamper with smoke or carbon monoxide detectors. In an emergency call 911 and then the Host.'
            ]),
            section('Care of the Property and check-out', [
                'Leave the Property in the condition you found it, apart from normal use. Please take out your trash and do not leave food that can spoil.',
                ra.checkoutSteps && ra.checkoutSteps.length ? 'Before you leave, please:' : null,
                ...list(ra.checkoutSteps),
                'The cleaning fee covers the standard cleaning after your stay. Extra cleaning, damage or missing items may be charged as described in the deposit and charges sections.'
            ]),
            section('Condition, amenities and repairs', [
                'The Property is rented as shown and described. Photos and descriptions are a general guide.',
                'Resort amenities such as pools, hot tubs, fitness areas, parking, elevators and beach services belong to the resort or others and can close for weather, maintenance or renovation. The Host is not responsible for these changes.',
                'No refunds are given for temporary outages or failures of appliances, electronics (such as TVs, Wi-Fi or remotes) or amenities. Tell the Host right away if something stops working, and the Host will make prompt efforts to get it fixed.'
            ]),
            section('Host access', [
                'The Host or the Host\'s cleaners, maintenance or resort staff may enter the Property in an emergency, to make urgent repairs, or if the Host reasonably believes the rules are being broken. Otherwise the Host will try to give notice first.'
            ]),
            section('Responsibility and liability', [
                'The Guest is responsible for damage to the Property, resort property or its contents caused by the Guest, the Guest\'s party or their visitors, beyond normal wear and tear.',
                'To the fullest extent allowed by Florida law, the Guest accepts the risks of the stay and agrees that the Host is not responsible for injury, illness, death, or loss, theft or damage of belongings, including from the balcony, common areas, pools, beach, amenities, other people, or events outside the Host\'s control. This does not cover the Host\'s own gross negligence or willful misconduct, and it does not limit any right that cannot be limited by law.',
                'The Guest agrees to indemnify and hold the Host harmless from claims, costs and legal fees arising from the Guest\'s use of the Property, common areas and amenities, or from the Guest\'s party breaking this agreement or the law.',
                'The Guest is encouraged to carry travel and personal property insurance.'
            ]),
            section('Ending the stay early', [
                'The Host may end the stay right away, and the Guest must leave, for a serious or repeated breach of this agreement, including more guests than allowed, unauthorized guests, a party, smoking or vaping, pets, illegal activity, danger to people or the Property, or serious disturbance of neighbors. No refund is due in that case, and costs and charges may be taken from the deposit and the card used at booking.'
            ]),
            section('Electronic records and notices', [
                'The Guest agrees to receive this agreement, receipts and notices by email and text at the contact details given at booking. A copy of this signed agreement is emailed to the Guest and kept with the booking.',
                'The Host collects and stores booking and payment information as described in the Privacy Policy on stayatflorida.com.'
            ]),
            section('General', [
                'This agreement is governed by Florida law.',
                'This agreement, the booking details and the arrival instructions are the whole agreement between the Host and the Guest. If anything on the website, a listing or a handbook is different, this agreement controls. Changes must be in writing from the Host.',
                'If a part of this agreement is found to be unenforceable, the rest still applies.',
                `Contact the Host: call or text ${HOST_PHONE}. For a police, fire or medical emergency, dial 911.`
            ])
        ].filter(Boolean);
    }

    return {
        VERSION,
        HOST_NAME,
        HOST_PHONE,
        CARD_FEE_NOTE,
        FINES,
        terms
    };
});
