// Moved from refill-worker/src/methods.js. Every method, result shape and error string is unchanged
// (REFILL-PROTOCOL.md, KIOSK-REFILL-SPEC.md §6.4). Additions, all behind optional deps so the moved
// tests run as before:
//   deps.isPaused()       worker-owner `pause`: refill.submit refuses before spending gas ("worker is paused")
//   deps.limits.perOwnerDailyGasFri   per-treasury-owner budget on top of fleet and per-registry budgets
//   deps.onSubmitted(rec) lets the core record a Job + Receipt for job.status / job.receipts
import { randomBytes } from "node:crypto";
import {
  parseFelt, parseU128, parseU64, hex, sameAddress, redemptionHash, verifyRedemptionSignature,
} from "starknet-worker-protocol";

export const SUBMIT_SAFETY_MARGIN_S = 30;
// A submitted tx the node no longer knows about after this long is treated as dropped.
export const DROPPED_AFTER_S = 600;
// Mirrors the contract's MAX_TTL (3600 s) with slack for block-time skew.
export const MAX_EXPIRY_AHEAD_S = 3500;

export function parseRegistry(params) {
  return hex(parseFelt(params.registry, "registry"));
}

/** When the machine can next redeem (refill-worker eligibility(); the refill adapter's poll reuses it). */
export function eligibility(machine, recipientLast, now) {
  const next = Math.max(
    machine.lastRelease ? machine.lastRelease + machine.minInterval : 0,
    recipientLast ? recipientLast + machine.minInterval : 0,
  );
  return { nextEligibleAt: next, eligibleNow: machine.remaining > 0 && now >= next };
}

/** Throws if the registry-wide switches make this machine unredeemable right now. */
export async function assertLive(deps, registry, machine) {
  const flags = await deps.chain.readFlags(registry);
  if (flags.paused) throw new Error("registry is paused");
  if ((machine.generation ?? 0) !== flags.generation) throw new Error("no refills left");
}

const machineView = (m) => ({
  exists: m.exists, amount: m.amount.toString(), recipient: m.recipient, remaining: m.remaining,
  minInterval: m.minInterval, lastRelease: m.lastRelease, epoch: m.epoch.toString(), generation: m.generation ?? 0,
});

/**
 * Handlers share the bridge's (deps, params, ctx) shape, so they can be mounted
 * into bitcoin-nostr-bridge's method table as a plugin without changes.
 */
