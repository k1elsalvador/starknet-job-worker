import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { nip19 } from "nostr-tools";

const sk = generateSecretKey();
console.log("nsec (secret — keep private):", nip19.nsecEncode(sk));
console.log("npub (give to kiosks/portal):", nip19.npubEncode(getPublicKey(sk)));
