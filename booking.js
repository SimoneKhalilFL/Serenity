// ==========================================
// Direct booking (Stripe card payments + Zelle / Venmo / Cash App requests)
// ==========================================
// Loaded after app.js and config.js. Active only when BOOKING_API_URL is set in config.js.
// The backend lives in worker/ (Cloudflare Worker). See docs/payments/DIRECT-BOOKING.md.
//
// Price shown = "card price" (today's price + 3%). Paying by transfer is shown as a ~3% saving.
// All numbers on screen come from shared/booking-pricing.js, the same file the Worker uses.

/** Acceptance statements. Keep identical to worker/src/agreement.js (a test checks this). */
const DBK_AGE_STATEMENT = 'I confirm I am 25 years of age or older and I am the primary guest staying at the property.';
const DBK_AGREE_STATEMENT = 'I have read and agree to this Rental Agreement and the cancellation policy.';

const DBK_CALL_TEXT = 'Same-day stays: please call (281) 706-1652 to confirm availability.';

let dbkState = { quote: null, method: 'card', submitting: false };

function dbkPricing() {
    return typeof StayBookingPricing === 'object' ? StayBookingPricing : null;
}

function isDirectBookingEnabled() {
    return typeof BOOKING_API_URL === 'string' && BOOKING_API_URL.trim() !== '' && !!dbkPricing();
}

function isDirectBookableProperty(property) {
    const ids = typeof BOOKING_PROPERTY_IDS !== 'undefined' ? BOOKING_PROPERTY_IDS : [];
    return !!property && ids.indexOf(property.id) !== -1;
}

function dbkApiUrl(path) {
    return `${String(BOOKING_API_URL).replace(/\/$/, '')}${path}`;
}

function dbkMoney(cents) {
    return dbkPricing().formatMoney(cents);
}

function dbkToday() {
    return dbkPricing().todayInTz(new Date());
}

function dbkSelectedDates() {
    if (!selectedStartDate || !selectedEndDate) return null;
    return { checkIn: dateToString(selectedStartDate), checkOut: dateToString(selectedEndDate) };
}

function dbkLongDate(ymd) {
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}

/** Local quote for the sidebar (the booking window asks the server for the final numbers). */
function getDirectQuote(property) {
    const dates = dbkSelectedDates();
    if (!dates || !isDirectBookingEnabled() || !isDirectBookableProperty(property)) return null;
    const P = dbkPricing();
    const today = dbkToday();
    const prices = syncedPricingByListingId[property.id] || {};
    const check = P.validateStay({ checkIn: dates.checkIn, checkOut: dates.checkOut, today, prices, minStayMap: null });
    const sameDay = !check.ok && check.code === 'same_day';
    if (!check.ok && !sameDay) return { error: check, dates };
    const quote = P.computeQuote({ property, prices, checkIn: dates.checkIn, checkOut: dates.checkOut, today });
    return { quote, dates, sameDay };
}

function dbkScheduleLine(quote, method) {
    const s = method === 'transfer' ? quote.scheduleTransfer : quote.scheduleCard;
    if (s.full) return `Pay in full at booking: <strong>${dbkMoney(s.payNowCents)}</strong>.`;
    const how = method === 'transfer' ? 'by Zelle, Venmo or Cash App' : 'charged automatically to your card';
    return `Pay <strong>${dbkMoney(s.payNowCents)}</strong> now (50%). Balance of ${dbkMoney(s.balanceCents)} is due ${dbkLongDate(s.balanceDueDate)}, ${how}.`;
}

function dbkSavingsLine(quote) {
    return `Prefer not to pay by card? Pay by Zelle, Venmo or Cash App and save about 3% (${dbkMoney(quote.transferSavingsCents)}).`;
}

/** Refundable damage deposit in cents (from the quote, which uses the same config value the Worker stores). */
function dbkDepositCents(property, quote) {
    if (quote && typeof quote.securityDepositCents === 'number') return quote.securityDepositCents;
    return Math.round(getRefundableDamageDeposit(property) * 100);
}

/** Deposit wording that follows the chosen payment method. Never part of the rental total. */
function dbkDepositNote(property, method, quote) {
    const cents = dbkDepositCents(property, quote);
    if (!(cents > 0)) return '';
    const amount = dbkMoney(cents);
    if (method === 'transfer') {
        return `Refundable damage deposit ${amount}, due 2 days before check-in (send it by Zelle, Venmo or Cash App, the same way you pay), returned 2 days after check-out. It is not part of the rental total.`;
    }
    return `${amount} refundable damage deposit: a hold on your card about 2 days before check-in, released about 2 days after check-out. It is not part of the rental total.`;
}

