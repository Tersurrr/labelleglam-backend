(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const KEY = 'lg_admin_token';
  let token = sessionStorage.getItem(KEY) || localStorage.getItem(KEY) || '';

  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const money = c => '$' + (c / 100).toFixed(c % 100 ? 2 : 0);
  const fmtTime = m => { const h = Math.floor(m / 60), mm = m % 60; return ((h + 11) % 12 + 1) + ':' + String(mm).padStart(2, '0') + ' ' + (h < 12 ? 'AM' : 'PM'); };
  const fmtDate = s => new Date(s + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  const fmtPhone = p => { const d = p.replace(/\D/g, ''); return d.length === 11 && d[0] === '1' ? `(${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7)}` : p; };
  const toHM = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  const fromHM = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
  const el = (tag, props = {}, kids = []) => {
    const e = document.createElement(tag);
    Object.entries(props).forEach(([k, v]) => { if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v); });
    kids.forEach(k => k && e.append(k));
    return e;
  };

  async function api(method, path, body) {
    const r = await fetch('/api/admin' + path, {
      method, headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    if (r.status === 401) { signOut(); throw new Error('Please sign in again.'); }
    if (!r.ok) throw new Error((data.error && data.error.message) || 'Request failed');
    return data;
  }

  // ---------- sign in ----------
  function signOut() {
    token = ''; sessionStorage.removeItem(KEY); localStorage.removeItem(KEY);
    $('app').hidden = true; $('login').hidden = false; $('logout').hidden = true;
  }
  $('logout').addEventListener('click', signOut);
  $('loginForm').addEventListener('submit', async e => {
    e.preventDefault();
    token = $('token').value.trim();
    try { await api('GET', '/settings'); localStorage.setItem(KEY, token); start(); }
    catch (err) { $('loginErr').textContent = 'That key did not work.'; }
  });

  // ---------- tabs ----------
  document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(x => x.classList.toggle('on', x === t));
    document.querySelectorAll('.panel').forEach(p => p.classList.toggle('on', p.id === 'tab-' + t.dataset.tab));
    ({ bookings: loadBookings, hours: loadHours, settings: loadSettings, messages: loadFailed })[t.dataset.tab]();
  }));

  // ---------- confirm dialog ----------
  function confirmAction(title, text, withMsg) {
    $('dlgTitle').textContent = title; $('dlgText').textContent = text;
    $('dlgMsgWrap').hidden = !withMsg; $('dlgMsg').value = '';
    $('dlg').showModal();
    return new Promise(res => $('dlg').addEventListener('close', () => res($('dlg').returnValue === 'ok' ? { message: $('dlgMsg').value.trim() } : null), { once: true }));
  }

  // ---------- bookings ----------
  // Bookings for free times are confirmed automatically. Cancel is for emergencies (the client is told on WhatsApp).
  const ACTIONS = {
    confirmed: [['completed', 'Mark completed', 'ghost'], ['cancelled', 'Cancel', 'danger']],
  };
  async function loadBookings() {
    const p = new URLSearchParams();
    if ($('fStatus').value) p.set('status', $('fStatus').value);
    // confirmed list starts today unless a date is picked, so past appointments don't clutter it
    if ($('fFrom').value) p.set('from', $('fFrom').value);
    else if ($('fStatus').value === 'confirmed') p.set('from', new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }));
    if ($('fTo').value) p.set('to', $('fTo').value);
    const list = $('list'); list.replaceChildren(el('p', { class: 'muted', text: 'Loading…' }));
    try {
      const { bookings } = await api('GET', '/bookings?' + p);
      $('count').textContent = bookings.length + ' booking' + (bookings.length === 1 ? '' : 's');
      list.replaceChildren(...bookings.map(card));
      if (!bookings.length) list.append(el('p', { class: 'muted', text: 'Nothing here.' }));
    } catch (e) { list.replaceChildren(el('p', { class: 'msg-err', text: e.message })); }
  }
  function card(b) {
    const extras = (b.extras || []).map(x => x.name).join(', ');
    const lines = [
      `${fmtDate(String(b.local_date).slice(0, 10))} at ${fmtTime(b.local_start_min)}${b.after_hours ? ' (after-hours)' : ''}`,
      b.service_name + (b.people > 1 ? ` × ${b.people}` : '') + (extras ? ' + ' + extras : ''),
      (b.total_is_from ? 'from ' : '') + money(b.total_cents) + ' · deposit ' + money(b.deposit_cents),
      b.status === 'confirmed' ? 'Client can cancel online until ' + new Date(b.cancel_by).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '',
      b.wig ? 'Wig: ' + b.wig : '',
      b.notes ? 'Notes: ' + b.notes : '',
    ].filter(Boolean);
    const phone = b.customer_phone || '';
    const actions = (ACTIONS[b.status] || []).map(([to, label, cls]) => el('button', {
      type: 'button', class: 'btn ' + cls, text: label,
      onclick: async ev => {
        const withMsg = to === 'cancelled';
        const ok = await confirmAction(label + ' ' + b.reference + '?', `${b.customer_name || 'Customer'} · ${lines[0]}.` + (withMsg ? ' The client gets a WhatsApp message.' : ''), withMsg);
        if (!ok) return;
        ev.target.disabled = true;
        try { await api('POST', `/bookings/${b.reference}/status`, { status: to, ...(ok.message ? { customerMessage: ok.message } : {}) }); loadBookings(); }
        catch (e) { alert(e.message); ev.target.disabled = false; }
      },
    }));
    return el('div', { class: 'bk' }, [
      el('div', { class: 'bk-h' }, [el('strong', { text: b.customer_name || '(removed)' }), el('span', { class: 'pill ' + b.status, text: b.status }), el('span', { class: 'ref', text: b.reference })]),
      phone ? el('a', { href: 'https://wa.me/' + phone.replace(/\D/g, ''), target: '_blank', rel: 'noopener', text: fmtPhone(phone) + ' · WhatsApp' }) : null,
      ...lines.map(t => el('div', { text: t })),
      actions.length ? el('div', { class: 'bk-actions' }, actions) : null,
    ]);
  }
  ['fStatus', 'fFrom', 'fTo'].forEach(id => $(id).addEventListener('change', loadBookings));
  $('reload').addEventListener('click', loadBookings);

  // ---------- hours & time off ----------
  let hours = [];
  async function loadHours() {
    hours = (await api('GET', '/hours')).hours;
    $('hours').replaceChildren(...hours.map(h => el('div', { class: 'hrow' }, [
      el('strong', { text: DAYS[h.weekday] }),
      el('label', {}, [el('input', { type: 'checkbox', 'data-d': h.weekday, 'data-k': 'open', ...(h.is_open ? { checked: '' } : {}) }), 'Open']),
      el('input', { type: 'time', 'data-d': h.weekday, 'data-k': 'from', value: toHM(h.open_min), 'aria-label': DAYS[h.weekday] + ' opens' }),
      el('input', { type: 'time', 'data-d': h.weekday, 'data-k': 'to', value: toHM(Math.min(h.close_min, 1439)), 'aria-label': DAYS[h.weekday] + ' closes' }),
    ])));
    loadBlocks();
  }
  $('saveHours').addEventListener('click', async () => {
    const q = (d, k) => document.querySelector(`[data-d="${d}"][data-k="${k}"]`);
    const body = hours.map(h => ({ weekday: h.weekday, is_open: q(h.weekday, 'open').checked, open_min: fromHM(q(h.weekday, 'from').value), close_min: fromHM(q(h.weekday, 'to').value) }));
    try { await api('PUT', '/hours', { hours: body }); $('hoursMsg').textContent = 'Saved.'; setTimeout(() => { $('hoursMsg').textContent = ''; }, 2500); }
    catch (e) { alert(e.message); }
  });
  async function loadBlocks() {
    const { blocks } = await api('GET', '/blocks');
    const fmt = d => new Date(d).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    $('blocks').replaceChildren(...blocks.map(b => el('div', { class: 'bk' }, [
      el('div', { class: 'bk-h' }, [el('strong', { text: fmt(b.starts_at) + ' → ' + fmt(b.ends_at) })]),
      b.reason ? el('div', { class: 'muted', text: b.reason }) : null,
      el('div', { class: 'bk-actions' }, [el('button', { type: 'button', class: 'btn ghost', text: 'Remove', onclick: async () => { await api('DELETE', '/blocks/' + b.id); loadBlocks(); } })]),
    ])));
  }
  $('blockForm').addEventListener('submit', async e => {
    e.preventDefault();
    const body = { date: $('bDate').value };
    if ($('bEnd').value) body.endDate = $('bEnd').value;
    if ($('bStart').value) body.startMin = fromHM($('bStart').value);
    if ($('bStop').value) body.endMin = fromHM($('bStop').value);
    if ($('bReason').value.trim()) body.reason = $('bReason').value.trim();
    try {
      const r = await api('POST', '/blocks', body);
      $('blockMsg').textContent = r.existingBookingsInside.length
        ? 'Blocked. Heads up: ' + r.existingBookingsInside.map(x => x.reference).join(', ') + ' already booked in that time. Cancel or move them from Bookings.'
        : 'Blocked.';
      e.target.reset(); loadBlocks();
    } catch (err) { alert(err.message); }
  });

  // ---------- settings ----------
  const NUM = ['slot_interval_min', 'last_start_before_close_min', 'min_notice_min', 'buffer_min', 'slot_capacity', 'max_days_ahead', 'cancel_cutoff_hours', 'class_cancel_cutoff_hours', 'max_upcoming_per_phone'];
  async function loadSettings() {
    const s = await api('GET', '/settings');
    $('s_payment_instructions').value = s.payment_instructions;
    NUM.forEach(k => { $('s_' + k).value = s[k]; });
    $('s_max_bookings_per_day').value = s.max_bookings_per_day ?? '';
    $('s_after_hours_enabled').checked = s.after_hours_enabled;
    $('s_after_hours_fee').value = s.after_hours_fee_cents / 100;
    $('s_deposit').value = s.deposit_cents / 100;
  }
  $('settingsForm').addEventListener('submit', async e => {
    e.preventDefault();
    $('settingsErr').textContent = '';
    const body = { payment_instructions: $('s_payment_instructions').value.trim() };
    NUM.forEach(k => { body[k] = parseInt($('s_' + k).value, 10); });
    body.max_bookings_per_day = $('s_max_bookings_per_day').value ? parseInt($('s_max_bookings_per_day').value, 10) : null;
    body.after_hours_enabled = $('s_after_hours_enabled').checked;
    body.after_hours_fee_cents = Math.round(parseFloat($('s_after_hours_fee').value) * 100);
    body.deposit_cents = Math.round(parseFloat($('s_deposit').value) * 100);
    try { await api('PATCH', '/settings', body); $('settingsMsg').textContent = 'Saved.'; setTimeout(() => { $('settingsMsg').textContent = ''; }, 2500); }
    catch (err) { $('settingsErr').textContent = err.message; }
  });

  // ---------- failed messages ----------
  async function loadFailed() {
    const { notifications } = await api('GET', '/notifications?status=failed');
    $('failed').replaceChildren(...notifications.map(n => el('div', { class: 'bk' }, [
      el('div', { class: 'bk-h' }, [el('strong', { text: n.kind.replace(/_/g, ' ') }), n.reference ? el('span', { class: 'ref', text: n.reference }) : null]),
      el('div', { class: 'muted', text: (n.last_error || '') + ' · ' + n.attempts + ' attempt(s)' }),
      el('div', { class: 'bk-actions' }, [el('button', { type: 'button', class: 'btn ghost', text: 'Try again', onclick: async ev => { ev.target.disabled = true; await api('POST', `/notifications/${n.id}/retry`); loadFailed(); } })]),
    ])));
    if (!notifications.length) $('failed').append(el('p', { class: 'muted', text: 'All messages were delivered.' }));
  }

  function start() {
    $('login').hidden = true; $('app').hidden = false; $('logout').hidden = false;
    loadBookings();
  }
  if (token) api('GET', '/settings').then(start).catch(() => {});
})();
