# Direct booking (Stripe) – setup and operations

Online booking for stayatflorida.com: **Stripe Checkout** (card) + **Cloudflare Worker** (`worker/`) + D1 (database) + R2 (signed agreements) + Resend (email).

Nothing is live until `BOOKING_API_URL` in `config.js` is set. While it is empty, the site keeps the old email-request flow.

## How it behaves

| Topic | Rule |
|---|---|
| Card price | Today's site price + 3% (built into nightly rate and cleaning fee), then 12% tax |
| Zelle / Venmo / Cash App | Today's site price. Guest sends a request, **dates are NOT blocked** until you click **Mark as paid** in the owner email |
| Same-day check-in | Not bookable online. Guest must call (281) 706-1652. Next-day is fine |
| Max online stay | 30 nights; up to 12 months ahead; PriceLabs min stay enforced |
| Payment schedule (card) | 50% at booking; balance auto-charged 60 days before check-in (same day the free-cancellation window closes). Inside 60 days: pay in full |
| Balance failure | Retries daily, 4 tries, then booking is cancelled (dates released, owner emailed, **no automatic refund**) |
| Taxes shown to guests | **One "Taxes" line** (the total) in the website form, every email, the pay-balance page and the signed agreement PDF (agreement text v7, `2026-12-v7`: "Taxes are collected by the Host and paid to the taxing authorities."). The state / local / county split stays only in the stored `price_json` and in the owner's monthly tax report. The tax rate rules themselves are unchanged (`shared/booking-pricing.js`) |
| Damage deposit | $300, never part of the total or the taxes. Card: hold at check-in minus 2 days, released check-out plus 2 days. **Transfer: the guest sends it by Zelle / Venmo / Cash App 2 days before check-in (note = booking number); you return it 2 days after check-out.** It is stored for transfer bookings too (`security_deposit_cents`, `deposit_hold_status = manual`). Guests see the amount, due date and return rule in the website summary, the transfer instructions, the confirmed email, the balance reminder and the agreement; you see it in the transfer-request email and on the booking page. The daily cron sends confirmed transfer guests one extra reminder 5 days or less before check-in (flag `deposit_reminder`). The system does not track "deposit received" for transfers |
| Agreement | Guest ticks "25 or older" + "I agree". Saved in D1 and as a PDF in R2, and the PDF is emailed to guest and owner |
| Conflicts | Live OTA iCal check at quote and at pay time + atomic DB check. If a conflict still appears later, **owner is emailed; the system changes nothing** |
| Card refunds and the Stripe fee | **Stripe keeps its processing fee (about 2.9% + $0.30 per payment) when a payment is refunded, so on a guest cancellation that fee is deducted from the refund.** Guests are told in the agreement (cancellation section, card wording; `shared/rental-agreement.js` `CARD_FEE_NOTE`, version `2026-12-v7`), `terms.html`, the card confirmation email and the cancellation emails. The same sentence is `SITE_CONTACT.cancellationFeeNote` in `config.js` (keep the two equal; a worker test checks it). Guests cancel by calling or emailing you; there is no self-service cancel link. On the booking admin page, **Cancel** offers **Refund minus Stripe fee** (the default for card bookings 60 or more days before check-in; inside 60 days the default is *No refund*), **Full refund** (use it when the cancellation is on your side, for example a date conflict) and **No refund**. The fee is read from Stripe for each payment (`PaymentIntent -> latest_charge -> balance_transaction.fee`, never estimated), balance payment first, and the screen shows "Will refund $X (paid $Y minus Stripe fee $Z)". If Stripe cannot report the fee yet, that option is disabled and nothing is refunded. The event log keeps `fee_cents`. Example: a $30.57 card payment has a $1.19 fee, so the guest gets $29.38. The guest cancellation email states the amount paid, the fee kept and the amount refunded |
| Owner emails | Every owner email about one booking has the **guest name, condo, dates and booking id in both the subject and the heading**, for example `New booking: Simone Khalil - Westlight, Sep 9-12, 2027 (3 nights) [SAF-S5HJBT]`, and its table starts with booking id, guest name, phone, email and number of guests. Covers: new booking, transfer request, conflicts, balance paid / failed / auto-cancelled, unpaid transfer balance, deposit hold failed, arrival-instruction reminder, disputes (matched to the booking by the disputed payment). Short "what just happened" notes (owner only, sent once): **Transfer marked paid** (amount received, dates blocked, what the guest was emailed), **Cancelled** (cancelled from the admin page: refund, Stripe fee kept, whether the guest was emailed, hold released; a balance auto-cancel keeps its own `CANCELLED (balance not paid)` alert), **Deposit charged** (amount, reason, rest released), **Damage hold placed** / **Damage hold released** (automatic, or released by you). The monthly tax report has no single guest. The booking form has no free-text message field, so there is no guest message to show |

