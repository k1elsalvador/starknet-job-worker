// RE-AUDIT TESTS (second security review). Tests named FINDING/RESIDUAL pass when the described
// behaviour exists in the current code; OK/INVARIANT tests pass when the code is correct.
import test from "node:test";
import assert from "node:assert/strict";
import { ec } from "starknet";
import { createService } from "../service.js";
import { Limiter } from "../limits.js";
import { Chain } from "../chain.js";
import { redemptionHash, verifyRedemptionSignature, hex } from "starknet-worker-protocol";

const REG = "0x1234";
const KIOSK = "0x777";
const NOW = 2_000_000;

/** Deterministic PRNG (mulberry32) so failures are reproducible from the seed. */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fakeChain(overrides = {}) {
  const state = {
    machine: { amount: 50_000_000n, recipient: KIOSK, remaining: 3, minInterval: 86400, lastRelease: 0, epoch: 0n, exists: true, generation: 0 },
    recipientLast: 0, redeemed: new Set(), submits: [], txStatusCalls: 0, ...overrides,
  };
  return {
    state, chainId: "SN_SEPOLIA",
    async assertRegistryAllowed() {},
    async readMachine() { return state.machine; },
    async lastReleaseTo() { return state.recipientLast; },
    async readFlags() { return { paused: false, generation: 0 }; },
    async readTreasury() { return { owner: "0x1", token: "0x2", balance: 10n ** 12n, allowance: 10n ** 12n }; },
    async isRedeemed(_r, _s, id) { return state.redeemed.has(BigInt(id)); },
    async submitRedeem(...args) { state.submits.push(args); return { txHash: "0xdead", estimatedFeeFri: 1000n }; },
    account: { address: "0x5" }, allowedClassHashes: new Set(["0xabc"]),
    async gasBalance() { return 42n; },
    async txStatus() { state.txStatusCalls++; return { finality: "ACCEPTED_ON_L2", execution: "SUCCEEDED" }; },
  };
}
const baseLimits = { proposalTtlSeconds: 600, maxFeeFri: 10n ** 16n, dailyGasBudgetFri: 10n ** 18n, submitsPerSignerPerHour: 6, perRegistryDailyGasFri: 10n ** 18n };

/** A real kiosk key and a real signature over the worker's SNIP-12 hash. */
function kiosk() {
  const priv = ec.starkCurve.utils.randomPrivateKey();
  const signer = hex(BigInt(ec.starkCurve.getStarkKey(priv)));
  const sign = (f) => {
    const sg = ec.starkCurve.sign(redemptionHash({ registry: REG, chainId: "SN_SEPOLIA", signer, ...f }).replace(/^0x/, ""), priv);
    return { r: hex(sg.r), s: hex(sg.s) };
  };
  return { signer, sign };
}
const params = (signer, over = {}) => ({
  registry: REG, signer, redemptionId: "0x99", amount: "50000000", recipient: KIOSK, expiry: NOW + 300, epoch: "0", ...over,
});

