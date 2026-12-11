'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, book, auth } = require('./helpers');
const { zonedToUtc } = require('../src/time');

const day = (app, q) => app.inject({ method: 'GET', url: '/api/availability/day?' + new URLSearchParams(q) }).then(r => r.json());
const month = (app, q) => app.inject({ method: 'GET', url: '/api/availability/month?' + new URLSearchParams(q) }).then(r => r.json());
const slot = (d, min) => d.slots.find(s => s.min === min);

test('time zone conversion handles winter, summer and the DST gap', () => {
  assert.equal(zonedToUtc('2026-12-18', 540, 'America/New_York').toISOString(), '2026-12-18T14:00:00.000Z');
  assert.equal(zonedToUtc('2026-07-01', 540, 'America/New_York').toISOString(), '2026-07-01T13:00:00.000Z');
  assert.equal(zonedToUtc('2026-03-08', 180, 'America/New_York').toISOString(), '2026-03-08T07:00:00.000Z');   // 3:00 AM EDT, right after the jump
});

test('availability', async t => {
  const h = await setup();
  t.after(() => h.close());

  await t.test('Friday has the same times as the website: regular 8:30-8:00 PM, early from 6:00, late until 9:30 PM', async () => {
    const d = await day(h.app, { serviceId: 'makeup-2', date: '2026-12-18' });
    assert.equal(d.open, true);
    assert.deepEqual(d.hours, { open: 510, close: 1260 });
    const reg = d.slots.filter(s => s.period === 'regular').map(s => s.min);
    assert.equal(reg[0], 510); assert.equal(reg.at(-1), 1200);
    assert.deepEqual(d.slots.filter(s => s.period === 'early').map(s => s.min), [360, 390, 420, 450, 480]);
    assert.deepEqual(d.slots.filter(s => s.period === 'late').map(s => s.min), [1260, 1290]);
    assert.ok(d.slots.every(s => s.available));
    assert.equal(d.afterHoursFee, 40);
  });

  await t.test('today: regular times need 1 hour notice, early/after-hours need 24 hours', async () => {
    const d = await day(h.app, { serviceId: 'makeup-2', date: '2026-12-10' });   // now is 9:00 AM
    assert.equal(slot(d, 570).reason, 'too_soon');   // 9:30
    assert.equal(slot(d, 600).available, true);      // 10:00
    assert.equal(slot(d, 1080).reason, 'too_soon');  // 6:00 PM after-hours, under 24h away
  });

  await t.test('month view: past days off, wigs need 4 days lead, nothing past 120 days', async () => {
    const m = await month(h.app, { serviceId: 'makeup-2', month: '2026-12' });
    const by = Object.fromEntries(m.days.map(d => [d.date, d]));
    assert.equal(by['2026-12-09'].available, false); assert.equal(by['2026-12-09'].reason, 'past');
    assert.equal(by['2026-12-10'].available, true);
    const w = await month(h.app, { serviceId: 'wigs-1', month: '2026-12' });
    const wb = Object.fromEntries(w.days.map(d => [d.date, d]));
    assert.equal(wb['2026-12-13'].reason, 'lead_time');
    assert.equal(wb['2026-12-14'].available, true);
    const far = await month(h.app, { serviceId: 'makeup-2', month: '2027-04' });
    const fb = Object.fromEntries(far.days.map(d => [d.date, d]));
    assert.equal(fb['2027-04-09'].available, true);   // day 120
    assert.equal(fb['2027-04-10'].reason, 'too_far');
  });

  await t.test('a booking holds every time that would overlap it, and the buffer setting widens that', async () => {
    assert.equal((await book(h.app, { date: '2026-12-21', startMin: 600 })).statusCode, 201);   // Mon 10:00, 1h
    let d = await day(h.app, { serviceId: 'makeup-2', date: '2026-12-21' });
    assert.equal(slot(d, 540).available, true);     // 9:00-10:00 touches but does not overlap
    assert.equal(slot(d, 570).reason, 'booked');    // 9:30-10:30
    assert.equal(slot(d, 600).reason, 'booked');
    assert.equal(slot(d, 630).reason, 'booked');
    assert.equal(slot(d, 660).available, true);     // 11:00
    // A 2h45 service starting at 7:30 AM would run into the 10:00 booking
    d = await day(h.app, { serviceId: 'hair-8', date: '2026-12-21' });
    assert.equal(slot(d, 450).reason, 'booked');
    // Two people double the time: 8:00 for 2 x 1h runs to 10:00, fine; 8:30 would overlap
    d = await day(h.app, { serviceId: 'makeup-2', date: '2026-12-21', people: 2 });
    assert.equal(slot(d, 480).available, true);
    assert.equal(slot(d, 510).reason, 'booked');

    await h.app.inject({ method: 'PATCH', url: '/api/admin/settings', headers: auth, payload: { buffer_min: 15 } });
    d = await day(h.app, { serviceId: 'makeup-2', date: '2026-12-21' });
    assert.equal(slot(d, 660).reason, 'booked');    // held until 11:15
    assert.equal(slot(d, 690).available, true);
    await h.app.inject({ method: 'PATCH', url: '/api/admin/settings', headers: auth, payload: { buffer_min: 0 } });
  });

  await t.test('closed days, blocked time, slot length and daily limit are configurable', async () => {
    let r = await h.app.inject({ method: 'GET', url: '/api/admin/hours', headers: auth });
    const hours = r.json().hours.map(({ weekday, is_open, open_min, close_min }) => ({ weekday, is_open: weekday === 2 ? false : is_open, open_min, close_min }));
    r = await h.app.inject({ method: 'PUT', url: '/api/admin/hours', headers: auth, payload: { hours } });
    assert.equal(r.statusCode, 200);
    assert.equal((await day(h.app, { serviceId: 'makeup-2', date: '2026-12-22' })).reason, 'closed');   // Tuesday

    r = await h.app.inject({ method: 'POST', url: '/api/admin/blocks', headers: auth, payload: { date: '2026-12-23', startMin: 720, endMin: 900, reason: 'Dentist' } });
    assert.equal(r.statusCode, 201);
    let d = await day(h.app, { serviceId: 'makeup-2', date: '2026-12-23' });
    assert.equal(slot(d, 660).available, true);     // 11:00-12:00 ends as the block starts
    assert.equal(slot(d, 690).reason, 'blocked');
    assert.equal(slot(d, 870).reason, 'blocked');
    assert.equal(slot(d, 900).available, true);
    r = await h.app.inject({ method: 'POST', url: '/api/admin/blocks', headers: auth, payload: { date: '2026-12-24', endDate: '2026-12-26', reason: 'Christmas' } });
    const m = await month(h.app, { serviceId: 'makeup-2', month: '2026-12' });
    assert.deepEqual(m.days.filter(x => ['2026-12-24', '2026-12-25', '2026-12-26'].includes(x.date)).map(x => x.available), [false, false, false]);
    await h.app.inject({ method: 'DELETE', url: '/api/admin/blocks/' + r.json().block.id, headers: auth });
    assert.equal((await day(h.app, { serviceId: 'makeup-2', date: '2026-12-25' })).slots.some(s => s.available), true);

    await h.app.inject({ method: 'PATCH', url: '/api/admin/settings', headers: auth, payload: { slot_interval_min: 60, after_hours_enabled: false } });
    d = await day(h.app, { serviceId: 'makeup-2', date: '2026-12-28' });
    assert.deepEqual(d.slots.map(s => s.min), [510, 570, 630, 690, 750, 810, 870, 930, 990]);

    await h.app.inject({ method: 'PATCH', url: '/api/admin/settings', headers: auth, payload: { slot_interval_min: 30, after_hours_enabled: true, max_bookings_per_day: 1 } });
    assert.equal((await book(h.app, { date: '2026-12-28', startMin: 600 })).statusCode, 201);
    d = await day(h.app, { serviceId: 'makeup-2', date: '2026-12-28' });
    assert.equal(d.reason, 'day_full');
    assert.equal((await book(h.app, { date: '2026-12-28', startMin: 900, phone: '3015550199' })).json().error.code, 'SLOT_UNAVAILABLE');

    await h.app.inject({ method: 'PATCH', url: '/api/admin/settings', headers: auth, payload: { max_bookings_per_day: null, slot_capacity: 2 } });
    assert.equal((await book(h.app, { date: '2026-12-28', startMin: 600, phone: '3015550111' })).statusCode, 201);   // 2nd chair
    assert.equal((await book(h.app, { date: '2026-12-28', startMin: 600, phone: '3015550122' })).statusCode, 409);   // 3rd: full
    await h.app.inject({ method: 'PATCH', url: '/api/admin/settings', headers: auth, payload: { slot_capacity: 1 } });
  });

  await t.test('bad queries are refused', async () => {
    assert.equal((await h.app.inject({ method: 'GET', url: '/api/availability/day?serviceId=nope&date=2026-12-18' })).statusCode, 422);
    assert.equal((await h.app.inject({ method: 'GET', url: '/api/availability/day?serviceId=makeup-2&date=2026-02-30' })).statusCode, 422);
    assert.equal((await h.app.inject({ method: 'GET', url: '/api/availability/month?serviceId=makeup-2&month=2026-13' })).statusCode, 400);
  });
});
