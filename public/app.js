const $ = (s) => document.querySelector(s);
const state = { meta: null, date: null, day: null, newSlot: null, newSource: 'walkin' };

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const rs = (n) => 'Rs ' + Number(n).toLocaleString('en-IN');
function fmtHour(h) {
  const hh = Math.floor(h);
  const mm = Math.round((h - hh) * 60);
  return `${((hh + 11) % 12) + 1}${mm ? ':' + String(mm).padStart(2, '0') : ''} ${hh >= 12 && hh < 24 ? 'PM' : 'AM'}`;
}
const slotText = (b) => `${fmtHour(b.start)} to ${fmtHour(b.start + b.duration)}`;

function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (isError ? ' error' : '');
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 3500);
}

function shiftDate(date, days) {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ---------- Calendar ----------

async function loadDay() {
  $('#date').value = state.date;
  state.day = await api(`/api/day/${state.date}`);
  renderGrid();
  renderSummary();
  refreshCounts();
}

function renderSummary() {
  const s = state.day.summary;
  $('#summary').innerHTML = `
    <div><span>Bookings</span><strong>${s.count}</strong></div>
    <div><span>Billed</span><strong>${rs(s.billed)}</strong></div>
    <div><span>Collected</span><strong>${rs(s.collected)}</strong></div>
    <div class="${s.due ? 'warn' : ''}"><span>Due</span><strong>${rs(s.due)}</strong></div>`;
}

function renderGrid() {
  const { courts, bookings } = state.day;
  const v = state.meta.venue;
  const live = bookings.filter((b) => b.status !== 'cancelled');
  let html = '<thead><tr><th></th>' + courts.map((c) => `<th>${esc(c.name)}<small>${esc(c.sport)}</small></th>`).join('') + '</tr></thead><tbody>';
  for (let h = v.open_hour; h < v.close_hour; h++) {
    html += `<tr><th class="hour">${fmtHour(h)}</th>`;
    for (const c of courts) {
      const here = live.filter((b) => b.court_id === c.id && b.start < h + 1 && b.start + b.duration > h);
      if (!here.length) {
        html += `<td class="free" data-court="${c.id}" data-hour="${h}"><span>+</span></td>`;
        continue;
      }
      html += '<td>' + here.map((b) => bookingChip(b, Math.floor(b.start) === h)).join('') + '</td>';
    }
    html += '</tr>';
  }
  $('#grid').innerHTML = html + '</tbody>';
}

function bookingChip(b, isStart) {
  const due = b.amount - b.paid_amount;
  const pay = due > 0 ? `<em class="due">Due ${rs(due)}</em>` : '<em class="paid">Paid</em>';
  return `<button class="bk src-${b.source} ${b.conflict ? 'conflict' : ''} ${isStart ? '' : 'cont'}" data-id="${b.id}">
    ${isStart ? `<b>${esc(b.customer_name || state.meta.sources[b.source])}</b><span>${state.meta.sources[b.source]} · ${slotText(b)}</span>${pay}` : `<span>${esc(b.customer_name || '')} (cont.)</span>`}
    ${b.conflict ? '<i>Double booked</i>' : ''}</button>`;
}

$('#grid').addEventListener('click', (e) => {
  const bk = e.target.closest('.bk');
  if (bk) return openDetail(Number(bk.dataset.id));
  const free = e.target.closest('td.free');
  if (free) openNew(Number(free.dataset.court), Number(free.dataset.hour));
});

// ---------- New booking ----------

function openNew(courtId, hour) {
  const court = state.day.courts.find((c) => c.id === courtId);
  state.newSlot = { courtId, hour };
  const f = $('#booking-form');
  f.reset();
  $('#nb-error').textContent = '';
  $('#nb-slot').textContent = `${court.name} · ${state.date} · ${fmtHour(hour)}`;
  setSource('walkin');
  $('#new-booking').showModal();
  f.name.focus();
}

function setSource(src) {
  state.newSource = src;
  const opts = ['walkin', 'phone', ...state.meta.venue.platforms];
  $('#nb-source').innerHTML = opts.map((s) => `<button type="button" data-src="${s}" class="${s === src ? 'on' : ''}">${state.meta.sources[s]}</button>`).join('');
}
$('#nb-source').addEventListener('click', (e) => e.target.dataset.src && setSource(e.target.dataset.src));

$('#booking-form').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'save') return;
  e.preventDefault();
  const f = e.target;
  const paid = f.paid.value;
  const body = {
    courtId: state.newSlot.courtId,
    date: state.date,
    start: state.newSlot.hour,
    duration: Number(f.duration.value),
    name: f.name.value.trim(),
    phone: f.phone.value.trim(),
    source: state.newSource,
    amount: f.amount.value,
    sendConfirmation: f.sendConfirmation.checked,
  };
  if (paid !== 'none') {
    body.paidAmount = 1e9; // capped to the amount on the server
    body.paidVia = paid;
  }
  if (['playo', 'hudle', 'district', 'khelomore'].includes(body.source)) {
    body.paidAmount = 1e9;
    body.paidVia = 'platform';
  }
  try {
    await api('/api/bookings', { body });
    $('#new-booking').close();
    toast('Booked. Check the Sync tab to block it on other apps.');
    loadDay();
  } catch (err) {
    $('#nb-error').textContent = err.message;
  }
});

