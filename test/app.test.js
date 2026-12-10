import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb, seedIfEmpty } from '../src/db.js';
import { createApp } from '../src/server.js';
import { findConflicts, normalisePhone, parseConfirmation, priceFor, upiLink, bookingStartMs, isPeak } from '../src/logic.js';
import { verifyRazorpaySignature } from '../src/integrations.js';

test('conflict detection respects court, date, overlap and cancellation', () => {
  const existing = [
    { id: 1, court_id: 1, date: '2026-12-12', start: 19, duration: 1, status: 'confirmed' },
    { id: 2, court_id: 1, date: '2026-12-12', start: 21, duration: 1, status: 'cancelled' },
  ];
  assert.equal(findConflicts(existing, { courtId: 1, date: '2026-12-12', start: 19.5, duration: 1 }).length, 1);
  assert.equal(findConflicts(existing, { courtId: 1, date: '2026-12-12', start: 20, duration: 1 }).length, 0, 'back to back is fine');
  assert.equal(findConflicts(existing, { courtId: 2, date: '2026-12-12', start: 19, duration: 1 }).length, 0);
  assert.equal(findConflicts(existing, { courtId: 1, date: '2026-12-12', start: 21, duration: 1 }).length, 0, 'cancelled frees the slot');
});

test('phone normalisation', () => {
  assert.equal(normalisePhone('98200 12345'), '919820012345');
  assert.equal(normalisePhone('+91-98200-12345'), '919820012345');
  assert.equal(normalisePhone('098200 12345'), '919820012345');
  assert.equal(normalisePhone('12345'), null);
  assert.equal(normalisePhone('5820012345'), null);
});

test('parses a forwarded confirmation, 24h and am/pm', () => {
  const p = parseConfirmation('Platform: Hudle\nCourt: Padel 1\nDate: 2026-12-12\nTime: 7 pm - 8:30 pm\nName: Asha\nAmount: Rs 2,500\nRef: H-1');
  assert.deepEqual(p.missing, []);
  assert.equal(p.source, 'hudle');
  assert.equal(p.start, 19);
  assert.equal(p.duration, 1.5);
  assert.equal(p.amount, 2500);
  assert.equal(p.externalRef, 'H-1');
  assert.deepEqual(parseConfirmation('hello').missing, ['source', 'courtName', 'date', 'start', 'duration']);
});

test('pricing uses peak rate after 6 PM and on weekends', () => {
  const court = { price_per_hour: 1000, peak_price_per_hour: 1500 };
  assert.equal(isPeak('2026-12-10', 10), false); // Thursday morning
  assert.equal(priceFor(court, '2026-12-10', 17, 2), 2500); // 1 off-peak + 1 peak
  assert.equal(priceFor(court, '2026-12-12', 10, 1), 1500); // Saturday
});

test('UPI link and IST start time', () => {
  const link = upiLink({ upiId: 'a@okaxis', payeeName: 'Arena', amount: 500, note: 'Court 1' });
  assert.match(link, /^upi:\/\/pay\?pa=a%40okaxis&pn=Arena&am=500\.00&cu=INR/);
  assert.equal(new Date(bookingStartMs('2026-12-10', 19)).toISOString(), '2026-12-10T13:30:00.000Z');
});

test('Razorpay webhook signature check', () => {
  const body = Buffer.from('{"x":1}');
  const sig = crypto.createHmac('sha256', 's3cret').update(body).digest('hex');
  assert.equal(verifyRazorpaySignature(body, sig, 's3cret'), true);
  assert.equal(verifyRazorpaySignature(body, 'bad', 's3cret'), false);
});

async function startApp() {
  const db = openDb(':memory:');
  seedIfEmpty(db);
  const { app, svc } = createApp(db);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, method) => {
    const res = await fetch(base + path, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null), res };
  };
  return { db, svc, server, base, call };
}

