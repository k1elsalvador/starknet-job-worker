// Kiosk conversion USDC -> strkBTC -> native BTC (REFILL-PROTOCOL.md "Conversion", KIOSK-REFILL-SPEC.md §8).
// The worker orchestrates and pays gas; the kiosk signs one SNIP-9 v2 outside execution per stage and
// re-checks every call itself (tools/kiosk-reference/convert-checks.js). The worker never holds a key.
//
// Abuse rules (R2.6 and the worker's own gas):
//  * convert.propose / submit / deploy.* are GATED: `account` must be the on-chain `recipient` of a
//    registered machine (`registry`, `signer`) on an allowed registry. Nobody else can make this worker
//    create Garden orders or pay gas.
//  * convert.submit only relays an outside execution that THIS worker proposed for that account and stage,
//    byte for byte. The worker is not a general gas relay for arbitrary signed outside executions.
//  * Garden "no quotes available" is a normal wait (quote_unavailable), never an internal error.
//  * Fixed upstream URLs only (Garden API from the protocol constants, AVNU API below). Order ids are
//    validated as hex before they go into a URL path. No caller-chosen URL or path.
import { randomBytes } from "node:crypto";
import { CallData, ec, hash, num, v3hash, EDAMode } from "starknet";
import {
  ANY_CALLER, MAX_SOURCE_TIMELOCK, ProtocolError, hex, outsideHash, outsideTypedData, parseFelt, sameAddress,
} from "starknet-worker-protocol";
import { parseRegistry } from "./methods.js";
import { maxCostOf, u256 } from "../../core/gas-lane.js";

/** AVNU swap API per chain (SPIKES.md §3: the Sepolia API has no liquidity sources). */
export const AVNU_API = {
  SN_MAIN: "https://starknet.api.avnu.fi/swap/v2",
  SN_SEPOLIA: "https://sepolia.api.avnu.fi/swap/v2",
};
/** OpenZeppelin Account v1.0.0, the kiosk account class (same hash on mainnet and Sepolia; kiosk-reference/derive.js). */
export const OZ_ACCOUNT_CLASS = "0x05b4b537eaa2399e3aa99c4e2e0208ebd6c71bc1467938cd52c798c601e43564";

const STAGES = new Set(["swap", "bridge"]);
const sel = (n) => hash.getSelectorFromName(n);
const eqA = (a, b) => {
  try {
    return BigInt(a) === BigInt(b);
  } catch {
    return false;
  }
};
const quoteUnavailable = () => new ProtocolError("quote_unavailable", "no quotes available");
const ORDER_ID = /^(0x)?[0-9a-fA-F]{1,128}$/;
const BECH32_TAIL = "[02-9ac-hj-np-z]";

export const CONVERT_DEFAULTS = {
  minConvertUsdc: 20,
  maxConvertUsdc: 500,
  slippage: 0.005,
  minNetBps: 9850,
  proposalTtlSeconds: 600,
  submitsPerAccountPerHour: 6,
  proposalsPerAccountPerHour: 12,
  /** STRK the worker may send once per kiosk account to pay its own deploy_account fee (kiosk spec 8.4). */
  deploySponsorMaxFri: 100_000_000_000_000_000n, // 0.1 STRK
  /** Outside-execution Caller: the worker's own lane address ("worker") or ANY_CALLER ("any"). */
  outsideCaller: "worker",
};

/** Validates a BTC deposit address for the chain: mainnet bc1q/bc1p, testnet tb1q/tb1p (bech32/bech32m charset). */
export function parseBtcDeposit(value, chainId) {
  const hrp = chainId === "SN_MAIN" ? "bc" : "tb";
  if (typeof value !== "string" || !new RegExp(`^${hrp}1[qp]${BECH32_TAIL}{38,58}$`).test(value)) {
    throw new ProtocolError("invalid_request", "btcDeposit must be your own unused segwit address for this chain");
  }
  return value;
}

