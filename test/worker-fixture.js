// Builds a real worker (config.json, secret.key, SQLite, gate, scheduler) around a fake refill chain and a
// fake RPC provider, so the whole request path is exercised without Starknet or relays.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { defaultRawConfig, writeRawConfig } from "../core/config.js";
import { createWorker } from "../core/worker.js";
import { createRefillAdapter } from "../adapters/refill/index.js";
import { Limiter } from "../core/limiter.js";
import { fakeRefillChain, tempHome } from "./helpers.js";

export const ENV = { STARKNET_WORKER_PRIVATE_KEY_REFILL: "0x1" };

export function fakeProvider(over = {}) {
  return {
    block: 100,
    receipts: new Map(),
    async getBlockNumber() { return this.block; },
    async getChainId() { return "0x534e5f5345504f4c4941"; },
    async getTransactionReceipt(h) {
      const r = this.receipts.get(h);
      if (!r) throw new Error("Transaction hash not found");
      return r;
    },
    ...over,
  };
}

export function makeWorker({ home = tempHome(), mode = "open", mutate, chain = fakeRefillChain(), provider = fakeProvider(), pool, now, adapterFactories } = {}) {
  const raw = defaultRawConfig({ chainId: "SN_SEPOLIA", name: "test worker" });
  raw.trust.mode = mode;
  raw.adapters.refill = {
    enabled: true, workerAddress: "0x5", allowedClassHashes: ["0xabc"], allowedRegistries: ["0x1234"],
    limits: { proposalTtlSeconds: 600, maxFeeFri: "10000000000000000", dailyGasBudgetFri: "1000000000000000000", submitsPerSignerPerHour: 6 },
  };
  mutate?.(raw);
  writeRawConfig(home, raw);
  writeFileSync(path.join(home, "secret.key"), randomBytes(32).toString("hex"));
  const w = createWorker({
    home, env: ENV, log: { log() {}, warn() {}, error() {} }, provider, pool, now,
    adapterFactories: adapterFactories ?? {
      refill: (section, core) => createRefillAdapter({
        config: section, chain,
        core: { ...core, verifySignature: () => true, limiter: new Limiter({ store: core.store, ns: "refill" }), ledger: core.store.map("refill-ledger"), proposals: core.store.map("refill-convert") },
      }),
    },
  });
  return { w, home, chain, provider };
}
