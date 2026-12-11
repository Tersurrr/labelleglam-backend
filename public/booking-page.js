(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const BUSINESS_WA = '12404798379';
  $('waLink').href = 'https://wa.me/' + BUSINESS_WA;
  const ref = new URLSearchParams(location.search).get('ref');
  if (ref) $('ref').value = ref.toUpperCase();
  (ref ? $('phone') : $('ref')).focus();

  const money = n => '$' + (n % 1 ? n.toFixed(2) : n);
  const fmtDate = s => new Date(s + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  const fmtWhen = iso => new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  let current = null, phone = '';

  async function post(path, body) {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((data.error && data.error.message) || 'Something went wrong. Please try again.');
    return data;
  }

  function show(b) {
    current = b;
    $('find').hidden = true; $('view').hidden = false;
    $('vTitle').textContent = b.reference;
    $('vStatus').textContent = b.status; $('vStatus').className = 'pill ' + b.status;
    const rows = [
      ['Service', b.service + (b.people > 1 ? ' × ' + b.people : '')],
      ['Date', fmtDate(b.date)],
      ['Time', b.time + (b.afterHours ? ' (early / after-hours)' : '')],
      b.extras.length ? ['Extras', b.extras.join(', ')] : null,
      ['Estimated total', (b.totalIsFrom ? 'from ' : '') + money(b.total)],
      ['Deposit', money(b.deposit) + ' (non-refundable)'],
    ].filter(Boolean);
    $('vSum').replaceChildren(...rows.map(([k, v]) => {
      const li = document.createElement('li'), a = document.createElement('span'), c = document.createElement('span');
      a.textContent = k; c.textContent = v; li.append(a, c); return li;
    }));
    const note = $('vNote');
    $('vCancelBox').hidden = !b.canCancelOnline;
    if (b.canCancelOnline) {
      $('vPolicy').textContent = 'You can cancel online until ' + fmtWhen(b.cancelBy) + '.';
      note.hidden = true;
    } else {
      note.hidden = false;
      note.textContent = b.status === 'cancelled' ? 'This booking is cancelled. The time is open for other clients.'
        : b.status === 'completed' ? 'This appointment has taken place. Thank you!'
        : 'Online cancellation has closed for this booking (it ended ' + fmtWhen(b.cancelBy) + '). Please message us on WhatsApp. Under our policy, late cancellations and no-shows are charged the remaining balance.';
    }
  }

  $('findForm').addEventListener('submit', async e => {
    e.preventDefault();
    $('findErr').textContent = '';
    phone = $('phone').value.trim();
    try { show((await post('/api/bookings/lookup', { reference: $('ref').value.trim().toUpperCase(), phone })).booking); }
    catch (err) { $('findErr').textContent = err.message; }
  });

  $('cancelBtn').addEventListener('click', () => $('dlg').showModal());
  $('dlg').addEventListener('close', async () => {
    if ($('dlg').returnValue !== 'yes') return;
    $('viewErr').textContent = '';
    $('cancelBtn').disabled = true;
    try { show((await post('/api/bookings/cancel', { reference: current.reference, phone })).booking); }
    catch (err) { $('viewErr').textContent = err.message; }
    finally { $('cancelBtn').disabled = false; }
  });
})();
