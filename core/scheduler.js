// Scheduler (ARCHITECTURE.md §4.3). Per-job min-heap on nextAt with ±5 % jitter; fast lane for jobs
// that can run, slow lane (exponential backoff up to 1 day) for blocked ones; discovery from a persisted
// block cursor every `pollBlocks`; poll -> build -> simulate (deduplicated per jobKey per block) -> fee
// checks -> submit -> receipt (600 s without a receipt -> DROPPED).
//
// Reverts (M3): counted per jobKey; from the 2nd on the job backs off 1 h, 4 h, then 1 d and is not
// simulated again until the backoff ends. job.watch does NOT clear a revert backoff (a griefer could call
// it). A revert caused by a competing execution of the same job in the same block is "won by other",
// not a revert (R2.4), when the adapter can tell (adapter.wonByOther).
//
// Pause: no submission on any lane while paused; polling (reads) continues; ready jobs show
// blockedReason "executor paused".
import { ProtocolError, jobKey as makeJobKey } from "starknet-worker-protocol";
import { MinHeap } from "./heap.js";

export const DROPPED_AFTER_S = 600;
export const REVERT_BACKOFF_S = [3600, 4 * 3600, 86400];
const SLOW_BASE_S = 600;
const SLOW_MAX_S = 86400;
const RECEIPT_POLL_MS = 10_000;
const INFLIGHT_RETRY_S = 5;
const ERROR_RETRY_S = 30;
const GAS_BUDGET_RETRY_S = 3600;

// Jitter only ever wakes EARLY (up to 5 % of the delay): a late wake-up could miss a short execution
// window, an early one just re-polls and reschedules on the much smaller remaining delay.
const jitter = (delayS, rnd = Math.random) => -Math.round(delayS * rnd() * 0.05);

/**
 * @param {object} o
 * @param {import('./store.js').Store} o.store
 * @param {Map<string, object>} o.adapters     kind -> adapter (see adapters/refill/index.js for the shape)
 * @param {Map<string, {lane: import('./gas-lane.js').GasLane, limiter: import('./limiter.js').Limiter, limits: object}>} o.lanes  kind -> gas lane
 * @param {string} o.chainId
 * @param {{getBlockNumber: () => Promise<number>, getTransactionReceipt: (h: string) => Promise<object>}} o.provider
 */
