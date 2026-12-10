// Generic methods (ARCHITECTURE.md §3.4), v2 only. `pair` is handled in the gate (it must run before the
// trust check). All job.* answers come from the scheduler's own state; only job.watch and job.quote may
// touch the RPC, and job.run / job.quote do so only for a job the scheduler already has ready (M2).
import { ProtocolError, canonicalFelt, GENERIC_METHODS } from "starknet-worker-protocol";
import { deferredResult } from "./gate.js";

export const PROTOCOL = 2;

function jobRef(deps, params) {
  const kind = params.kind;
  if (typeof kind !== "string" || !deps.adapters.has(kind)) throw new ProtocolError("invalid_request", "unknown kind");
  const registry = canonicalFelt(params.registry, "registry");
  const jobId = canonicalFelt(params.jobId, "jobId");
  return { kind, registry, jobId, jobKey: deps.scheduler.keyOf(kind, registry, jobId) };
}

const receiptView = (r) => (r ? { ...r, status: r.status === "PENDING" ? "PENDING" : r.status } : null);

export function createGenericMethods(deps) {
  return {
    async info() {
      const cfg = deps.getConfig();
      return {
        app: "starknet-job-worker",
        name: cfg.name,
        version: deps.version,
        protocol: PROTOCOL,
        methods: deps.methodNames(),
        chainId: cfg.chainId,
        paused: cfg.paused,
        adapters: deps.adapterSummaries(),
        feePolicy: { ...cfg.feePolicy },
        executorAddress: deps.executorAddress(),
        publicStatus: cfg.publicStatus,
      };
    },

    async "job.list"(params) {
      const kind = params.kind;
      if (typeof kind !== "string" || !deps.adapters.has(kind)) throw new ProtocolError("invalid_request", "unknown kind");
      const registry = canonicalFelt(params.registry, "registry");
      const owner = canonicalFelt(params.owner, "owner");
      const jobs = deps.store.listJobs({ kind, registry, owner, limit: 100 }).map((j) => ({
        jobKey: j.jobKey, jobId: j.jobId, state: j.state, nextAt: j.schedule?.nextAt ?? null, lastReceipt: receiptView(j.lastReceipt),
      }));
      return { jobs };
    },

    async "job.status"(params) {
      const { jobKey } = jobRef(deps, params);
      const j = deps.store.getJob(jobKey);
      if (!j) throw new ProtocolError("not_ready", "unknown job; call job.watch");
      return {
        state: j.state,
        nextAt: j.backoffUntil && j.backoffUntil > deps.now() ? j.backoffUntil : j.schedule?.nextAt ?? null,
        ...(j.blockedReason ? { blockedReason: j.blockedReason } : deps.getConfig().paused && j.state !== "done" ? { blockedReason: "executor paused" } : {}),
        ...(j.lastReceipt ? { lastReceipt: receiptView(j.lastReceipt) } : {}),
        now: deps.now(),
      };
    },

    async "job.receipts"(params) {
      const { jobKey } = jobRef(deps, params);
      const limit = params.limit === undefined ? 50 : params.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new ProtocolError("invalid_request", "limit must be 1..50");
      if (params.before !== undefined && !Number.isSafeInteger(params.before)) throw new ProtocolError("invalid_request", "before must be unix seconds");
      return { receipts: deps.store.receipts(jobKey, { limit, before: params.before }).map(receiptView) };
    },

    async "job.watch"(params, ctx) {
      const { kind, registry, jobId, jobKey } = jobRef(deps, params);
      if (!deps.limiter.allow(`jobwatch:${jobKey}`, deps.getConfig().limits.jobWatchPerJobPerHour, 3_600_000)) throw new Error("rate limited");
      return deps.rpc(() => deps.scheduler.watch(kind, registry, jobId), ctx);
    },

    async "job.run"(params) {
      const { jobKey } = jobRef(deps, params);
      const job = deps.store.getJob(jobKey);
      if (!deps.scheduler.readyWithin(job)) throw new ProtocolError("not_ready", job?.blockedReason ?? "not ready");
      if (deps.getConfig().paused) throw new Error("worker is paused");
      if (!deps.limiter.allow(`jobrun:${jobKey}`, deps.getConfig().limits.jobRunPerJobPerMinute, 60_000)) throw new Error("rate limited");
      return deferredResult(jobKey, deps.scheduler.run(jobKey));
    },

    async "job.quote"(params, ctx) {
      const { kind, jobKey } = jobRef(deps, params);
      const adapter = deps.adapters.get(kind);
      if (typeof adapter.quote !== "function") throw new ProtocolError("invalid_request", `job.quote is not supported for kind ${kind}`);
      const job = deps.store.getJob(jobKey);
      if (!deps.scheduler.readyWithin(job)) throw new ProtocolError("not_ready", job?.blockedReason ?? "not ready");
      if (!deps.limiter.allow(`jobquote:${jobKey}`, deps.getConfig().limits.jobRunPerJobPerMinute, 60_000)) throw new Error("rate limited");
      return deps.rpc(() => adapter.quote(adapter.gasLane, job), ctx);
    },
  };
}

export const GENERIC = GENERIC_METHODS;
