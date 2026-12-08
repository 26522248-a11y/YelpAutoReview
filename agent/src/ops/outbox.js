'use strict';
// Asynchronous outbox drainer. External sync failures only retry this row; they
// never block ACTION_DONE or the main slot pool.

const { sleep, backoffMs, now } = require('../core/util');

class OutboxWorker {
  constructor(opts) {
    this.bridge = opts.bridge;
    this.handler = opts.handler || (async () => {});
    this.log = opts.log || { info() {}, warn() {}, error() {} };
    this.intervalMs = Math.max(200, Number(opts.intervalMs || 5000));
    this.batch = Math.max(1, Math.min(100, Number(opts.batch || 20)));
    this.onFailed = opts.onFailed || null;
    this.stopped = false;
  }

  stop() { this.stopped = true; }

  async drainOnce() {
    const rows = this.bridge.claimOutbox(this.batch);
    for (const row of rows) {
      try {
        await this.handler(row);
        this.bridge.completeOutbox(row.id);
      } catch (e) {
        const attempts = Number(row.attempts || 1);
        const delay = backoffMs(attempts, 5000, 300000);
        this.bridge.failOutbox(row.id, String(e.message || e), now() + delay);
        this.log.warn('outbox_failed', { id: row.id, type: row.type, attempts, error: String(e.message || e).slice(0, 160) });
        if (this.onFailed) {
          try { await this.onFailed(row, e, attempts); } catch (x) { /* alerting must not stop the drainer */ }
        }
      }
    }
    return rows.length;
  }

  async run(signal) {
    while (!this.stopped && !(signal && signal.aborted)) {
      try { await this.drainOnce(); } catch (e) { this.log.warn('outbox_loop_error', { error: String(e.message || e).slice(0, 160) }); }
      await sleep(this.intervalMs, signal).catch(() => {});
    }
    // Final flush on graceful shutdown.
    try { await this.drainOnce(); } catch (e) { /* ignore */ }
  }
}

module.exports = { OutboxWorker };
