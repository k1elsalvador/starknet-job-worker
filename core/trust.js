// Trust modes and WVA pairing (protocol.md "Pairing").
//   open       anyone may call (K1 default). Authorization is by chain state, not by Nostr key (§3.3).
//   allowlist  only listed viewer keys; strangers get SILENCE except for `pair`.
// Invites: single-use, stored as SHA-256 only, 7-day TTL. Pending list capped at 50. An invite is
// checked BEFORE the shared rate budget for invite-less pairing, so a flood of junk cannot make a real
// invitation fail.
import { createHash, randomBytes } from "node:crypto";

export const INVITE_TTL_S = 7 * 86400;
export const PENDING_CAP = 50;
const ANON_PAIR_PER_MINUTE = 10;
const USED_INVITE_MEMORY_S = 30 * 86400;

export const sha256hex = (s) => createHash("sha256").update(s).digest("hex");

/** New single-use invite token (URL-safe, 256 bits) and the record to store (hash only). */
export function newInvite({ label = null, now = Math.floor(Date.now() / 1000), ttlS = INVITE_TTL_S } = {}) {
  const token = randomBytes(32).toString("base64url");
  return { token, record: { hash: sha256hex(token), label, createdAt: now, expiresAt: now + ttlS, usedAt: null, usedBy: null } };
}

/**
 * @param {object} o
 * @param {() => object} o.getTrust          current runtime trust {mode, users:Set, pending, invites}
 * @param {(fn: (raw: object) => void) => void} o.updateRaw  persists a change to config.json (trust section)
 * @param {import('./limiter.js').Limiter} o.limiter
 */
export function createTrust({ getTrust, updateRaw, limiter, now = () => Math.floor(Date.now() / 1000) }) {
  return {
    get mode() {
      return getTrust().mode;
    },
    isAllowed(pubkey) {
      const t = getTrust();
      return t.mode === "open" || t.users.has(pubkey);
    },
    /**
     * WVA pair. Returns the result to send, or `null` for silence (shared budget exceeded).
     */
    pair(pubkey, params = {}) {
      const t = getTrust();
      if (t.mode === "open" || t.users.has(pubkey)) return { status: "approved" };
      const label = typeof params.label === "string" ? params.label.slice(0, 64) : null;
      if (params.invite !== undefined) {
        if (typeof params.invite !== "string" || params.invite.length > 128) return { status: "denied" };
        const h = sha256hex(params.invite);
        const inv = t.invites.find((i) => i.hash === h);
        if (!inv) return { status: "denied" };
        if (inv.usedAt) return { status: "denied", reason: "invite already used" };
        if (inv.expiresAt <= now()) return { status: "denied", reason: "invite expired" };
        let ok = false;
        updateRaw((raw) => {
          const rec = raw.trust.invites.find((i) => i.hash === h);
          if (!rec || rec.usedAt || rec.expiresAt <= now()) return;
          rec.usedAt = now();
          rec.usedBy = pubkey;
          raw.trust.users = [...new Set([...(raw.trust.users ?? []), pubkey])];
          raw.trust.pending = (raw.trust.pending ?? []).filter((p) => p.pubkey !== pubkey);
          ok = true;
        });
        return ok ? { status: "approved" } : { status: "denied", reason: "invite already used" };
      }
      // No invite: shared, small budget for everyone (keys are free), then the bounded pending list.
      if (!limiter.allow("pairanon:all", ANON_PAIR_PER_MINUTE, 60_000)) return null;
      if (t.pending.some((p) => p.pubkey === pubkey)) return { status: "pending" };
      if (t.pending.length >= PENDING_CAP) return { status: "denied" };
      updateRaw((raw) => {
        raw.trust.pending = raw.trust.pending ?? [];
        if (raw.trust.pending.length < PENDING_CAP && !raw.trust.pending.some((p) => p.pubkey === pubkey)) {
          raw.trust.pending.push({ pubkey, label, at: now() });
        }
      });
      return { status: "pending" };
    },
  };
}

/** Drops expired unused invites and forgets used ones after 30 days (config hygiene, run on start). */
export function pruneInvites(raw, now = Math.floor(Date.now() / 1000)) {
  raw.trust = raw.trust ?? {};
  raw.trust.invites = (raw.trust.invites ?? []).filter((i) => (i.usedAt ? i.usedAt + USED_INVITE_MEMORY_S > now : i.expiresAt > now));
  return raw;
}