// ---------- Booking detail ----------

async function openDetail(id) {
  const b = await api(`/api/bookings/${id}`);
  const due = b.amount - b.paid_amount;
  $('#bd-error').textContent = '';
  $('#bd-body').innerHTML = `
    <h2>${esc(b.customer_name || 'Booking')} <span class="tag src-${b.source}">${state.meta.sources[b.source]}</span></h2>
    <p>${esc(b.court_name)} · ${b.date} · ${slotText(b)}</p>
    ${b.phone ? `<p><a href="https://wa.me/${b.phone}" target="_blank" rel="noopener">+${b.phone}</a></p>` : '<p class="muted">No phone number</p>'}
    ${b.external_ref ? `<p class="muted small">Ref ${esc(b.external_ref)}</p>` : ''}
    <p>Amount ${rs(b.amount)} · Paid ${rs(b.paid_amount)}${b.paid_via ? ` (${esc(b.paid_via)})` : ''} · <strong>${due > 0 ? 'Due ' + rs(due) : 'Fully paid'}</strong></p>
    ${b.payment_link ? `<p class="small">Payment link: <a href="${esc(b.payment_link)}" target="_blank" rel="noopener">${esc(b.payment_link)}</a></p>` : ''}
    ${b.conflict ? '<p class="error">This slot is double booked. Move or cancel one booking, and tell the customer.</p>' : ''}
    ${b.status === 'cancelled' ? '<p class="error">Cancelled</p>' : ''}`;
  const actions = [];
  if (b.status !== 'cancelled') {
    if (due > 0) {
      actions.push(['Paid cash', () => api(`/api/bookings/${id}/payments`, { body: { via: 'cash' } })]);
      actions.push(['Paid UPI', () => api(`/api/bookings/${id}/payments`, { body: { via: 'upi' } })]);
      if (b.phone) actions.push(['Send payment link on WhatsApp', () => api(`/api/bookings/${id}/request-payment`, { body: {} }), 'primary']);
      actions.push(['Copy payment link', async () => {
        const { url } = await api(`/api/bookings/${id}/payment-link`, { body: {} });
        await navigator.clipboard?.writeText(url).catch(() => {});
        toast('Link copied: ' + url);
      }]);
    }
    actions.push(['Cancel booking', () => confirm('Cancel this booking?') && api(`/api/bookings/${id}/cancel`, { body: {} }), 'danger']);
  }
  $('#bd-actions').innerHTML = '';
  for (const [label, fn, cls] of actions) {
    const btn = document.createElement('button');
    btn.className = 'btn ' + (cls || '');
    btn.textContent = label;
    btn.onclick = async () => {
      try {
        await fn();
        await loadDay();
        openDetail(id);
      } catch (err) {
        $('#bd-error').textContent = err.message;
      }
    };
    $('#bd-actions').append(btn);
  }
  if (!$('#booking-detail').open) $('#booking-detail').showModal();
}
$('#bd-close').onclick = () => $('#booking-detail').close();

// ---------- Sync ----------

