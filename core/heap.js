// Min-heap keyed by `dueAt` (unix seconds) holding job keys. A key appears at most once; re-pushing a
// key updates its position (lazy deletion with a generation counter).
export class MinHeap {
  constructor() {
    this.a = [];
    this.gen = new Map();
  }

  get size() {
    return this.gen.size;
  }

  push(key, dueAt) {
    const g = (this.gen.get(key)?.g ?? 0) + 1;
    this.gen.set(key, { g, dueAt });
    this.a.push({ key, dueAt, g });
    this.#up(this.a.length - 1);
  }

  remove(key) {
    this.gen.delete(key);
  }

  has(key) {
    return this.gen.has(key);
  }

  dueAt(key) {
    return this.gen.get(key)?.dueAt;
  }

  #live(n) {
    const cur = this.gen.get(n.key);
    return cur !== undefined && cur.g === n.g;
  }

  peek() {
    while (this.a.length && !this.#live(this.a[0])) this.#pop();
    return this.a[0];
  }

  /** Removes and returns every key due at or before `now`. */
  popDue(now) {
    const out = [];
    for (let top = this.peek(); top && top.dueAt <= now; top = this.peek()) {
      this.#pop();
      this.gen.delete(top.key);
      out.push(top.key);
    }
    return out;
  }

  #pop() {
    const last = this.a.pop();
    if (this.a.length) {
      this.a[0] = last;
      this.#down(0);
    }
  }

  #up(i) {
    const a = this.a;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].dueAt <= a[i].dueAt) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }

  #down(i) {
    const a = this.a;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < a.length && a[l].dueAt < a[m].dueAt) m = l;
      if (r < a.length && a[r].dueAt < a[m].dueAt) m = r;
      if (m === i) return;
      [a[m], a[i]] = [a[i], a[m]];
      i = m;
    }
  }
}

/** Bounded concurrency with a bounded queue. `run` rejects with `rate limited` when the queue is full. */
export class Semaphore {
  constructor(capacity, queueLimit = Infinity) {
    this.capacity = capacity;
    this.queueLimit = queueLimit;
    this.active = 0;
    this.waiters = [];
  }

  async run(fn) {
    if (this.active >= this.capacity) {
      if (this.waiters.length >= this.queueLimit) throw new Error("rate limited");
      await new Promise((resolve) => this.waiters.push(resolve));
    } else {
      this.active++;
    }
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    }
  }
}
