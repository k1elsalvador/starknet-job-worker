// The gate: WVA check order, silence rules, envelope versions, pairing (allowlist mode).
import test from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent } from "nostr-tools/pure";
import { REFILL_KINDS } from "starknet-worker-protocol";
import { ask, client } from "./helpers.js";
import { makeWorker } from "./worker-fixture.js";
import { newInvite } from "../core/trust.js";
import { updateRawConfig } from "../core/config.js";

test("v1 refill.info answers in v1 with the unchanged result shape (kiosks / refill portal)", async () => {
  const { w } = makeWorker();
  const c = client(w.identity.pubkeyHex);
  const [r] = await ask(w.gate, c, c.v1("refill.info"));
  assert.equal(r.v, 1);
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r.result).sort(), ["allowedClassHashes", "chainId", "gasBalance", "workerAddress"]);
  w.stop();
});

test("v1 error strings are byte-identical to refill-worker; v2 errors carry {code, message}", async () => {
  const { w, chain } = makeWorker();
  chain.state.machine = { ...chain.state.machine, exists: false };
  const c = client(w.identity.pubkeyHex);
  const [a] = await ask(w.gate, c, c.v1("refill.status", { registry: "0x1234", signer: "0xabc" }));
  assert.deepEqual({ v: a.v, ok: a.ok, error: a.error }, { v: 1, ok: false, error: "unknown machine" });
  const [b] = await ask(w.gate, c, c.v2("refill.status", { registry: "0x1234", signer: "0xabc" }));
  assert.deepEqual(b.error, { code: "not_authorized_onchain", message: "unknown machine" });
  const [u] = await ask(w.gate, c, c.v1("refill.nope"));
  assert.equal(u.error, "Unknown method");
  const [bad] = await ask(w.gate, c, c.event({ v: 7, id: "abc", method: "refill.info", params: {} }));
  assert.equal(bad.error, "Unsupported protocol version: 7");
  w.stop();
});

test("generic methods are v2 only: a v1 job.status gets Unknown method", async () => {
  const { w } = makeWorker();
  const c = client(w.identity.pubkeyHex);
  const [r] = await ask(w.gate, c, c.v1("info"));
  assert.equal(r.error, "Unknown method");
  const [i] = await ask(w.gate, c, c.v2("info"));
  assert.equal(i.ok, true);
  assert.equal(i.result.protocol, 2);
  assert.equal(i.result.app, "starknet-job-worker");
  assert.equal("gasBalance" in i.result, false, "info has no gas balance (L4)");
  assert.equal("registries" in i.result, false, "info has no registry list (L4)");
  assert.deepEqual(i.result.adapters, [{ kind: "refill", classHashes: ["0xabc"] }]);
  assert.deepEqual(i.result.feePolicy, { feePerBuyUsdc: "0.05", minAmountInUsdc: "20", gasMarginPct: 20 });
  assert.ok(i.result.methods.includes("refill.submit") && i.result.methods.includes("job.run") && i.result.methods.includes("pair"));
  w.stop();
});

test("check order: wrong kind, stale, future, bad signature, wrong p, undecryptable and replays are dropped silently", async () => {
  const { w } = makeWorker();
  const c = client(w.identity.pubkeyHex);
  const now = Math.floor(Date.now() / 1000);
  assert.deepEqual(await ask(w.gate, c, c.v1("refill.info", {}, { kind: 1 })), []);
  assert.deepEqual(await ask(w.gate, c, c.v1("refill.info", {}, { createdAt: now - 310 })), []);
  assert.deepEqual(await ask(w.gate, c, c.v1("refill.info", {}, { createdAt: now + 310 })), []);
  // JSON round trip: relay events never carry nostr-tools' in-memory "verified" marker.
  const forged = { ...JSON.parse(JSON.stringify(c.v1("refill.info"))), sig: "00".repeat(64) };
  assert.deepEqual(await ask(w.gate, c, forged), []);
  assert.deepEqual(await ask(w.gate, c, c.v1("refill.info", {}, { p: "11".repeat(32) })), []);
  const garbled = finalizeEvent({ kind: REFILL_KINDS.query, created_at: now, tags: [["p", w.identity.pubkeyHex]], content: "not nip44" }, c.secretKey);
  assert.deepEqual(await ask(w.gate, c, garbled), []);
  const once = c.v1("refill.info");
  assert.equal((await ask(w.gate, c, once)).length, 1);
  assert.deepEqual(await ask(w.gate, c, once), [], "the same event from a second relay (or a replay) is ignored");
  assert.deepEqual(w.gate.stats.dropped, { kind: 1, time: 2, sig: 1, p: 1, decrypt: 1, replay: 1 });
  w.stop();
});

test("events older than the process start are dropped (no re-run after restart)", async () => {
  const { w } = makeWorker();
  const c = client(w.identity.pubkeyHex);
  const [r] = await ask(w.gate, c, c.v1("refill.info", {}, { createdAt: Math.floor(Date.now() / 1000) - 120 }));
  assert.equal(r, undefined);
  w.stop();
});

