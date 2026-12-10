// convert.* through the service with a fake chain and a fake fetch replaying a captured mainnet
// conversion (fixtures/conversion.json). No network, no transactions.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ec } from "starknet";
import { getChainConstants } from "starknet-worker-protocol";
import { createService } from "../service.js";
import { Limiter } from "../../../core/limiter.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/conversion.json", import.meta.url)));
const C = getChainConstants("SN_MAIN");
const ACCOUNT = fx.account;
const REG = "0x1234";
const SIGNER = "0xabc";
const BTC = fx.garden.record.destination_swap.redeemer;
const NOW = 1_800_000_000;
const PRIV = "0x" + "1f".repeat(31);
const PUB = ec.starkCurve.getStarkKey(PRIV);

function setup({ recipient = ACCOUNT, usdc = BigInt(fx.avnu.sellAmount), strkbtc = 0n } = {}) {
  const fetched = [];
  const submits = [];
  const balances = { [BigInt(C.tokens.usdc.address)]: usdc, [BigInt(C.tokens.strkbtc.address)]: strkbtc };
  const chain = {
    account: { address: "0x5" },
    provider: { async getClassHashAt() { return "0x1"; } },
    async assertRegistryAllowed(r) { if (BigInt(r) !== BigInt(REG)) throw new Error("registry not allowed"); },
    async readMachine() { return { exists: true, recipient, amount: 1n, remaining: 1, minInterval: 0, lastRelease: 0, epoch: 0n, generation: 0 }; },
    async call(to, entry) {
      if (entry === "balance_of") return [balances[BigInt(to)] ?? 0n, 0n];
      if (entry === "get_public_key") return [PUB];
      throw new Error(`unexpected call ${entry}`);
    },
    async submit(calls, o) { submits.push({ calls, o }); return { txHash: "0xc0ffee", estimatedFeeFri: 1n, maxCostFri: 2n }; },
    async txStatus() { return { finality: "ACCEPTED_ON_L2", execution: "SUCCEEDED" }; },
  };
  const fetch = async (url, init = {}) => {
    fetched.push({ url, method: init.method ?? "GET" });
    const json = (body, status = 200) => ({ status, json: async () => body });
    if (url.includes("/swap/v2/quotes")) return json([{ quoteId: "q1", buyAmount: fx.avnu.buyAmount }]);
    if (url.includes("/swap/v2/build")) return json({ calls: fx.avnu.calls });
    if (url.includes("/quote?")) return json({ result: [{ solver_id: "solver", destination: { amount: fx.garden.record.destination_swap.amount } }] });
    if (url.endsWith("/orders") && init.method === "POST") return json({ status: "Ok", result: { order_id: fx.garden.create.order_id } });
    if (url.includes("/orders/")) return json({ result: fx.garden.record });
    return json(null, 404);
  };
  const submitted = [];
  const svc = createService({
    chain, limits: { maxFeeFri: 10n ** 16n, dailyGasBudgetFri: 10n ** 18n, proposalTtlSeconds: 600 }, log: () => {}, now: () => NOW,
    limiter: new Limiter(), onSubmitted: (r) => submitted.push(r),
    convert: { constants: C, fetch, config: {} },
  });
  return { svc, fetched, submits, submitted };
}

const sign = (hash) => {
  const s = ec.starkCurve.sign(BigInt(hash).toString(16).padStart(64, "0"), PRIV);
  return { r: "0x" + s.r.toString(16), s: "0x" + s.s.toString(16) };
};

test("convert.propose is gated to registered machine recipients (R2.6) before any upstream call", async () => {
  const s = setup({ recipient: "0x999" });
  await assert.rejects(s.svc.handle("convert.propose", { account: ACCOUNT, stage: "swap", registry: REG, signer: SIGNER }), /not a registered machine recipient/);
  await assert.rejects(s.svc.handle("convert.propose", { account: ACCOUNT, stage: "swap" }), /registry and signer are required/);
  await assert.rejects(s.svc.handle("convert.propose", { account: ACCOUNT, stage: "swap", registry: "0x9", signer: SIGNER }), /registry not allowed/);
  await assert.rejects(s.svc.handle("convert.deploy.propose", { account: ACCOUNT, publicKey: PUB, registry: REG, signer: "0x1" }), /not a registered machine recipient/);
  assert.deepEqual(s.fetched, [], "strangers cannot make the worker call AVNU or Garden");
});

test("convert.status is a public read", async () => {
  const s = setup();
  const st = await s.svc.handle("convert.status", { account: ACCOUNT });
  assert.equal(st.stage, "swap");
  assert.equal(st.deployed, true);
});

test("swap: propose -> kiosk signs -> submit relays exactly the proposed outside execution", async () => {
  const s = setup();
  const p = await s.svc.handle("convert.propose", { account: ACCOUNT, stage: "swap", registry: REG, signer: SIGNER });
  assert.equal(p.outside.calls.length, 2);
  assert.equal(p.outside.caller, "0x5", "only this worker may execute it");
  // A changed outside (e.g. a different call) is not relayed: the worker is not a free gas relay.
  const tampered = { ...p.outside, calls: [p.outside.calls[0]] };
  await assert.rejects(s.svc.handle("convert.submit", { account: ACCOUNT, stage: "swap", outside: tampered, signature: sign(p.hash) }), /no matching proposal/);
  await assert.rejects(s.svc.handle("convert.submit", { account: ACCOUNT, stage: "swap", outside: p.outside, signature: { r: "0x1", s: "0x2" } }), /bad signature/);
  assert.equal(s.submits.length, 0, "no gas spent on a bad signature");
  const r = await s.svc.handle("convert.submit", { account: ACCOUNT, stage: "swap", outside: p.outside, signature: sign(p.hash) });
  assert.deepEqual(r, { status: "submitted", txHash: "0xc0ffee" });
  assert.equal(s.submits[0].calls.entrypoint, "execute_from_outside_v2");
  assert.equal(BigInt(s.submits[0].calls.contractAddress), BigInt(ACCOUNT));
  assert.equal(s.submitted[0].result.op, "convert.swap");
  const again = await s.svc.handle("convert.submit", { account: ACCOUNT, stage: "swap", outside: p.outside, signature: sign(p.hash) });
  assert.equal(again.txHash, "0xc0ffee");
  assert.equal(again.duplicate, true);
  assert.equal(s.submits.length, 1, "replay of the same signed outside is not re-sent");
  assert.deepEqual(await s.svc.handle("convert.result", { account: ACCOUNT, stage: "swap" }), { done: true, txHash: "0xc0ffee" });
});

test("bridge: the Garden order is checked and the unlimited approval becomes the exact amount", async () => {
  const sats = BigInt(fx.garden.record.source_swap.amount);
  const s = setup({ usdc: 0n, strkbtc: sats });
  const p = await s.svc.handle("convert.propose", { account: ACCOUNT, stage: "bridge", btcDeposit: BTC, registry: REG, signer: SIGNER });
  assert.equal(p.gardenOrderId, fx.garden.create.order_id);
  const [approve, initiate] = p.outside.calls;
  assert.equal(BigInt(approve.calldata[0]), BigInt(C.garden.htlc));
  assert.equal(BigInt(approve.calldata[1]), sats);
  assert.equal(BigInt(initiate.to), BigInt(C.garden.htlc));
  await assert.rejects(
    s.svc.handle("convert.propose", { account: ACCOUNT, stage: "bridge", btcDeposit: "bc1qlfmsxtcaf5f9f6k4g4vcng88tp88g8atl2c5zz", registry: REG, signer: SIGNER }),
    /BTC destination|deposit|btc/i,
  );
});
