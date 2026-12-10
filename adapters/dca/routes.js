// Route sources for DcaRegistry.execute(plan_id, epoch, routes: Array<felt252>, worker_fee).
//
// `routes` is the Serde encoding of the router's `routes` argument WITH its length prefix: exactly AVNU's
// `/swap/v2/build` calldata from index 11 on, passed through verbatim (contracts README, deviation 1: the
// live mainnet router rejects the typed RouteSwap layout and fills the flat one AVNU's build emits, so
// re-encoding the routes would break mainnet). The registry fixes every other swap argument itself and
// all guarantees come from its oracle minimum and balance deltas; the routes are untrusted input.
//
//  - "avnu": quotes + build with takerAddress = registry (beneficiary = the registry, C1).
//  - "mock": Sepolia only. AVNU Sepolia has no liquidity, so the registry there points at MockRouter,
//    which takes one flat route `[1, sell, buy, router, 10^12, 0]` (contracts/scripts/smoke-sepolia.sh).
import { ProtocolError, hex, MULTI_ROUTE_SWAP_INDEX as I } from "starknet-worker-protocol";

export const AVNU_SWAP_API = {
  SN_MAIN: "https://starknet.api.avnu.fi/swap/v2",
  SN_SEPOLIA: "https://sepolia.api.avnu.fi/swap/v2",
};
const PERCENT_100 = 10n ** 12n;
const eq = (a, b) => {
  try {
    return BigInt(a) === BigInt(b);
  } catch {
    return false;
  }
};

async function getJson(fetchFn, url, init) {
  let res;
  try {
    res = await fetchFn(url, {
      ...init,
      headers: { "user-agent": "starknet-job-worker", accept: "application/json", ...(init?.headers ?? {}) },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new ProtocolError("quote_unavailable", "swap quote service unreachable");
  }
  let body = null;
  try {
    body = await res.json();
  } catch { /* keep null */ }
  return { status: res.status, body };
}

/** One AVNU quote (also used by job.quote). */
export async function avnuQuote({ chainId, fetch: fetchFn = globalThis.fetch, tokenIn, tokenOut, swapIn, taker }) {
  const api = AVNU_SWAP_API[chainId];
  const q = new URLSearchParams({ sellTokenAddress: tokenIn, buyTokenAddress: tokenOut, sellAmount: hex(swapIn), takerAddress: taker, size: "1" });
  const r = await getJson(fetchFn, `${api}/quotes?${q}`);
  const quote = Array.isArray(r.body) ? r.body[0] : null;
  if (!quote || typeof quote.quoteId !== "string" || quote.quoteId.length > 200) throw new ProtocolError("quote_unavailable", "no quotes available");
  return { quoteId: quote.quoteId, buyAmount: BigInt(quote.buyAmount) };
}

/**
 * AVNU build for `swapIn` of tokenIn → tokenOut with the registry as taker/beneficiary; returns the
 * calldata tail from index 11 (the routes argument, length prefix included) after checking the head.
 */
export async function avnuRoutes({ chainId, fetch: fetchFn = globalThis.fetch, registry, router, tokenIn, tokenOut, swapIn }) {
  const quote = await avnuQuote({ chainId, fetch: fetchFn, tokenIn, tokenOut, swapIn, taker: registry });
  const built = await getJson(fetchFn, `${AVNU_SWAP_API[chainId]}/build`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ quoteId: quote.quoteId, takerAddress: registry, slippage: 0.01, includeApprove: false }),
  });
  const calls = built.body?.calls;
  const swap = Array.isArray(calls) ? calls.find((c) => c?.entrypoint === "multi_route_swap") : undefined;
  const bad = (m) => new ProtocolError("quote_unavailable", `swap build rejected: ${m}`);
  if (!swap || !Array.isArray(swap.calldata)) throw bad("no multi_route_swap call");
  if (!eq(swap.contractAddress, router)) throw bad("router differs from the registry's router");
  const d = swap.calldata;
  if (d.length <= I.routesLength + 1) throw bad("no routes");
  if (!eq(d[I.sellToken], tokenIn) || !eq(d[I.sellAmountLow], swapIn) || !eq(d[I.sellAmountLow + 1], 0)) throw bad("wrong sell token/amount");
  if (!eq(d[I.buyToken], tokenOut)) throw bad("wrong buy token");
  if (!eq(d[I.beneficiary], registry)) throw bad("beneficiary must be the registry");
  const tail = d.slice(I.routesLength).map((x) => hex(BigInt(x)));
  if (BigInt(tail[0]) === 0n || BigInt(tail[0]) > 16n) throw bad("route count out of range");
  return { routes: tail, quotedOut: quote.buyAmount, source: "avnu" };
}

/** Sepolia MockRouter: a single flat route selling everything into tokenOut. */
export function mockRoutes({ router, tokenIn, tokenOut }) {
  return { routes: ["0x1", hex(BigInt(tokenIn)), hex(BigInt(tokenOut)), hex(BigInt(router)), hex(PERCENT_100), "0x0"], quotedOut: null, source: "mock" };
}
