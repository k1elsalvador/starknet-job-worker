// One Starknet gas account with its own serialized nonce queue (ARCHITECTURE.md §3.5, M4). Each adapter
// gets its own lane, so DCA load can never delay a kiosk's refill.submit. Moved from
// refill-worker/src/chain.js (nextNonce, submitRedeem) and generalized to any list of calls.
import { Account, RpcProvider } from "starknet";
import { makeProvider } from "./rpc.js";
import { hex } from "starknet-worker-protocol";

const LOCAL_NONCE_TRUST_MS = 90_000;

export const u256 = (low, high) => BigInt(low) + (BigInt(high) << 128n);

/** Short, caller-safe description of an RPC failure (never echoes request calldata). */
export function describeRpcError(err) {
  const data = err?.baseError?.data;
  const raw = typeof data === "string" ? data : data?.execution_error ?? err?.baseError?.message ?? err?.message ?? "unknown error";
  const text = typeof raw === "string" ? raw : JSON.stringify(raw);
  const felts = [...text.matchAll(/Failure reason: "?([^"\n]+)"?|'([A-Za-z0-9_ :]+)'/g)].map((m) => (m[1] ?? m[2]).trim());
  return (felts.at(-1) ?? text.slice(0, 160)).slice(0, 160);
}

/** Worst case a signed tx can cost: the sum of its resource bounds (max amount x max price), or the estimate. */
export function maxCostOf(estimate) {
  const fee = BigInt(estimate.overall_fee);
  let bounded = 0n;
  for (const b of Object.values(estimate.resourceBounds ?? {})) {
    if (b && b.max_amount !== undefined) bounded += BigInt(b.max_amount) * BigInt(b.max_price_per_unit);
  }
  return { fee, maxCostFri: bounded > fee ? bounded : fee };
}

export class GasLane {
  /**
   * @param {{rpcUrl?: string, provider?: RpcProvider, address: string, privateKey: string, name?: string}} o
   */
  constructor({ rpcUrl, provider, address, privateKey, name = "lane" }) {
    this.name = name;
    this.provider = provider ?? makeProvider(rpcUrl);
    this.account = new Account({ provider: this.provider, address, signer: privateKey });
    this.queue = Promise.resolve();
    this.localNonce = undefined;
    this.localNonceAt = 0;
    this.lastError = undefined;
  }

  get address() {
    return hex(BigInt(this.account.address));
  }

  /** Next nonce for the gas account: pending-aware, never behind a tx we just sent, never silently 0. */
  async nextNonce() {
    let n;
    try {
      n = BigInt(await this.provider.getNonceForAddress(this.account.address, "pre_confirmed"));
    } catch {
      n = BigInt(await this.provider.getNonceForAddress(this.account.address, "latest"));
    }
    // Trust our own counter only briefly: long enough for the node to catch up, short enough that a
    // dropped tx can never wedge the gas account.
    const fresh = this.localNonce !== undefined && Date.now() - this.localNonceAt < LOCAL_NONCE_TRUST_MS;
    return fresh && this.localNonce > n ? this.localNonce : n;
  }

  /** Simulation only (no nonce reservation). Throws `<prefix>: <reason>` if the calls would revert. */
  async simulate(calls, { revertPrefix = "would revert" } = {}) {
    try {
      const estimate = await this.account.estimateInvokeFee(calls);
      return maxCostOf(estimate);
    } catch (err) {
      this.lastError = err;
      throw new Error(`${revertPrefix}: ${describeRpcError(err)}`);
    }
  }

  /**
   * Simulates (reverts here cost nothing), enforces the fee cap, then submits. Submissions on one lane
   * are serialized so the account's nonce never races. `beforeSend(maxCostFri)` may throw to abort
   * after the estimate is known (budget checks) without spending anything.
   */
  submit(calls, { maxFeeFri, revertPrefix = "would revert", beforeSend } = {}) {
    const run = async () => {
      const nonce = await this.nextNonce();
      let estimate;
      try {
        estimate = await this.account.estimateInvokeFee(calls, { nonce }); // throws if the tx would revert
      } catch (err) {
        this.lastError = err; // full detail stays local for operators
        this.localNonce = undefined; // a nonce problem must not persist
        throw new Error(`${revertPrefix}: ${describeRpcError(err)}`);
      }
      const { fee, maxCostFri } = maxCostOf(estimate);
      if (maxFeeFri !== undefined && maxCostFri > maxFeeFri) throw new Error("fee above worker cap");
      if (beforeSend) await beforeSend(maxCostFri);
      let transaction_hash;
      try {
        ({ transaction_hash } = await this.account.execute(calls, { resourceBounds: estimate.resourceBounds, nonce }));
      } catch (err) {
        this.localNonce = undefined; // resync from the node next time
        throw err;
      }
      this.localNonce = nonce + 1n;
      this.localNonceAt = Date.now();
      return { txHash: hex(BigInt(transaction_hash)), estimatedFeeFri: fee, maxCostFri };
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  async txStatus(txHash) {
    const s = await this.provider.getTransactionStatus(txHash);
    return { finality: s.finality_status, execution: s.execution_status ?? null };
  }

  /** Gas account balance in FRI (STRK). */
  async gasBalance(strkAddress) {
    const r = await this.provider.callContract({ contractAddress: strkAddress, entrypoint: "balance_of", calldata: [this.account.address] });
    return u256(r[0], r[1]);
  }
}