// ---------------------------------------------------------------- sidebar
/** Replaces the price calculator + sidebar when direct booking is on. Returns true if it rendered. */
function renderDirectPriceCalculator(property, trustSidebar) {
    const info = getDirectQuote(property);
    if (!info) return false;
    const container = document.getElementById('price-calculator');
    const quickPricing = document.getElementById('quick-pricing');
    if (!container) return false;
    if (info.error) {
        container.innerHTML = `<p class="dbk-note dbk-note--warn">${escapeHtml(info.error.message)}</p>`;
        if (quickPricing) quickPricing.innerHTML = `<h3>Booking Summary</h3><p class="dbk-note dbk-note--warn">${escapeHtml(info.error.message)}</p>${trustSidebar}`;
        return true;
    }
    const q = info.quote;
    const nights = q.nights;
    const cta = info.sameDay
        ? `<p class="dbk-note dbk-note--warn">${DBK_CALL_TEXT} <a href="tel:+12817061652">(281) 706-1652</a></p>`
        : `<button class="btn btn-primary" style="width: 100%;" onclick="showContactModal()">Book now</button>`;
    const ctaSmall = info.sameDay
        ? `<p class="dbk-note dbk-note--warn">${DBK_CALL_TEXT} <a href="tel:+12817061652">(281) 706-1652</a></p>`
        : `<button class="btn btn-primary btn-sm" style="width: 100%;" onclick="showContactModal()">Book now</button>`;
    container.innerHTML = `
        <div class="price-breakdown">
            <div class="price-line"><span class="price-label">Nightly Rate<span class="price-line-note">${nights} ${nights === 1 ? 'night' : 'nights'}</span></span><span class="price-value">${formatCurrency(q.card.nightlyCents / 100)}</span></div>
            <div class="price-line"><span class="price-label">Cleaning Fee</span><span class="price-value">${formatCurrency(q.card.cleaningCents / 100)}</span></div>
            <div class="price-line"><span class="price-label">Taxes</span><span class="price-value">${formatCurrency(q.card.taxCents / 100)}</span></div>
            <div class="price-line total price-line--estimated-total"><span class="price-label">Total</span><span class="price-total">${formatCurrency(q.card.totalCents / 100)}</span></div>
            <p class="price-trust-note" data-testid="price-trust-note">No OTA service fees when booking direct.</p>
        </div>
        <p class="dbk-note">${dbkScheduleLine(q, 'card')}</p>
        <p class="dbk-note dbk-note--save">${dbkSavingsLine(q)}</p>
        ${cta}
    `;
    if (quickPricing) {
        const checkInStr = selectedStartDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        const checkOutStr = selectedEndDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        const depositLine = getRefundableDamageDeposit(property) > 0
            ? `<p class="quick-pricing-deposit"><span class="quick-pricing-deposit-amount">${formatCurrency(getRefundableDamageDeposit(property))}</span> Refundable damage deposit</p>`
            : '';
        quickPricing.innerHTML = `
            <h3>Booking Summary</h3>
            <div class="quick-pricing-dates" style="font-size: 0.875rem; color: var(--text-secondary); margin-bottom: 0.75rem;">${checkInStr} &ndash; ${checkOutStr} (${nights} ${nights === 1 ? 'night' : 'nights'})</div>
            <div class="property-price" style="margin-bottom: 0.5rem;">${formatCurrency(q.card.totalCents / 100)} <span style="font-size: 0.875rem; font-weight: normal;">total</span></div>
            ${depositLine}
            ${ctaSmall}
            ${trustSidebar}
        `;
    }
    return true;
}

// ---------------------------------------------------------------- booking window
function showDirectBookingModal() {
    const property = currentProperty;
    const dates = dbkSelectedDates();
    if (!property || !dates) return false;
    dbkState = { quote: null, method: 'card', submitting: false };
    lastFocusedBeforeModal = document.activeElement;
    const modal = document.createElement('div');
    modal.className = 'contact-modal-overlay';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'dbk-title');
    modal.innerHTML = `<div class="contact-modal contact-form-modal dbk-modal">
        <button class="contact-modal-close" type="button" aria-label="Close booking window" onclick="closeContactModal()">&times;</button>
        <h3 id="dbk-title">Book ${escapeHtml(property.title)}</h3>
        <div id="dbk-body"><p class="dbk-note">Checking your dates&hellip;</p></div>
    </div>`;
    modal.onclick = function (e) { if (e.target === modal) closeContactModal(); };
    document.body.appendChild(modal);
    document.body.style.overflow = 'hidden';
    void dbkLoadQuote(property, dates);
    return true;
}

