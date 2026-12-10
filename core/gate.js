// The incoming-event gate, in WVA check order (protocol.md "What the worker checks"), cheapest first:
//   1 kind  2 timestamp (±300 s, not before process start)  3 signature  4 `p` tag  5 decrypt
//   6 replay (TTL map keyed by event id, L3)  7 envelope / version / exp  8 trust  9 rate  10 method
// Strangers and rate-limited senders get SILENCE (no reply would reveal the worker). In allowlist mode
// the only thing a stranger can do is `pair`; even an envelope error is not answered to a stranger.
// Replies go out in the request's envelope version (v1 for kiosks / refill portal, v2 for new viewers).
import * as nip44 from "nostr-tools/nip44";
import { finalizeEvent, verifyEvent } from "nostr-tools/pure";
import {
  FRESHNESS_WINDOW_S, REQUEST_EXPIRATION_S, V2_ONLY_METHODS, buildReply, byteLength, decodeRequest, refillErrors, toProtocolError,
} from "starknet-worker-protocol";
import { TtlSet } from "starknet-worker-protocol/nostr";
import { shortKey } from "./identity.js";

/** Reply plaintext budget (refill-worker/src/transport.js: 35 000 bytes); bigger results become `Result too large`. */
export const REPLY_PLAINTEXT_BUDGET = 35_000;

/** Marker a handler returns to answer `{deferred:true, jobKey}` now and the real result later (v2). */
export const DEFER = Symbol("defer");
export const deferredResult = (jobKey, promise) => ({ [DEFER]: true, jobKey, promise });

function encode(v, id, outcome) {
  let s = JSON.stringify(buildReply(v, id, outcome));
  if (byteLength(s) > REPLY_PLAINTEXT_BUDGET) s = JSON.stringify(buildReply(v, id, { ok: false, error: refillErrors.resultTooLarge() }));
  return s;
}

/**
 * @param {object} o
 * @param {{secretKey: Uint8Array, pubkeyHex: string}} o.identity
 * @param {{query: number, reply: number}} o.kinds
 * @param {ReturnType<import('./trust.js').createTrust>} o.trust
 * @param {import('./limiter.js').Limiter} o.limiter
 * @param {() => number} o.perMinute          per-pubkey spam floor (requests per minute)
 * @param {(method: string, params: object, ctx: object) => Promise<unknown>} o.dispatch   throws "Unknown method" for unknown
 * @param {(method: string) => boolean} o.hasMethod
 * @param {number} [o.startedAt]               unix seconds; events older than the process are dropped
 */
export function createGate({ identity, kinds, trust, limiter, perMinute, dispatch, hasMethod, startedAt = Math.floor(Date.now() / 1000), now = () => Date.now(), log = console }) {
  const seen = new TtlSet(2 * FRESHNESS_WINDOW_S * 1000);
  const convKeys = new Map(); // LRU of NIP-44 conversation keys (ECDH is the costliest step for repeat senders)
  const stats = { dropped: {}, replied: 0 };
  const drop = (why) => {
    stats.dropped[why] = (stats.dropped[why] ?? 0) + 1;
    return null;
  };

  function conversationKey(pubkey) {
    let k = convKeys.get(pubkey);
    if (k) {
      convKeys.delete(pubkey);
    } else {
      k = nip44.getConversationKey(identity.secretKey, pubkey);
      if (convKeys.size >= 2000) convKeys.delete(convKeys.keys().next().value);
    }
    convKeys.set(pubkey, k);
    return k;
  }

  function replyEvent(request, plaintext, key) {
    const t = Math.floor(now() / 1000);
    return finalizeEvent(
      {
        kind: kinds.reply,
        created_at: t,
        tags: [["p", request.pubkey], ["e", request.id], ["expiration", String(t + REQUEST_EXPIRATION_S)]],
        content: nip44.encrypt(plaintext, key),
      },
      identity.secretKey,
    );
  }

  /**
   * Processes one event. `send(replyEvent)` is called zero, one or (deferred) two times.
   * Resolves when every reply for this event has been handed to `send`.
   */
  async function process(event, send) {
    const t = Math.floor(now() / 1000);
    if (event?.kind !== kinds.query) return drop("kind"); // 1
    if (typeof event.created_at !== "number" || Math.abs(t - event.created_at) > FRESHNESS_WINDOW_S || event.created_at < startedAt) return drop("time"); // 2
    if (!verifyEvent(event)) return drop("sig"); // 3
    if (!event.tags.some((tg) => tg[0] === "p" && tg[1] === identity.pubkeyHex)) return drop("p"); // 4
    let key;
    let plaintext;
    try {
      key = conversationKey(event.pubkey);
      plaintext = nip44.decrypt(event.content, key); // 5
    } catch {
      return drop("decrypt");
    }
    if (!seen.add(event.id, now())) return drop("replay"); // 6

    const decoded = decodeRequest(plaintext, t); // 7
    const allowed = trust.isAllowed(event.pubkey);
    if (!decoded.ok) {
      // Malformed envelope: answer only senders we would answer anyway, and only if there is an id.
      if (!allowed || decoded.id === undefined) return drop("envelope");
      if (!limiter.allow(`nostr:${event.pubkey}`, perMinute(), 60_000)) return drop("rate");
      await send(replyEvent(event, encode(decoded.v, decoded.id, { ok: false, error: decoded.error }), key));
      stats.replied++;
      return decoded.error.code;
    }
    const { v, id, method } = decoded.request;
    const params = decoded.request.params ?? {};

    if (method === "pair") {
      // 8 for strangers: pair only. The invite is checked before any rate budget (trust.pair does that).
      if (v !== 2) {
        if (!allowed) return drop("trust");
        await send(replyEvent(event, encode(v, id, { ok: false, error: refillErrors.unknownMethod() }), key));
        return "unknown_method";
      }
      if (allowed && !limiter.allow(`nostr:${event.pubkey}`, perMinute(), 60_000)) return drop("rate");
      const result = trust.pair(event.pubkey, params);
      if (result === null) return drop("rate");
      await send(replyEvent(event, encode(v, id, { ok: true, result }), key));
      stats.replied++;
      log.log?.(`[gate] pair ${shortKey(event.pubkey)} -> ${result.status}`);
      return "pair";
    }
    if (!allowed) return drop("trust"); // 8
    if (!limiter.allow(`nostr:${event.pubkey}`, perMinute(), 60_000)) return drop("rate"); // 9

    const ctx = { pubkey: event.pubkey, v, id, eventId: event.id };
    let outcome;
    let later;
    if (!hasMethod(method) || (v === 1 && V2_ONLY_METHODS.includes(method))) {
      outcome = { ok: false, error: refillErrors.unknownMethod() }; // 10
    } else {
      try {
        const result = await dispatch(method, params, ctx);
        if (result && result[DEFER]) {
          if (v === 2) {
            outcome = { ok: true, result: { deferred: true, jobKey: result.jobKey } };
            later = result.promise;
          } else {
            outcome = { ok: true, result: await result.promise };
          }
        } else {
          outcome = { ok: true, result };
        }
      } catch (err) {
        outcome = { ok: false, error: toProtocolError(err) };
      }
    }
    await send(replyEvent(event, encode(v, id, outcome), key));
    stats.replied++;
    if (later) {
      let second;
      try {
        second = { ok: true, result: await later };
      } catch (err) {
        second = { ok: false, error: toProtocolError(err) };
      }
      await send(replyEvent(event, encode(v, id, second), key));
      stats.replied++;
    }
    return method;
  }

  return { process, stats, seen };
}
