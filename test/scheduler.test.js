// Scheduler with a fake schedule-driven adapter (the shape the dca adapter will have in Phase 3).
import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../core/store.js";
import { Limiter } from "../core/limiter.js";
import { createScheduler, REVERT_BACKOFF_S } from "../core/scheduler.js";
import { createGenericMethods } from "../core/methods.js";
import { createGate } from "../core/gate.js";
import { createTrust } from "../core/trust.js";
import { generateSecretKey } from "nostr-tools/pure";
import { identityFromSecret } from "../core/identity.js";
import { REFILL_KINDS } from "starknet-worker-protocol";
import { ask, client } from "./helpers.js";

const REG = "0xd0ca";

function setup({ plans = [{ id: 1, owner: "0x0a", nextAt: 1000 }], paused = false } = {}) {
  const clock = { t: 1000 };
  const now = () => clock.t;
  const store = new Store(":memory:");
  const calls = { poll: 0, build: 0, submit: 0, discover: 0 };
  const state = { plans: new Map(plans.map((p) => [String(p.id), { ...p }])), revert: false, wonByOther: false, failSim: false, blocked: null, done: new Set() };
  const lane = {
    address: "0xexec",
    async submit(c, { maxFeeFri }) {
      calls.submit++;
      if (state.failSim) throw new Error("would revert: not yet");
      return { txHash: "0x" + (0x100 + calls.submit).toString(16), estimatedFeeFri: 10n, maxCostFri: 20n, maxFeeFri };
    },
  };
  const adapter = {
    kind: "fake", classHashes: ["0x1"], gasLane: lane,
    async discover(_l, cursor) {
      calls.discover++;
      const from = cursor ?? 0;
      const jobs = [...state.plans.values()].filter((p) => p.id > from).map((p) => ({ registry: REG, jobId: p.id, owner: p.owner, nextAt: p.nextAt }));
      return { jobs, cursor: Math.max(from, ...[...state.plans.values()].map((p) => p.id)) };
    },
    async poll(_l, job) {
      calls.poll++;
      const p = state.plans.get(String(BigInt(job.jobId)));
      if (state.done.has(String(BigInt(job.jobId)))) return { ready: false, nextAt: null, done: true, blockedReason: "revoked" };
      if (state.blocked) return { ready: false, nextAt: null, blockedReason: state.blocked };
      return now() >= p.nextAt ? { ready: true, nextAt: p.nextAt } : { ready: false, nextAt: p.nextAt };
    },
    async build() {
      calls.build++;
      return { calls: [{ contractAddress: REG, entrypoint: "execute", calldata: [] }], workerFee: 50000n };
    },
    async decode() {
      return { decoded: true };
    },
    async wonByOther() {
      return state.wonByOther;
    },
  };
  const provider = {
    block: 500, receipts: new Map(),
    async getBlockNumber() { return this.block; },
    async getTransactionReceipt(h) { const r = this.receipts.get(h); if (!r) throw new Error("not found"); return r; },
  };
  const limiter = new Limiter({ store, ns: "fake" });
  const limits = { maxFeeFri: 100n, dailyGasBudgetFri: 10_000n, perRegistryDailyGasFri: 10_000n, perOwnerDailyGasFri: 1000n };
  const cfg = { paused, limits: { jobRunPerJobPerMinute: 6, jobWatchPerJobPerHour: 12 }, name: "t", chainId: "SN_SEPOLIA", feePolicy: {}, publicStatus: true };
  const sched = createScheduler({
    store, adapters: new Map([["fake", adapter]]), lanes: new Map([["fake", { lane, limiter, limits }]]), chainId: "SN_SEPOLIA",
    provider, isPaused: () => cfg.paused, pollBlocks: () => 10, now, log: {}, rnd: () => 0.5,
  });
  return { clock, store, calls, state, sched, provider, limiter, cfg, adapter };
}

test("discover from a persisted cursor, schedule, run when due, record the receipt", async () => {
  const s = setup({ plans: [{ id: 1, owner: "0x0a", nextAt: 1300 }, { id: 2, owner: "0x0b", nextAt: 5000 }] });
  await s.sched.discover();
  assert.equal(s.store.get("cursor", "fake"), 2);
  assert.equal(s.store.allJobs("fake").length, 2);
  await s.sched.discover(); // nothing new
  assert.equal(s.store.allJobs("fake").length, 2);
  const key = s.sched.keyOf("fake", REG, 1);
  await assert.rejects(s.sched.processJob(key), /not ready until 1300/);
  assert.equal(s.store.getJob(key).state, "scheduled");
  s.clock.t = 1300;
  const r = await s.sched.processJob(key);
  assert.equal(r.txHash, "0x101");
  assert.equal(s.store.getJob(key).state, "submitted");
  s.provider.receipts.set("0x101", { execution_status: "SUCCEEDED", block_number: 501, actual_fee: { amount: "0x5" } });
  assert.equal(await s.sched.resolveReceipt(s.store.lastReceipt(key)), true);
  const rec = s.store.lastReceipt(key);
  assert.equal(rec.status, "ACCEPTED_ON_L2");
  assert.equal(rec.feeFri, "5");
  assert.equal(rec.workerFee, "50000");
  assert.deepEqual(rec.result, { decoded: true });
  assert.equal(s.store.getJob(key).state, "scheduled");
});

