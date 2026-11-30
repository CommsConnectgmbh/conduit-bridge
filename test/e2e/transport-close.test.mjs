// Closing a session's WebSocket: what was handed to the socket before the
// close still reaches the device (the last answer, the GOAWAY), and a device
// that never finishes the closing handshake is cut off, not kept forever.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { wsTransport, CLOSE_DRAIN_MS } from "../../src/e2e-endpoint.mjs";

const server = http.createServer();
const wss = new WebSocketServer({ server });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const URL_ = `ws://127.0.0.1:${server.address().port}`;
const clients = new Set();
after(() => {
  for (const c of clients) c.terminate();
  for (const c of wss.clients) c.terminate();
  wss.close(); server.closeAllConnections?.(); server.close();
});

/** The next server-side connection, wrapped as the bridge's transport. */
function nextServerSide(opts) {
  return new Promise((res) => wss.once("connection", (ws) => res({ ws, t: wsTransport(ws, opts) })));
}

test("an answer handed to the socket right before close reaches the device in full", { timeout: 30000 }, async () => {
  // Delivery, not timing, is under test here: a generous drain limit.
  const side = nextServerSide({ drainMs: 15000 });
  const client = new WebSocket(URL_);
  clients.add(client);
  await new Promise((r) => client.once("open", r));
  const { ws, t } = await side;
  const got = [];
  client.on("message", (d) => got.push(Buffer.from(d).length));
  const closed = new Promise((r) => client.once("close", (code) => r(code)));
  // The device reads nothing for a moment, as on a slow connection: the
  // answer is still in the bridge's send buffer when the session ends.
  client._socket.pause();
  const big = new Uint8Array(16 * 1024 * 1024).fill(7);
  t.send(big);
  t.send(Uint8Array.of(1, 2, 3)); // stands in for the GOAWAY frame
  // On Windows the socket hands writes to the system at once (bufferedAmount
  // stays 0 there), so the precondition is checked where Node can see it;
  // the delivery below is checked everywhere.
  if (process.platform !== "win32") assert.ok(ws.bufferedAmount > 0, "the test needs data still buffered at close");
  t.close();
  await new Promise((r) => setTimeout(r, 100));
  client._socket.resume();
  const code = await closed;
  assert.deepEqual(got, [big.length, 3]);
  assert.equal(code, 1000);
});

test("a device that does not finish the closing handshake is cut off after the drain limit", { timeout: 30000 }, async () => {
  const drainMs = 300;
  const side = nextServerSide({ drainMs });
  const client = new WebSocket(URL_);
  clients.add(client);
  await new Promise((r) => client.once("open", r));
  const { ws, t } = await side;
  client._socket.pause(); // reads nothing more, never answers the close frame
  const serverClosed = new Promise((r) => ws.once("close", r));
  const t0 = Date.now();
  t.close();
  await serverClosed;
  const took = Date.now() - t0;
  assert.ok(took >= drainMs - 20 && took < drainMs + 1500, `cut after ${took} ms`);
  client.terminate();
});

test("the default drain limit is short", () => {
  assert.ok(CLOSE_DRAIN_MS > 0 && CLOSE_DRAIN_MS <= 5000);
});
