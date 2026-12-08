'use strict';
// Worker-thread entry point for CPU-heavy sanitization. Keeping this off the
// event loop prevents a large drift body from stalling socket timelines.

const { parentPort } = require('worker_threads');
const { sanitizeHtml, shapeOf } = require('./redact');

parentPort.on('message', msg => {
  const { id, task, payload } = msg || {};
  try {
    if (task === 'sanitize') {
      const out = sanitizeHtml(payload.html, payload.opts || {});
      parentPort.postMessage({ id, ok: true, result: out });
      return;
    }
    if (task === 'shape') {
      parentPort.postMessage({ id, ok: true, result: shapeOf(payload.text) });
      return;
    }
    parentPort.postMessage({ id, ok: false, error: `unknown task ${task}` });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: String((e && e.message) || e) });
  }
});
