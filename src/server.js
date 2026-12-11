'use strict';
const { loadConfig, checkConfig } = require('./config');
const { createPool } = require('./db');
const { buildApp } = require('./app');
const { createSender } = require('./whatsapp');
const { startWorker } = require('./notifications');
const { runJobs } = require('./bookings');

async function main() {
  const cfg = loadConfig();
  const { problems, warnings } = checkConfig(cfg);
  if (problems.length) {
    console.error('Cannot start, configuration problems:\n - ' + problems.join('\n - '));
    process.exit(1);
  }
  const pool = createPool(cfg);
  let worker = { kick() {}, stop() {} };
  const app = await buildApp({ cfg, pool, kick: () => worker.kick() });
  warnings.forEach(w => app.log.warn(w));

  let jobsTimer;
  if (cfg.runWorkers) {
    const send = createSender(cfg, { logger: app.log });
    worker = startWorker(pool, send, cfg, app.log);
    worker.kick();
    const jobs = () => runJobs(pool, cfg, { logger: app.log }).catch(e => app.log.error({ err: e.message }, 'housekeeping failed'));
    jobsTimer = setInterval(jobs, 60000);
    jobsTimer.unref();
    jobs();
  }

  const shutdown = async sig => {
    app.log.info({ sig }, 'shutting down');
    clearInterval(jobsTimer);
    worker.stop();
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  await app.listen({ port: cfg.port, host: cfg.host });
}

main().catch(e => { console.error(e); process.exit(1); });
