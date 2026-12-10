# `dca` adapter

Executes `DcaRegistry` plans (`starknet-bitcoin-dca/contracts`, ARCHITECTURE.md §5.4). It holds only
its own gas account (`STARKNET_WORKER_PRIVATE_KEY_DCA`). That account is the worker's
`executorAddress`, which users name as `allowed_executor`. Viewers read jobs with the generic v2
methods (`job.list/status/receipts/watch/run/quote`, `WORKER-PROTOCOL.md`): `kind = "dca"`,
`registry` = the DcaRegistry, `jobId` = `plan_id`.

## Config (`adapters.dca`)

| key | meaning |
|---|---|
| `enabled` | `true` to run the lane |
| `workerAddress` | the DCA gas account (key only in `STARKNET_WORKER_PRIVATE_KEY_DCA`) |
| `allowedClassHashes` | audited DcaRegistry class hash(es); a registry with any other code is refused |
| `allowedRegistries` | registries to serve (discovery scans these) |
| `startBlock` | block the registry was deployed in; discovery starts there, then keeps a cursor in SQLite |
| `routes` | `"avnu"` (default) or `"mock"`: Sepolia only, for the MockRouter deployment |
| `permissionless` | `"prompt"` (default): plans open to anyone run at the slot start. `"backstop"`: they wait until `slot + window/2` (the original L12 rule) |
| `limits` | `maxFeeFri`, `dailyGasBudgetFri`, `perRegistryDailyGasFri`, `perOwnerDailyGasFri` (owner = plan owner) |

The fee policy is global: `feePerBuyUsdc` (reference 0.05; 0 is allowed) and `minAmountInUsdc` (20).
Both are published in `info` and in the kind 39930 status event.

Sepolia (deployed 2026-12-09, `contracts/deployments/sepolia.json`):

```json
"dca": {
  "enabled": true,
  "workerAddress": "0x…",
  "allowedClassHashes": ["0x074077e0bbe532987ee3c9844f77fb895de0991700e836b81c3eda51133d4da3"],
  "allowedRegistries": ["0x05eef49b3ea468565e6ac2c59f675a2646bf028be9db0e7ad9c515398b1d1f0f"],
  "startBlock": 19400300,
  "routes": "mock"
}
```

## Behaviour

- **discover:** `PlanCreated` events (keys `owner`, `plan_id`) from the per-registry cursor, at most
  10 000 blocks per pass, every `pollBlocks` blocks. A new plan is polled at once, so any blocked reason
  shows before its first slot, and is then scheduled for that slot.
- **poll:** view calls only, checked in this order:
  1. `get_plan` + `is_ready`. `(false, 0)` means the plan never runs again, so the job is **done**
     (`revoked`, `no executions left`, `unknown plan`; N13).
  2. `allowed_executor` is another address: blocked `not_allowed_executor`.
  3. Paused: blocked `plan paused`.
  4. `feePerBuyUsdc > max_worker_fee`: blocked, code `fee_too_low`, message
     `fee_too_low: this worker charges 0.05 USDC per buy; the plan's max fee per buy is 0.01 USDC`.
  5. `amount_in` below the worker minimum: blocked.
  6. `allowance(owner, registry)` and `balance_of(owner)` against `amount_in`: blocked `allowance too low`
     or `balance too low`.

  Blocked jobs move to the slow lane (10 min doubling to 1 day); `job.watch` brings them back
  immediately after the user fixes the cause. Then timing:
  - Plans naming this worker run at the slot start.
  - **Permissionless plans** (`allowed_executor = 0`) also run at the slot start by default
    (`permissionless: "prompt"`). The viewer creates every plan open to anyone (decision of
    2026-12-10), so the L12 backstop at `slot + window/2` would delay every buy by half a window. It is
    still available as `permissionless: "backstop"`. A race lost to another executor is `wonByOther`.
  - Finally a `quote` view checks the oracle. If it reverts (stale, few sources), the job is blocked
    `oracle_stale…` and retried in 60 s on the fast lane.
- **build:** `execute(plan_id, epoch, routes, worker_fee)` with `worker_fee = feePerBuyUsdc`. Epoch and
  plan are re-read at build time. Before sending, the gas lane's simulation, `maxFeeFri` and the
  daily, registry and owner budgets apply.
- **receipt:** decoded from the `Executed` event into `Receipt.result`: `executor`, `amountIn`,
  `workerFee`, `swapIn`, `amountOut`, `minOut`, `oraclePrice`, `oracleDecimals`, `oracleUpdatedAt`,
  `usdcFallback`, `skipped`, `remaining` and `nextAt`.
- **won by other (R2.4):** a reverted execute where another executor's `Executed` for the plan landed in
  the same or the previous block is marked `result.wonByOther`. It does not count toward the revert
  backoff (1 h, 4 h, 1 d after two real reverts).
- **job.quote:** oracle price, decimals, age and USDC fallback from the registry's `quote`, plus
  `fairOut`, `minOut` (plan slippage), the AVNU quote (or `{source:"mock"}` on Sepolia), `workerFee`
  and `estGasFri` (a simulation, when the slot is open). It only answers jobs the scheduler has ready
  (M2).

## Routes

The registry takes `routes: Array<felt252>`: the Serde encoding of the router's `routes` argument,
length prefix included. The registry fixes every other swap argument itself (sell = `token_in`,
`swap_in`, buy = `token_out`, `min_out`, beneficiary = itself, integrator fee 0).

- `"avnu"`: AVNU `/swap/v2/quotes` and `/swap/v2/build` for `swap_in = amount_in − worker_fee`, with
  `takerAddress` = the registry. The worker checks the build's head: router = the registry's router,
  sell token and amount, buy token, beneficiary = the registry. It then passes the calldata from index
  11 on **verbatim**.
- `"mock"`: one flat route `[1, token_in, token_out, router, 10^12, 0]` for the Sepolia MockRouter.
  AVNU Sepolia has no liquidity.

Deviation from the handoff ("extract routes typed as the mainnet `Route`"): the contracts team found on
a mainnet fork that the live router rejects the typed `RouteSwap` encoding and fills the flat one that
AVNU's build emits. `DcaRegistry` therefore takes the routes opaque (contracts README, deviation 1).
Re-encoding them with `starknet-worker-protocol`'s `serializeRoutes` would revert every mainnet
execute, so the adapter does not use it.

## Scheduler details that matter for DCA

- Wake-ups jitter only **early** (up to 5 % of the delay). A late wake-up could miss a short window;
  an early one re-polls and reschedules on the much smaller remaining delay.
- When chain time lags the local clock, a poll that finds the slot not yet open re-checks in 15 s
  rather than spinning.
- Missed slots are skipped, never caught up (contract H1). After downtime the worker runs the current
  slot and `Executed.skipped` reports how many were missed.
