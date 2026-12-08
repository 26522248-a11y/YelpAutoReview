'use strict';
// Resource registry. Every socket, child process, timer and interval a command
// creates is registered here so the process can always terminate decisively.

const { spawnSync } = require('child_process');
const { now } = require('./util');

function killTreePid(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return;
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/PID', String(n), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15000 }); } catch (e) {}
    return;
  }
  try { process.kill(-n, 'SIGKILL'); return; } catch (e) {}
  try { process.kill(n, 'SIGKILL'); } catch (e) {}
}

class Cleanup {
  constructor() {
    this.items = [];
    this.disposed = false;
    this.startedAt = now();
  }

  add(label, dispose) {
    if (this.disposed) {
      try { dispose(); } catch (e) {}
      return () => {};
    }
    const item = { label, dispose, disposed: false };
    this.items.push(item);
    return () => this._disposeItem(item);
  }

  _disposeItem(item) {
    if (!item || item.disposed) return;
    item.disposed = true;
    try { item.dispose(); } catch (e) { /* best effort */ }
  }

  timer(id) {
    return this.add('timer', () => clearTimeout(id));
  }

  interval(id) {
    return this.add('interval', () => clearInterval(id));
  }

  child(child) {
    return this.add('child', () => {
      if (!child || child.killed) return;
      killTreePid(child.pid);
    });
  }

  childTree(pid) {
    return this.add('childTree', () => killTreePid(pid));
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (let i = this.items.length - 1; i >= 0; i--) this._disposeItem(this.items[i]);
    this.items = [];
  }

  // Last-resort exit: dispose everything, flush stdout, then exit. Used for
  // hard command timeouts where an in-flight login farm may still be running.
  forceExit(code) {
    this.dispose();
    try { process.stdout.write(''); } catch (e) {}
    setTimeout(() => process.exit(Number(code) || 0), 20);
  }
}

module.exports = { Cleanup, killTreePid };
