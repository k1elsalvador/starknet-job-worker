// Durable worker state in SQLite (node:sqlite) under $WORKER_HOME: jobs, receipts, cursors, the
// idempotency ledger and the limiter (ARCHITECTURE.md §4.3 "Persistence", M3). WAL mode: a kill -9
// loses at most the statement in flight, never a committed row.
import { DatabaseSync } from "node:sqlite";
import { canonicalFelt } from "starknet-worker-protocol";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (ns TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (ns, k));
CREATE TABLE IF NOT EXISTS jobs (
  job_key TEXT PRIMARY KEY, kind TEXT NOT NULL, registry TEXT NOT NULL, job_id TEXT NOT NULL,
  owner TEXT, class_hash TEXT, state TEXT NOT NULL, lane TEXT NOT NULL, next_at INTEGER,
  blocked_reason TEXT, reverts INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT, backoff_until INTEGER, data TEXT, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_owner ON jobs (kind, registry, owner);
CREATE TABLE IF NOT EXISTS receipts (
  job_key TEXT NOT NULL, tx_hash TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY (job_key, tx_hash)
);
CREATE INDEX IF NOT EXISTS receipts_at ON receipts (job_key, at);
CREATE TABLE IF NOT EXISTS limiter (ns TEXT NOT NULL, k TEXT NOT NULL, times TEXT NOT NULL, window_ms INTEGER NOT NULL, last INTEGER NOT NULL, PRIMARY KEY (ns, k));
CREATE TABLE IF NOT EXISTS gas (ns TEXT NOT NULL, day INTEGER NOT NULL, scope TEXT NOT NULL, k TEXT NOT NULL, spent TEXT NOT NULL, PRIMARY KEY (ns, scope, k));
`;

const json = (v) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? { $big: x.toString() } : x));
const unjson = (s) => JSON.parse(s, (_k, x) => (x && typeof x === "object" && typeof x.$big === "string" && Object.keys(x).length === 1 ? BigInt(x.$big) : x));

export class Store {
  /** @param file path to the database, or ":memory:" */
  constructor(file = ":memory:") {
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
    this.stmts = new Map();
  }

  q(sql) {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  close() {
    this.db.close();
  }

  // ---------------------------------------------------------------- key/value

  get(ns, k) {
    const r = this.q("SELECT v FROM kv WHERE ns = ? AND k = ?").get(ns, k);
    return r ? unjson(r.v) : undefined;
  }

  set(ns, k, v) {
    this.q("INSERT INTO kv (ns, k, v) VALUES (?, ?, ?) ON CONFLICT (ns, k) DO UPDATE SET v = excluded.v").run(ns, k, json(v));
  }

  delete(ns, k) {
    this.q("DELETE FROM kv WHERE ns = ? AND k = ?").run(ns, k);
  }

  /** A Map-like view of one namespace (get/set/delete/has), e.g. the refill idempotency ledger. */
  map(ns) {
    const store = this;
    return {
      get: (k) => store.get(ns, k),
      set(k, v) {
        store.set(ns, k, v);
        return this;
      },
      delete: (k) => store.delete(ns, k),
      has: (k) => store.get(ns, k) !== undefined,
      get size() {
        return Number(store.q("SELECT COUNT(*) AS n FROM kv WHERE ns = ?").get(ns).n);
      },
    };
  }

  // ---------------------------------------------------------------- jobs

  upsertJob(job) {
    this.q(`INSERT INTO jobs (job_key, kind, registry, job_id, owner, class_hash, state, lane, next_at, blocked_reason, reverts, attempts, last_error, backoff_until, data, updated_at)
            VALUES (@jobKey, @kind, @registry, @jobId, @owner, @classHash, @state, @lane, @nextAt, @blockedReason, @reverts, @attempts, @lastError, @backoffUntil, @data, @updatedAt)
            ON CONFLICT (job_key) DO UPDATE SET owner = excluded.owner, class_hash = excluded.class_hash, state = excluded.state, lane = excluded.lane,
              next_at = excluded.next_at, blocked_reason = excluded.blocked_reason, reverts = excluded.reverts, attempts = excluded.attempts,
              last_error = excluded.last_error, backoff_until = excluded.backoff_until, data = excluded.data, updated_at = excluded.updated_at`).run({
      jobKey: job.jobKey, kind: job.kind, registry: job.registry, jobId: job.jobId, owner: job.owner == null ? null : canonicalFelt(job.owner, "owner"), classHash: job.classHash ?? null,
      state: job.state, lane: job.lane, nextAt: job.schedule?.nextAt ?? null, blockedReason: job.blockedReason ?? null,
      reverts: job.reverts ?? 0, attempts: job.attempts ?? 0, lastError: job.lastError ?? null, backoffUntil: job.backoffUntil ?? null,
      data: json(job.data ?? {}), updatedAt: Date.now(),
    });
  }

  #rowToJob(r) {
    if (!r) return undefined;
    return {
      jobKey: r.job_key, kind: r.kind, registry: r.registry, jobId: r.job_id, owner: r.owner, classHash: r.class_hash,
      state: r.state, lane: r.lane, schedule: { nextAt: r.next_at ?? null, deadline: null }, blockedReason: r.blocked_reason ?? undefined,
      reverts: Number(r.reverts), attempts: Number(r.attempts), lastError: r.last_error ?? null, backoffUntil: r.backoff_until ?? null,
      data: unjson(r.data ?? "{}"), lastReceipt: this.lastReceipt(r.job_key),
    };
  }

  getJob(jobKey) {
    return this.#rowToJob(this.q("SELECT * FROM jobs WHERE job_key = ?").get(jobKey));
  }

  allJobs(kind) {
    const rows = kind ? this.q("SELECT * FROM jobs WHERE kind = ?").all(kind) : this.q("SELECT * FROM jobs").all();
    return rows.map((r) => this.#rowToJob(r));
  }

  listJobs({ kind, registry, owner, limit = 100 }) {
    return this.q("SELECT * FROM jobs WHERE kind = ? AND registry = ? AND owner = ? ORDER BY job_key LIMIT ?")
      .all(kind, registry, canonicalFelt(owner, "owner"), limit).map((r) => this.#rowToJob(r));
  }

  // ---------------------------------------------------------------- receipts

  putReceipt(r) {
    this.q(`INSERT INTO receipts (job_key, tx_hash, at, status, body) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (job_key, tx_hash) DO UPDATE SET status = excluded.status, body = excluded.body`)
      .run(r.jobKey, r.txHash, r.at, r.status ?? "PENDING", json(r));
  }

  getReceipt(jobKey, txHash) {
    const row = this.q("SELECT body FROM receipts WHERE job_key = ? AND tx_hash = ?").get(jobKey, txHash);
    return row ? unjson(row.body) : undefined;
  }

  lastReceipt(jobKey) {
    const row = this.q("SELECT body FROM receipts WHERE job_key = ? ORDER BY at DESC LIMIT 1").get(jobKey);
    return row ? unjson(row.body) : null;
  }

  receipts(jobKey, { limit = 50, before } = {}) {
    const rows = before === undefined
      ? this.q("SELECT body FROM receipts WHERE job_key = ? ORDER BY at DESC LIMIT ?").all(jobKey, limit)
      : this.q("SELECT body FROM receipts WHERE job_key = ? AND at < ? ORDER BY at DESC LIMIT ?").all(jobKey, before, limit);
    return rows.map((r) => unjson(r.body));
  }

  pendingReceipts() {
    return this.q("SELECT body FROM receipts WHERE status = 'PENDING'").all().map((r) => unjson(r.body));
  }

  // ---------------------------------------------------------------- limiter persistence

  loadHits(ns) {
    return this.q("SELECT k, times, window_ms, last FROM limiter WHERE ns = ?").all(ns)
      .map((r) => [r.k, { times: JSON.parse(r.times), windowMs: Number(r.window_ms), last: Number(r.last) }]);
  }

  saveHit(ns, k, e) {
    this.q(`INSERT INTO limiter (ns, k, times, window_ms, last) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (ns, k) DO UPDATE SET times = excluded.times, window_ms = excluded.window_ms, last = excluded.last`)
      .run(ns, k, JSON.stringify(e.times), e.windowMs, e.last);
  }

  deleteHit(ns, k) {
    this.q("DELETE FROM limiter WHERE ns = ? AND k = ?").run(ns, k);
  }

  loadGas(ns) {
    return this.q("SELECT day, scope, k, spent FROM gas WHERE ns = ?").all(ns)
      .map((r) => ({ day: Number(r.day), scope: r.scope, k: r.k, spent: BigInt(r.spent) }));
  }

  saveGas(ns, day, scope, k, spent) {
    this.q(`INSERT INTO gas (ns, day, scope, k, spent) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (ns, scope, k) DO UPDATE SET day = excluded.day, spent = excluded.spent`)
      .run(ns, day, scope, k, spent.toString());
  }

  clearGas(ns) {
    this.q("DELETE FROM gas WHERE ns = ?").run(ns);
  }

  /** Runs `fn` in one transaction (all-or-nothing). */
  tx(fn) {
    this.db.exec("BEGIN");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}
