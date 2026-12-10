// Simulated kiosk: creates a STARK key + recipient address, saves them (TEST ONLY), prints the portal registration link.
// Usage: PORTAL=https://host node tools/e2e/make-kiosk.js [name]
import { ec, hash, shortString, stark } from "starknet";
import { loadState, saveState, newAccountKeys } from "./common.js";

const portal = (process.env.PORTAL ?? "http://127.0.0.1:5173").replace(/\/$/, "");
const name = process.argv[2] ?? "Test kiosk";
const st = loadState();
const priv = stark.randomAddress();
const signer = ec.starkCurve.getStarkKey(priv);
const recipient = newAccountKeys().address; // an address only; USDC just needs somewhere to land
const chain = "SN_SEPOLIA";
const msg = hash.computePoseidonHashOnElements([shortString.encodeShortString("K1RefillRegister"), signer, recipient, shortString.encodeShortString(chain)]);
const sig = ec.starkCurve.sign(msg, priv);
(st.kiosks ??= []).push({ name, privateKey: priv, signer, recipient });
saveState(st);
const q = new URLSearchParams({ signer, recipient, chain, name, sig: `0x${sig.r.toString(16)},0x${sig.s.toString(16)}` });
console.log(`${portal}/register?${q}`);
