'use strict';
// Logger dùng chung với pipeline: JSON lines, rotate, mask secret.
const base = require('../../pipeline/lib/log');

function init(cfg, opts = {}) {
  return base.init({
    level: opts.level || cfg.log.level || 'info',
    dir: cfg.log.dir,
    maxBytes: cfg.log.maxBytes,
    console: opts.console !== false && process.env.LOG_CONSOLE !== '0',
  });
}

module.exports = { init, mask: base.mask, file: base.file, prune: base.prune, debug: base.debug, info: base.info, warn: base.warn, error: base.error };