async function loadSync() {
  const tasks = await api('/api/sync-tasks');
  const P = state.meta.platforms;
  $('#sync-list').innerHTML = tasks.length
    ? tasks
        .map(
          (t) => `<li class="${t.action}">
        <div><strong>${t.action === 'block' ? 'Block' : 'Reopen'} on ${P[t.platform].label}</strong>
        <span>${esc(t.court_name)} · ${t.date} · ${slotText(t)}</span>
        <span class="muted small">Sold via ${state.meta.sources[t.source]}</span></div>
        <div class="row"><a class="btn" href="${P[t.platform].dashboard}" target="_blank" rel="noopener">Open ${P[t.platform].label}</a>
        <button class="btn primary" data-done="${t.id}">Done</button></div></li>`,
        )
        .join('')
    : '<li class="empty">All platforms are in sync.</li>';
}
$('#sync-list').addEventListener('click', async (e) => {
  const id = e.target.dataset.done;
  if (!id) return;
  await api(`/api/sync-tasks/${id}/done`, { body: {} });
  loadSync();
  refreshCounts();
});

$('#import-text').value = `Platform: Playo
Court: Box Cricket 1
Date: ${new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)}
Time: 22:00 - 23:00
Name: Vikram
Phone: 98200 55555
Amount: 1800
Ref: PLY-90311`;
$('#import-btn').onclick = async () => {
  try {
    const b = await api('/api/import', { body: { text: $('#import-text').value } });
    toast(b.conflict ? 'Added, but it clashes with another booking. Check the calendar.' : 'Added to calendar.', b.conflict);
    state.date = b.date;
    loadDay();
    loadSync();
  } catch (err) {
    toast(err.message, true);
  }
};

// ---------- Dues ----------

