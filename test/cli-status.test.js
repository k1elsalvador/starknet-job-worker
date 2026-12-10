// CLI round trip in a temp WORKER_HOME, status event content, N3 pinned-executor check, service files.
import test from "node:test";
import assert from "node:assert/strict";
import { statSync, readFileSync } from "node:fs";
import path from "node:path";
import { getChainConstants, parseStatusContent, STATUS_KIND } from "starknet-worker-protocol";
import { generateSecretKey } from "nostr-tools/pure";
import { main } from "../core/cli.js";
import { readRawConfig } from "../core/config.js";
import { statusContent, statusEvent } from "../core/status.js";
import { assertPinnedExecutor } from "../core/worker.js";
import { serviceText } from "../core/service-files.js";
import { identityFromSecret } from "../core/identity.js";
import { tempHome } from "./helpers.js";

const run = async (home, ...argv) => {
  const out = [];
  const code = await main(argv, { env: { WORKER_HOME: home }, out: (s) => out.push(s) });
  return { code, out: out.join("\n") };
};

test("init, pair --invite, users, relays, public-status, pause/resume", async () => {
  const home = tempHome();
  const init = await run(home, "init", "--chain", "SN_SEPOLIA", "--name", "cli test");
  assert.match(init.out, /npub1/);
  if (process.platform !== "win32") assert.equal(statSync(path.join(home, "secret.key")).mode & 0o777, 0o600);
  const again = await run(home, "init");
  assert.match(again.out, /Kept/, "init never overwrites the identity");

  const pair = await run(home, "pair", "--invite", "--label", "phone");
  const token = pair.out.match(/#invite=([A-Za-z0-9_-]+)/)[1];
  const raw = readRawConfig(home);
  assert.equal(raw.trust.invites.length, 1);
  assert.equal(JSON.stringify(raw).includes(token), false, "the token itself is not stored");

  const npub = (await run(home, "identity")).out;
  await run(home, "users", "add", npub);
  assert.equal(readRawConfig(home).trust.users.length, 1);
  await run(home, "users", "remove", npub);
  assert.equal(readRawConfig(home).trust.users.length, 0);

  await run(home, "relays", "add", "wss://relay.example.org");
  assert.deepEqual(readRawConfig(home).relays, ["wss://relay.k1.sv", "wss://relay.example.org"]);
  await assert.rejects(run(home, "relays", "add", "http://insecure.example"), /wss/);
  assert.deepEqual(readRawConfig(home).relays, ["wss://relay.k1.sv", "wss://relay.example.org"], "a rejected relay is not written");

  await run(home, "public-status", "off");
  assert.equal(readRawConfig(home).publicStatus, false);
  await run(home, "pause");
  assert.equal(readRawConfig(home).paused, true);
  await run(home, "resume");
  assert.equal(readRawConfig(home).paused, false);
  assert.equal(readFileSync(path.join(home, "config.json"), "utf8").includes("privateKey"), false);
});

test("status content matches the protocol type and carries no balances or addresses (L4)", () => {
  const cfg = { name: "w", chainId: "SN_SEPOLIA", paused: false, feePolicy: { feePerBuyUsdc: "0.05", minAmountInUsdc: "20", gasMarginPct: 20 } };
  const content = statusContent({ cfg, version: "0.1.0", adapters: [{ kind: "refill", classHashes: ["0xabc"] }], gasOk: true, at: 1 });
  assert.deepEqual(Object.keys(content).sort(), ["adapters", "app", "at", "chainId", "feePolicy", "gasOk", "name", "paused", "protocol", "version"]);
  assert.deepEqual(content.feePolicy, { feePerBuyUsdc: "0.05", minAmountInUsdc: "20" });
  assert.ok(parseStatusContent(JSON.stringify(content)));
  const e = statusEvent({ identity: identityFromSecret(generateSecretKey()), content, nowS: 1000 });
  assert.equal(e.kind, STATUS_KIND);
  assert.deepEqual(e.tags, [["d", "status"], ["expiration", "1180"]]);
});

test("N3: the pinned worker must advertise the pinned executor address", () => {
  const C = getChainConstants("SN_SEPOLIA");
  assert.doesNotThrow(() => assertPinnedExecutor(C, "npub1anything", null), "nothing pinned yet");
  const pinned = { ...C, defaultWorker: { npub: "npub1pinned", executorAddress: "0x123" } };
  assert.doesNotThrow(() => assertPinnedExecutor(pinned, "npub1other", "0x999"), "other workers are free");
  assert.doesNotThrow(() => assertPinnedExecutor(pinned, "npub1pinned", "0x0123"));
  assert.throws(() => assertPinnedExecutor(pinned, "npub1pinned", "0x999"), /N3/);
});

test("service definitions use absolute paths and keep keys out of the unit", () => {
  for (const kind of ["systemd", "launchd", "windows"]) {
    const s = serviceText(kind, { node: "/usr/bin/node", script: "/opt/sjw/bin/starknet-job-worker.js", home: "/home/w/.starknet-job-worker" });
    assert.match(s, /\/opt\/sjw\/bin\/starknet-job-worker\.js/);
    assert.equal(/PRIVATE_KEY_REFILL=0x[0-9a-f]{8,}/.test(s), false);
  }
  assert.throws(() => serviceText("cron", { script: "x", home: "y" }), /systemd, launchd or windows/);
});
