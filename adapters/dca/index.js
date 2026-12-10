// `dca` adapter: executes DcaRegistry plans (ARCHITECTURE.md §4.3, §5.4; handoff "dca adapter").
//
// discover  PlanCreated (keys owner, plan_id) from a persisted per-registry block cursor.
// poll      views only: is_ready + get_plan, executor, pause, fee cap, worker minimum, funding, slot timing
//           (named plans at next_at; permissionless plans at next_at too, or after window/2 with
//           permissionless: "backstop", the original L12 rule), oracle.
// build     routes (AVNU build tail, or the Sepolia MockRouter route) → execute(plan_id, epoch, routes, fee).
// decode    the Executed event → Receipt.result.
// wonByOther  a revert where another executor's Executed for the plan landed in the same block (R2.4).
import { ProtocolError, hex, parseJobKey } from "starknet-worker-protocol";
import { DcaChain, SELECTORS, decodeExecuted, decodePlanCreated } from "./chain.js";
import { avnuQuote, avnuRoutes, mockRoutes } from "./routes.js";

export const KIND = "dca";
const ZERO = "0x0";
/** When chain time lags the local clock, re-check after this instead of spinning. */
const CLOCK_SKEW_RETRY_S = 15;
const ORACLE_RETRY_S = 60;
const DISCOVER_MAX_RANGE = 10_000;

/** "0.05" → 50000 at 6 decimals; exact, no floats. */
export function units(decimal, decimals = 6) {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(decimal));
  if (!m) throw new Error(`not a decimal amount: ${decimal}`);
  const frac = (m[2] ?? "").padEnd(decimals, "0");
  if (frac.length > decimals) throw new Error(`too many decimals: ${decimal}`);
  return BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt(frac || "0");
}
export const formatUnits = (x, decimals = 6) => {
  const s = BigInt(x).toString().padStart(decimals + 1, "0");
  const frac = s.slice(-decimals).replace(/0+$/, "");
  return `${s.slice(0, -decimals)}${frac ? `.${frac}` : ""}`;
};

/**
 * @param {object} o
 * @param {object} o.config   parsed adapters.dca (see config.js)
 * @param {object} o.core     { chainId, rpcUrl, provider, getFeePolicy, fetch, now, log }
 * @param {DcaChain} [o.chain]  injectable for tests
 */
