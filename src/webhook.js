'use strict';
const crypto = require('crypto');
const { maskPhone } = require('./whatsapp');

// Meta signs every webhook body with the app secret (X-Hub-Signature-256: sha256=<hex>)
function verifySignature(rawBody, header, secret) {
  if (!secret || !header || !rawBody) return false;
  const m = /^sha256=([a-f0-9]{64})$/i.exec(String(header).trim());
  if (!m) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  const given = Buffer.from(m[1], 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// Bookings are confirmed automatically, so incoming messages need no action here: replies from
// customers stay in the business's WhatsApp inbox. What we use from Meta are delivery reports.
async function handleWebhook(pool, cfg, body, { logger } = {}) {
  const result = { statuses: 0, messages: 0 };
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      const v = change.value || {};
      for (const st of v.statuses || []) {
        result.statuses += 1;
        const err = st.status === 'failed' && st.errors && st.errors[0] ? `${st.errors[0].code}: ${st.errors[0].title}` : null;
        await pool.query(
          `UPDATE notifications SET delivery_status = $2,
                  status = CASE WHEN $2 = 'failed' THEN 'failed' ELSE status END,
                  last_error = COALESCE($3, last_error)
            WHERE provider_message_id = $1`, [st.id, st.status, err]);
        if (err) logger && logger.error({ message: st.id, to: maskPhone(st.recipient_id), err }, 'WhatsApp reported a delivery failure');
      }
      result.messages += (v.messages || []).length;
    }
  }
  return result;
}

module.exports = { verifySignature, handleWebhook };