## One-time setup (about 45 min)

1. **Stripe**: open account, turn on cards, Apple Pay/Google Pay and Radar; set statement descriptor `STAYATFLORIDA`. Use test mode first (`sk_test_...`).
2. **Resend**: add and verify `stayatflorida.com` (DNS records), so `bookings@stayatflorida.com` can send. Create an API key.
3. **Cloudflare** (from `worker/`, after `npm install`):
   ```
   npx wrangler login
   npx wrangler d1 create stayatflorida-bookings      # paste database_id into wrangler.toml
   npx wrangler r2 bucket create stayatflorida-agreements
   npm run db:init                                    # applies schema.sql to the remote D1
   npx wrangler secret put STRIPE_SECRET_KEY
   npx wrangler secret put RESEND_API_KEY
   npx wrangler secret put LINK_SECRET                # any long random string. REQUIRED
   npx wrangler secret put ADMIN_SETUP_KEY            # any long random string
   npx wrangler secret put CALENDAR_FEEDS_JSON        # same JSON as the GitHub secret used by scripts/sync-calendars.cjs
   npm run deploy
   ```
4. Put the deployed URL (`https://stayatflorida-booking.<you>.workers.dev`) in `worker/wrangler.toml` as `WORKER_URL`, then `npm run deploy` again.
5. **Stripe webhook**: endpoint `<WORKER_URL>/api/webhook/stripe`, events `checkout.session.completed`, `checkout.session.expired`, `charge.dispute.created`. Copy the signing secret: `npx wrangler secret put STRIPE_WEBHOOK_SECRET`, then redeploy.
6. Open `<WORKER_URL>/admin/setup?k=<ADMIN_SETUP_KEY>`. It shows config checks and the **secret iCal URL for each property**. Paste those into Airbnb, VRBO and Booking.com as an *imported calendar* so direct bookings block them.
7. In `config.js` set `BOOKING_API_URL = '<WORKER_URL>'`, commit, push.
8. Test with Stripe test card `4242 4242 4242 4242`, then do one real low-value booking, then switch to `sk_live_...` and a live webhook secret.

## Day-to-day

- Everything is automatic for card bookings. You get an email per booking.
- Transfer request email: when the money arrives, click the link, then **Mark as paid** (this blocks the dates and sends the guest confirmation). For the balance, **Mark balance paid**.
- Damage claim: open the booking admin page, **Capture deposit** (or **Release**).
- Run tests: `node --test worker/test/index.js` (from repo root).

## Guest messages (check-in info, check-out info, thank-you)

Private arrival text (address, Wi-Fi, codes, steps) is **never stored in this repo**. It lives only in the remote D1 table `property_messages` (created by `worker/migrations/002-property-messages.sql`, also in `schema.sql`).

