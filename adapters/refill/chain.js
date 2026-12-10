// Moved from refill-worker/src/chain.js. Read-only registry access plus the refill adapter's gas lane
// (its own account and nonce queue, M4). The gas account never holds treasury or machine funds; it only
// pays fees. The nonce queue and fee cap live in core/gas-lane.js; behaviour is unchanged.
import { hex, sameAddress, SN_MAIN } from "starknet-worker-protocol";
import { GasLane, describeRpcError, u256 } from "../../core/gas-lane.js";

// STRK fee token (same address on Starknet mainnet and Sepolia).
const STRK = SN_MAIN.tokens.strk.address;

export class Chain extends GasLane {
  constructor({ rpcUrl, provider, chainId, workerAddress, workerPrivateKey, allowedClassHashes, allowedRegistries }) {
    super({ rpcUrl, provider, address: workerAddress, privateKey: workerPrivateKey, name: "refill" });
    this.chainId = chainId;
    this.allowedClassHashes = new Set(allowedClassHashes.map((h) => hex(BigInt(h))));
    this.allowedRegistries = new Set(allowedRegistries.map((a) => hex(BigInt(a))));
    this.classCache = new Map();
  }

  async call(contractAddress, entrypoint, calldata = []) {
    return this.provider.callContract({ contractAddress, entrypoint, calldata: calldata.map((c) => hex(BigInt(c))) });
  }

  /** The worker only ever spends gas on registries running audited K1 code. */
  async assertRegistryAllowed(registry) {
    const key = hex(BigInt(registry));
    if (this.allowedRegistries.size > 0 && !this.allowedRegistries.has(key)) throw new Error("registry not allowed");
    let classHash = this.classCache.get(key);
    if (!classHash) {
      classHash = hex(BigInt(await this.provider.getClassHashAt(key)));
      this.classCache.set(key, classHash);
    }
    if (!this.allowedClassHashes.has(classHash)) throw new Error("registry code not allowed");
  }

  async readMachine(registry, signer) {
    const r = await this.call(registry, "get_machine", [signer]);
    return {
      amount: BigInt(r[0]),
      recipient: hex(BigInt(r[1])),
      remaining: Number(BigInt(r[2])),
      minInterval: Number(BigInt(r[3])),
      lastRelease: Number(BigInt(r[4])),
      epoch: BigInt(r[5]),
      exists: BigInt(r[6]) === 1n,
      generation: r[7] === undefined ? 0 : Number(BigInt(r[7])),
    };
  }

  /** Registry-wide switches that make every authorization unusable: pause and revoke_all generation. */
  async readFlags(registry) {
    const [[paused], [generation]] = await Promise.all([this.call(registry, "is_paused"), this.call(registry, "generation")]);
    return { paused: BigInt(paused) === 1n, generation: Number(BigInt(generation)) };
  }

  async lastReleaseTo(registry, recipient) {
    const r = await this.call(registry, "last_release_to", [recipient]);
    return Number(BigInt(r[0]));
  }

  async isRedeemed(registry, signer, redemptionId) {
    const r = await this.call(registry, "is_redeemed", [signer, redemptionId]);
    return BigInt(r[0]) === 1n;
  }

  /** Informational treasury view; the contract is authoritative at redemption time. */
  async readTreasury(registry) {
    const [[owner], [token]] = await Promise.all([this.call(registry, "owner"), this.call(registry, "token")]);
    const [bal, allow] = await Promise.all([
      this.call(token, "balance_of", [owner]),
      this.call(token, "allowance", [owner, registry]),
    ]);
    return {
      owner: hex(BigInt(owner)),
      token: hex(BigInt(token)),
      balance: u256(bal[0], bal[1]),
      allowance: u256(allow[0], allow[1]),
    };
  }

  redeemCall(registry, f, sig) {
    return {
      contractAddress: registry,
      entrypoint: "redeem",
      calldata: [f.signer, f.redemptionId, f.amount, f.recipient, f.expiry, f.epoch, sig.r, sig.s].map((v) => hex(BigInt(v))),
    };
  }

  /**
   * Simulates (reverts here cost nothing), enforces the fee cap, then submits.
   * Submissions are serialized so the gas account's nonce never races.
   */
  submitRedeem(registry, fields, sig, { maxFeeFri }) {
    return this.submit(this.redeemCall(registry, fields, sig), { maxFeeFri, revertPrefix: "redeem would revert" });
  }

  /** Gas account balance in FRI, for the portal's "worker is healthy" display. */
  async gasBalance() {
    return super.gasBalance(STRK);
  }

  sameChain(chainId) {
    return chainId === this.chainId;
  }
}

export { sameAddress, describeRpcError };
