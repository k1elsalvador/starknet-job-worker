// Deploys a fresh registry owned by YOUR wallet (reusing the e2e mock USDC) and mints you mock USDC.
// Usage: OWNER=0x<your wallet address> node tools/e2e/deploy-for-wallet.js
import { CallData } from "starknet";
import { provider, loadState, saveState, accountOf, artifact, strkBalance } from "./common.js";

const owner = process.env.OWNER;
if (!owner) throw new Error("set OWNER=0x<wallet address>");
const st = loadState(); const p = provider(); const t = accountOf(p, st.treasury);
const sierra = artifact("RefillRegistry", "contract_class"), casm = artifact("RefillRegistry", "compiled_contract_class");
const d = await t.declareIfNot({ contract: sierra, casm });
if (d.transaction_hash) await p.waitForTransaction(d.transaction_hash);
const dep = await t.deployContract({ classHash: d.class_hash, constructorCalldata: CallData.compile({ owner, token: st.token.address }) });
await p.waitForTransaction(dep.transaction_hash);
const mint = await t.execute([{ contractAddress: st.token.address, entrypoint: "mint", calldata: [owner, "1000000000", "0"] }]);
await p.waitForTransaction(mint.transaction_hash);
st.walletRegistry = { owner, address: dep.contract_address, classHash: d.class_hash }; saveState(st);
console.log(JSON.stringify({ registry: dep.contract_address, token: st.token.address, owner, mintedUsdc: 1000, walletStrk: Number(await strkBalance(p, owner)) / 1e18 }, null, 2));