test("a discovered job is polled at once; then it wakes up to 5 % EARLY, never late", async () => {
  const s = setup({ plans: [{ id: 9, owner: "0x1", nextAt: 1000 + 10_000 }] });
  const job = s.sched.upsertDiscovered("fake", { registry: REG, jobId: 9, owner: "0x1", nextAt: 1000 + 10_000 });
  assert.equal(s.sched.heap.dueAt(job.jobKey), 1000, "first poll immediately");
  await assert.rejects(s.sched.processJob(job.jobKey), /not ready until 11000/);
  const due = s.sched.heap.dueAt(job.jobKey);
  assert.ok(due >= 11000 - 500 && due <= 11000, `due ${due}`);
});

test("two on-chain reverts back the job off 1 h; job.watch cannot clear a revert backoff (M3)", async () => {
  const s = setup();
  await s.sched.discover();
  const key = s.sched.keyOf("fake", REG, 1);
  for (let i = 1; i <= 2; i++) {
    const { txHash } = await s.sched.processJob(key);
    s.provider.receipts.set(txHash, { execution_status: "REVERTED", block_number: 600 + i });
    await s.sched.resolveReceipt(s.store.lastReceipt(key));
  }
  const job = s.store.getJob(key);
  assert.equal(job.reverts, 2);
  assert.equal(job.state, "blocked");
  assert.equal(job.blockedReason, "reverted x2");
  assert.equal(job.backoffUntil, s.clock.t + REVERT_BACKOFF_S[0]);
  const before = s.calls.submit;
  await assert.rejects(s.sched.processJob(key), /reverted x2 until/);
  assert.equal(s.calls.submit, before, "no simulation during the backoff");
  assert.deepEqual(await s.sched.watch("fake", REG, 1), { accepted: false, nextAt: job.backoffUntil });
  // third revert after the backoff: 4 h
  s.clock.t = job.backoffUntil + 1;
  const { txHash } = await s.sched.processJob(key);
  s.provider.receipts.set(txHash, { execution_status: "REVERTED" });
  await s.sched.resolveReceipt(s.store.lastReceipt(key));
  assert.equal(s.store.getJob(key).backoffUntil, s.clock.t + REVERT_BACKOFF_S[1]);
});

test("a revert lost to a competing execution in the same block is 'won by other', not a revert (R2.4)", async () => {
  const s = setup();
  await s.sched.discover();
  const key = s.sched.keyOf("fake", REG, 1);
  s.state.wonByOther = true;
  for (let i = 0; i < 3; i++) {
    const { txHash } = await s.sched.processJob(key);
    s.provider.receipts.set(txHash, { execution_status: "REVERTED" });
    await s.sched.resolveReceipt(s.store.lastReceipt(key));
  }
  assert.equal(s.store.getJob(key).reverts, 0);
  assert.equal(s.store.lastReceipt(key).result.wonByOther, true);
});

test("simulation failures are deduplicated per job per block", async () => {
  const s = setup();
  await s.sched.discover();
  const key = s.sched.keyOf("fake", REG, 1);
  s.state.failSim = true;
  await assert.rejects(s.sched.processJob(key), /would revert/);
  await assert.rejects(s.sched.processJob(key), /would revert/);
  assert.equal(s.calls.submit, 1, "same block: not simulated again");
  s.provider.block += 1;
  await assert.rejects(s.sched.processJob(key), /would revert/);
  assert.equal(s.calls.submit, 2, "next block: simulated again");
});

test("pause: reads continue, nothing is submitted, the job shows 'executor paused'", async () => {
  const s = setup({ paused: true });
  await s.sched.discover();
  const key = s.sched.keyOf("fake", REG, 1);
  await assert.rejects(s.sched.processJob(key), /worker is paused/);
  assert.equal(s.calls.poll, 1);
  assert.equal(s.calls.submit, 0);
  assert.equal(s.store.getJob(key).blockedReason, "executor paused");
  s.cfg.paused = false;
  assert.ok((await s.sched.processJob(key)).txHash);
});

