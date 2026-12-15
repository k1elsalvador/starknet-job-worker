// `adapters.dca` in config.json. The gas key comes from the environment only (STARKNET_WORKER_PRIVATE_KEY_DCA).
import { parseFaucet } from "./faucet.js";

const HEX = /^0x[0-9a-fA-F]{1,64}$/;

function fri(v, name, where, fallback) {
  const x = v ?? fallback;
  if (x === undefined) return undefined;
  if (!/^\d+$/.test(String(x))) throw new Error(`${where}.limits.${name} must be an integer string (FRI)`);
  return BigInt(x);
}

export function parseDcaSection(s, env = process.env, chainId) {
  const where = "config.json: adapters.dca";
  if (!s.workerAddress || !HEX.test(s.workerAddress)) throw new Error(`${where}.workerAddress is required (the DCA gas account = executorAddress)`);
  const privateKey = env.STARKNET_WORKER_PRIVATE_KEY_DCA;
  if (!privateKey) throw new Error("Set STARKNET_WORKER_PRIVATE_KEY_DCA (DCA gas account key) in the environment, not in config.json");
  const classHashes = s.allowedClassHashes ?? [];
  const registries = s.allowedRegistries ?? [];
  if (!Array.isArray(classHashes) || classHashes.length === 0 || !classHashes.every((h) => HEX.test(h))) {
    throw new Error(`${where}.allowedClassHashes must list the audited DcaRegistry class hash(es)`);
  }
  if (!Array.isArray(registries) || registries.length === 0 || !registries.every((h) => HEX.test(h))) {
    throw new Error(`${where}.allowedRegistries must list the DcaRegistry address(es) to serve`);
  }
  const routes = s.routes ?? "avnu";
  if (routes !== "avnu" && routes !== "mock") throw new Error(`${where}.routes must be "avnu" or "mock"`);
  if (routes === "mock" && chainId !== "SN_SEPOLIA") throw new Error(`${where}.routes "mock" (MockRouter) is for SN_SEPOLIA only`);
  const permissionless = s.permissionless ?? "prompt";
  if (permissionless !== "prompt" && permissionless !== "backstop") throw new Error(`${where}.permissionless must be "prompt" or "backstop"`);
  if (!Number.isSafeInteger(s.startBlock) || s.startBlock < 0) {
    throw new Error(`${where}.startBlock is required: the block the registry was deployed in (discovery scans PlanCreated from there)`);
  }
  const l = s.limits ?? {};
  const limits = {
    maxFeeFri: fri(l.maxFeeFri, "maxFeeFri", where, "500000000000000000"),
    dailyGasBudgetFri: fri(l.dailyGasBudgetFri, "dailyGasBudgetFri", where, "5000000000000000000"),
    perRegistryDailyGasFri: fri(l.perRegistryDailyGasFri, "perRegistryDailyGasFri", where),
    perOwnerDailyGasFri: fri(l.perOwnerDailyGasFri, "perOwnerDailyGasFri", where, "1000000000000000000"),
  };
  for (const k of Object.keys(limits)) if (limits[k] === undefined) delete limits[k];
  return {
    enabled: true, workerAddress: s.workerAddress, privateKey, allowedClassHashes: classHashes, allowedRegistries: registries,
    routes, permissionless, startBlock: s.startBlock, limits,
    faucet: parseFaucet(s.faucet, { chainId, routes }),
  };
}
