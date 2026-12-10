// Worker home, config.json and the Nostr key (WVA worker.md "Configuration and state").
//   $WORKER_HOME (default ~/.starknet-job-worker)
//     config.json   name, relays, trust (users, pending, invite hashes), adapters, limits   mode 0600
//     secret.key    the worker's Nostr secret key (hex)                                      mode 0600
//     state.db      SQLite: jobs, receipts, cursors, ledger, limiter
// Gas account keys come only from the environment (STARKNET_WORKER_PRIVATE_KEY_<ADAPTER>), never a file.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { nip19 } from "nostr-tools";
import { BANNED_RPC_HOSTS, REFILL_KINDS, getChainConstants, isChainId } from "starknet-worker-protocol";
import { identityFromSecret, deriveIdentity, normalizePubkey } from "./identity.js";
import { parseRefillSection } from "../adapters/refill/config.js";
import { parseDcaSection } from "../adapters/dca/config.js";

export const DEFAULT_RELAYS = ["wss://relay.k1.sv"];
const USDC_DECIMAL = /^\d{1,12}(\.\d{1,6})?$/;

export function workerHome(env = process.env) {
  return path.resolve(env.WORKER_HOME ?? path.join(homedir(), ".starknet-job-worker"));
}

export const paths = (home) => ({
  home,
  config: path.join(home, "config.json"),
  secret: path.join(home, "secret.key"),
  db: path.join(home, "state.db"),
});

/** Writes a file atomically (temp file + rename) with mode 0600. */
export function writeFileAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch { /* not supported on every filesystem */ }
}

export function readRawConfig(home) {
  const p = paths(home).config;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch (err) {
    throw new Error(`Could not read ${p}: run \`starknet-job-worker init\` first. (${err.message})`);
  }
}

export function writeRawConfig(home, raw) {
  writeFileAtomic(paths(home).config, JSON.stringify(raw, null, 2) + "\n");
}

/** Read-modify-write of config.json, so CLI changes reach a running worker (it re-reads on change). */
export function updateRawConfig(home, fn) {
  const raw = readRawConfig(home);
  const next = fn(raw) ?? raw;
  writeRawConfig(home, next);
  return next;
}

export function defaultRawConfig({ chainId = "SN_SEPOLIA", name = "Starknet job worker" } = {}) {
  return {
    name,
    chainId,
    relays: [...DEFAULT_RELAYS],
    viewerUrl: null,
    rpcUrl: null,
    trust: { mode: "open", users: [], pending: [], invites: [] },
    publicStatus: true,
    paused: false,
    pollBlocks: 10,
    feePerBuyUsdc: "0.05",
    minAmountInUsdc: "20",
    gasMarginPct: 20,
    gardenAppId: null,
    executorAddress: null,
    limits: { requestsPerPubkeyPerMinute: 20, rpcConcurrency: 8, rpcQueue: 64, jobRunPerJobPerMinute: 6, jobWatchPerJobPerHour: 12 },
    adapters: {
      refill: {
        enabled: false,
        workerAddress: null,
        allowedClassHashes: [],
        allowedRegistries: [],
        allowAnyRegistry: false,
        limits: {
          proposalTtlSeconds: 600, maxFeeFri: "300000000000000000", perRegistryDailyGasFri: "1000000000000000000",
          dailyGasBudgetFri: "2000000000000000000", submitsPerSignerPerHour: 6,
        },
      },
      dca: {
        enabled: false, workerAddress: null, allowedClassHashes: [], allowedRegistries: [], routes: "avnu", startBlock: null,
        limits: { maxFeeFri: "500000000000000000", dailyGasBudgetFri: "5000000000000000000", perOwnerDailyGasFri: "1000000000000000000" },
      },
    },
  };
}

// ------------------------------------------------------------------ Nostr secret key

/** Loads the worker's Nostr identity: env WORKER_NSEC (or legacy REFILL_NSEC), else $WORKER_HOME/secret.key. */
export function loadIdentity(home, env = process.env) {
  const nsec = env.WORKER_NSEC ?? env.REFILL_NSEC;
  if (nsec) return deriveIdentity(nsec);
  const p = paths(home).secret;
  if (!existsSync(p)) throw new Error(`No Nostr key: ${p} is missing. Run \`starknet-job-worker init\`.`);
  const text = readFileSync(p, "utf8").trim();
  if (text.startsWith("nsec1")) return deriveIdentity(text);
  if (!/^[0-9a-f]{64}$/i.test(text)) throw new Error(`${p} must hold a 64-char hex secret key or an nsec`);
  return identityFromSecret(Uint8Array.from(Buffer.from(text, "hex")));
}

export function createSecretKey(home) {
  const p = paths(home).secret;
  if (existsSync(p)) return false;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileAtomic(p, randomBytes(32).toString("hex") + "\n");
  return true;
}

