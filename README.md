# The Safe Place — thesafeplace.eu

The website plus the private-experience booking system.

## Website (plain HTML/CSS)

- `index.html`, `styles.css`, `assets/`: the home page
- `book.html`, `booking.css`, `booking.js`, `calendar.js`, `booking-view.js`: "A Moment for You" page with the 7-step booking flow
- `manage.html`, `manage.js`: customers view, reschedule, cancel or book package sessions via their private link (no account)
- `terms.html`, `privacy.html`: booking terms and privacy policy
- `admin/`: password-protected admin dashboard

Things still to fill in on the home page are marked `data-todo` in `index.html` (Instagram, Meetup and WhatsApp links). The contact form sends to hello@thesafeplace.eu via formsubmit.co.

## Booking system (server)

- `server/src/app.js`: the API (public booking, manage link, admin)
- `server/src/lib/`: availability (Europe/Zurich), bookings & packages, Swiss QR bill, e-mails, Google Calendar, auth
- `server/migrations/`: database schema (SQLite / Cloudflare D1)
- `server/src/worker.js`: Cloudflare Workers entry; `server/src/node-server.js`: the same app on Node.js
- `server/test/`: end-to-end tests (`npm test`)

Run locally (Node.js 22.13+):

```bash
npm install
ADMIN_SETUP_TOKEN=choose-a-code DEV_OUTBOX=1 npm run dev   # http://localhost:8787
```

Without `RESEND_API_KEY`, e-mails are not sent; with `DEV_OUTBOX=1` you can read them at `/api/dev/outbox`.

Going live: see [DEPLOY.md](DEPLOY.md).