async function dbkLoadQuote(property, dates) {
    const body = document.getElementById('dbk-body');
    try {
        const res = await fetch(dbkApiUrl('/api/quote'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ propertyId: property.id, checkIn: dates.checkIn, checkOut: dates.checkOut })
        });
        const data = await res.json();
        if (!data.ok) {
            const tel = data.code === 'same_day' || data.code === 'too_long' || data.code === 'too_far'
                ? ' <a href="tel:+12817061652">(281) 706-1652</a>' : '';
            body.innerHTML = `<p class="dbk-note dbk-note--warn">${escapeHtml(data.message || 'These dates cannot be booked online.')}${tel}</p>
                <button type="button" class="btn btn-primary" style="width:100%" onclick="closeContactModal()">Choose different dates</button>`;
            return;
        }
        dbkState.quote = data.quote;
        dbkRenderForm(property);
    } catch (e) {
        body.innerHTML = `<p class="dbk-note dbk-note--warn">We could not reach the booking service. Please try again, or call <a href="tel:+12817061652">(281) 706-1652</a>.</p>`;
    }
}

function dbkSummaryHtml(q, method) {
    const v = method === 'transfer' ? q.transfer : q.card;
    const depositCents = typeof q.securityDepositCents === 'number' ? q.securityDepositCents : 0;
    return `
        <div class="booking-summary dbk-summary">
            <div class="booking-summary-row"><span>Check-in</span><span>${dbkLongDate(q.checkIn)}</span></div>
            <div class="booking-summary-row"><span>Check-out</span><span>${dbkLongDate(q.checkOut)}</span></div>
            <div class="booking-summary-row"><span>Nightly rate (${q.nights} ${q.nights === 1 ? 'night' : 'nights'})</span><span>${dbkMoney(v.nightlyCents)}</span></div>
            <div class="booking-summary-row"><span>Cleaning fee</span><span>${dbkMoney(v.cleaningCents)}</span></div>
            <div class="booking-summary-row"><span>Taxes</span><span>${dbkMoney(v.taxCents)}</span></div>
            <div class="booking-summary-row total"><span>Total${method === 'transfer' ? ' (transfer price)' : ''}</span><span>${dbkMoney(v.totalCents)}</span></div>
            ${depositCents > 0 ? `<div class="booking-summary-row booking-summary-deposit"><span>Refundable damage deposit (not part of the total)</span><span>${dbkMoney(depositCents)}</span></div>` : ''}
        </div>`;
}

/** Full agreement text for this condo, from the same shared file the Worker prints in the signed PDF. */
function dbkFullAgreementHtml(property) {
    const lib = typeof StayRentalAgreement === 'object' ? StayRentalAgreement : null;
    if (!lib) return '';
    const c = getSiteContact();
    const sections = lib.terms(property, {
        formatMoney: dbkMoney,
        depositCents: Math.round(getRefundableDamageDeposit(property) * 100),
        cancellationNote: c.cancellationNote
    });
    let n = 1;
    const body = sections.map((s) => {
        let html = `<h4>${n++}. ${escapeHtml(s.title)}</h4>`;
        let open = false;
        for (const item of s.items) {
            const bullet = item.indexOf('- ') === 0;
            if (bullet && !open) { html += '<ul>'; open = true; }
            if (!bullet && open) { html += '</ul>'; open = false; }
            html += bullet ? `<li>${escapeHtml(item.slice(2))}</li>` : `<p>${escapeHtml(item)}</p>`;
        }
        if (open) html += '</ul>';
        return html;
    }).join('');
    return `
        <div class="dbk-agreement dbk-agreement--full" tabindex="0" role="region" aria-label="Rental agreement for ${escapeHtml(property.title)}">
            <p><strong>Vacation Rental Agreement: ${escapeHtml(property.title)}</strong>. Please read all of it before you sign. Your dates, price and payment schedule are shown above the form, and a signed PDF copy is emailed to you and saved with your booking.</p>
            ${body}
            <p>See also our <a href="terms.html" target="_blank" rel="noopener">Terms</a> and <a href="privacy.html" target="_blank" rel="noopener">Privacy Policy</a>.</p>
        </div>`;
}

