// Command line (WVA worker.md "Command line" plus pause/resume, ARCHITECTURE.md §3.4 decision 5).
import { fileURLToPath } from "node:url";
import { nip19 } from "nostr-tools";
import {
  createSecretKey, defaultRawConfig, loadIdentity, npubOf, parseConfig, paths, readRawConfig, workerHome, writeRawConfig, updateRawConfig,
} from "./config.js";
import { existsSync } from "node:fs";
import { normalizePubkey } from "./identity.js";
import { newInvite } from "./trust.js";
import { serviceText } from "./service-files.js";
import { loadConfig as loadLegacyRefillConfig } from "../adapters/refill/config.js";

const USAGE = `starknet-job-worker <command>

  init [--chain SN_SEPOLIA|SN_MAIN] [--name <label>] [--import-refill-config <refill-worker config.json>]
  start                              run in the foreground
  identity                           show the worker's npub
  pair [--invite] [--label <name>]   print a pairing link (with a single-use invite)
  users | users add|approve|remove <npub>
  relays | relays add|remove <wss url>
  viewer-url <url>
  public-status on|off               kind 39930 heartbeat (on by default)
  pause | resume                     stop / resume all submissions; reads keep working
  service systemd|launchd|windows    print the startup service definition

Environment: WORKER_HOME (default ~/.starknet-job-worker), STARKNET_WORKER_PRIVATE_KEY_REFILL (gas key),
STARKNET_RPC_URL (optional override), WORKER_NSEC (optional; otherwise $WORKER_HOME/secret.key).`;

const flag = (args, name) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = args[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
};

function pairingLink(home, { invite } = {}) {
  const raw = readRawConfig(home);
  const id = loadIdentity(home);
  const base = raw.viewerUrl ?? "https://k1elsalvador.github.io/starknet-bitcoin-dca/";
  const q = new URLSearchParams({ worker: id.npub });
  for (const r of raw.relays ?? []) q.append("relay", r);
  if (raw.name) q.set("name", raw.name);
  return `${base}?${q}${invite ? `#invite=${invite}` : ""}`;
}

