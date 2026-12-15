// Wires the worker: config (re-read on change), identity, SQLite store, limiters, trust/pairing, adapters
// with their gas lanes, scheduler, method table, the gate (WVA check order), relay transport and the
// public status event.
import { readFileSync, unwatchFile, watchFile } from "node:fs";
import { mkdirSync } from "node:fs";
import { shortString } from "starknet";
import { makeProvider } from "./rpc.js";
import { GENERIC_METHODS, hex } from "starknet-worker-protocol";
import { loadIdentity, parseConfig, paths, readRawConfig, updateRawConfig } from "./config.js";
import { Store } from "./store.js";
import { Limiter } from "./limiter.js";
import { createTrust, pruneInvites } from "./trust.js";
import { createScheduler } from "./scheduler.js";
import { createGenericMethods } from "./methods.js";
import { createGate } from "./gate.js";
import { startTransport } from "./transport.js";
import { startStatus } from "./status.js";
import { Semaphore } from "./heap.js";
import { createRefillAdapter } from "../adapters/refill/index.js";
import { createDcaAdapter } from "../adapters/dca/index.js";

export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/**
 * N3: if this worker IS the pinned K1 worker for its chain (its npub equals the pinned one), the executor
 * address it advertises must equal the pinned executorAddress. Until K1 pins them (null), nothing to check.
 */
export function assertPinnedExecutor(constants, npub, executorAddress) {
  const pin = constants.defaultWorker;
  if (!pin.npub || pin.npub !== npub) return;
  if (!pin.executorAddress) return;
  if (!executorAddress || BigInt(executorAddress) !== BigInt(pin.executorAddress)) {
    throw new Error(`This is the pinned ${constants.chainId} worker; its executorAddress must be the pinned ${pin.executorAddress} (N3)`);
  }
}

/**
 * Builds a worker without touching the network. `start()` connects (RPC check, relays, scheduler).
 * Injection points for tests: `pool` (relay pool), `provider` (Starknet RPC), `adapterFactories`, `fetch`.
 */