function dbkRulesHtml(property) {
    const full = dbkFullAgreementHtml(property);
    if (full) return full;
    const rules = (property.houseRules || []).map((r) => `<li>${escapeHtml(r.name)}</li>`).join('');
    const c = getSiteContact();
    return `
        <div class="dbk-agreement" tabindex="0" aria-label="Rental agreement summary">
            <p><strong>Rental Agreement (summary)</strong>. A full signed copy is emailed to you and saved with your booking.</p>
            <ul>
                <li>Primary guest must be 25 or older. Maximum ${property.maxGuests} guests.</li>
                ${rules}
                <li>Refundable damage deposit: ${formatCurrency(getRefundableDamageDeposit(property))}.</li>
                <li>Cancellation: ${escapeHtml(c.cancellationNote)}</li>
                <li>The guest is responsible for damage beyond normal wear and tear.</li>
            </ul>
            <p>See also our <a href="terms.html" target="_blank" rel="noopener">Terms</a>.</p>
        </div>`;
}

function dbkRenderForm(property) {
    const q = dbkState.quote;
    const body = document.getElementById('dbk-body');
    const maxG = property.maxGuests || 2;
    const guestOptions = Array.from({ length: maxG }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join('');
    body.innerHTML = `
        <div id="dbk-summary">${dbkSummaryHtml(q, 'card')}</div>
        <p class="dbk-note" id="dbk-schedule">${dbkScheduleLine(q, 'card')}</p>
        <p class="dbk-note" id="dbk-deposit">${escapeHtml(dbkDepositNote(property, 'card', q))}</p>
        <p class="dbk-note" id="dbk-cancel-policy">Cancellation: ${escapeHtml(getSiteContact().cancellationNote || '')} ${escapeHtml(getSiteContact().cancellationFeeNote || '')}</p>
        <form id="dbk-form" onsubmit="dbkSubmit(event)" novalidate>
            <div class="form-group"><label for="dbk-name">Full name <span class="required">*</span></label>
                <input type="text" id="dbk-name" autocomplete="name" required maxlength="100"></div>
            <div class="form-group"><label for="dbk-email">Email <span class="required">*</span></label>
                <input type="email" id="dbk-email" autocomplete="email" required maxlength="254"></div>
            <div class="form-group"><label for="dbk-phone">Phone <span class="required">*</span></label>
                <input type="tel" id="dbk-phone" autocomplete="tel" required maxlength="30"></div>
            <div class="form-group"><label for="dbk-guests">Guests</label>
                <select id="dbk-guests">${guestOptions}</select></div>
            <input type="text" id="dbk-website" name="website" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px;height:0;width:0;opacity:0">
            <fieldset class="dbk-method"><legend>How would you like to pay?</legend>
                <label class="dbk-radio"><input type="radio" name="dbk-method" value="card" checked onchange="dbkMethodChanged()"> <span><strong>Card, Apple Pay or Google Pay</strong> (secure checkout by Stripe)</span></label>
                <label class="dbk-radio"><input type="radio" name="dbk-method" value="transfer" onchange="dbkMethodChanged()"> <span><strong>Zelle, Venmo or Cash App</strong>: save about 3% (${dbkMoney(q.transferSavingsCents)}). Your dates are held only after you pay and Simone confirms.</span></label>
            </fieldset>
            ${dbkRulesHtml(property)}
            <div class="form-group"><label class="dbk-check"><input type="checkbox" id="dbk-age"> <span>${escapeHtml(DBK_AGE_STATEMENT)}</span></label></div>
            <div class="form-group"><label class="dbk-check"><input type="checkbox" id="dbk-agree"> <span>${escapeHtml(DBK_AGREE_STATEMENT)}</span></label></div>
            <div class="form-group"><label for="dbk-sign">Type your full name to sign <span class="required">*</span></label>
                <input type="text" id="dbk-sign" autocomplete="off" required maxlength="100"></div>
            <p class="form-submit-status" id="dbk-status" role="status" aria-live="polite"></p>
            <button type="submit" class="btn btn-primary" id="dbk-submit" style="width:100%">${dbkSubmitLabel('card', q)}</button>
        </form>
        <p class="dbk-fineprint" id="dbk-fineprint">${escapeHtml(dbkSavingsLine(q))} Handles are shown after you choose that option. Dates are not held until payment is received.</p>
        <p class="dbk-fineprint">Questions? Call or text Simone at <a href="tel:+12817061652">(281) 706-1652</a>.</p>`;
    setTimeout(() => { const el = document.getElementById('dbk-name'); if (el) el.focus(); }, 100);
}

function dbkSubmitLabel(method, q) {
    const s = method === 'transfer' ? q.scheduleTransfer : q.scheduleCard;
    return method === 'transfer' ? 'Request to book and pay by transfer' : `Continue to secure payment (${dbkMoney(s.payNowCents)})`;
}

function dbkMethodChanged() {
    const q = dbkState.quote;
    const checked = document.querySelector('input[name="dbk-method"]:checked');
    dbkState.method = checked ? checked.value : 'card';
    document.getElementById('dbk-summary').innerHTML = dbkSummaryHtml(q, dbkState.method);
    document.getElementById('dbk-schedule').innerHTML = dbkScheduleLine(q, dbkState.method);
    const depositEl = document.getElementById('dbk-deposit');
    if (depositEl) depositEl.textContent = dbkDepositNote(currentProperty, dbkState.method, q);
    document.getElementById('dbk-submit').textContent = dbkSubmitLabel(dbkState.method, q);
}

function dbkSetStatus(message, isError) {
    const el = document.getElementById('dbk-status');
    if (!el) return;
    el.className = 'form-submit-status' + (isError ? '' : ' form-submit-status--success');
    el.textContent = message;
}

async function dbkSubmit(event) {
    event.preventDefault();
    if (dbkState.submitting) return;
    const property = currentProperty;
    const dates = dbkSelectedDates();
    const q = dbkState.quote;
    if (!property || !dates || !q) return;
    const name = document.getElementById('dbk-name').value.trim();
    const email = document.getElementById('dbk-email').value.trim();
    const phone = document.getElementById('dbk-phone').value.trim();
    const sign = document.getElementById('dbk-sign').value.trim();
    if (name.length < 2) return dbkSetStatus('Please enter your full name.', true);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return dbkSetStatus('Please enter a valid email address.', true);
    if (phone.replace(/\D/g, '').length < 7) return dbkSetStatus('Please enter a valid phone number.', true);
    if (!document.getElementById('dbk-age').checked) return dbkSetStatus('Please confirm you are 25 or older.', true);
    if (!document.getElementById('dbk-agree').checked) return dbkSetStatus('Please accept the rental agreement.', true);
    if (sign.length < 2) return dbkSetStatus('Please type your full name to sign.', true);

    const method = dbkState.method;
    const btn = document.getElementById('dbk-submit');
    dbkState.submitting = true;
    btn.disabled = true;
    btn.textContent = method === 'card' ? 'Preparing secure checkout…' : 'Sending request…';
    dbkSetStatus('', false);
    const params = getMetaContentParams(property);
    params.value = Number(((method === 'transfer' ? q.transfer : q.card).totalCents / 100).toFixed(2));
    try {
        const res = await fetch(dbkApiUrl('/api/book'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                propertyId: property.id,
                checkIn: dates.checkIn,
                checkOut: dates.checkOut,
                guests: Number(document.getElementById('dbk-guests').value),
                method,
                guest: { name, email, phone },
                agreement: { typedName: sign, over25: true, accepted: true },
                website: document.getElementById('dbk-website').value
            })
        });
        const data = await res.json();
        if (!data.ok) {
            dbkSetStatus(data.message || 'We could not complete your booking. Please call (281) 706-1652.', true);
            if (data.code === 'dates_taken') delete syncedUnavailableByListingId[property.id];
            return;
        }
        if (data.method === 'card' && data.url) {
            try { sessionStorage.setItem('dbk_last', JSON.stringify({ id: data.bookingId, params })); } catch (_) { /* private mode */ }
            trackMetaEvent('InitiateCheckout', params);
            window.location.href = data.url;
            return;
        }
        trackMetaEvent('Lead', params);
        dbkShowTransferDone(property, q, data);
    } catch (e) {
        dbkSetStatus('Network error. Please try again or call (281) 706-1652.', true);
    } finally {
        dbkState.submitting = false;
        const b = document.getElementById('dbk-submit');
        if (b) { b.disabled = false; b.textContent = dbkSubmitLabel(dbkState.method, q); }
    }
}

