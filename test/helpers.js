'use strict';
// Each test file gets its own fresh database, migrated from scratch.
// Set TEST_DATABASE_URL to a server where the user may CREATE DATABASE (default: local socket).
const crypto = require('crypto');
const { Pool } = require('pg');
const { loadConfig } = require('../src/config');
const { createPool } = require('../src/db');
const { buildApp } = require('../src/app');
const { migrate } = require('../scripts/migrate');

const BASE = process.env.TEST_DATABASE_URL || 'postgresql://postgres@/postgres?host=/var/lib/postgresql/lgtest';

// Thursday 10 December 2026, 9:00 AM in Lanham (EST)
const NOW = new Date('2026-12-10T14:00:00Z');

const ENV = {
  NODE_ENV: 'test',
  ADMIN_TOKEN: 'test-admin-token-0123456789-abcdefghij',
  IP_HASH_SALT: 'test-salt',
  WHATSAPP_PROVIDER: 'log',
  META_APP_SECRET: 'test-app-secret',
  WHATSAPP_VERIFY_TOKEN: 'test-verify-token',
  OWNER_WHATSAPP_NUMBER: '+1 (240) 479-8379',
  PUBLIC_BASE_URL: 'https://api.labelleglam.test',
  WA_TEMPLATE_OWNER_NEW_BOOKING: 'new_booking_owner',
  WA_TEMPLATE_OWNER_CANCELLED: 'booking_cancelled_owner',
  WA_TEMPLATE_CUSTOMER_CONFIRMED: 'booking_confirmed',
  WA_TEMPLATE_CUSTOMER_CANCELLED: 'booking_cancelled',
  RATE_LIMIT_BOOKINGS: '1000',
};

async function setup(envOverrides = {}) {
  const name = 'lg_test_' + crypto.randomBytes(5).toString('hex');
  const admin = new Pool({ connectionString: BASE });
  await admin.query(`CREATE DATABASE ${name}`);
  const [head, query] = BASE.split('?');
  const dbUrl = head.replace(/\/[^/]*$/, '/' + name) + (query ? '?' + query : '');

  const cfg = loadConfig({ ...ENV, DATABASE_URL: dbUrl, ...envOverrides });
  const pool = createPool(cfg, { error() {} });
  await migrate(pool, () => {});
  const clock = { now: new Date(NOW) };
  let kicks = 0;
  const app = await buildApp({ cfg, pool, now: () => clock.now, kick: () => { kicks += 1; }, logger: false });
  await app.ready();

  return {
    cfg, pool, app, clock,
    kicks: () => kicks,
    async close() {
      await app.close();
      await pool.end();
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}

let keyN = 0;
function booking(over = {}) {
  return {
    name: 'Ada Customer', phone: '(301) 555-0142', serviceId: 'makeup-2', serviceName: 'Nude Makeup',
    date: '2026-12-18', startMin: 600, people: 1, extras: [], notes: '', agree: true, ...over,
  };
}
async function book(app, over = {}, key = 'key-' + Date.now() + '-' + (++keyN)) {
  return app.inject({ method: 'POST', url: '/api/bookings', headers: { 'idempotency-key': key }, payload: booking(over) });
}

function sign(body, secret = ENV.META_APP_SECRET) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}
async function webhook(app, value, { secret } = {}) {
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value }] }] });
  return app.inject({ method: 'POST', url: '/webhooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body, secret) }, payload: body });
}
const auth = { authorization: 'Bearer ' + ENV.ADMIN_TOKEN };

module.exports = { setup, booking, book, sign, webhook, auth, NOW, ENV };
