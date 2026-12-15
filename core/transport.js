// Relay I/O (WVA worker.md "Relay connections"): keep-alive pings and reconnect on, one subscription per
// relay from the process start time, resubscribe with backoff when a relay closes, publish to every relay
// and succeed if any accepts. All checks live in core/gate.js; relays decide nothing.
import WebSocket from "ws";
import { SimplePool, useWebSocketImplementation } from "nostr-tools/pool";
import { normalizeURL } from "nostr-tools/utils";
import { FRESHNESS_WINDOW_S } from "starknet-worker-protocol";

// nostr-tools (2.26.x) clears ws.onerror in handleHardClose and then calls ws.close() on a socket that
// is still CONNECTING after its connection timeout; ws emits 'error' for that on the next tick, and an
// 'error' with no listener kills the process. Keep one no-op listener on every socket so a relay timeout
// stays a relay timeout; nostr-tools' own onerror/onclose handling is unchanged.
export class SafeWebSocket extends WebSocket {
  constructor(...args) {
    super(...args);
    this.on("error", () => {});
  }
}

useWebSocketImplementation(SafeWebSocket);

const RESUBSCRIBE_BACKOFF_MS = [5000, 10000, 30000, 60000];

/**
 * @param {object} o
 * @param {() => string[]} o.getRelays
 * @param {{pubkeyHex: string, npub: string}} o.identity
 * @param {{query: number}} o.kinds
 * @param {(event: object, send: (e: object) => Promise<void>) => Promise<unknown>} o.onEvent   the gate
 * @param {object} [o.pool]   injectable for tests
 */
export function startTransport({ getRelays, identity, kinds, onEvent, pool: injected, log = console, startedAt = Math.floor(Date.now() / 1000) }) {
  const pool = injected ?? new SimplePool({ enablePing: true, enableReconnect: true });
  const subs = new Map();
  const timers = new Map();
  let stopping = false;

  async function publish(event) {
    const relays = getRelays();
    const results = await Promise.allSettled(pool.publish(relays, event));
    if (results.every((r) => r.status === "rejected")) log.error?.(`[transport] event ${event.id.slice(0, 8)} not published to any relay`);
    return results;
  }

  function subscribe(url, attempt, since) {
    const sub = pool.subscribeMany(
      [url],
      { kinds: [kinds.query], "#p": [identity.pubkeyHex], since },
      {
        onevent: (e) => onEvent(e, publish).catch((err) => log.error?.("[transport] event error:", err?.message ?? err)),
        oneose: () => {
          if (pool.listConnectionStatus?.().get(normalizeURL(url))) attempt = 0;
        },
        onclose: (reasons) => {
          if (stopping || !getRelays().includes(url)) return;
          const delay = RESUBSCRIBE_BACKOFF_MS[Math.min(attempt, RESUBSCRIBE_BACKOFF_MS.length - 1)];
          log.warn?.(`[transport] subscription on ${url} closed (${(reasons ?? []).map((r) => r?.reason ?? r).join("; ")}); retry in ${delay / 1000}s`);
          timers.set(url, setTimeout(() => {
            timers.delete(url);
            // The gate drops replays (TTL map) and anything older than the process, so a loose since is safe.
            subscribe(url, attempt + 1, Math.max(startedAt, Math.floor(Date.now() / 1000) - FRESHNESS_WINDOW_S));
          }, delay));
        },
      },
    );
    subs.set(url, sub);
  }

  for (const url of getRelays()) subscribe(url, 0, startedAt);
  log.log?.(`[transport] listening as ${identity.npub} on kind ${kinds.query} via ${getRelays().join(", ")}`);

  return {
    publish,
    pool,
    /** Applies a changed relay list (config reload): subscribe to new relays, close removed ones. */
    syncRelays() {
      const want = new Set(getRelays());
      for (const [url, sub] of subs) if (!want.has(url)) { sub.close(); subs.delete(url); log.log?.(`[transport] removed relay ${url}`); }
      for (const url of want) if (!subs.has(url)) { subscribe(url, 0, Math.max(startedAt, Math.floor(Date.now() / 1000) - FRESHNESS_WINDOW_S)); log.log?.(`[transport] added relay ${url}`); }
    },
    stop() {
      stopping = true;
      for (const t of timers.values()) clearTimeout(t);
      for (const s of subs.values()) s.close();
      if (!injected) pool.destroy();
    },
  };
}
