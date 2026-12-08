'use strict';
// Hard-capped in-memory buffer. push() drops the oldest item, so a slow reader
// or a stuck outbox can never grow the heap without limit.

class BoundedBuffer {
  constructor(max = 1000) {
    this.max = Math.max(1, Number(max) || 1000);
    this.items = [];
    this.dropped = 0;
  }

  push(item) {
    this.items.push(item);
    while (this.items.length > this.max) {
      this.items.shift();
      this.dropped++;
    }
    return this.items.length;
  }

  drain() {
    const out = this.items;
    this.items = [];
    return out;
  }

  get length() { return this.items.length; }
  snapshot() { return { length: this.items.length, max: this.max, dropped: this.dropped }; }
}

module.exports = { BoundedBuffer };
