// Sepolia end to end with the real worker process (`starknet-job-worker start`) over a real relay:
// operator assigns a voucher to a fresh simulated kiosk, the kiosk redeems over Nostr (envelope v1, as
// kiosks do), and the voucher lifecycle is exercised: min interval, replay, revoke, contract pause,
// worker pause (CLI), revoke_all + re-arm. Also checks the v2 view of the same jobs (job.receipts),
// the R2.6 convert gate and the kind 39930 status event.
//
// SEPOLIA ONLY. Uses the TEST keys in tools/e2e/.e2e-state.json (`npm run e2e:setup`). With refill-contracts
// built (scarb build) it deploys fresh contracts; otherwise it reuses the token + registry in the state file.
import { spawn, execFileSync } from "node:child_process";
import { rmSync, writeFileSync, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CallData, ec, stark } from "starknet";
import { getPublicKey } from "nostr-tools/pure";
import { hexToBytes } from "nostr-tools/utils";
import { redemptionHash } from "starknet-worker-protocol";
import { defaultRawConfig, writeRawConfig } from "../../core/config.js";
import { request, fetchStatus } from "../nostr-client.js";
import { provider, loadState, saveState, accountOf, artifact, ensureAccountDeployed, strkBalance, newAccountKeys, hasArtifacts, RPC_URL } from "./common.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, "..", "..", "bin", "starknet-job-worker.js");
const HOME = path.join(here, ".e2e-home");
const RELAYS = [process.env.RELAY ?? "wss://relay.k1.sv"];
const USDC = (n) => BigInt(Math.round(n * 1e6));
const step = (m) => console.log(`\n== ${m}`);
const check = (cond, msg) => { if (!cond) throw new Error(`CHECK FAILED: ${msg}`); console.log(`  ok: ${msg}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const state = loadState();
if (!state.treasury || !state.worker) throw new Error("run `npm run e2e:setup` first");
const p = provider();
const chainHex = await p.getChainId();
if (chainHex !== "0x534e5f5345504f4c4941") throw new Error(`refusing to run: RPC is not Sepolia (${chainHex})`);

step("balances");
for (const [n, k] of [["treasury", state.treasury], ["worker", state.worker]]) {
  const b = await strkBalance(p, k.address);
  console.log(`  ${n} ${k.address} STRK=${Number(b) / 1e18}`);
  if (b < 10n ** 18n / 2n) throw new Error(`${n} needs Sepolia STRK (>= 0.5). Fund it and rerun.`);
}
await ensureAccountDeployed(p, state.treasury);
await ensureAccountDeployed(p, state.worker);
const treasury = accountOf(p, state.treasury);
const exec = async (calls) => { const { transaction_hash } = await treasury.execute(calls); await p.waitForTransaction(transaction_hash); return transaction_hash; };
const u256 = (n) => CallData.compile({ n: { low: n, high: 0 } });

let token;
let registry;
if (hasArtifacts()) {
  step("deploy mock USDC + registry (fresh)");
  const declareDeploy = async (name, ctor) => {
    const res = await treasury.declareIfNot({ contract: artifact(name, "contract_class"), casm: artifact(name, "compiled_contract_class") });
    if (res.transaction_hash) await p.waitForTransaction(res.transaction_hash);
    const dep = await treasury.deployContract({ classHash: res.class_hash, constructorCalldata: ctor });
    await p.waitForTransaction(dep.transaction_hash);
    return { classHash: res.class_hash, address: dep.contract_address };
  };
  token = await declareDeploy("MockERC20", []);
  registry = await declareDeploy("RefillRegistry", CallData.compile({ owner: treasury.address, token: token.address }));
  Object.assign(state, { token, registry });
  saveState(state);
} else {
  step("reuse deployed mock USDC + registry (refill-contracts not built)");
  if (!state.token || !state.registry) throw new Error("no artifacts and no deployed contracts in the state file");
  ({ token, registry } = state);
  const owner = (await p.callContract({ contractAddress: registry.address, entrypoint: "owner", calldata: [] }))[0];
  check(BigInt(owner) === BigInt(treasury.address), "registry is owned by the e2e treasury");
  const ch = await p.getClassHashAt(registry.address);
  check(BigInt(ch) === BigInt(registry.classHash), "registry class hash matches the state file");
}
console.log("  token   ", token.address, "\n  registry", registry.address);
const read = async (fn, ...cd) => p.callContract({ contractAddress: registry.address, entrypoint: fn, calldata: cd });
const balanceOf = async (a) => BigInt((await p.callContract({ contractAddress: token.address, entrypoint: "balance_of", calldata: [a] }))[0]);
if ((await read("is_paused"))[0] !== "0x0") await exec([{ contractAddress: registry.address, entrypoint: "set_paused", calldata: [0] }]);

step("fund treasury and approve registry");
await exec([
  { contractAddress: token.address, entrypoint: "mint", calldata: [treasury.address, ...u256(USDC(200))] },
  { contractAddress: token.address, entrypoint: "approve", calldata: [registry.address, ...u256(USDC(200))] },
]);

step("simulated kiosk: fresh STARK key + recipient account");
const kioskPriv = stark.randomAddress();
const kioskPub = ec.starkCurve.getStarkKey(kioskPriv);
const kioskAccount = newAccountKeys().address;
console.log("  kiosk signer", kioskPub, "\n  recipient   ", kioskAccount);

step("operator assigns voucher: 3 x $50, min interval 60 s");
await exec([{ contractAddress: registry.address, entrypoint: "register_machine", calldata: [kioskPub, kioskAccount, USDC(50).toString(), 3, 60] }]);
const m = await read("get_machine", kioskPub);
check(BigInt(m[0]) === USDC(50) && BigInt(m[2]) === 3n, "registry shows $50 x 3 remaining");

step("init and start the worker (starknet-job-worker start, WORKER_HOME=tools/e2e/.e2e-home)");
rmSync(HOME, { recursive: true, force: true });
mkdirSync(HOME, { recursive: true });
const secretHex = randomBytes(32).toString("hex");
writeFileSync(path.join(HOME, "secret.key"), secretHex, { mode: 0o600 });
const workerPubkey = getPublicKey(hexToBytes(secretHex));
const raw = defaultRawConfig({ chainId: "SN_SEPOLIA", name: "e2e worker" });
raw.relays = RELAYS;
raw.rpcUrl = RPC_URL;
raw.adapters.refill = {
  enabled: true, workerAddress: state.worker.address, allowedClassHashes: [registry.classHash], allowedRegistries: [registry.address],
  limits: { proposalTtlSeconds: 600, maxFeeFri: "500000000000000000", dailyGasBudgetFri: "5000000000000000000", perRegistryDailyGasFri: "2000000000000000000" },
};
writeRawConfig(HOME, raw);
const env = { ...process.env, WORKER_HOME: HOME, STARKNET_WORKER_PRIVATE_KEY_REFILL: state.worker.privateKey };
delete env.STARKNET_WORKER_PRIVATE_KEY;
const worker = spawn(process.execPath, [BIN, "start"], { env, stdio: ["ignore", "pipe", "pipe"] });
worker.stdout.on("data", (d) => process.stdout.write(`  [worker] ${d}`));
worker.stderr.on("data", (d) => process.stdout.write(`  [worker!] ${d}`));
const stop = () => worker.kill("SIGTERM");
process.on("exit", stop);
const cli = (...args) => execFileSync(process.execPath, [BIN, ...args], { env, encoding: "utf8" }).trim();
await sleep(5000);

const ask = (method, params, v = 1) => request({ relays: RELAYS, workerPubkey, method, params, v, timeoutMs: 30000 });
const sign = (f) => {
  const s = ec.starkCurve.sign(redemptionHash(f).replace(/^0x/, "").padStart(64, "0"), kioskPriv);
  return { r: "0x" + s.r.toString(16), s: "0x" + s.s.toString(16) };
};
const base = { registry: registry.address, signer: kioskPub };

try {
  step("refill.info (v1, as the refill portal calls it)");
  const info = await ask("refill.info", {});
  check(info.ok && info.result.chainId === "SN_SEPOLIA" && BigInt(info.result.workerAddress) === BigInt(state.worker.address), "worker answers over the relay with the refill gas lane");
  const info2 = await ask("info", {}, 2);
  check(info2.ok && info2.result.protocol === 2 && !("gasBalance" in info2.result), "v2 info, no gas balance");

  async function propose() {
    const prop = await ask("refill.propose", base);
    if (!prop.ok) return { error: prop.error };
    const q = prop.result;
    check(q.amount === USDC(50).toString() && BigInt(q.recipient) === BigInt(kioskAccount) && BigInt(q.registry) === BigInt(registry.address), "proposal matches kiosk expectations");
    const f = { registry: q.registry, chainId: q.chainId, signer: kioskPub, redemptionId: q.redemptionId, amount: q.amount, recipient: q.recipient, expiry: q.expiry, epoch: q.epoch };
    return { q, sig: sign(f), submitParams: { ...base, redemptionId: q.redemptionId, amount: q.amount, recipient: q.recipient, expiry: q.expiry, epoch: q.epoch, sig: sign(f) } };
  }
  async function settle(pr, label) {
    const before = await balanceOf(kioskAccount);
    const sub = await ask("refill.submit", pr.submitParams);
    if (!sub.ok) return { error: sub.error };
    console.log(`  submitted (${label}) tx`, sub.result.txHash);
    await p.waitForTransaction(sub.result.txHash);
    const res = await ask("refill.result", { ...base, redemptionId: pr.q.redemptionId });
    check(res.ok && res.result.redeemed, "refill.result reports redeemed");
    check((await balanceOf(kioskAccount)) - before === USDC(50), "kiosk account received exactly $50");
    return { ok: true, sub };
  }

  step("kiosk redeems (first)");
  const first = await propose();
  check(!first.error, `first proposal ${first.error ?? ""}`);
  const s1 = await settle(first, "first");
  check(s1.ok, `first redemption settled ${JSON.stringify(s1.error ?? "")}`);

  step("the same redemption seen through the v2 job view");
  await sleep(12000); // scheduler receipt poll (10 s)
  const rc = await ask("job.receipts", { kind: "refill", registry: registry.address, jobId: kioskPub }, 2);
  check(rc.ok && rc.result.receipts.some((r) => r.txHash === s1.sub.result.txHash), `job.receipts lists the tx (status ${rc.result?.receipts?.[0]?.status})`);

  step("negative: immediate second redemption refused (min interval)");
  const early = await ask("refill.propose", base);
  check(!early.ok && /not eligible/.test(early.error ?? ""), `worker refuses early propose: ${early.error}`);

  step("negative: replaying the first signature is idempotent");
  const replay = await ask("refill.submit", first.submitParams);
  check(replay.ok && replay.result.duplicate === true, "replay returns duplicate, no second payout");

  step("R2.6: convert.propose for an account that is not this machine's recipient");
  const conv = await ask("convert.propose", { account: newAccountKeys().address, stage: "swap", ...base });
  check(!conv.ok && conv.error === "account is not a registered machine recipient", `refused: ${conv.error}`);

  step("worker pause (CLI): submissions refused, reads keep working; resume");
  await sleep(61_000);
  const pr2 = await propose();
  check(!pr2.error, "after the interval a fresh proposal is issued");
  cli("pause");
  await sleep(3500);
  const pausedSub = await ask("refill.submit", pr2.submitParams);
  check(!pausedSub.ok && pausedSub.error === "worker is paused", `paused worker refuses submit: ${pausedSub.error}`);
  const st = await ask("refill.status", base);
  check(st.ok, "reads still answered while paused");
  cli("resume");
  await sleep(3500);

  step("operator revokes the machine: the outstanding signed redemption dies");
  await exec([{ contractAddress: registry.address, entrypoint: "revoke_machine", calldata: [kioskPub] }]);
  const stale = await ask("refill.submit", pr2.submitParams);
  check(!stale.ok, `signed-before-revoke redemption refused: ${stale.error}`);
  check((await balanceOf(kioskAccount)) === USDC(50), "kiosk total is still exactly $50");

  step("contract pause: worker refuses; unpause restores");
  await exec([{ contractAddress: registry.address, entrypoint: "add_refills", calldata: [kioskPub, 2] }]);
  await exec([{ contractAddress: registry.address, entrypoint: "set_paused", calldata: [1] }]);
  const pausedProp = await ask("refill.propose", base);
  check(!pausedProp.ok && /paused/.test(pausedProp.error ?? ""), `worker refuses while the registry is paused: ${pausedProp.error}`);
  await exec([{ contractAddress: registry.address, entrypoint: "set_paused", calldata: [0] }]);

  step("revoke_all, then explicit re-arm");
  await exec([{ contractAddress: registry.address, entrypoint: "revoke_all", calldata: [] }]);
  const dead = await ask("refill.propose", base);
  check(!dead.ok && /no refills left/.test(dead.error ?? ""), `worker refuses after revoke_all: ${dead.error}`);
  await exec([{ contractAddress: registry.address, entrypoint: "set_refills", calldata: [kioskPub, 1] }]);
  const pr3 = await propose();
  check(!pr3.error, `proposal after re-arm ${pr3.error ?? ""}`);
  const s3 = await settle(pr3, "after re-arm");
  check(s3.ok, `fresh signature after re-arm settles ${JSON.stringify(s3.error ?? "")}`);
  check((await balanceOf(kioskAccount)) === USDC(100), "kiosk total is exactly $100");

  step("public status event (kind 39930)");
  const ev = await fetchStatus({ relays: RELAYS, workerPubkey });
  const content = JSON.parse(ev.content);
  check(content.chainId === "SN_SEPOLIA" && content.gasOk === true && content.adapters[0].kind === "refill", "status published: gasOk, refill adapter");

  console.log("\nE2E OK");
} finally {
  stop();
  setTimeout(() => process.exit(0), 500);
}
