// Testnet drip (`faucet.drip`): what it sends, the limits, and that it is Sepolia + mock tokens only.
import test from "node:test";
import assert from "node:assert/strict";
import { createFaucet, parseFaucet } from "../faucet.js";

const STRK = "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const USDC = "0x68b";
const REG = "0x5ee";
const USER = "0x25c49e4faf27d9cf944281498e0c1c54027b5b530b596cbfe4c6383419abee9";
const E18 = 10n ** 18n;

function setup({ gas = 3n * E18, balances = {}, perHour = 10 } = {}) {
  const sent = [];
  const chain = {
    async registryInfo() {
      return { tokenIn: USDC };
    },
    async balanceOf(token, who) {
      return balances[`${BigInt(token)}:${BigInt(who)}`] ?? 0n;
    },
    async gasBalance() {
      return gas;
    },
    async submit(calls) {
      sent.push(calls);
      return { txHash: `0x${sent.length}` };
    },
  };
  const kv = new Map();
  const counts = new Map();
  const limiter = {
    allow(key, max) {
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return n <= max;
    },
  };
  const settings = parseFaucet({ perHour }, { chainId: "SN_SEPOLIA", routes: "mock" });
  const f = createFaucet({ settings, chain, strk: STRK, registry: REG, ledger: { get: (k) => kv.get(k), set: (k, v) => kv.set(k, v) }, limiter, maxFeeFri: E18 / 2n });
  return { f, sent };
}

test("a new address gets 1000 test USDC and 0.5 STRK in one transaction, once", async () => {
  const { f, sent } = setup();
  const r = await f.drip({ address: USER }, { pubkey: "a" });
  assert.equal(r.status, "sent");
  assert.equal(sent.length, 1);
  const [mint, transfer] = sent[0];
  assert.equal(mint.entrypoint, "mint");
  assert.equal(mint.contractAddress, USDC);
  assert.equal(BigInt(mint.calldata[1]), 1000_000000n);
  assert.equal(transfer.entrypoint, "transfer");
  assert.equal(BigInt(transfer.calldata[1]), E18 / 2n);
  // the same address again, even from another device: no second drip
  assert.deepEqual(await f.drip({ address: USER }, { pubkey: "b" }), { status: "already", txHash: "0x1" });
  assert.equal(sent.length, 1);
});

test("only what is missing is sent", async () => {
  const { f, sent } = setup({ balances: { [`${BigInt(STRK)}:${BigInt(USER)}`]: E18 } });
  await f.drip({ address: USER });
  assert.deepEqual(sent[0].map((c) => c.entrypoint), ["mint"]);
  const both = setup({ balances: { [`${BigInt(STRK)}:${BigInt(USER)}`]: E18, [`${BigInt(USDC)}:${BigInt(USER)}`]: 5000_000000n } });
  assert.deepEqual(await both.f.drip({ address: USER }), { status: "not_needed" });
  assert.equal(both.sent.length, 0);
});

test("limits: one per requester per hour, a total per hour, and a STRK reserve for the buys", async () => {
  const { f } = setup({ perHour: 2 });
  await f.drip({ address: "0x111" }, { pubkey: "a" });
  await assert.rejects(f.drip({ address: "0x222" }, { pubkey: "a" }), /rate limited/);
  await f.drip({ address: "0x333" }, { pubkey: "c" });
  await assert.rejects(f.drip({ address: "0x444" }, { pubkey: "d" }), /busy/);
  const poor = setup({ gas: 2n * E18 }); // 0.5 sent + 1.5 reserve + 0.5 fee cap > 2
  await assert.rejects(poor.f.drip({ address: USER }), /out of STRK/);
  assert.equal(poor.sent.length, 0);
});

test("bad addresses are refused before any chain call", async () => {
  const { f, sent } = setup();
  await assert.rejects(f.drip({ address: "0x0" }), /not a Starknet address/);
  await assert.rejects(f.drip({ address: "nope" }));
  await assert.rejects(f.drip({}));
  assert.equal(sent.length, 0);
});

test("the drip is off by default and refused outside Sepolia mock tokens", () => {
  assert.equal(parseFaucet(undefined, { chainId: "SN_SEPOLIA", routes: "mock" }), null);
  assert.equal(parseFaucet({ enabled: false }, { chainId: "SN_SEPOLIA", routes: "mock" }), null);
  assert.throws(() => parseFaucet({}, { chainId: "SN_MAIN", routes: "avnu" }), /SN_SEPOLIA/);
  assert.throws(() => parseFaucet({}, { chainId: "SN_SEPOLIA", routes: "avnu" }), /mock/);
  assert.throws(() => parseFaucet({ strkFri: "0.5" }, { chainId: "SN_SEPOLIA", routes: "mock" }), /integer/);
});
