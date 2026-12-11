'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, book, webhook } = require('./helpers');
const { createSender, param, template } = require('../src/whatsapp');
const { processDue } = require('../src/notifications');

const silent = { info() {}, warn() {}, error() {} };

test('template variables are cleaned the way Meta requires', () => {
  assert.equal(param('a\n\nb\tc     d'), 'a · b c d');
  assert.equal(param(''), '-');
  assert.equal(param('x'.repeat(2000)).length, 900);
});

test('templates carry a dynamic URL button value, not a link in the text', () => {
  const t = template('booking_confirmed', 'en_US', ['Ada', 'LG-7K3QX9'], [{ url: 'LG-7K3QX9' }]);
  assert.deepEqual(t.template.components, [
    { type: 'body', parameters: [{ type: 'text', text: 'Ada' }, { type: 'text', text: 'LG-7K3QX9' }] },
    { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'LG-7K3QX9' }] },
  ]);
  assert.equal(template('x', 'en_US', ['a']).template.components.length, 1);
});

test('WhatsApp webhook', async t => {
  const h = await setup();
  t.after(() => h.close());
  const q = (sql, p) => h.pool.query(sql, p).then(r => r.rows);
  const status = async ref => (await q('SELECT status FROM bookings WHERE reference = $1', [ref]))[0].status;
  let n = 0;
  const newBooking = async (over = {}) => (await book(h.app, { date: '2026-12-18', startMin: 540 + 60 * (n++), phone: '30155501' + String(n).padStart(2, '0'), ...over })).json().booking.reference;

  await t.test('Meta verification handshake', async () => {
    let r = await h.app.inject({ method: 'GET', url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=12345' });
    assert.equal(r.statusCode, 200); assert.equal(r.body, '12345');
    r = await h.app.inject({ method: 'GET', url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345' });
    assert.equal(r.statusCode, 403);
  });

  await t.test('a webhook without a valid signature is refused', async () => {
    const ref = await newBooking();
    const [nt] = await q("SELECT n.id FROM notifications n JOIN bookings b ON b.id = n.booking_id WHERE b.reference = $1 AND kind = 'customer_confirmed'", [ref]);
    await h.pool.query("UPDATE notifications SET status = 'sent', provider_message_id = 'wamid.SIG' WHERE id = $1", [nt.id]);
    const forged = { statuses: [{ id: 'wamid.SIG', status: 'failed', errors: [{ code: 1, title: 'x' }] }] };
    let r = await webhook(h.app, forged, { secret: 'not-the-secret' });
    assert.equal(r.statusCode, 401);
    r = await h.app.inject({ method: 'POST', url: '/webhooks/whatsapp', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ entry: [] }) });
    assert.equal(r.statusCode, 401);
    assert.equal((await q('SELECT status FROM notifications WHERE id = $1', [nt.id]))[0].status, 'sent');
  });

  await t.test('incoming messages (customers replying) are accepted and change nothing', async () => {
    const ref = await newBooking();
    const r = await webhook(h.app, { messages: [{ from: '12404798379', id: 'wamid.IN1', type: 'text', text: { body: 'cancel ' + ref } }] });
    assert.equal(r.statusCode, 200);
    assert.equal(await status(ref), 'confirmed');
  });

  await t.test('delivery failures reported by WhatsApp are recorded on the notification', async () => {
    const ref = await newBooking();
    const [nt] = await q("SELECT n.id FROM notifications n JOIN bookings b ON b.id = n.booking_id WHERE b.reference = $1 AND kind = 'customer_confirmed'", [ref]);
    await h.pool.query("UPDATE notifications SET status = 'sent', provider_message_id = 'wamid.OUT1' WHERE id = $1", [nt.id]);
    await webhook(h.app, { statuses: [{ id: 'wamid.OUT1', status: 'failed', recipient_id: '13015550142', errors: [{ code: 131026, title: 'Message undeliverable' }] }] });
    const [row] = await q('SELECT status, delivery_status, last_error FROM notifications WHERE id = $1', [nt.id]);
    assert.deepEqual(row, { status: 'failed', delivery_status: 'failed', last_error: '131026: Message undeliverable' });
    await webhook(h.app, { statuses: [{ id: 'wamid.OUT1', status: 'read' }] });
  });
});

test('notification delivery worker (Meta Cloud API, faked)', async t => {
  const h = await setup({ WHATSAPP_PROVIDER: 'meta', WHATSAPP_PHONE_NUMBER_ID: '1098765', WHATSAPP_ACCESS_TOKEN: 'EAAtest', NOTIFY_MAX_ATTEMPTS: '3' });
  t.after(() => h.close());
  const q = (sql, p) => h.pool.query(sql, p).then(r => r.rows);
  const calls = [];
  let respond = () => ({ status: 200, body: { messages: [{ id: 'wamid.OK' + calls.length }] } });
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const r = await respond(calls.length);
    if (r instanceof Error) throw r;
    return { ok: r.status < 300, status: r.status, json: async () => r.body };
  };
  const send = createSender(h.cfg, { fetchImpl });
  const run = () => processDue(h.pool, send, h.cfg, silent);
  const dueNow = () => h.pool.query("UPDATE notifications SET next_attempt_at = now() WHERE status = 'queued'");

  await t.test('sends the right request to the Cloud API and records the message id', async () => {
    await book(h.app, { date: '2026-12-18', startMin: 600 });
    assert.equal(await run(), 2);
    assert.equal(calls[0].url, 'https://graph.facebook.com/v26.0/1098765/messages');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer EAAtest');
    assert.equal(calls[0].body.messaging_product, 'whatsapp');
    assert.equal(calls[0].body.to, '13015550142');
    assert.equal(calls[0].body.type, 'template');
    assert.equal(calls[0].body.template.name, 'booking_confirmed');
    assert.equal(calls[1].body.to, '12404798379');
    const rows = await q('SELECT status, attempts, provider_message_id FROM notifications ORDER BY id');
    assert.deepEqual(rows.map(r => r.status), ['sent', 'sent']);
    assert.ok(rows[0].provider_message_id.startsWith('wamid.OK'));
    assert.equal(await run(), 0, 'nothing sent twice');
  });

  await t.test('temporary failures (server error, rate limit, timeout) are retried with back-off', async () => {
    calls.length = 0;
    const seq = [{ status: 500, body: { error: { message: 'boom' } } }, { status: 429, body: { error: { code: 130429, message: 'rate limit' } } }];
    respond = i => seq[i - 1] || { status: 200, body: { messages: [{ id: 'wamid.LATE' }] } };
    await book(h.app, { date: '2026-12-18', startMin: 720, phone: '3015550177' });
    await h.pool.query("DELETE FROM notifications WHERE kind = 'owner_new_booking' AND status = 'queued'");
    await run();
    let [row] = await q("SELECT * FROM notifications WHERE status <> 'sent' ORDER BY id DESC LIMIT 1");
    assert.equal(row.status, 'queued'); assert.equal(row.attempts, 1); assert.match(row.last_error, /HTTP 500/);
    assert.ok(row.next_attempt_at > new Date(Date.now() + 20000), 'waits before retrying');
    assert.equal(await run(), 0, 'not retried before its time');
    await dueNow(); await run();
    [row] = await q('SELECT * FROM notifications WHERE id = $1', [row.id]);
    assert.equal(row.attempts, 2); assert.match(row.last_error, /130429/);
    await dueNow(); await run();
    [row] = await q('SELECT * FROM notifications WHERE id = $1', [row.id]);
    assert.equal(row.status, 'sent'); assert.equal(row.provider_message_id, 'wamid.LATE'); assert.equal(row.last_error, null);
  });

  await t.test('a permanent error (e.g. template not approved) fails at once; repeated temporary errors give up after the limit', async () => {
    respond = () => ({ status: 400, body: { error: { code: 132001, message: 'Template name does not exist in the translation' } } });
    await book(h.app, { date: '2026-12-18', startMin: 840, phone: '3015550178' });
    await run();
    const failed = await q("SELECT attempts, last_error FROM notifications WHERE status = 'failed'");
    assert.equal(failed.length, 2);
    assert.ok(failed.every(f => f.attempts === 1 && /132001/.test(f.last_error)));

    respond = () => new Error('socket hang up');
    await book(h.app, { date: '2026-12-18', startMin: 960, phone: '3015550179' });
    for (let i = 0; i < 4; i++) { await dueNow(); await run(); }
    const gaveUp = await q("SELECT attempts, last_error FROM notifications WHERE status = 'failed' AND last_error LIKE 'network%'");
    assert.equal(gaveUp.length, 2);
    assert.ok(gaveUp.every(f => f.attempts === 3));
  });

  await t.test('a failed notification can be retried from the admin API', async () => {
    respond = () => ({ status: 200, body: { messages: [{ id: 'wamid.RETRY' }] } });
    const [f] = await q("SELECT id FROM notifications WHERE status = 'failed' ORDER BY id LIMIT 1");
    const r = await h.app.inject({ method: 'POST', url: `/api/admin/notifications/${f.id}/retry`, headers: { authorization: 'Bearer ' + h.cfg.adminToken } });
    assert.equal(r.statusCode, 200);
    await run();
    assert.equal((await q('SELECT status FROM notifications WHERE id = $1', [f.id]))[0].status, 'sent');
  });

  await t.test('a message stuck "sending" after a crash is picked up again', async () => {
    await book(h.app, { date: '2026-12-19', startMin: 600, phone: '3015550180' });
    await h.pool.query("UPDATE notifications SET status = 'sending', locked_at = now() - interval '5 minutes', attempts = 1 WHERE status = 'queued'");
    await run();
    const rows = await q("SELECT n.status FROM notifications n JOIN bookings b ON b.id = n.booking_id WHERE b.customer_phone = '+13015550180'");
    assert.ok(rows.every(r => r.status === 'sent'));
  });

  await t.test('two workers running at once never send the same message twice', async () => {
    calls.length = 0;
    respond = async () => { await new Promise(r => setTimeout(r, 20)); return { status: 200, body: { messages: [{ id: 'wamid.P' + Math.random() }] } }; };
    for (let i = 0; i < 6; i++) await book(h.app, { date: '2026-12-20', startMin: 540 + i * 60, phone: '30155502' + i + '1' });
    await Promise.all([run(), run(), run()]);
    assert.equal(calls.length, 12);
    const ids = calls.map(c => c.body.template.components[0].parameters[0].text + c.body.to);
    assert.equal(new Set(ids).size, 12);
  });
});
