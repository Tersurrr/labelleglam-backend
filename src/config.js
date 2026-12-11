'use strict';
// All configuration comes from environment variables. Nothing secret is ever sent to the browser.

function bool(v, def) {
  if (v === undefined || v === '') return def;
  return /^(1|true|yes|on)$/i.test(v);
}
function int(v, def) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}
// TRUST_PROXY: how many proxies sit in front of the app. Only those hops are trusted when reading
// the visitor's IP from X-Forwarded-For, so a visitor cannot fake their address (which would let
// them dodge the rate limits). Render, Railway, Fly and Heroku put exactly one proxy in front: 1.
// Also accepts false/0 (app is reached directly) or a comma separated list of proxy IPs/CIDRs.
function trustProxy(v) {
  if (v === undefined || v === '') return 1;
  const s = String(v).trim();
  if (/^\d+$/.test(s)) return parseInt(s, 10) || false;
  if (/^(false|no|off)$/i.test(s)) return false;
  if (/^(true|yes|on)$/i.test(s)) return true;   // trusts every hop: refused in production by checkConfig
  return s.split(',').map(x => x.trim()).filter(Boolean);
}
function digits(v) {
  return (v || '').replace(/\D/g, '');
}

function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const cfg = {
    production,
    port: int(env.PORT, 3000),
    host: env.HOST || '0.0.0.0',
    databaseUrl: env.DATABASE_URL || '',
    databaseSsl: bool(env.DATABASE_SSL, production),
    allowedOrigins: (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
    adminToken: env.ADMIN_TOKEN || '',
    ipHashSalt: env.IP_HASH_SALT || '',
    trustProxy: trustProxy(env.TRUST_PROXY),
    runWorkers: bool(env.RUN_WORKERS, true),
    // The backend's own public address; used for the customer's "manage my booking" link
    publicBaseUrl: (env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
    whatsapp: {
      provider: env.WHATSAPP_PROVIDER || (production ? 'meta' : 'log'),   // meta | log
      apiVersion: env.WHATSAPP_API_VERSION || 'v26.0',
      apiBase: env.WHATSAPP_API_BASE || 'https://graph.facebook.com',
      phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || '',
      accessToken: env.WHATSAPP_ACCESS_TOKEN || '',
      appSecret: env.META_APP_SECRET || '',
      verifyToken: env.WHATSAPP_VERIFY_TOKEN || '',
      ownerNumber: digits(env.OWNER_WHATSAPP_NUMBER),
      templateLang: env.WA_TEMPLATE_LANG || 'en_US',
      templates: {
        ownerNewBooking: env.WA_TEMPLATE_OWNER_NEW_BOOKING || '',
        ownerCancelled: env.WA_TEMPLATE_OWNER_CANCELLED || '',
        customerConfirmed: env.WA_TEMPLATE_CUSTOMER_CONFIRMED || '',
        customerCancelled: env.WA_TEMPLATE_CUSTOMER_CANCELLED || '',
      },
      timeoutMs: int(env.WHATSAPP_TIMEOUT_MS, 10000),
    },
    notify: {
      maxAttempts: int(env.NOTIFY_MAX_ATTEMPTS, 8),
      pollMs: int(env.NOTIFY_POLL_MS, 5000),
    },
    rateLimit: {
      bookingsPerWindow: int(env.RATE_LIMIT_BOOKINGS, 5),
      windowMs: int(env.RATE_LIMIT_WINDOW_MS, 10 * 60 * 1000),
      readsPerMinute: int(env.RATE_LIMIT_READS, 120),
    },
  };
  return cfg;
}

// Fail fast on a production start with missing or weak secrets
function checkConfig(cfg) {
  const problems = [];
  const warnings = [];
  if (!cfg.databaseUrl) problems.push('DATABASE_URL is required');
  if (cfg.adminToken.length < 32) problems.push('ADMIN_TOKEN must be at least 32 characters');
  if (cfg.production) {
    if (!cfg.allowedOrigins.length) problems.push('ALLOWED_ORIGINS is required in production (your website address)');
    if (!cfg.ipHashSalt) problems.push('IP_HASH_SALT is required in production');
    if (cfg.trustProxy === true) problems.push('TRUST_PROXY=true trusts every hop, so visitors could fake their IP: set the number of proxies in front of the app (1 on Render)');
    if (!/^https:\/\//.test(cfg.publicBaseUrl)) problems.push('PUBLIC_BASE_URL is required in production (this backend\'s https address)');
    const w = cfg.whatsapp;
    if (w.provider === 'meta') {
      for (const [k, v] of Object.entries({
        WHATSAPP_PHONE_NUMBER_ID: w.phoneNumberId, WHATSAPP_ACCESS_TOKEN: w.accessToken,
        META_APP_SECRET: w.appSecret, WHATSAPP_VERIFY_TOKEN: w.verifyToken, OWNER_WHATSAPP_NUMBER: w.ownerNumber,
      })) if (!v) problems.push(k + ' is required when WHATSAPP_PROVIDER=meta');
      const t = w.templates;
      for (const [k, v] of Object.entries({
        WA_TEMPLATE_OWNER_NEW_BOOKING: t.ownerNewBooking, WA_TEMPLATE_OWNER_CANCELLED: t.ownerCancelled,
        WA_TEMPLATE_CUSTOMER_CONFIRMED: t.customerConfirmed, WA_TEMPLATE_CUSTOMER_CANCELLED: t.customerCancelled,
      })) if (!v) warnings.push(k + ' is not set: WhatsApp only delivers this message to someone who messaged the business number in the last 24h');
    }
  }
  return { problems, warnings };
}

module.exports = { loadConfig, checkConfig, trustProxy };
