# CMSport prototype

One calendar for a sports venue: walk-ins, phone bookings and Playo / Hudle / District / KheloMore bookings in one place, with a checklist to block sold slots on the other apps, UPI payment links, and WhatsApp confirmations and reminders.

This is a pilot prototype, built to put in front of 3 to 5 Mumbai venues. It runs with no accounts at all (demo mode), and switches on real Razorpay and WhatsApp when keys are added.

## What it does

| Area | In the prototype |
| --- | --- |
| Calendar | Courts as columns, hours as rows, colour by source. Tap an empty slot to book. Peak pricing after 6 PM and on weekends. |
| Double bookings | Refused when staff enter them. A clash coming from a platform is accepted (it already happened) and flagged red on both bookings. |
| Platform sync | Assisted: every sale creates "Block on Playo / Hudle / District" tasks with a link to that app. Cancelling creates "Reopen" tasks. Platform confirmations can be pasted in, or posted to `/inbound/confirmation` by an email-forwarding service. Duplicate platform refs are ignored. |
| Payments | Free mode: a customer page with a UPI button and QR to the venue's UPI ID. Razorpay mode: real payment links, auto-marked paid by webhook. Cash/UPI can be marked by hand. |
| WhatsApp | Booking confirmation, payment link, overdue nudge, automatic reminder 2 hours before the slot, and an owner summary. In demo mode messages show in the WhatsApp tab instead of being sent. |
| Dues | Everything unpaid, with one-tap reminders. |

Not in the prototype: memberships, academies, tournaments, staff roles, automated platform logins, multi-venue.

## Run it locally

Needs Node 22.13 or newer.

```bash
npm install
npm start        # http://localhost:3000, seeded with a demo Mumbai venue
npm test
```

Data lives in `data/cmsport.db` (SQLite). Delete that file to reset to the demo venue.

## Deploy on Render

1. In Render, choose **New > Blueprint** and pick this repo. `render.yaml` sets everything up.
2. Render generates `APP_PASSWORD`. Find it under the service's **Environment** tab; the staff app asks for it (any username).
3. The free plan wipes the database on every deploy or restart. For a real pilot, switch to the Starter plan and uncomment the `disk` block in `render.yaml`.

## Switching on real integrations

All settings are environment variables; see `.env.example`.

**Razorpay:** set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and add a webhook in the Razorpay dashboard to `https://<your-app>/webhooks/razorpay` for the `payment_link.paid` event, with `RAZORPAY_WEBHOOK_SECRET` as its secret.

**WhatsApp:** set up the venue's number on the WhatsApp Business Platform (Meta Cloud API), then set `WA_TOKEN` and `WA_PHONE_NUMBER_ID`. Messages a business starts need Meta-approved templates; set `WA_TEMPLATE_<KIND>` for each kind. Template body variables, in order:

| Kind | Variables |
| --- | --- |
| confirmation | name, court, venue, slot, amount |
| payment | name, amount due, court, slot, payment link |
| nudge | name, amount due, court, slot, payment link |
| reminder | court, venue, start time, amount due |
| summary | date, bookings, billed, collected, due |

**Inbound confirmations:** point an email-forwarding service (for example a Gmail filter forwarding to a parse-to-webhook service) at `POST /inbound/confirmation?token=<INBOUND_TOKEN>` with a body in this format:

```
Platform: Playo
Court: Box Cricket 1
Date: 2026-12-12
Time: 19:00 - 20:00
Name: Rahul
Phone: 98200 12345
Amount: 1500
Ref: PLY12345
```

Each platform's real emails differ. Writing a small parser per platform is the next step once pilot venues forward a few real ones.

## Code map

- `src/logic.js`: pure helpers (conflicts, pricing, UPI links, confirmation parsing, IST time)
- `src/service.js`: booking, payment, sync-task and messaging operations
- `src/integrations.js`: Razorpay and WhatsApp Cloud API clients, simulated when keys are missing
- `src/server.js`: Express routes, the public payment page and the reminder loop
- `public/`: the staff web app (installable to the home screen)
