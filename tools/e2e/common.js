import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Account, RpcProvider, ec, hash, stark, CallData } from "starknet";

const here = path.dirname(fileURLToPath(import.meta.url));
export const STATE_FILE = path.join(here, ".e2e-state.json"); // holds TEST keys only; gitignore it
export const ARTIFACTS = path.join(here, "..", "..", "..", "refill-contracts", "target", "dev");
export const RPC_URL = process.env.SEPOLIA_RPC ?? "https://starknet-sepolia-rpc.publicnode.com";
export const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
// OpenZeppelin-style account (constructor(public_key)), verified to exist on Sepolia via getClass.
export const OZ_ACCOUNT_CLASS = "0x05b4b537eaa2399e3aa99c4e2e0208ebd6c71bc1467938cd52c798c601e43564";

export const provider = () => new RpcProvider({ nodeUrl: RPC_URL });
export const loadState = () => (existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {});
export const saveState = (s) => writeFileSync(STATE_FILE, JSON.stringify(s, null, 2), { mode: 0o600 });
export const artifact = (name, ext) => JSON.parse(readFileSync(path.join(ARTIFACTS, `refill_contracts_${name}.${ext}.json`), "utf8"));

export function newAccountKeys() {
  const privateKey = stark.randomAddress();
  const publicKey = ec.starkCurve.getStarkKey(privateKey);
  const constructorCalldata = CallData.compile({ publicKey });
  const address = hash.calculateContractAddressFromHash(publicKey, OZ_ACCOUNT_CLASS, constructorCalldata, 0);
  return { privateKey, publicKey, address };
}

export const accountOf = (p, k) => new Account({ provider: p, address: k.address, signer: k.privateKey });

export async function strkBalance(p, address) {
  const r = await p.callContract({ contractAddress: STRK, entrypoint: "balance_of", calldata: [address] });
  return BigInt(r[0]) + (BigInt(r[1]) << 128n);
}

/** Deploys the OZ account at its precomputed address if it has no code yet. */
export async function ensureAccountDeployed(p, k) {
  try { await p.getClassHashAt(k.address); return false; } catch { /* not deployed */ }
  const acc = accountOf(p, k);
  const { transaction_hash } = await acc.deployAccount({
    classHash: OZ_ACCOUNT_CLASS,
    constructorCalldata: CallData.compile({ publicKey: k.publicKey }),
    addressSalt: k.publicKey,
  });
  await p.waitForTransaction(transaction_hash);
  return true;
}

/** True when refill-contracts has been built (scarb build); otherwise run.js reuses the deployed contracts. */
export const hasArtifacts = () => existsSync(path.join(ARTIFACTS, "refill_contracts_RefillRegistry.contract_class.json"));
