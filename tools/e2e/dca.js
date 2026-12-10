// Phase 3 acceptance on SEPOLIA: the dca adapter against the deployed DcaRegistry + MockRouter + MockOracle
// (starknet-bitcoin-dca/contracts/deployments/sepolia.json), with the real worker process over a real relay.
//
//   M  named plan (allowed_executor = the DCA lane), 5 × 20 mUSDC, interval 3600 (the contract minimum),
//      window 600: slots 0 and 1 run unattended; the worker is stopped for slots 2 and 3; slot 4 runs
//      with Executed.skipped = 2. No reverted transaction at any point (no revert loop).
//   P  permissionless plan, 1 buy: executed as a backstop only after slot + window/2 (L12).
//   F  max_worker_fee 0.01 < the worker's 0.05: job.status shows fee_too_low, nothing is submitted.
//   C  cancelled right after creation → job done.
//   R  far-future plan; at the end the owner calls revoke_all → R and M are done ("revoked", N13).
//
// The handoff asks for a 10-minute interval; DcaRegistry enforces interval ≥ 3600, so slots are hourly
// and the run takes about 4 h 15 min. Uses TEST keys only (tools/e2e/.e2e-state.json).
import { spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPublicKey } from "nostr-tools/pure";
import { hexToBytes } from "nostr-tools/utils";
import { hex } from "starknet-worker-protocol";
import { defaultRawConfig, writeRawConfig } from "../../core/config.js";
import { SELECTORS, decodeExecuted } from "../../adapters/dca/chain.js";
import { request } from "../nostr-client.js";
import { provider, loadState, saveState, accountOf, ensureAccountDeployed, strkBalance, newAccountKeys, STRK, RPC_URL } from "./common.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, "..", "..", "bin", "starknet-job-worker.js");
const HOME = path.join(here, ".e2e-dca-home");
const LOG = path.join(here, ".e2e-dca.log");
const DEPLOY = JSON.parse(readFileSync(path.join(here, "..", "..", "..", "starknet-bitcoin-dca", "contracts", "deployments", "sepolia.json"), "utf8"));
const RELAYS = [process.env.RELAY ?? "wss://relay.k1.sv"];
const INTERVAL = 3600;
const WINDOW = 600;
const USDC = (n) => BigInt(Math.round(n * 1e6));
const REG = hex(BigInt(DEPLOY.contracts.registry));
const MUSDC = hex(BigInt(DEPLOY.contracts.usdc));
const STRK_1 = 10n ** 18n;

