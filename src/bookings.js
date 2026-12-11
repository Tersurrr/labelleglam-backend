'use strict';
const crypto = require('crypto');
const { tx, lockBookings } = require('./db');
const av = require('./availability');
const notifications = require('./notifications');
const { zonedToUtc, isValidDate, fmtTime } = require('./time');

class ApiError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status; this.code = code; this.extra = extra;
  }
}

// A booking for a free time is confirmed straight away. Cancelled and completed are final.
const TRANSITIONS = {
  confirmed: ['cancelled', 'completed'],
  cancelled: [], completed: [],
};

// Customers can cancel online until this moment, under the rules in force when they booked
function cancelDeadline(startsAt, service, settings) {
  const h = service.category === 'classes' ? settings.class_cancel_cutoff_hours : settings.cancel_cutoff_hours;
  return new Date(+new Date(startsAt) - h * 3600e3);
}

// Accepts US numbers in any common format, or international numbers starting with +
function normalizePhone(raw) {
  const s = String(raw || '').trim();
  const d = s.replace(/\D/g, '');
  if (!s.startsWith('+')) {
    const us = d.length === 10 ? d : (d.length === 11 && d[0] === '1') ? d.slice(1) : null;
    if (us && /^[2-9]\d{2}[2-9]\d{6}$/.test(us)) return '+1' + us;
    return null;
  }
  if (d.length >= 8 && d.length <= 15 && d[0] !== '0') return '+' + d;
  return null;
}

const REF_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';   // no 0/O, 1/I/L
function newReference() {
  let s = 'LG-';
  for (let i = 0; i < 6; i++) s += REF_ALPHABET[crypto.randomInt(REF_ALPHABET.length)];
  return s;
}

const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);

function quote(ctx, service, people, extraIds, afterHours) {
  let total = service.price_cents * people, from = false;
  const items = [];
  for (const id of extraIds) {
    const x = ctx.extras.get(id);
    if (!x || !x.active) throw new ApiError(422, 'INVALID_EXTRA', `Unknown extra: ${id}`);
    if (x.allowed_categories && !x.allowed_categories.includes(service.category))
      throw new ApiError(422, 'INVALID_EXTRA', `${x.name} is not available for ${service.name}`);
    if (people < x.min_people) throw new ApiError(422, 'INVALID_EXTRA', `${x.name} needs at least ${x.min_people} people`);
    total += x.price_cents;
    if (x.price_is_from) from = true;
    items.push({ id: x.id, name: x.name, price_cents: x.price_cents, from: x.price_is_from });
  }
  if (afterHours) total += ctx.settings.after_hours_fee_cents;
  return { total, from, items };
}

function publicBooking(b, now = new Date()) {
  return {
    reference: b.reference,
    status: b.status,
    service: b.service_name,
    date: av.toDateStr(b.local_date),
    time: fmtTime(b.local_start_min),
    startMin: b.local_start_min,
    people: b.people,
    afterHours: b.after_hours,
    extras: (b.extras || []).map(x => x.name),
    total: b.total_cents / 100,
    totalIsFrom: b.total_is_from,
    deposit: b.deposit_cents / 100,
    createdAt: b.created_at,
    cancelBy: b.cancel_by,
    canCancelOnline: b.status === 'confirmed' && new Date(b.cancel_by) > now,
  };
}

