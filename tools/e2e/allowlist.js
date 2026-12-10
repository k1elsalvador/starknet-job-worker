// WVA allowlist done-criteria, live over a real relay (fake chain, no gas):
//  - a stranger gets no reply at all, for data or for an envelope error;
//  - a single-use invite pairs a fresh key, which is then served immediately;
//  - the used invite is refused ("invite already used"); an invite-less pair goes pending;
//  - `users approve` (config change) is picked up without a restart.
import { makeWorker } from "../../test/worker-fixture.js";
import { request } from "../nostr-client.js";
import { newInvite } from "../../core/trust.js";
import { updateRawConfig, readRawConfig } from "../../core/config.js";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";

const relays = [process.env.RELAY ?? "wss://relay.k1.sv"];
const { w, home } = makeWorker({ mode: "allowlist", mutate: (r) => { r.relays = relays; } });
const { token, record } = newInvite({ label: "e2e phone" });
updateRawConfig(home, (r) => { r.trust.invites = [record]; });
w.reload();
await w.start({ checkChain: false, scheduler: false });
await new Promise((r) => setTimeout(r, 2000));
const ask = (method, params, sk, o = {}) => request({ relays, workerPubkey: w.identity.pubkeyHex, method, params, v: 2, secretKey: sk, timeoutMs: 12000, ...o });
let failed = false;
const check = (cond, msg) => { console.log(`${cond ? "  ok" : "FAIL"}: ${msg}`); if (!cond) failed = true; };
const silent = async (p) => p.then(() => false, (e) => /no reply/.test(e.message));
try {
  const stranger = generateSecretKey();
  check(await silent(ask("info", {}, stranger)), "stranger: no reply to info (silence, not an error)");
  check(await silent(request({ relays, workerPubkey: w.identity.pubkeyHex, method: "refill.info", params: {}, v: 1, secretKey: stranger, timeoutMs: 12000 })), "stranger: no reply to v1 refill.info");
  const phone = generateSecretKey();
  const paired = await ask("pair", { invite: token, label: "e2e phone" }, phone);
  check(paired.ok && paired.result.status === "approved", "invite pairs a fresh key");
  const served = await ask("info", {}, phone);
  check(served.ok && served.result.app === "starknet-job-worker", "paired key is served right away");
  const other = generateSecretKey();
  const used = await ask("pair", { invite: token }, other);
  check(used.ok && used.result.status === "denied" && used.result.reason === "invite already used", "used invite refused");
  const pend = await ask("pair", { label: "laptop" }, other);
  check(pend.ok && pend.result.status === "pending", "invite-less pair goes pending");
  check(readRawConfig(home).trust.pending.some((p) => p.pubkey === getPublicKey(other)), "pending list shows the laptop for the owner");
  updateRawConfig(home, (r) => { r.trust.users.push(getPublicKey(other)); r.trust.pending = []; });
  await new Promise((r) => setTimeout(r, 3000)); // config file watcher (2 s)
  const approved = await ask("info", {}, other);
  check(approved.ok, "users approve takes effect without a restart");
  console.log(failed ? "ALLOWLIST FAILED" : "ALLOWLIST OK");
} finally {
  w.stop();
  setTimeout(() => process.exit(failed ? 1 : 0), 300);
}