/** Canonical form of an outside execution, for exact comparison with what was proposed. */
export function canonicalOutside(o) {
  if (!o || typeof o !== "object" || !Array.isArray(o.calls) || o.calls.length === 0 || o.calls.length > 8) {
    throw new ProtocolError("invalid_request", "outside is malformed");
  }
  const f = (v, n) => hex(parseFelt(v, n));
  return {
    caller: f(o.caller, "outside.caller"),
    nonce: f(o.nonce, "outside.nonce"),
    executeAfter: Number(parseFelt(o.executeAfter, "outside.executeAfter")),
    executeBefore: Number(parseFelt(o.executeBefore, "outside.executeBefore")),
    calls: o.calls.map((c, i) => {
      if (!c || !Array.isArray(c.calldata) || c.calldata.length > 256) throw new ProtocolError("invalid_request", `outside.calls[${i}] is malformed`);
      return { to: f(c.to, "call.to"), selector: f(c.selector, "call.selector"), calldata: c.calldata.map((x) => f(x, "call.calldata")) };
    }),
  };
}

const sameOutside = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Calldata of `execute_from_outside_v2(outside_execution: OutsideExecution, signature: Array<felt252>)`. */
export function executeFromOutsideCall(account, outside, signature) {
  const calldata = [
    outside.caller, outside.nonce, hex(outside.executeAfter), hex(outside.executeBefore),
    hex(outside.calls.length),
    ...outside.calls.flatMap((c) => [c.to, c.selector, hex(c.calldata.length), ...c.calldata]),
    hex(signature.length), ...signature,
  ];
  return { contractAddress: account, entrypoint: "execute_from_outside_v2", calldata };
}

function parseSignature(sig) {
  const arr = Array.isArray(sig) ? sig : [sig?.r, sig?.s];
  if (arr.length !== 2) throw new ProtocolError("invalid_request", "signature must be {r, s}");
  return arr.map((x, i) => hex(parseFelt(x, i === 0 ? "signature.r" : "signature.s")));
}

