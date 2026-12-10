// Child for durability.test.js: writes ledger, limiter, gas, cursor, job and pending receipt to the SQLite
// store, reports "ready", then waits to be killed with SIGKILL (no clean shutdown, no close()).
import { Store } from "../core/store.js";
import { Limiter } from "../core/limiter.js";

const store = new Store(process.argv[2]);
const ledger = store.map("refill-ledger");
ledger.set("0x1234:0xabc:0x99", { txHash: "0xfeed", at: 1700000000 });
const lim = new Limiter({ store, ns: "refill" });
for (let i = 0; i < 4; i++) lim.allow("submit:0xabc", 6, 3_600_000);
lim.reserveGas(100n, 10_000n, Date.now(), "0x1234", 500n, { owner: "0x0a", ownerBudget: 300n });
store.set("cursor", "dca", { block: 4242, index: 7 });
store.upsertJob({
  jobKey: "SN_SEPOLIA:dca:0xd0ca:0x1", kind: "dca", registry: "0xd0ca", jobId: "0x1", owner: "0xa", classHash: null,
  schedule: { nextAt: 2000, deadline: null }, lane: "fast", state: "submitted", reverts: 1, attempts: 3, lastError: null, backoffUntil: null, data: {},
});
store.putReceipt({ jobKey: "SN_SEPOLIA:dca:0xd0ca:0x1", at: 1700000000, txHash: "0xabcd", feeFri: "0", maxFeeFri: "100", result: {} });
process.stdout.write("ready\n");
setInterval(() => {}, 1000);