// ---------------------------------------------------------------------------------------------
// (b) Budget accounting invariants under mixed success / failure, multi-registry, randomized.
// ---------------------------------------------------------------------------------------------
for (const seed of [1, 2, 3, 4, 5]) {
  test(`INVARIANT: gas budget accounting matches an exact model under random success/failure (seed ${seed})`, async () => {
    const rnd = prng(seed);
    const limits = { ...baseLimits, maxFeeFri: 100n, dailyGasBudgetFri: 2_500n, perRegistryDailyGasFri: 900n, submitsPerSignerPerHour: 1e9 };
    const registries = ["0xa1", "0xa2", "0xa3", "0xa4"];
    const c = fakeChain();
    let outcome; // decided per call by the test
    c.submitRedeem = async () => {
      if (outcome.fail) throw new Error("boom");
      return { txHash: "0x" + outcome.n.toString(16), estimatedFeeFri: outcome.est };
    };
    const s = createService({ chain: c, limits, log: () => {}, now: () => NOW, verifySignature: () => true });
    const lim = s.deps.limiter;
    let modelSpent = 0n;
    const modelReg = Object.fromEntries(registries.map((r) => [r, 0n]));
    let accepted = 0, rejected = 0, failed = 0;
    for (let n = 0; n < 300; n++) {
      const registry = registries[Math.floor(rnd() * registries.length)];
      outcome = { n, fail: rnd() < 0.3, est: BigInt(1 + Math.floor(rnd() * 120)) };
      const charged = outcome.est * 2n < limits.maxFeeFri ? outcome.est * 2n : limits.maxFeeFri;
      const canReserve = modelSpent + limits.maxFeeFri <= limits.dailyGasBudgetFri && modelReg[registry] + limits.maxFeeFri <= limits.perRegistryDailyGasFri;
      const p = { registry, signer: "0xabc", redemptionId: hex(BigInt(1000 + n)), amount: "50000000", recipient: KIOSK, expiry: NOW + 300, epoch: "0", sig: { r: "0x1", s: "0x2" } };
      if (!canReserve) {
        await assert.rejects(s.handle("refill.submit", p), /gas budget/);
        rejected++;
      } else if (outcome.fail) {
        await assert.rejects(s.handle("refill.submit", p), /boom/);
        failed++;
      } else {
        const r = await s.handle("refill.submit", p);
        assert.equal(r.status, "submitted");
        modelSpent += charged;
        modelReg[registry] += charged;
        accepted++;
      }
      // Exact accounting after every call.
      assert.equal(lim.gasDay.spent, modelSpent, `spent drifted at call ${n}`);
      assert.ok(lim.gasDay.spent >= 0n && lim.gasDay.spent <= limits.dailyGasBudgetFri, "spent out of [0, budget]");
      let sum = 0n;
      for (const r of registries) {
        const used = lim.registryGas.get(r) ?? 0n;
        assert.equal(used, modelReg[r], `registry ${r} drifted at call ${n}`);
        assert.ok(used >= 0n && used <= limits.perRegistryDailyGasFri, "registry usage out of range");
        sum += used;
      }
      assert.equal(sum, lim.gasDay.spent, "sum of per-registry usage != fleet spent");
    }
    assert.ok(accepted > 0 && rejected > 0 && failed > 0, `mix not exercised: ${accepted}/${rejected}/${failed}`);
  });
}

test("OK: a rejected per-registry reservation leaves the fleet budget untouched (no partial reservation)", () => {
  const l = new Limiter();
  const t = 86_400_000 * 10 + 5;
  assert.equal(l.reserveGas(100n, 1000n, t, "0xa", 150n), true);
  assert.equal(l.reserveGas(100n, 1000n, t, "0xa", 150n), false); // per-registry cap
  assert.equal(l.gasDay.spent, 100n);
  assert.equal(l.registryGas.get("0xa"), 100n);
});

test("REGRESSION (R-6): a refund that lands after the daily rollover does not touch the new day", () => {
  const l = new Limiter();
  const d0 = 86_400_000 * 10 + 86_399_000;
  const d1 = 86_400_000 * 11 + 1;
  assert.equal(l.reserveGas(100n, 1000n, d0, "0xa", 500n), true);
  assert.equal(l.reserveGas(100n, 1000n, d1, "0xa", 500n), true);
  l.refundGas(80n, "0xa", d0); // yesterday's settlement
  assert.equal(l.registryGas.get("0xa"), 100n);
  assert.equal(l.gasDay.spent, 100n);
  l.refundGas(80n, "0xa", d1); // today's settlement still works
  assert.equal(l.gasDay.spent, 20n);
});

