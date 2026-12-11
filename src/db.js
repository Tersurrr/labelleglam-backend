'use strict';
const { Pool, types } = require('pg');

// DATE columns come back as 'YYYY-MM-DD' strings, never shifted by the server's time zone
types.setTypeParser(1082, v => v);

function createPool(cfg, logger = console) {
  const pool = new Pool({
    connectionString: cfg.databaseUrl,
    ssl: cfg.databaseSsl ? { rejectUnauthorized: true } : false,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });
  // An idle connection dropped by the database (restart, failover) must not crash the process
  pool.on('error', e => logger.error && logger.error('postgres pool error: ' + e.message));
  return pool;
}

// Run fn inside a transaction; rolls back on any error
async function tx(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* connection already broken */ }
    throw e;
  } finally {
    client.release();
  }
}

// One lock for every write that can take a slot. A salon gets a handful of bookings an hour,
// so serialising them costs nothing and makes double booking impossible, including bookings
// that cross midnight and any capacity or daily limit.
const BOOKING_LOCK_KEY = 727001;
async function lockBookings(client) {
  await client.query('SELECT pg_advisory_xact_lock($1)', [BOOKING_LOCK_KEY]);
}

module.exports = { createPool, tx, lockBookings };