- **Edit the text:** open `<WORKER_URL>/admin/messages?k=<ADMIN_SETUP_KEY>` (linked from the setup page and the bookings list). One check-in box and one check-out box per condo. Placeholders `{first_name}`, `{check_in}`, `{check_out}`, `{unit}` (and the code placeholders below) are filled in per guest. HTML you type is shown as plain text. If a box is empty, guests get the short generic email and the booking page shows a warning.
- **Buttons:** every **confirmed** booking (card or transfer) has a "Guest messages" card with **Send check-in info** (optional "Door code or personal note" box, shown in a highlighted block), **Send check-out info** and **Send thank-you**. Each shows "Sent <time>" or "Not sent yet", and can be sent again ("Send ... again"). Each form carries a one-time nonce, so a double-click or refresh sends once. Pending, transfer-request, cancelled and expired bookings show the buttons disabled with the reason. The bookings list has a **Messages** column with the three sent dates and small quick-send buttons (with a confirm box; the quick check-in send has no personal note).
- **Replies:** mail goes to the guest with reply-to set to the owner. The door code/personal note is emailed but never written to the activity log (the log only records that the message was sent).
- **Automation:** sending a message sets the same flag the cron uses (`pre_arrival`, `checkout_reminder`, `review_request`), so the cron never duplicates it. Daily cron (after 9am Central): 7 days before check-in the generic pre-arrival email still goes to the guest and the owner gets an alert with a link to the booking page (click **Send check-in info** there); the day before check-out the guest gets the stored check-out text (generic reminder if empty); 1 to 5 days after check-out the guest gets the thank-you. Payment, balance and deposit logic is untouched.

### Look of the check-in / check-out emails

Both emails use one card layout (`worker/src/message-layout.js`): friendly greeting, colored header, a **Quick facts** card (dates and times, address with a Maps link, Wi-Fi network and password boxes, booking number), a big boxed door-code/personal-note callout, then the stored text split into one card per UPPERCASE heading (emoji only in the HTML body; subject and plain-text version stay ASCII), real numbered / bulleted lists, bold "Label:" words, tap-to-call phone numbers and a warm sign-off from Simone. Unknown headings get a generic icon; text with no headings becomes a single card. To get nice cards, write the stored text with headings in CAPITALS on their own line after a blank line (for example `WI-FI`, `WHEN YOU ARRIVE`) and steps as `1.`, `2.`. A line like `Safe travels...` ending with `Simone, StayAtFlorida` is used as the sign-off. Attachments are unchanged.

### Google review link (thank-you email)

Global setting `google_review_url` in the D1 table `settings` (`key`, `value`, `updated_at`; `schema.sql` and `worker/migrations/005-settings.sql`). Paste it in the **Google review link** box on `/admin/messages` (must start with `https://`; empty removes it). With a link, the thank-you email has a big "Leave us a Google review" button and the line "If you enjoyed your stay, a Google review helps other travelers find us." (no star rating is requested). Without one it keeps the old wording and `/admin/messages` and the booking page show the warning "Google review link not set". Cron and button sends both read the setting. The test copy of the thank-you uses a made-up `example.com` link, only while no real link is saved and only in test mode. The URL is not in the repo.

### Rotating access codes (placeholders)

Garage, fitness, pool and Wi-Fi values change, so they are **not** in the message text. They live in the D1 table `property_codes` (`property_id`, `key`, `value`, `updated_at`; never in the repo) and are typed in the **Current access codes** box under each condo on `/admin/messages` (each field shows its "last updated" date, and a warning while empty). Keys: Twenty First (4) `garage_code` (quarterly), `wifi_network`, `wifi_password`; Westlight (5) `fitness_code`, `pool_code` (monthly: see the monthly schedule below, the single value is only the fallback). The "how often it changes" note is only a small helper hint in the admin box, never in the guest text. Write `{garage_code}`, `{wifi_network}`, `{wifi_password}`, `{fitness_code}` or `{pool_code}` in the check-in / check-out text; they are filled in (HTML-escaped) when a message is sent. **A message whose text uses a placeholder with an empty value is never sent**: the booking page disables that button and says "Add the pool code in Messages first.", quick-send in the bookings list shows the same note, and the cron skips it quietly (nothing is marked sent, it retries the next day). The generic 7-day pre-arrival email is unaffected.

**Tidewater (Twenty First, property 4) garage / grill code:** `garage_code` is the resort's quarterly guest code. It opens the parking garage **and** the grill-area entry/exit door; every other door needs the guest's wristbands. The Twenty First check-in text (D1) says "Garage and grill-area keypad code: {garage_code} (all other doors need your wristbands)". The code was set in D1 on 2026-12-21 for **Q1 2027** (the value is never written in the repo or docs). It changes every quarter: **the next update is due before April 1, 2027** (then before each quarter start: July 1, Oct 1, Jan 1). Update it in the **Current access codes** box on `/admin/messages` (it shows "Last updated"), or the check-in email keeps sending the old code.

