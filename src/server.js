import express from 'express';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { fileURLToPath } from 'node:url';
import { openDb, seedIfEmpty } from './db.js';
import { createService, HttpError } from './service.js';
import { parseConfirmation, nowIST, PLATFORM_INFO, SOURCE_LABELS } from './logic.js';
import { razorpayEnabled, whatsappEnabled, verifyRazorpaySignature } from './integrations.js';

export function createApp(db) {
  const svc = createService(db);
  const app = express();

  // Health check for Render. Must stay above the password check, or deploys fail with 401.
  app.get('/healthz', (req, res) => res.json({ ok: true }));

  // Razorpay webhooks need the raw body to check the signature.
  app.post('/webhooks/razorpay', express.raw({ type: '*/*' }), (req, res) => {
    if (!verifyRazorpaySignature(req.body, req.get('x-razorpay-signature'))) return res.status(401).send('bad signature');
    const event = JSON.parse(req.body.toString('utf8'));
    if (event.event === 'payment_link.paid') {
      const link = event.payload?.payment_link?.entity;
      if (link) svc.markPaidByLinkId(link.id, link.amount_paid);
    }
    res.json({ ok: true });
  });

  // Customer-facing UPI payment page (sent in WhatsApp messages). Public, guarded by a random token.
  app.get('/pay/:id/:token', async (req, res) => {
    const p = svc.payPage(Number(req.params.id), req.params.token);
    if (!p) return res.status(404).send('Payment link not found');
    const qr = p.upi ? await QRCode.toDataURL(p.upi, { margin: 1, width: 260 }) : null;
    const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pay ${esc(p.venue)}</title><link rel="stylesheet" href="/styles.css"></head><body class="pay">
<main class="pay-card"><h1>${esc(p.venue)}</h1><p>${esc(p.court)}<br>${esc(p.slot)}</p>
${p.due > 0 ? `<p class="due">Rs ${p.due}</p><a class="btn primary big" href="${esc(p.upi)}">Pay with any UPI app</a>
<p class="muted">Or scan with GPay, PhonePe or Paytm</p><img src="${qr}" alt="UPI QR code" width="260" height="260">
<p class="muted small">After paying, show the confirmation at the counter.</p>` : '<p class="due paid">Paid. See you on court!</p>'}
</main></body></html>`);
  });

  // Inbound forwarded booking confirmations (email-forwarding service or a webhook from a partner).
  app.post('/inbound/confirmation', express.text({ type: '*/*', limit: '200kb' }), (req, res, next) => {
    try {
      if (process.env.INBOUND_TOKEN && req.query.token !== process.env.INBOUND_TOKEN) throw new HttpError(401, 'bad token');
      res.json(svc.importConfirmation(parseConfirmation(req.body)));
    } catch (e) {
      next(e);
    }
  });

  // Staff app: optional password so a public Render URL is not open to everyone.
  app.use((req, res, next) => {
    const password = process.env.APP_PASSWORD;
    if (!password) return next();
    const [, encoded] = (req.get('authorization') || '').split(' ');
    const given = encoded ? Buffer.from(encoded, 'base64').toString().split(':').slice(1).join(':') : '';
    const ok = given.length === password.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(password));
    if (ok) return next();
    res.set('WWW-Authenticate', 'Basic realm="CMSport"').status(401).send('Login required');
  });

  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));
  app.use(express.json());

  const wrap = (fn) => async (req, res, next) => {
    try {
      res.json(await fn(req));
    } catch (e) {
      next(e);
    }
  };

  app.get('/api/meta', wrap(() => ({
    venue: svc.venue(),
    today: nowIST().date,
    sources: SOURCE_LABELS,
    platforms: PLATFORM_INFO,
    integrations: { razorpay: razorpayEnabled(), whatsapp: whatsappEnabled() },
  })));
  app.get('/api/day/:date', wrap((req) => svc.day(req.params.date)));
  app.post('/api/bookings', wrap((req) => svc.createAndConfirm(req.body)));
  app.get('/api/bookings/:id', wrap((req) => svc.getBooking(Number(req.params.id))));
  app.post('/api/bookings/:id/cancel', wrap((req) => svc.cancelBooking(Number(req.params.id))));
  app.post('/api/bookings/:id/payments', wrap((req) => svc.recordPayment(Number(req.params.id), req.body)));
  app.post('/api/bookings/:id/payment-link', wrap((req) => svc.paymentLink(Number(req.params.id))));
  app.post('/api/bookings/:id/request-payment', wrap((req) => svc.sendPaymentRequest(Number(req.params.id), req.body?.kind)));
  app.post('/api/import', wrap((req) => svc.importConfirmation(parseConfirmation(req.body.text))));
  app.get('/api/sync-tasks', wrap(() => svc.openTasks()));
  app.post('/api/sync-tasks/:id/done', wrap((req) => (svc.completeTask(Number(req.params.id)), { ok: true })));
  app.get('/api/dues', wrap(() => svc.dues()));
  app.get('/api/messages', wrap(() => svc.messages()));
  app.post('/api/summary/:date/send', wrap((req) => svc.sendOwnerSummary(req.params.date)));
  app.post('/api/reminders/run', wrap(async () => ({ sent: await svc.runReminders() })));
  app.put('/api/settings', wrap((req) => svc.updateSettings(req.body)));
  app.post('/api/courts', wrap((req) => svc.saveCourt(req.body)));

  app.use((err, req, res, _next) => {
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: err.message, ...(err.extra || {}) });
  });

  return { app, svc };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const db = openDb();
  if (seedIfEmpty(db)) console.log('Seeded demo venue');
  const { app, svc } = createApp(db);
  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => console.log(`CMSport running on http://localhost:${port}`));
  setInterval(() => svc.runReminders().catch((e) => console.error('reminders', e)), 60_000);
}
