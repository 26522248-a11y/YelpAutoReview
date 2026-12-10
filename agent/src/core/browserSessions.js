'use strict';
// Registry for live Chrome handles owned by the recon -> action handoff.
// Entries carry a created-at timestamp so a daemon that pauses or fails to
// claim the matching action cannot keep a browser alive forever. The class is
// deliberately Map-compatible (`get/has/set/delete/size`) so existing tests and
// callers that use a plain Map keep working, while `take/sweep/closeAll` add
// the lifecycle guarantees the worker needs.

const { now } = require('./util');

function closeHandle(handle) {
  if (!handle) return;
  try { if (typeof handle.close === 'function') handle.close(); } catch (e) { /* already gone */ }
  try {
    if (handle.chrome && handle.chrome.pid) process.kill(handle.chrome.pid);
  } catch (e) { /* ignore */ }
}

class BrowserSessions {
  constructor(ttlMs = 120000) {
    this.ttlMs = Math.max(1000, Number(ttlMs) || 120000);
    this.map = new Map();
  }

  set(key, handle) {
    this.map.set(String(key), { handle, createdAt: now() });
    return this;
  }

  get(key) {
    const entry = this.map.get(String(key));
    return entry ? entry.handle : undefined;
  }

  has(key) {
    return this.map.has(String(key));
  }

  delete(key) {
    return this.map.delete(String(key));
  }

  get size() {
    return this.map.size;
  }

  // Remove the entry and return its handle. An expired handle is closed and
  // null is returned so the action engine cannot drive a dead browser.
  take(key, at = now()) {
    const entry = this.map.get(String(key));
    if (!entry) return null;
    this.map.delete(String(key));
    if (at - entry.createdAt > this.ttlMs) {
      closeHandle(entry.handle);
      return null;
    }
    return entry.handle;
  }

  values() {
    return [...this.map.values()].map(e => e.handle)[Symbol.iterator]();
  }

  entries() {
    return [...this.map.entries()][Symbol.iterator]();
  }

  clear() {
    this.map.clear();
  }

  // Close and drop every handle past its TTL. Returns the number closed.
  sweep(at = now()) {
    let closed = 0;
    for (const [key, entry] of [...this.map.entries()]) {
      if (at - entry.createdAt <= this.ttlMs) continue;
      this.map.delete(key);
      closeHandle(entry.handle);
      closed++;
    }
    return closed;
  }

  closeAll() {
    const handles = [...this.map.values()].map(e => e.handle);
    this.map.clear();
    for (const handle of handles) closeHandle(handle);
    return handles.length;
  }
}

module.exports = { BrowserSessions, closeHandle };
