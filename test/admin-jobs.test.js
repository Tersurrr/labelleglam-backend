'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, book, auth } = require('./helpers');
const { runJobs } = require('../src/bookings');
const { checkConfig, loadConfig } = require('../src/config');

test('production refuses to start with missing or weak secrets', () => {
  const { problems, warnings } = checkConfig(loadConfig({ NODE_ENV: 'production', DATABASE_URL: 'postgres://x', ADMIN_TOKEN: 'short' }));
  for (const k of ['ADMIN_TOKEN', 'ALLOWED_ORIGINS', 'IP_HASH_SALT', 'PUBLIC_BASE_URL', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_ACCESS_TOKEN', 'META_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN', 'OWNER_WHATSAPP_NUMBER'])
    assert.ok(problems.some(p => p.startsWith(k)), k);
  for (const k of ['WA_TEMPLATE_OWNER_NEW_BOOKING', 'WA_TEMPLATE_OWNER_CANCELLED', 'WA_TEMPLATE_CUSTOMER_CONFIRMED', 'WA_TEMPLATE_CUSTOMER_CANCELLED'])
    assert.ok(warnings.some(w => w.startsWith(k)), k);
  assert.ok(checkConfig(loadConfig({ NODE_ENV: 'production', PUBLIC_BASE_URL: 'http://plain.example' })).problems.some(p => p.startsWith('PUBLIC_BASE_URL')));
});

test('a complete production configuration starts cleanly', () => {
  const env = {
    NODE_ENV: 'production', DATABASE_URL: 'postgres://x', ADMIN_TOKEN: 'a'.repeat(43), IP_HASH_SALT: 'salt', ALLOWED_ORIGINS: 'https://labelleglam.com',
    PUBLIC_BASE_URL: 'https://book.labelleglam.com/', WHATSAPP_PHONE_NUMBER_ID: '1', WHATSAPP_ACCESS_TOKEN: 't', META_APP_SECRET: 's', WHATSAPP_VERIFY_TOKEN: 'v',
    OWNER_WHATSAPP_NUMBER: '+1 (301) 555-0100', WA_TEMPLATE_OWNER_NEW_BOOKING: 'a', WA_TEMPLATE_OWNER_CANCELLED: 'b', WA_TEMPLATE_CUSTOMER_CONFIRMED: 'c', WA_TEMPLATE_CUSTOMER_CANCELLED: 'd',
  };
  const cfg = loadConfig(env);
  assert.deepEqual(checkConfig(cfg), { problems: [], warnings: [] });
  assert.equal(cfg.whatsapp.provider, 'meta');
  assert.equal(cfg.publicBaseUrl, 'https://book.labelleglam.com');
  assert.equal(cfg.whatsapp.ownerNumber, '13015550100');
  assert.match(cfg.whatsapp.apiVersion, /^v\d+\.0$/);
  assert.equal(loadConfig({}).whatsapp.provider, 'log');   // development never sends real messages unless asked
});

test('TRUST_PROXY trusts only the proxy hops in front of the app', () => {
  assert.equal(loadConfig({}).trustProxy, 1);                       // default: one proxy (Render)
  assert.equal(loadConfig({ TRUST_PROXY: '2' }).trustProxy, 2);
  assert.equal(loadConfig({ TRUST_PROXY: '0' }).trustProxy, false);
  assert.equal(loadConfig({ TRUST_PROXY: 'false' }).trustProxy, false);
  assert.deepEqual(loadConfig({ TRUST_PROXY: '10.0.0.0/8, 127.0.0.1' }).trustProxy, ['10.0.0.0/8', '127.0.0.1']);
  assert.ok(checkConfig(loadConfig({ NODE_ENV: 'production', TRUST_PROXY: 'true' })).problems.some(p => p.startsWith('TRUST_PROXY')));
});

test('a visitor cannot fake their IP address to dodge the rate limits', async t => {
  const h = await setup({ RATE_LIMIT_BOOKINGS: '2' });
  t.after(() => h.close());
  // Behind one proxy, the proxy appends the real address; anything earlier in the header came from the visitor
  const post = fake => h.app.inject({ method: 'POST', url: '/api/bookings', remoteAddress: '10.0.0.1', headers: { 'x-forwarded-for': fake + ', 203.0.113.7' }, payload: { website: 'x' } });
  assert.notEqual((await post('1.1.1.1')).statusCode, 429);
  assert.notEqual((await post('2.2.2.2')).statusCode, 429);
  assert.equal((await post('3.3.3.3')).statusCode, 429);   // same real visitor (203.0.113.7), whatever they claim
});

test('admin API and housekeeping', async t => {
  const h = await setup();
  t.after(() => h.close());
  const q = (sql, p) => h.pool.query(sql, p).then(r => r.rows);
  const status = async ref => (await q('SELECT status FROM bookings WHERE reference = $1', [ref]))[0].status;
  const setStatus = (ref, s, extra = {}) => h.app.inject({ method: 'POST', url: `/api/admin/bookings/${ref}/status`, headers: auth, payload: { status: s, ...extra } });
  let n = 0;
  const newBooking = async (over = {}) => (await book(h.app, { date: '2026-12-18', startMin: 540 + 60 * (n++), phone: '24055501' + String(n).padStart(2, '0'), ...over })).json().booking.reference;

  await t.test('every admin route needs the token', async () => {
    for (const [method, url] of [['GET', '/api/admin/bookings'], ['GET', '/api/admin/settings'], ['PATCH', '/api/admin/settings'], ['PUT', '/api/admin/hours'], ['POST', '/api/admin/blocks'], ['GET', '/api/admin/notifications']]) {
      let r = await h.app.inject({ method, url, payload: {} });
      assert.equal(r.statusCode, 401, method + ' ' + url);
      r = await h.app.inject({ method, url, payload: {}, headers: { authorization: 'Bearer wrong-token' } });
      assert.equal(r.statusCode, 401);
    }
  });

  await t.test('owner can list bookings with customer details and see the full history of one', async () => {
    const ref = await newBooking();
    const list = (await h.app.inject({ method: 'GET', url: '/api/admin/bookings?status=confirmed', headers: auth })).json().bookings;
    const b = list.find(x => x.reference === ref);
    assert.equal(b.customer_phone, '+12405550101');
    const one = (await h.app.inject({ method: 'GET', url: '/api/admin/bookings/' + ref, headers: auth })).json();
    assert.equal(one.events.length, 1);
    assert.equal(one.notifications.length, 2);
    assert.equal(one.booking.idempotency_key, undefined);
  });

  await t.test('status rules: confirmed → completed or cancelled; cancelled and completed are final', async () => {
    const ref = await newBooking();
    assert.equal((await setStatus(ref, 'completed')).json().booking.status, 'completed');
    assert.equal((await setStatus(ref, 'completed')).json().changed, false);
    assert.equal((await setStatus(ref, 'cancelled')).json().error.code, 'INVALID_TRANSITION');
    for (const old of ['pending', 'accepted', 'rejected', 'confirmed']) assert.equal((await setStatus(ref, old)).statusCode, 400, old);
    assert.equal((await setStatus('LG-ZZZZZZ', 'cancelled')).statusCode, 404);
  });

  await t.test('emergency cancel by the owner tells the customer and frees the time; the client can no longer cancel it', async () => {
    const ref = await newBooking({ date: '2026-12-22', startMin: 600 });
    const r = await setStatus(ref, 'cancelled', { customerMessage: 'Adel is unwell that day, sorry! Please rebook.' });
    assert.equal(r.json().booking.status, 'cancelled');
    const k = (await q('SELECT kind, payload FROM notifications n JOIN bookings b ON b.id = n.booking_id WHERE b.reference = $1 ORDER BY n.id', [ref]));
    assert.deepEqual(k.map(x => x.kind), ['customer_confirmed', 'owner_new_booking', 'customer_cancelled']);   // she cancelled it, so no owner notice
    assert.equal(k[2].payload.template.components[0].parameters[4].text, 'Adel is unwell that day, sorry! Please rebook.');
    const [ev] = await q("SELECT actor FROM booking_events e JOIN bookings b ON b.id = e.booking_id WHERE b.reference = $1 AND to_status = 'cancelled'", [ref]);
    assert.equal(ev.actor, 'owner:admin');
    assert.equal((await book(h.app, { date: '2026-12-22', startMin: 600, phone: '2405550199' })).statusCode, 201);
  });

  await t.test('owner can filter bookings by status', async () => {
    const all = (await h.app.inject({ method: 'GET', url: '/api/admin/bookings?status=cancelled', headers: auth })).json().bookings;
    assert.ok(all.length >= 1 && all.every(b => b.status === 'cancelled'));
    assert.equal((await h.app.inject({ method: 'GET', url: '/api/admin/bookings?status=pending', headers: auth })).statusCode, 400);
  });

  await t.test('settings are validated', async () => {
    let r = await h.app.inject({ method: 'PATCH', url: '/api/admin/settings', headers: auth, payload: { slot_interval_min: 1 } });
    assert.equal(r.statusCode, 422);
    r = await h.app.inject({ method: 'PATCH', url: '/api/admin/settings', headers: auth, payload: { timezone: 'Mars/Olympus' } });
    assert.equal(r.statusCode, 422);
    r = await h.app.inject({ method: 'PATCH', url: '/api/admin/settings', headers: auth, payload: { "slot_interval_min = 5; DROP TABLE bookings; --": 1 } });
    assert.equal(r.statusCode, 422);   // unknown keys are dropped before any SQL is built
    assert.equal(r.json().error.code, 'NOTHING_TO_UPDATE');
    assert.equal((await q('SELECT count(*)::int c FROM bookings'))[0].c > 0, true);
    r = await h.app.inject({ method: 'PATCH', url: '/api/admin/settings', headers: auth, payload: { payment_instructions: 'Zelle: 240-000-0000 (Adel D.)' } });
    assert.equal(r.json().payment_instructions, 'Zelle: 240-000-0000 (Adel D.)');
    r = await h.app.inject({ method: 'PATCH', url: '/api/admin/settings', headers: auth, payload: { cancel_cutoff_hours: 12, class_cancel_cutoff_hours: 72, max_upcoming_per_phone: 2 } });
    assert.deepEqual([r.json().cancel_cutoff_hours, r.json().class_cancel_cutoff_hours, r.json().max_upcoming_per_phone], [12, 72, 2]);
    await h.pool.query('UPDATE settings SET cancel_cutoff_hours = 24, class_cancel_cutoff_hours = 48, max_upcoming_per_phone = 3');
    r = await h.app.inject({ method: 'PATCH', url: '/api/admin/settings', headers: auth, payload: { pending_ttl_min: 60 } });
    assert.equal(r.json().error.code, 'NOTHING_TO_UPDATE');   // the old request/expiry setting is gone
    r = await h.app.inject({ method: 'PUT', url: '/api/admin/hours', headers: auth, payload: { hours: [{ weekday: 0, is_open: true, open_min: 600, close_min: 500 }] } });
    assert.equal(r.statusCode, 400);
  });

  await t.test('blocking time that already has bookings lists them so the owner can follow up', async () => {
    const ref = await newBooking({ date: '2026-12-29', startMin: 600 });
    const r = await h.app.inject({ method: 'POST', url: '/api/admin/blocks', headers: auth, payload: { date: '2026-12-29', reason: 'Closed' } });
    assert.deepEqual(r.json().existingBookingsInside.map(b => b.reference), [ref]);
  });

  await t.test('services can be updated; a changed price applies to new bookings only', async () => {
    const before = await newBooking({ date: '2026-12-30', startMin: 600 });
    await h.app.inject({ method: 'PATCH', url: '/api/admin/services/makeup-2', headers: auth, payload: { price_cents: 9500, duration_min: 90 } });
    const after = (await book(h.app, { date: '2026-12-30', startMin: 780, phone: '2405550198' })).json().booking;
    assert.equal(after.total, 95);
    const rows = await q('SELECT reference, total_cents, ends_at - starts_at AS dur FROM bookings WHERE reference IN ($1, $2) ORDER BY starts_at', [before, after.reference]);
    assert.equal(rows[0].total_cents, 8500);
    assert.equal(rows[1].dur.hours, 1); assert.equal(rows[1].dur.minutes, 30);
    await h.app.inject({ method: 'PATCH', url: '/api/admin/services/makeup-2', headers: auth, payload: { active: false } });
    assert.equal((await book(h.app, { date: '2026-12-31', startMin: 600, phone: '2405550197' })).json().error.code, 'INVALID_SERVICE');
    await h.app.inject({ method: 'PATCH', url: '/api/admin/services/makeup-2', headers: auth, payload: { active: true, price_cents: 8500, duration_min: 60 } });
  });

  await t.test('bookings never expire: a confirmed booking stays confirmed until it happens', async () => {
    const ref = await newBooking({ date: '2027-01-04', startMin: 600 });
    h.clock.now = new Date('2027-01-03T12:00:00Z');   // weeks later, the day before
    await runJobs(h.pool, h.cfg, { now: h.clock.now });
    assert.equal(await status(ref), 'confirmed');
  });

  await t.test('appointments are marked completed after they end; old personal data is removed', async () => {
    h.clock.now = new Date('2026-12-11T15:00:00Z');
    const ref = await newBooking({ date: '2026-12-12', startMin: 600 });
    await runJobs(h.pool, h.cfg, { now: new Date('2026-12-12T16:30:00Z') });   // ended 11:00 AM EST = 16:00Z, +1h not yet
    assert.equal(await status(ref), 'confirmed');
    await runJobs(h.pool, h.cfg, { now: new Date('2026-12-12T17:30:00Z') });
    assert.equal(await status(ref), 'completed');

    await h.pool.query('UPDATE settings SET retention_days = 30');
    await runJobs(h.pool, h.cfg, { now: new Date('2027-01-20T00:00:00Z') });
    const [row] = await q('SELECT customer_name, customer_phone, anonymized_at, service_name FROM bookings WHERE reference = $1', [ref]);
    assert.equal(row.customer_name, null); assert.equal(row.customer_phone, null);
    assert.ok(row.anonymized_at); assert.equal(row.service_name, 'Nude Makeup');
  });

  await t.test('health check and security headers', async () => {
    const r = await h.app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(r.json().ok, true);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['cache-control'], 'no-store');
    for (const url of ['/admin', '/booking']) {
      const a = await h.app.inject({ method: 'GET', url });
      assert.equal(a.statusCode, 200, url);
      assert.match(a.headers['content-security-policy'], /default-src 'self'/);
    }
  });
});

test('CORS: only the website\'s own address may call the API from a browser', async t => {
  const h = await setup({ ALLOWED_ORIGINS: 'https://labelleglam.com' });
  t.after(() => h.close());
  let r = await h.app.inject({ method: 'OPTIONS', url: '/api/bookings', headers: { origin: 'https://labelleglam.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,idempotency-key' } });
  assert.equal(r.headers['access-control-allow-origin'], 'https://labelleglam.com');
  r = await h.app.inject({ method: 'OPTIONS', url: '/api/bookings', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
  assert.equal(r.headers['access-control-allow-origin'], undefined);
});
