// DCA gas lane + DcaRegistry views and events (starknet-bitcoin-dca/contracts/src/interfaces.cairo).
// The lane's account is the worker's executor address (`info.executorAddress`).
import { hash } from "starknet";
import { hex } from "starknet-worker-protocol";
import { GasLane, u256 } from "../../core/gas-lane.js";

export const SELECTORS = {
  PlanCreated: hash.getSelectorFromName("PlanCreated"),
  Executed: hash.getSelectorFromName("Executed"),
};

const big = (x) => BigInt(x);
const num = (x) => Number(BigInt(x));
const bool = (x) => BigInt(x) !== 0n;

/** `get_plan` → Plan (13 felts: owner, allowed_executor, generation, amount_in, interval, next_at, window,
 *  remaining, max_slippage_bps, max_worker_fee, epoch, paused, exists). */
export function decodePlan(r) {
  if (!Array.isArray(r) || r.length < 13) throw new Error("malformed plan");
  return {
    owner: hex(big(r[0])), allowedExecutor: hex(big(r[1])), generation: num(r[2]), amountIn: big(r[3]), interval: num(r[4]),
    nextAt: num(r[5]), window: num(r[6]), remaining: num(r[7]), maxSlippageBps: num(r[8]), maxWorkerFee: big(r[9]),
    epoch: num(r[10]), paused: bool(r[11]), exists: bool(r[12]),
  };
}

/** PlanCreated: keys [sel, owner, plan_id]; data [allowed_executor, generation, amount_in, interval, first_at, window, remaining, slippage, max_fee]. */
export function decodePlanCreated(e) {
  return {
    owner: hex(big(e.keys[1])), planId: hex(big(e.keys[2])), allowedExecutor: hex(big(e.data[0])), amountIn: big(e.data[2]),
    firstAt: num(e.data[4]), blockNumber: e.block_number,
  };
}

/** Executed: keys [sel, plan_id, owner]; data [executor, amount_in, worker_fee, swap_in, amount_out(u256), min_out(u256),
 *  oracle_price, oracle_decimals, oracle_updated_at, usdc_fallback, skipped, remaining, next_at]. */
export function decodeExecuted(e) {
  const d = e.data;
  if (d.length < 15) throw new Error("malformed Executed event");
  return {
    planId: hex(big(e.keys[1])), owner: hex(big(e.keys[2])), executor: hex(big(d[0])),
    amountIn: big(d[1]).toString(), workerFee: big(d[2]).toString(), swapIn: big(d[3]).toString(),
    amountOut: u256(d[4], d[5]).toString(), minOut: u256(d[6], d[7]).toString(),
    oraclePrice: big(d[8]).toString(), oracleDecimals: num(d[9]), oracleUpdatedAt: num(d[10]),
    usdcFallback: bool(d[11]), skipped: num(d[12]), remaining: num(d[13]), nextAt: num(d[14]),
  };
}

export class DcaChain extends GasLane {
  constructor({ rpcUrl, provider, workerAddress, workerPrivateKey, allowedClassHashes, allowedRegistries }) {
    super({ rpcUrl, provider, address: workerAddress, privateKey: workerPrivateKey, name: "dca" });
    this.allowedClassHashes = new Set(allowedClassHashes.map((h) => hex(BigInt(h))));
    this.allowedRegistries = allowedRegistries.map((r) => hex(BigInt(r)));
    this.classCache = new Map();
    this.infoCache = new Map();
  }

  async call(contractAddress, entrypoint, calldata = []) {
    return this.provider.callContract({ contractAddress, entrypoint, calldata: calldata.map((c) => hex(BigInt(c))) });
  }

  async assertRegistryAllowed(registry) {
    const key = hex(BigInt(registry));
    if (!this.allowedRegistries.includes(key)) throw new Error("registry not allowed");
    let ch = this.classCache.get(key);
    if (!ch) {
      ch = hex(BigInt(await this.provider.getClassHashAt(key)));
      this.classCache.set(key, ch);
    }
    if (!this.allowedClassHashes.has(ch)) throw new Error("registry code not allowed");
  }

  /** Immutable registry wiring (constructor values), cached. */
  async registryInfo(registry) {
    const key = hex(BigInt(registry));
    let info = this.infoCache.get(key);
    if (!info) {
      const [tokenIn, tokenOut, router, oracle] = await Promise.all(
        ["token_in", "token_out", "router", "oracle"].map((f) => this.call(key, f).then((r) => hex(BigInt(r[0])))),
      );
      info = { tokenIn, tokenOut, router, oracle };
      this.infoCache.set(key, info);
    }
    return info;
  }

  async readPlan(registry, planId) {
    return decodePlan(await this.call(registry, "get_plan", [planId]));
  }

  /** `is_ready(plan_id)` → `{ready, slot}`; `(false, 0)` means the plan will never run again. */
  async isReady(registry, planId) {
    const r = await this.call(registry, "is_ready", [planId]);
    return { ready: bool(r[0]), slot: num(r[1]) };
  }

  async allowance(token, owner, spender) {
    const r = await this.call(token, "allowance", [owner, spender]);
    return u256(r[0], r[1] ?? 0);
  }

  async balanceOf(token, owner) {
    const r = await this.call(token, "balance_of", [owner]);
    return u256(r[0], r[1] ?? 0);
  }

  /** `quote(amount_in)` → OracleQuote. Reverts (throws) wherever `execute` would on the oracle. */
  async quote(registry, amountIn) {
    const r = await this.call(registry, "quote", [amountIn]);
    return {
      fairOut: u256(r[0], r[1]), btcPrice: big(r[2]), btcDecimals: num(r[3]), btcUpdatedAt: num(r[4]),
      usdcPrice: big(r[5]), usdcDecimals: num(r[6]), usdcFallback: bool(r[7]),
    };
  }

  async blockNumber() {
    return Number(await this.provider.getBlockNumber());
  }

  /** All events with `keys` on `address` in [fromBlock, toBlock], following continuation tokens. */
  async events(address, keys, fromBlock, toBlock, { chunkSize = 200, max = 5000 } = {}) {
    const out = [];
    let continuation_token;
    do {
      const r = await this.provider.getEvents({
        address, keys, from_block: { block_number: fromBlock }, to_block: { block_number: toBlock }, chunk_size: chunkSize,
        ...(continuation_token ? { continuation_token } : {}),
      });
      out.push(...r.events);
      continuation_token = r.continuation_token;
    } while (continuation_token && out.length < max);
    return { events: out, complete: !continuation_token };
  }
}