test("v2 envelope rules: extra fields, short id, expired exp", async () => {
  const { w } = makeWorker();
  const c = client(w.identity.pubkeyHex);
  const now = Math.floor(Date.now() / 1000);
  const [x] = await ask(w.gate, c, c.event({ v: 2, id: "a".repeat(16), method: "info", params: {}, exp: now + 60, extra: 1 }));
  assert.equal(x.error.code, "invalid_request");
  assert.deepEqual(await ask(w.gate, c, c.event({ v: 2, id: "short", method: "info", params: {}, exp: now + 60 })), [], "no id to answer");
  const [e] = await ask(w.gate, c, c.event({ v: 2, id: "b".repeat(16), method: "info", params: {}, exp: now - 1 }));
  assert.equal(e.error.code, "expired");
  w.stop();
});

test("the per-pubkey spam floor drops silently", async () => {
  const { w } = makeWorker({ mutate: (r) => { r.limits.requestsPerPubkeyPerMinute = 3; } });
  const c = client(w.identity.pubkeyHex);
  let replies = 0;
  for (let i = 0; i < 6; i++) replies += (await ask(w.gate, c, c.v1("refill.info"))).length;
  assert.equal(replies, 3);
  w.stop();
});

test("allowlist: strangers get silence (even for envelope errors); allowed users are served", async () => {
  const { w, home } = makeWorker({ mode: "allowlist" });
  const stranger = client(w.identity.pubkeyHex);
  assert.deepEqual(await ask(w.gate, stranger, stranger.v1("refill.info")), []);
  assert.deepEqual(await ask(w.gate, stranger, stranger.v2("info")), []);
  assert.deepEqual(await ask(w.gate, stranger, stranger.event({ v: 2, id: "c".repeat(16), method: "info", params: {}, exp: 1, junk: 1 })), []);
  const friend = client(w.identity.pubkeyHex);
  updateRawConfig(home, (r) => { r.trust.users = [friend.pubkey]; });
  w.reload();
  const [r] = await ask(w.gate, friend, friend.v1("refill.info"));
  assert.equal(r.ok, true);
  w.stop();
});

test("pairing: an invite approves once; the used invite reports so; no-invite requests go pending (capped)", async () => {
  const { w, home } = makeWorker({ mode: "allowlist" });
  const { token, record } = newInvite({ label: "phone" });
  updateRawConfig(home, (r) => { r.trust.invites = [record]; });
  w.reload();
  const a = client(w.identity.pubkeyHex);
  const [ok] = await ask(w.gate, a, a.v2("pair", { invite: token, label: "phone" }));
  assert.deepEqual(ok.result, { status: "approved" });
  const [served] = await ask(w.gate, a, a.v2("info"));
  assert.equal(served.ok, true, "a fresh browser opens data right after redeeming the invite");
  const b = client(w.identity.pubkeyHex);
  const [used] = await ask(w.gate, b, b.v2("pair", { invite: token }));
  assert.deepEqual(used.result, { status: "denied", reason: "invite already used" });
  assert.deepEqual(await ask(w.gate, b, b.v2("info")), [], "still a stranger");
  const [p] = await ask(w.gate, b, b.v2("pair", { label: "laptop" }));
  assert.deepEqual(p.result, { status: "pending" });
  const cfgOnDisk = (await import("../core/config.js")).readRawConfig(home);
  assert.equal(cfgOnDisk.trust.pending[0].pubkey, b.pubkey);
  assert.equal(cfgOnDisk.trust.invites[0].hash.length, 64, "only the SHA-256 of the token is stored");
  assert.equal(JSON.stringify(cfgOnDisk).includes(token), false);
  w.stop();
});

test("pairing: a flood of invite-less pair requests cannot make a real invitation fail", async () => {
  const { w, home } = makeWorker({ mode: "allowlist" });
  for (let i = 0; i < 80; i++) {
    const s = client(w.identity.pubkeyHex);
    await ask(w.gate, s, s.v2("pair", { label: `junk${i}` }));
  }
  const { readRawConfig } = await import("../core/config.js");
  assert.ok(readRawConfig(home).trust.pending.length <= 50, "pending list capped");
  const { token, record } = newInvite();
  updateRawConfig(home, (r) => { r.trust.invites = [record]; });
  w.reload();
  const real = client(w.identity.pubkeyHex);
  const [ok] = await ask(w.gate, real, real.v2("pair", { invite: token }));
  assert.deepEqual(ok.result, { status: "approved" });
  w.stop();
});

test("expired invites are refused", async () => {
  const { w, home } = makeWorker({ mode: "allowlist" });
  const { token, record } = newInvite({ now: Math.floor(Date.now() / 1000) - 8 * 86400 });
  updateRawConfig(home, (r) => { r.trust.invites = [record]; });
  w.reload();
  const a = client(w.identity.pubkeyHex);
  const [r] = await ask(w.gate, a, a.v2("pair", { invite: token }));
  assert.deepEqual(r.result, { status: "denied", reason: "invite expired" });
  w.stop();
});
