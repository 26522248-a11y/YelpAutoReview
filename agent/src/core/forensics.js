'use strict';
// Drift forensics. On a parse/schema failure we persist a *sanitized outline*
// of the response, not the raw body. The agent reads latest_drift.json for the
// missing selectors and latest_drift.html for the structural context.

const fs = require('fs');
const path = require('path');
const { now, atomicWrite, truncate } = require('./util');
const { sanitizeHtml, shapeOf, redactText } = require('./redact');

class Forensics {
  constructor(opts = {}) {
    this.dir = opts.dir;
    this.maxBytes = Number(opts.maxBytes || 200000);
    this.maxNodes = Number(opts.maxNodes || 600);
    this.keep = Number(opts.keep || 40);
    this.readOnly = !!opts.readOnly;
    if (!this.dir) throw new Error('forensics dir is required');
    this.log = opts.log || null;
    if (!this.readOnly) fs.mkdirSync(this.dir, { recursive: true });
    this.latestHtml = path.join(this.dir, 'latest_drift.html');
    this.latestMeta = path.join(this.dir, 'latest_drift.json');
    this.index = path.join(this.dir, 'drift-index.jsonl');
  }

  async _outline(body) {
    if (body == null) return { outline: '[no body]', kind: 'none', nodes: 0, truncated: false };
    // Cap the raw string BEFORE any regex/sanitize work: a multi-MB body used to
    // block the event loop for seconds on a drift.
    const RAW_CAP = 2 * 1024 * 1024;
    let text = typeof body === 'string' ? body : JSON.stringify(body);
    let rawTruncated = false;
    if (text.length > RAW_CAP) { text = text.slice(0, RAW_CAP); rawTruncated = true; }
    if (/^\s*</.test(text)) {
      const s = sanitizeHtml(text, { maxNodes: this.maxNodes });
      return { ...s, kind: 'html', rawTruncated };
    }
    const shape = shapeOf(text);
    const lines = [];
    lines.push(`kind: ${shape.kind} bytes=${shape.bytes}`);
    if (shape.top) lines.push(`top: ${shape.top}`);
    if (shape.paths) for (const p of shape.paths.slice(0, 120)) lines.push(`path: ${p}`);
    if (shape.tags) lines.push(`tags: ${shape.tags.map(([k, n]) => `${k}(${n})`).join(' ')}`);
    if (shape.markers) lines.push(`markers: ${shape.markers.join(', ') || '(none)'}`);
    if (shape.head) lines.push(`head: ${shape.head}`);
    return { outline: lines.join('\n'), kind: shape.kind, nodes: shape.paths ? shape.paths.length : 0, truncated: false };
  }

  async saveDrift(opts = {}) {
    const at = new Date().toISOString();
    const stage = opts.stage || 'unknown';
    const missing = Array.isArray(opts.missing) ? opts.missing.slice(0, 40).map(m => truncate(m, 120)) : [];
    const out = await this._outline(opts.body);
    let outline = out.outline;
    if (Buffer.byteLength(outline) > this.maxBytes) {
      outline = outline.slice(0, this.maxBytes) + '\n…[snapshot truncated]';
    }
    const header = [
      '<!doctype html>',
      '<html><head><meta charset="utf-8"><title>agent drift snapshot</title></head><body>',
      `<pre data-agent-stage="${String(stage).replace(/[^a-z0-9_-]/gi, '')}" data-agent-missing="${missing.join('|').replace(/"/g, "'")}">`,
    ].join('\n');
    const html = `${header}\n${outline.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}\n</pre></body></html>\n`;
    atomicWrite(this.latestHtml, html);

    const meta = {
      at,
      code: opts.code || 'SCHEMA_DRIFT',
      stage,
      itemId: opts.itemId || null,
      account: opts.account || null,
      target: opts.target || null,
      missing,
      status: opts.status || null,
      url: redactText(opts.url || '', 200),
      journey: opts.journey || null,
      submitAttempt: opts.submitAttempt || null,
      bodyKind: out.kind,
      nodes: out.nodes,
      truncated: !!out.truncated,
      bytes: Buffer.byteLength(html),
      lines: html.split('\n').length,
      file: this.latestHtml,
      metaFile: this.latestMeta,
      hint: missing.length
        ? `Parser could not find: ${missing.join(', ')}. Read ${path.basename(this.latestHtml)} then patch agent/src/adapters/yelp.js.`
        : `Response shape changed but no field list was provided. Read ${path.basename(this.latestHtml)} and patch the parser.`,
    };
    atomicWrite(this.latestMeta, JSON.stringify(meta, null, 1));

    try {
      fs.appendFileSync(this.index, JSON.stringify({ at, stage, code: meta.code, itemId: meta.itemId, missing }) + '\n');
    } catch (e) { /* index is best effort */ }

    this._prune();
    if (this.log) this.log.warn('drift_snapshot', { file: this.latestHtml, missing, stage });
    return meta;
  }

  latest() {
    try {
      const meta = JSON.parse(fs.readFileSync(this.latestMeta, 'utf8'));
      if (!fs.existsSync(this.latestHtml)) return null;
      return meta;
    } catch (e) {
      return null;
    }
  }

  head(maxLines = 40, maxBytes = 6000) {
    try {
      let text = fs.readFileSync(this.latestHtml, 'utf8');
      if (Buffer.byteLength(text) > maxBytes) text = text.slice(0, maxBytes) + '\n…[head truncated]';
      const lines = text.split('\n');
      return { text: lines.slice(0, maxLines).join('\n'), totalLines: lines.length };
    } catch (e) {
      return null;
    }
  }

  _prune() {
    try {
      const files = fs.readdirSync(this.dir)
        .filter(f => /^drift-\d{4}-\d{2}-\d{2}T.*\.(json|html)$/.test(f))
        .sort();
      for (const f of files.slice(0, Math.max(0, files.length - this.keep))) {
        try { fs.unlinkSync(path.join(this.dir, f)); } catch (e) {}
      }
    } catch (e) { /* ignore */ }
  }

  clear() {
    for (const f of [this.latestHtml, this.latestMeta, this.index]) {
      try { fs.unlinkSync(f); } catch (e) {}
    }
  }

  close() {
  }
}

module.exports = { Forensics };