function dbkShowTransferDone(property, q, data) {
    const h = typeof PAYMENT_HANDLES === 'object' ? PAYMENT_HANDLES : { zelle: '', venmo: '', cashapp: '' };
    const body = document.getElementById('dbk-body');
    body.innerHTML = `
        <p class="dbk-note dbk-note--save"><strong>Request received.</strong> We emailed you these instructions and your agreement copy.</p>
        <p class="dbk-note">Send <strong>${dbkMoney(data.payNowCents)}</strong> with the note <strong>${escapeHtml(data.bookingId)}</strong> to any one of:</p>
        <ul class="dbk-handles">
            <li>Zelle: <strong>${escapeHtml(h.zelle)}</strong></li>
            <li>Venmo: <strong>${escapeHtml(h.venmo)}</strong></li>
            <li>Cash App: <strong>${escapeHtml(h.cashapp)}</strong></li>
        </ul>
        ${dbkDepositCents(property, q) > 0 ? `<p class="dbk-note"><strong>Refundable damage deposit: ${escapeHtml(dbkMoney(dbkDepositCents(property, q)))}.</strong> Due 2 days before check-in (send it by Zelle, Venmo or Cash App, the same way you pay), returned 2 days after check-out. It is not part of the rental total. We emailed you the details and will remind you.</p>` : ''}
        <p class="dbk-note dbk-note--warn"><strong>Your dates are not held until your payment is received and Simone confirms it.</strong> Another guest could book them first.</p>
        <button type="button" class="btn btn-primary" style="width:100%" onclick="closeContactModal()">Close</button>`;
}

