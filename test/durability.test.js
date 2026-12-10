// Acceptance: kill -9 durability of the idempotency ledger, limiter windows, gas budgets and the
// discovery cursor. A child process writes them and is SIGKILLed (TerminateProcess on Windows).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../core/store.js";
import { Limiter } from "../core/limiter.js";
import { tempHome } from "./helpers.js";

const child = fileURLToPath(new URL("./durability-child.js", import.meta.url));

test("ledger, limiter, gas budget, cursor, job and pending receipt survive kill -9", { timeout: 60_000 }, async () => {
  const db = path.join(tempHome("sjw-kill-"), "worker.db");
  const p = spawn(process.execPath, ["--no-warnings", child, db], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve, reject) => {
    p.stdout.on("data", (d) => { if (String(d).includes("ready")) resolve(); });
    p.on("exit", (code) => reject(new Error(`child exited early (${code})`)));
  });
  p.removeAllListeners("exit");
  const exited = new Promise((r) => p.on("exit", (code, signal) => r({ code, signal })));
  p.kill("SIGKILL");
  await exited;

  const store = new Store(db);
  assert.deepEqual(store.map("refill-ledger").get("0x1234:0xabc:0x99"), { txHash: "0xfeed", at: 1700000000 });
  assert.deepEqual(store.get("cursor", "dca"), { block: 4242, index: 7 });
  assert.equal(store.getJob("SN_SEPOLIA:dca:0xd0ca:0x1").state, "submitted");
  assert.equal(store.pendingReceipts().length, 1);

  const lim = new Limiter({ store, ns: "refill" });
  assert.equal(lim.allow("submit:0xabc", 6, 3_600_000), true, "5th of 6");
  assert.equal(lim.allow("submit:0xabc", 6, 3_600_000), true, "6th of 6");
  assert.equal(lim.allow("submit:0xabc", 6, 3_600_000), false, "the signer quota was not reset by the crash");
  assert.equal(lim.gasDay.spent, 100n);
  assert.equal(lim.reserveGas(450n, 10_000n, Date.now(), "0x1234", 500n), false, "per-registry spend survived");
  assert.equal(lim.reserveGas(250n, 10_000n, Date.now(), "0x9", 500n, { owner: "0xA", ownerBudget: 300n }), false, "per-owner spend survived (canonical key)");
  store.close();
});