const say = (m) => {
  const line = `[${new Date().toISOString()}] ${m}`;
  console.log(line);
  appendFileSync(LOG, `${line}\n`);
};
const results = [];
const check = (cond, msg) => {
  results.push({ ok: !!cond, msg });
  say(`${cond ? "  ok" : "FAIL"}: ${msg}`);
  return !!cond;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const state = loadState();
if (!state.treasury) throw new Error("run `npm run e2e:setup` first");
const p = provider();
if ((await p.getChainId()) !== "0x534e5f5345504f4c4941") throw new Error("refusing to run: RPC is not Sepolia");
if (BigInt(await p.getClassHashAt(REG)) !== BigInt(DEPLOY.classHashes.DcaRegistry)) throw new Error("registry class hash differs from deployments/sepolia.json");
writeFileSync(LOG, "");

// ---- DCA gas lane: its own test account, funded from the e2e treasury (Sepolia STRK) ----
state.dcaWorker ??= newAccountKeys();
saveState(state);
const treasury = accountOf(p, state.treasury);
const exec = async (calls) => { const { transaction_hash } = await treasury.execute(calls); return p.waitForTransaction(transaction_hash); };
const u256 = (n) => [hex(BigInt(n) & ((1n << 128n) - 1n)), hex(BigInt(n) >> 128n)];
if ((await strkBalance(p, state.dcaWorker.address)) < 4n * STRK_1) {
  say(`funding DCA lane ${state.dcaWorker.address} with 8 Sepolia STRK from the e2e treasury`);
  await exec([{ contractAddress: STRK, entrypoint: "transfer", calldata: [state.dcaWorker.address, ...u256(8n * STRK_1)] }]);
}
await ensureAccountDeployed(p, state.dcaWorker);
const laneStart = await strkBalance(p, state.dcaWorker.address);
say(`DCA lane ${state.dcaWorker.address} STRK=${Number(laneStart) / 1e18}`);

// ---- plans ----
const chainNow = async () => (await p.getBlockWithTxHashes("latest")).timestamp;
await exec([
  { contractAddress: MUSDC, entrypoint: "mint", calldata: [treasury.address, ...u256(USDC(400))] },
  { contractAddress: MUSDC, entrypoint: "approve", calldata: [REG, ...u256(USDC(400))] },
]);
async function createPlan(name, { remaining, firstAt, maxFee = 50_000n, executor }) {
  const rc = await exec([{
    contractAddress: REG, entrypoint: "create_plan",
    calldata: [USDC(20).toString(), INTERVAL, firstAt, remaining, WINDOW, 30, maxFee.toString(), executor],
  }]);
  const ev = rc.events.find((e) => BigInt(e.from_address) === BigInt(REG) && BigInt(e.keys[0]) === BigInt(SELECTORS.PlanCreated));
  const id = hex(BigInt(ev.keys[2]));
  say(`plan ${name} = ${id} (first_at ${firstAt}, remaining ${remaining}, max fee ${maxFee}, executor ${executor})`);
  return id;
}
const T = await chainNow();
const slot0 = T + 420;
const lane = hex(BigInt(state.dcaWorker.address));
const M = await createPlan("M", { remaining: 5, firstAt: slot0, executor: lane });
const P = await createPlan("P", { remaining: 1, firstAt: slot0, executor: "0x0" });
const F = await createPlan("F", { remaining: 3, firstAt: slot0, maxFee: 10_000n, executor: lane });
const C = await createPlan("C", { remaining: 2, firstAt: slot0, executor: lane });
await exec([{ contractAddress: REG, entrypoint: "cancel_plan", calldata: [C] }]);
const R = await createPlan("R", { remaining: 5, firstAt: T + 86_400, executor: lane });
const startBlock = (await p.getBlockNumber()) - 200;

// ---- worker ----
rmSync(HOME, { recursive: true, force: true });
mkdirSync(HOME, { recursive: true });
const secretHex = randomBytes(32).toString("hex");
writeFileSync(path.join(HOME, "secret.key"), secretHex, { mode: 0o600 });
const workerPubkey = getPublicKey(hexToBytes(secretHex));
const raw = defaultRawConfig({ chainId: "SN_SEPOLIA", name: "dca acceptance" });
raw.relays = RELAYS;
raw.rpcUrl = RPC_URL;
raw.adapters.refill = { enabled: false };
raw.adapters.dca = {
  enabled: true, workerAddress: state.dcaWorker.address, allowedClassHashes: [DEPLOY.classHashes.DcaRegistry], allowedRegistries: [REG],
  routes: "mock", startBlock,
  limits: { maxFeeFri: "2000000000000000000", dailyGasBudgetFri: "10000000000000000000", perOwnerDailyGasFri: "10000000000000000000" },
};
writeRawConfig(HOME, raw);
const env = { ...process.env, WORKER_HOME: HOME, STARKNET_WORKER_PRIVATE_KEY_DCA: state.dcaWorker.privateKey };
delete env.STARKNET_WORKER_PRIVATE_KEY;
delete env.STARKNET_WORKER_PRIVATE_KEY_REFILL;
let worker = null;
function startWorker() {
  worker = spawn(process.execPath, [BIN, "start"], { env, stdio: ["ignore", "pipe", "pipe"] });
  worker.stdout.on("data", (d) => appendFileSync(LOG, `  [worker] ${d}`));
  worker.stderr.on("data", (d) => appendFileSync(LOG, `  [worker!] ${d}`));
  say("worker started");
}
function stopWorker() {
  worker?.kill("SIGTERM");
  worker = null;
  say("worker stopped");
}
process.on("exit", () => worker?.kill("SIGTERM"));

const ask = (method, params) => request({ relays: RELAYS, workerPubkey, method, params, v: 2, timeoutMs: 30_000 }).catch((e) => ({ ok: false, error: { message: e.message } }));
const jobStatus = (id) => ask("job.status", { kind: "dca", registry: REG, jobId: id });

const seen = new Set();
async function executedFor(planId, fromBlock) {
  const r = await p.getEvents({ address: REG, keys: [[SELECTORS.Executed], [planId]], from_block: { block_number: fromBlock }, to_block: "latest", chunk_size: 100 });
  const out = [];
  for (const e of r.events) {
    const k = `${e.transaction_hash}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const ts = (await p.getBlockWithTxHashes(e.block_number)).timestamp;
    out.push({ ...decodeExecuted(e), tx: e.transaction_hash, block: e.block_number, ts });
  }
  return out;
}
/** Waits until `planId` has a new Executed event, or until chain time passes `deadline`. */
async function waitExecuted(planId, deadline) {
  for (;;) {
    const ev = await executedFor(planId, startBlock).catch(() => []);
    if (ev.length) return ev[0];
    if ((await chainNow().catch(() => 0)) > deadline) return null;
    await sleep(20_000);
  }
}
async function waitChain(t) {
  for (;;) {
    const now = await chainNow().catch(() => 0);
    if (now >= t) return;
    await sleep(Math.min(60_000, Math.max(5_000, (t - now) * 500)));
  }
}

let ok = true;
try {
  startWorker();
  await sleep(90_000);

  say("== discovery and static blocks");
  const fs = await jobStatus(F);
  ok &= check(fs.ok && /^fee_too_low: this worker charges 0\.05 USDC per buy; the plan's max fee per buy is 0\.01 USDC$/.test(fs.result?.blockedReason ?? ""), `F: ${JSON.stringify(fs.result ?? fs.error)}`);
  const cs = await jobStatus(C);
  ok &= check(cs.ok && cs.result.state === "done", `C (cancelled): ${JSON.stringify(cs.result ?? cs.error)}`);
  const ms = await jobStatus(M);
  ok &= check(ms.ok && ms.result.nextAt === slot0, `M scheduled for slot 0 (${slot0}): ${JSON.stringify(ms.result ?? ms.error)}`);
  const info = await ask("info", {});
  ok &= check(info.ok && BigInt(info.result.executorAddress) === BigInt(lane), `info.executorAddress is the DCA lane: ${info.result?.executorAddress}`);

  say("== slot 0: M at the slot start, P as a backstop after window/2");
  const m0 = await waitExecuted(M, slot0 + WINDOW + 120);
  ok &= check(m0 && BigInt(m0.executor) === BigInt(lane) && m0.skipped === 0, `M slot 0 executed at ${m0?.ts} (slot ${slot0}), skipped ${m0?.skipped}, out ${m0?.amountOut} sats ≥ min ${m0?.minOut}, fee ${m0?.workerFee}`);
  const p0 = await waitExecuted(P, slot0 + WINDOW + 120);
  ok &= check(p0 && p0.ts >= slot0 + WINDOW / 2, `P executed at ${p0?.ts} ≥ slot + window/2 = ${slot0 + WINDOW / 2}`);
  await sleep(30_000);
  const pDone = await jobStatus(P);
  say(`  P status: ${JSON.stringify(pDone.result ?? pDone.error)}`);

  say("== slot 1 (unattended)");
  const slot1 = slot0 + INTERVAL;
  const m1 = await waitExecuted(M, slot1 + WINDOW + 120);
  ok &= check(m1 && m1.skipped === 0 && m1.remaining === 3, `M slot 1 executed at ${m1?.ts} (slot ${slot1}), remaining ${m1?.remaining}`);
  await sleep(15_000);

  say("== worker stopped for slots 2 and 3");
  stopWorker();
  const slot3 = slot0 + 3 * INTERVAL;
  await waitChain(slot3 + WINDOW + 60);
  const none = await executedFor(M, startBlock);
  ok &= check(none.length === 0, "no execution while the worker was down");
  startWorker();

  say("== slot 4 after restart: skipped = 2");
  const slot4 = slot0 + 4 * INTERVAL;
  const m4 = await waitExecuted(M, slot4 + WINDOW + 120);
  ok &= check(m4 && m4.skipped === 2 && m4.remaining === 2, `M slot 4 executed at ${m4?.ts} (slot ${slot4}), skipped ${m4?.skipped}, remaining ${m4?.remaining}`);
  await sleep(30_000);
  const rc = await ask("job.receipts", { kind: "dca", registry: REG, jobId: M, limit: 10 });
  const statuses = (rc.result?.receipts ?? []).map((r) => r.status);
  ok &= check(rc.ok && statuses.length === 3 && statuses.every((s) => s === "ACCEPTED_ON_L2"), `M receipts: ${statuses.join(", ")} (no reverts, no revert loop)`);
  ok &= check((rc.result?.receipts ?? []).some((r) => r.result?.skipped === 2), "the skipped count is in Receipt.result");
  const fs2 = await jobStatus(F);
  ok &= check(fs2.ok && /^fee_too_low/.test(fs2.result.blockedReason ?? "") && !fs2.result.lastReceipt, "F never submitted");

  say("== revoke_all → done");
  await exec([{ contractAddress: REG, entrypoint: "revoke_all", calldata: [] }]);
  for (const [name, id] of [["R", R], ["M", M]]) {
    await ask("job.watch", { kind: "dca", registry: REG, jobId: id });
    const s = await jobStatus(id);
    ok &= check(s.ok && s.result.state === "done" && s.result.blockedReason === "revoked", `${name}: ${JSON.stringify(s.result ?? s.error)}`);
  }
  const laneEnd = await strkBalance(p, state.dcaWorker.address);
  say(`DCA lane spent ${(Number(laneStart - laneEnd) / 1e18).toFixed(4)} Sepolia STRK`);
  say(ok && results.every((r) => r.ok) ? "DCA ACCEPTANCE OK" : "DCA ACCEPTANCE FAILED");
} finally {
  stopWorker();
  writeFileSync(path.join(here, ".e2e-dca-result.json"), JSON.stringify({ plans: { M, P, F, C, R }, slot0, results }, null, 2));
  setTimeout(() => process.exit(results.every((r) => r.ok) ? 0 : 1), 500);
}
