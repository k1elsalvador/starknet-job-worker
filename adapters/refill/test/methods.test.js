import test from "node:test";
import assert from "node:assert/strict";
import { createService } from "../service.js";
import { redemptionHash } from "starknet-worker-protocol";

const REG = "0x1234";
const SIGNER = "0xabc";
const KIOSK = "0x777";
const NOW = 2_000_000;

function fakeChain(overrides = {}) {
  const state = {
    machine: { amount: 50_000_000n, recipient: KIOSK, remaining: 3, minInterval: 86400, lastRelease: 0, epoch: 0n, exists: true },
    recipientLast: 0, redeemed: new Set(), submits: [], allowed: true,
    ...overrides,
  };
  return {
    state,
    chainId: "SN_SEPOLIA",
    async assertRegistryAllowed() { if (!state.allowed) throw new Error("registry code not allowed"); },
    async readMachine() { return state.machine; },
    async lastReleaseTo() { return state.recipientLast; },
    async readFlags() { return { paused: state.paused ?? false, generation: state.generation ?? 0 }; },
    async readTreasury() { return { owner: "0x1", token: "0x2", balance: 10n ** 10n, allowance: 10n ** 10n }; },
    async isRedeemed(_r, _s, id) { return state.redeemed.has(BigInt(id)); },
    async submitRedeem(...args) { state.submits.push(args); return { txHash: "0xdead", estimatedFeeFri: 1000n }; },
    account: { address: "0x5" },
    allowedClassHashes: new Set(["0xabc"]),
    async gasBalance() { return 42n; },
    async txStatus() { return { finality: "ACCEPTED_ON_L2", execution: "SUCCEEDED" }; },
  };
}

const limits = { proposalTtlSeconds: 600, maxFeeFri: 10n ** 16n, dailyGasBudgetFri: 10n ** 18n, submitsPerSignerPerHour: 6 };
const svc = (chain) => createService({ chain, limits, log: () => {}, now: () => NOW, verifySignature: () => true });
const base = { registry: REG, signer: SIGNER };
const submitParams = (over = {}) => ({
  ...base, redemptionId: "0x99", amount: "50000000", recipient: KIOSK, expiry: NOW + 300, epoch: "0",
  sig: { r: "0x1", s: "0x2" }, ...over,
});

test("propose returns unsigned terms from chain state, with a matching hash", async () => {
  const p = await svc(fakeChain()).handle("refill.propose", base);
  assert.equal(p.amount, "50000000");
  assert.equal(p.recipient, KIOSK);
  assert.equal(p.expiry, NOW + 600);
  assert.equal(p.hash, redemptionHash({ ...p, chainId: p.chainId, redemptionId: p.redemptionId }));
});

test("propose refuses during cooldown, without refills, or for an unknown machine", async () => {
  await assert.rejects(svc(fakeChain({ recipientLast: NOW - 10 })).handle("refill.propose", base), /not eligible/);
  const c = fakeChain(); c.state.machine = { ...c.state.machine, remaining: 0 };
  await assert.rejects(svc(c).handle("refill.propose", base), /no refills/);
  const u = fakeChain(); u.state.machine = { ...u.state.machine, exists: false };
  await assert.rejects(svc(u).handle("refill.propose", base), /unknown machine/);
});

test("status reports eligibility and treasury separately", async () => {
  const s = await svc(fakeChain({ recipientLast: NOW - 10 })).handle("refill.status", base);
  assert.equal(s.eligibleNow, false);
  assert.equal(s.nextEligibleAt, NOW - 10 + 86400);
  assert.equal(s.treasury.balance, "10000000000");
});

test("submit sends one valid redemption and is idempotent", async () => {
  const c = fakeChain(); const s = svc(c);
  const a = await s.handle("refill.submit", submitParams());
  const b = await s.handle("refill.submit", submitParams());
  assert.equal(a.status, "submitted");
  assert.equal(b.duplicate, true);
  assert.equal(c.state.submits.length, 1);
});

test("submit rejects worker-visible term mismatches before spending gas", async () => {
  for (const [over, re] of [
    [{ amount: "99" }, /amount mismatch/], [{ recipient: "0x666" }, /recipient mismatch/],
    [{ epoch: "1" }, /stale/], [{ expiry: NOW + 5 }, /expired/],
  ]) {
    const c = fakeChain();
    await assert.rejects(svc(c).handle("refill.submit", submitParams(over)), re);
    assert.equal(c.state.submits.length, 0);
  }
});

test("submit refuses registries with non-allowlisted code", async () => {
  const c = fakeChain({ allowed: false });
  await assert.rejects(svc(c).handle("refill.submit", submitParams()), /not allowed/);
  assert.equal(c.state.submits.length, 0);
});

test("already-redeemed ids are reported, not resubmitted", async () => {
  const c = fakeChain(); c.state.redeemed.add(0x99n);
  const r = await svc(c).handle("refill.submit", submitParams());
  assert.equal(r.status, "redeemed");
  assert.equal(c.state.submits.length, 0);
});

test("per-signer rate limit and daily gas budget are enforced; failures refund the budget", async () => {
  const c = fakeChain(); const s = svc(c);
  for (let i = 0; i < 6; i++) await s.handle("refill.submit", submitParams({ redemptionId: String(0x100 + i) }));
  await assert.rejects(s.handle("refill.submit", submitParams({ redemptionId: "0x200" })), /rate limited/);

  const tight = createService({ chain: fakeChain(), limits: { ...limits, dailyGasBudgetFri: 10n ** 15n }, log: () => {}, now: () => NOW, verifySignature: () => true });
  await assert.rejects(tight.handle("refill.submit", submitParams()), /gas budget/);

  const failing = fakeChain(); failing.submitRedeem = async () => { throw new Error("would revert"); };
  const f = svc(failing);
  await assert.rejects(f.handle("refill.submit", submitParams()), /would revert/);
  assert.equal(f.deps.limiter.gasDay.spent, 0n);
});

test("result reports chain truth and tx status", async () => {
  const c = fakeChain(); const s = svc(c);
  await s.handle("refill.submit", submitParams());
  c.state.redeemed.add(0x99n);
  const r = await s.handle("refill.result", { ...base, redemptionId: "0x99" });
  assert.equal(r.redeemed, true);
  assert.equal(r.txHash, "0xdead");
});

test("unknown methods and malformed params are rejected", async () => {
  const s = svc(fakeChain());
  await assert.rejects(s.handle("refill.nope", {}), /Unknown method/);
  await assert.rejects(s.handle("refill.submit", submitParams({ amount: "-5" })), /not a number/);
});

test("info reports worker health without operator data", async () => {
  const r = await svc(fakeChain()).handle("refill.info", {});
  assert.deepEqual(r, { chainId: "SN_SEPOLIA", workerAddress: "0x5", gasBalance: "42", allowedClassHashes: ["0xabc"] });
});
