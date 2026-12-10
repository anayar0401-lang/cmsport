// Pure helpers with no I/O, so they are easy to test.

export const SOURCES = ['walkin', 'phone', 'playo', 'hudle', 'district', 'khelomore'];
export const PLATFORMS = ['playo', 'hudle', 'district', 'khelomore'];

export const PLATFORM_INFO = {
  playo: { label: 'Playo', dashboard: 'https://playo.co/' },
  hudle: { label: 'Hudle', dashboard: 'https://hudle.in/' },
  district: { label: 'District', dashboard: 'https://www.district.in/play' },
  khelomore: { label: 'KheloMore', dashboard: 'https://khelomore.com/' },
};

export const SOURCE_LABELS = {
  walkin: 'Walk-in',
  phone: 'Phone',
  ...Object.fromEntries(PLATFORMS.map((p) => [p, PLATFORM_INFO[p].label])),
};

const IST_OFFSET_MIN = 330;

/** Current date (YYYY-MM-DD) and fractional hour in India time. */
export function nowIST(now = new Date()) {
  const ist = new Date(now.getTime() + IST_OFFSET_MIN * 60000);
  const date = ist.toISOString().slice(0, 10);
  const hour = ist.getUTCHours() + ist.getUTCMinutes() / 60;
  return { date, hour };
}

/** Absolute time (ms) of a booking start, given IST date and hour. */
export function bookingStartMs(date, startHour) {
  const [y, m, d] = date.split('-').map(Number);
  const utcMs = Date.UTC(y, m - 1, d, 0, 0) + startHour * 3600000;
  return utcMs - IST_OFFSET_MIN * 60000;
}

/** True when [aStart, aStart+aDur) overlaps [bStart, bStart+bDur). */
export function overlaps(aStart, aDur, bStart, bDur) {
  return aStart < bStart + bDur && bStart < aStart + aDur;
}

/** Bookings on the same court and date that clash with a proposed slot. */
export function findConflicts(existing, { courtId, date, start, duration }, ignoreId = null) {
  return existing.filter(
    (b) =>
      b.id !== ignoreId &&
      b.status !== 'cancelled' &&
      b.court_id === courtId &&
      b.date === date &&
      overlaps(start, duration, b.start, b.duration),
  );
}

export function validateBooking(input, { openHour, closeHour }) {
  const errors = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date || '')) errors.push('date must be YYYY-MM-DD');
  if (!Number.isFinite(input.start)) errors.push('start hour is required');
  if (!Number.isFinite(input.duration) || input.duration <= 0) errors.push('duration must be positive');
  if (Number.isFinite(input.start) && Number.isFinite(input.duration)) {
    if (input.start < openHour || input.start + input.duration > closeHour) {
      errors.push(`slot must be within opening hours ${openHour}:00 to ${closeHour}:00`);
    }
  }
  if (!SOURCES.includes(input.source)) errors.push(`source must be one of ${SOURCES.join(', ')}`);
  if (input.phone && !normalisePhone(input.phone)) errors.push('phone must be a 10-digit Indian mobile number');
  return errors;
}

/** Normalise an Indian mobile number to 91XXXXXXXXXX, or null if invalid. */
export function normalisePhone(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/\D/g, '');
  const ten = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits.length === 11 && digits.startsWith('0') ? digits.slice(1) : digits;
  return /^[6-9]\d{9}$/.test(ten) ? `91${ten}` : null;
}

/** UPI intent link that any UPI app can open (no gateway, no fees). */
export function upiLink({ upiId, payeeName, amount, note }) {
  const params = new URLSearchParams({
    pa: upiId,
    pn: payeeName,
    am: Number(amount).toFixed(2),
    cu: 'INR',
    tn: note.slice(0, 50),
  });
  return `upi://pay?${params.toString()}`;
}

export function formatHour(h) {
  const hh = Math.floor(h);
  const mm = Math.round((h - hh) * 60);
  const suffix = hh >= 12 ? 'PM' : 'AM';
  const h12 = ((hh + 11) % 12) + 1;
  return `${h12}${mm ? ':' + String(mm).padStart(2, '0') : ''} ${suffix}`;
}

export function formatSlot(b) {
  return `${b.date} ${formatHour(b.start)} to ${formatHour(b.start + b.duration)}`;
}

/**
 * Parse a forwarded platform booking confirmation.
 * Platforms do not share a common format, so the prototype accepts a simple
 * normalised text block (what an email-forwarding rule or staff copy-paste would produce):
 *
 *   Platform: Playo
 *   Court: Box Cricket 1
 *   Date: 2026-12-12
 *   Time: 19:00 - 20:00
 *   Name: Rahul
 *   Phone: 98200 12345
 *   Amount: 1500
 *   Ref: PLY12345
 */
export function parseConfirmation(text) {
  const fields = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z ]+?)\s*[:\-]\s*(.+?)\s*$/);
    if (m) fields[m[1].toLowerCase()] = m[2];
  }
  const platform = (fields.platform || '').toLowerCase().replace(/\s/g, '');
  const time = (fields.time || fields.slot || '').match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:-|to)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  const toHour = (h, m, ap) => {
    let hour = Number(h) % (ap ? 12 : 24);
    if (ap && ap.toLowerCase() === 'pm') hour += 12;
    return hour + (m ? Number(m) / 60 : 0);
  };
  let start = null;
  let end = null;
  if (time) {
    start = toHour(time[1], time[2], time[3] || time[6]);
    end = toHour(time[4], time[5], time[6] || time[3]);
  }
  const result = {
    source: PLATFORMS.includes(platform) ? platform : null,
    courtName: fields.court || null,
    date: fields.date || null,
    start,
    duration: start !== null && end !== null ? end - start : null,
    name: fields.name || null,
    phone: fields.phone || null,
    amount: fields.amount ? Number(String(fields.amount).replace(/[^\d.]/g, '')) : 0,
    externalRef: fields.ref || fields.reference || fields['booking id'] || null,
  };
  const missing = ['source', 'courtName', 'date', 'start', 'duration'].filter((k) => result[k] === null);
  return { ...result, missing };
}

/** Which other platforms need this slot blocked after a booking from `source`. */
export function platformsToBlock(source, listedPlatforms) {
  return listedPlatforms.filter((p) => p !== source);
}

/** Totals for the owner's daily summary. */
export function summarise(bookings) {
  const active = bookings.filter((b) => b.status !== 'cancelled');
  const bySource = {};
  let billed = 0;
  let collected = 0;
  for (const b of active) {
    bySource[b.source] = bySource[b.source] || { count: 0, amount: 0 };
    bySource[b.source].count += 1;
    bySource[b.source].amount += b.amount;
    billed += b.amount;
    collected += b.paid_amount;
  }
  return { count: active.length, billed, collected, due: billed - collected, bySource };
}

/** Peak pricing applies from 6 PM and all day on weekends. */
export function isPeak(date, hour) {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6 || hour >= 18;
}

/** Price for a slot, charging each hour at its own peak or off-peak rate. */
export function priceFor(court, date, start, duration) {
  let total = 0;
  for (let h = start; h < start + duration - 1e-9; h += 0.5) {
    const rate = isPeak(date, h) && court.peak_price_per_hour ? court.peak_price_per_hour : court.price_per_hour;
    total += rate * Math.min(0.5, start + duration - h);
  }
  return Math.round(total);
}