export function createWorker({ home, env = process.env, log = console, pool, provider: injectedProvider, adapterFactories, fetch, now } = {}) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const P = paths(home);
  let raw = readRawConfig(home);
  let cfg = parseConfig(raw, env);
  const identity = loadIdentity(home, env);
  const store = new Store(P.db);
  const nowS = now ?? (() => Math.floor(Date.now() / 1000));
  const coreLimiter = new Limiter({ store, ns: "core" });
  const getConfig = () => cfg;

  function reload() {
    try {
      raw = readRawConfig(home);
      const next = parseConfig(raw, env);
      const relaysChanged = JSON.stringify(next.relays) !== JSON.stringify(cfg.relays);
      if (JSON.stringify(raw.adapters) !== JSON.stringify(lastAdapters)) log.warn?.("[worker] adapter settings changed: restart to apply them");
      cfg = next;
      if (relaysChanged) transport?.syncRelays();
    } catch (err) {
      log.error?.(`[worker] config.json not reloaded: ${err?.message ?? err}`);
    }
  }
  const lastAdapters = JSON.parse(JSON.stringify(raw.adapters ?? {}));
  const updateRaw = (fn) => {
    updateRawConfig(home, (r) => {
      r.trust = r.trust ?? {};
      fn(r);
    });
    reload();
  };
  const trust = createTrust({ getTrust: () => cfg.trust, updateRaw, limiter: coreLimiter, now: nowS });

  const provider = injectedProvider ?? makeProvider(cfg.rpcUrl);
  const isPaused = () => cfg.paused;
  let scheduler;
  const core = {
    chainId: cfg.chainId, rpcUrl: cfg.rpcUrl, provider, constants: cfg.constants, store, isPaused, log: (m) => log.log?.(`[refill] ${m}`),
    gardenAppId: cfg.gardenAppId, fetch, getFeePolicy: () => cfg.feePolicy,
    onSubmitted: (rec) => scheduler?.recordSubmission(rec),
  };

  const adapters = new Map();
  const lanes = new Map();
  const factories = adapterFactories ?? {
    refill: (config) => createRefillAdapter({
      config,
      core: { ...core, limiter: new Limiter({ store, ns: "refill" }), ledger: store.map("refill-ledger"), proposals: store.map("refill-convert") },
    }),
    dca: (config) => createDcaAdapter({ config, core: { ...core, now: nowS, limiter: new Limiter({ store, ns: "dca-faucet" }), log: (m) => log.log?.(`[dca] ${m}`) } }),
  };
  for (const [kind, section] of Object.entries(cfg.adapters)) {
    const make = factories[kind];
    if (!make) throw new Error(`no adapter implementation for "${kind}"`);
    const a = make(section, core);
    adapters.set(kind, a);
    lanes.set(kind, { lane: a.gasLane, limiter: a.service?.deps?.limiter ?? new Limiter({ store, ns: kind }), limits: section.limits });
  }

  scheduler = createScheduler({
    store, adapters, lanes, chainId: cfg.chainId, provider, isPaused, pollBlocks: () => cfg.pollBlocks, now: nowS, log,
  });

  const rpcGate = new Semaphore(cfg.limits.rpcConcurrency, cfg.limits.rpcQueue);
  const rpc = (fn) => rpcGate.run(fn);

  const executorAddress = () => {
    if (cfg.executorAddress) return hex(BigInt(cfg.executorAddress));
    const dca = adapters.get("dca");
    return dca ? dca.gasLane.address : null;
  };
  const adapterSummaries = () => [...adapters.values()].map((a) => ({ kind: a.kind, classHashes: [...a.classHashes] }));

  // ---- method table
  const table = new Map();
  const generic = createGenericMethods({
    adapters, scheduler, store, limiter: coreLimiter, getConfig, version: VERSION, now: nowS, rpc,
    methodNames: () => [...table.keys(), "pair"].sort(), adapterSummaries, executorAddress,
  });
  for (const name of GENERIC_METHODS) if (name !== "pair") table.set(name, (params, ctx) => generic[name](params, ctx));
  for (const a of adapters.values()) {
    for (const name of a.wireMethods ?? []) {
      const mutating = a.mutating?.has(name);
      // Mutating methods authenticate before any RPC (kiosk signature / gated recipient) and run on the
      // adapter's own lane, so junk reads queued behind the shared cap can never delay them (M2, M4).
      table.set(name, mutating ? (params, ctx) => a.service.handle(name, params, ctx) : (params, ctx) => rpc(() => a.service.handle(name, params, ctx)));
    }
  }

  const startedAt = nowS();
  const gate = createGate({
    identity, kinds: cfg.kinds, trust, limiter: coreLimiter, perMinute: () => cfg.limits.requestsPerPubkeyPerMinute,
    hasMethod: (m) => table.has(m), dispatch: (m, params, ctx) => table.get(m)(params, ctx), startedAt, log,
  });

  let transport = null;
  let status = null;

  return {
    identity, store, scheduler, adapters, lanes, gate, table, trust, getConfig, reload, executorAddress, coreLimiter,
    get transport() {
      return transport;
    },
    /** Calls a method as the gate would after its checks (tests, tools). */
    call: (method, params = {}, ctx = {}) => {
      const fn = table.get(method);
      if (!fn) throw new Error("Unknown method");
      return fn(params, ctx);
    },

    async start({ checkChain = true, scheduler: runScheduler = true } = {}) {
      assertPinnedExecutor(cfg.constants, identity.npub, executorAddress());
      if (checkChain) {
        const actual = shortString.decodeShortString(await provider.getChainId());
        if (actual !== cfg.chainId) throw new Error(`RPC chain ${actual} does not match config chainId ${cfg.chainId}`);
      }
      updateRawConfig(home, (r) => pruneInvites(r));
      reload();
      watchFile(P.config, { interval: 2000 }, reload);
      transport = startTransport({ getRelays: () => cfg.relays, identity, kinds: cfg.kinds, onEvent: gate.process, pool, log, startedAt });
      status = startStatus({
        identity, getConfig, version: VERSION, adapters: adapterSummaries, publish: transport.publish, log,
        gasOk: async () => {
          const r = await Promise.all([...adapters.values()].map((a) => (a.gasOk ? a.gasOk() : true)));
          return r.every(Boolean);
        },
      });
      if (runScheduler) await scheduler.start();
      const lanesText = [...adapters.values()].map((a) => `${a.kind}=${a.gasLane.address}`).join(", ") || "none";
      log.log?.(`[worker] ${cfg.name} v${VERSION} identity ${identity.npub}; chain ${cfg.chainId}; trust ${cfg.trust.mode}; gas lanes ${lanesText}${cfg.paused ? "; PAUSED" : ""}`);
    },

    stop() {
      unwatchFile(P.config);
      status?.stop();
      scheduler.stop();
      transport?.stop();
      store.close();
    },
  };
}