// ------------------------------------------------------------------ validation

function checkRpcUrl(u) {
  let url;
  try {
    url = new URL(u);
  } catch {
    throw new Error(`config.json: rpcUrl is not a URL: ${u}`);
  }
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new Error("config.json: rpcUrl must be https (http only on localhost)");
  if (BANNED_RPC_HOSTS.includes(url.hostname)) throw new Error(`config.json: rpcUrl host is dead and banned: ${url.hostname}`); // S5
  return u;
}

function checkRelay(u) {
  let url;
  try {
    url = new URL(u);
  } catch {
    throw new Error(`relay is not a URL: ${u}`);
  }
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "wss:" && !(local && url.protocol === "ws:")) throw new Error(`relay must be wss:// (ws:// only on localhost): ${u}`);
  return u;
}

const toSet = (list) => new Set((list ?? []).map(normalizePubkey));

/** Turns config.json into the runtime configuration. Throws on anything unsafe or ambiguous. */
export function parseConfig(raw, env = process.env) {
  const chainId = raw.chainId ?? "SN_SEPOLIA";
  if (!isChainId(chainId)) throw new Error('config.json: chainId must be "SN_MAIN" or "SN_SEPOLIA"');
  const constants = getChainConstants(chainId);
  const relays = raw.relays ?? DEFAULT_RELAYS;
  if (!Array.isArray(relays) || relays.length === 0) throw new Error("config.json: relays must be a non-empty array");
  relays.forEach(checkRelay);
  const rpcUrl = checkRpcUrl(env.STARKNET_RPC_URL ?? raw.rpcUrl ?? constants.rpcUrls[0]);
  const mode = raw.trust?.mode ?? "open";
  if (mode !== "open" && mode !== "allowlist") throw new Error('config.json: trust.mode must be "open" or "allowlist"');
  for (const k of ["feePerBuyUsdc", "minAmountInUsdc"]) {
    const v = String(raw[k] ?? (k === "feePerBuyUsdc" ? "0.05" : "20"));
    if (!USDC_DECIMAL.test(v)) throw new Error(`config.json: ${k} must be a USDC decimal string with at most 6 decimals, e.g. "0.05"`);
  }
  const gasMarginPct = raw.gasMarginPct ?? 20;
  if (!(Number.isFinite(gasMarginPct) && gasMarginPct >= 0 && gasMarginPct <= 500)) throw new Error("config.json: gasMarginPct must be 0..500");
  const pollBlocks = raw.pollBlocks ?? 10;
  if (!(Number.isInteger(pollBlocks) && pollBlocks >= 1 && pollBlocks <= 1000)) throw new Error("config.json: pollBlocks must be an integer 1..1000");
  if (raw.gardenAppId != null && (typeof raw.gardenAppId !== "string" || raw.gardenAppId.length > 200)) throw new Error("config.json: gardenAppId must be a string");
  const l = raw.limits ?? {};
  const adapters = {};
  const ra = raw.adapters ?? {};
  if (ra.refill && ra.refill.enabled !== false) adapters.refill = parseRefillSection(ra.refill, env);
  if (ra.dca && ra.dca.enabled) adapters.dca = parseDcaSection(ra.dca, env, chainId);
  return {
    name: String(raw.name ?? "Starknet job worker").slice(0, 64),
    chainId,
    constants,
    relays,
    viewerUrl: raw.viewerUrl ?? null,
    rpcUrl,
    kinds: REFILL_KINDS,
    trust: {
      mode,
      users: toSet(raw.trust?.users),
      pending: (raw.trust?.pending ?? []).slice(0, 50),
      invites: raw.trust?.invites ?? [],
    },
    publicStatus: raw.publicStatus !== false,
    paused: raw.paused === true,
    pollBlocks,
    feePolicy: { feePerBuyUsdc: String(raw.feePerBuyUsdc ?? "0.05"), minAmountInUsdc: String(raw.minAmountInUsdc ?? "20"), gasMarginPct },
    gardenAppId: raw.gardenAppId ?? null,
    executorAddress: raw.executorAddress ?? null,
    limits: {
      requestsPerPubkeyPerMinute: l.requestsPerPubkeyPerMinute ?? 20,
      rpcConcurrency: l.rpcConcurrency ?? 8,
      rpcQueue: l.rpcQueue ?? 64,
      jobRunPerJobPerMinute: l.jobRunPerJobPerMinute ?? 6,
      jobWatchPerJobPerHour: l.jobWatchPerJobPerHour ?? 12,
    },
    adapters,
  };
}

/** npub of a hex pubkey (for printing). */
export const npubOf = (hexKey) => nip19.npubEncode(hexKey);
