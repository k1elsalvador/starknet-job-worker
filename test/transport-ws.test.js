// Regression: a relay that accepts TCP but never finishes the WebSocket handshake. nostr-tools' connect
// timeout clears ws.onerror and closes the CONNECTING socket; ws then emits 'error', which used to be
// unhandled and killed the worker (Sepolia, 2026-12-15).
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { SafeWebSocket } from "../core/transport.js";

test("closing a still-connecting relay socket with no onerror does not crash the process", async () => {
  const sockets = [];
  const server = net.createServer((s) => sockets.push(s)); // never answers the HTTP upgrade
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const uncaught = [];
  const onUncaught = (e) => uncaught.push(e);
  process.on("uncaughtException", onUncaught);
  try {
    const ws = new SafeWebSocket(`ws://127.0.0.1:${server.address().port}`);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(ws.readyState, SafeWebSocket.CONNECTING);
    ws.onerror = null; // what nostr-tools' handleHardClose does
    ws.close();
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(uncaught, []);
  } finally {
    process.off("uncaughtException", onUncaught);
    sockets.forEach((s) => s.destroy());
    await new Promise((r) => server.close(r));
  }
});