test("a submitted tx with no receipt after 600 s is DROPPED and the job is retried", async () => {
  const s = setup();
  await s.sched.discover();
  const key = s.sched.keyOf("fake", REG, 1);
  await s.sched.processJob(key);
  assert.equal(await s.sched.resolveReceipt(s.store.lastReceipt(key)), false);
  s.clock.t += 601;
  assert.equal(await s.sched.resolveReceipt(s.store.lastReceipt(key)), true);
  assert.equal(s.store.lastReceipt(key).status, "DROPPED");
  assert.equal(s.store.getJob(key).state, "scheduled");
});

test("unfunded jobs go to the slow lane with growing backoff; job.watch re-activates them (M8)", async () => {
  const s = setup();
  await s.sched.discover();
  const key = s.sched.keyOf("fake", REG, 1);
  s.state.blocked = "allowance too low";
  await assert.rejects(s.sched.processJob(key), /allowance too low/);
  const j1 = s.store.getJob(key);
  assert.equal(j1.lane, "slow");
  assert.equal(j1.schedule.nextAt, s.clock.t + 600);
  s.clock.t = j1.schedule.nextAt;
  await assert.rejects(s.sched.processJob(key), /allowance too low/);
  assert.equal(s.store.getJob(key).schedule.nextAt, s.clock.t + 1200);
  s.state.blocked = null;
  const w = await s.sched.watch("fake", REG, 1);
  assert.equal(w.accepted, true);
  assert.equal(s.store.getJob(key).lane, "fast");
});

test("revoked plans are marked done (N13) and listed as done", async () => {
  const s = setup();
  await s.sched.discover();
  const key = s.sched.keyOf("fake", REG, 1);
  s.state.done.add("1");
  await assert.rejects(s.sched.processJob(key));
  assert.equal(s.store.getJob(key).state, "done");
  assert.equal(s.store.listJobs({ kind: "fake", registry: REG, owner: "0x0a" })[0].state, "done");
});

test("per-owner daily gas budget stops one owner from using the lane's budget", async () => {
  const s = setup({ plans: Array.from({ length: 15 }, (_, i) => ({ id: i + 1, owner: "0x0a", nextAt: 1000 })) });
  await s.sched.discover();
  let ok = 0;
  let budget = 0;
  for (let i = 1; i <= 15; i++) {
    try {
      await s.sched.processJob(s.sched.keyOf("fake", REG, i));
      ok++;
    } catch (err) {
      if (/gas budget/.test(err.message)) budget++;
    }
  }
  // maxFee 100 reserved, settled to 20 each; owner cap 1000 -> 45 would fit by settlement, but each
  // reservation needs 100 of headroom: (1000 - 100) / 20 + 1 = 46 > 15, so all pass here...
  assert.equal(ok + budget, 15);
  // ...and a tiny owner cap refuses.
  const t = setup({ plans: [{ id: 1, owner: "0x0a", nextAt: 1000 }] });
  t.sched.upsertDiscovered("fake", { registry: REG, jobId: 1, owner: "0x0a", nextAt: 1000 });
  t.limiter.reserveGas(950n, 10_000n, Date.now(), undefined, undefined, { owner: "0x0a", ownerBudget: 1000n });
  await assert.rejects(t.sched.processJob(t.sched.keyOf("fake", REG, 1)), /gas budget/);
  // The block is recorded (job.status shows it) and the job stays queued for an hourly retry.
  const job = t.store.getJob(t.sched.keyOf("fake", REG, 1));
  assert.equal(job.state, "blocked");
  assert.match(job.blockedReason, /^gas_budget/);
  const due = t.sched.heap.dueAt(job.jobKey);
  assert.ok(due > t.clock.t + 3600 * 0.9 && due <= t.clock.t + 3600, `due ${due}`); // early jitter only
});

// ---- job.run / job.quote / job.status through the gate (deferred replies, cache gating) ----

function gateFor(s) {
  const identity = identityFromSecret(generateSecretKey());
  const adapters = new Map([["fake", s.adapter]]);
  const generic = createGenericMethods({
    adapters, scheduler: s.sched, store: s.store, limiter: new Limiter(), getConfig: () => s.cfg, version: "t", now: () => s.clock.t,
    rpc: (fn) => fn(), methodNames: () => [], adapterSummaries: () => [], executorAddress: () => null,
  });
  const gate = createGate({
    identity, kinds: REFILL_KINDS, trust: createTrust({ getTrust: () => ({ mode: "open", users: new Set(), pending: [], invites: [] }), updateRaw() {}, limiter: new Limiter() }),
    limiter: new Limiter(), perMinute: () => 1000, hasMethod: (m) => m in generic, dispatch: (m, p, c) => generic[m](p, c), log: {},
  });
  return { gate, identity };
}