export const methods = {
  /** Health and identity of this worker's refill lane; reveals no operator data. */
  async "refill.info"(deps) {
    return {
      chainId: deps.chain.chainId,
      workerAddress: hex(BigInt(deps.chain.account.address)),
      gasBalance: (await deps.chain.gasBalance()).toString(),
      allowedClassHashes: [...deps.chain.allowedClassHashes],
    };
  },

  /** Remaining refills, next eligibility, and (informational) treasury funding. */
  async "refill.status"(deps, params) {
    const registry = parseRegistry(params);
    const signer = hex(parseFelt(params.signer, "signer"));
    await deps.chain.assertRegistryAllowed(registry);
    const machine = await deps.chain.readMachine(registry, signer);
    if (!machine.exists) throw new Error("unknown machine");
    const now = deps.now();
    const recipientLast = await deps.chain.lastReleaseTo(registry, machine.recipient);
    const treasury = await deps.chain.readTreasury(registry);
    return {
      chainId: deps.chain.chainId, registry, now,
      machine: machineView(machine),
      ...eligibility(machine, recipientLast, now),
      treasury: { balance: treasury.balance.toString(), allowance: treasury.allowance.toString() },
    };
  },

  /**
   * Returns an UNSIGNED redemption. The kiosk must validate every field against its own
   * expectations and recompute the hash itself before signing; `hash` is a convenience only.
   */
  async "refill.propose"(deps, params) {
    const registry = parseRegistry(params);
    const signer = hex(parseFelt(params.signer, "signer"));
    await deps.chain.assertRegistryAllowed(registry);
    const machine = await deps.chain.readMachine(registry, signer);
    if (!machine.exists) throw new Error("unknown machine");
    const now = deps.now();
    const recipientLast = await deps.chain.lastReleaseTo(registry, machine.recipient);
    const { nextEligibleAt, eligibleNow } = eligibility(machine, recipientLast, now);
    if (machine.remaining === 0) throw new Error("no refills left");
    await assertLive(deps, registry, machine);
    if (!eligibleNow) throw new Error(`not eligible until ${nextEligibleAt}`);

    const fields = {
      registry, chainId: deps.chain.chainId, signer,
      redemptionId: hex(BigInt("0x" + randomBytes(16).toString("hex"))),
      amount: machine.amount, recipient: machine.recipient,
      expiry: now + deps.limits.proposalTtlSeconds, epoch: machine.epoch,
    };
    return {
      registry, chainId: fields.chainId, signer, redemptionId: fields.redemptionId,
      amount: machine.amount.toString(), recipient: machine.recipient,
      expiry: fields.expiry, epoch: machine.epoch.toString(), hash: redemptionHash(fields),
    };
  },

  /** Submits a kiosk-signed redemption. Idempotent per (registry, signer, redemptionId). */
  async "refill.submit"(deps, params, ctx) {
    const registry = parseRegistry(params);
    const f = {
      signer: hex(parseFelt(params.signer, "signer")),
      redemptionId: hex(parseFelt(params.redemptionId, "redemptionId")),
      amount: parseU128(params.amount, "amount"),
      recipient: hex(parseFelt(params.recipient, "recipient")),
      expiry: parseU64(params.expiry, "expiry"),
      epoch: parseU128(params.epoch, "epoch"),
    };
    const sig = { r: hex(parseFelt(params.sig?.r, "sig.r")), s: hex(parseFelt(params.sig?.s, "sig.s")) };

    // Cheapest checks first, and an unauthenticated request must cost the real kiosk nothing:
    // verify the signature locally BEFORE any RPC, quota or gas.
    const verify = deps.verifySignature ?? verifyRedemptionSignature;
    if (!verify({ registry, chainId: deps.chain.chainId, ...f }, sig)) throw new Error("bad signature");

    const key = `${registry}:${f.signer}:${f.redemptionId}`;
    const now = deps.now();
    const known = deps.ledger.get(key);
    if (known) {
      // A tx that reverted, was rejected, or vanished must not pin the redemption forever.
      const tx = await deps.chain.txStatus(known.txHash).catch(() => null);
      const dead = tx ? tx.execution === "REVERTED" || tx.finality === "REJECTED" : now - known.at > DROPPED_AFTER_S;
      if (!dead) return { status: "submitted", txHash: known.txHash, duplicate: true };
      deps.ledger.delete(key); // isRedeemed below still wins if it actually landed
    }

    if (deps.isPaused?.()) throw new Error("worker is paused");
    await deps.chain.assertRegistryAllowed(registry);
    if (Number(f.expiry) < now + SUBMIT_SAFETY_MARGIN_S) throw new Error("authorization expired or about to");
    if (Number(f.expiry) > now + MAX_EXPIRY_AHEAD_S) throw new Error("expiry too far");

    // Cheap pre-checks so obviously-invalid requests never reach the gas account.
    const machine = await deps.chain.readMachine(registry, f.signer);
    if (!machine.exists) throw new Error("unknown machine");
    if (machine.remaining === 0) throw new Error("no refills left");
    await assertLive(deps, registry, machine);
    if (f.epoch !== machine.epoch) throw new Error("stale authorization");
    if (f.amount !== machine.amount) throw new Error("amount mismatch");
    if (!sameAddress(f.recipient, machine.recipient)) throw new Error("recipient mismatch");
    if (await deps.chain.isRedeemed(registry, f.signer, f.redemptionId)) {
      return { status: "redeemed", duplicate: true };
    }
    // Don't pay gas for a redemption the treasury cannot fund (the contract would revert anyway).
    const treasury = await deps.chain.readTreasury(registry);
    if (treasury.balance < f.amount || treasury.allowance < f.amount) throw new Error("treasury cannot fund this refill");

    // Only a request that passed every free check may consume the signer's hourly quota (a replayed old
    // signature fails above, so it cannot be used to lock a kiosk out).
    if (!deps.limiter.allow(`submit:${f.signer}`, deps.limits.submitsPerSignerPerHour, 3_600_000)) {
      throw new Error("rate limited");
    }
    const ownerBudget = deps.limits.perOwnerDailyGasFri;
    const extra = ownerBudget !== undefined && treasury.owner ? { owner: hex(BigInt(treasury.owner)), ownerBudget } : {};
    const reservedAt = Date.now();
    if (!deps.limiter.reserveGas(deps.limits.maxFeeFri, deps.limits.dailyGasBudgetFri, reservedAt, registry, deps.limits.perRegistryDailyGasFri, extra)) {
      throw new Error("worker gas budget exhausted for today");
    }
    let submitted;
    try {
      submitted = await deps.chain.submitRedeem(registry, { ...f }, sig, { maxFeeFri: deps.limits.maxFeeFri });
    } catch (err) {
      deps.limiter.refundGas(deps.limits.maxFeeFri, registry, reservedAt, extra); // nothing was sent, nothing was spent
      throw err;
    }
    const { txHash, estimatedFeeFri } = submitted;
    // Settle the reservation to the tx's worst-case cost (its signed resource bounds), so the budget isn't wasted.
    const worst = submitted.maxCostFri ?? estimatedFeeFri * 2n;
    const charged = worst < deps.limits.maxFeeFri ? worst : deps.limits.maxFeeFri;
    deps.limiter.refundGas(deps.limits.maxFeeFri - charged, registry, reservedAt, extra);
    deps.ledger.set(key, { txHash, at: now });
    deps.log?.(`submitted ${key} tx=${txHash} fee~${estimatedFeeFri}`);
    try {
      deps.onSubmitted?.({
        kind: "refill", registry, jobId: f.signer, owner: f.recipient, txHash, at: now,
        maxFeeFri: charged, result: { redemptionId: f.redemptionId, amount: f.amount.toString(), recipient: f.recipient },
      });
    } catch (err) {
      deps.log?.(`could not record receipt for ${key}: ${err?.message ?? err}`);
    }
    return { status: "submitted", txHash };
  },

  /** Lets the kiosk confirm settlement. The chain, not the worker's word, is authoritative. */
  async "refill.result"(deps, params) {
    const registry = parseRegistry(params);
    const signer = hex(parseFelt(params.signer, "signer"));
    const redemptionId = hex(parseFelt(params.redemptionId, "redemptionId"));
    await deps.chain.assertRegistryAllowed(registry);
    const redeemed = await deps.chain.isRedeemed(registry, signer, redemptionId);
    const known = deps.ledger.get(`${registry}:${signer}:${redemptionId}`);
    const tx = known ? await deps.chain.txStatus(known.txHash).catch(() => null) : null;
    return { redeemed, txHash: known?.txHash ?? null, tx };
  },
};
