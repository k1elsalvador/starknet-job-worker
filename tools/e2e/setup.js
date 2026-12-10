// Step 1: generates throw-away TEST keys and prints the two addresses to fund with Sepolia STRK.
import { provider, loadState, saveState, newAccountKeys, strkBalance, RPC_URL } from "./common.js";

const state = loadState();
state.treasury ??= newAccountKeys(); // owns the registry, holds the mock USDC
state.worker ??= newAccountKeys();   // gas account for the refill worker
saveState(state);
const p = provider();
console.log(`RPC: ${RPC_URL}\n`);
for (const [name, k] of [["treasury (deployer/owner)", state.treasury], ["worker (gas)", state.worker]]) {
  const bal = await strkBalance(p, k.address);
  console.log(`${name}\n  address: ${k.address}\n  STRK:    ${Number(bal) / 1e18}\n`);
}
console.log("Fund both addresses with Sepolia STRK (faucet), ~5 STRK for treasury and ~2 STRK for worker is plenty,\nthen run: npm run e2e");
