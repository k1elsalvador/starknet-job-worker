// The `refill` adapter (ARCHITECTURE.md §4.2): request-driven. A redemption needs a fresh kiosk
// signature, so the scheduler never builds one on its own: `discover` finds nothing, `poll` returns
// `ready:false, nextAt:null`, and `build` is reached only through refill.submit / convert.submit.
import { SN_MAIN } from "starknet-worker-protocol";
import { Chain } from "./chain.js";
import { createService } from "./service.js";
import { eligibility } from "./methods.js";

export const KIND = "refill";

/** Methods served in both envelope versions (kiosks and the refill portal speak v1). */
export const REFILL_WIRE_METHODS = [
  "refill.info", "refill.status", "refill.propose", "refill.submit", "refill.result",
  "convert.status", "convert.propose", "convert.submit", "convert.result", "convert.deploy.propose", "convert.deploy.submit",
];
/** Methods that may spend this lane's gas: they bypass the shared read-RPC cap, because each one authenticates first. */
export const REFILL_MUTATING = new Set(["refill.submit", "convert.submit", "convert.deploy.propose", "convert.deploy.submit"]);

/**
 * @param {object} o
 * @param {object} o.config  adapters.refill section (see core/config.js)
 * @param {object} o.core    { chainId, rpcUrl, constants, store, limiter, ledger, proposals, isPaused, onSubmitted, log, gardenAppId, fetch }
 */
export function createRefillAdapter({ config, core, chain: injectedChain }) {
  const chain = injectedChain ?? new Chain({
    rpcUrl: core.rpcUrl, provider: core.provider, chainId: core.chainId,
    workerAddress: config.workerAddress, workerPrivateKey: config.privateKey,
    allowedClassHashes: config.allowedClassHashes, allowedRegistries: config.allowedRegistries,
  });
  const service = createService({
    chain, limits: config.limits, log: core.log, limiter: core.limiter, ledger: core.ledger, proposals: core.proposals,
    isPaused: core.isPaused, onSubmitted: core.onSubmitted, verifySignature: core.verifySignature, // tests only; default verifies

    convert: { constants: core.constants, gardenAppId: core.gardenAppId ?? null, fetch: core.fetch, config: config.convert },
  });
  return {
    kind: KIND,
    classHashes: [...chain.allowedClassHashes],
    gasLane: chain,
    chain,
    service,
    wireMethods: REFILL_WIRE_METHODS,
    mutating: REFILL_MUTATING,
    async discover(_chain, cursor) {
      return { jobs: [], cursor };
    },
    /** View calls only; reproduces eligibility() and assertLive(). Never makes the scheduler build. */
    async poll(_chain, job) {
      const machine = await chain.readMachine(job.registry, job.jobId);
      if (!machine.exists) return { ready: false, nextAt: null, done: true, blockedReason: "unknown machine" };
      const flags = await chain.readFlags(job.registry);
      if (flags.paused) return { ready: false, nextAt: null, blockedReason: "registry is paused" };
      if ((machine.generation ?? 0) !== flags.generation || machine.remaining === 0) return { ready: false, nextAt: null, blockedReason: "no refills left" };
      const recipientLast = await chain.lastReleaseTo(job.registry, machine.recipient);
      const { nextEligibleAt } = eligibility(machine, recipientLast, Math.floor(Date.now() / 1000));
      // Request-driven: eligibility is informational; only a kiosk-signed submit builds a transaction.
      return { ready: false, nextAt: null, info: { nextEligibleAt } };
    },
    async build() {
      throw new Error("refill jobs are request-driven: use refill.submit");
    },
    async decode(_chain, receipt) {
      return receipt.result ?? {};
    },
    async gasOk() {
      try {
        return (await chain.gasBalance()) >= config.limits.maxFeeFri;
      } catch {
        return false;
      }
    },
  };
}

export { Chain, SN_MAIN };
