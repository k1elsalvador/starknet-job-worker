import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hash } from "starknet";
import { deriveFromMnemonic } from "../../../tools/kiosk-reference/derive.js";
import { outsideTypedData, outsideHash, signOutside } from "../../../tools/kiosk-reference/outside.js";
import { checkSwapCalls, checkBridgeCalls } from "../../../tools/kiosk-reference/convert-checks.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/conversion.json", import.meta.url)));
const M1 = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const asCalls = (cs) => cs.map((c) => ({ to: c.contractAddress, selector: hash.getSelectorFromName(c.entrypoint), calldata: c.calldata }));
const swapCalls = () => asCalls(fx.avnu.calls);
const btcUsd = 77000, usdcAmount = BigInt(fx.avnu.sellAmount);
const sats = BigInt(fx.garden.record.source_swap.amount);
const bridge = () => {
  const c = fx.garden.create;
  return {
    calls: [
      { to: c.approval_transaction.to, selector: c.approval_transaction.selector, calldata: [c.approval_transaction.calldata[0], "0x" + sats.toString(16), "0x0"] },
      { to: c.initiate_transaction.to, selector: c.initiate_transaction.selector, calldata: c.initiate_transaction.calldata },
    ],
    order: { ...fx.garden.record, order_id: c.order_id },
  };
};
const bctx = (o) => ({ account: fx.account, sats, order: o, btcDeposit: fx.garden.record.destination_swap.redeemer });

test("outside-execution hash is pinned (M1 account, fixed inputs)", () => {
  const k = deriveFromMnemonic(M1);
  const td = outsideTypedData("SN_MAIN", { nonce: "0x1234", executeAfter: 1000, executeBefore: 2000,
    calls: [{ to: "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", selector: hash.getSelectorFromName("transfer"), calldata: [k.account, "1", "0"] }] });
  const h = outsideHash(k.account, td);
  assert.match(h, /^0x[0-9a-f]+$/);
  assert.equal(h, outsideHash(k.account, td));
  const sig = signOutside(k.accountPrivateKey, k.account, td);
  assert.ok(sig.r && sig.s);
  assert.equal(h, "0x513fdb3ea047c097796c6831e90cd1ab12f8cae564b0aff14bcd40d26a8b11c");
});

test("swap: the real AVNU build passes", () => {
  assert.ok(checkSwapCalls(swapCalls(), { account: fx.account, usdcAmount, btcUsd }));
});
test("swap: every tampering is rejected", () => {
  const ctx = { account: fx.account, usdcAmount, btcUsd };
  const mut = (fn) => { const c = structuredClone(fx.avnu.calls); fn(c); return asCalls(c); };
  assert.throws(() => checkSwapCalls(mut((c) => (c[1].calldata[8] = "0xdead")), ctx), /beneficiary/);
  assert.throws(() => checkSwapCalls(mut((c) => (c[1].calldata[3] = "0x1")), ctx), /strkBTC/);
  assert.throws(() => checkSwapCalls(mut((c) => (c[1].calldata[6] = "0x1")), ctx), /minimum output/);
  assert.throws(() => checkSwapCalls(mut((c) => (c[0].calldata[0] = "0xdead")), ctx), /router/);
  assert.throws(() => checkSwapCalls(mut((c) => (c[0].calldata[1] = "0xffffff")), ctx), /exactly/);
  assert.throws(() => checkSwapCalls(mut((c) => (c[1].calldata[9] = "0x64")), ctx), /integrator/);
  assert.throws(() => checkSwapCalls(mut((c) => c.push(c[0])), ctx), /exactly 2/);
});

test("bridge: the real Garden order passes", () => {
  const b = bridge();
  assert.ok(checkBridgeCalls(b.calls, bctx(b.order)));
});
test("bridge: every tampering is rejected", () => {
  const run = (mutCalls, mutOrder) => {
    const b = structuredClone(bridge());
    mutCalls?.(b.calls); mutOrder?.(b.order);
    return () => checkBridgeCalls(b.calls, bctx(b.order));
  };
  assert.throws(run(null, (o) => (o.destination_swap.redeemer = "bc1qattacker0000000000000000000000000000")), /deposit address/);
  assert.throws(run((c) => (c[1].calldata[0] = "0xdead")), /does not match the order/);
  assert.throws(run((c) => (c[1].calldata[2] = "0x1")), /does not match the order/);
  assert.throws(run((c) => (c[1].calldata[4] = "0x1")), /does not match the order/);
  assert.throws(run((c) => (c[0].calldata[0] = "0xdead")), /approve must be exactly/);
  assert.throws(run((c) => (c[0].calldata[1] = "0xffffffffffffffffffffffffffffffff")), /approve must be exactly/);
  assert.throws(run((c) => (c[1].to = "0xdead")), /HTLC\.initiate/);
  assert.throws(run(null, (o) => (o.source_swap.htlc_address = "0xdead")), /pinned HTLC/);
  assert.throws(run(null, (o) => (o.destination_swap.amount = "1000")), /net BTC/);
  assert.throws(run(null, (o) => (o.source_swap.initiator = "0xdead")), /our account/);
});
