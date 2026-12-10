// Minimal client side of the worker protocol over real relays: one encrypted request (envelope v1 or v2),
// collects every reply with the request id (a deferred job.run answers twice).
import WebSocket from "ws";
import { SimplePool, useWebSocketImplementation } from "nostr-tools/pool";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { nip44 } from "nostr-tools";
import { randomBytes } from "node:crypto";

useWebSocketImplementation(WebSocket);

/**
 * Resolves with the first reply (or, with `replies: 2`, an array of two). A timeout rejects with
 * "no reply within N s": the worker may be busy, filtering this key, or unreachable. It does not mean
 * "offline".
 */
export async function request({
  relays, workerPubkey, method, params = {}, v = 1, secretKey = generateSecretKey(), kinds = { query: 3930, reply: 3931 },
  timeoutMs = 20000, replies = 1,
}) {
  const pool = new SimplePool();
  getPublicKey(secretKey);
  const key = nip44.getConversationKey(secretKey, workerPubkey);
  const id = randomBytes(v === 2 ? 16 : 8).toString("hex");
  const now = Math.floor(Date.now() / 1000);
  const envelope = v === 2 ? { v, id, method, params, exp: now + 120 } : { v, id, method, params };
  const event = finalizeEvent(
    { kind: kinds.query, created_at: now, tags: [["p", workerPubkey], ["expiration", String(now + 900)]], content: nip44.encrypt(JSON.stringify(envelope), key) },
    secretKey,
  );
  try {
    const got = [];
    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no reply within ${timeoutMs / 1000} s`)), timeoutMs);
      const sub = pool.subscribeMany(relays, { kinds: [kinds.reply], authors: [workerPubkey], "#e": [event.id], since: now - 5 }, {
        onevent(e) {
          try {
            const env = JSON.parse(nip44.decrypt(e.content, key));
            if (env.id !== id || got.some((g) => JSON.stringify(g) === JSON.stringify(env))) return;
            got.push(env);
            if (got.length >= replies) {
              clearTimeout(timer);
              sub.close();
              resolve(replies === 1 ? got[0] : got);
            }
          } catch { /* not ours */ }
        },
      });
    });
    await new Promise((r) => setTimeout(r, 800)); // let the reply subscription register first
    await Promise.any(pool.publish(relays, event));
    return await reply;
  } finally {
    pool.destroy();
  }
}

/** Waits for the worker's kind 39930 status event. */
export async function fetchStatus({ relays, workerPubkey, timeoutMs = 20000 }) {
  const pool = new SimplePool();
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no status event within ${timeoutMs / 1000} s`)), timeoutMs);
      const sub = pool.subscribeMany(relays, { kinds: [39930], authors: [workerPubkey], "#d": ["status"] }, {
        onevent(e) {
          clearTimeout(timer);
          sub.close();
          resolve(e);
        },
      });
    });
  } finally {
    pool.destroy();
  }
}
