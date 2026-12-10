// Public status, kind 39930 (addressable, d = "status"), every 60 s with a 180-s expiration (§3.1).
// Content carries no gas balance, worker address or registry list (L4). On by default; the owner turns it
// off with `public-status off`.
import { finalizeEvent } from "nostr-tools/pure";
import { STATUS_D_TAG, STATUS_EXPIRATION_S, STATUS_INTERVAL_S, STATUS_KIND, parseStatusContent } from "starknet-worker-protocol";
import { PROTOCOL } from "./methods.js";

export function statusContent({ cfg, version, adapters, gasOk, at = Date.now() }) {
  const content = {
    app: "starknet-job-worker",
    name: cfg.name,
    version,
    protocol: PROTOCOL,
    chainId: cfg.chainId,
    gasOk,
    paused: cfg.paused,
    adapters,
    feePolicy: { feePerBuyUsdc: cfg.feePolicy.feePerBuyUsdc, minAmountInUsdc: cfg.feePolicy.minAmountInUsdc },
    at,
  };
  // Self-check against the shared parser: anything it would drop must not be published.
  if (!parseStatusContent(JSON.stringify(content))) throw new Error("status content does not match the protocol type");
  return content;
}

export function statusEvent({ identity, content, nowS = Math.floor(Date.now() / 1000) }) {
  return finalizeEvent(
    {
      kind: STATUS_KIND,
      created_at: nowS,
      tags: [["d", STATUS_D_TAG], ["expiration", String(nowS + STATUS_EXPIRATION_S)]],
      content: JSON.stringify(content),
    },
    identity.secretKey,
  );
}

/**
 * @param {object} o
 * @param {() => object} o.getConfig
 * @param {() => Promise<boolean>} o.gasOk
 * @param {(e: object) => Promise<unknown>} o.publish
 */
export function startStatus({ identity, getConfig, version, adapters, gasOk, publish, log = console, intervalMs = STATUS_INTERVAL_S * 1000 }) {
  let timer = null;
  let stopped = false;
  async function once() {
    const cfg = getConfig();
    if (!cfg.publicStatus || stopped) return null;
    const content = statusContent({ cfg, version, adapters: adapters(), gasOk: await gasOk() });
    const e = statusEvent({ identity, content });
    await publish(e);
    return e;
  }
  const loop = () => once().catch((err) => log.warn?.(`[status] ${err?.message ?? err}`));
  void loop();
  timer = setInterval(loop, intervalMs);
  return {
    once,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
