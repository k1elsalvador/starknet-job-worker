// Refill adapter configuration.
//  * parseRefillSection(): validates `adapters.refill` of the job worker's config.json (core/config.js).
//  * loadConfig(): the legacy refill-worker config.json loader, kept unchanged so an existing refill-worker
//    deployment can be imported with `starknet-job-worker init --import-refill-config <file>`.
import { readFileSync } from "node:fs";
import { deriveIdentity, normalizePubkey } from "../../core/identity.js";
import { CONVERT_DEFAULTS } from "./convert.js";

function required(obj, keyPath, file = "config.json") {
  let cur = obj;
  for (const part of keyPath.split(".")) {
    if (cur == null || !(part in cur)) throw new Error(`${file} is missing required field: ${keyPath}`);
    cur = cur[part];
  }
  return cur;
}

/** Limits shared by the legacy and the new format (same defaults as refill-worker). */
export function parseRefillLimits(l = {}, where = "config.json: limits") {
  if ((l.proposalTtlSeconds ?? 600) > 3000) throw new Error(`${where}.proposalTtlSeconds must be <= 3000 (contract caps authorizations at 3600 s)`);
  return {
    proposalTtlSeconds: l.proposalTtlSeconds ?? 600,
    maxFeeFri: BigInt(l.maxFeeFri ?? "50000000000000000"),
    dailyGasBudgetFri: BigInt(l.dailyGasBudgetFri ?? "2000000000000000000"),
    requestsPerPubkeyPerMinute: l.requestsPerPubkeyPerMinute ?? 20,
    submitsPerSignerPerHour: l.submitsPerSignerPerHour ?? 6,
    perRegistryDailyGasFri: BigInt(l.perRegistryDailyGasFri ?? "1000000000000000000"),
    ...(l.perOwnerDailyGasFri !== undefined ? { perOwnerDailyGasFri: BigInt(l.perOwnerDailyGasFri) } : {}),
  };
}

function parseAllowlists(s, where) {
  const classHashes = s.allowedClassHashes;
  if (!Array.isArray(classHashes) || classHashes.length === 0) {
    throw new Error(`${where}.allowedClassHashes must list the audited registry class hash(es)`);
  }
  const registries = s.allowedRegistries ?? [];
  const allowAnyRegistry = s.allowAnyRegistry === true;
  if (!Array.isArray(registries)) throw new Error(`${where}.allowedRegistries must be an array`);
  if (registries.length === 0 && !allowAnyRegistry) {
    throw new Error(
      `${where}.allowedRegistries is empty. List this operator's registry address(es), or set ` +
        "allowAnyRegistry=true to serve any registry of an allowed class (public worker; enables per-registry gas caps).",
    );
  }
  return { allowedClassHashes: classHashes, allowedRegistries: registries, allowAnyRegistry };
}

/**
 * `adapters.refill` in the job worker config. The gas key comes from the environment only:
 * STARKNET_WORKER_PRIVATE_KEY_REFILL (or the legacy STARKNET_WORKER_PRIVATE_KEY).
 */
export function parseRefillSection(s, env = process.env) {
  const where = "config.json: adapters.refill";
  if (!s.workerAddress) throw new Error(`${where}.workerAddress is required (the refill gas account)`);
  const privateKey = env.STARKNET_WORKER_PRIVATE_KEY_REFILL ?? env.STARKNET_WORKER_PRIVATE_KEY;
  if (!privateKey) throw new Error("Set STARKNET_WORKER_PRIVATE_KEY_REFILL (refill gas account key) in the environment, not in config.json");
  const convert = { ...CONVERT_DEFAULTS, ...(s.convert ?? {}) };
  convert.deploySponsorMaxFri = BigInt(convert.deploySponsorMaxFri);
  if (!(convert.slippage > 0 && convert.slippage <= 0.01)) throw new Error(`${where}.convert.slippage must be in (0, 0.01]`);
  if (convert.outsideCaller !== "worker" && convert.outsideCaller !== "any") throw new Error(`${where}.convert.outsideCaller must be "worker" or "any"`);
  return {
    enabled: s.enabled !== false,
    workerAddress: s.workerAddress,
    privateKey,
    ...parseAllowlists(s, where),
    limits: parseRefillLimits(s.limits, `${where}.limits`),
    convert,
  };
}

// ------------------------------------------------------------------ legacy refill-worker config.json

export function loadConfig(configPath, env = process.env) {
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (err) {
    throw new Error(`Could not read ${configPath} — copy config.example.json to config.json. (${err.message})`);
  }

  const relays = cfg.relays ?? ["wss://relay.k1.sv"];
  if (!Array.isArray(relays) || relays.length === 0) throw new Error("config.json: relays must be a non-empty array");

  const identity = deriveIdentity(env.REFILL_NSEC ?? required(cfg, "identity.nsec"));
  const workerPrivateKey = env.STARKNET_WORKER_PRIVATE_KEY;
  if (!workerPrivateKey) throw new Error("Set STARKNET_WORKER_PRIVATE_KEY (gas account key) in the environment, not in config.json");

  const trustMode = cfg.trust?.mode ?? "open";
  if (trustMode !== "open" && trustMode !== "allowlist") throw new Error('config.json: trust.mode must be "open" or "allowlist"');

  const lists = parseAllowlists({ ...required(cfg, "starknet"), allowedClassHashes: required(cfg, "starknet.allowedClassHashes") }, "config.json: starknet");

  return {
    relays,
    identity,
    trust: { mode: trustMode, trustedPubkeys: new Set((cfg.trust?.trustedPubkeys ?? []).map(normalizePubkey)) },
    kinds: { query: cfg.kinds?.query ?? 3930, reply: cfg.kinds?.reply ?? 3931 },
    expirationSeconds: cfg.expirationSeconds ?? 900,
    starknet: {
      rpcUrl: required(cfg, "starknet.rpcUrl"),
      chainId: required(cfg, "starknet.chainId"),
      workerAddress: required(cfg, "starknet.workerAddress"),
      workerPrivateKey,
      ...lists,
    },
    limits: parseRefillLimits(cfg.limits),
  };
}
