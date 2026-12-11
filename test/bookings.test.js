'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, book, booking } = require('./helpers');
const { normalizePhone } = require('../src/bookings');

test('phone numbers are normalised to E.164', () => {
  assert.equal(normalizePhone('(240) 479-8379'), '+12404798379');
  assert.equal(normalizePhone('1-240-479-8379'), '+12404798379');
  assert.equal(normalizePhone('+44 7700 900123'), '+447700900123');
  assert.equal(normalizePhone('555-0142'), null);
  assert.equal(normalizePhone('(040) 479-8379'), null);   // US area codes never start with 0 or 1
  assert.equal(normalizePhone('hello'), null);
});

test('bookings', async t => {
  const h = await setup();
  t.after(() => h.close());
  const q = (sql, p) => h.pool.query(sql, p).then(r => r.rows);

  await t.test('a booking for a free time is confirmed at once, with a reference, timestamps and a server-side price', async () => {
    const r = await book(h.app, { serviceId: 'makeup-3', serviceName: 'Glam Look', date: '2026-12-18', startMin: 1260, extras: ['strip', 'retouch'], notes: 'Wedding guest\nsoft glam', people: 1 });
    assert.equal(r.statusCode, 201);
    const b = r.json().booking;
    assert.match(b.reference, /^LG-[23456789A-HJ-NP-Z]{6}$/);
    assert.equal(b.status, 'confirmed');
    assert.equal(b.time, '9:00 PM');
    assert.equal(b.cancelBy, '2026-12-18T02:00:00.000Z');   // 24 hours before
    assert.equal(b.canCancelOnline, true);
    assert.equal(b.afterHours, true);
    assert.equal(b.total, 90 + 25 + 10 + 40);   // service + extras + after-hours fee, all from the database
    assert.equal(b.deposit, 25);
    const [row] = await q('SELECT * FROM bookings WHERE reference = $1', [b.reference]);
    assert.equal(row.customer_phone, '+13015550142');
    assert.equal(row.customer_name, 'Ada Customer');
    assert.equal(row.local_date, '2026-12-18');
    assert.equal(row.starts_at.toISOString(), '2026-12-19T02:00:00.000Z');   // 9:00 PM EST
    assert.equal(row.ends_at.toISOString(), '2026-12-19T03:15:00.000Z');     // + 1h15
    assert.equal(row.created_at.toISOString(), '2026-12-10T14:00:00.000Z');
    const ev = await q('SELECT to_status, actor FROM booking_events WHERE booking_id = $1', [row.id]);
    assert.deepEqual(ev, [{ to_status: 'confirmed', actor: 'customer' }]);
    const n = await q('SELECT kind, recipient, payload FROM notifications WHERE booking_id = $1 ORDER BY id', [row.id]);
    assert.deepEqual(n.map(x => x.kind), ['customer_confirmed', 'owner_new_booking']);
    // customer: confirmation with deposit instructions, cancel deadline and manage link
    assert.equal(n[0].recipient, '13015550142');
    const cp = n[0].payload.template.components[0].parameters.map(p => p.text);
    assert.equal(n[0].payload.template.name, 'booking_confirmed');
    assert.deepEqual(cp.slice(0, 4), ['Ada', b.reference, 'Glam Look', 'Friday, December 18, 2026 at 9:00 PM']);
    assert.match(cp[4], /deposit/);
    assert.equal(cp[5], 'Thursday, December 17 at 9:00 PM');
    assert.equal(cp.length, 6);                                       // the link is not in the text...
    const btn = n[0].payload.template.components[1];                  // ...it is the template's URL button
    assert.deepEqual(btn, { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: b.reference }] });
    // owner: for information, no buttons to press
    assert.equal(n[1].recipient, '12404798379');
    const tpl = n[1].payload.template;
    assert.equal(tpl.name, 'new_booking_owner');
    assert.equal(tpl.components.length, 1);
    const params = tpl.components[0].parameters.map(p => p.text);
    assert.equal(params[0], b.reference);
    assert.equal(params[2], '+13015550142');
    assert.equal(params[4], 'Friday, December 18, 2026 at 9:00 PM');
    assert.match(params[5], /Notes: Wedding guest · soft glam/);   // no new lines inside template variables
    assert.ok(!params.some(p => /\n/.test(p)));
    assert.ok(h.kicks() > 0, 'worker woken');
  });

  await t.test('groups multiply price and time; travel needs 3 people', async () => {
    let r = await book(h.app, { date: '2026-12-19', startMin: 600, people: 3, extras: ['travel'], phone: '2025550101' });
    assert.equal(r.statusCode, 201);
    assert.equal(r.json().booking.total, 85 * 3 + 60);
    assert.equal(r.json().booking.totalIsFrom, true);
    r = await book(h.app, { date: '2026-12-19', startMin: 900, people: 2, extras: ['travel'], phone: '2025550102' });
    assert.equal(r.json().error.code, 'INVALID_EXTRA');
  });

  await t.test('invalid input is refused with a clear message', async () => {
    const cases = [
      [{ agree: false }, 400, 'VALIDATION'],
      [{ name: '' }, 400, 'VALIDATION'],
      [{ phone: '12345' }, 400, 'VALIDATION'],
      [{ phone: '555-01422' }, 422, 'INVALID_PHONE'],
      [{ serviceId: 'nope', serviceName: undefined }, 422, 'INVALID_SERVICE'],
      [{ serviceName: 'Old Name' }, 409, 'SERVICE_CHANGED'],
      [{ extras: ['braid'] }, 422, 'INVALID_EXTRA'],             // braid down is for wig installs only
      [{ extras: ['made-up'] }, 422, 'INVALID_EXTRA'],
      [{ startMin: 615 }, 422, 'INVALID_TIME'],                  // 10:15 is not a slot
      [{ date: '2026-12-09' }, 422, 'INVALID_TIME'],             // past day
      [{ date: '2026-12-10', startMin: 570 }, 409, 'SLOT_UNAVAILABLE'],   // 9:30 today: under 1h notice
      [{ serviceId: 'wigs-1', serviceName: 'Lace Front 4x4 Closure Wig Install', date: '2026-12-12' }, 422, 'INVALID_TIME'],   // wig lead time
      [{ serviceId: 'classes-0', serviceName: '1 on 1 Makeup Lessons', people: 2 }, 422, 'TOO_MANY_PEOPLE'],
      [{ date: '2026-02-30' }, 422, 'INVALID_DATE'],
      [{ notes: 'x'.repeat(501) }, 400, 'VALIDATION'],
    ];
    for (const [over, status, code] of cases) {
      const r = await book(h.app, { phone: '2025550109', ...over });
      assert.equal(r.statusCode, status, JSON.stringify(over) + ' -> ' + r.body);
      assert.equal(r.json().error.code, code, JSON.stringify(over));
      assert.ok(r.json().error.message);
    }
    const bad = await h.app.inject({ method: 'POST', url: '/api/bookings', headers: { 'content-type': 'application/json' }, payload: '{not json' });
    assert.equal(bad.statusCode, 400);
    assert.equal((await q("SELECT count(*)::int n FROM bookings WHERE customer_phone = '+12025550109'"))[0].n, 0);
  });

  await t.test('unknown fields are dropped, never stored', async () => {
    const r = await book(h.app, { date: '2026-12-18', startMin: 1140, phone: '2025550108', status: 'accepted', total_cents: 1 });
    assert.equal(r.statusCode, 201);
    assert.equal(r.json().booking.status, 'confirmed');
    assert.equal(r.json().booking.total, 85);
  });

  await t.test('the honeypot field quietly drops bot submissions', async () => {
    const r = await book(h.app, { website: 'http://spam', phone: '2025550110' });
    assert.equal(r.statusCode, 202);
    assert.equal((await q("SELECT count(*)::int n FROM bookings WHERE customer_phone = '+12025550110'"))[0].n, 0);
  });

  await t.test('the same submission sent twice (double tap, retry) creates one booking', async () => {
    const key = 'dup-key-123456';
    const a = await book(h.app, { date: '2026-12-21', startMin: 780, phone: '2025550111' }, key);
    const b = await book(h.app, { date: '2026-12-21', startMin: 780, phone: '2025550111' }, key);
    assert.equal(a.statusCode, 201);
    assert.equal(b.statusCode, 200);
    assert.equal(b.json().replayed, true);
    assert.equal(a.json().booking.reference, b.json().booking.reference);
    assert.equal((await q("SELECT count(*)::int n FROM bookings WHERE customer_phone = '+12025550111'"))[0].n, 1);
    assert.equal((await q("SELECT count(*)::int n FROM notifications n JOIN bookings b ON b.id = n.booking_id WHERE b.customer_phone = '+12025550111'"))[0].n, 2);
    const c = await book(h.app, { date: '2026-12-21', startMin: 840, phone: '2025550111' }, key);   // same key, different booking
    assert.equal(c.json().error.code, 'IDEMPOTENCY_KEY_REUSED');
  });

  await t.test('a taken time cannot be booked by someone else', async () => {
    assert.equal((await book(h.app, { date: '2026-12-22', startMin: 600, phone: '2025550112' })).statusCode, 201);
    const r = await book(h.app, { date: '2026-12-22', startMin: 630, phone: '2025550113' });   // overlaps 10:00-11:00
    assert.equal(r.statusCode, 409);
    assert.equal(r.json().error.code, 'SLOT_UNAVAILABLE');
    assert.equal(r.json().error.reason, 'booked');
  });

  await t.test('30 customers racing for the same time: exactly one wins', async () => {
    const rs = await Promise.all(Array.from({ length: 30 }, (_, i) =>
      book(h.app, { date: '2026-12-23', startMin: 660, phone: '20255502' + String(i).padStart(2, '0') })));
    const codes = rs.map(r => r.statusCode).sort();
    assert.equal(codes.filter(c => c === 201).length, 1, codes.join(','));
    assert.equal(codes.filter(c => c === 409).length, 29);
    const rows = await q("SELECT count(*)::int n FROM bookings WHERE local_date = '2026-12-23'");
    assert.equal(rows[0].n, 1);
  });

  await t.test('racing for overlapping times (10:00, 10:30, 11:00 for 1h each) never double books', async () => {
    const rs = await Promise.all([600, 630, 660, 600, 630, 660].map((m, i) =>
      book(h.app, { date: '2026-12-24', startMin: m, phone: '20255503' + i + '0' })));
    const won = rs.filter(r => r.statusCode === 201).map(r => r.json().booking.startMin).sort();
    const rows = await q("SELECT starts_at, ends_at FROM bookings WHERE local_date = '2026-12-24' ORDER BY starts_at");
    assert.equal(rows.length, won.length);
    for (let i = 1; i < rows.length; i++) assert.ok(rows[i].starts_at >= rows[i - 1].ends_at, 'overlap found');
    assert.ok(won.length >= 1 && won.length <= 2);
  });

  await t.test('the same submission fired in parallel still creates one booking', async () => {
    const rs = await Promise.all(Array.from({ length: 8 }, () => book(h.app, { date: '2026-12-26', startMin: 600, phone: '2025550120' }, 'parallel-same-key')));
    assert.deepEqual([...new Set(rs.map(r => r.json().booking.reference))].length, 1);
    assert.equal(rs.filter(r => r.statusCode === 201).length, 1);
  });

  await t.test('one phone can only hold a few upcoming bookings', async () => {
    for (const m of [540, 600, 660]) assert.equal((await book(h.app, { date: '2026-12-27', startMin: m, phone: '2025550130' })).statusCode, 201);
    const r = await book(h.app, { date: '2026-12-27', startMin: 780, phone: '2025550130' });
    assert.equal(r.statusCode, 429);
    assert.equal(r.json().error.code, 'TOO_MANY_BOOKINGS');
  });

  await t.test('customers can look up and cancel with reference + phone, which frees the time', async () => {
    const ref = (await book(h.app, { date: '2026-12-28', startMin: 600, phone: '2025550140' })).json().booking.reference;
    let r = await h.app.inject({ method: 'POST', url: '/api/bookings/lookup', payload: { reference: ref, phone: '202-555-0140' } });
    assert.equal(r.json().booking.status, 'confirmed');
    r = await h.app.inject({ method: 'POST', url: '/api/bookings/lookup', payload: { reference: ref, phone: '202-555-0199' } });
    assert.equal(r.statusCode, 404);
    r = await h.app.inject({ method: 'POST', url: '/api/bookings/cancel', payload: { reference: ref, phone: '2025550199' } });
    assert.equal(r.statusCode, 404);
    r = await h.app.inject({ method: 'POST', url: '/api/bookings/cancel', payload: { reference: ref, phone: '+1 202 555 0140' } });
    assert.equal(r.json().booking.status, 'cancelled');
    assert.equal(r.json().booking.canCancelOnline, false);
    const kinds = (await q("SELECT n.kind FROM notifications n JOIN bookings b ON b.id = n.booking_id WHERE b.reference = $1 ORDER BY n.id", [ref])).map(x => x.kind);
    assert.deepEqual(kinds, ['customer_confirmed', 'owner_new_booking', 'customer_cancelled', 'owner_cancelled']);
    const [own] = await q("SELECT payload FROM notifications n JOIN bookings b ON b.id = n.booking_id WHERE b.reference = $1 AND kind = 'owner_cancelled'", [ref]);
    assert.equal(own.payload.template.name, 'booking_cancelled_owner');
    assert.equal((await book(h.app, { date: '2026-12-28', startMin: 600, phone: '2025550141' })).statusCode, 201);
    r = await h.app.inject({ method: 'POST', url: '/api/bookings/cancel', payload: { reference: ref, phone: '2025550140' } });
    assert.equal(r.statusCode, 409);
  });

  await t.test('online cancellation closes 24h before (48h for classes), following her policy', async () => {
    const soon = (await book(h.app, { date: '2026-12-11', startMin: 600, phone: '2025550160' })).json().booking;   // tomorrow 10:00, booked today 9:00
    assert.equal(soon.canCancelOnline, true);
    let r = await h.app.inject({ method: 'POST', url: '/api/bookings/cancel', payload: { reference: soon.reference, phone: '2025550160' } });
    assert.equal(r.statusCode, 200);   // 25h before: allowed

    const cls = (await book(h.app, { serviceId: 'classes-0', serviceName: '1 on 1 Makeup Lessons', date: '2026-12-12', startMin: 600, phone: '2025550161' })).json().booking;
    assert.equal(cls.cancelBy, '2026-12-10T15:00:00.000Z');   // 48h before
    const late = (await book(h.app, { date: '2026-12-11', startMin: 540, phone: '2025550162' })).json().booking;   // 9:00 tomorrow = 24h away
    h.clock.now = new Date('2026-12-10T15:30:00Z');
    r = await h.app.inject({ method: 'POST', url: '/api/bookings/cancel', payload: { reference: cls.reference, phone: '2025550161' } });
    assert.equal(r.statusCode, 409);
    assert.equal(r.json().error.code, 'TOO_LATE_TO_CANCEL');
    assert.match(r.json().error.message, /48 hours.*WhatsApp.*remaining balance/);
    r = await h.app.inject({ method: 'POST', url: '/api/bookings/cancel', payload: { reference: late.reference, phone: '2025550162' } });
    assert.match(r.json().error.message, /24 hours/);
    r = await h.app.inject({ method: 'POST', url: '/api/bookings/lookup', payload: { reference: late.reference, phone: '2025550162' } });
    assert.equal(r.json().booking.canCancelOnline, false);
    assert.equal((await q('SELECT status FROM bookings WHERE reference = $1', [late.reference]))[0].status, 'confirmed');
    h.clock.now = new Date('2026-12-10T14:00:00Z');
  });

  await t.test('public responses never include other people\'s details', async () => {
    const r = await h.app.inject({ method: 'GET', url: '/api/availability/day?serviceId=makeup-2&date=2026-12-22' });
    assert.doesNotMatch(r.body, /Ada|555|\+1/);
    const b = (await book(h.app, { date: '2026-12-29', startMin: 600, phone: '2025550150' })).json().booking;
    assert.equal(b.phone, undefined); assert.equal(b.name, undefined);
  });
});

test('booking submissions are rate limited per IP', async t => {
  const h = await setup({ RATE_LIMIT_BOOKINGS: '3' });
  t.after(() => h.close());
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await book(h.app, { date: '2026-12-18', startMin: 540 + i * 60, phone: '20255501' + i + '9' })).statusCode);
  assert.deepEqual(codes, [201, 201, 201, 429]);
  void booking;
});