### Monthly code schedule (Westlight pool / B lobby and fitness)

Some codes change every month, so the Worker keeps a schedule in the D1 table `property_code_schedule` (`property_id`, `code_key`, `year`, `month`, `code`; primary key on the first four; migration `worker/migrations/006-code-schedule.sql`, also in `schema.sql`). The values live **only in remote D1**, never in the repo, tests, docs, commit messages or logs. Westlight (property 5) has a row per month for `pool_code` (the "Pool and B lobby" code) and `fitness_code`; the 2027 months were loaded on 2026-12-22 (24 rows).

How a code is chosen for a stay (same for any property and any code key, in the guest emails and in the owner test copies):

| Situation | What the guest sees |
| --- | --- |
| The key has a row for the **check-in** month | That month's code |
| The stay has a night in a later month whose code differs (a night on or after the 1st; the check-out day does not count) | `1111 (changes to 2222 on February 1)`; with 3+ months `1111 (changes to 2222 on February 1, then to 3333 on March 1)`; across New Year the year is added (`January 1, 2028`). A month with the same code as the one before is not mentioned |
| No row for the check-in month | The single value in `property_codes` (the **Current access codes** box) |
| No row and no single value (also: the check-in month is scheduled but a later month of the stay is not) | **Not sent**: the booking-page button is disabled and says "Add the pool code in Messages first.", the cron skips check-out, and test copies show `[CODE NOT SET YET]` |

Owner visibility: `/admin/messages` shows, under each condo's access-code box, a read-only line per rotating code such as "Pool code: 2026: none; 2027: Jan-Dec loaded" (months only, never values), plus a warning when any month in the next 60 days has no code (no row and no single value). The daily job (after 9:00 Central) also emails the owner **once per booking** ("Access code not loaded") when a confirmed stay that starts within 30 days has a check-in or check-out text that needs a code with no value for those dates. It names the missing code only.

**Loading next year's codes** (from `worker/`; use a temp file outside the repo and delete it afterwards; the `0000` values below are placeholders, type the real ones only in the temp file):

```
$sql = Join-Path $env:TEMP 'saf-codes-next-year.sql'
# Put the real SQL in $sql (INSERT OR REPLACE ... one row per property/key/month), for example:
#   INSERT OR REPLACE INTO property_code_schedule (property_id, code_key, year, month, code) VALUES
#   (5,'pool_code',2028,1,'0000'),(5,'fitness_code',2028,1,'0000'),
#   (5,'pool_code',2028,2,'0000'),(5,'fitness_code',2028,2,'0000');   -- ...and so on for all 12 months
npx wrangler d1 execute stayatflorida-bookings --remote --file="$sql"
Remove-Item $sql -Force
npx wrangler d1 execute stayatflorida-bookings --remote --command "SELECT year, COUNT(*) AS n FROM property_code_schedule WHERE property_id = 5 GROUP BY year"
```

`INSERT OR REPLACE` also fixes a single month later. Expect 24 rows per year for Westlight (12 months, pool and fitness). The count query shows numbers only. Never put the SQL file inside the repo and never paste real codes into a command line, a commit message or a log. Load the new year before **December 1** so December stays that cross into January resolve; the `/admin/messages` line shows when it is missing.

**Tidewater (Twenty First, property 4)** has no monthly schedule: its quarterly `garage_code` still uses the single value in `property_codes` (see above), which is also the fallback for any month without a schedule row.

### Attachments

On `/admin/messages`, each condo has an **Attachments** box with an upload form per email (check-in, check-out, thank-you). PDF, PNG, JPG, JPEG or DOCX (extension, declared type and file signature are checked); max 10 MB per file, 5 files per condo and email, 25 MB together. Metadata is in D1 `message_attachments`; the bytes are in the existing R2 bucket (binding `AGREEMENTS`) under `message-attachments/<property>/<kind>/<random>-<name>`. Every send of that kind (booking-page button, quick-send, cron check-out / thank-you) attaches the files, and the booking page's Guest messages card lists what each button will attach. If a file cannot be read from R2 the email still goes out without it; the admin result says "Attachment missing: <name>" and a `guest_msg_attachment_missing` event is logged. The generic one-week pre-arrival reminder carries no files. Resend limit: 40 MB per email after base64, so the 25 MB cap fits.

