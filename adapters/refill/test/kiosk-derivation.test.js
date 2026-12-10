import test from "node:test";
import assert from "node:assert/strict";
import { ec, hash, shortString } from "starknet";
import { deriveFromMnemonic, REFILL_PATH } from "../../../tools/kiosk-reference/derive.js";
import { redemptionHash, verifyRedemptionSignature, hex } from "starknet-worker-protocol";

const M1 = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const M2 = "legal winner thank year wave sausage worth useful legal winner thank yellow";

test("derivation is deterministic and the path is the documented one", () => {
  assert.equal(REFILL_PATH, "m/2645'/1195502025'/1270584441'/0'/0'/0");
  assert.deepEqual(deriveFromMnemonic(M1), deriveFromMnemonic(M1));
  assert.notEqual(deriveFromMnemonic(M1).publicKey, deriveFromMnemonic(M2).publicKey);
});

test("private key is a valid in-range STARK key and the public key matches", () => {
  const k = deriveFromMnemonic(M1);
  const n = BigInt("0x0800000000000010ffffffffffffffffb781126dcae7b2321e66a241adc64d2f");
  assert.ok(BigInt(k.privateKey) > 0n && BigInt(k.privateKey) < n);
  assert.equal(BigInt(ec.starkCurve.getStarkKey(k.privateKey)), BigInt(k.publicKey));
});

test("a derived key signs a redemption that the worker's verifier (and so the contract) accepts", () => {
  const k = deriveFromMnemonic(M1);
  const f = { registry: "0x1234", chainId: "SN_MAIN", signer: k.publicKey, redemptionId: "0x99", amount: 50_000_000n, recipient: k.account, expiry: 2_000_300, epoch: 0n };
  const s = ec.starkCurve.sign(redemptionHash(f).replace(/^0x/, ""), k.privateKey);
  assert.equal(verifyRedemptionSignature(f, { r: hex(s.r), s: hex(s.s) }), true);
});

test("PINNED VECTORS (kiosk implementations must match these exactly)", () => {
  assert.deepEqual(deriveFromMnemonic(M1), {
    privateKey: "0x698c727f15b326faebd0b9f4ab7a63e7c8634fcfa2ee91cc656211683d6f5ba",
    publicKey: "0x7314b46b8151d4e29d88b7666e408add8b2f41178b21e452dcf78ed126ab2fc",
    account: "0x56fcf8d92a6726f94ce58c477ee842adb9f7185d98f40fc695b49b25e52e4dc",
    accountPrivateKey: "0x45dccf6f2c07dd6dd71d7184c27aa7959687dd80650cd9c63f75cb9145cb89",
    accountPublicKey: "0x976bb2e8e453c0663d833fbbaa6f80cd704b24dc04620bf0696b7ad1f78df9",
  });
  assert.deepEqual(deriveFromMnemonic(M2), {
    privateKey: "0x626a12dba697abf923bac10a6b22be0620d92e48e29808a07553ad5d0dd0969",
    publicKey: "0x3fcc66d3da0cd70fb0312946990bc912f66787dbc498d9d89fe5813cd1fa27",
    account: "0x160e7427b102b365fb494ba18f6136bf826ad2b96a65709a6604c689ba27087",
    accountPrivateKey: "0x6fcc1d6728c5f9e6d90e047f670b83ab671103dc5588ad73905f861b8f446de",
    accountPublicKey: "0x36fdfa43f88f9d9135c786a65671ab32cf8f4b61b284fb356ab74992499211d",
  });
});

test("PINNED REDEMPTION VECTOR: hash and deterministic (RFC 6979) signature for M1", () => {
  const k = deriveFromMnemonic(M1);
  const f = { registry: "0x1234", chainId: "SN_MAIN", signer: k.publicKey, redemptionId: "0x99", amount: 50_000_000n, recipient: k.account, expiry: 2_000_300, epoch: 0n };
  const h = redemptionHash(f);
  const sg = ec.starkCurve.sign(h.replace(/^0x/, ""), k.privateKey);
  assert.equal(h, "0x77207b2137a956bade3caa51614ed6d77db6ae21635ef5585ef66a2e8e234f5");
  assert.equal(hex(sg.r), "0x68fe3037a1a720a9209243c1af4487057052485c23adbff86e4400e20391b70");
  assert.equal(hex(sg.s), "0x388c1bbf221a756c135b0ccca7981dc874660a812ba9f8b032ea3b4be8d65a2");
  assert.equal(verifyRedemptionSignature(f, { r: hex(sg.r), s: hex(sg.s) }), true); // any valid nonce is fine on-chain
});

// Registration link (the "Refill" button): mirrors refill-portal/src/lib/registerLink.ts.
const registrationHash = (signer, recipient, chain) =>
  hex(BigInt(hash.computePoseidonHashOnElements([shortString.encodeShortString("K1RefillRegister"), signer, recipient, shortString.encodeShortString(chain)])));
const fingerprint = (signer, recipient) => {
  const h = BigInt(hash.computePoseidonHashOnElements([signer, recipient])).toString(16).padStart(12, "0").slice(-12).toUpperCase();
  return `${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8, 12)}`;
};

const NPUB_HEX = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const registrationHashV2 = (signer, recipient, chain, npubHex) =>
  hex(BigInt(hash.computePoseidonHashOnElements([
    shortString.encodeShortString("K1RefillRegisterV2"), signer, recipient, shortString.encodeShortString(chain),
    "0x" + npubHex.slice(0, 32), "0x" + npubHex.slice(32),
  ])));

test("PINNED REGISTRATION VECTORS: v1 hash, v2 hash (binds kiosk Nostr key), fingerprint for M1 on SN_MAIN", () => {
  const k = deriveFromMnemonic(M1);
  assert.equal(registrationHash(k.publicKey, k.account, "SN_MAIN"), "0x549cbb542c6fa85abd2479597b48294aec71d573df77ecb8eb3cc8a7c6bbc96");
  assert.equal(registrationHashV2(k.publicKey, k.account, "SN_MAIN", NPUB_HEX), "0xba995d3c92f45ba58599ae9561245e934a020393b2b41270834b9c9e2d69c9");
  assert.equal(fingerprint(k.publicKey, k.account), "18B6-39AE-E3CB");
});
