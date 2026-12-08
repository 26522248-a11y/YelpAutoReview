'use strict';
// Máy trạng thái account/job + Dead-Letter Queue + atomic checkpoint.
// Mọi chuyển trạng thái đi qua đây để không có trạng thái "mồ côi".
const fs = require('fs'), path = require('path'), crypto = require('crypto');

const STATES = ['PENDING', 'RECON_OK', 'ACTION_DONE', 'RETRYABLE_ERROR', 'DEAD_LETTER'];

function nowIso() { return new Date().toISOString(); }

function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + crypto.randomBytes(4).toString('hex');
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, data);
    try { fs.fsyncSync(fd); } catch (e) {}
  } finally { fs.closeSync(fd); }
  try { fs.renameSync(tmp, file); } catch (e) { fs.writeFileSync(file, data); try { fs.unlinkSync(tmp); } catch (x) {} }
}

function appendJsonl(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Bảo vệ dòng rách: nếu byte cuối không phải \n thì chèn trước.
  try {
    const st = fs.statSync(file);
    if (st.size > 0) {
      const fd = fs.openSync(file, 'r');
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, st.size - 1);
      fs.closeSync(fd);
      if (b[0] !== 10) fs.appendFileSync(file, '\n');
    }
  } catch (e) {}
  fs.appendFileSync(file, JSON.stringify(obj) + '\n');
}

function readJsonl(file, limit = 0) {
  try {
    const lines = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
    const use = limit > 0 ? lines.slice(-limit) : lines;
    return use.map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) { return []; }
}

class DLQ {
  constructor(file) { this.file = file; }
  push(row) {
    const rec = { at: nowIso(), ...row };
    appendJsonl(this.file, rec);
    return rec;
  }
  list(limit = 200) { return readJsonl(this.file, limit); }
  size() { try { return readJsonl(this.file).length; } catch (e) { return 0; } }
}

class StateStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'state.json');
    this.journal = path.join(dir, 'state.journal.jsonl');
    this.data = { version: 1, updatedAt: nowIso(), accounts: {}, jobs: {}, counters: {} };
    this.load();
  }
  load() {
    try { this.data = { ...this.data, ...JSON.parse(fs.readFileSync(this.file, 'utf8')) }; } catch (e) {}
    // Replay journal để phục hồi phần ghi sau checkpoint cuối.
    for (const ev of readJsonl(this.journal)) {
      if (!ev || !ev.kind) continue;
      if (ev.kind === 'account') this.data.accounts[ev.id] = { ...(this.data.accounts[ev.id] || {}), ...ev.patch };
      else if (ev.kind === 'job') {
        this.data.jobs[ev.id] = { ...(this.data.jobs[ev.id] || {}), ...ev.patch };
        if (ev.patch.email && ev.patch.alias) { this.data.index = this.data.index || {}; this.data.index[ev.patch.email + '|' + ev.patch.alias] = ev.id; }
      }
      else if (ev.kind === 'counter') this.data.counters[ev.key] = ev.value;
    }
  }
  save() {
    this.data.updatedAt = nowIso();
    atomicWrite(this.file, JSON.stringify(this.data));
  }
  checkpoint() { this.save(); try { fs.writeFileSync(this.journal, ''); } catch (e) {} }
  account(id) { return this.data.accounts[id] || null; }
  setAccount(id, patch) {
    const cur = this.data.accounts[id] || { state: 'PENDING' };
    const next = { ...cur, ...patch, updatedAt: nowIso() };
    if (!STATES.includes(next.state)) throw new Error('bad state ' + next.state);
    this.data.accounts[id] = next;
    appendJsonl(this.journal, { kind: 'account', id, patch, at: nowIso() });
    return next;
  }
  job(id) { return this.data.jobs[id] || null; }
  setJob(id, patch) {
    const cur = this.data.jobs[id] || { state: 'PENDING' };
    const next = { ...cur, ...patch, updatedAt: nowIso() };
    if (!STATES.includes(next.state)) throw new Error('bad state ' + next.state);
    this.data.jobs[id] = next;
    if (next.email && next.alias) { this.data.index = this.data.index || {}; this.data.index[next.email + '|' + next.alias] = id; }
    appendJsonl(this.journal, { kind: 'job', id, patch, at: nowIso() });
    return next;
  }
  bump(key, n = 1) {
    const v = (this.data.counters[key] || 0) + n;
    this.data.counters[key] = v;
    appendJsonl(this.journal, { kind: 'counter', key, value: v, at: nowIso() });
    return v;
  }
  done(email, alias) {
    const id = this.data.index && this.data.index[email + '|' + alias];
    if (id && this.data.jobs[id]) return this.data.jobs[id].state === 'ACTION_DONE';
    return Object.values(this.data.jobs).some(j => j.email === email && j.alias === alias && j.state === 'ACTION_DONE');
  }
}

module.exports = { STATES, StateStore, DLQ, atomicWrite, appendJsonl, readJsonl, nowIso };
