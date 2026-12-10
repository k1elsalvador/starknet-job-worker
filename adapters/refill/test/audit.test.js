// AUDIT TESTS: audit findings are fixed; former FINDING tests are now regressions.
import test from "node:test";
import assert from "node:assert/strict";
import { createService } from "../service.js";
import { Limiter } from "../limits.js";
import { Chain } from "../chain.js";
import { parseUint, redemptionHash, verifyRedemptionSignature, hex } from "starknet-worker-protocol";
import { ec } from "starknet";

const REG = "0x1234";
const SIGNER = "0xabc";
const KIOSK = "0x777";
const NOW = 2_000_000;

function fakeChain(overrides = {}) {
  const state = {
    machine: { amount: 50_000_000n, recipient: KIOSK, remaining: 3, minInterval: 86400, lastRelease: 0, epoch: 0n, exists: true },
    recipientLast: 0, redeemed: new Set(), submits: [], ...overrides,
  };
  return {
    state, chainId: "SN_SEPOLIA",
    async assertRegistryAllowed() {},
    async readMachine() { return state.machine; },
    async lastReleaseTo() { return state.recipientLast; },
    async readFlags() { return { paused: state.paused ?? false, generation: state.generation ?? 0 }; },
    async readTreasury() { return { owner: "0x1", token: "0x2", balance: 10n ** 10n, allowance: 10n ** 10n }; },
    async isRedeemed(_r, _s, id) { return state.redeemed.has(BigInt(id)); },
    async submitRedeem(...args) { state.submits.push(args); return { txHash: "0xdead", estimatedFeeFri: 1000n }; },
    account: { address: "0x5" }, allowedClassHashes: new Set(["0xabc"]),
    async gasBalance() { return 42n; },
    async txStatus() { return { finality: "ACCEPTED_ON_L2", execution: "REVERTED" }; },
  };
}
const limits = { proposalTtlSeconds: 600, maxFeeFri: 10n ** 16n, dailyGasBudgetFri: 10n ** 18n, submitsPerSignerPerHour: 6 };
const svc = (chain, l = limits) => createService({ chain, limits: l, log: () => {}, now: () => NOW, verifySignature: () => true });
const submitParams = (over = {}) => ({
  registry: REG, signer: SIGNER, redemptionId: "0x99", amount: "50000000", recipient: KIOSK,
  expiry: NOW + 300, epoch: "0", sig: { r: "0x1", s: "0x2" }, ...over,
});

test("REGRESSION: garbage signatures never consume a kiosk's submit quota", async () => {
  const c = fakeChain();
  const s = createService({ chain: c, limits, log: () => {}, now: () => NOW }); // real verifier
  for (let i = 0; i < 20; i++) {
    await assert.rejects(s.handle("refill.submit", submitParams({ redemptionId: String(0x500 + i), sig: { r: "0x1", s: "0x2" } })), /bad signature/);
  }
  assert.equal(c.state.submits.length, 0);
  assert.equal(s.deps.limiter.hits.size, 0, "no limiter state created by unauthenticated junk");
});

test("REGRESSION: a genuinely signed redemption verifies, a tampered one does not", () => {
  const priv = ec.starkCurve.utils.randomPrivateKey();
  const signer = hex(BigInt(ec.starkCurve.getStarkKey(priv)));
  const f = { registry: REG, chainId: "SN_SEPOLIA", signer, redemptionId: "0x99", amount: 50_000_000n, recipient: KIOSK, expiry: NOW + 300, epoch: 0n };
  const sg = ec.starkCurve.sign(redemptionHash(f).replace(/^0x/, ""), priv);
  const sig = { r: hex(sg.r), s: hex(sg.s) };
  assert.equal(verifyRedemptionSignature(f, sig), true);
  assert.equal(verifyRedemptionSignature({ ...f, amount: 51_000_000n }, sig), false);
  assert.equal(verifyRedemptionSignature({ ...f, recipient: "0x778" }, sig), false);
  assert.equal(verifyRedemptionSignature(f, { r: "0x0", s: "0x0" }), false);
  assert.equal(verifyRedemptionSignature(f, { r: "0x1", s: "0x2" }), false);
});

test("REGRESSION: empty allowedRegistries refuses to start unless allowAnyRegistry is explicit", async () => {
  const { loadConfig } = await import("../config.js");
  const { writeFileSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "cfg-"));
  const base = { identity: { nsec: "x" }, starknet: { rpcUrl: "http://x", chainId: "SN_SEPOLIA", workerAddress: "0x5", allowedClassHashes: ["0x1"] } };
  const { nip19, generateSecretKey } = await import("nostr-tools");
  const env = { STARKNET_WORKER_PRIVATE_KEY: "0x1", REFILL_NSEC: nip19.nsecEncode(generateSecretKey()) };
  const write = (o) => { const p = join(dir, "c.json"); writeFileSync(p, JSON.stringify(o)); return p; };
  assert.throws(() => loadConfig(write(base), env), /allowedRegistries is empty/);
  assert.doesNotThrow(() => loadConfig(write({ ...base, starknet: { ...base.starknet, allowAnyRegistry: true } }), env));
  assert.doesNotThrow(() => loadConfig(write({ ...base, starknet: { ...base.starknet, allowedRegistries: ["0x1234"] } }), env));
  assert.throws(() => loadConfig(write({ ...base, starknet: { ...base.starknet, allowedRegistries: ["0x1"] }, limits: { proposalTtlSeconds: 3500 } }), env), /proposalTtlSeconds/);
});

