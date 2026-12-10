// Live Nostr round trip against a real relay with the full worker (gate, scheduler state, SQLite) around
// a fake chain: no Starknet, no keys, no gas. Checks v1 (kiosk / refill portal), v2, and the status event.
import { makeWorker } from "../test/worker-fixture.js";
import { request, fetchStatus } from "./nostr-client.js";

const relays = [process.env.RELAY ?? "wss://relay.k1.sv"];
const { w } = makeWorker({ mutate: (r) => { r.relays = relays; } });
await w.start({ checkChain: false, scheduler: false });
await new Promise((r) => setTimeout(r, 2000));
const ask = (method, params, v = 1) => request({ relays, workerPubkey: w.identity.pubkeyHex, method, params, v });
let failed = false;
const check = (cond, msg) => { console.log(`${cond ? "  ok" : "FAIL"}: ${msg}`); if (!cond) failed = true; };
try {
  let t0 = Date.now();
  const info1 = await ask("refill.info", {});
  check(info1.v === 1 && info1.ok && info1.result.chainId === "SN_SEPOLIA", `v1 refill.info in ${Date.now() - t0} ms (refill portal path)`);
  t0 = Date.now();
  const status = await ask("refill.status", { registry: "0x1234", signer: "0xabc" });
  check(status.ok && status.result.eligibleNow === true, `v1 refill.status in ${Date.now() - t0} ms`);
  const bad = await ask("refill.nope", {});
  check(!bad.ok && bad.error === "Unknown method", "v1 unknown method -> 'Unknown method'");
  const v1Generic = await ask("info", {});
  check(!v1Generic.ok && v1Generic.error === "Unknown method", "v1 cannot call generic methods");
  t0 = Date.now();
  const info2 = await ask("info", {}, 2);
  check(info2.v === 2 && info2.ok && info2.result.protocol === 2 && !("gasBalance" in info2.result), `v2 info in ${Date.now() - t0} ms, no gas balance`);
  const nr = await ask("job.run", { kind: "refill", registry: "0x1234", jobId: "0xabc" }, 2);
  check(!nr.ok && nr.error.code === "not_ready", "v2 job.run on an unready job -> not_ready");
  const ev = await fetchStatus({ relays, workerPubkey: w.identity.pubkeyHex });
  const content = JSON.parse(ev.content);
  const exp = Number(ev.tags.find((t) => t[0] === "expiration")?.[1]);
  check(content.app === "starknet-job-worker" && content.protocol === 2 && exp - ev.created_at === 180, "kind 39930 status published, 180 s expiration");
  check(!JSON.stringify(content).includes("0x5"), "status names no worker address");
  console.log(failed ? "SMOKE FAILED" : "SMOKE OK");
} finally {
  w.stop();
  setTimeout(() => process.exit(failed ? 1 : 0), 300);
}