/** STARK ECDSA check against an x-only public key (both y parities, like verifyRedemptionSignature). Never throws. */
export function verifyStarkSignature(msgHash, [r, s], publicKey) {
  try {
    const signature = new ec.starkCurve.Signature(BigInt(r), BigInt(s));
    const h = BigInt(msgHash).toString(16).padStart(64, "0");
    const x = BigInt(publicKey).toString(16).padStart(64, "0");
    return ["02", "03"].some((p) => {
      try {
        return ec.starkCurve.verify(signature, h, p + x);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ upstream HTTP (fixed hosts)

async function getJson(deps, url, init) {
  const doFetch = deps.convert.fetch ?? globalThis.fetch;
  let res;
  try {
    res = await doFetch(url, {
      ...init,
      headers: { "user-agent": "starknet-job-worker", accept: "application/json", ...(init?.headers ?? {}) },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new ProtocolError("quote_unavailable", "conversion service unreachable");
  }
  let body;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

const isNoQuotes = (body) => /no quotes? available|no route/i.test(JSON.stringify(body ?? "").slice(0, 2000));

// ------------------------------------------------------------------ chain helpers

async function balance(deps, token, account) {
  const r = await deps.chain.call(token, "balance_of", [account]);
  return u256(r[0], r[1] ?? 0);
}

async function isDeployed(deps, account) {
  try {
    await deps.chain.provider.getClassHashAt(account);
    return true;
  } catch {
    return false;
  }
}

/** R2.6: `account` must be the recipient of a registered machine on an allowed registry. */
export async function gateRecipient(deps, params) {
  if (params.registry === undefined || params.signer === undefined) {
    throw new ProtocolError("invalid_request", "registry and signer are required (the machine whose recipient is this account)");
  }
  const registry = parseRegistry(params);
  const signer = hex(parseFelt(params.signer, "signer"));
  const account = hex(parseFelt(params.account, "account"));
  await deps.chain.assertRegistryAllowed(registry);
  const machine = await deps.chain.readMachine(registry, signer);
  if (!machine.exists) throw new Error("unknown machine");
  if (!sameAddress(machine.recipient, account)) throw new Error("account is not a registered machine recipient");
  return { registry, signer, account, machine };
}

function parseStage(params) {
  if (!STAGES.has(params.stage)) throw new ProtocolError("invalid_request", 'stage must be "swap" or "bridge"');
  return params.stage;
}

const cfg = (deps) => ({ ...CONVERT_DEFAULTS, ...(deps.convert.config ?? {}) });
const usdcUnits = (deps, n) => BigInt(Math.round(n * 10 ** deps.convert.constants.tokens.usdc.decimals));

// ------------------------------------------------------------------ swap: AVNU build, checked like the kiosk will

export async function buildSwap(deps, account, amount) {
  const C = deps.convert.constants;
  const c = cfg(deps);
  const api = AVNU_API[C.chainId];
  const q = new URLSearchParams({
    sellTokenAddress: C.tokens.usdc.address, buyTokenAddress: C.tokens.strkbtc.address,
    sellAmount: hex(amount), takerAddress: account, size: "1",
  });
  const quotes = await getJson(deps, `${api}/quotes?${q}`);
  const quote = Array.isArray(quotes.body) ? quotes.body[0] : null;
  if (!quote || typeof quote.quoteId !== "string" || quote.quoteId.length > 200) throw quoteUnavailable();
  const built = await getJson(deps, `${api}/build`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ quoteId: quote.quoteId, takerAddress: account, slippage: c.slippage, includeApprove: true }),
  });
  const calls = built.body?.calls;
  if (!Array.isArray(calls) || calls.length !== 2) throw quoteUnavailable();
  const [ap, sw] = calls;
  const router = C.avnu.exchange;
  const bad = (m) => new ProtocolError("would_revert", `swap build rejected: ${m}`);
  if (!eqA(ap.contractAddress, C.tokens.usdc.address) || ap.entrypoint !== "approve") throw bad("first call must be USDC.approve");
  if (!eqA(ap.calldata?.[0], router) || u256(ap.calldata[1], ap.calldata[2] ?? 0) !== amount) throw bad("approve must be exactly the router and the amount");
  if (!eqA(sw.contractAddress, router) || sw.entrypoint !== "multi_route_swap") throw bad("second call must be router.multi_route_swap");
  const d = sw.calldata ?? [];
  if (!eqA(d[0], C.tokens.usdc.address) || u256(d[1], d[2]) !== amount) throw bad("sells the wrong token/amount");
  if (!eqA(d[3], C.tokens.strkbtc.address)) throw bad("must buy strkBTC");
  if (!eqA(d[8], account)) throw bad("beneficiary must be the kiosk account");
  if (BigInt(d[9]) !== 0n) throw bad("integrator fee must be 0");
  const minOut = u256(d[6], d[7]);
  const quoted = BigInt(quote.buyAmount);
  const floorBps = BigInt(Math.floor((1 - c.slippage) * 10000)) - 1n;
  if (minOut * 10000n < quoted * floorBps) throw bad("guaranteed minimum output is below the quote and slippage");
  const outsideCalls = calls.map((x) => ({ to: hex(BigInt(x.contractAddress)), selector: sel(x.entrypoint), calldata: x.calldata.map((v) => hex(BigInt(v))) }));
  return { calls: outsideCalls, minOut, quotedOut: quoted };
}

// ------------------------------------------------------------------ bridge: Garden order, created worker-side

export async function buildBridge(deps, account, sats, btcDeposit) {
  const C = deps.convert.constants;
  const c = cfg(deps);
  const G = C.garden;
  const qs = new URLSearchParams({ from: G.sourceAsset, to: G.destinationAsset, from_amount: sats.toString() });
  const qr = await getJson(deps, `${G.api}/quote?${qs}`);
  const quote = qr.body?.result?.[0];
  if (!quote) {
    if (isNoQuotes(qr.body) || qr.status === 400 || qr.status === 404) throw quoteUnavailable();
    throw new ProtocolError("quote_unavailable", "conversion service unavailable");
  }
  const out = BigInt(quote.destination?.amount ?? 0);
  if (out * 10000n < sats * BigInt(c.minNetBps)) throw new ProtocolError("quote_unavailable", "Garden fee above the kiosk's limit; try later");
  if (typeof quote.solver_id !== "string" || quote.solver_id.length > 200) throw quoteUnavailable();
  const headers = { "content-type": "application/json" };
  if (deps.convert.gardenAppId) headers["garden-app-id"] = deps.convert.gardenAppId;
  const body = {
    source: { asset: G.sourceAsset, owner: account, amount: sats.toString() },
    destination: { asset: G.destinationAsset, owner: btcDeposit, amount: out.toString() },
    solver_id: quote.solver_id,
  };
  const created = await getJson(deps, `${G.api}/orders`, { method: "POST", headers, body: JSON.stringify(body) });
  if (created.status === 401 || created.status === 403) throw new ProtocolError("quote_unavailable", "Garden requires an App ID (worker gardenAppId)");
  if (created.body?.status !== "Ok" || !ORDER_ID.test(String(created.body?.result?.order_id ?? ""))) {
    if (isNoQuotes(created.body)) throw quoteUnavailable();
    throw new ProtocolError("quote_unavailable", "Garden did not create the order");
  }
  const orderId = String(created.body.result.order_id);
  const fetched = await getJson(deps, `${G.api}/orders/${orderId}`);
  const order = fetched.body?.result;
  const src = order?.source_swap;
  const dst = order?.destination_swap;
  const bad = (m) => new ProtocolError("would_revert", `bridge order rejected: ${m}`);
  if (!src || !dst) throw bad("order record unavailable");
  if (!eqA(src.htlc_address, G.htlc) || !eqA(src.token_address, C.tokens.strkbtc.address)) throw bad("order is not on the pinned HTLC/token");
  if (!eqA(src.initiator, account) || BigInt(src.amount) !== sats) throw bad("order source is not the kiosk account/amount");
  if (dst.redeemer !== btcDeposit) throw bad("BTC destination is not the kiosk deposit address");
  if (BigInt(dst.amount) * 10000n < sats * BigInt(c.minNetBps)) throw bad("net BTC amount too low");
  if (BigInt(src.timelock) > BigInt(MAX_SOURCE_TIMELOCK)) throw bad("source timelock too long");
  const h = String(src.secret_hash).replace(/^0x/, "").padStart(64, "0");
  if (!/^[0-9a-fA-F]{64}$/.test(h)) throw bad("secret hash malformed");
  // Rebuilt from the order record; Garden's unlimited approval is replaced by the exact amount.
  const calls = [
    { to: hex(BigInt(C.tokens.strkbtc.address)), selector: sel("approve"), calldata: [hex(BigInt(G.htlc)), hex(sats), "0x0"] },
    {
      to: hex(BigInt(G.htlc)), selector: sel("initiate"),
      calldata: [hex(BigInt(src.redeemer)), hex(BigInt(src.timelock)), hex(sats), "0x0", hex(BigInt("0x" + h.slice(0, 32))), hex(BigInt("0x" + h.slice(32)))],
    },
  ];
  return { calls, orderId, netSats: BigInt(dst.amount) };
}

// ------------------------------------------------------------------ methods

const proposalKey = (account, stage) => `${account}:${stage}`;

export const convertMethods = {
  /** Balances and the next stage. Public read: no gate. */
  async "convert.status"(deps, params) {
    const C = deps.convert.constants;
    const c = cfg(deps);
    const account = hex(parseFelt(params.account, "account"));
    const [deployed, usdc, strkbtc] = await Promise.all([
      isDeployed(deps, account), balance(deps, C.tokens.usdc.address, account), balance(deps, C.tokens.strkbtc.address, account),
    ]);
    const out = { deployed, usdc: usdc.toString(), strkbtc: strkbtc.toString() };
    if (!deployed) return { ...out, stage: "waiting", reason: "account not deployed" };
    if (strkbtc >= BigInt(C.garden.minSats)) return { ...out, stage: "bridge" };
    if (usdc >= usdcUnits(deps, c.minConvertUsdc)) return { ...out, stage: "swap" };
    return { ...out, stage: "idle" };
  },

  /** Builds one stage's calls and returns the UNSIGNED outside execution. Gated (R2.6). */
  async "convert.propose"(deps, params) {
    const C = deps.convert.constants;
    const c = cfg(deps);
    const stage = parseStage(params);
    const btcDeposit = stage === "bridge" ? parseBtcDeposit(params.btcDeposit, C.chainId) : undefined;
    const { registry, signer, account } = await gateRecipient(deps, params);
    if (!deps.limiter.allow(`convertp:${account}`, c.proposalsPerAccountPerHour, 3_600_000)) throw new Error("rate limited");
    if (!(await isDeployed(deps, account))) throw new ProtocolError("not_ready", "account not deployed");

    let built;
    let amount;
    if (stage === "swap") {
      const bal = await balance(deps, C.tokens.usdc.address, account);
      const cap = usdcUnits(deps, c.maxConvertUsdc);
      amount = bal < cap ? bal : cap;
      if (amount < usdcUnits(deps, c.minConvertUsdc)) throw new ProtocolError("not_ready", "nothing to convert");
      built = await buildSwap(deps, account, amount);
    } else {
      const bal = await balance(deps, C.tokens.strkbtc.address, account);
      amount = C.garden.maxSats !== null && bal > BigInt(C.garden.maxSats) ? BigInt(C.garden.maxSats) : bal;
      if (amount < BigInt(C.garden.minSats)) throw new ProtocolError("not_ready", "nothing to convert");
      built = await buildBridge(deps, account, amount, btcDeposit);
    }
    const now = deps.now();
    const outside = {
      caller: c.outsideCaller === "any" ? ANY_CALLER : hex(BigInt(deps.chain.account.address)),
      nonce: hex(BigInt("0x" + randomBytes(16).toString("hex"))),
      executeAfter: now - 60,
      executeBefore: now + Math.min(c.proposalTtlSeconds, 900),
      calls: built.calls,
    };
    const msgHash = hex(BigInt(outsideHash(account, outsideTypedData(C.chainId, outside))));
    deps.proposals.set(proposalKey(account, stage), {
      outside: canonicalOutside(outside), hash: msgHash, registry, signer, amount: amount.toString(),
      gardenOrderId: built.orderId ?? null, createdAt: now,
    });
    return { stage, chainId: C.chainId, outside, ...(built.orderId ? { gardenOrderId: built.orderId } : {}), hash: msgHash };
  },

  /** Relays the kiosk-signed outside execution this worker proposed, and pays the gas. Gated (R2.6). */
  async "convert.submit"(deps, params) {
    const c = cfg(deps);
    const stage = parseStage(params);
    const account = hex(parseFelt(params.account, "account"));
    const outside = canonicalOutside(params.outside);
    const signature = parseSignature(params.signature);
    // Free checks first: ledger and proposal are local state. A kiosk resending the same signed outside
    // execution (reply timeout) gets the transaction it already has, like refill.submit.
    const key = `convert:${account}:${outside.nonce}`;
    const known = deps.ledger.get(key);
    if (known && known.outside && sameOutside(known.outside, outside)) {
      const tx = await deps.chain.txStatus(known.txHash).catch(() => null);
      const dead = tx ? tx.execution === "REVERTED" || tx.finality === "REJECTED" : deps.now() - known.at > 600;
      if (!dead) return { status: "submitted", txHash: known.txHash, duplicate: true };
      deps.ledger.delete(key);
      throw new ProtocolError("invalid_request", "that transaction failed; call convert.propose again");
    }
    const proposal = deps.proposals.get(proposalKey(account, stage));
    if (!proposal || !sameOutside(proposal.outside, outside)) throw new ProtocolError("invalid_request", "no matching proposal; call convert.propose again");
    if (outside.executeBefore < deps.now() + 30) throw new Error("authorization expired or about to");
    if (deps.isPaused?.()) throw new Error("worker is paused");
    const { registry, machine } = await gateRecipient(deps, { ...params, registry: params.registry ?? proposal.registry, signer: params.signer ?? proposal.signer });
    // Verify the account signature locally before simulation or gas (OZ account: get_public_key).
    const [pub] = await deps.chain.call(account, "get_public_key");
    if (!verifyStarkSignature(proposal.hash, signature, pub)) throw new Error("bad signature");
    if (!deps.limiter.allow(`converts:${account}`, c.submitsPerAccountPerHour, 3_600_000)) throw new Error("rate limited");
    const L = deps.limits;
    const reservedAt = Date.now();
    if (!deps.limiter.reserveGas(L.maxFeeFri, L.dailyGasBudgetFri, reservedAt, registry, L.perRegistryDailyGasFri)) {
      throw new Error("worker gas budget exhausted for today");
    }
    let submitted;
    try {
      submitted = await deps.chain.submit(executeFromOutsideCall(account, outside, signature), { maxFeeFri: L.maxFeeFri, revertPrefix: "convert would revert" });
    } catch (err) {
      deps.limiter.refundGas(L.maxFeeFri, registry, reservedAt);
      throw err;
    }
    const charged = submitted.maxCostFri < L.maxFeeFri ? submitted.maxCostFri : L.maxFeeFri;
    deps.limiter.refundGas(L.maxFeeFri - charged, registry, reservedAt);
    const now = deps.now();
    deps.ledger.set(key, { txHash: submitted.txHash, at: now, outside });
    deps.proposals.set(`sub:${proposalKey(account, stage)}`, { txHash: submitted.txHash, at: now, gardenOrderId: proposal.gardenOrderId });
    deps.proposals.delete(proposalKey(account, stage));
    deps.log?.(`convert ${stage} ${account} tx=${submitted.txHash}`);
    try {
      deps.onSubmitted?.({
        kind: "refill", registry, jobId: proposal.signer, owner: machine.recipient, txHash: submitted.txHash, at: now, maxFeeFri: charged,
        result: { op: `convert.${stage}`, account, amount: proposal.amount, gardenOrderId: proposal.gardenOrderId },
      });
    } catch { /* bookkeeping only */ }
    return { status: "submitted", txHash: submitted.txHash };
  },

  /** Settlement hint. The kiosk's truth is its own balances and, for the bridge, its own Bitcoin wallet. */
  async "convert.result"(deps, params) {
    const stage = parseStage(params);
    const account = hex(parseFelt(params.account, "account"));
    const sub = deps.proposals.get(`sub:${proposalKey(account, stage)}`);
    if (!sub) return { done: false };
    const tx = await deps.chain.txStatus(sub.txHash).catch(() => null);
    if (stage === "swap" || !sub.gardenOrderId) return { done: tx?.execution === "SUCCEEDED", txHash: sub.txHash };
    if (tx?.execution !== "SUCCEEDED" || !ORDER_ID.test(sub.gardenOrderId)) return { done: false, txHash: sub.txHash };
    const r = await getJson(deps, `${deps.convert.constants.garden.api}/orders/${sub.gardenOrderId}`).catch(() => null);
    const btcTxId = r?.body?.result?.destination_swap?.redeem_tx_hash;
    return btcTxId ? { done: true, txHash: sub.txHash, btcTxId: String(btcTxId).slice(0, 100) } : { done: false, txHash: sub.txHash };
  },

  /**
   * Sponsored one-time account deployment (kiosk spec 8.4). Sends the account at most
   * `deploySponsorMaxFri` STRK once, then returns the UNSIGNED V3 deploy_account fields and their hash.
   * The kiosk recomputes the hash itself (pinned vector in adapters/refill/test/convert.test.js) and
   * signs it with the account key; the account pays its own deployment fee from the sponsored STRK.
   */
  async "convert.deploy.propose"(deps, params) {
    const C = deps.convert.constants;
    const c = cfg(deps);
    const { registry, account } = await gateRecipient(deps, params);
    const publicKey = hex(parseFelt(params.publicKey, "publicKey"));
    const expected = hex(BigInt(hash.calculateContractAddressFromHash(publicKey, OZ_ACCOUNT_CLASS, [publicKey], 0)));
    if (!sameAddress(expected, account)) throw new ProtocolError("invalid_request", "account does not match publicKey");
    if (await isDeployed(deps, account)) throw new ProtocolError("invalid_request", "account already deployed");
    if (!deps.limiter.allow(`deployp:${account}`, 6, 3_600_000)) throw new Error("rate limited");

    const constructorCalldata = [publicKey];
    const est = await deps.chain.provider.getDeployAccountEstimateFee(
      { classHash: OZ_ACCOUNT_CLASS, constructorCalldata, addressSalt: publicKey },
      { nonce: 0, version: "0x3", resourceBounds: undefined, tip: 0, paymasterData: [], accountDeploymentData: [], nonceDataAvailabilityMode: EDAMode.L1, feeDataAvailabilityMode: EDAMode.L1 },
      undefined, true,
    );
    const resourceBounds = boundsBN(est.resourceBounds);
    const { maxCostFri } = maxCostOf(est);
    if (maxCostFri > c.deploySponsorMaxFri) throw new ProtocolError("gas_budget", "deployment fee above the sponsorship cap; try later");

    let sponsorTxHash = null;
    const sponsored = deps.proposals.get(`deploysponsor:${account}`);
    const have = await balance(deps, C.tokens.strk.address, account);
    if (have < maxCostFri) {
      if (sponsored) throw new ProtocolError("not_ready", "sponsorship already sent; waiting for it to settle");
      if (deps.isPaused?.()) throw new Error("worker is paused");
      const amount = maxCostFri - have;
      const L = deps.limits;
      const reservedAt = Date.now();
      if (!deps.limiter.reserveGas(L.maxFeeFri + amount, L.dailyGasBudgetFri, reservedAt, registry, L.perRegistryDailyGasFri)) {
        throw new Error("worker gas budget exhausted for today");
      }
      try {
        const sent = await deps.chain.submit(
          { contractAddress: C.tokens.strk.address, entrypoint: "transfer", calldata: CallData.compile({ to: account, amount: { low: amount, high: 0 } }) },
          { maxFeeFri: L.maxFeeFri, revertPrefix: "sponsorship would revert" },
        );
        sponsorTxHash = sent.txHash;
        const charged = sent.maxCostFri < L.maxFeeFri ? sent.maxCostFri : L.maxFeeFri;
        deps.limiter.refundGas(L.maxFeeFri - charged, registry, reservedAt);
      } catch (err) {
        deps.limiter.refundGas(L.maxFeeFri + amount, registry, reservedAt);
        throw err;
      }
      deps.proposals.set(`deploysponsor:${account}`, { txHash: sponsorTxHash, amount: amount.toString(), at: deps.now() });
    }
    const fields = deployFields(C.chainIdHex, account, publicKey, resourceBounds);
    deps.proposals.set(`deploy:${account}`, { fields: serializeDeploy(fields), createdAt: deps.now() });
    return { ...serializeDeploy(fields), sponsorTxHash };
  },

  /** Broadcasts the kiosk-signed deploy_account built by convert.deploy.propose (the account pays). */
  async "convert.deploy.submit"(deps, params) {
    const { account } = await gateRecipient(deps, params);
    const signature = parseSignature(params.signature);
    const stored = deps.proposals.get(`deploy:${account}`);
    if (!stored) throw new ProtocolError("invalid_request", "no matching proposal; call convert.deploy.propose again");
    const f = stored.fields;
    if (!verifyStarkSignature(f.hash, signature, f.constructorCalldata[0])) throw new Error("bad signature");
    if (await isDeployed(deps, account)) return { status: "submitted", txHash: deps.proposals.get(`deploytx:${account}`)?.txHash ?? null, duplicate: true };
    const rb = boundsBN(f.resourceBounds);
    const r = await deps.chain.provider.deployAccountContract(
      { classHash: f.classHash, constructorCalldata: f.constructorCalldata, addressSalt: f.contractAddressSalt, signature },
      { nonce: 0, version: "0x3", resourceBounds: rb, tip: 0, paymasterData: [], accountDeploymentData: [], nonceDataAvailabilityMode: EDAMode.L1, feeDataAvailabilityMode: EDAMode.L1 },
    );
    const txHash = hex(BigInt(r.transaction_hash));
    deps.proposals.set(`deploytx:${account}`, { txHash, at: deps.now() });
    return { status: "submitted", txHash };
  },
};

// ------------------------------------------------------------------ deploy_account helpers

function boundsBN(rb) {
  const one = (b) => ({ max_amount: BigInt(b?.max_amount ?? 0), max_price_per_unit: BigInt(b?.max_price_per_unit ?? 0) });
  return { l1_gas: one(rb?.l1_gas), l2_gas: one(rb?.l2_gas), l1_data_gas: one(rb?.l1_data_gas) };
}

/** The V3 deploy_account the kiosk signs, with its hash (nonce 0, tip 0, no paymaster, L1 DA modes). */
export function deployFields(chainIdHex, account, publicKey, resourceBounds) {
  const constructorCalldata = [hex(BigInt(publicKey))];
  const txHash = v3hash.calculateDeployAccountTransactionHash(
    account, OZ_ACCOUNT_CLASS, constructorCalldata, publicKey, "0x3", chainIdHex, 0, EDAMode.L1, EDAMode.L1, resourceBounds, 0, [],
  );
  return { account, classHash: OZ_ACCOUNT_CLASS, contractAddressSalt: hex(BigInt(publicKey)), constructorCalldata, resourceBounds, chainId: chainIdHex, hash: hex(BigInt(txHash)) };
}

function serializeDeploy(f) {
  const s = (b) => ({ max_amount: num.toHex(b.max_amount), max_price_per_unit: num.toHex(b.max_price_per_unit) });
  return {
    account: f.account, classHash: f.classHash, contractAddressSalt: f.contractAddressSalt, constructorCalldata: f.constructorCalldata,
    version: "0x3", nonce: "0x0", tip: "0x0", paymasterData: [], accountDeploymentData: [],
    nonceDataAvailabilityMode: "L1", feeDataAvailabilityMode: "L1",
    resourceBounds: { l1_gas: s(f.resourceBounds.l1_gas), l2_gas: s(f.resourceBounds.l2_gas), l1_data_gas: s(f.resourceBounds.l1_data_gas) },
    chainId: f.chainId, hash: f.hash,
  };
}