test("FINDING (design): per-registry caps do not bound a Sybil attacker in allowAnyRegistry mode; the fleet budget is the only cap and it locks out legitimate operators", async () => {
  const c = fakeChain(); // fee estimate 1000 > maxFee/2 -> every submit is charged maxFee (100)
  const limits = { ...baseLimits, maxFeeFri: 100n, dailyGasBudgetFri: 1_000n, perRegistryDailyGasFri: 400n, submitsPerSignerPerHour: 1e9 };
  const s = createService({ chain: c, limits, log: () => {}, now: () => NOW, verifySignature: () => true });
  let i = 0;
  const sub = (registry) => s.handle("refill.submit", { registry, signer: "0xabc", redemptionId: hex(BigInt(++i)), amount: "50000000", recipient: KIOSK, expiry: NOW + 300, epoch: "0", sig: { r: "0x1", s: "0x2" } });
  // Attacker deployed three registries of the allowed class (each with its own 400 cap).
  for (const r of ["0xbad1", "0xbad2", "0xbad3"]) for (let k = 0; k < 4; k++) if (c.state.submits.length < 10) await sub(r);
  assert.equal(c.state.submits.length, 10); // 10 x 100 = fleet budget
  await assert.rejects(sub("0x600d"), /gas budget/); // legitimate operator locked out for the day
});

// ---------------------------------------------------------------------------------------------
// Quota / ledger / nonce behaviours.
// ---------------------------------------------------------------------------------------------
test("REGRESSION (R-2): replaying a kiosk's genuine but expired signature does not burn its hourly submit quota", async () => {
  const k = kiosk();
  const c = fakeChain();
  const s = createService({ chain: c, limits: baseLimits, log: () => {}, now: () => NOW }); // real verifier
  // A genuine signature from the past: valid signature, long expired, and (say) already redeemed on chain.
  const old = { redemptionId: "0x1", amount: 50_000_000n, recipient: KIOSK, expiry: NOW - 7200, epoch: 0n };
  const oldSig = k.sign(old);
  c.state.redeemed.add(0x1n);
  for (let i = 0; i < 6; i++) {
    await assert.rejects(s.handle("refill.submit", params(k.signer, { ...old, amount: "50000000", epoch: "0", sig: oldSig })), /expired/);
  }
  // The real kiosk's fresh, valid redemption still goes through.
  const fresh = { redemptionId: "0x2", amount: 50_000_000n, recipient: KIOSK, expiry: NOW + 300, epoch: 0n };
  assert.equal((await s.handle("refill.submit", params(k.signer, { ...fresh, amount: "50000000", epoch: "0", sig: k.sign(fresh) }))).status, "submitted");
  assert.equal(c.state.submits.length, 1);
});

test("REGRESSION (R-3): a DROPPED tx (status lookup throws) is deduplicated briefly, then becomes resubmittable", async () => {
  const c = fakeChain();
  c.txStatus = async () => { throw new Error("Transaction hash not found"); };
  let clock = NOW;
  const s = createService({ chain: c, limits: baseLimits, log: () => {}, now: () => clock, verifySignature: () => true });
  const p = params("0xabc", { sig: { r: "0x1", s: "0x2" } });
  assert.equal((await s.handle("refill.submit", p)).status, "submitted");
  const again = await s.handle("refill.submit", p);
  assert.equal(again.duplicate, true, "within the grace period it is still deduplicated");
  assert.equal(c.state.submits.length, 1);
  clock += 601; // the node still has never heard of the tx
  const third = await s.handle("refill.submit", { ...p, expiry: clock + 300 });
  assert.equal(third.status, "submitted");
  assert.equal(c.state.submits.length, 2, "dropped tx is resubmitted");
});

test("OK: a pending tx (no execution status yet) is deduplicated, a REVERTED one is resubmitted after the chain is re-checked", async () => {
  const c = fakeChain();
  c.txStatus = async () => ({ finality: "RECEIVED", execution: null });
  const s = createService({ chain: c, limits: baseLimits, log: () => {}, now: () => NOW, verifySignature: () => true });
  const p = params("0xabc", { sig: { r: "0x1", s: "0x2" } });
  await s.handle("refill.submit", p);
  assert.equal((await s.handle("refill.submit", p)).duplicate, true);
  assert.equal(c.state.submits.length, 1);
  c.txStatus = async () => ({ finality: "ACCEPTED_ON_L2", execution: "REVERTED" });
  c.state.redeemed.add(0x99n); // ...but meanwhile someone else's tx redeemed it
  const r = await s.handle("refill.submit", p);
  assert.equal(r.status, "redeemed");
  assert.equal(c.state.submits.length, 1, "chain truth wins over the ledger");
});

