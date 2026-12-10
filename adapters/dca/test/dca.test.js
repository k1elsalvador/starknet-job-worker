// dca adapter with a fake DcaRegistry chain: poll decisions, routes/calldata, decode, discover, won-by-other,
// and the scheduler pipeline end to end (no network).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hash } from "starknet";
import { getChainConstants, hex } from "starknet-worker-protocol";
import { createDcaAdapter, units, formatUnits } from "../index.js";
import { SELECTORS, decodePlan } from "../chain.js";
import { parseDcaSection } from "../config.js";
import { Store } from "../../../core/store.js";
import { Limiter } from "../../../core/limiter.js";
import { createScheduler } from "../../../core/scheduler.js";

const fx = (n) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url)));
const REG = "0x5eef";
const USDC = "0xa1";
const BTC = "0xb2";
const ROUTER = "0xc3";
const ME = "0xe0";
const OWNER = "0x0a";
const T0 = 1_800_000_000;

function fakeChain(over = {}) {
  const s = {
    plans: new Map(), allowance: 10n ** 12n, balance: 10n ** 12n, oracleError: null, events: [], submits: [], blockTime: T0,
    ...over,
  };
  const plan = (id) => s.plans.get(BigInt(id).toString());
  const chain = {
    s, address: ME, allowedClassHashes: new Set(["0xdca"]), allowedRegistries: [hex(BigInt(REG))],
    async assertRegistryAllowed(r) { if (BigInt(r) !== BigInt(REG)) throw new Error("registry not allowed"); },
    async registryInfo() { return { tokenIn: USDC, tokenOut: BTC, router: ROUTER, oracle: "0xd4" }; },
    async readPlan(_r, id) { return plan(id) ?? decodePlan(Array(13).fill("0x0")); },
    async isReady(_r, id) {
      const p = plan(id);
      if (!p || !p.exists || p.remaining === 0 || p.revoked) return { ready: false, slot: 0 };
      const t = s.blockTime;
      if (t < p.nextAt) return { ready: false, slot: p.nextAt };
      const k = Math.floor((t - p.nextAt) / p.interval);
      const slot = p.nextAt + k * p.interval;
      const open = t - slot <= p.window;
      return { ready: open && !p.paused, slot: open ? slot : slot + p.interval };
    },
    async allowance() { return s.allowance; },
    async balanceOf() { return s.balance; },
    async quote(_r, amountIn) {
      if (s.oracleError) throw new Error(s.oracleError);
      return { fairOut: (BigInt(amountIn) * 111n) / 100n, btcPrice: 9_000_000_000_000n, btcDecimals: 8, btcUpdatedAt: s.blockTime - 30, usdcPrice: 1_000_000n, usdcDecimals: 6, usdcFallback: false };
    },
    async blockNumber() { return 1000; },
    async events(_a, keys, from, to) {
      const sel = BigInt(keys[0][0]);
      const ev = s.events.filter((e) => BigInt(e.keys[0]) === sel && e.block_number >= from && e.block_number <= to && (!keys[1] || BigInt(e.keys[1]) === BigInt(keys[1][0])));
      return { events: ev, complete: true };
    },
    async simulate() { return { fee: 123n, maxCostFri: 200n }; },
    async submit(calls) {
      s.submits.push(calls);
      return { txHash: hex(0x1000 + s.submits.length), estimatedFeeFri: 100n, maxCostFri: 200n };
    },
    async gasBalance() { return 10n ** 18n; },
  };
  return chain;
}

const mkPlan = (o = {}) => ({
  owner: OWNER, allowedExecutor: ME, generation: 0, amountIn: 20_000_000n, interval: 3600, nextAt: T0, window: 600, remaining: 3,
  maxSlippageBps: 30, maxWorkerFee: 50_000n, epoch: 0, paused: false, exists: true, ...o,
});

