// Business operations shared by the HTTP routes and the reminder loop.
import crypto from 'node:crypto';
import {
  findConflicts,
  validateBooking,
  normalisePhone,
  platformsToBlock,
  priceFor,
  upiLink,
  formatSlot,
  formatHour,
  summarise,
  nowIST,
  bookingStartMs,
  PLATFORMS,
  SOURCE_LABELS,
} from './logic.js';
import { razorpayEnabled, createRazorpayLink, sendWhatsApp } from './integrations.js';

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function createService(db, { publicUrl = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${process.env.PORT || 3000}` } = {}) {
  const q = {
    venue: db.prepare('SELECT * FROM venue WHERE id = 1'),
    courts: db.prepare('SELECT * FROM courts ORDER BY sort, id'),
    court: db.prepare('SELECT * FROM courts WHERE id = ?'),
    courtByName: db.prepare('SELECT * FROM courts WHERE lower(name) = lower(?)'),
    booking: db.prepare('SELECT b.*, c.name AS court_name, c.sport FROM bookings b JOIN courts c ON c.id = b.court_id WHERE b.id = ?'),
    bookingsOn: db.prepare('SELECT b.*, c.name AS court_name, c.sport FROM bookings b JOIN courts c ON c.id = b.court_id WHERE b.date = ? ORDER BY b.start'),
    bookingsOnCourt: db.prepare("SELECT * FROM bookings WHERE date = ? AND court_id = ? AND status != 'cancelled'"),
    byRef: db.prepare("SELECT id FROM bookings WHERE source = ? AND external_ref = ? AND status != 'cancelled'"),
    dues: db.prepare(
      `SELECT b.*, c.name AS court_name, c.sport FROM bookings b JOIN courts c ON c.id = b.court_id
       WHERE b.status != 'cancelled' AND b.paid_amount < b.amount ORDER BY b.date, b.start`,
    ),
    openTasks: db.prepare(
      `SELECT t.*, b.date, b.start, b.duration, b.source, c.name AS court_name
       FROM sync_tasks t JOIN bookings b ON b.id = t.booking_id JOIN courts c ON c.id = b.court_id
       WHERE t.done_at IS NULL ORDER BY b.date, b.start`,
    ),
    messages: db.prepare('SELECT * FROM messages ORDER BY id DESC LIMIT 200'),
  };

  const venue = () => {
    const v = q.venue.get();
    return { ...v, platforms: JSON.parse(v.platforms) };
  };

  function getBooking(id) {
    const b = q.booking.get(id);
    if (!b) throw new HttpError(404, 'Booking not found');
    return b;
  }

  function addSyncTasks(booking, action) {
    const ins = db.prepare('INSERT INTO sync_tasks (booking_id, platform, action) VALUES (?, ?, ?)');
    for (const p of platformsToBlock(booking.source, venue().platforms)) ins.run(booking.id, p, action);
  }

  async function message(booking, kind, body, params) {
    if (!booking.phone) return null;
    const result = await sendWhatsApp({ to: booking.phone, kind, body, params });
    db.prepare('INSERT INTO messages (booking_id, to_phone, kind, body, status, error) VALUES (?, ?, ?, ?, ?, ?)').run(
      booking.id,
      booking.phone,
      kind,
      body,
      result.status,
      result.error || null,
    );
    return result;
  }

  function createBooking(input, { allowConflict = false } = {}) {
    const v = venue();
    const court = q.court.get(Number(input.courtId));
    if (!court) throw new HttpError(400, 'Unknown court');
    const data = {
      courtId: court.id,
      date: input.date,
      start: Number(input.start),
      duration: Number(input.duration ?? v.slot_minutes / 60),
      source: input.source || 'walkin',
      phone: input.phone || '',
    };
    const errors = validateBooking(data, { openHour: v.open_hour, closeHour: v.close_hour });
    if (errors.length) throw new HttpError(400, errors.join('; '));

    if (input.externalRef && q.byRef.get(data.source, input.externalRef)) {
      throw new HttpError(409, `This ${SOURCE_LABELS[data.source]} booking (${input.externalRef}) is already in the calendar`);
    }

    const conflicts = findConflicts(q.bookingsOnCourt.all(data.date, court.id), data);
    // A clash on our own entry is refused. A clash arriving from a platform already happened
    // out in the world, so it is recorded and flagged for staff to resolve.
    if (conflicts.length && !allowConflict) {
      throw new HttpError(409, `Double booking: ${court.name} is already taken at ${formatHour(conflicts[0].start)}`, {
        conflicts: conflicts.map((c) => c.id),
      });
    }

    const amount = input.amount !== undefined && input.amount !== '' ? Math.round(Number(input.amount)) : priceFor(court, data.date, data.start, data.duration);
    const paidAmount = Math.min(amount, Math.round(Number(input.paidAmount || 0)));
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO bookings (court_id, date, start, duration, customer_name, phone, source, external_ref, amount, paid_amount, paid_via, conflict, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        court.id,
        data.date,
        data.start,
        data.duration,
        input.name || null,
        normalisePhone(data.phone),
        data.source,
        input.externalRef || null,
        amount,
        paidAmount,
        paidAmount ? input.paidVia || 'cash' : null,
        conflicts.length ? 1 : 0,
        input.notes || null,
      );
    const booking = getBooking(Number(lastInsertRowid));
    addSyncTasks(booking, 'block');
    if (conflicts.length) {
      db.prepare('UPDATE bookings SET conflict = 1 WHERE id IN (' + conflicts.map(() => '?').join(',') + ')').run(...conflicts.map((c) => c.id));
    }
    return booking;
  }

  async function createAndConfirm(input, opts) {
    const booking = createBooking(input, opts);
    if (input.sendConfirmation !== false && booking.phone) {
      const v = venue();
      await message(
        booking,
        'confirmation',
        `Hi ${booking.customer_name || 'there'}, your ${booking.court_name} slot at ${v.name} is booked for ${formatSlot(booking)}. Amount: Rs ${booking.amount}.`,
        [booking.customer_name || 'there', booking.court_name, v.name, formatSlot(booking), booking.amount],
      );
    }
    return getBooking(booking.id);
  }

  function cancelBooking(id) {
    const b = getBooking(id);
    db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(id);
    // Close any still-open block tasks, and ask staff to reopen the slot where it was blocked.
    db.prepare("UPDATE sync_tasks SET done_at = datetime('now') WHERE booking_id = ? AND done_at IS NULL AND action = 'block'").run(id);
    addSyncTasks(b, 'unblock');
    recomputeConflicts(b.date, b.court_id);
    return getBooking(id);
  }

  function recomputeConflicts(date, courtId) {
    const rows = q.bookingsOnCourt.all(date, courtId);
    const upd = db.prepare('UPDATE bookings SET conflict = ? WHERE id = ?');
    for (const b of rows) upd.run(findConflicts(rows, { courtId, date, start: b.start, duration: b.duration }, b.id).length ? 1 : 0, b.id);
  }

  function recordPayment(id, { amount, via = 'cash' }) {
    const b = getBooking(id);
    const add = amount === undefined ? b.amount - b.paid_amount : Math.round(Number(amount));
    if (!(add > 0)) throw new HttpError(400, 'Nothing to record');
    db.prepare('UPDATE bookings SET paid_amount = MIN(amount, paid_amount + ?), paid_via = ? WHERE id = ?').run(add, via, id);
    return getBooking(id);
  }

  async function paymentLink(id) {
    const b = getBooking(id);
    const due = b.amount - b.paid_amount;
    if (due <= 0) throw new HttpError(400, 'Already paid');
    const v = venue();
    if (razorpayEnabled()) {
      const link = await createRazorpayLink({
        amount: due,
        description: `${b.court_name}, ${formatSlot(b)}`,
        name: b.customer_name,
        phone: b.phone,
        referenceId: `cmsport-${b.id}-${Date.now()}`,
      });
      db.prepare('UPDATE bookings SET payment_link = ?, payment_link_id = ? WHERE id = ?').run(link.url, link.id, id);
      return { url: link.url, mode: 'razorpay' };
    }
    if (!v.upi_id) throw new HttpError(400, 'Add your UPI ID in Settings first');
    const token = b.pay_token || crypto.randomBytes(9).toString('base64url');
    const url = `${publicUrl.replace(/\/$/, '')}/pay/${b.id}/${token}`;
    db.prepare('UPDATE bookings SET payment_link = ?, pay_token = ? WHERE id = ?').run(url, token, id);
    return { url, mode: 'upi' };
  }

  function payPage(id, token) {
    const b = q.booking.get(id);
    if (!b || !b.pay_token || b.pay_token !== token) return null;
    const v = venue();
    const due = b.amount - b.paid_amount;
    return {
      venue: v.name,
      court: b.court_name,
      slot: formatSlot(b),
      due,
      upi: due > 0 ? upiLink({ upiId: v.upi_id, payeeName: v.name, amount: due, note: `${b.court_name} ${b.date} #${b.id}` }) : null,
    };
  }

  async function sendPaymentRequest(id, kind = 'payment') {
    const { url } = await paymentLink(id);
    const b = getBooking(id);
    const v = venue();
    const due = b.amount - b.paid_amount;
    if (!b.phone) throw new HttpError(400, 'No phone number on this booking');
    const body =
      kind === 'nudge'
        ? `Hi ${b.customer_name || 'there'}, Rs ${due} is still pending for your ${b.court_name} slot on ${formatSlot(b)} at ${v.name}. Pay here: ${url}`
        : `Hi ${b.customer_name || 'there'}, please pay Rs ${due} for ${b.court_name} on ${formatSlot(b)} at ${v.name}: ${url}`;
    const result = await message(b, kind, body, [b.customer_name || 'there', due, b.court_name, formatSlot(b), url]);
    return { url, message: result };
  }

  async function sendReminder(b) {
    const v = venue();
    const due = b.amount - b.paid_amount;
    let payPart = '';
    if (due > 0) {
      try {
        const { url } = await paymentLink(b.id);
        payPart = ` Rs ${due} is due, pay here: ${url}`;
      } catch {
        payPart = ` Rs ${due} is due at the counter.`;
      }
    }
    const body = `Reminder: your ${b.court_name} slot at ${v.name} starts at ${formatHour(b.start)} today.${payPart}`;
    db.prepare("UPDATE bookings SET reminded_at = datetime('now') WHERE id = ?").run(b.id);
    return message(b, 'reminder', body, [b.court_name, v.name, formatHour(b.start), due]);
  }

  /** Send reminders for bookings starting within the next `hoursAhead` hours. Called every minute. */
  async function runReminders(now = new Date(), hoursAhead = 2) {
    const { date } = nowIST(now);
    const rows = q.bookingsOn.all(date).filter((b) => {
      if (b.status === 'cancelled' || b.reminded_at || !b.phone) return false;
      const startsIn = bookingStartMs(b.date, b.start) - now.getTime();
      return startsIn > 0 && startsIn <= hoursAhead * 3600000;
    });
    for (const b of rows) await sendReminder(b);
    return rows.length;
  }

  function importConfirmation(parsed) {
    if (parsed.missing.length) throw new HttpError(400, `Could not read: ${parsed.missing.join(', ')}`);
    const court = q.courtByName.get(parsed.courtName);
    if (!court) throw new HttpError(400, `No court named "${parsed.courtName}". Courts: ${q.courts.all().map((c) => c.name).join(', ')}`);
    return createBooking(
      {
        courtId: court.id,
        date: parsed.date,
        start: parsed.start,
        duration: parsed.duration,
        name: parsed.name,
        phone: parsed.phone,
        source: parsed.source,
        externalRef: parsed.externalRef,
        amount: parsed.amount,
        paidAmount: parsed.amount, // platform bookings are prepaid on the platform
        paidVia: 'platform',
      },
      { allowConflict: true },
    );
  }

  function completeTask(id) {
    db.prepare("UPDATE sync_tasks SET done_at = datetime('now') WHERE id = ?").run(id);
  }

  function day(date) {
    const bookings = q.bookingsOn.all(date);
    return { date, courts: q.courts.all(), bookings, summary: summarise(bookings) };
  }

  async function sendOwnerSummary(date) {
    const v = venue();
    const d = day(date);
    const s = d.summary;
    const lines = Object.entries(s.bySource).map(([k, x]) => `${SOURCE_LABELS[k]}: ${x.count} (Rs ${x.amount})`);
    const body = `${v.name} summary for ${date}\nBookings: ${s.count}\nBilled: Rs ${s.billed}\nCollected: Rs ${s.collected}\nDue: Rs ${s.due}\n${lines.join('\n')}`;
    if (!v.owner_phone) throw new HttpError(400, "Add the owner's WhatsApp number in Settings first");
    const result = await sendWhatsApp({ to: v.owner_phone, kind: 'summary', body, params: [date, s.count, s.billed, s.collected, s.due] });
    db.prepare('INSERT INTO messages (booking_id, to_phone, kind, body, status, error) VALUES (NULL, ?, ?, ?, ?, ?)').run(
      v.owner_phone,
      'summary',
      body,
      result.status,
      result.error || null,
    );
    return { body, ...result };
  }

  function markPaidByLinkId(linkId, amountPaise) {
    const row = db.prepare('SELECT id FROM bookings WHERE payment_link_id = ?').get(linkId);
    if (!row) return null;
    return recordPayment(row.id, { amount: Math.round(amountPaise / 100), via: 'upi' });
  }

  function updateSettings(input) {
    const v = venue();
    const platforms = Array.isArray(input.platforms) ? input.platforms.filter((p) => PLATFORMS.includes(p)) : v.platforms;
    const owner = input.owner_phone === undefined ? v.owner_phone : input.owner_phone ? normalisePhone(input.owner_phone) : '';
    if (input.owner_phone && !owner) throw new HttpError(400, 'Owner phone must be a 10-digit Indian mobile number');
    db.prepare('UPDATE venue SET name = ?, area = ?, upi_id = ?, owner_phone = ?, open_hour = ?, close_hour = ?, platforms = ? WHERE id = 1').run(
      input.name ?? v.name,
      input.area ?? v.area,
      input.upi_id ?? v.upi_id,
      owner,
      Number(input.open_hour ?? v.open_hour),
      Number(input.close_hour ?? v.close_hour),
      JSON.stringify(platforms),
    );
    return venue();
  }

  function saveCourt(input) {
    const fields = [input.name, input.sport, Math.round(Number(input.price_per_hour)), input.peak_price_per_hour ? Math.round(Number(input.peak_price_per_hour)) : null];
    if (!input.name || !input.sport || !(fields[2] > 0)) throw new HttpError(400, 'Court needs a name, sport and price');
    if (input.id) db.prepare('UPDATE courts SET name = ?, sport = ?, price_per_hour = ?, peak_price_per_hour = ? WHERE id = ?').run(...fields, input.id);
    else db.prepare('INSERT INTO courts (name, sport, price_per_hour, peak_price_per_hour, sort) VALUES (?, ?, ?, ?, 99)').run(...fields);
    return q.courts.all();
  }

  return {
    venue,
    day,
    getBooking,
    createAndConfirm,
    cancelBooking,
    recordPayment,
    paymentLink,
    payPage,
    sendPaymentRequest,
    runReminders,
    importConfirmation,
    completeTask,
    openTasks: () => q.openTasks.all(),
    dues: () => q.dues.all(),
    messages: () => q.messages.all(),
    sendOwnerSummary,
    markPaidByLinkId,
    updateSettings,
    saveCourt,
  };
}
