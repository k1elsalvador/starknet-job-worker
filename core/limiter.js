// Sliding-window limiter + daily gas budgets (moved from refill-worker/src/limits.js).
//
// Changes from refill-worker (M2, M3):
//  * LRU instead of a fail-closed cap. Keys live in one LRU bucket per prefix (`nostr:`, `submit:`,
//    `job:` ...), each capped at `maxKeys`. A flood of fresh keys evicts only the least recently used
//    key OF ITS OWN PREFIX, so junk Nostr pubkeys can never reset a kiosk's `submit:` window, and a new
//    key is never refused just because the table is full (the old limiter failed closed for everyone).
//  * Gas budgets also per owner and per jobKey (perOwnerDailyGasFri), not only fleet and registry.
//  * Optional persistence in SQLite (Store): budgets always, windows of 10 minutes or more (signer
//    quotas, per-job limits). The 60-s per-pubkey spam floor is not persisted: it is worthless after a
//    restart and would turn a key flood into a disk-write flood.
const DAY_MS = 86_400_000;
const PERSIST_MIN_WINDOW_MS = 600_000;

const prefixOf = (key) => {
  const i = key.indexOf(":");
  return i < 0 ? "" : key.slice(0, i);
};

// "0x0a" and "0xA" are the same owner: per-owner budgets are keyed on canonical hex, so a caller cannot
// sidestep perOwnerDailyGasFri by re-spelling an address.
function ownerKeyed(extra) {
  if (extra.owner === undefined || extra.owner === null) return extra;
  try {
    return { ...extra, owner: "0x" + BigInt(extra.owner).toString(16) };
  } catch {
    return extra;
  }
}

export class Limiter {
  /**
   * @param {{maxKeys?: number, store?: import('./store.js').Store, ns?: string}} [opts]
   */
  constructor({ maxKeys = 20000, store, ns = "default" } = {}) {
    this.maxKeys = maxKeys;
    this.store = store;
    this.ns = ns;
    /** prefix -> Map(key -> {times, last, windowMs}); Map order = recency (oldest first). */
    this.buckets = new Map();
    this.gasDay = { day: 0, spent: 0n };
    this.registryGas = new Map();
    this.ownerGas = new Map();
    this.jobGas = new Map();
    const self = this;
    /** Read-only view over every bucket (size/get/has), kept for the refill tests and diagnostics. */
    this.hits = {
      get size() {
        let n = 0;
        for (const b of self.buckets.values()) n += b.size;
        return n;
      },
      get: (k) => self.buckets.get(prefixOf(k))?.get(k),
      has: (k) => self.buckets.get(prefixOf(k))?.has(k) ?? false,
    };
    if (store) this.#load(Date.now());
  }

  #load(now) {
    for (const [k, e] of this.store.loadHits(this.ns)) {
      if (e.last + e.windowMs <= now) {
        this.store.deleteHit(this.ns, k);
        continue;
      }
      this.#bucket(k).set(k, e);
    }
    const today = Math.floor(now / DAY_MS);
    for (const g of this.store.loadGas(this.ns)) {
      if (g.day !== today) continue;
      this.gasDay.day = today;
      if (g.scope === "fleet") this.gasDay.spent = g.spent;
      else this.#gasMap(g.scope)?.set(g.k, g.spent);
    }
  }

  #bucket(key) {
    const p = prefixOf(key);
    let b = this.buckets.get(p);
    if (!b) {
      b = new Map();
      this.buckets.set(p, b);
    }
    return b;
  }

  #gasMap(scope) {
    return scope === "registry" ? this.registryGas : scope === "owner" ? this.ownerGas : scope === "job" ? this.jobGas : undefined;
  }

  /** Drops keys whose newest hit has left its window. */
  evict(now) {
    for (const b of this.buckets.values()) for (const [k, v] of b) if (v.last + v.windowMs <= now) b.delete(k);
  }

  allow(key, max, windowMs, now = Date.now()) {
    const b = this.#bucket(key);
    let e = b.get(key);
    if (e) b.delete(key); // re-inserted below: most recently used goes last
    else if (b.size >= this.maxKeys) {
      // LRU eviction within this prefix only. Never fail closed.
      const oldest = b.keys().next().value;
      b.delete(oldest);
      if (this.store && windowMs >= PERSIST_MIN_WINDOW_MS) this.store.deleteHit(this.ns, oldest);
    }
    if (!e) e = { times: [], last: 0, windowMs };
    e.times = e.times.filter((t) => now - t < windowMs);
    e.windowMs = windowMs;
    let ok = true;
    if (e.times.length >= max) ok = false;
    else {
      e.times.push(now);
      e.last = now;
    }
    b.set(key, e);
    if (this.store && windowMs >= PERSIST_MIN_WINDOW_MS) this.store.saveHit(this.ns, key, e);
    return ok;
  }

  #rollover(now) {
    const day = Math.floor(now / DAY_MS);
    if (this.gasDay.day !== day) {
      this.gasDay = { day, spent: 0n };
      this.registryGas = new Map();
      this.ownerGas = new Map();
      this.jobGas = new Map();
      this.store?.clearGas(this.ns);
    }
  }

  #persistGas(scope, k, spent) {
    this.store?.saveGas(this.ns, this.gasDay.day, scope, k, spent);
  }

  /**
   * Reserves `fee` against the lane's daily budget and, if given, per-registry, per-owner and per-job
   * budgets. All or nothing: a refused reservation changes no counter.
   * @param {{owner?: string, ownerBudget?: bigint, jobKey?: string, jobBudget?: bigint}} [extra]
   */
  reserveGas(fee, budget, now = Date.now(), registry, registryBudget, extra = {}) {
    this.#rollover(now);
    extra = ownerKeyed(extra);
    if (this.gasDay.spent + fee > budget) return false;
    const checks = [];
    if (registry !== undefined && registryBudget !== undefined) checks.push(["registry", this.registryGas, registry, registryBudget]);
    if (extra.owner !== undefined && extra.ownerBudget !== undefined) checks.push(["owner", this.ownerGas, extra.owner, extra.ownerBudget]);
    if (extra.jobKey !== undefined && extra.jobBudget !== undefined) checks.push(["job", this.jobGas, extra.jobKey, extra.jobBudget]);
    for (const [, map, k, cap] of checks) if ((map.get(k) ?? 0n) + fee > cap) return false;
    for (const [scope, map, k] of checks) {
      const v = (map.get(k) ?? 0n) + fee;
      map.set(k, v);
      this.#persistGas(scope, k, v);
    }
    this.gasDay.spent += fee;
    this.#persistGas("fleet", "", this.gasDay.spent);
    return true;
  }

  /** Returns `fee` (reserved earlier) minus what was really charged. */
  refundGas(fee, registry, reservedAt = Date.now(), extra = {}) {
    // A reservation from a previous day must not eat into today's budget.
    if (Math.floor(reservedAt / DAY_MS) !== this.gasDay.day) return;
    extra = ownerKeyed(extra);
    this.gasDay.spent = this.gasDay.spent > fee ? this.gasDay.spent - fee : 0n;
    this.#persistGas("fleet", "", this.gasDay.spent);
    for (const [scope, map, k] of [["registry", this.registryGas, registry], ["owner", this.ownerGas, extra.owner], ["job", this.jobGas, extra.jobKey]]) {
      if (k === undefined || !map.has(k)) continue;
      const used = map.get(k);
      const v = used > fee ? used - fee : 0n;
      map.set(k, v);
      this.#persistGas(scope, k, v);
    }
  }
}