async function loadDues() {
  const dues = await api('/api/dues');
  const total = dues.reduce((s, b) => s + b.amount - b.paid_amount, 0);
  $('#dues-total').innerHTML = `<div class="${total ? 'warn' : ''}"><span>Total due</span><strong>${rs(total)}</strong></div><div><span>Bookings</span><strong>${dues.length}</strong></div>`;
  $('#dues-list').innerHTML = dues.length
    ? dues
        .map(
          (b) => `<li><div><strong>${esc(b.customer_name || 'No name')} · ${rs(b.amount - b.paid_amount)}</strong>
        <span>${esc(b.court_name)} · ${b.date} · ${slotText(b)}</span></div>
        <div class="row">${b.phone ? `<button class="btn primary" data-nudge="${b.id}">Send reminder</button>` : ''}<button class="btn" data-open="${b.id}">Open</button></div></li>`,
        )
        .join('')
    : '<li class="empty">Nothing due. Nice.</li>';
}
$('#dues-list').addEventListener('click', async (e) => {
  try {
    if (e.target.dataset.nudge) {
      const r = await api(`/api/bookings/${e.target.dataset.nudge}/request-payment`, { body: { kind: 'nudge' } });
      toast(r.message?.status === 'sent' ? 'Reminder sent on WhatsApp.' : r.message?.status === 'failed' ? 'WhatsApp send failed. See the WhatsApp tab.' : 'Demo mode: reminder shown in the WhatsApp tab.', r.message?.status === 'failed');
    }
    if (e.target.dataset.open) openDetail(Number(e.target.dataset.open));
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------- Messages ----------

async function loadMessages() {
  const msgs = await api('/api/messages');
  $('#wa-mode').textContent = state.meta.integrations.whatsapp
    ? 'WhatsApp is connected. Messages are sent from your business number.'
    : 'Demo mode: WhatsApp is not connected, so messages are shown here instead of being sent.';
  $('#message-list').innerHTML = msgs.length
    ? msgs
        .map(
          (m) => `<li><div><strong>${esc(m.kind)} to +${esc(m.to_phone)}</strong> <span class="tag st-${m.status}">${m.status}</span>
        <pre>${esc(m.body)}</pre>${m.error ? `<span class="error">${esc(m.error)}</span>` : ''}<span class="muted small">${m.created_at} UTC</span></div></li>`,
        )
        .join('')
    : '<li class="empty">No messages yet.</li>';
}
$('#send-summary').onclick = async () => {
  try {
    await api(`/api/summary/${state.date}/send`, { body: {} });
    toast('Summary sent.');
    loadMessages();
  } catch (err) {
    toast(err.message, true);
  }
};
$('#run-reminders').onclick = async () => {
  const { sent } = await api('/api/reminders/run', { body: {} });
  toast(`${sent} reminder(s) sent for slots in the next 2 hours.`);
  loadMessages();
};

// ---------- Settings ----------

function loadSettings() {
  const v = state.meta.venue;
  const f = $('#settings-form');
  for (const k of ['name', 'area', 'upi_id', 'open_hour', 'close_hour']) f[k].value = v[k] ?? '';
  f.owner_phone.value = v.owner_phone ? v.owner_phone.slice(2) : '';
  $('#platform-checks').innerHTML = Object.entries(state.meta.platforms)
    .map(([k, p]) => `<label class="check"><input type="checkbox" value="${k}" ${v.platforms.includes(k) ? 'checked' : ''}/> ${p.label}</label>`)
    .join('');
  $('#court-list').innerHTML = state.day.courts.map((c) => `<li><div><strong>${esc(c.name)}</strong><span>${esc(c.sport)} · ${rs(c.price_per_hour)}/hr${c.peak_price_per_hour ? ` · peak ${rs(c.peak_price_per_hour)}/hr` : ''}</span></div></li>`).join('');
  const i = state.meta.integrations;
  $('#integrations').innerHTML = `
    <li><div><strong>Payments: ${i.razorpay ? 'Razorpay connected' : 'UPI QR (free)'}</strong><span>${i.razorpay ? 'Payment links are created in Razorpay and marked paid automatically.' : 'Customers get a page with a UPI button and QR to your UPI ID. Mark it paid when you see the money.'}</span></div></li>
    <li><div><strong>WhatsApp: ${i.whatsapp ? 'connected' : 'demo mode'}</strong><span>${i.whatsapp ? 'Sending from your WhatsApp Business number.' : 'Messages appear in the WhatsApp tab and are not sent.'}</span></div></li>`;
}
$('#settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    state.meta.venue = await api('/api/settings', {
      method: 'PUT',
      body: {
        name: f.name.value,
        area: f.area.value,
        upi_id: f.upi_id.value.trim(),
        owner_phone: f.owner_phone.value.trim(),
        open_hour: f.open_hour.value,
        close_hour: f.close_hour.value,
        platforms: [...f.querySelectorAll('#platform-checks input:checked')].map((x) => x.value),
      },
    });
    renderHeader();
    toast('Saved.');
    loadDay();
  } catch (err) {
    toast(err.message, true);
  }
});
$('#court-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api('/api/courts', { body: Object.fromEntries(new FormData(f)) });
    f.reset();
    await loadDay();
    loadSettings();
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------- Shell ----------

function renderHeader() {
  $('#venue-name').textContent = state.meta.venue.name;
  $('#venue-area').textContent = state.meta.venue.area || '';
  $('#legend').innerHTML = ['walkin', 'phone', ...state.meta.venue.platforms].map((s) => `<span class="tag src-${s}">${state.meta.sources[s]}</span>`).join('');
}

async function refreshCounts() {
  const [tasks, dues] = await Promise.all([api('/api/sync-tasks'), api('/api/dues')]);
  const set = (el, n) => ((el.hidden = !n), (el.textContent = n));
  set($('#sync-count'), tasks.length);
  set($('#dues-count'), dues.length);
}

const loaders = { calendar: loadDay, sync: loadSync, dues: loadDues, messages: loadMessages, settings: loadSettings };
document.querySelector('.tabs').addEventListener('click', (e) => {
  const tab = e.target.closest('button')?.dataset.tab;
  if (!tab) return;
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab').forEach((s) => (s.hidden = s.id !== 'tab-' + tab));
  loaders[tab]();
});

$('#date').onchange = (e) => ((state.date = e.target.value), loadDay());
$('#prev-day').onclick = () => ((state.date = shiftDate(state.date, -1)), loadDay());
$('#next-day').onclick = () => ((state.date = shiftDate(state.date, 1)), loadDay());
$('#today').onclick = () => ((state.date = state.meta.today), loadDay());

(async () => {
  state.meta = await api('/api/meta');
  state.date = state.meta.today;
  renderHeader();
  await loadDay();
})();
