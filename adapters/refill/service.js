// Moved from refill-worker/src/service.js: wires the refill methods (and convert.*) to a chain client.
// Still reusable as a plugin inside another Nostr service. Inside the job worker, core/worker.js passes
// a persisted limiter and ledger (SQLite), the pause switch and the receipt hook.
import { methods } from "./methods.js";
import { convertMethods } from "./convert.js";
import { Limiter } from "./limits.js";

export const allMethods = { ...methods, ...convertMethods };

export function createService({
  chain, limits, log = console.log, now = () => Math.floor(Date.now() / 1000), verifySignature,
  limiter = new Limiter(), ledger = new Map(), proposals = new Map(), isPaused, onSubmitted, convert = {},
}) {
  const deps = { chain, limits, limiter, ledger, proposals, now, log, verifySignature, isPaused, onSubmitted, convert };
  return {
    deps,
    methods: allMethods,
    async handle(method, params, ctx) {
      const fn = Object.hasOwn(allMethods, method) ? allMethods[method] : undefined;
      if (!fn) throw new Error("Unknown method");
      return fn(deps, params, ctx);
    },
  };
}