function adapter(chain, { fee = "0.05", min = "20", routes = "mock", permissionless = "prompt", fetch, now = () => chain.s.blockTime } = {}) {
  return createDcaAdapter({
    config: { routes, permissionless, startBlock: 100, limits: { maxFeeFri: 10n ** 17n } },
    core: { chainId: routes === "mock" ? "SN_SEPOLIA" : "SN_MAIN", getFeePolicy: () => ({ feePerBuyUsdc: fee, minAmountInUsdc: min }), fetch, now, constants: getChainConstants("SN_SEPOLIA") },
    chain,
  });
}
const job = (id = 1) => ({ registry: hex(BigInt(REG)), jobId: hex(id), jobKey: `SN_SEPOLIA:dca:${hex(BigInt(REG))}:${hex(id)}` });

test("units / formatUnits are exact", () => {
  assert.equal(units("0.05"), 50_000n);
  assert.equal(units("20"), 20_000_000n);
  assert.equal(units("0"), 0n);
  assert.throws(() => units("0.0000001"), /too many decimals/);
  assert.equal(formatUnits(50_000n), "0.05");
  assert.equal(formatUnits(20_000_000n), "20");
});

test("poll: a plan naming this worker runs at the slot start; before it, nextAt = slot", async () => {
  const c = fakeChain();
  c.s.plans.set("1", mkPlan({ nextAt: T0 + 100 }));
  const a = adapter(c);
  assert.deepEqual(await a.poll(c, job()), { ready: false, nextAt: T0 + 100, deadline: T0 + 700 });
  c.s.blockTime = T0 + 100;
  assert.deepEqual(await a.poll(c, job()), { ready: true, nextAt: T0 + 100, deadline: T0 + 700 });
});

test("poll: permissionless plans run at the slot start by default", async () => {
  const c = fakeChain();
  c.s.plans.set("1", mkPlan({ allowedExecutor: "0x0", nextAt: T0 + 100 }));
  const a = adapter(c);
  assert.deepEqual(await a.poll(c, job()), { ready: false, nextAt: T0 + 100, deadline: T0 + 700 });
  c.s.blockTime = T0 + 100;
  assert.equal((await a.poll(c, job())).ready, true);
});

test("poll: permissionless: backstop waits until window/2 (L12)", async () => {
  const c = fakeChain();
  c.s.plans.set("1", mkPlan({ allowedExecutor: "0x0" }));
  const a = adapter(c, { permissionless: "backstop" });
  c.s.blockTime = T0 + 10;
  const p = await a.poll(c, job());
  assert.equal(p.ready, false);
  assert.equal(p.nextAt, T0 + 300, "slot + window/2");
  c.s.blockTime = T0 + 300;
  assert.equal((await a.poll(c, job())).ready, true);
});