export async function main(argv = process.argv.slice(2), { env = process.env, out = console.log } = {}) {
  const [cmd, sub, ...rest] = argv;
  const home = workerHome(env);
  const P = paths(home);
  switch (cmd) {
    case "init": {
      const args = [sub, ...rest].filter((x) => x !== undefined);
      const created = createSecretKey(home);
      if (!existsSync(P.config)) {
        const chainId = flag(args, "chain") ?? "SN_SEPOLIA";
        const raw = defaultRawConfig({ chainId, name: typeof flag(args, "name") === "string" ? flag(args, "name") : undefined });
        const legacy = flag(args, "import-refill-config");
        if (typeof legacy === "string") {
          // Read the old file with a dummy gas key: only its public settings are imported, never a secret.
          const l = loadLegacyRefillConfig(legacy, { ...env, STARKNET_WORKER_PRIVATE_KEY: "0x1", REFILL_NSEC: env.REFILL_NSEC ?? nip19.nsecEncode(new Uint8Array(32).fill(1)) });
          raw.chainId = l.starknet.chainId;
          raw.relays = l.relays;
          raw.rpcUrl = l.starknet.rpcUrl;
          raw.trust.mode = l.trust.mode;
          raw.trust.users = [...l.trust.trustedPubkeys];
          raw.adapters.refill = {
            enabled: true, workerAddress: l.starknet.workerAddress, allowedClassHashes: l.starknet.allowedClassHashes,
            allowedRegistries: l.starknet.allowedRegistries, allowAnyRegistry: l.starknet.allowAnyRegistry,
            limits: Object.fromEntries(Object.entries(l.limits).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])),
          };
          out("Imported the refill-worker settings. Its nsec was NOT copied: keep the same worker identity by putting");
          out(`that nsec (hex) into ${P.secret} or by setting WORKER_NSEC, so kiosks and the portal need no change.`);
        }
        writeRawConfig(home, raw);
      }
      out(`${created ? "Created" : "Kept"} ${P.secret}; config ${P.config}`);
      out(`npub: ${loadIdentity(home, env).npub}`);
      const raw = readRawConfig(home);
      if (raw.trust?.mode === "allowlist") {
        const { token, record } = newInvite({ label: "first device" });
        updateRawConfig(home, (r) => { r.trust.invites = [...(r.trust.invites ?? []), record]; });
        out(`First pairing link (single use, 7 days):\n${pairingLink(home, { invite: token })}`);
      }
      return 0;
    }
    case "start": {
      const { createWorker } = await import("./worker.js");
      const w = createWorker({ home, env });
      await w.start();
      const stop = () => {
        w.stop();
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      return new Promise(() => {}); // run until signalled
    }
    case "identity":
      out(loadIdentity(home, env).npub);
      return 0;
    case "pair": {
      const args = [sub, ...rest].filter((x) => x !== undefined);
      if (args.includes("--invite")) {
        const label = typeof flag(args, "label") === "string" ? flag(args, "label") : null;
        const { token, record } = newInvite({ label });
        updateRawConfig(home, (r) => { r.trust = r.trust ?? {}; r.trust.invites = [...(r.trust.invites ?? []), record]; });
        out(pairingLink(home, { invite: token }));
        if (readRawConfig(home).trust?.mode !== "allowlist") out("(note: trust.mode is open; invites matter only in allowlist mode)");
      } else {
        out(pairingLink(home));
      }
      return 0;
    }
    case "users": {
      const raw = readRawConfig(home);
      if (!sub) {
        out(`mode: ${raw.trust?.mode ?? "open"}`);
        for (const u of raw.trust?.users ?? []) out(`  allowed  ${npubOf(u)}`);
        for (const p of raw.trust?.pending ?? []) out(`  pending  ${npubOf(p.pubkey)} ${p.label ?? ""}`);
        return 0;
      }
      const key = normalizePubkey(rest[0] ?? "");
      updateRawConfig(home, (r) => {
        r.trust = r.trust ?? {};
        const users = new Set(r.trust.users ?? []);
        if (sub === "add" || sub === "approve") users.add(key);
        else if (sub === "remove") users.delete(key);
        else throw new Error("users add|approve|remove <npub>");
        r.trust.users = [...users];
        r.trust.pending = (r.trust.pending ?? []).filter((p) => p.pubkey !== key);
      });
      out(`${sub} ${npubOf(key)}`);
      return 0;
    }
    case "relays": {
      if (!sub) {
        for (const r of readRawConfig(home).relays ?? []) out(r);
        return 0;
      }
      const url = rest[0];
      updateRawConfig(home, (r) => {
        const set = new Set(r.relays ?? []);
        if (sub === "add") set.add(url);
        else if (sub === "remove") set.delete(url);
        else throw new Error("relays add|remove <wss url>");
        // Validate before the file is written, so a running worker never reloads a broken config.
        parseConfig({ ...r, relays: [...set] }, { ...env, STARKNET_WORKER_PRIVATE_KEY_REFILL: "0x1" });
        r.relays = [...set];
      });
      out(readRawConfig(home).relays.join("\n"));
      return 0;
    }
    case "viewer-url":
      updateRawConfig(home, (r) => { r.viewerUrl = sub; });
      return 0;
    case "public-status":
      if (sub !== "on" && sub !== "off") throw new Error("public-status on|off");
      updateRawConfig(home, (r) => { r.publicStatus = sub === "on"; });
      out(`public status ${sub}`);
      return 0;
    case "pause":
    case "resume":
      updateRawConfig(home, (r) => { r.paused = cmd === "pause"; });
      out(cmd === "pause" ? "paused: no transactions will be submitted; reads keep working" : "resumed");
      return 0;
    case "service":
      out(serviceText(sub, { script: fileURLToPath(new URL("../bin/starknet-job-worker.js", import.meta.url)), home }));
      return 0;
    default:
      out(USAGE);
      return cmd ? 1 : 0;
  }
}
