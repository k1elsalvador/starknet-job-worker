# starknet-job-worker: generic protocol (v2)

Types, constants and the envelope codec come from `starknet-worker-protocol` (v0.1.0). This page
describes how this worker applies them. Refill methods: `REFILL-PROTOCOL.md`.

## Transport

NIP-44 encrypted events addressed to the worker's npub: kind **3930** request, **3931** reply (tags
`p` = requester, `e` = request id, `expiration` = now + 900 s). Relays default to `wss://relay.k1.sv`.

### What the worker checks, in order (cheapest first)

1. kind is 3930
2. `created_at` within ±300 s of the worker clock, and not before the process started (no re-runs after a restart)
3. event signature
4. a `p` tag naming the worker
5. NIP-44 decryption
6. replay: event id not seen in the last 10 minutes (TTL map, L3); the same event from a second relay is ignored
7. envelope: version (1 or 2), field set, `id`, v2 `exp`
8. trust: open mode serves everyone; allowlist mode serves only listed npubs, and strangers can only `pair`
9. rate: per-pubkey floor (`limits.requestsPerPubkeyPerMinute`)
10. method: known, and not a v2-only method in a v1 envelope

Silence rules: steps 1–6, untrusted senders (8) and rate-limited senders (9) get **no reply at all**.
In allowlist mode a stranger does not even get an envelope error. A client that hears nothing has
timed out. It must not call the worker "offline": the worker may be filtering it, busy, or unreachable.

### Envelope

- v1 `{v:1, id, method, params}` → `{v:1, id, ok, result | error:"<string>"}`; kiosks and the refill portal
- v2 `{v:2, id (16–64 chars), method, params, exp}` → `{v:2, id, ok, result | error:{code, message}}`

Replies use the request's version. Reply plaintext is capped at 35 000 bytes (`Result too large`).
Error codes (`starknet-worker-protocol` errors): `invalid_request`, `unsupported_version`, `expired`,
`unknown_method`, `rate_limited`, `too_large`, `not_ready`, `would_revert`, `gas_budget`, `fee_too_low`,
`not_authorized_onchain`, `registry_not_allowed`, `not_allowed_executor`, `quote_unavailable`,
`oracle_stale`, `internal`. In v2 the `message` carries the v1 string unchanged.

## Trust and pairing (allowlist mode)

`pair {invite?, label?}` (v2) is the only method a stranger can call:

- with a valid invite: `{status:"approved"}`. The key is added to `trust.users` and served immediately.
- with a used invite: `{status:"denied", reason:"invite already used"}`; expired: `reason:"invite expired"`.
- without an invite: `{status:"pending"}`. The owner sees it in `starknet-job-worker users` and runs
  `users approve <npub>`. At most 50 pending entries are kept.

Invites are single use and valid for 7 days. Only their SHA-256 is stored in `config.json`. An invite
is validated before any rate budget, and invite-less pair requests share one small budget, so a flood
of fresh keys can neither fill the list nor make a real invitation fail. In open mode `pair` answers
`approved`.

## Methods (v2 only)

| Method | params | result |
|---|---|---|
| `info` | `{}` | `{app, name, version, protocol:2, methods, chainId, paused, adapters:[{kind, classHashes}], feePolicy:{feePerBuyUsdc, minAmountInUsdc, gasMarginPct}, executorAddress, publicStatus}`. No gas balance, no registry list (L4). `executorAddress` is the DCA lane's account (null when the dca adapter is off) |
| `pair` | `{invite?, label?}` | see above |
| `job.list` | `{kind, registry, owner}` | `{jobs:[{jobKey, jobId, state, nextAt, lastReceipt}]}`, up to 100 |
| `job.status` | `{kind, registry, jobId}` | `{state, nextAt, blockedReason?, lastReceipt?, now}` |
| `job.receipts` | `{kind, registry, jobId, limit?≤50, before?}` | `{receipts:[Receipt]}`, newest first |
| `job.watch` | `{kind, registry, jobId}` | `{accepted, nextAt}`. Re-reads the job on-chain and moves a funding-blocked job back to the fast lane. It never clears a revert backoff (M3). 12 per job per hour |
| `job.run` | `{kind, registry, jobId}` | first reply `{deferred:true, jobKey}`, second reply (same `id`) `{txHash}` or an error |
| `job.quote` | `{kind, registry, jobId}` | adapter-specific; only for kinds that support it |

`job.run` and `job.quote` are answered from the scheduler's own state. A job that is unknown, done,
backing off, or not due within ±`pollBlocks` gets `not_ready` without any RPC call, and no draft quote
is ever built (M2). `job.run` is limited to 6 per job per minute, and one run per job is in flight at a time.

Job states: `idle`, `scheduled`, `executing`, `submitted`, `blocked` (with `blockedReason`, e.g.
`allowance too low`, `reverted x2`, `executor paused`), `done`. Receipt status: `PENDING`,
`ACCEPTED_ON_L2`, `REVERTED`, `DROPPED` (no receipt 600 s after submission). A revert caused by a
competing execution of the same job is marked `result.wonByOther` and does not count as a revert.

## Public status (kind 39930)

Addressable event `d=status`, published every 60 s with a 180-s expiration while `publicStatus` is on
(the default; `starknet-job-worker public-status off`). Content:
`{app, name, version, protocol, chainId, gasOk, paused, adapters:[{kind, classHashes}], feePolicy:{feePerBuyUsdc, minAmountInUsdc}, at}`.
No balances, addresses or registries. Clients use it to show whether a worker is up. If it is absent,
the worker has published nothing; that does not mean the worker is offline.

## Scheduling and gas

- One gas account, nonce queue and budget per adapter lane. Budgets per lane: `maxFeeFri` per tx,
  `dailyGasBudgetFri`, `perRegistryDailyGasFri` and `perOwnerDailyGasFri`. Owners are keyed on
  canonical hex, so re-spelling an address does not get around the per-owner budget.
- Jobs sit in a min-heap on `nextAt` with ±5 % jitter. The fast lane holds runnable jobs; the slow lane
  holds blocked jobs with 10 min doubling backoff up to 1 day. Discovery runs from a persisted cursor
  every `pollBlocks` blocks.
- Pipeline: poll (views) → build → simulate (deduplicated per job per block) → fee checks → submit →
  receipt. Two on-chain reverts back the job off 1 h, then 4 h, then 1 day.
- Read handlers share an RPC concurrency cap (`limits.rpcConcurrency`, queue `limits.rpcQueue`; overflow
  is answered `rate limited`). Mutating methods authenticate first and run on their own lane, outside
  that queue.
- Limiter: one LRU per key prefix. It never refuses a new key because the table is full, and junk keys
  cannot evict another prefix's windows.
- Jobs, receipts, cursors, the idempotency ledger, long limiter windows and gas budgets live in SQLite
  (`$WORKER_HOME/state.db`, WAL) and survive `kill -9`.
- Pause (`starknet-job-worker pause`) stops all submissions on every lane; reads continue.