test("REGRESSION: flooding the limiter with fresh keys no longer resets a victim's window", () => {
  const l = new Limiter();
  assert.equal(l.allow("submit:victim", 1, 60_000, 1000), true);
  assert.equal(l.allow("submit:victim", 1, 60_000, 1001), false);
  for (let i = 0; i <= 25000; i++) l.allow(`nostr:${i}`, 20, 60_000, 1002);
  assert.equal(l.allow("submit:victim", 1, 60_000, 1003), false, "victim still limited");
  // starknet-job-worker (M2): LRU per key prefix instead of failing closed for every new key.
  assert.equal(l.allow("nostr:brand-new", 20, 60_000, 1003), true, "a new key is served under flood (LRU, never fail-closed)");
  assert.ok(l.hits.size <= 20000 + 1, "memory stays bounded");
  assert.equal(l.allow("nostr:later", 20, 60_000, 1002 + 61_000), true, "recovers once windows expire");
});

test("REGRESSION: per-registry daily gas cap stops one registry from using the whole fleet budget", async () => {
  const c = fakeChain();
  const s = svc(c, { ...limits, maxFeeFri: 100n, dailyGasBudgetFri: 10_000n, perRegistryDailyGasFri: 400n, submitsPerSignerPerHour: 1000 });
  // fakeChain reports an estimated fee of 1000 > maxFee/2, so each submit is charged maxFee (100).
  for (let i = 0; i < 4; i++) await s.handle("refill.submit", submitParams({ redemptionId: String(0x700 + i) }));
  await assert.rejects(s.handle("refill.submit", submitParams({ redemptionId: "0x799" })), /gas budget/);
});

test("REGRESSION: the gas reservation settles to the real estimate, not the cap", async () => {
  const c = fakeChain();
  c.submitRedeem = async (...a) => { c.state.submits.push(a); return { txHash: "0xdead", estimatedFeeFri: 10n }; };
  const s = svc(c, { ...limits, maxFeeFri: 1000n, dailyGasBudgetFri: 2000n, submitsPerSignerPerHour: 1000, perRegistryDailyGasFri: 2000n });
  for (let i = 0; i < 50; i++) await s.handle("refill.submit", submitParams({ redemptionId: String(0x800 + i) }));
  assert.equal(c.state.submits.length, 50); // 50 x (2 x 10) = 1000 <= 2000
});

test("REGRESSION: a redemption whose tx reverted can be resubmitted", async () => {
  const c = fakeChain();
  const s = svc(c);
  assert.equal((await s.handle("refill.submit", submitParams())).status, "submitted");
  // txStatus (fake) reports REVERTED, and the chain says it is not redeemed.
  const b = await s.handle("refill.submit", submitParams());
  assert.notEqual(b.duplicate, true);
  assert.equal(c.state.submits.length, 2);
});

test("REGRESSION: a successful tx stays deduplicated", async () => {
  const c = fakeChain();
  c.txStatus = async () => ({ finality: "ACCEPTED_ON_L2", execution: "SUCCEEDED" });
  const s = svc(c);
  await s.handle("refill.submit", submitParams());
  const b = await s.handle("refill.submit", submitParams());
  assert.equal(b.duplicate, true);
  assert.equal(c.state.submits.length, 1);
});

test("registry pause / revoke_all generation make the worker refuse before spending gas", async () => {
  const p = fakeChain({ paused: true });
  await assert.rejects(svc(p).handle("refill.submit", submitParams()), /paused/);
  await assert.rejects(svc(p).handle("refill.propose", { registry: REG, signer: SIGNER }), /paused/);
  const g = fakeChain({ generation: 1 }); // machine.generation is 0 -> disarmed by revoke_all
  await assert.rejects(svc(g).handle("refill.submit", submitParams()), /no refills left/);
  await assert.rejects(svc(g).handle("refill.propose", { registry: REG, signer: SIGNER }), /no refills left/);
  assert.equal(p.state.submits.length + g.state.submits.length, 0);
});

test("worker refuses expiry beyond the contract's one-hour cap and unfunded treasuries", async () => {
  await assert.rejects(svc(fakeChain()).handle("refill.submit", submitParams({ expiry: NOW + 3600 })), /expiry too far/);
  const c = fakeChain();
  c.readTreasury = async () => ({ owner: "0x1", token: "0x2", balance: 10n, allowance: 10n ** 10n });
  await assert.rejects(svc(c).handle("refill.submit", submitParams()), /treasury cannot fund/);
  assert.equal(c.state.submits.length, 0);
});