test('booking flow: walk-in, double booking refused, platform clash flagged, sync tasks, payment', async () => {
  const { server, call, base } = await startApp();
  try {
    const date = '2026-12-14';
    const walkin = await call('/api/bookings', { courtId: 1, date, start: 20, duration: 1, name: 'Ravi', phone: '9820011111', source: 'walkin' });
    assert.equal(walkin.status, 200);
    assert.equal(walkin.body.amount, 1800);
    assert.equal(walkin.body.phone, '919820011111');

    const clash = await call('/api/bookings', { courtId: 1, date, start: 20.5, duration: 1, source: 'phone' });
    assert.equal(clash.status, 409);

    // Walk-in on a venue listed on Playo, Hudle and District: block on all three.
    let tasks = (await call('/api/sync-tasks')).body.filter((t) => t.booking_id === walkin.body.id);
    assert.deepEqual(tasks.map((t) => t.platform).sort(), ['district', 'hudle', 'playo']);

    // Same slot arrives from Playo: accepted but both flagged.
    const imp = await call('/api/import', { text: `Platform: Playo\nCourt: Box Cricket 1\nDate: ${date}\nTime: 20:00 - 21:00\nName: Dev\nAmount: 1800\nRef: P-9` });
    assert.equal(imp.status, 200);
    assert.equal(imp.body.conflict, 1);
    assert.equal(imp.body.paid_amount, 1800);
    assert.equal((await call(`/api/bookings/${walkin.body.id}`)).body.conflict, 1);
    const dup = await call('/api/import', { text: `Platform: Playo\nCourt: Box Cricket 1\nDate: ${date}\nTime: 20:00 - 21:00\nRef: P-9` });
    assert.equal(dup.status, 409, 'same platform ref is not imported twice');

    // Cancelling the Playo one clears the conflict and asks to reopen on Hudle and District.
    await call(`/api/bookings/${imp.body.id}/cancel`, {});
    assert.equal((await call(`/api/bookings/${walkin.body.id}`)).body.conflict, 0);
    tasks = (await call('/api/sync-tasks')).body.filter((t) => t.booking_id === imp.body.id);
    assert.deepEqual(tasks.map((t) => `${t.action}:${t.platform}`).sort(), ['unblock:district', 'unblock:hudle']);

    // Payment request via UPI page, then mark paid.
    const req = await call(`/api/bookings/${walkin.body.id}/request-payment`, {});
    assert.equal(req.status, 200);
    assert.equal(req.body.message.status, 'simulated');
    const page = await fetch(req.body.url.replace(/^https?:\/\/[^/]+/, base));
    const html = await page.text();
    assert.match(html, /Rs 1800/);
    assert.match(html, /upi:\/\/pay\?pa=demoarena%40okaxis/);
    assert.equal((await fetch(`${base}/pay/${walkin.body.id}/wrongtoken`)).status, 404);

    const paid = await call(`/api/bookings/${walkin.body.id}/payments`, { via: 'upi' });
    assert.equal(paid.body.paid_amount, 1800);
    assert.ok(!(await call('/api/dues')).body.some((b) => b.id === walkin.body.id));

    const msgs = (await call('/api/messages')).body;
    assert.deepEqual(msgs.map((m) => m.kind).sort(), ['confirmation', 'payment']);
  } finally {
    server.close();
  }
});

test('reminders go once, only for slots starting within 2 hours', async () => {
  const { server, svc, call } = await startApp();
  try {
    const now = new Date('2026-12-14T12:00:00Z'); // 5:30 PM IST
    await call('/api/bookings', { courtId: 3, date: '2026-12-14', start: 19, duration: 1, phone: '9820022222', source: 'phone', sendConfirmation: false });
    await call('/api/bookings', { courtId: 3, date: '2026-12-14', start: 22, duration: 1, phone: '9820033333', source: 'phone', sendConfirmation: false });
    assert.equal(await svc.runReminders(now), 1);
    assert.equal(await svc.runReminders(now), 0);
  } finally {
    server.close();
  }
});

test('health check stays open when the staff app has a password', async () => {
  process.env.APP_PASSWORD = 'pw';
  const { server, base } = await startApp();
  try {
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await fetch(`${base}/api/meta`)).status, 401);
    const auth = { Authorization: 'Basic ' + Buffer.from('staff:pw').toString('base64') };
    assert.equal((await fetch(`${base}/api/meta`, { headers: auth })).status, 200);
  } finally {
    delete process.env.APP_PASSWORD;
    server.close();
  }
});
