'use strict';
// WhatsApp Business Platform (Meta Cloud API) client and message builders.
// Docs: https://developers.facebook.com/docs/whatsapp/cloud-api/reference/messages

class WhatsAppError extends Error {
  constructor(message, { retriable, status, code } = {}) {
    super(message);
    this.retriable = !!retriable;
    this.status = status;
    this.code = code;
  }
}

// Meta error codes worth retrying: rate limits and temporary outages
const RETRIABLE_CODES = new Set([1, 2, 4, 17, 341, 80007, 130429, 131000, 131016, 131048, 131056, 133004]);

function maskPhone(p) {
  const d = String(p || '').replace(/\D/g, '');
  return d.length > 4 ? '…' + d.slice(-4) : '…';
}

// Template variables may not contain new lines, tabs or 4+ spaces in a row, and may not be empty
function param(v, max = 900) {
  let s = String(v == null ? '' : v).replace(/\s*[\r\n]+\s*/g, ' · ').replace(/\t/g, ' ').replace(/ {2,}/g, ' ').trim();
  if (s.length > max) s = s.slice(0, max - 1) + '…';
  return s || '-';
}

// buttons: values for the template's buttons, in order.
//   { url: 'LG-7K3QX9' }  dynamic URL button: the value replaces {{1}} at the end of the URL saved in the template
//   { payload: 'x' }      quick reply button
function template(name, lang, bodyParams, buttons = []) {
  const components = [{ type: 'body', parameters: bodyParams.map(t => ({ type: 'text', text: param(t) })) }];
  buttons.forEach((b, i) => components.push(b.url != null
    ? { type: 'button', sub_type: 'url', index: String(i), parameters: [{ type: 'text', text: param(b.url, 2000) }] }
    : { type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload: b.payload }] }));
  return { type: 'template', template: { name, language: { code: lang }, components } };
}

function text(body) {
  return { type: 'text', text: { body: String(body).slice(0, 4096), preview_url: false } };
}

// Free-form reply buttons: only deliverable inside the 24h customer service window
function buttons(body, list) {
  return {
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: String(body).slice(0, 1024) },
      action: { buttons: list.map(b => ({ type: 'reply', reply: { id: b.id, title: b.title.slice(0, 20) } })) },
    },
  };
}

function createSender(cfg, { fetchImpl = globalThis.fetch, logger } = {}) {
  const w = cfg.whatsapp;

  if (w.provider === 'log') {
    let n = 0;
    return async function sendLog(to, payload) {
      n += 1;
      logger && logger.info({ to: maskPhone(to), type: payload.type, template: payload.template && payload.template.name }, 'whatsapp (log provider): message not sent');
      return { id: 'log-' + Date.now() + '-' + n };
    };
  }
  if (w.provider !== 'meta') throw new Error('Unknown WHATSAPP_PROVIDER: ' + w.provider);

  const url = `${w.apiBase}/${w.apiVersion}/${w.phoneNumberId}/messages`;
  return async function sendMeta(to, payload) {
    let res, body;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + w.accessToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, ...payload }),
        signal: AbortSignal.timeout(w.timeoutMs),
      });
      body = await res.json().catch(() => ({}));
    } catch (e) {
      throw new WhatsAppError('network error: ' + (e.name === 'TimeoutError' ? 'timeout' : e.message), { retriable: true });
    }
    if (res.ok && body.messages && body.messages[0]) return { id: body.messages[0].id };
    const err = body.error || {};
    const code = err.code;
    const retriable = res.status >= 500 || res.status === 429 || RETRIABLE_CODES.has(code);
    throw new WhatsAppError(`HTTP ${res.status}${code ? ' code ' + code : ''}: ${err.message || 'unexpected response'}`, { retriable, status: res.status, code });
  };
}

module.exports = { WhatsAppError, createSender, template, text, buttons, param, maskPhone };