// ---------------------------------------------------------------- returning from Stripe
function dbkHandleReturn() {
    let params;
    try { params = new URLSearchParams(window.location.search); } catch (_) { return; }
    const state = params.get('booking');
    if (!state) return;
    const messages = {
        success: ['Payment received. Thank you!', 'Your booking is confirmed. We emailed your confirmation and signed rental agreement. If you do not see it within a few minutes, check your spam folder or call (281) 706-1652.'],
        cancelled: ['Payment not completed', 'Your payment was not completed. Your dates are held for a short time. You can pick them again on the calendar to try again.'],
        'balance-paid': ['Balance paid. Thank you!', 'You are paid in full. A receipt was emailed to you.'],
        'balance-cancelled': ['Payment not completed', 'Your balance payment was not completed. Use the link in your email to try again, or call (281) 706-1652.']
    };
    const msg = messages[state];
    if (!msg) return;
    if (state === 'success') {
        try {
            const last = JSON.parse(sessionStorage.getItem('dbk_last') || 'null');
            if (last && last.params) trackMetaEvent('Purchase', last.params);
            sessionStorage.removeItem('dbk_last');
        } catch (_) { /* no-op */ }
    }
    const cleaned = new URL(window.location.href);
    cleaned.searchParams.delete('booking');
    cleaned.searchParams.delete('id');
    history.replaceState(history.state, '', cleaned.pathname + cleaned.search + cleaned.hash);
    lastFocusedBeforeModal = document.activeElement;
    const modal = document.createElement('div');
    modal.className = 'contact-modal-overlay';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'dbk-return-title');
    modal.innerHTML = `<div class="contact-modal contact-form-modal dbk-modal">
        <button class="contact-modal-close" type="button" aria-label="Close" onclick="closeContactModal()">&times;</button>
        <h3 id="dbk-return-title">${escapeHtml(msg[0])}</h3><p class="dbk-note">${escapeHtml(msg[1])}</p>
        <button type="button" class="btn btn-primary" style="width:100%" onclick="closeContactModal()">Close</button></div>`;
    modal.onclick = function (e) { if (e.target === modal) closeContactModal(); };
    document.body.appendChild(modal);
    document.body.style.overflow = 'hidden';
}

/** Pull dates held by a card checkout in progress or a confirmed direct booking into the calendar. */
async function dbkFetchDirectBlocks(propertyId) {
    if (!isDirectBookingEnabled()) return [];
    try {
        const res = await fetch(dbkApiUrl(`/api/availability/${propertyId}`), { cache: 'no-store' });
        if (!res.ok) return [];
        const data = await res.json();
        return Array.isArray(data.dates) ? data.dates : [];
    } catch (_) {
        return [];
    }
}

document.addEventListener('DOMContentLoaded', () => {
    setTimeout(dbkHandleReturn, 600);
});