test("rapid back-to-back submissions use increasing nonces", async () => {
  const chain = new Chain({ rpcUrl: "http://127.0.0.1:1", chainId: "SN_SEPOLIA", workerAddress: "0x5", workerPrivateKey: "0x1", allowedClassHashes: ["0xabc"], allowedRegistries: [REG] });
  const used = [];
  chain.provider.getNonceForAddress = async () => "0x7"; // node still reports 7 (first tx not yet in a block)
  chain.account.estimateInvokeFee = async () => ({ overall_fee: 1n, resourceBounds: {} });
  chain.account.execute = async (_c, o) => { used.push(o.nonce); return { transaction_hash: "0x1" }; };
  const f = { signer: SIGNER, redemptionId: "0x1", amount: 1n, recipient: KIOSK, expiry: 1n, epoch: 0n };
  await Promise.all([1, 2, 3].map(() => chain.submitRedeem(REG, f, { r: "0x1", s: "0x2" }, { maxFeeFri: 10n })));
  assert.deepEqual(used, [7n, 8n, 9n]);
});

test("an RPC failure fetching the nonce is surfaced, never treated as nonce 0", async () => {
  const chain = new Chain({ rpcUrl: "http://127.0.0.1:1", chainId: "SN_SEPOLIA", workerAddress: "0x5", workerPrivateKey: "0x1", allowedClassHashes: ["0xabc"], allowedRegistries: [REG] });
  chain.provider.getNonceForAddress = async () => { throw new Error("rpc down"); };
  await assert.rejects(chain.submitRedeem(REG, { signer: SIGNER, redemptionId: "0x1", amount: 1n, recipient: KIOSK, expiry: 1n, epoch: 0n }, { r: "0x1", s: "0x2" }, { maxFeeFri: 10n }), /rpc down/);
});

test("OK: fee cap is enforced against the overhead-inclusive overall_fee and blocks execute", async () => {
  const chain = new Chain({ rpcUrl: "http://127.0.0.1:1", chainId: "SN_SEPOLIA", workerAddress: "0x5", workerPrivateKey: "0x1", allowedClassHashes: ["0xabc"], allowedRegistries: [] });
  let executed = 0;
  chain.provider.getNonceForAddress = async () => "0x1";
  chain.account.estimateInvokeFee = async () => ({ overall_fee: 11n, resourceBounds: {} });
  chain.account.execute = async () => { executed++; return { transaction_hash: "0x1" }; };
  const f = { signer: SIGNER, redemptionId: "0x1", amount: 1n, recipient: KIOSK, expiry: 1n, epoch: 0n };
  await assert.rejects(chain.submitRedeem(REG, f, { r: "0x1", s: "0x2" }, { maxFeeFri: 10n }), /fee above worker cap/);
  assert.equal(executed, 0);
  const ok = await chain.submitRedeem(REG, f, { r: "0x1", s: "0x2" }, { maxFeeFri: 11n });
  assert.equal(ok.txHash, "0x1");
});

test("OK: calldata is 8 single-felt words in contract order (u128/u64 are not split)", () => {
  const chain = new Chain({ rpcUrl: "http://127.0.0.1:1", chainId: "SN_SEPOLIA", workerAddress: "0x5", workerPrivateKey: "0x1", allowedClassHashes: ["0xabc"], allowedRegistries: [] });
  const call = chain.redeemCall(REG, { signer: "0xabc", redemptionId: "0x99", amount: 50_000_000n, recipient: KIOSK, expiry: 2_000_300n, epoch: 0n }, { r: "0x1", s: "0x2" });
  assert.deepEqual(call.calldata, ["0xabc", "0x99", "0x2faf080", "0x777", "0x1e85ac", "0x0", "0x1", "0x2"]);
});

test("OK: parseUint rejects floats, negatives, booleans, bare 0x and values above the field", () => {
  for (const bad of [1.5, -1, true, null, undefined, "0x", "", " 1", "1e3", "+1", String((1n << 251n) + 17n * (1n << 192n) + 1n)]) {
    assert.throws(() => parseUint(bad, "x"), `should reject ${String(bad)}`);
  }
  assert.equal(parseUint("0x0A", "x"), 10n);
  assert.equal(parseUint(7, "x"), 7n);
});

test("OK: redemption hash binds registry, chain, signer, id, amount, recipient, expiry and epoch", () => {
  const base = { registry: REG, chainId: "SN_SEPOLIA", signer: SIGNER, redemptionId: "0x99", amount: 50_000_000n, recipient: KIOSK, expiry: NOW + 300, epoch: 0n };
  const h0 = redemptionHash(base);
  for (const [k, v] of Object.entries({ registry: "0x1235", chainId: "SN_MAIN", signer: "0xabd", redemptionId: "0x98", amount: 50_000_001n, recipient: "0x778", expiry: NOW + 301, epoch: 1n })) {
    assert.notEqual(redemptionHash({ ...base, [k]: v }), h0, `field ${k} not bound`);
  }
});