### Test copies of all guest emails

On `/admin/messages` the **Test copies** card has a button **Send me test copies of all guest emails**. It sends 31 sample emails (optional **Only these** box / `only=` field: `checkin`, `checkout`, `thankyou`, `transfer` (instructions + confirmed), `transfer-reminders`, `confirmation`, `owner` (8 owner emails), `cancel` (3 cancellation emails), or exact ids such as `checkin-4`, comma separated; empty = all) (confirmations for both condos with the agreement PDF, transfer, balance, cancellation/refund (including refund minus Stripe fee), deposit, 7-day reminder, 8 owner emails (new booking, transfer request, conflict, transfer marked paid, cancelled, deposit charged, hold placed, hold released), and check-in / check-out / thank-you for both condos) **only to `OWNER_EMAIL`** (never taken from the request), about 700 ms apart. Subjects start with `[TEST] ` and each email has a "Test copy - sample data, not sent to a guest" banner. Data is a made-up booking (`SAF-SAMPLE-<id>`, "Sample Guest", 2027-06-01 to 2027-06-04); check-in / check-out / thank-you use the real stored texts and real R2 attachments (check-in carries the note "Sample door code 0000"). An empty code placeholder shows `[CODE NOT SET YET]` in these test copies only; real sends still refuse while a code is empty. Nothing is written to bookings, events or flags (only the form's one-time nonce, one `job_runs` row, so a double-click sends once). The result page lists each subject as Sent or FAILED, with a button that retries only the failed ones. Code: `worker/src/test-emails.js`.

### Specials email list (marketing sign-up)

Guests can type their email into the "Get our specials" box in the footer of `index.html`, `gear.html`, `terms.html` and `privacy.html` (`subscribe.js`, styles `.footer-subscribe` in `styles.css`; the box is hidden when `BOOKING_API_URL` is empty; the static pages that do not load `config.js` use the production Worker URL set at the top of `subscribe.js`). It is **single opt-in**: the guest types their own address, is added at once and gets a welcome email. People who only booked are **not** added automatically.

- **API:** `POST /api/subscribe` `{ email, source, website }` (`worker/src/subscribers.js`). `website` is a hidden honeypot (the form field is called `company_url`): if filled, the call looks successful but stores nothing. Limit 10 sign-ups per IP per hour (429). Emails are stored lowercased. Someone already on the list gets the same "Thank you" and **no second email** (so the box cannot be used to mail-bomb an address). Re-subscribing after an unsubscribe reactivates the row and sends the welcome again.
- **Table:** D1 `subscribers` (`email` unique, `status` active / unsubscribed, `source`, `client_ip` (rate limit only), `created_at`, `unsubscribed_at`, `welcome_sent_at`, `last_sent_at`, `last_campaign`); `worker/migrations/007-subscribers.sql`, also in `schema.sql`. Data lives only in D1.
- **Unsubscribe:** every marketing email has a personal link `GET /unsubscribe/<id>?t=<token>` (HMAC with `LINK_SECRET`, purpose `unsub`) plus `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers. A GET only shows a confirm button (mail scanners that prefetch links do not unsubscribe anyone); the POST unsubscribes (also serves the mail client's one-click request).
- **Owner page:** `<WORKER_URL>/admin/subscribers?k=<ADMIN_SETUP_KEY>` (linked from the setup page and the bookings list): counts, latest 500 subscribers, **Download CSV** (`&format=csv`, formula-safe), the **mailing address** box, and the compose form (subject + plain-text message; blank line = new paragraph, `https://` links become links). **Send me a test** goes only to `OWNER_EMAIL` (subject `[TEST] ...`, marks nobody as sent). **Send to subscribers** emails active subscribers through Resend's batch endpoint (100 per call, a personal unsubscribe link each), at most `BROADCAST_MAX_PER_SEND` (default 100, optional Worker var; Resend's free plan is about 100 emails a day and 3,000 a month) per click. If the list is bigger, press Send again to continue: a hidden campaign id (`last_campaign`) makes sure nobody gets the same email twice, including on a double click or after a failure.
- **Mailing address (CAN-SPAM):** a physical postal address or P.O. box must be at the bottom of every marketing email. It is saved in the `settings` table (`marketing_postal_address`) from the **Your mailing address** box; **sending to the list is blocked until it is saved** (the test send still works). Each email also says why the person received it and how to unsubscribe.
- **Templates:** `subscriberWelcome`, `specialsBroadcast` in `worker/src/templates.js`. Tests: `worker/test/subscribers.test.js`.
- **Privacy:** `privacy.html` (updated 2026-12-29) describes the list, how to leave it and that Resend sends the emails.
Applying the migrations to an existing database (from `worker/`):

```
npx wrangler d1 execute stayatflorida-bookings --remote --file=migrations/002-property-messages.sql
npx wrangler d1 execute stayatflorida-bookings --remote --file=migrations/003-property-codes.sql
npx wrangler d1 execute stayatflorida-bookings --remote --file=migrations/004-message-attachments.sql
npx wrangler d1 execute stayatflorida-bookings --remote --file=migrations/005-settings.sql
npx wrangler d1 execute stayatflorida-bookings --remote --file=migrations/006-code-schedule.sql
npx wrangler d1 execute stayatflorida-bookings --remote --file=migrations/007-subscribers.sql
```

## Known limits / things to confirm

- **OTA lag**: Airbnb/VRBO/Booking only refresh the Worker iCal every few hours, so a near-term stay booked on both sides in that window can still collide. You are emailed if so.
- **Booking.com iCal import**: Booking.com needs a feed that answers `HEAD` and contains at least one event, otherwise it says "This iCal URL isn't valid". The export answers `HEAD` and, when a property has no direct bookings, carries a harmless placeholder event (SUMMARY `CLOSED - Not available`, dated 2099-12-31, far outside any booking window, blocks nothing). The feed mimics Booking.com's own exports: plain `text/calendar` Content-Type, no `Content-Disposition`, no `X-WR-CALNAME`, no `TRANSP`.
- **Short iCal host `ical.stayatflorida.com`**: a Cloudflare Workers Custom Domain on the owner's own zone, serving the same Worker (same `/ical/<propertyId>/<token>.ics` paths and tokens) at a much shorter URL (82 chars vs 111 on workers.dev) because Booking.com's importer rejected the long workers.dev URL. It is configured in `worker/wrangler.toml` with a top-level `routes = [{ pattern = "ical.stayatflorida.com", custom_domain = true }]` (before any `[table]`); `npx wrangler deploy` creates the DNS record and certificate for that subdomain only (apex/`www` stay on GitHub Pages). `workers_dev = true` is also set explicitly, otherwise adding `routes` makes wrangler disable the workers.dev URL that Airbnb/VRBO already use. The certificate is Cloudflare Universal SSL (Let's Encrypt, ECDSA only). If Booking.com still rejects the URL, the ECDSA-only cert is the likely cause (needs an RSA cert via Cloudflare Advanced Certificate Manager or a custom cert). Links are listed in `Documents\StayAtFlorida-direct-booking-ical-links.txt`.
- **Agreement text** should be reviewed by a Florida attorney. Where it lives:
  - Standard terms: `shared/rental-agreement.js` (the guest reads this exact text on the booking form and it is printed in the signed PDF). Bump its `VERSION` whenever any wording changes. Host name is `HOST_NAME` there; confirm it is the legal owner of the condos.
  - Condo-specific facts (resort, registration fee, checkout steps, unit description): `rentalAgreement` on each property in `config.js`. Keep them in line with `docs/listings/*/MASTER.md`.
  - Signed PDFs are saved in R2 once and never rebuilt, so resent emails carry exactly what the guest signed.
- **Taxes**: confirm with your accountant/DOR how the 3% card uplift is treated (it is currently included in the taxable base).
- If `LINK_SECRET` is missing, confirmation emails fail after the booking is marked confirmed. Set it before going live.
- Online booking pages and `terms.html` / `privacy.html` describe this flow; keep them in sync if rules change (`docs/sync/SYNC_RULES.md`).