async function createBooking(pool, cfg, input, { now = new Date(), ip, idempotencyKey } = {}) {
  // ---- validate and normalise (JSON schema has already checked types and lengths)
  const phone = normalizePhone(input.phone);
  if (!phone) throw new ApiError(422, 'INVALID_PHONE', 'Please enter a valid phone number, for example (240) 555-0123.');
  const name = clean(input.name, 80);
  if (name.length < 2) throw new ApiError(422, 'INVALID_NAME', 'Please enter your name.');
  if (!isValidDate(input.date)) throw new ApiError(422, 'INVALID_DATE', 'Invalid date.');
  const extraIds = [...new Set(input.extras || [])];
  const data = {
    name, phone, serviceId: input.serviceId, date: input.date, startMin: input.startMin,
    people: input.people || 1, extras: extraIds.sort(), notes: clean(input.notes, 500), wig: clean(input.wig, 80),
  };
  const requestHash = crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');

  // ---- replay of a request we already took (double tap, retry after a network drop)
  if (idempotencyKey) {
    const prev = await pool.query('SELECT * FROM bookings WHERE idempotency_key = $1', [idempotencyKey]);
    if (prev.rows[0]) return replay(prev.rows[0], requestHash);
  }

  const ipHash = ip ? crypto.createHash('sha256').update(cfg.ipHashSalt + '|' + ip).digest('hex').slice(0, 32) : null;

  try {
    return await tx(pool, async client => {
      await lockBookings(client);   // from here on, no one else can take a slot until we commit

      if (idempotencyKey) {
        const prev = await client.query('SELECT * FROM bookings WHERE idempotency_key = $1', [idempotencyKey]);
        if (prev.rows[0]) return replay(prev.rows[0], requestHash);
      }

      const ctx = await av.loadContext(client);
      const service = ctx.services.get(data.serviceId);
      if (!service || !service.active) throw new ApiError(422, 'INVALID_SERVICE', 'That service is not available for booking.');
      if (input.serviceName && clean(input.serviceName, 120) !== service.name)
        throw new ApiError(409, 'SERVICE_CHANGED', 'Our service list has changed. Please refresh the page and try again.');
      if (data.people > service.max_people) throw new ApiError(422, 'TOO_MANY_PEOPLE', `${service.name} is for up to ${service.max_people} ${service.max_people === 1 ? 'person' : 'people'}.`);

      // stops one person (or a prank) from filling the calendar
      const up = await client.query("SELECT count(*)::int AS n FROM bookings WHERE customer_phone = $1 AND status = 'confirmed' AND starts_at > $2", [phone, now]);
      if (up.rows[0].n >= ctx.settings.max_upcoming_per_phone)
        throw new ApiError(429, 'TOO_MANY_BOOKINGS', `You already have ${up.rows[0].n} upcoming bookings. To book more, please message us on WhatsApp.`);

      const day = await av.dayAvailability(client, ctx, { service, people: data.people, date: data.date, now });
      const slot = day.slots.find(s => s.min === data.startMin);
      if (!slot) throw new ApiError(422, 'INVALID_TIME', 'That time is not one of our booking times.', { reason: day.reason || 'not_a_slot' });
      if (!slot.available) throw new ApiError(409, 'SLOT_UNAVAILABLE', 'Sorry, that time was just taken or is no longer available. Please choose another time.', { reason: slot.reason });

      const afterHours = slot.period !== 'regular';
      const q = quote(ctx, service, data.people, data.extras, afterHours);
      const tz = ctx.settings.timezone;
      const startsAt = zonedToUtc(data.date, data.startMin, tz);
      const endsAt = new Date(+startsAt + av.bookingMinutes(service, data.people) * 60e3);
      const cancelBy = cancelDeadline(startsAt, service, ctx.settings);

      let booking;
      for (let attempt = 0; !booking; attempt++) {
        try {
          await client.query('SAVEPOINT ref');
          const r = await client.query(
            `INSERT INTO bookings (reference, idempotency_key, request_hash, customer_name, customer_phone, notes, wig,
               service_id, service_name, people, extras, after_hours, local_date, local_start_min,
               starts_at, ends_at, cancel_by, total_cents, total_is_from, deposit_cents, source_ip_hash, created_at, status_changed_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$22) RETURNING *`,
            [newReference(), idempotencyKey || null, requestHash, name, phone, data.notes || null, data.wig || null,
              service.id, service.name, data.people, JSON.stringify(q.items), afterHours, data.date, data.startMin,
              startsAt, endsAt, cancelBy, q.total, q.from, ctx.settings.deposit_cents, ipHash, now]);
          booking = r.rows[0];
        } catch (e) {
          await client.query('ROLLBACK TO SAVEPOINT ref');
          if (e.code === '23505' && /reference/.test(e.constraint || '') && attempt < 5) continue;   // reference collision: draw again
          throw e;
        }
      }
      await client.query('INSERT INTO booking_events (booking_id, from_status, to_status, actor, created_at) VALUES ($1, NULL, $2, $3, $4)',
        [booking.id, 'confirmed', 'customer', now]);
      const opts = { cfg, settings: ctx.settings };
      await notifications.enqueue(client, 'customer_confirmed', booking, opts);
      await notifications.enqueue(client, 'owner_new_booking', booking, opts);
      return { created: true, booking };
    });
  } catch (e) {
    // Two identical requests raced past the first check: return the one that won
    if (e.code === '23505' && /idempotency/.test(e.constraint || '')) {
      const prev = await pool.query('SELECT * FROM bookings WHERE idempotency_key = $1', [idempotencyKey]);
      if (prev.rows[0]) return replay(prev.rows[0], requestHash);
    }
    throw e;
  }
}

function replay(b, requestHash) {
  if (b.request_hash !== requestHash)
    throw new ApiError(422, 'IDEMPOTENCY_KEY_REUSED', 'This request key was already used for a different booking. Please refresh and try again.');
  return { created: false, booking: b };
}

