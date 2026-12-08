'use strict';
// Bọc ProxyPool hiện có: thêm chọn theo tầng, ghi nhận lỗi, và trả proxy kèm key.
const fs = require('fs');
const path = require('path');
const { ProxyPool, parseList } = require('../../pipeline/lib/proxies');

class StageProxies {
  constructor(file, stateFile) {
    const text = file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    this.pool = new ProxyPool({ proxies: parseList(text), file: stateFile });
  }
  all() { return this.pool.all(); }
  alive() { return this.pool.alive(); }
  pick(o = {}) {
    const px = this.pool.pick(o);
    if (!px) return null;
    return { ...px, key: px.key || (px.base && px.base.key) };
  }
  report(px, ok, code) { this.pool.report(px, ok, code); }
  stats() { return this.pool.stats(); }
  save() { this.pool.save(); }
}

module.exports = { StageProxies };
