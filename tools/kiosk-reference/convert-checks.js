// REFERENCE for the kiosk: what must hold before signing a conversion OutsideExecution. The worker builds the calls;
// the kiosk signs only calls that pass these checks. Throws Error('<reason>') on the first failure.
import { hash, num } from "starknet";

const eq = (a, b) => BigInt(a) === BigInt(b);
const sel = (n) => hash.getSelectorFromName(n);
const u256 = (lo, hi) => BigInt(lo) + (BigInt(hi) << 128n);
const need = (c, m) => { if (!c) throw new Error(m); };

export const PINNED = {
  SN_MAIN: {
    usdc: "0x033068F6539f8e6e6b131e6B2B814e6c34A5224bC66947c47DaB9dFeE93b35fb",
    strkbtc: "0x0787150e306e6eae6e3f79dea881770e8bbff2c1b8eb490f969669ee945b3135",
    avnuRouter: "0x04270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f",
    gardenHtlc: "0x03ea2a07a13b899994c25da0ff2c68815468a4e4cc00a3eb8b15be94000631d0",
  },
};

// Stage "swap": USDC -> strkBTC through the AVNU router, output to our own account.
// maxCostBps: how far below fair value (usdcAmount / btcUsd) the guaranteed minimum may be.
export function checkSwapCalls(calls, { chain = "SN_MAIN", account, usdcAmount, btcUsd, maxCostBps = 300 }) {
  const P = PINNED[chain];
  need(calls.length === 2, "swap: expected exactly 2 calls");
  const [ap, sw] = calls;
  need(eq(ap.to, P.usdc) && eq(ap.selector, sel("approve")), "swap: first call must be USDC.approve");
  need(eq(ap.calldata[0], P.avnuRouter) && u256(ap.calldata[1], ap.calldata[2]) === BigInt(usdcAmount), "swap: approve must be exactly the router and the amount");
  need(eq(sw.to, P.avnuRouter) && eq(sw.selector, sel("multi_route_swap")), "swap: second call must be router.multi_route_swap");
  const d = sw.calldata;
  need(eq(d[0], P.usdc) && u256(d[1], d[2]) === BigInt(usdcAmount), "swap: sells the wrong token/amount");
  need(eq(d[3], P.strkbtc), "swap: must buy strkBTC");
  need(eq(d[8], account), "swap: beneficiary must be our own account");
  need(BigInt(d[9]) === 0n, "swap: integrator fee must be 0");
  const minSats = u256(d[6], d[7]);
  const fairSats = (BigInt(usdcAmount) * 10000n) / BigInt(Math.round(btcUsd * 100)); // usdc base units (1e-6) -> sats (1e-8): usdc*100/btcUsd
  need(minSats * 10000n >= fairSats * BigInt(10000 - maxCostBps), "swap: guaranteed minimum output is too low");
  return { minSats };
}

// Stage "bridge": strkBTC -> native BTC through the Garden HTLC. `order` is the record the KIOSK fetched itself from
// GET /orders/{id} (never trust the worker's copy); `btcDeposit` is the kiosk's own Spark L1 deposit address.
export function checkBridgeCalls(calls, { chain = "SN_MAIN", account, sats, order, btcDeposit, minNetBps = 9850 }) {
  const P = PINNED[chain];
  const src = order.source_swap, dst = order.destination_swap;
  need(calls.length === 2, "bridge: expected exactly 2 calls");
  const [ap, it] = calls;
  need(eq(src.htlc_address, P.gardenHtlc) && eq(src.token_address, P.strkbtc), "bridge: order is not on the pinned HTLC/token");
  need(eq(src.initiator, account) && BigInt(src.amount) === BigInt(sats), "bridge: order source is not our account/amount");
  need(dst.redeemer === btcDeposit, "bridge: BTC destination is not our own deposit address");
  need(BigInt(dst.amount) * 10000n >= BigInt(sats) * BigInt(minNetBps), "bridge: net BTC amount too low");
  need(eq(ap.to, P.strkbtc) && eq(ap.selector, sel("approve")) && eq(ap.calldata[0], P.gardenHtlc) && u256(ap.calldata[1], ap.calldata[2]) === BigInt(sats), "bridge: approve must be exactly the HTLC and the amount");
  need(eq(it.to, P.gardenHtlc) && eq(it.selector, sel("initiate")), "bridge: second call must be HTLC.initiate");
  const h = src.secret_hash.replace(/^0x/, "").padStart(64, "0");
  const want = [src.redeemer, src.timelock, sats, 0, "0x" + h.slice(0, 32), "0x" + h.slice(32)];
  need(it.calldata.length === 6 && want.every((w, i) => eq(w, it.calldata[i])), "bridge: initiate calldata does not match the order record");
  return { orderId: order.order_id };
}