test("REGRESSION (R-11): an unauthenticated request never triggers a txStatus RPC", async () => {
  const c = fakeChain();
  const s = createService({ chain: c, limits: baseLimits, log: () => {}, now: () => NOW });
  s.deps.ledger.set(`${REG}:0xabc:0x99`, { txHash: "0xdead", at: NOW }); // a real earlier submission
  await assert.rejects(s.handle("refill.submit", params("0xabc", { sig: { r: "0x1", s: "0x2" } })), /bad signature/);
  assert.equal(c.state.txStatusCalls, 0);
});

test("REGRESSION (R-4): after a dropped tx the local nonce resyncs when the node rejects the estimate", async () => {
  const chain = new Chain({ rpcUrl: "http://127.0.0.1:1", chainId: "SN_SEPOLIA", workerAddress: "0x5", workerPrivateKey: "0x1", allowedClassHashes: ["0xabc"], allowedRegistries: [REG] });
  chain.provider.getNonceForAddress = async () => "0x7"; // chain nonce stays 7: our first tx was dropped
  chain.account.estimateInvokeFee = async (_c, o) => {
    if (o.nonce !== 7n) throw new Error("Invalid transaction nonce");
    return { overall_fee: 1n, resourceBounds: {} };
  };
  chain.account.execute = async () => ({ transaction_hash: "0x1" });
  const f = { signer: "0xabc", redemptionId: "0x1", amount: 1n, recipient: KIOSK, expiry: 1n, epoch: 0n };
  const sig = { r: "0x1", s: "0x2" };
  assert.equal((await chain.submitRedeem(REG, f, sig, { maxFeeFri: 10n })).txHash, "0x1");
  assert.equal(chain.localNonce, 8n);
  // One failed estimate clears the local counter, and the next submission uses the node's nonce again.
  await assert.rejects(chain.submitRedeem(REG, f, sig, { maxFeeFri: 10n }), /would revert/);
  assert.equal(chain.localNonce, undefined);
  assert.equal((await chain.submitRedeem(REG, f, sig, { maxFeeFri: 10n })).txHash, "0x1");
});

test("OK: an execute failure resyncs the local nonce from the node", async () => {
  const chain = new Chain({ rpcUrl: "http://127.0.0.1:1", chainId: "SN_SEPOLIA", workerAddress: "0x5", workerPrivateKey: "0x1", allowedClassHashes: ["0xabc"], allowedRegistries: [REG] });
  chain.provider.getNonceForAddress = async () => "0x7";
  chain.account.estimateInvokeFee = async () => ({ overall_fee: 1n, resourceBounds: {} });
  let fail = true;
  chain.account.execute = async () => { if (fail) throw new Error("gateway: invalid nonce"); return { transaction_hash: "0x1" }; };
  const f = { signer: "0xabc", redemptionId: "0x1", amount: 1n, recipient: KIOSK, expiry: 1n, epoch: 0n };
  chain.localNonce = 9n;
  await assert.rejects(chain.submitRedeem(REG, f, { r: "0x1", s: "0x2" }, { maxFeeFri: 10n }), /invalid nonce/);
  assert.equal(chain.localNonce, undefined);
  fail = false;
  await chain.submitRedeem(REG, f, { r: "0x1", s: "0x2" }, { maxFeeFri: 10n });
  assert.equal(chain.localNonce, 8n);
});

// ---------------------------------------------------------------------------------------------
// Signature verification robustness and cross-implementation consistency.
// ---------------------------------------------------------------------------------------------
test("OK: SNIP-12 hash matches the CURRENT Cairo build's vector (registry address moved with the new class hash)", () => {
  // Printed by refill-contracts tests/test_audit.cairo::print_snip12_vector_for_js_cross_check on this build.
  const kioskAddr = "0x" + Buffer.from("kiosk_account").toString("hex");
  const h = redemptionHash({
    registry: "2598840712568210813684582045675057715264693162319580326923852603348444772324",
    chainId: "SN_SEPOLIA", signer: "1234", redemptionId: "777", amount: 50_000_000n, recipient: kioskAddr, expiry: 1_000_600, epoch: 3,
  });
  assert.equal(BigInt(h).toString(), "771437893563929988710349981144508623966509697019362106279259711013413261212");
});

