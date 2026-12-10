# starknet-job-worker

A self-hosted worker that executes Starknet jobs for its owner over Nostr: encrypted requests in, gas
paid from a per-adapter gas account, results out. Adapters: `refill` (replaces `refill-worker`; the kiosk
refill protocol keeps working unchanged) and `dca` (scheduled USDC → strkBTC buys on `DcaRegistry`).

- Protocol: `docs/WORKER-PROTOCOL.md` (generic v2) · `docs/REFILL-PROTOCOL.md` (refill + conversion) · `docs/DCA-ADAPTER.md`
- Shared types: `starknet-worker-protocol` v0.1.0
- Node ≥ 22.13 (uses the built-in `node:sqlite`)

## Install and run

    npm install
    npx starknet-job-worker init --chain SN_SEPOLIA --name "My worker"
    # edit $WORKER_HOME/config.json: adapters.refill (enabled, workerAddress, allowedClassHashes, allowedRegistries)
    STARKNET_WORKER_PRIVATE_KEY_REFILL=0x... npx starknet-job-worker start

`$WORKER_HOME` defaults to `~/.starknet-job-worker` and holds:
- `config.json` (0600)
- `secret.key`, the Nostr identity (0600)
- `state.db`, SQLite with jobs, receipts, cursors, ledger, limiter and budgets

Gas keys come only from the environment (`STARKNET_WORKER_PRIVATE_KEY_REFILL`, `STARKNET_WORKER_PRIVATE_KEY_DCA`). They are
never written to config, logs or examples. Put them in `$WORKER_HOME/env` (0600) for the service files.

### Migrating from refill-worker

    npx starknet-job-worker init --import-refill-config ../refill-worker/config.json

This copies relays, the RPC URL, trust settings, the class-hash and registry allowlists, and the limits.
It never copies the nsec. To keep the same npub, so kiosks and the refill portal need no change, write
the old key (hex) to `$WORKER_HOME/secret.key` or set `WORKER_NSEC`. Then rename the gas key variable
to `STARKNET_WORKER_PRIVATE_KEY_REFILL`; the old name is still accepted.

## Command line

    starknet-job-worker init | start | identity
    starknet-job-worker pair [--invite] [--label <name>]     pairing link (single-use invite, 7 days)
    starknet-job-worker users | users add|approve|remove <npub>
    starknet-job-worker relays | relays add|remove <wss url>
    starknet-job-worker public-status on|off                kind 39930 heartbeat (on by default)
    starknet-job-worker pause | resume                      stop/resume every submission; reads continue
    starknet-job-worker service systemd|launchd|windows     print a startup definition with real paths

Config changes from the CLI (or by editing `config.json`) are picked up by a running worker within a
few seconds. Changes to adapter settings need a restart.

## Trust

`trust.mode: "open"` (default) serves anyone. With `"allowlist"`, only listed npubs are served.
Strangers get silence, except for `pair`: an invite link approves a device once, and other requests
wait in `users` for `users approve`. See `docs/WORKER-PROTOCOL.md`.

## Tests

    npm test                  # unit + integration (fake chain, in-memory relay)
    npm run loadtest          # 1000 job.run from fresh keys vs. a kiosk's refill.submit
    npm run smoke             # live relay round trip, fake chain (no keys, no gas)
    npm run e2e:allowlist     # live relay: stranger silence, invite pairing, pending, approve
    npm run e2e:setup         # Sepolia test keys (tools/e2e/.e2e-state.json, gitignored)
    npm run e2e               # Sepolia: real worker process, full voucher lifecycle
    npm run e2e:dca           # Sepolia DcaRegistry + MockRouter: hourly slots, ~4 h 15 min

`npm run e2e` deploys fresh contracts when `../refill-contracts` has been built (`scarb build`).
Otherwise it reuses the token and registry recorded in the state file.

## Security notes

- Handlers expose named operations with validated parameters: no shell, and no caller-chosen URLs or
  paths. Upstream hosts (RPC, AVNU, Garden) come from config or pinned constants.
- The worker can delay, withhold or misreport; it cannot redirect funds. Kiosks and viewers verify
  everything they sign.
- `rpcUrl` must be https. Known-dead hosts are refused.