const CUSTOMER_KIND = { cancelled: 'customer_cancelled' };

// Changes a booking's status. Idempotent: asking for the status it already has changes nothing.
async function transition(pool, cfg, reference, to, { actor, note, now = new Date(), customerReason, notifyOwner = false } = {}) {
  return tx(pool, async client => {
    const r = await client.query('SELECT * FROM bookings WHERE reference = $1 FOR UPDATE', [reference]);
    const b = r.rows[0];
    if (!b) throw new ApiError(404, 'NOT_FOUND', 'Booking not found.');
    if (b.status === to) return { changed: false, booking: b };
    if (!TRANSITIONS[b.status].includes(to))
      throw new ApiError(409, 'INVALID_TRANSITION', `This booking is already ${b.status}.`, { status: b.status });

    const u = await client.query('UPDATE bookings SET status = $2, status_changed_at = $3 WHERE id = $1 RETURNING *', [b.id, to, now]);
    const nb = u.rows[0];
    await client.query('INSERT INTO booking_events (booking_id, from_status, to_status, actor, note, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
      [b.id, b.status, to, actor, note || null, now]);
    const settings = (await client.query('SELECT * FROM settings WHERE id = 1')).rows[0];
    const opts = { cfg, settings };
    if (CUSTOMER_KIND[to] && nb.customer_phone)
      await notifications.enqueue(client, CUSTOMER_KIND[to], nb, { ...opts, extra: { reason: customerReason } });
    if (notifyOwner) await notifications.enqueue(client, 'owner_cancelled', nb, opts);
    return { changed: true, booking: nb, from: b.status };
  });
}

// Customer cancels their own booking: needs the reference and the phone number used to book
async function customerCancel(pool, cfg, reference, phoneRaw, { now = new Date() } = {}) {
  const phone = normalizePhone(phoneRaw);
  const r = await pool.query('SELECT * FROM bookings WHERE reference = $1', [reference]);
  const b = r.rows[0];
  // Same answer for a wrong reference or a wrong phone, so neither can be probed
  if (!b || !phone || b.customer_phone !== phone) throw new ApiError(404, 'NOT_FOUND', 'We could not find a booking with that reference and phone number.');
  if (b.status !== 'confirmed') throw new ApiError(409, 'INVALID_TRANSITION', `This booking is already ${b.status}.`, { status: b.status });
  if (new Date(b.cancel_by) <= now) {
    const hrs = Math.round((new Date(b.starts_at) - new Date(b.cancel_by)) / 3600e3);
    throw new ApiError(409, 'TOO_LATE_TO_CANCEL',
      `Online cancellation closes ${hrs} hours before your appointment. Please message us on WhatsApp: under our policy, late cancellations are charged the remaining balance.`);
  }
  return transition(pool, cfg, reference, 'cancelled', {
    actor: 'customer', now, notifyOwner: true,
    customerReason: 'You cancelled it on our website. The deposit is non-refundable. Book again any time.',
  });
}

// Housekeeping, run every minute: complete past appointments, remove old personal data
async function runJobs(pool, cfg, { now = new Date(), logger } = {}) {
  const s = (await pool.query('SELECT retention_days FROM settings WHERE id = 1')).rows[0];
  const out = { completed: 0, anonymized: 0 };

  const done = await pool.query(
    `SELECT reference FROM bookings WHERE status = 'confirmed' AND ends_at < $1::timestamptz - interval '1 hour'`, [now]);
  for (const b of done.rows) {
    try {
      const r = await transition(pool, cfg, b.reference, 'completed', { actor: 'system', note: 'appointment time passed', now });
      if (r.changed) out.completed += 1;
    } catch (e) { if (!(e instanceof ApiError)) throw e; }
  }

  const anon = await pool.query(
    `UPDATE bookings SET customer_name = NULL, customer_phone = NULL, notes = NULL, source_ip_hash = NULL, anonymized_at = $1
      WHERE anonymized_at IS NULL AND status IN ('cancelled','completed')
        AND status_changed_at < $1::timestamptz - $2::int * interval '1 day'`, [now, s.retention_days]);
  out.anonymized = anon.rowCount;
  await pool.query(`DELETE FROM notifications WHERE created_at < $1::timestamptz - $2::int * interval '1 day' AND status IN ('sent','failed')`, [now, s.retention_days]);
  if (logger && (out.completed || out.anonymized)) logger.info(out, 'housekeeping');
  return out;
}

module.exports = { ApiError, TRANSITIONS, cancelDeadline, normalizePhone, newReference, quote, publicBooking, createBooking, transition, customerCancel, runJobs };
