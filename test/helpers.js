// Test helpers: an in-memory relay (pool-compatible), request builders, temp worker homes.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as nip44 from "nostr-tools/nip44";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { REFILL_KINDS, newRequestId } from "starknet-worker-protocol";

export const tempHome = (p = "sjw-") => mkdtempSync(path.join(tmpdir(), p));

/** Minimal relay: subscribeMany / publish with kinds, #p, #e, authors, since filters. */
export class MemoryRelay {
  constructor() {
    this.subs = new Set();
    this.events = [];
  }
  #match(f, e) {
    if (f.kinds && !f.kinds.includes(e.kind)) return false;
    if (f.authors && !f.authors.includes(e.pubkey)) return false;
    if (f.since !== undefined && e.created_at < f.since) return false;
    for (const [k, vals] of Object.entries(f)) {
      if (!k.startsWith("#")) continue;
      const t = k.slice(1);
      if (!e.tags.some((tg) => tg[0] === t && vals.includes(tg[1]))) return false;
    }
    return true;
  }
  subscribeMany(_relays, filter, params) {
    const sub = { filter, params };
    this.subs.add(sub);
    return { close: () => this.subs.delete(sub) };
  }
  publish(_relays, event) {
    this.events.push(event);
    for (const s of [...this.subs]) if (this.#match(s.filter, event)) queueMicrotask(() => s.params.onevent?.(event));
    return [Promise.resolve("ok")];
  }
  listConnectionStatus() {
    return new Map();
  }
  destroy() {}
}

/** A viewer/kiosk key and helpers to build request events for a worker. */
export function client(workerPubkey, { secretKey = generateSecretKey() } = {}) {
  const pubkey = getPublicKey(secretKey);
  const key = nip44.getConversationKey(secretKey, workerPubkey);
  return {
    secretKey, pubkey, key,
    event(envelope, { createdAt = Math.floor(Date.now() / 1000), kind = REFILL_KINDS.query, p = workerPubkey, raw } = {}) {
      return finalizeEvent(
        { kind, created_at: createdAt, tags: [["p", p], ["expiration", String(createdAt + 900)]], content: nip44.encrypt(raw ?? JSON.stringify(envelope), key) },
        secretKey,
      );
    },
    v1(method, params = {}, o) {
      return this.event({ v: 1, id: newRequestId().slice(0, 16), method, params }, o);
    },
    v2(method, params = {}, o = {}) {
      const now = Math.floor(Date.now() / 1000);
      return this.event({ v: 2, id: newRequestId(), method, params, exp: now + 120 }, o);
    },
    open(replyEvent) {
      return JSON.parse(nip44.decrypt(replyEvent.content, key));
    },
  };
}

/** Runs one event through a gate and returns the decrypted replies. */
export async function ask(gate, c, event) {
  const out = [];
  await gate.process(event, async (e) => out.push(e));
  return out.map((e) => c.open(e));
}

export function fakeRefillChain(overrides = {}) {
  const KIOSK = "0x777";
  const state = {
    machine: { amount: 50_000_000n, recipient: KIOSK, remaining: 3, minInterval: 86400, lastRelease: 0, epoch: 0n, exists: true, generation: 0 },
    recipientLast: 0, redeemed: new Set(), submits: [], allowed: true, ...overrides,
  };
  return {
    state, chainId: "SN_SEPOLIA",
    async assertRegistryAllowed() { if (!state.allowed) throw new Error("registry code not allowed"); },
    async readMachine() {
      if (state.readDelayMs) await new Promise((r) => setTimeout(r, state.readDelayMs));
      return state.machine;
    },
    async lastReleaseTo() { return state.recipientLast; },
    async readFlags() { return { paused: false, generation: 0 }; },
    async readTreasury() { return { owner: "0x1", token: "0x2", balance: 10n ** 12n, allowance: 10n ** 12n }; },
    async isRedeemed(_r, _s, id) { return state.redeemed.has(BigInt(id)); },
    async submitRedeem(...args) {
      if (state.submitDelayMs) await new Promise((r) => setTimeout(r, state.submitDelayMs));
      state.submits.push(args);
      return { txHash: "0xdead" + state.submits.length.toString(16), estimatedFeeFri: 1000n, maxCostFri: 2000n };
    },
    account: { address: "0x5" }, allowedClassHashes: new Set(["0xabc"]), address: "0x5",
    async gasBalance() { return 10n ** 18n; },
    async txStatus() { return { finality: "ACCEPTED_ON_L2", execution: "SUCCEEDED" }; },
  };
}
