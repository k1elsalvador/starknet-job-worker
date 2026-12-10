// Moved from refill-worker/src/identity.js.
import { nip19 } from "nostr-tools";
import { getPublicKey } from "nostr-tools/pure";

export function deriveIdentity(nsec) {
  if (!nsec?.startsWith("nsec1")) {
    throw new Error("identity.nsec / REFILL_NSEC is not a valid nsec — run `npm run generate-identity`.");
  }
  const decoded = nip19.decode(nsec);
  if (decoded.type !== "nsec") throw new Error(`Expected nsec, got ${decoded.type}`);
  return identityFromSecret(decoded.data);
}

export function identityFromSecret(secretKey) {
  const pubkeyHex = getPublicKey(secretKey);
  return { secretKey, pubkeyHex, npub: nip19.npubEncode(pubkeyHex) };
}

export function normalizePubkey(value) {
  if (/^[0-9a-fA-F]{64}$/.test(value)) return value.toLowerCase();
  const decoded = nip19.decode(value);
  if (decoded.type !== "npub") throw new Error(`Expected npub or 64-char hex pubkey, got: ${value}`);
  return decoded.data;
}

/** Short, log-safe form of a pubkey. */
export const shortKey = (hexKey) => `${String(hexKey).slice(0, 8)}…`;
