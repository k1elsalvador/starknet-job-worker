import test from "node:test";
import assert from "node:assert/strict";
import { timedFetch } from "../core/rpc.js";

test("timedFetch aborts a request that never answers", async () => {
  const hang = (_url, init) => new Promise((_r, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  await assert.rejects(timedFetch(20, hang)("https://rpc.invalid", { method: "POST" }), /timeout|aborted/i);
});

test("timedFetch passes answers through and keeps the caller's own signal", async () => {
  const seen = [];
  const ok = async (_url, init) => (seen.push(init.signal), { ok: true });
  assert.deepEqual(await timedFetch(1000, ok)("https://rpc.invalid", {}), { ok: true });
  const own = new AbortController();
  const p = timedFetch(10_000, (_u, init) => new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted by caller")))))("https://rpc.invalid", { signal: own.signal });
  own.abort();
  await assert.rejects(p, /aborted by caller/);
  assert.ok(seen[0] instanceof AbortSignal);
});
