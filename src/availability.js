'use strict';
const { zonedParts, zonedToUtc, addDays, weekdayOf } = require('./time');

const ACTIVE = ['confirmed'];   // statuses that hold a slot

async function loadContext(db) {
  // One after another: db may be a single transaction connection, which runs one query at a time
  const s = await db.query('SELECT * FROM settings WHERE id = 1');
  const h = await db.query('SELECT * FROM working_hours ORDER BY weekday');
  const sv = await db.query('SELECT * FROM services ORDER BY sort_order, id');
  const ex = await db.query('SELECT * FROM extras ORDER BY id');
  if (!s.rows[0]) throw new Error('settings row missing: run migrations');
  const hours = Array(7).fill(null);
  h.rows.forEach(r => { hours[r.weekday] = r; });
  return {
    settings: s.rows[0],
    hours,
    services: new Map(sv.rows.map(r => [r.id, r])),
    extras: new Map(ex.rows.map(r => [r.id, r])),
  };
}

// Active bookings and blocked periods overlapping [from, to)
async function loadOccupancy(db, from, to) {
  const b = await db.query(
    `SELECT starts_at, ends_at, local_date FROM bookings
      WHERE status = ANY($1) AND starts_at < $3 AND ends_at > $2`, [ACTIVE, from, to]);
  const bl = await db.query('SELECT starts_at, ends_at FROM blocked_periods WHERE starts_at < $2 AND ends_at > $1', [from, to]);
  return {
    bookings: b.rows.map(r => ({ start: +r.starts_at, end: +r.ends_at, date: toDateStr(r.local_date) })),
    blocks: bl.rows.map(r => ({ start: +r.starts_at, end: +r.ends_at })),
  };
}

function toDateStr(d) {
  if (typeof d === 'string') return d.slice(0, 10);
  // pg returns DATE as a local-midnight Date; rebuild the calendar date from its local parts
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function range(a, b, step) {
  const r = [];
  for (let m = a; m <= b; m += step) r.push(m);
  return r;
}

function bookingMinutes(service, people) {
  return service.duration_min * (service.category === 'classes' ? 1 : people);
}

// Every candidate start time on a date for a service, each marked available or not (with a reason)
function computeDay(ctx, { service, people = 1, date, now, occupancy }) {
  const s = ctx.settings, tz = s.timezone;
  const today = zonedParts(now, tz).date;
  const out = { date, open: false, reason: null, hours: null, slots: [] };

  if (date < addDays(today, service.lead_days)) { out.reason = service.lead_days ? 'lead_time' : 'past'; return out; }
  if (date > addDays(today, s.max_days_ahead)) { out.reason = 'too_far'; return out; }
  const h = ctx.hours[weekdayOf(date)];
  if (!h || !h.is_open) { out.reason = 'closed'; return out; }
  out.open = true;
  out.hours = { open: h.open_min, close: h.close_min };

  const step = s.slot_interval_min;
  const cand = range(h.open_min, h.close_min - s.last_start_before_close_min, step).map(m => ({ min: m, period: 'regular' }));
  if (s.after_hours_enabled) {
    range(s.after_hours_start_min, h.open_min - step, step).forEach(m => cand.push({ min: m, period: 'early' }));
    range(h.close_min, s.after_hours_end_min, step).forEach(m => cand.push({ min: m, period: 'late' }));
  }
  cand.sort((a, b) => a.min - b.min);

  const dayCount = occupancy.bookings.filter(b => b.date === date).length;
  const dayFull = s.max_bookings_per_day != null && dayCount >= s.max_bookings_per_day;
  const dur = bookingMinutes(service, people) * 60e3, buf = s.buffer_min * 60e3;

  for (const c of cand) {
    const start = +zonedToUtc(date, c.min, tz);
    const holdEnd = start + dur + buf;
    const notice = (c.period === 'regular' ? s.min_notice_min : s.after_hours_notice_min) * 60e3;
    let reason = null;
    if (dayFull) reason = 'day_full';
    else if (start - +now < notice) reason = 'too_soon';
    else if (occupancy.blocks.some(b => b.start < holdEnd && b.end > start)) reason = 'blocked';
    // the buffer (current setting) is kept free after every booking, existing ones and this one
    else if (occupancy.bookings.filter(b => b.start < holdEnd && b.end + buf > start).length >= s.slot_capacity) reason = 'booked';
    out.slots.push({ min: c.min, period: c.period, available: !reason, ...(reason ? { reason } : {}) });
  }
  if (!out.slots.some(x => x.available)) out.reason = dayFull ? 'day_full' : 'no_slots';
  return out;
}

// Window of instants that can matter for a set of local dates (generous on both sides)
function windowFor(ctx, firstDate, lastDate) {
  const tz = ctx.settings.timezone;
  return { from: zonedToUtc(addDays(firstDate, -1), 0, tz), to: zonedToUtc(addDays(lastDate, 2), 0, tz) };
}

async function dayAvailability(db, ctx, { service, people, date, now }) {
  const w = windowFor(ctx, date, date);
  const occupancy = await loadOccupancy(db, w.from, w.to);
  return computeDay(ctx, { service, people, date, now, occupancy });
}

async function monthAvailability(db, ctx, { service, people, month, now }) {
  const first = month + '-01';
  const [y, m] = month.split('-').map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const last = month + '-' + String(days).padStart(2, '0');
  const w = windowFor(ctx, first, last);
  const occupancy = await loadOccupancy(db, w.from, w.to);
  const out = [];
  for (let i = 0; i < days; i++) {
    const date = addDays(first, i);
    const d = computeDay(ctx, { service, people, date, now, occupancy });
    out.push({ date, available: d.slots.some(s => s.available), ...(d.reason ? { reason: d.reason } : {}) });
  }
  return out;
}

module.exports = { ACTIVE, loadContext, loadOccupancy, computeDay, dayAvailability, monthAvailability, bookingMinutes, toDateStr };
