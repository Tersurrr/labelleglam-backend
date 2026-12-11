'use strict';
const wa = require('./whatsapp');
const { fmtDate, fmtTime, fmtDuration } = require('./time');
const { toDateStr } = require('./availability');

const money = c => '$' + (c / 100).toFixed(c % 100 ? 2 : 0);
const firstName = n => String(n || '').trim().split(/\s+/)[0] || 'there';

function describe(b) {
  const date = toDateStr(b.local_date);
  const when = fmtDate(date) + ' at ' + fmtTime(b.local_start_min);
  const durMin = Math.round((new Date(b.ends_at) - new Date(b.starts_at)) / 60000);
  const extras = (b.extras || []).map(x => x.name).join(', ');
  const details = [
    fmtDuration(durMin),
    b.people > 1 ? b.people + ' people' : '',
    b.after_hours ? 'early/after-hours' : '',
    extras ? 'Extras: ' + extras : '',
    b.wig ? 'Wig: ' + b.wig : '',
    b.notes ? 'Notes: ' + b.notes : '',
  ].filter(Boolean).join(' · ');
  const total = (b.total_is_from ? 'from ' : '') + money(b.total_cents);
  return { when, details, total };
}

// "Friday, December 18 at 11:00 AM" in the business time zone
function fmtInstant(d, tz) {
  const x = new Date(d);
  return x.toLocaleDateString('en-US', { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric' }) + ' at ' +
    x.toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
}

function manageLink(cfg, b) {
  return (cfg.publicBaseUrl || '') + '/booking?ref=' + b.reference;
}

// Builds the WhatsApp payload for one notification kind. Returns null if it should not be sent.
function build(kind, b, { cfg, settings, extra = {} }) {
  const w = cfg.whatsapp, t = w.templates, lang = w.templateLang;
  const d = describe(b);
  const custTo = (b.customer_phone || '').replace(/\D/g, '');
  const name = firstName(b.customer_name);

  switch (kind) {
    case 'owner_new_booking': {           // for her information: the time is already booked
      if (!w.ownerNumber) return null;
      const params = [b.reference, b.customer_name, b.customer_phone, b.service_name, d.when, d.details, d.total];
      return {
        recipient: w.ownerNumber,
        payload: t.ownerNewBooking
          ? wa.template(t.ownerNewBooking, lang, params)
          : wa.text(`New booking ${b.reference}\n\nCustomer: ${b.customer_name}\nPhone: ${b.customer_phone}\nService: ${b.service_name}\nWhen: ${d.when}\nDetails: ${d.details}\nEstimated total: ${d.total}`),
      };
    }
    case 'owner_cancelled': {             // the customer cancelled
      if (!w.ownerNumber) return null;
      const params = [b.reference, b.customer_name || 'customer', b.service_name, d.when];
      return {
        recipient: w.ownerNumber,
        payload: t.ownerCancelled
          ? wa.template(t.ownerCancelled, lang, params)
          : wa.text(`Booking ${b.reference} was cancelled by the customer (${params[1]}, ${b.service_name}, ${d.when}). The time is open again on the website.`),
      };
    }
    case 'customer_confirmed': {
      const pay = settings.payment_instructions;
      const until = fmtInstant(b.cancel_by, settings.timezone);
      const link = manageLink(cfg, b);
      return {
        recipient: custTo,
        payload: t.customerConfirmed
          // The "Manage booking" link is a URL button in the template (Meta flags links inside the
          // text): the template's button URL ends in /booking?ref={{1}} and we fill in the reference
          ? wa.template(t.customerConfirmed, lang, [name, b.reference, b.service_name, d.when, pay, until], [{ url: b.reference }])
          : wa.text(`Hi ${name}, you're booked! Booking ${b.reference}: ${b.service_name} on ${d.when}.\n\nTo secure your appointment: ${pay}\n\nNeed to cancel? You can cancel online until ${until}: ${link}\nThe deposit is non-refundable. To reschedule, reply to this message.\n\nThank you for booking with Labelleglam.`),
      };
    }
    case 'customer_cancelled': {
      const why = extra.reason || "We're sorry for the change. Reply to this message and we'll help you rebook.";
      return {
        recipient: custTo,
        payload: t.customerCancelled
          ? wa.template(t.customerCancelled, lang, [name, b.reference, b.service_name, d.when, why])
          : wa.text(`Hi ${name}, your booking ${b.reference} for ${b.service_name} on ${d.when} has been cancelled. ${why}`),
      };
    }
    default:
      throw new Error('unknown notification kind ' + kind);
  }
}

async function enqueue(client, kind, booking, opts) {
  const n = build(kind, booking, opts);
  if (!n || !n.recipient) return null;
  const r = await client.query(
    'INSERT INTO notifications (booking_id, kind, recipient, payload) VALUES ($1, $2, $3, $4) RETURNING id',
    [booking ? booking.id : null, kind, n.recipient, n.payload]);
  return r.rows[0].id;
}

function backoffMs(attempt) {
  const base = Math.min(30000 * 2 ** (attempt - 1), 3600000);
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

// Delivers due notifications. Safe to run from several processes: rows are claimed with SKIP LOCKED.
async function processDue(pool, send, cfg, logger) {
  await pool.query(`UPDATE notifications SET status = 'queued', locked_at = NULL
                     WHERE status = 'sending' AND locked_at < now() - interval '2 minutes'`);
  let total = 0;
  for (;;) {
    const { rows } = await pool.query(`
      WITH due AS (
        SELECT id FROM notifications WHERE status = 'queued' AND next_attempt_at <= now()
         ORDER BY id LIMIT 10 FOR UPDATE SKIP LOCKED)
      UPDATE notifications n SET status = 'sending', locked_at = now(), attempts = n.attempts + 1
        FROM due WHERE n.id = due.id RETURNING n.*`);
    if (!rows.length) break;
    for (const n of rows) {
      total += 1;
      try {
        const r = await send(n.recipient, n.payload);
        await pool.query(`UPDATE notifications SET status = 'sent', sent_at = now(), locked_at = NULL,
                          provider_message_id = $2, last_error = NULL WHERE id = $1`, [n.id, r.id]);
      } catch (e) {
        const retry = e.retriable !== false && n.attempts < cfg.notify.maxAttempts;
        await pool.query(`UPDATE notifications SET status = $2, locked_at = NULL, last_error = $3,
                          next_attempt_at = now() + $4::int * interval '1 millisecond' WHERE id = $1`,
        [n.id, retry ? 'queued' : 'failed', String(e.message).slice(0, 500), retry ? backoffMs(n.attempts) : 0]);
        (retry ? logger.warn : logger.error).call(logger,
          { notification: n.id, kind: n.kind, to: wa.maskPhone(n.recipient), attempt: n.attempts, err: e.message },
          retry ? 'WhatsApp send failed, will retry' : 'WhatsApp send failed permanently');
      }
    }
  }
  return total;
}

function startWorker(pool, send, cfg, logger) {
  let running = false, again = false, stopped = false;
  const run = async () => {
    if (stopped) return;
    if (running) { again = true; return; }
    running = true;
    try { do { again = false; await processDue(pool, send, cfg, logger); } while (again && !stopped); }
    catch (e) { logger.error({ err: e.message }, 'notification worker error'); }
    finally { running = false; }
  };
  const timer = setInterval(run, cfg.notify.pollMs);
  timer.unref();
  return { kick: () => setImmediate(run), stop: () => { stopped = true; clearInterval(timer); } };
}

module.exports = { build, enqueue, processDue, startWorker, describe, backoffMs, fmtInstant, manageLink };
