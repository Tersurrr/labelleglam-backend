'use strict';
// Applies migrations/*.sql in name order, each once, each in its own transaction.
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { loadConfig } = require('../src/config');

async function migrate(pool, log = console.log) {
  await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const dir = path.join(__dirname, '..', 'migrations');
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
  const done = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map(r => r.name));
  for (const f of files) {
    if (done.has(f)) continue;
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(sql);
      await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
      await c.query('COMMIT');
      log('applied ' + f);
    } catch (e) {
      await c.query('ROLLBACK');
      throw new Error(`migration ${f} failed: ${e.message}`);
    } finally { c.release(); }
  }
}

if (require.main === module) {
  const cfg = loadConfig();
  if (!cfg.databaseUrl) { console.error('DATABASE_URL is required'); process.exit(1); }
  const pool = new Pool({ connectionString: cfg.databaseUrl, ssl: cfg.databaseSsl ? { rejectUnauthorized: true } : false });
  migrate(pool).then(() => { console.log('migrations up to date'); return pool.end(); })
    .catch(e => { console.error(e.message); process.exit(1); });
}
module.exports = { migrate };
