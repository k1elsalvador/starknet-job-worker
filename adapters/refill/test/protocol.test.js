import test from "node:test";
import assert from "node:assert/strict";
import { redemptionHash, parseU128 } from "starknet-worker-protocol";

// Vector produced by refill-contracts (Cairo `redemption_hash` under snforge, chain SN_SEPOLIA).
test("SNIP-12 hash matches the Cairo contract", () => {
  const kiosk = "0x" + Buffer.from("kiosk_account").toString("hex");
  const h = redemptionHash({
    registry: "1870223149319389668473905394488463030892059172586309260945322563556047925702",
    chainId: "SN_SEPOLIA", signer: "1234", redemptionId: "777", amount: 50_000_000n,
    recipient: kiosk, expiry: 1_000_600, epoch: 3,
  });
  assert.equal(BigInt(h).toString(), "535985014872557819795250610893489582101152690760500235788347708039573621195");
});

test("parseU128 rejects junk and overflow", () => {
  assert.throws(() => parseU128("abc", "x"));
  assert.throws(() => parseU128(String(1n << 128n), "x"));
  assert.throws(() => parseU128("-1", "x"));
  assert.equal(parseU128("50000000", "x"), 50_000_000n);
});
