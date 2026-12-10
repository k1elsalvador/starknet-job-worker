// RPC requests with a deadline. starknet.js has no request timeout of its own: one stalled HTTP request
// kept a job's run "in flight" for ever, and the scheduler skipped the job from then on (seen
// 2026-12-10 on publicnode: a due DCA slot was never executed). An aborted request rejects, the run
// fails like any other RPC error, and the job is polled again.
import { RpcProvider } from "starknet";

export const RPC_TIMEOUT_MS = 30_000;

/** fetch with an abort deadline (keeps any signal the caller passed). */
export function timedFetch(timeoutMs = RPC_TIMEOUT_MS, base = globalThis.fetch) {
  return (url, init = {}) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    return base(url, { ...init, signal });
  };
}

export const makeProvider = (nodeUrl, timeoutMs) => new RpcProvider({ nodeUrl, baseFetch: timedFetch(timeoutMs) });
