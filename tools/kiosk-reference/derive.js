// REFERENCE IMPLEMENTATION for the kiosk: BIP-39 seed -> refill STARK key -> kiosk Starknet account.
// The kiosk app must reproduce test/kiosk-derivation.test.js vectors exactly. Do not "improve" it.
import { HDKey } from "@scure/bip32";
import { mnemonicToSeedSync } from "@scure/bip39";
import { ec, hash, num } from "starknet";

// EIP-2645: m/2645'/layer'/application'/eth_address_1'/eth_address_2'/index
//   layer       = uint31(last 4 bytes of sha256("starknet"))  = 1195502025 (the standard Starknet layer)
//   application = uint31(last 4 bytes of sha256("k1-refill")) = 1270584441
//   index 0 = SIGNER key (signs redemptions + the registration link; its x-coordinate is the registry's "signer")
//   index 1 = ACCOUNT key (owns the kiosk's Starknet account that receives and later converts the USDC)
// Two keys so that a bug in (or compromise of) the signing path never exposes the account, and vice versa.
export const REFILL_PATH = "m/2645'/1195502025'/1270584441'/0'/0'/0";
export const ACCOUNT_PATH = "m/2645'/1195502025'/1270584441'/0'/0'/1";

// OpenZeppelin Account v1.0.0 (same class hash on mainnet and Sepolia).
export const OZ_ACCOUNT_CLASS = "0x05b4b537eaa2399e3aa99c4e2e0208ebd6c71bc1467938cd52c798c601e43564";

const grind = (root, path) => {
  const secp = Buffer.from(root.derive(path).privateKey).toString("hex");
  const privateKey = "0x" + ec.starkCurve.grindKey(secp).replace(/^0x/, ""); // StarkWare hash-and-reject, no modulo bias
  return { privateKey, publicKey: num.toHex(ec.starkCurve.getStarkKey(privateKey)) }; // x-coordinate only
};

/** @param seed 64-byte BIP-39 seed (mnemonic + EMPTY passphrase, i.e. the same seed the wallet already uses) */
export function deriveRefillKey(seed) {
  const root = HDKey.fromMasterSeed(seed);
  const signer = grind(root, REFILL_PATH);
  const acct = grind(root, ACCOUNT_PATH);
  // Counterfactual address: receives USDC before it is ever deployed. Salt = ctor arg = ACCOUNT public key.
  const account = num.toHex(hash.calculateContractAddressFromHash(acct.publicKey, OZ_ACCOUNT_CLASS, [acct.publicKey], 0));
  return {
    privateKey: signer.privateKey, publicKey: signer.publicKey, // signer
    account, accountPrivateKey: acct.privateKey, accountPublicKey: acct.publicKey,
  };
}

export const deriveFromMnemonic = (mnemonic) => deriveRefillKey(mnemonicToSeedSync(mnemonic));
