# stayatflorida-booking (Cloudflare Worker)

Backend for direct booking: quotes, Stripe Checkout, webhooks, balance charges, damage-deposit holds, agreements, emails and iCal export.

Setup, behavior and go-live steps: see [`docs/payments/DIRECT-BOOKING.md`](../docs/payments/DIRECT-BOOKING.md).

```
npm install
npm test            # node --test test/index.js   (needs Node 22.5+ for the sqlite-backed tests)
npm run dev         # wrangler dev
npm run deploy
```

Pricing rules are shared with the site through `../shared/booking-pricing.js`, and property data comes from `../config.js`, so the site and the Worker cannot drift apart.