export function createDcaAdapter({ config, core, chain: injected }) {
  const chain = injected ?? new DcaChain({
    rpcUrl: core.rpcUrl, provider: core.provider, workerAddress: config.workerAddress, workerPrivateKey: config.privateKey,
    allowedClassHashes: config.allowedClassHashes, allowedRegistries: config.allowedRegistries,
  });
  const now = core.now ?? (() => Math.floor(Date.now() / 1000));
  const log = core.log ?? (() => {});
  const fee = () => units(core.getFeePolicy().feePerBuyUsdc);
  const minAmount = () => units(core.getFeePolicy().minAmountInUsdc);
  const me = () => BigInt(chain.address);

  async function routesFor(registry, swapIn) {
    const info = await chain.registryInfo(registry);
    if (config.routes === "mock") return { info, ...mockRoutes(info) };
    return { info, ...(await avnuRoutes({ chainId: core.chainId, fetch: core.fetch, registry, router: info.router, tokenIn: info.tokenIn, tokenOut: info.tokenOut, swapIn })) };
  }

  /** Everything but timing and funding: reasons a plan cannot run with this worker at all right now. */
  function staticBlock(plan) {
    if (BigInt(plan.allowedExecutor) !== 0n && BigInt(plan.allowedExecutor) !== me()) {
      return { code: "not_allowed_executor", message: "plan names another executor" };
    }
    if (plan.paused) return { code: "not_ready", message: "plan paused" };
    const f = fee();
    if (f > plan.maxWorkerFee) {
      return {
        code: "fee_too_low",
        message: `fee_too_low: this worker charges ${formatUnits(f)} USDC per buy; the plan's max fee per buy is ${formatUnits(plan.maxWorkerFee)} USDC`,
      };
    }
    if (plan.amountIn < minAmount()) return { code: "not_ready", message: `amount below this worker's minimum (${formatUnits(minAmount())} USDC)` };
    return null;
  }

  return {
    kind: KIND,
    classHashes: [...chain.allowedClassHashes],
    gasLane: chain,
    chain,
    wireMethods: [],
    mutating: new Set(),

    async discover(_lane, cursor, { block } = {}) {
      const next = { ...(cursor && typeof cursor === "object" ? cursor : {}) };
      const latest = block || (await chain.blockNumber());
      const jobs = [];
      for (const registry of chain.allowedRegistries) {
        const from = (next[registry] ?? config.startBlock - 1) + 1;
        if (from > latest) continue;
        const to = Math.min(latest, from + DISCOVER_MAX_RANGE - 1);
        const r = await chain.events(registry, [[SELECTORS.PlanCreated]], from, to);
        for (const e of r.events) {
          const c = decodePlanCreated(e);
          jobs.push({ registry, jobId: c.planId, owner: c.owner, nextAt: c.firstAt, data: { allowedExecutor: c.allowedExecutor } });
        }
        // An incomplete page resumes from the last event's block (upserts are idempotent).
        next[registry] = r.complete ? to : Math.max(from, (r.events.at(-1)?.block_number ?? from) - 1);
        if (jobs.length) log(`discovered ${jobs.length} plan(s) on ${registry} in blocks ${from}..${next[registry]}`);
      }
      return { jobs, cursor: next };
    },

    async describe(_lane, registry, jobId) {
      await chain.assertRegistryAllowed(registry);
      const plan = await chain.readPlan(registry, jobId);
      return plan.exists ? { owner: plan.owner, nextAt: plan.nextAt } : null;
    },

    async poll(_lane, job) {
      await chain.assertRegistryAllowed(job.registry);
      const [plan, rd] = await Promise.all([chain.readPlan(job.registry, job.jobId), chain.isReady(job.registry, job.jobId)]);
      if (!plan.exists) return { ready: false, nextAt: null, done: true, blockedReason: "unknown plan" };
      if (!rd.ready && rd.slot === 0) {
        // is_ready (false, 0): never runs again (N13).
        const reason = plan.remaining === 0 ? "no executions left" : "revoked";
        return { ready: false, nextAt: null, done: true, blockedReason: reason };
      }
      const blocked = staticBlock(plan);
      if (blocked) return { ready: false, nextAt: null, blockedReason: blocked.message, code: blocked.code };

      const info = await chain.registryInfo(job.registry);
      const [allowance, balance] = await Promise.all([
        chain.allowance(info.tokenIn, plan.owner, job.registry), chain.balanceOf(info.tokenIn, plan.owner),
      ]);
      if (allowance < plan.amountIn) return { ready: false, nextAt: null, blockedReason: "allowance too low" };
      if (balance < plan.amountIn) return { ready: false, nextAt: null, blockedReason: "balance too low" };

      // Plans run at the slot start. With permissionless: "backstop" (L12), plans open to anyone wait
      // until window/2 so the worker only covers slots nobody else took; is_ready has moved on by then
      // if someone did. The default is "prompt": the viewer creates every plan open to anyone, and a
      // race lost to another executor is recorded as wonByOther, not as a revert.
      const permissionless = BigInt(plan.allowedExecutor) === 0n;
      const runAt = permissionless && config.permissionless === "backstop" ? rd.slot + Math.floor(plan.window / 2) : rd.slot;
      const t = now();
      if (!rd.ready || t < runAt) {
        return { ready: false, nextAt: runAt > t ? runAt : t + CLOCK_SKEW_RETRY_S, deadline: rd.slot + plan.window };
      }
      try {
        await chain.quote(job.registry, plan.amountIn - fee());
      } catch (err) {
        return { ready: false, nextAt: null, blockedReason: `oracle_stale: ${String(err?.message ?? err).slice(0, 120)}`, code: "oracle_stale", retryAt: t + ORACLE_RETRY_S };
      }
      return { ready: true, nextAt: rd.slot, deadline: rd.slot + plan.window };
    },

    async build(_lane, job) {
      const plan = await chain.readPlan(job.registry, job.jobId);
      const blocked = staticBlock(plan);
      if (blocked) return { blocked };
      const workerFee = fee();
      const swapIn = plan.amountIn - workerFee;
      const { routes } = await routesFor(job.registry, swapIn);
      const calldata = [hex(BigInt(job.jobId)), hex(plan.epoch), hex(routes.length), ...routes, hex(workerFee)];
      return { calls: [{ contractAddress: job.registry, entrypoint: "execute", calldata }], workerFee };
    },

    async decode(_lane, r) {
      const { registry, jobId } = parseJobKey(r.jobKey);
      const ev = (r.receipt?.events ?? []).find((e) =>
        BigInt(e.from_address) === BigInt(registry) && BigInt(e.keys?.[0] ?? 0) === BigInt(SELECTORS.Executed) && BigInt(e.keys?.[1] ?? 0) === BigInt(jobId));
      return ev ? decodeExecuted(ev) : {};
    },

    async wonByOther(_lane, job, rec) {
      const block = Number(rec?.block_number);
      if (!Number.isFinite(block)) return false;
      const r = await chain.events(job.registry, [[SELECTORS.Executed], [hex(BigInt(job.jobId))]], Math.max(0, block - 1), block);
      return r.events.some((e) => BigInt(e.data[0]) !== me());
    },

    /** job.quote: oracle, minimum, swap quote, fee, gas estimate. Only reached for jobs the scheduler has ready (M2). */
    async quote(_lane, job) {
      const plan = await chain.readPlan(job.registry, job.jobId);
      const workerFee = fee();
      if (workerFee > plan.maxWorkerFee) throw new ProtocolError("fee_too_low", staticBlock(plan)?.message ?? "fee_too_low");
      const swapIn = plan.amountIn - workerFee;
      let q;
      try {
        q = await chain.quote(job.registry, swapIn);
      } catch (err) {
        throw new ProtocolError("oracle_stale", `oracle_stale: ${String(err?.message ?? err).slice(0, 120)}`);
      }
      const minOut = (q.fairOut * BigInt(10_000 - plan.maxSlippageBps)) / 10_000n;
      const info = await chain.registryInfo(job.registry);
      let swapQuote;
      if (config.routes === "mock") {
        swapQuote = { source: "mock" };
      } else {
        const a = await avnuQuote({ chainId: core.chainId, fetch: core.fetch, tokenIn: info.tokenIn, tokenOut: info.tokenOut, swapIn, taker: job.registry });
        swapQuote = { source: "avnu", buyAmount: a.buyAmount.toString() };
      }
      let estGasFri = null;
      try {
        const built = await this.build(_lane, job);
        if (built.calls) estGasFri = (await chain.simulate(built.calls)).fee.toString();
      } catch { /* not executable at this instant (e.g. slot not open yet) */ }
      return {
        oracle: { price: q.btcPrice.toString(), decimals: q.btcDecimals, updatedAt: q.btcUpdatedAt, ageS: now() - q.btcUpdatedAt, usdcFallback: q.usdcFallback },
        swapIn: swapIn.toString(), fairOut: q.fairOut.toString(), minOut: minOut.toString(), swapQuote,
        workerFee: workerFee.toString(), estGasFri,
      };
    },

    async gasOk() {
      try {
        return (await chain.gasBalance(core.constants.tokens.strk.address)) >= config.limits.maxFeeFri;
      } catch {
        return false;
      }
    },
  };
}

export { ZERO };