test("OK: verifyRedemptionSignature never throws and rejects every malformed input", () => {
  const k = kiosk();
  const f = { registry: REG, chainId: "SN_SEPOLIA", signer: k.signer, redemptionId: "0x99", amount: 50_000_000n, recipient: KIOSK, expiry: NOW + 300, epoch: 0n };
  const good = k.sign({ redemptionId: "0x99", amount: 50_000_000n, recipient: KIOSK, expiry: NOW + 300, epoch: 0n });
  assert.equal(verifyRedemptionSignature(f, good), true);
  const ORDER = 0x0800000000000010ffffffffffffffffb781126dcae7b2321e66a241adc64d2fn;
  // (r, n - s) is also a valid STARK signature (lowS not enforced), matching Cairo's check_ecdsa_signature.
  assert.equal(verifyRedemptionSignature(f, { r: good.r, s: hex(ORDER - BigInt(good.s)) }), true);
  const junk = [
    undefined, null, {}, { r: "zz", s: "0x1" }, { r: "0x0", s: good.s }, { r: good.r, s: "0x0" },
    { r: hex(ORDER), s: good.s }, { r: good.r, s: hex(ORDER) }, { r: "0x" + "f".repeat(64), s: good.s },
    { r: good.r, s: "0x" + "f".repeat(70) }, { r: 1.5, s: 2 }, { r: "0x1".repeat(5000), s: good.s },
  ];
  for (const sig of junk) assert.equal(verifyRedemptionSignature(f, sig), false, `accepted ${JSON.stringify(sig)?.slice(0, 40)}`);
  const badFields = [
    { ...f, signer: "0x" + "f".repeat(64) }, { ...f, signer: "0x1" }, { ...f, signer: "0x0" }, { ...f, amount: "abc" },
    { ...f, recipient: undefined }, { ...f, epoch: -1n }, { ...f, chainId: 12 },
  ];
  for (const bf of badFields) assert.equal(verifyRedemptionSignature(bf, good), false);
  // A valid signature on the wrong key or wrong field is invalid.
  assert.equal(verifyRedemptionSignature({ ...f, signer: kiosk().signer }, good), false);
  assert.equal(verifyRedemptionSignature({ ...f, expiry: NOW + 301 }, good), false);
});

test("OK: expiry window constants are inside the contract's MAX_TTL with slack (3500 < 3600, config TTL <= 3000)", async () => {
  const c = fakeChain();
  const s = createService({ chain: c, limits: baseLimits, log: () => {}, now: () => NOW, verifySignature: () => true });
  await s.handle("refill.submit", params("0xabc", { expiry: NOW + 3500, sig: { r: "0x1", s: "0x2" } }));
  await assert.rejects(s.handle("refill.submit", params("0xabc", { redemptionId: "0x98", expiry: NOW + 3501, sig: { r: "0x1", s: "0x2" } })), /expiry too far/);
  await assert.rejects(s.handle("refill.submit", params("0xabc", { redemptionId: "0x97", expiry: NOW + 29, sig: { r: "0x1", s: "0x2" } })), /expired/);
});

test("OK: refill.status / machineView expose the generation; a stale machine is refused by propose and submit", async () => {
  const c = fakeChain();
  c.readFlags = async () => ({ paused: false, generation: 2 });
  const s = createService({ chain: c, limits: baseLimits, log: () => {}, now: () => NOW, verifySignature: () => true });
  const st = await s.handle("refill.status", { registry: REG, signer: "0xabc" });
  assert.equal(st.machine.generation, 0);
  assert.equal(st.eligibleNow, true); // informational only: status does not consult the registry flags
  await assert.rejects(s.handle("refill.propose", { registry: REG, signer: "0xabc" }), /no refills left/);
  await assert.rejects(s.handle("refill.submit", params("0xabc", { sig: { r: "0x1", s: "0x2" } })), /no refills left/);
  assert.equal(c.state.submits.length, 0);
});
