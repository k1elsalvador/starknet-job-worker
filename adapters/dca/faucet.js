// Testnet drip (`faucet.drip`, SN_SEPOLIA only): one transaction from the DCA gas account that mints test
// USDC (the registry's mock token_in, whose mint is open to anyone) to a new user and sends them a little
// STRK, so a fresh wallet can create its account and approve a plan without visiting a faucet.
//
// Limits: one drip per address and token, ever; `perHour` drips in total and 1 per requesting pubkey per hour;
// the gas account keeps `reserveFri` for the buys it runs; amounts already held are not sent again.
import { ProtocolError, canonicalFelt, hex } from "starknet-worker-protocol";
import { units } from "./units.js";

const MAX_FELT = 2n ** 251n + 17n * 2n ** 192n;
const DEFAULTS = { strkFri: "500000000000000000", usdc: "1000", perHour: 10, reserveFri: "1500000000000000000" };

/** `adapters.dca.faucet` in config.json → parsed settings, or null when the drip is off. */
export function parseFaucet(s, { chainId, routes }, where = "config.json: adapters.dca.faucet") {
  if (s === undefined || s === null || s === false) return null;
  if (typeof s !== "object") throw new Error(`${where} must be an object`);
  if (s.enabled === false) return null;
  if (chainId !== "SN_SEPOLIA" || routes !== "mock") throw new Error(`${where} is for SN_SEPOLIA with mock tokens only`);
  const o = { ...DEFAULTS, ...s };
  for (const k of ["strkFri", "reserveFri"]) if (!/^\d+$/.test(String(o[k]))) throw new Error(`${where}.${k} must be an integer string (FRI)`);
  if (!/^\d+(\.\d{1,6})?$/.test(String(o.usdc))) throw new Error(`${where}.usdc must be a decimal amount`);
  if (!Number.isInteger(o.perHour) || o.perHour < 1 || o.perHour > 1000) throw new Error(`${where}.perHour must be 1..1000`);
  return { strkFri: BigInt(o.strkFri), usdc: units(String(o.usdc)), perHour: o.perHour, reserveFri: BigInt(o.reserveFri) };
}

/**
 * @param {object} o
 * @param {ReturnType<typeof parseFaucet>} o.settings
 * @param {import('./chain.js').DcaChain} o.chain
 * @param {string} o.strk        STRK token address
 * @param {string} o.registry    the registry whose token_in is minted
 * @param {{get, set, has}} o.ledger   persistent map: address → {txHash, at}
 * @param {{allow(key, max, windowMs): boolean}} o.limiter
 * @param {bigint} o.maxFeeFri
 */
export function createFaucet({ settings, chain, strk, registry, ledger, limiter, maxFeeFri, now = () => Math.floor(Date.now() / 1000), log = () => {} }) {
  const inFlight = new Set();

  async function drip(params, ctx = {}) {
    const address = canonicalFelt(params?.address, "address");
    const a = BigInt(address);
    if (a === 0n || a >= MAX_FELT) throw new ProtocolError("invalid_request", "not a Starknet address");
    const key = hex(a);
    const { tokenIn } = await chain.registryInfo(registry);
    // Keyed by token too: a new test token (a redeployed registry) is a new drip.
    const ledgerKey = `${hex(BigInt(tokenIn))}:${key}`;
    const done = ledger.get(ledgerKey);
    if (done) return { status: "already", txHash: done.txHash };
    if (inFlight.has(ledgerKey)) throw new ProtocolError("not_ready", "a drip for this address is on its way");
    if (ctx.pubkey && !limiter.allow(`faucet:pk:${ctx.pubkey}`, 1, 3_600_000)) throw new Error("rate limited");
    if (!limiter.allow("faucet:all", settings.perHour, 3_600_000)) throw new ProtocolError("not_ready", "the testnet drip is busy; try again later or use a faucet");

    inFlight.add(ledgerKey);
    try {
      const [hasStrk, hasUsdc, gas] = await Promise.all([chain.balanceOf(strk, key), chain.balanceOf(tokenIn, key), chain.gasBalance(strk)]);
      const sendStrk = hasStrk < settings.strkFri ? settings.strkFri - hasStrk : 0n;
      const sendUsdc = hasUsdc < settings.usdc ? settings.usdc : 0n;
      if (sendStrk === 0n && sendUsdc === 0n) return { status: "not_needed" };
      if (gas < sendStrk + settings.reserveFri + maxFeeFri) throw new ProtocolError("not_ready", "the testnet drip is out of STRK; use a faucet");

      const calls = [];
      if (sendUsdc) calls.push({ contractAddress: tokenIn, entrypoint: "mint", calldata: [key, hex(sendUsdc), "0x0"] });
      if (sendStrk) calls.push({ contractAddress: strk, entrypoint: "transfer", calldata: [key, hex(sendStrk), "0x0"] });
      const { txHash } = await chain.submit(calls, { maxFeeFri, revertPrefix: "drip would revert" });
      ledger.set(ledgerKey, { txHash, at: now() });
      log(`drip to ${key}: ${sendUsdc} µUSDC, ${sendStrk} FRI -> ${txHash}`);
      return { status: "sent", txHash, usdc: sendUsdc.toString(), strkFri: sendStrk.toString() };
    } finally {
      inFlight.delete(ledgerKey);
    }
  }

  return { drip };
}