test("job.run is answered from the scheduler cache: not_ready costs no RPC; a ready job gets deferred then {txHash}", async () => {
  const s = setup({ plans: [{ id: 1, owner: "0x0a", nextAt: 100_000 }] });
  await s.sched.discover();
  await assert.rejects(s.sched.processJob(s.sched.keyOf("fake", REG, 1)));
  const { gate, identity } = gateFor(s);
  const c = client(identity.pubkeyHex);
  const polls = s.calls.poll;
  const [nr] = await ask(gate, c, c.v2("job.run", { kind: "fake", registry: REG, jobId: "1" }));
  assert.equal(nr.error.code, "not_ready");
  const [unknown] = await ask(gate, c, c.v2("job.run", { kind: "fake", registry: REG, jobId: "777" }));
  assert.equal(unknown.error.code, "not_ready");
  const [q] = await ask(gate, c, c.v2("job.quote", { kind: "fake", registry: REG, jobId: "1" }));
  assert.equal(q.error.code, "invalid_request", "no quote for this kind, and never a draft quote");
  assert.equal(s.calls.poll, polls, "no RPC for unready / unknown jobs");
  s.clock.t = 100_000;
  const replies = await ask(gate, c, c.v2("job.run", { kind: "fake", registry: REG, jobId: "1" }));
  assert.equal(replies.length, 2);
  assert.deepEqual(replies[0].result, { deferred: true, jobKey: s.sched.keyOf("fake", REG, 1) });
  assert.equal(replies[1].id, replies[0].id);
  assert.match(replies[1].result.txHash, /^0x/);
  const [st] = await ask(gate, c, c.v2("job.status", { kind: "fake", registry: REG, jobId: "1" }));
  assert.equal(st.result.state, "submitted");
  assert.equal(st.result.now, 100_000);
  const [rc] = await ask(gate, c, c.v2("job.receipts", { kind: "fake", registry: REG, jobId: "1", limit: 5 }));
  assert.equal(rc.result.receipts.length, 1);
  const [ls] = await ask(gate, c, c.v2("job.list", { kind: "fake", registry: REG, owner: "0x0a" }));
  assert.equal(ls.result.jobs.length, 1);
});

test("a job that comes due while its earlier run is still in flight stays queued (not dropped)", async () => {
  const s = setup({ plans: [{ id: 1, owner: "0x0a", nextAt: 5000 }] });
  await s.sched.discover();
  const key = s.sched.keyOf("fake", REG, 1);
  let release;
  const poll = s.adapter.poll;
  s.adapter.poll = () => new Promise((r) => { release = () => r({ ready: false, nextAt: 5000 }); });
  await s.sched.start({ tickMs: 5, blockMs: 60_000 });
  s.sched.heap.push(key, s.clock.t); // due now
  try {
    await new Promise((r) => setTimeout(r, 30)); // first tick: the poll hangs, the job is in flight
    assert.equal(s.sched.heap.dueAt(key), undefined);
    s.sched.heap.push(key, s.clock.t); // due again while still in flight
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(s.sched.heap.dueAt(key), s.clock.t + 5, "re-queued 5 s later");
  } finally {
    s.sched.stop();
    s.adapter.poll = poll;
    release?.();
  }
});

test("a run that throws (e.g. an RPC error in poll) is logged and retried, not lost", async () => {
  const s = setup({ plans: [{ id: 1, owner: "0x0a", nextAt: 1000 }] });
  const warns = [];
  s.sched.stop();
  await s.sched.discover();
  const key = s.sched.keyOf("fake", REG, 1);
  const poll = s.adapter.poll;
  s.adapter.poll = async () => { throw new Error("fetch failed"); };
  const { createScheduler: mk } = await import("../core/scheduler.js");
  const sched = mk({
    store: s.store, adapters: new Map([["fake", s.adapter]]), lanes: new Map([["fake", { lane: s.adapter.gasLane, limiter: s.limiter, limits: { maxFeeFri: 100n, dailyGasBudgetFri: 10_000n } }]]),
    chainId: "SN_SEPOLIA", provider: s.provider, now: () => s.clock.t, log: { warn: (m) => warns.push(m) }, rnd: () => 0.5,
  });
  await sched.start({ tickMs: 5, blockMs: 60_000 });
  sched.heap.push(key, s.clock.t);
  try {
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sched.heap.dueAt(key), s.clock.t + 30, "retried in 30 s");
    assert.match(warns[0] ?? "", /run failed: fetch failed/);
  } finally {
    sched.stop();
    s.adapter.poll = poll;
  }
});
