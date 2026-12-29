/**
 * "Get our specials" email sign-up in the site footer.
 * Posts { email, source, website } to the booking Worker (/api/subscribe). `website` is a hidden honeypot field.
 * Pages that load config.js hide the box when BOOKING_API_URL is empty; the static legal/gear pages use DEFAULT_API.
 */
(function () {
    'use strict';

    var DEFAULT_API = 'https://stayatflorida-booking.floridarental2020.workers.dev';

    function apiBase() {
        var url = typeof BOOKING_API_URL === 'string' ? BOOKING_API_URL : DEFAULT_API;
        return String(url || '').trim().replace(/\/$/, '');
    }

    function init() {
        var boxes = document.querySelectorAll('[data-subscribe]');
        if (!boxes.length) return;
        var base = apiBase();
        Array.prototype.forEach.call(boxes, function (box) {
            if (!base) {
                box.hidden = true;
                return;
            }
            var form = box.querySelector('form');
            var msg = box.querySelector('.subscribe-msg');
            var button = form && form.querySelector('button[type="submit"]');
            if (!form || !msg || !button) return;

            function say(text, ok) {
                msg.textContent = text;
                msg.className = 'subscribe-msg ' + (ok ? 'subscribe-ok' : 'subscribe-err');
            }

            form.addEventListener('submit', function (event) {
                event.preventDefault();
                var email = String(form.elements.email.value || '').trim();
                if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                    say('Please enter a valid email address.', false);
                    form.elements.email.focus();
                    return;
                }
                button.disabled = true;
                say('Signing you up...', true);
                fetch(base + '/api/subscribe', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        email: email,
                        source: box.getAttribute('data-subscribe') || 'footer',
                        website: form.elements.company_url ? form.elements.company_url.value : ''
                    })
                })
                    .then(function (res) {
                        return res.json().catch(function () { return {}; });
                    })
                    .then(function (data) {
                        if (data && data.ok) {
                            form.reset();
                            say(data.message || 'Thank you! You are on the list.', true);
                        } else {
                            say((data && data.message) || 'Sorry, that did not work. Please try again.', false);
                        }
                    })
                    .catch(function () {
                        say('Sorry, we could not reach the sign-up service. Please try again.', false);
                    })
                    .then(function () {
                        button.disabled = false;
                    });
            });
        });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