test("poll: fee_too_low carries both fees; other executor, paused, below minimum, unfunded are blocked", async () => {
  const c = fakeChain();
  const a = adapter(c);
  c.s.plans.set("1", mkPlan({ maxWorkerFee: 10_000n }));
  const f = await a.poll(c, job());
  assert.equal(f.code, "fee_too_low");
  assert.match(f.blockedReason, /^fee_too_low: this worker charges 0\.05 USDC per buy; the plan's max fee per buy is 0\.01 USDC$/);
  c.s.plans.set("1", mkPlan({ allowedExecutor: "0x999" }));
  assert.equal((await a.poll(c, job())).code, "not_allowed_executor");
  c.s.plans.set("1", mkPlan({ paused: true }));
  assert.equal((await a.poll(c, job())).blockedReason, "plan paused");
  c.s.plans.set("1", mkPlan({ amountIn: 5_000_000n }));
  assert.equal((await a.poll(c, job())).blockedReason, "amount below this worker's minimum (20 USDC)");
  c.s.plans.set("1", mkPlan());
  c.s.allowance = 1n;
  assert.equal((await a.poll(c, job())).blockedReason, "allowance too low");
  c.s.allowance = 10n ** 12n;
  c.s.balance = 1n;
  assert.equal((await a.poll(c, job())).blockedReason, "balance too low");
  // a 0-fee worker serves a 0-cap plan
  const zero = adapter(fakeChain(), { fee: "0" });
  zero.chain.s.plans.set("1", mkPlan({ maxWorkerFee: 0n }));
  assert.equal((await zero.poll(zero.chain, job())).ready, true);
});

test("poll: revoked and finished plans are done (N13); a stale oracle is a transient block", async () => {
  const c = fakeChain();
  const a = adapter(c);
  c.s.plans.set("1", mkPlan({ revoked: true }));
  assert.deepEqual(await a.poll(c, job()), { ready: false, nextAt: null, done: true, blockedReason: "revoked" });
  c.s.plans.set("1", mkPlan({ remaining: 0 }));
  assert.equal((await a.poll(c, job())).blockedReason, "no executions left");
  assert.equal((await a.poll(c, job(9))).blockedReason, "unknown plan");
  c.s.plans.set("1", mkPlan());
  c.s.oracleError = "oracle stale";
  const p = await a.poll(c, job());
  assert.equal(p.code, "oracle_stale");
  assert.equal(p.retryAt, T0 + 60);
});

test("poll: when chain time lags the local clock it re-checks shortly instead of spinning", async () => {
  const c = fakeChain();
  c.s.plans.set("1", mkPlan({ nextAt: T0 + 100 }));
  const a = adapter(c, { now: () => T0 + 105 }); // local clock ahead of the last block
  const p = await a.poll(c, job());
  assert.equal(p.ready, false);
  assert.equal(p.nextAt, T0 + 105 + 15);
});

test("build (Sepolia MockRouter): execute calldata matches contracts/scripts/smoke-sepolia.sh", async () => {
  const c = fakeChain();
  c.s.plans.set("1", mkPlan({ epoch: 2 }));
  const b = await adapter(c).build(c, job());
  assert.equal(b.workerFee, 50_000n);
  assert.deepEqual(b.calls, [{
    contractAddress: hex(BigInt(REG)), entrypoint: "execute",
    calldata: ["0x1", "0x2", "0x6", "0x1", USDC, BTC, ROUTER, hex(10n ** 12n), "0x0", hex(50_000n)],
  }]);
});

test("build (AVNU): the build calldata tail from index 11 is passed through verbatim after head checks", async () => {
  const built = fx("avnu_build_v2.json");
  const quote = fx("avnu_quote_v2.json");
  const swap = built.calls[0];
  const d = swap.calldata;
  const registry = d[8];
  const c = fakeChain();
  c.allowedRegistries = [hex(BigInt(registry))];
  c.assertRegistryAllowed = async () => {};
  c.registryInfo = async () => ({ tokenIn: d[0], tokenOut: d[3], router: swap.contractAddress, oracle: "0x1" });
  const amountIn = BigInt(d[1]) + 50_000n;
  c.s.plans.set("1", mkPlan({ amountIn }));
  const urls = [];
  const fetch = async (url) => {
    urls.push(url);
    return { status: 200, json: async () => (url.includes("/quotes") ? quote : built) };
  };
  const a = adapter(c, { routes: "avnu", fetch });
  const j = { registry: hex(BigInt(registry)), jobId: "0x1", jobKey: "x" };
  const b = await a.build(c, j);
  const cd = b.calls[0].calldata;
  const tail = d.slice(11).map((x) => hex(BigInt(x)));
  assert.equal(BigInt(cd[2]), BigInt(tail.length));
  assert.deepEqual(cd.slice(3, 3 + tail.length), tail);
  assert.equal(cd.at(-1), hex(50_000n));
  assert.match(urls[0], /^https:\/\/starknet\.api\.avnu\.fi\/swap\/v2\/quotes\?/);
  assert.ok(urls[0].includes(`takerAddress=${registry}`), "the registry is the taker (beneficiary, C1)");

  // a build that pays someone else, or sells a different amount, is refused
  const evil = structuredClone(built);
  evil.calls[0].calldata[8] = "0x666";
  const a2 = adapter(c, { routes: "avnu", fetch: async (url) => ({ status: 200, json: async () => (url.includes("/quotes") ? quote : evil) }) });
  await assert.rejects(a2.build(c, j), /beneficiary must be the registry/);
  c.s.plans.set("1", mkPlan({ amountIn: amountIn + 1n }));
  await assert.rejects(a.build(c, j), /wrong sell token\/amount/);
});

const executedEvent = (o = {}) => ({
  from_address: REG, block_number: o.block ?? 500,
  keys: [SELECTORS.Executed, hex(o.plan ?? 1), OWNER],
  data: [o.executor ?? ME, hex(20_000_000), hex(50_000), hex(19_950_000), hex(22_166), "0x0", hex(22_099), "0x0", hex(9_000_000_000_000n), "0x8", hex(T0), "0x0", hex(o.skipped ?? 0), hex(o.remaining ?? 2), hex(T0 + 3600)],
});

test("decode: the Executed event becomes Receipt.result (incl. skipped and usdc_fallback)", async () => {
  const a = adapter(fakeChain());
  const r = await a.decode(null, { jobKey: job().jobKey, receipt: { events: [{ from_address: "0x1", keys: ["0x1"], data: [] }, executedEvent({ skipped: 2 })] } });
  assert.deepEqual(r, {
    planId: "0x1", owner: "0xa", executor: ME, amountIn: "20000000", workerFee: "50000", swapIn: "19950000", amountOut: "22166", minOut: "22099",
    oraclePrice: "9000000000000", oracleDecimals: 8, oracleUpdatedAt: T0, usdcFallback: false, skipped: 2, remaining: 2, nextAt: T0 + 3600,
  });
  assert.equal(SELECTORS.Executed, hash.getSelectorFromName("Executed"));
});

test("wonByOther: another executor's Executed for the plan in the same block (R2.4)", async () => {
  const c = fakeChain();
  const a = adapter(c);
  c.s.events.push(executedEvent({ executor: "0x777", block: 700 }));
  assert.equal(await a.wonByOther(c, job(), { block_number: 700 }), true);
  assert.equal(await a.wonByOther(c, job(), { block_number: 900 }), false);
  assert.equal(await a.wonByOther(c, job(2), { block_number: 700 }), false, "other plan");
  c.s.events.push(executedEvent({ executor: ME, block: 901 }));
  assert.equal(await a.wonByOther(c, job(), { block_number: 901 }), false, "our own execution is not a competitor");
});

test("discover: PlanCreated from the persisted cursor, per registry", async () => {
  const c = fakeChain();
  const a = adapter(c);
  const created = (id, block) => ({ block_number: block, keys: [SELECTORS.PlanCreated, OWNER, hex(id)], data: [ME, "0x0", hex(20_000_000), hex(3600), hex(T0 + id), hex(600), "0x3", "0x1e", hex(50_000)] });
  c.s.events.push(created(1, 150), created(2, 400));
  const r1 = await a.discover(c, null, { block: 300 });
  assert.deepEqual(r1.jobs.map((j) => [j.jobId, j.nextAt]), [["0x1", T0 + 1]]);
  assert.deepEqual(r1.cursor, { [hex(BigInt(REG))]: 300 });
  const r2 = await a.discover(c, r1.cursor, { block: 500 });
  assert.deepEqual(r2.jobs.map((j) => j.jobId), ["0x2"]);
  assert.deepEqual(r2.cursor, { [hex(BigInt(REG))]: 500 });
});

test("config: key from env only; mock routes only on Sepolia; startBlock required", () => {
  const s = { enabled: true, workerAddress: "0x1", allowedClassHashes: ["0xdca"], allowedRegistries: [REG], routes: "mock", startBlock: 10 };
  assert.throws(() => parseDcaSection(s, {}, "SN_SEPOLIA"), /STARKNET_WORKER_PRIVATE_KEY_DCA/);
  const env = { STARKNET_WORKER_PRIVATE_KEY_DCA: "0x2" };
  assert.equal(parseDcaSection(s, env, "SN_SEPOLIA").routes, "mock");
  assert.throws(() => parseDcaSection(s, env, "SN_MAIN"), /SN_SEPOLIA only/);
  assert.throws(() => parseDcaSection({ ...s, startBlock: undefined }, env, "SN_SEPOLIA"), /startBlock/);
  assert.throws(() => parseDcaSection({ ...s, allowedRegistries: [] }, env, "SN_SEPOLIA"), /allowedRegistries/);
  assert.equal(parseDcaSection(s, env, "SN_SEPOLIA").permissionless, "prompt");
  assert.throws(() => parseDcaSection({ ...s, permissionless: "later" }, env, "SN_SEPOLIA"), /permissionless/);
});

// ---- scheduler pipeline with the real adapter --------------------------------------------------

function pipeline() {
  const c = fakeChain();
  const clock = { get t() { return c.s.blockTime; } };
  const a = adapter(c);
  const store = new Store(":memory:");
  const provider = {
    receipts: new Map(),
    async getBlockNumber() { return 1000; },
    async getTransactionReceipt(h) { const r = this.receipts.get(h); if (!r) throw new Error("not found"); return r; },
  };
  const sched = createScheduler({
    store, adapters: new Map([["dca", a]]), chainId: "SN_SEPOLIA", provider, now: () => clock.t, log: {}, rnd: () => 0.5,
    lanes: new Map([["dca", { lane: c, limiter: new Limiter({ store, ns: "dca" }), limits: { maxFeeFri: 10n ** 17n, dailyGasBudgetFri: 10n ** 18n, perOwnerDailyGasFri: 10n ** 18n } }]]),
  });
  return { c, a, store, provider, sched };
}

/** Applies a successful execute to the fake plan (what the contract does) and returns the receipt. */
function land(c, txHash, planId, block) {
  const p = c.s.plans.get(String(planId));
  const k = Math.floor((c.s.blockTime - p.nextAt) / p.interval);
  p.nextAt += (k + 1) * p.interval;
  p.remaining -= 1;
  return { execution_status: "SUCCEEDED", block_number: block, actual_fee: { amount: "0x64" }, events: [executedEvent({ skipped: k, remaining: p.remaining, block })], txHash };
}

test("pipeline: 3 slots unattended, worker down 2 slots → skipped:2, then done", async () => {
  const { c, store, provider, sched } = pipeline();
  c.s.plans.set("1", mkPlan({ remaining: 3 }));
  c.s.events.push({ block_number: 150, keys: [SELECTORS.PlanCreated, OWNER, "0x1"], data: [ME, "0x0", hex(20_000_000), hex(3600), hex(T0), hex(600), "0x3", "0x1e", hex(50_000)] });
  await sched.discover();
  const key = sched.keyOf("dca", REG, 1);
  const runSlot = async (block) => {
    const { txHash } = await sched.processJob(key);
    provider.receipts.set(txHash, land(c, txHash, 1, block));
    await sched.resolveReceipt(store.lastReceipt(key));
    return store.lastReceipt(key);
  };
  const r1 = await runSlot(501);
  assert.equal(r1.status, "ACCEPTED_ON_L2");
  assert.equal(r1.workerFee, "50000");
  assert.equal(r1.result.skipped, 0);
  // next slot not open yet
  await assert.rejects(sched.processJob(key), /not ready until/);
  assert.equal(store.getJob(key).schedule.nextAt, T0 + 3600);
  // worker "down" for 2 slots: the clock jumps past them
  c.s.blockTime = T0 + 3 * 3600 + 30;
  const r2 = await runSlot(502);
  assert.equal(r2.result.skipped, 2);
  assert.equal(r2.result.remaining, 1);
  c.s.blockTime = T0 + 4 * 3600;
  const r3 = await runSlot(503);
  assert.equal(r3.result.remaining, 0);
  await assert.rejects(sched.processJob(key), /no executions left/);
  assert.equal(store.getJob(key).state, "done");
  assert.equal(store.receipts(key).length, 3);
  assert.equal(c.s.submits.length, 3, "no extra submissions, no revert loop");
});

test("pipeline: fee_too_low is reported on the job and nothing is submitted", async () => {
  const { c, store, sched } = pipeline();
  c.s.plans.set("1", mkPlan({ maxWorkerFee: 0n }));
  sched.upsertDiscovered("dca", { registry: REG, jobId: 1, owner: OWNER, nextAt: T0 });
  const key = sched.keyOf("dca", REG, 1);
  await assert.rejects(sched.processJob(key), (err) => err.code === "fee_too_low");
  assert.match(store.getJob(key).blockedReason, /^fee_too_low: this worker charges 0\.05 USDC/);
  assert.equal(c.s.submits.length, 0);
});

test("pipeline: a revert lost to another executor does not count toward the revert backoff", async () => {
  const { c, store, provider, sched } = pipeline();
  c.s.plans.set("1", mkPlan({ allowedExecutor: "0x0", remaining: 9 }));
  sched.upsertDiscovered("dca", { registry: REG, jobId: 1, owner: OWNER, nextAt: T0 });
  const key = sched.keyOf("dca", REG, 1);
  for (let i = 0; i < 3; i++) {
    c.s.blockTime = T0 + i * 3600 + 300;
    const { txHash } = await sched.processJob(key);
    c.s.events.push(executedEvent({ executor: "0xbadb07", block: 800 + i }));
    provider.receipts.set(txHash, { execution_status: "REVERTED", block_number: 800 + i, revert_reason: "not yet" });
    await sched.resolveReceipt(store.lastReceipt(key));
    assert.equal(store.lastReceipt(key).result.wonByOther, true);
  }
  assert.equal(store.getJob(key).reverts, 0);
  assert.equal(store.getJob(key).backoffUntil, null);
});

test("pipeline: a discovered plan the worker cannot run shows fee_too_low before its first slot", async () => {
  const { c, store, sched } = pipeline();
  c.s.plans.set("1", mkPlan({ nextAt: T0 + 7200, maxWorkerFee: 10_000n }));
  c.s.events.push({ block_number: 150, keys: [SELECTORS.PlanCreated, OWNER, "0x1"], data: [ME, "0x0", hex(20_000_000), hex(3600), hex(T0 + 7200), hex(600), "0x3", "0x1e", hex(10_000)] });
  await sched.discover();
  const key = sched.keyOf("dca", REG, 1);
  assert.equal(sched.heap.dueAt(key), T0, "polled at once, not at first_at");
  await assert.rejects(sched.processJob(key), (e) => e.code === "fee_too_low");
  assert.match(store.getJob(key).blockedReason, /^fee_too_low/);
});

test("pipeline: job.watch after revoke_all marks the job done with reason 'revoked' (N13)", async () => {
  const { c, store, sched } = pipeline();
  c.s.plans.set("1", mkPlan({ nextAt: T0 + 86_400 }));
  sched.upsertDiscovered("dca", { registry: REG, jobId: 1, owner: OWNER, nextAt: T0 + 86_400 });
  c.s.plans.get("1").revoked = true;
  assert.deepEqual(await sched.watch("dca", REG, 1), { accepted: false, nextAt: null });
  const j = store.getJob(sched.keyOf("dca", REG, 1));
  assert.equal(j.state, "done");
  assert.equal(j.blockedReason, "revoked");
});
