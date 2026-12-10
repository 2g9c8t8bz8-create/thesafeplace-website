# Booking system: setup guide

This guide takes the website and booking system live on **Cloudflare's free plan**. It takes about 30–45 minutes the first time. Nothing here costs money.

## What runs where

| Part | Service | Cost |
|---|---|---|
| Website, booking page, admin, API | Cloudflare Workers (free: 100,000 requests/day) | CHF 0 |
| Database (bookings, customers, payments) | Cloudflare D1, Western Europe region (free: 5 GB) | CHF 0 |
| Reminders, expiring unpaid bookings, clean-up | Cloudflare Cron Trigger, every 15 minutes | CHF 0 |
| Booking e-mails | Resend (free: 3,000 e-mails/month, 100/day) | CHF 0 |
| Bank transfer + Swiss QR invoice | Built in, your own bank account | CHF 0 per payment |
| TWINT | Your TWINT Business account (hybrid model: 0.99% + CHF 0.09 per payment) | per payment, no monthly fee |
| Google Calendar sync (optional) | Google Cloud service account | CHF 0 |
| Card payments (optional, **off**) | Stripe | percentage per payment |

If e-mail volume ever exceeds 100/day, Resend's next plan is USD 20/month. At today's volumes that is not needed.

## What I need from you (credentials and accounts)

1. **Cloudflare account** (free) – to host everything.
2. **Resend account** (free) – to send booking e-mails from `bookings@thesafeplace.eu`. Resend gives you three DNS records to add to the domain.
3. **Bank details for the QR invoice** – account holder name exactly as at your bank, IBAN, and the address registered with the bank. You enter these yourself in *Admin → Settings*; they are not stored in the code.
4. **TWINT Business** (optional) – an official TWINT business account, to create payment links. No personal TWINT transfers.
5. **Google Calendar** (optional) – a free Google Cloud service account key, and your calendar shared with it.
6. **Meeting details** – the in-person address and the Walk & Talk meeting point, entered in *Admin → Settings → E-mails*. They are only sent in confirmation e-mails, never shown publicly.

## Step by step

All commands run in this repository folder on a computer with Node.js 22 or newer.

```bash
npm install
npx wrangler login                                   # opens Cloudflare in the browser
npx wrangler d1 create safeplace-booking --location weur
```

Copy the `database_id` it prints into `wrangler.toml` (replace `REPLACE_WITH_DATABASE_ID`). Then:

```bash
npm run cf:migrate                                   # creates the tables
npx wrangler secret put LINK_SECRET                  # paste a long random text (48+ characters)
npx wrangler secret put ADMIN_SETUP_TOKEN            # a one-time code you choose, used once below
npx wrangler secret put RESEND_API_KEY               # from resend.com → API Keys
npm run cf:deploy
```

Wrangler prints the address, e.g. `https://thesafeplace.<your-name>.workers.dev`. Until the domain is moved, set `PUBLIC_BASE_URL` in `wrangler.toml` to that address and deploy again, so links in e-mails point to the right place.

Then open `/admin/` on that address, enter the setup code, and create your login. In the admin:

1. **Settings → Bank transfer & Swiss QR invoice**: enter your bank details.
2. **Settings → E-mails & meeting details**: enter the addresses.
3. **Availability**: set your weekly hours and block holidays.
4. **Experiences**: check names, prices and descriptions.
5. Make one test booking on `/book.html`, then confirm the payment in the admin to see the whole journey.

### Using thesafeplace.eu

The domain currently points to GoDaddy. To serve this site on `thesafeplace.eu`, the domain's DNS has to move to Cloudflare (free), then add the domain in *Workers → thesafeplace → Settings → Domains*. Resend also needs its DNS records. **These are DNS changes and will only be made with your go-ahead**; the old site stays live until the new one is verified.

### Google Calendar (optional)

1. In Google Cloud Console create a project, enable the *Google Calendar API*, create a *service account*, and download a JSON key.
2. `npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON` and paste the whole JSON.
3. In Google Calendar → your calendar → *Share with specific people*, add the service account's e-mail with *Make changes to events*.
4. In *Admin → Settings → Google Calendar*, tick "Sync" and enter your calendar ID (usually your Gmail address).

Your private events then block booking times, and bookings appear in your calendar as "Safe Place · Personal Experience · SP-XXXXXX" (never with names).

### TWINT

Create payment links in the TWINT Business app. Add a standard link per experience (*Admin → Experiences*), or a link for a single booking (*booking → Payment details, TWINT link & price* → "Send the payment e-mail"). When the money arrives, confirm the payment in the admin and enter the TWINT fee so revenue reports stay accurate. Turn TWINT on in *Settings → TWINT*.

### Card payments (optional, off)

Only if you decide to accept cards: create a Stripe account, set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` as secrets, add a webhook to `https://<your-domain>/api/webhooks/stripe` for `checkout.session.completed`, and tick *Settings → Card payments*. Payments are confirmed automatically only when Stripe reports them as paid.

## Backups

D1 keeps point-in-time history automatically (Time Travel: 7 days on the free plan). For your own copy:

```bash
npx wrangler d1 export safeplace-booking --remote --output backup.sql
```

The CSV exports in *Admin → Payments & exports* are handy for your accountant.

## Moving off Cloudflare later

The same code runs on any small server with Node.js 22+ and a local SQLite file:

```bash
LINK_SECRET=... ADMIN_SETUP_TOKEN=... RESEND_API_KEY=... PUBLIC_BASE_URL=https://thesafeplace.eu PORT=8787 npm run dev
```

Import a D1 export into the SQLite file at `server/data/booking.db` and put a web server (e.g. Caddy) with HTTPS in front.
