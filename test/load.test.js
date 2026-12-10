// Acceptance (M2, M4): 1000 job.run per minute from fresh keys, plus a flood of RPC-backed reads, must
// not delay a kiosk's refill.submit nor trip any limiter for that known key.
import test from "node:test";
import assert from "node:assert/strict";
import { ask, client } from "./helpers.js";
import { makeWorker } from "./worker-fixture.js";

const REG = "0x1234";
const KIOSK = "0x777";

function submitEnvelope(c, n) {
  const now = Math.floor(Date.now() / 1000);
  return c.v1("refill.submit", {
    registry: REG, signer: "0xabc", redemptionId: `0x${(0x900 + n).toString(16)}`, amount: "50000000", recipient: KIOSK,
    expiry: now + 300, epoch: "0", sig: { r: "0x1", s: "0x2" },
  });
}

async function timedSubmit(w, kiosk, n) {
  const t0 = performance.now();
  const [r] = await ask(w.gate, kiosk, submitEnvelope(kiosk, n));
  return { r, ms: performance.now() - t0 };
}

test("1000 job.run from fresh keys + 300 RPC reads do not delay refill.submit or trip the kiosk's limiter", { timeout: 120_000 }, async () => {
  const { w, chain } = makeWorker();
  chain.state.readDelayMs = 20; // every view call costs 20 ms, like a real RPC round trip
  const kiosk = client(w.identity.pubkeyHex);

  // Baseline: refill.submit alone.
  const base = await timedSubmit(w, kiosk, 1);
  assert.equal(base.r.ok, true, JSON.stringify(base.r));
  chain.state.recipientLast = 0; // cooldown does not matter for this test
  chain.state.machine = { ...chain.state.machine, lastRelease: 0, remaining: 100 };

  // Flood: 1000 job.run from 1000 fresh keys, and 300 refill.status (RPC-backed) from fresh keys.
  const floodClients = Array.from({ length: 1300 }, () => client(w.identity.pubkeyHex));
  const events = floodClients.map((c, i) => (i < 1000
    ? c.v2("job.run", { kind: "refill", registry: REG, jobId: `0x${(i + 1).toString(16)}` })
    : c.v1("refill.status", { registry: REG, signer: `0x${(i + 1).toString(16)}` })));
  const replies = { run: 0, notReady: 0, status: 0, rateLimited: 0 };
  const t0 = performance.now();
  const flood = Promise.all(events.map((e, i) => ask(w.gate, floodClients[i], e).then((rs) => {
    for (const r of rs) {
      if (i < 1000) {
        replies.run++;
        if (r.error?.code === "not_ready") replies.notReady++;
      } else {
        replies.status++;
        if (r.error === "rate limited") replies.rateLimited++;
      }
    }
  })));

  // The kiosk submits while the flood is in progress.
  await new Promise((r) => setTimeout(r, 5));
  const under = await timedSubmit(w, kiosk, 2);
  await flood;
  const floodMs = performance.now() - t0;

  assert.equal(under.r.ok, true, `kiosk refill.submit failed under load: ${JSON.stringify(under.r)}`);
  assert.match(under.r.result.txHash, /^0x/);
  // The submit is not queued behind the reads: within a small multiple of the baseline.
  assert.ok(under.ms < base.ms * 3 + 250, `submit took ${under.ms.toFixed(0)} ms under load vs ${base.ms.toFixed(0)} ms alone (flood ${floodMs.toFixed(0)} ms)`);

  assert.equal(replies.run, 1000, "every job.run got an answer");
  assert.equal(replies.notReady, 1000, "unknown/unready jobs: not_ready from the cache");
  assert.equal(replies.status, 300);
  // The RPC cap (8 concurrent, queue 64) sheds the excess reads instead of piling onto the node.
  assert.ok(replies.rateLimited > 0, "the shared RPC queue sheds load");

  // The known key is still under every budget: more requests are answered.
  for (let i = 0; i < 5; i++) {
    const [r] = await ask(w.gate, kiosk, kiosk.v1("refill.info"));
    assert.equal(r.ok, true);
  }
  assert.equal(w.coreLimiter.allow("nostr:probe-new-key", 20, 60_000), true, "a brand-new key is never refused (no fail-closed)");
  w.stop();
});
