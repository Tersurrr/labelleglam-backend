'use strict';
const crypto = require('crypto');
const path = require('path');
const Fastify = require('fastify');
const av = require('./availability');
const bookings = require('./bookings');
const { ApiError } = bookings;
const { verifySignature, handleWebhook } = require('./webhook');
const { isValidDate, zonedToUtc } = require('./time');
const wigs = require('./wigs');
const { tx } = require('./db');

const REF_PATTERN = '^LG-[23456789A-HJ-NP-Z]{6}$';
const STATUSES = ['confirmed', 'cancelled', 'completed'];

function sameSecret(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// pool: pg Pool. opts.now: clock (tests). opts.kick: wake the notification worker after a write.
async function buildApp({ cfg, pool, now = () => new Date(), kick = () => {}, logger = true } = {}) {
  const app = Fastify({
    logger: logger === true ? {
      level: cfg.production ? 'info' : 'debug',
      redact: ['req.headers.authorization', 'req.headers["x-hub-signature-256"]'],
    } : logger,
    trustProxy: cfg.trustProxy,
    bodyLimit: 64 * 1024,
  });

  // Keep the raw body: the WhatsApp webhook signature is computed over the exact bytes
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    req.rawBody = body;
    if (!body.length) return done(null, {});
    try { done(null, JSON.parse(body.toString('utf8'))); }
    catch (e) { e.statusCode = 400; done(e); }
  });
  // Wig photos are uploaded as the raw image bytes (the admin page resizes them first)
  app.addContentTypeParser(['image/jpeg', 'image/png', 'image/webp'], { parseAs: 'buffer', bodyLimit: wigs.MAX_PHOTO_BYTES }, (req, body, done) => done(null, body));

  await app.register(require('@fastify/cors'), {
    origin: (origin, cb) => {
      if (!origin) return cb(null, true);                        // same-origin / server-to-server
      if (cfg.allowedOrigins.includes(origin)) return cb(null, true);
      if (!cfg.production && !cfg.allowedOrigins.length) return cb(null, true);
      cb(null, false);
    },
    methods: ['GET', 'POST'],
    allowedHeaders: ['Content-Type', 'Idempotency-Key'],
    maxAge: 600,
  });
  await app.register(require('@fastify/rate-limit'), { global: false });
  await app.register(require('@fastify/static'), { root: path.join(__dirname, '..', 'public'), prefix: '/assets/', decorateReply: true });

  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    if (req.url.startsWith('/api/') && !reply.hasHeader('Cache-Control')) reply.header('Cache-Control', 'no-store');
    if (/^\/(admin|booking)(\?|$)/.test(req.url) || req.url.startsWith('/assets/'))
      reply.header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message, ...(err.extra || {}) } });
    }
    if (err.validation) {
      const what = req.url.startsWith('/api/admin/wigs') ? 'wig details' : req.url.startsWith('/api/admin') ? 'details' : 'booking details';
      return reply.code(400).send({ error: { code: 'VALIDATION', message: `Some ${what} are missing or invalid.`, detail: err.message } });
    }
    if (err.statusCode === 429) return reply.code(429).send({ error: { code: 'RATE_LIMITED', message: 'Too many requests. Please wait a few minutes and try again.' } });
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') return reply.code(413).send({ error: { code: 'TOO_LARGE', message: 'That upload is too large.' } });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: { code: 'BAD_REQUEST', message: err.message } });
    req.log.error({ err }, 'unhandled error');
    reply.code(500).send({ error: { code: 'SERVER_ERROR', message: 'Something went wrong on our side. Please try again, or message us on WhatsApp.' } });
  });

  const readLimit = { rateLimit: { max: cfg.rateLimit.readsPerMinute, timeWindow: 60000 } };

  async function serviceOr422(db, ctx, id) {
    const s = ctx.services.get(id);
    if (!s || !s.active) throw new ApiError(422, 'INVALID_SERVICE', 'That service is not available for booking.');
    return s;
  }

  // ---------------- public API ----------------
  app.get('/api/health', async () => {
    await pool.query('SELECT 1');
    return { ok: true };
  });

  app.get('/api/availability/month', {
    config: readLimit,
    schema: { querystring: { type: 'object', required: ['serviceId', 'month'], additionalProperties: false, properties: {
      serviceId: { type: 'string', maxLength: 40 }, month: { type: 'string', pattern: '^\\d{4}-(0[1-9]|1[0-2])$' }, people: { type: 'integer', minimum: 1, maximum: 20, default: 1 },
    } } },
  }, async req => {
    const ctx = await av.loadContext(pool);
    const service = await serviceOr422(pool, ctx, req.query.serviceId);
    const days = await av.monthAvailability(pool, ctx, { service, people: Math.min(req.query.people, service.max_people), month: req.query.month, now: now() });
    return { serviceId: service.id, month: req.query.month, days };
  });

  app.get('/api/availability/day', {
    config: readLimit,
    schema: { querystring: { type: 'object', required: ['serviceId', 'date'], additionalProperties: false, properties: {
      serviceId: { type: 'string', maxLength: 40 }, date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, people: { type: 'integer', minimum: 1, maximum: 20, default: 1 },
    } } },
  }, async req => {
    if (!isValidDate(req.query.date)) throw new ApiError(422, 'INVALID_DATE', 'Invalid date.');
    const ctx = await av.loadContext(pool);
    const service = await serviceOr422(pool, ctx, req.query.serviceId);
    const d = await av.dayAvailability(pool, ctx, { service, people: Math.min(req.query.people, service.max_people), date: req.query.date, now: now() });
    return { serviceId: service.id, ...d, afterHoursFee: ctx.settings.after_hours_fee_cents / 100 };
  });

  app.post('/api/bookings', {
    config: { rateLimit: { max: cfg.rateLimit.bookingsPerWindow, timeWindow: cfg.rateLimit.windowMs } },
    schema: {
      headers: { type: 'object', properties: { 'idempotency-key': { type: 'string', minLength: 8, maxLength: 100, pattern: '^[A-Za-z0-9_-]+$' } } },
      body: { type: 'object', required: ['name', 'phone', 'serviceId', 'date', 'startMin', 'agree'], additionalProperties: false, properties: {
        name: { type: 'string', minLength: 1, maxLength: 80 },
        phone: { type: 'string', minLength: 7, maxLength: 25 },
        serviceId: { type: 'string', minLength: 1, maxLength: 40 },
        serviceName: { type: 'string', maxLength: 120 },
        date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        startMin: { type: 'integer', minimum: 0, maximum: 1439 },
        people: { type: 'integer', minimum: 1, maximum: 20, default: 1 },
        extras: { type: 'array', maxItems: 10, uniqueItems: true, items: { type: 'string', maxLength: 30 } },
        notes: { type: 'string', maxLength: 500 },
        wig: { type: 'string', maxLength: 80 },
        agree: { type: 'boolean', const: true },
        website: { type: 'string', maxLength: 200 },   // honeypot: real people never fill this in
      } },
    },
  }, async (req, reply) => {
    if (req.body.website) {   // a bot: answer like a success, store nothing
      req.log.warn('honeypot booking ignored');
      return reply.code(202).send({ booking: null, accepted: true });
    }
    const r = await bookings.createBooking(pool, cfg, req.body, { now: now(), ip: req.ip, idempotencyKey: req.headers['idempotency-key'] });
    if (r.created) kick();
    return reply.code(r.created ? 201 : 200).send({ booking: bookings.publicBooking(r.booking, now()), replayed: !r.created });
  });

  const refPhoneBody = { type: 'object', required: ['reference', 'phone'], additionalProperties: false, properties: {
    reference: { type: 'string', pattern: REF_PATTERN }, phone: { type: 'string', minLength: 7, maxLength: 25 },
  } };

  app.post('/api/bookings/lookup', { config: { rateLimit: { max: 20, timeWindow: 600000 } }, schema: { body: refPhoneBody } }, async req => {
    const phone = bookings.normalizePhone(req.body.phone);
    const r = await pool.query('SELECT * FROM bookings WHERE reference = $1', [req.body.reference]);
    const b = r.rows[0];
    if (!b || !phone || b.customer_phone !== phone) throw new ApiError(404, 'NOT_FOUND', 'We could not find a booking with that reference and phone number.');
    return { booking: bookings.publicBooking(b, now()) };
  });

  app.post('/api/bookings/cancel', { config: { rateLimit: { max: 10, timeWindow: 600000 } }, schema: { body: refPhoneBody } }, async req => {
    const r = await bookings.customerCancel(pool, cfg, req.body.reference, req.body.phone, { now: now() });
    kick();
    return { booking: bookings.publicBooking(r.booking, now()) };
  });

  // ---------------- wig shop (public) ----------------
  // Public catalogue: any site may read it (no personal data), browsers may cache it for a minute
  app.get('/api/wigs', { config: readLimit }, async (req, reply) => {
    reply.header('Access-Control-Allow-Origin', '*').header('Cache-Control', 'public, max-age=60');
    return { wigs: await wigs.list(pool) };
  });
  // A photo never changes once uploaded (a new upload gets a new address), so it can be cached for good
  app.get('/api/wigs/photos/:photoId', {
    config: { rateLimit: { max: 600, timeWindow: 60000 } },
    schema: { params: { type: 'object', properties: { photoId: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    const p = await wigs.photo(pool, req.params.photoId);
    return reply.type(p.mime)
      .header('Cache-Control', 'public, max-age=31536000, immutable')
      .header('Cross-Origin-Resource-Policy', 'cross-origin')
      .header('Access-Control-Allow-Origin', '*')
      .send(p.data);
  });

  // ---------------- WhatsApp webhook ----------------
  app.get('/webhooks/whatsapp', async (req, reply) => {
    const q = req.query || {};
    if (q['hub.mode'] === 'subscribe' && cfg.whatsapp.verifyToken && q['hub.verify_token'] && sameSecret(q['hub.verify_token'], cfg.whatsapp.verifyToken))
      return reply.type('text/plain').send(String(q['hub.challenge'] || ''));
    return reply.code(403).send('forbidden');
  });

  app.post('/webhooks/whatsapp', { config: { rateLimit: { max: 600, timeWindow: 60000 } } }, async (req, reply) => {
    const secret = cfg.whatsapp.appSecret;
    if (secret || cfg.production) {
      if (!verifySignature(req.rawBody, req.headers['x-hub-signature-256'], secret)) {
        req.log.warn('rejected WhatsApp webhook with a bad signature');
        return reply.code(401).send({ error: { code: 'BAD_SIGNATURE' } });
      }
    }
    await handleWebhook(pool, cfg, req.body || {}, { logger: req.log });
    return reply.send({ ok: true });
  });

  // ---------------- admin API (owner only) ----------------
  app.register(async admin => {
    admin.addHook('onRequest', async req => {
      const h = req.headers.authorization || '';
      const token = h.startsWith('Bearer ') ? h.slice(7) : '';
      if (!cfg.adminToken || !token || !sameSecret(token, cfg.adminToken)) throw new ApiError(401, 'UNAUTHORIZED', 'Admin token missing or wrong.');
    });
    const adminLimit = { rateLimit: { max: 120, timeWindow: 60000 } };

    admin.get('/bookings', { config: adminLimit, schema: { querystring: { type: 'object', additionalProperties: false, properties: {
      status: { type: 'string', enum: STATUSES }, from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
      limit: { type: 'integer', minimum: 1, maximum: 500, default: 200 },
    } } } }, async req => {
      const { status, from, to, limit } = req.query;
      const r = await pool.query(
        `SELECT reference, status, customer_name, customer_phone, service_name, people, extras, after_hours, notes, wig,
                local_date, local_start_min, starts_at, ends_at, cancel_by, total_cents, total_is_from, deposit_cents, created_at, status_changed_at
           FROM bookings
          WHERE ($1::booking_status IS NULL OR status = $1) AND ($2::date IS NULL OR local_date >= $2) AND ($3::date IS NULL OR local_date <= $3)
          ORDER BY starts_at LIMIT $4`, [status || null, from || null, to || null, limit]);
      return { bookings: r.rows };
    });

    admin.get('/bookings/:reference', { config: adminLimit, schema: { params: { type: 'object', properties: { reference: { type: 'string', pattern: REF_PATTERN } } } } }, async req => {
      const r = await pool.query('SELECT * FROM bookings WHERE reference = $1', [req.params.reference]);
      if (!r.rows[0]) throw new ApiError(404, 'NOT_FOUND', 'Booking not found.');
      const b = r.rows[0];
      const [ev, nt] = await Promise.all([
        pool.query('SELECT from_status, to_status, actor, note, created_at FROM booking_events WHERE booking_id = $1 ORDER BY id', [b.id]),
        pool.query('SELECT id, kind, status, attempts, last_error, delivery_status, created_at, sent_at FROM notifications WHERE booking_id = $1 ORDER BY id', [b.id]),
      ]);
      delete b.idempotency_key; delete b.request_hash; delete b.source_ip_hash;
      return { booking: b, events: ev.rows, notifications: nt.rows };
    });

    admin.post('/bookings/:reference/status', { config: adminLimit, schema: {
      params: { type: 'object', properties: { reference: { type: 'string', pattern: REF_PATTERN } } },
      body: { type: 'object', required: ['status'], additionalProperties: false, properties: {
        status: { type: 'string', enum: ['cancelled', 'completed'] },
        note: { type: 'string', maxLength: 300 }, customerMessage: { type: 'string', maxLength: 300 },
      } },
    } }, async req => {
      const r = await bookings.transition(pool, cfg, req.params.reference, req.body.status, {
        actor: 'owner:admin', note: req.body.note, now: now(), customerReason: req.body.customerMessage,
      });
      kick();
      return { changed: r.changed, booking: bookings.publicBooking(r.booking, now()) };
    });

    const SETTINGS_FIELDS = {
      timezone: { type: 'string', maxLength: 60 }, slot_interval_min: { type: 'integer' }, last_start_before_close_min: { type: 'integer' },
      min_notice_min: { type: 'integer' }, max_days_ahead: { type: 'integer' }, buffer_min: { type: 'integer' }, slot_capacity: { type: 'integer' },
      max_bookings_per_day: { type: ['integer', 'null'] }, max_upcoming_per_phone: { type: 'integer' },
      cancel_cutoff_hours: { type: 'integer' }, class_cancel_cutoff_hours: { type: 'integer' },
      after_hours_enabled: { type: 'boolean' }, after_hours_start_min: { type: 'integer' }, after_hours_end_min: { type: 'integer' },
      after_hours_notice_min: { type: 'integer' }, after_hours_fee_cents: { type: 'integer' }, deposit_cents: { type: 'integer' },
      payment_instructions: { type: 'string', minLength: 5, maxLength: 600 }, retention_days: { type: 'integer' },
    };
    admin.get('/settings', { config: adminLimit }, async () => (await pool.query('SELECT * FROM settings WHERE id = 1')).rows[0]);
    admin.patch('/settings', { config: adminLimit, schema: { body: { type: 'object', minProperties: 1, additionalProperties: false, properties: SETTINGS_FIELDS } } }, async req => {
      if (req.body.timezone) {
        try { new Intl.DateTimeFormat('en-US', { timeZone: req.body.timezone }); } catch (_) { throw new ApiError(422, 'INVALID_TIMEZONE', 'Unknown time zone.'); }
      }
      const keys = Object.keys(req.body);
      if (!keys.length) throw new ApiError(422, 'NOTHING_TO_UPDATE', 'No known settings in the request.');
      const sets = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');   // keys are whitelisted by the schema above
      try {
        const r = await pool.query(`UPDATE settings SET ${sets}, updated_at = now() WHERE id = 1 RETURNING *`, keys.map(k => req.body[k]));
        return r.rows[0];
      } catch (e) {
        if (e.code === '23514') throw new ApiError(422, 'INVALID_SETTING', 'One of the values is out of range.');
        throw e;
      }
    });

    admin.get('/hours', { config: adminLimit }, async () => ({ hours: (await pool.query('SELECT * FROM working_hours ORDER BY weekday')).rows }));
    admin.put('/hours', { config: adminLimit, schema: { body: { type: 'object', required: ['hours'], additionalProperties: false, properties: {
      hours: { type: 'array', minItems: 7, maxItems: 7, items: { type: 'object', required: ['weekday', 'is_open', 'open_min', 'close_min'], additionalProperties: false, properties: {
        weekday: { type: 'integer', minimum: 0, maximum: 6 }, is_open: { type: 'boolean' },
        open_min: { type: 'integer', minimum: 0, maximum: 1439 }, close_min: { type: 'integer', minimum: 1, maximum: 1440 },
      } } },
    } } } }, async req => {
      const days = new Set(req.body.hours.map(h => h.weekday));
      if (days.size !== 7) throw new ApiError(422, 'INVALID_HOURS', 'Send exactly one entry for each weekday 0-6.');
      for (const h of req.body.hours) if (h.close_min <= h.open_min) throw new ApiError(422, 'INVALID_HOURS', 'Closing time must be after opening time.');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const h of req.body.hours)
          await client.query('UPDATE working_hours SET is_open = $2, open_min = $3, close_min = $4 WHERE weekday = $1', [h.weekday, h.is_open, h.open_min, h.close_min]);
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
      return { hours: (await pool.query('SELECT * FROM working_hours ORDER BY weekday')).rows };
    });

    admin.get('/blocks', { config: adminLimit }, async () => ({
      blocks: (await pool.query("SELECT * FROM blocked_periods WHERE ends_at > now() - interval '1 day' ORDER BY starts_at")).rows,
    }));
    // Local times in the business time zone: { date, endDate?, startMin?, endMin?, reason }. Without times it blocks whole days.
    admin.post('/blocks', { config: adminLimit, schema: { body: { type: 'object', required: ['date'], additionalProperties: false, properties: {
      date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, endDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
      startMin: { type: 'integer', minimum: 0, maximum: 1440 }, endMin: { type: 'integer', minimum: 0, maximum: 1440 },
      reason: { type: 'string', maxLength: 200 },
    } } } }, async (req, reply) => {
      const b = req.body, tz = (await pool.query('SELECT timezone FROM settings WHERE id = 1')).rows[0].timezone;
      const endDate = b.endDate || b.date;
      if (!isValidDate(b.date) || !isValidDate(endDate) || endDate < b.date) throw new ApiError(422, 'INVALID_DATE', 'Invalid dates.');
      const start = zonedToUtc(b.date, b.startMin ?? 0, tz);
      const end = zonedToUtc(endDate, b.endMin ?? 1440, tz);
      if (end <= start) throw new ApiError(422, 'INVALID_TIME', 'The end must be after the start.');
      const r = await pool.query('INSERT INTO blocked_periods (starts_at, ends_at, reason) VALUES ($1, $2, $3) RETURNING *', [start, end, b.reason || null]);
      const clash = await pool.query(
        "SELECT reference, status, local_date, local_start_min FROM bookings WHERE status = 'confirmed' AND starts_at < $2 AND ends_at > $1 ORDER BY starts_at", [start, end]);
      return reply.code(201).send({ block: r.rows[0], existingBookingsInside: clash.rows });
    });
    admin.delete('/blocks/:id', { config: adminLimit, schema: { params: { type: 'object', properties: { id: { type: 'integer' } } } } }, async req => {
      const r = await pool.query('DELETE FROM blocked_periods WHERE id = $1', [req.params.id]);
      if (!r.rowCount) throw new ApiError(404, 'NOT_FOUND', 'Block not found.');
      return { deleted: true };
    });

    admin.get('/services', { config: adminLimit }, async () => ({
      services: (await pool.query('SELECT * FROM services ORDER BY sort_order, id')).rows,
      extras: (await pool.query('SELECT * FROM extras ORDER BY id')).rows,
    }));
    admin.patch('/services/:id', { config: adminLimit, schema: {
      params: { type: 'object', properties: { id: { type: 'string', maxLength: 40 } } },
      body: { type: 'object', minProperties: 1, additionalProperties: false, properties: {
        name: { type: 'string', minLength: 1, maxLength: 120 }, price_cents: { type: 'integer', minimum: 0 }, duration_min: { type: 'integer', minimum: 5, maximum: 720 },
        lead_days: { type: 'integer', minimum: 0, maximum: 60 }, max_people: { type: 'integer', minimum: 1, maximum: 20 }, active: { type: 'boolean' },
      } },
    } }, async req => {
      const keys = Object.keys(req.body);
      if (!keys.length) throw new ApiError(422, 'NOTHING_TO_UPDATE', 'No known fields in the request.');
      const r = await pool.query(`UPDATE services SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`, [req.params.id, ...keys.map(k => req.body[k])]);
      if (!r.rows[0]) throw new ApiError(404, 'NOT_FOUND', 'Service not found.');
      return r.rows[0];
    });

    admin.get('/notifications', { config: adminLimit, schema: { querystring: { type: 'object', additionalProperties: false, properties: {
      status: { type: 'string', enum: ['queued', 'sending', 'sent', 'failed'] },
    } } } }, async req => ({
      notifications: (await pool.query(
        `SELECT n.id, n.kind, n.status, n.attempts, n.last_error, n.delivery_status, n.created_at, n.sent_at, b.reference
           FROM notifications n LEFT JOIN bookings b ON b.id = n.booking_id
          WHERE ($1::text IS NULL OR n.status = $1) ORDER BY n.id DESC LIMIT 200`, [req.query.status || null])).rows,
    }));
    admin.post('/notifications/:id/retry', { config: adminLimit, schema: { params: { type: 'object', properties: { id: { type: 'integer' } } } } }, async req => {
      const r = await pool.query(
        "UPDATE notifications SET status = 'queued', next_attempt_at = now(), attempts = 0, last_error = NULL WHERE id = $1 AND status = 'failed' RETURNING id", [req.params.id]);
      if (!r.rowCount) throw new ApiError(409, 'NOT_RETRIABLE', 'Only failed notifications can be retried.');
      kick();
      return { queued: true };
    });

    // ---- wig shop ----
    const wigId = { type: 'object', properties: { id: { type: 'string', pattern: '^[a-z0-9]+(-[a-z0-9]+)*$', maxLength: 60 } } };
    admin.get('/wigs', { config: adminLimit }, async () => ({ wigs: await wigs.list(pool, { includeHidden: true }) }));
    admin.post('/wigs', { config: adminLimit, schema: { body: { type: 'object', additionalProperties: false, required: ['name', 'price_cents'], properties: wigs.wigFields } } },
      async (req, reply) => reply.code(201).send(await wigs.create(pool, req.body)));
    admin.put('/wigs/order', { config: adminLimit, schema: { body: { type: 'object', required: ['ids'], additionalProperties: false, properties: { ids: { type: 'array', maxItems: 500, items: { type: 'string', maxLength: 60 } } } } } },
      async req => { await wigs.reorderWigs(pool, req.body.ids); return { ok: true }; });
    admin.get('/wigs/:id', { config: adminLimit, schema: { params: wigId } }, async req => wigs.getOne(pool, req.params.id));
    admin.patch('/wigs/:id', { config: adminLimit, schema: { params: wigId, body: { type: 'object', additionalProperties: false, properties: wigs.wigFields } } },
      async req => wigs.update(pool, req.params.id, req.body || {}));
    admin.delete('/wigs/:id', { config: adminLimit, schema: { params: wigId } }, async req => { await wigs.remove(pool, req.params.id); return { deleted: true }; });
    admin.post('/wigs/:id/photos', { config: { rateLimit: { max: 60, timeWindow: 60000 } }, bodyLimit: wigs.MAX_PHOTO_BYTES, schema: { params: wigId } }, async (req, reply) => {
      if (!/^image\/(jpeg|png|webp)$/.test(String(req.headers['content-type'] || '').split(';')[0].trim()))
        throw new ApiError(415, 'NOT_AN_IMAGE', 'Please upload a JPG, PNG or WebP photo.');
      return reply.code(201).send(await tx(pool, c => wigs.addPhoto(c, req.params.id, req.body)));
    });
    admin.put('/wigs/:id/photos', { config: adminLimit, schema: { params: wigId, body: { type: 'object', required: ['ids'], additionalProperties: false, properties: { ids: { type: 'array', maxItems: wigs.MAX_PHOTOS, items: { type: 'string', format: 'uuid' } } } } } },
      async req => { await wigs.reorderPhotos(pool, req.params.id, req.body.ids); return wigs.getOne(pool, req.params.id); });
    admin.delete('/wigs/:id/photos/:photoId', { config: adminLimit, schema: { params: { type: 'object', properties: { id: wigId.properties.id, photoId: { type: 'string', format: 'uuid' } } } } },
      async req => { await wigs.removePhoto(pool, req.params.id, req.params.photoId); return wigs.getOne(pool, req.params.id); });
  }, { prefix: '/api/admin' });

  // Owner's admin page (static; it calls the admin API with the token the owner types in)
  app.get('/admin', async (req, reply) => reply.sendFile('admin.html'));
  // Customer's "manage my booking" page, linked from the WhatsApp confirmation
  app.get('/booking', async (req, reply) => reply.sendFile('booking.html'));

  return app;
}

module.exports = { buildApp };