export function createScheduler({
  store, adapters, lanes, chainId, provider, isPaused = () => false, pollBlocks = () => 10, blockTimeS = 30,
  now = () => Math.floor(Date.now() / 1000), log = console, rnd = Math.random,
}) {
  const heap = new MinHeap();
  const inflight = new Map(); // jobKey -> Promise (one run per job at a time)
  const simCache = new Map(); // jobKey -> {block, error?}
  const watching = new Map(); // `${jobKey}|${txHash}` -> timer
  let block = 0;
  let lastDiscoverBlock = -Infinity;
  let timer = null;
  let blockTimer = null;
  let stopped = false;

  const keyOf = (kind, registry, jobId) => makeJobKey({ chainId, kind, registry, jobId });
  const save = (job) => store.upsertJob(job);

  function schedule(job, nextAt) {
    if (nextAt === null || nextAt === undefined) {
      heap.remove(job.jobKey);
      return;
    }
    const t = now();
    const delay = Math.max(0, nextAt - t);
    heap.push(job.jobKey, Math.max(t, nextAt + jitter(delay, rnd)));
  }

  function slowRetry(job, reason) {
    const streak = (job.data?.slowStreak ?? 0) + 1;
    const wait = Math.min(SLOW_MAX_S, SLOW_BASE_S * 2 ** (streak - 1));
    job.data = { ...(job.data ?? {}), slowStreak: streak };
    job.lane = "slow";
    job.state = "blocked";
    job.blockedReason = reason;
    job.schedule = { nextAt: now() + wait, deadline: null };
    save(job);
    schedule(job, job.schedule.nextAt);
  }

  function upsertDiscovered(kind, d) {
    const jobKey = keyOf(kind, d.registry, d.jobId);
    const existing = store.getJob(jobKey);
    if (existing) return existing;
    const job = {
      jobKey, kind, registry: jobKey.split(":")[2], jobId: jobKey.split(":")[3], owner: d.owner ?? null, classHash: d.classHash ?? null,
      schedule: { nextAt: d.nextAt ?? now(), deadline: null }, lane: "fast", state: "idle", reverts: 0, attempts: 0,
      lastError: null, backoffUntil: null, data: d.data ?? {},
    };
    save(job);
    // First poll right away, not at nextAt: a plan the worker cannot run (fee cap, funding, executor) must
    // show its blockedReason before its first slot, while the owner can still fix it. The poll then
    // schedules the real slot.
    schedule(job, now());
    return job;
  }

  async function refreshBlock() {
    try {
      block = Number(await provider.getBlockNumber());
    } catch (err) {
      log.warn?.(`[scheduler] block number unavailable: ${err?.message ?? err}`);
    }
    return block;
  }

  async function discover() {
    for (const [kind, adapter] of adapters) {
      const lane = lanes.get(kind)?.lane;
      const cursor = store.get("cursor", kind) ?? null;
      try {
        const r = await adapter.discover(lane, cursor, { block });
        for (const d of r.jobs ?? []) upsertDiscovered(kind, d);
        if (r.cursor !== undefined && r.cursor !== cursor) store.set("cursor", kind, r.cursor);
      } catch (err) {
        log.warn?.(`[scheduler] discover ${kind} failed: ${err?.message ?? err}`);
      }
    }
    lastDiscoverBlock = block;
  }

  /** Is the job ready now or within ±pollBlocks per the scheduler's own state (no RPC)? (M2) */
  function readyWithin(job) {
    if (!job || job.state === "done" || job.lane !== "fast") return false;
    if (job.backoffUntil && job.backoffUntil > now()) return false;
    const nextAt = job.schedule?.nextAt;
    if (nextAt === null || nextAt === undefined) return false;
    if (job.state !== "scheduled" && job.state !== "idle" && job.state !== "executing") return false;
    return Math.abs(nextAt - now()) <= pollBlocks() * blockTimeS || nextAt <= now();
  }

  async function processJob(jobKey, { fromRun = false } = {}) {
    const job = store.getJob(jobKey);
    if (!job || job.state === "done") throw new ProtocolError("not_ready", "job is not active");
    const adapter = adapters.get(job.kind);
    const L = lanes.get(job.kind);
    if (!adapter || !L) throw new ProtocolError("not_ready", "no adapter for this job");
    if (job.backoffUntil && job.backoffUntil > now()) {
      schedule(job, job.backoffUntil);
      throw new ProtocolError("not_ready", `${job.blockedReason ?? "backing off"} until ${job.backoffUntil}`);
    }
    if (job.state === "submitted") throw new ProtocolError("not_ready", "a transaction for this job is pending");

    const p = await adapter.poll(L.lane, job);
    job.attempts += 1;
    if (p.done) {
      job.state = "done";
      job.blockedReason = p.blockedReason;
      job.schedule = { nextAt: null, deadline: null };
      save(job);
      heap.remove(jobKey);
      throw new ProtocolError("not_ready", p.blockedReason ?? "job is finished");
    }
    if (p.blockedReason && p.retryAt) {
      // Transient block (e.g. a stale oracle): keep the reason, retry soon on the fast lane.
      job.state = "blocked";
      job.blockedReason = p.blockedReason;
      job.schedule = { nextAt: p.retryAt, deadline: null };
      save(job);
      schedule(job, p.retryAt);
      throw new ProtocolError(p.code ?? "not_ready", p.blockedReason);
    }
    if (p.blockedReason) {
      slowRetry(job, p.blockedReason);
      throw new ProtocolError(p.code ?? "not_ready", p.blockedReason);
    }
    if (!p.ready) {
      job.state = p.nextAt === null || p.nextAt === undefined ? "idle" : "scheduled";
      job.lane = "fast";
      job.blockedReason = undefined;
      job.schedule = { nextAt: p.nextAt ?? null, deadline: p.deadline ?? null };
      job.data = { ...(job.data ?? {}), slowStreak: 0 };
      save(job);
      schedule(job, p.nextAt);
      throw new ProtocolError("not_ready", p.nextAt ? `not ready until ${p.nextAt}` : "not ready");
    }
    if (isPaused()) {
      job.state = "blocked";
      job.blockedReason = "executor paused";
      save(job);
      schedule(job, now() + 60);
      throw new Error("worker is paused");
    }

    // Simulation is deduplicated per jobKey per block (M2).
    await refreshBlock();
    const cached = simCache.get(jobKey);
    if (cached && cached.block === block && cached.error) {
      schedule(job, now() + blockTimeS);
      throw new ProtocolError("would_revert", cached.error);
    }
    job.state = "executing";
    save(job);
    let built;
    try {
      built = await adapter.build(L.lane, job);
    } catch (err) {
      job.state = "scheduled";
      save(job);
      schedule(job, now() + blockTimeS * pollBlocks());
      throw err;
    }
    if (built.blocked) {
      slowRetry(job, built.blocked.message);
      throw new ProtocolError(built.blocked.code ?? "not_ready", built.blocked.message);
    }

    const lim = L.limits;
    const extra = {};
    if (lim.perOwnerDailyGasFri !== undefined && job.owner) Object.assign(extra, { owner: job.owner, ownerBudget: lim.perOwnerDailyGasFri });
    if (lim.perJobDailyGasFri !== undefined) Object.assign(extra, { jobKey, jobBudget: lim.perJobDailyGasFri });
    const reservedAt = Date.now();
    if (!L.limiter.reserveGas(lim.maxFeeFri, lim.dailyGasBudgetFri, reservedAt, job.registry, lim.perRegistryDailyGasFri, extra)) {
      // Visible, not silent: job.status and the viewer show the reason, and the log says so.
      const retryAt = now() + GAS_BUDGET_RETRY_S;
      job.state = "blocked";
      job.blockedReason = "gas_budget: this worker's daily gas budget (for the worker, this registry or this owner) is used up; retrying hourly";
      job.schedule = { nextAt: retryAt, deadline: null };
      save(job);
      schedule(job, retryAt);
      log.warn?.(`[scheduler] ${jobKey} blocked: daily gas budget used up; retry at ${new Date(retryAt * 1000).toISOString()}`);
      throw new ProtocolError("gas_budget", "worker gas budget exhausted for today");
    }
    let sent;
    try {
      sent = await L.lane.submit(built.calls, { maxFeeFri: lim.maxFeeFri, revertPrefix: "would revert" });
    } catch (err) {
      L.limiter.refundGas(lim.maxFeeFri, job.registry, reservedAt, extra);
      const msg = String(err?.message ?? err);
      if (/would revert/.test(msg)) simCache.set(jobKey, { block, error: msg });
      job.state = "scheduled";
      job.lastError = msg.slice(0, 300);
      save(job);
      schedule(job, now() + blockTimeS * pollBlocks());
      throw err;
    }
    simCache.delete(jobKey);
    const charged = sent.maxCostFri < lim.maxFeeFri ? sent.maxCostFri : lim.maxFeeFri;
    L.limiter.refundGas(lim.maxFeeFri - charged, job.registry, reservedAt, extra);
    job.state = "submitted";
    job.lastError = null;
    save(job);
    heap.remove(jobKey);
    recordReceipt({ jobKey, at: now(), txHash: sent.txHash, status: "PENDING", feeFri: "0", maxFeeFri: charged.toString(), workerFee: built.workerFee?.toString(), result: {} });
    log.log?.(`[scheduler] ${jobKey} submitted ${sent.txHash}${fromRun ? " (job.run)" : ""}`);
    return { txHash: sent.txHash };
  }

  function recordReceipt(r) {
    store.putReceipt(r);
    track(r);
  }

  function track(r) {
    const k = `${r.jobKey}|${r.txHash}`;
    if (watching.has(k) || stopped) return;
    const tick = async () => {
      watching.delete(k);
      if (stopped) return;
      const done = await resolveReceipt(r).catch((err) => {
        log.warn?.(`[scheduler] receipt ${r.txHash}: ${err?.message ?? err}`);
        return false;
      });
      if (!done && !stopped) watching.set(k, setTimeout(tick, RECEIPT_POLL_MS).unref());
    };
    watching.set(k, setTimeout(tick, RECEIPT_POLL_MS).unref());
  }

  /** Returns true when the receipt reached a final status. */
  async function resolveReceipt(r) {
    let rec;
    try {
      rec = await provider.getTransactionReceipt(r.txHash);
    } catch {
      rec = null;
    }
    const job = store.getJob(r.jobKey);
    const adapter = job ? adapters.get(job.kind) : undefined;
    if (!rec || (!rec.execution_status && !rec.statusReceipt)) {
      if (now() - r.at <= DROPPED_AFTER_S) return false;
      store.putReceipt({ ...r, status: "DROPPED" });
      if (job && job.state === "submitted") {
        job.state = "scheduled";
        save(job);
        schedule(job, now());
      }
      return true;
    }
    const exec = rec.execution_status ?? (rec.statusReceipt === "success" ? "SUCCEEDED" : rec.statusReceipt === "reverted" ? "REVERTED" : null);
    if (!exec) return false;
    const status = exec === "SUCCEEDED" ? "ACCEPTED_ON_L2" : "REVERTED";
    let result = r.result ?? {};
    if (adapter?.decode && status === "ACCEPTED_ON_L2") {
      try {
        result = { ...result, ...(await adapter.decode(lanes.get(job.kind)?.lane, { ...r, receipt: rec })) };
      } catch { /* keep what we have */ }
    }
    const final = {
      ...r, status, blockNumber: rec.block_number ?? undefined,
      feeFri: rec.actual_fee?.amount !== undefined ? BigInt(rec.actual_fee.amount).toString() : r.feeFri, result,
    };
    if (job && job.state === "submitted") {
      if (status === "ACCEPTED_ON_L2") {
        job.reverts = 0;
        job.state = "scheduled";
        job.blockedReason = undefined;
        save(job);
        schedule(job, now()); // poll for the next slot
      } else {
        const other = adapter?.wonByOther ? await adapter.wonByOther(lanes.get(job.kind)?.lane, job, rec).catch(() => false) : false;
        if (other) {
          final.result = { ...final.result, wonByOther: true };
          job.state = "scheduled";
          save(job);
          schedule(job, now());
        } else {
          job.reverts += 1;
          job.state = "scheduled";
          if (job.reverts >= 2) {
            const wait = REVERT_BACKOFF_S[Math.min(job.reverts - 2, REVERT_BACKOFF_S.length - 1)];
            job.backoffUntil = now() + wait;
            job.lane = "slow";
            job.state = "blocked";
            job.blockedReason = `reverted x${job.reverts}`;
            save(job);
            schedule(job, job.backoffUntil);
          } else {
            save(job);
            schedule(job, now() + blockTimeS * pollBlocks());
          }
        }
      }
    }
    store.putReceipt(final);
    return true;
  }

  // A run that failed outside processJob's own handling (an RPC error in poll or refreshBlock, say)
  // left the job out of the heap: it would never run again until a restart. Log it and retry soon.
  // ProtocolErrors are expected outcomes (not ready, blocked, backing off) and already rescheduled.
  function requeueAfterError(k, err) {
    if (err instanceof ProtocolError) return;
    log.warn?.(`[scheduler] ${k} run failed: ${String(err?.message ?? err).slice(0, 200)}; retrying in ${ERROR_RETRY_S} s`);
    const job = store.getJob(k);
    if (job && job.state !== "done" && job.state !== "submitted" && heap.dueAt(k) === undefined) heap.push(k, now() + ERROR_RETRY_S);
  }

  async function tick() {
    if (stopped) return;
    const t = now();
    const due = heap.popDue(t);
    for (const k of due) {
      // Still running from an earlier wake-up: keep the job queued instead of dropping it.
      if (inflight.has(k)) {
        heap.push(k, t + INFLIGHT_RETRY_S);
        continue;
      }
      const p = processJob(k).catch((err) => requeueAfterError(k, err)).finally(() => inflight.delete(k));
      inflight.set(k, p);
    }
  }

  async function blockTick() {
    if (stopped) return;
    await refreshBlock();
    if (block >= lastDiscoverBlock + pollBlocks()) await discover();
  }

  return {
    heap,
    get block() {
      return block;
    },
    keyOf,
    readyWithin,
    upsertDiscovered,
    discover,
    processJob,
    resolveReceipt,

    async start({ tickMs = 1000, blockMs = blockTimeS * 1000 } = {}) {
      for (const job of store.allJobs()) {
        if (job.state === "done" || job.state === "submitted") continue;
        schedule(job, job.backoffUntil && job.backoffUntil > now() ? job.backoffUntil : job.schedule?.nextAt);
      }
      for (const r of store.pendingReceipts()) track(r);
      await blockTick();
      timer = setInterval(() => void tick(), tickMs);
      blockTimer = setInterval(() => void blockTick(), blockMs);
    },

    stop() {
      stopped = true;
      clearInterval(timer);
      clearInterval(blockTimer);
      for (const t of watching.values()) clearTimeout(t);
      watching.clear();
    },

    /** job.run: one run per job at a time; the caller already checked readyWithin. */
    run(jobKey) {
      const existing = inflight.get(jobKey);
      if (existing && existing.isRun) return existing;
      const p = processJob(jobKey, { fromRun: true }).finally(() => inflight.delete(jobKey));
      p.isRun = true;
      p.catch(() => {});
      inflight.set(jobKey, p);
      return p;
    },

    /**
     * job.watch: re-checks a job on-chain and moves a funding-blocked job back to the fast lane. A revert
     * backoff is kept (M3). `describe` lets an adapter admit a job the worker has not discovered yet.
     */
    async watch(kind, registry, jobId) {
      const adapter = adapters.get(kind);
      const L = lanes.get(kind);
      const jobKey = keyOf(kind, registry, jobId);
      let job = store.getJob(jobKey);
      if (!job) {
        const d = adapter.describe ? await adapter.describe(L.lane, registry, jobId) : null;
        if (!d) throw new ProtocolError("not_authorized_onchain", "unknown job");
        job = upsertDiscovered(kind, { registry, jobId, ...d, nextAt: now() });
      }
      if (job.state === "done") return { accepted: false, nextAt: null };
      if (job.backoffUntil && job.backoffUntil > now()) return { accepted: false, nextAt: job.backoffUntil };
      const p = await adapter.poll(L.lane, job);
      if (p.done) {
        job.state = "done";
        job.blockedReason = p.blockedReason;
        job.schedule = { nextAt: null, deadline: null };
        save(job);
        heap.remove(jobKey);
        return { accepted: false, nextAt: null };
      }
      if (p.blockedReason) {
        job.lane = "slow";
        job.state = "blocked";
        job.blockedReason = p.blockedReason;
        save(job);
        return { accepted: false, nextAt: job.schedule?.nextAt ?? null };
      }
      job.lane = "fast";
      job.state = p.nextAt === null || p.nextAt === undefined ? "idle" : "scheduled";
      job.blockedReason = undefined;
      job.data = { ...(job.data ?? {}), slowStreak: 0 };
      job.schedule = { nextAt: p.ready ? now() : p.nextAt ?? null, deadline: null };
      save(job);
      schedule(job, job.schedule.nextAt);
      return { accepted: true, nextAt: job.schedule.nextAt };
    },

    /** Records a request-driven submission (refill.submit, convert.submit) as a Job + pending Receipt. */
    recordSubmission(rec) {
      const jobKey = keyOf(rec.kind, rec.registry, rec.jobId);
      let job = store.getJob(jobKey);
      if (!job) {
        job = {
          jobKey, kind: rec.kind, registry: jobKey.split(":")[2], jobId: jobKey.split(":")[3], owner: rec.owner ?? null, classHash: null,
          schedule: { nextAt: null, deadline: null }, lane: "fast", state: "idle", reverts: 0, attempts: 0, lastError: null, backoffUntil: null, data: {},
        };
      }
      job.owner = rec.owner ?? job.owner;
      job.attempts += 1;
      save(job);
      recordReceipt({ jobKey, at: rec.at ?? now(), txHash: rec.txHash, status: "PENDING", feeFri: "0", maxFeeFri: String(rec.maxFeeFri ?? 0), result: rec.result ?? {} });
      return jobKey;
    },
  };
}
