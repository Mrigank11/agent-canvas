// A crew on another host writes its own canvas over the tailnet: accepted only from that host's address, with that crew's
// key, for an agent that host really has. Everything else from outside this machine is refused the same way.
import { test, after } from "node:test";
import { request } from "node:http";
import { join } from "node:path";
import assert from "node:assert/strict";
import { startHttp, type Listener } from "../server/http.ts";
import { agentKey } from "../server/bind.ts";
import { CANVAS, MAC, MAC_IP, agent, dir, setOnline, standard, stopAll, stranger, up, type Daemon } from "./fixtures/hosts.ts";

const RELAY_KEY = "k".repeat(64);
const key = (id: string) => agentKey(RELAY_KEY, id);
const OTHER_IP = "100.99.9.9";
const listeners: Listener[] = [];
after(() => { for (const l of listeners) { l.close(); l.closeAllConnections(); } stopAll(); });

async function serve(setup: (d: Daemon) => void = () => {}) {
  const d = standard();
  d.remote[MAC].agents.set("M2", agent("M2"));
  d.st.hosts.push({ ...d.st.hosts[0], serverId: "srv_two", label: "two", targetDescription: "tcp://100.70.0.9:6767" });
  d.remote.srv_two = standard().remote.srv_off;
  setup(d);
  const h = await up(d, { stateFile: join(dir(), "state.json") });
  const peer = { addr: MAC_IP as string | undefined };
  const l = await startHttp(h, 0, "127.0.0.1", () => {}, Date.now, { key: RELAY_KEY, pageToken: "page-token", peer: () => peer.addr });
  listeners.push(l);
  const base = `http://127.0.0.1:${l.ports[0]}`;
  const call = async (method: string, path: string, opts: { key?: string; body?: string; headers?: Record<string, string> } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(opts.key ? { "x-canvas-key": opts.key } : {}), ...(opts.headers ?? {}) }, body: opts.body });
    return { status: r.status, text: await r.text() };
  };
  return { d, h, peer, base, port: l.ports[0], call };
}
const BLUF = `<Canvas title="From the Mac"><Bluf id="b">hello</Bluf></Canvas>`;
const PATCH = JSON.stringify([{ id: "b", text: "patched" }]);

test("remote write: a crew on a registered host sets, patches and reads its own canvas", async () => {
  const s = await serve();
  const set = await s.call("POST", "/api/canvas/M1", { key: key("M1"), body: BLUF });
  assert.equal(set.status, 200, set.text);
  assert.equal(JSON.parse(set.text).ok, true);
  const patch = await s.call("POST", "/api/canvas/M1/patch", { key: key("M1"), body: PATCH, headers: { "content-type": "application/json" } });
  assert.equal(patch.status, 200, patch.text);
  const read = await s.call("GET", "/api/canvas/M1", { key: key("M1") });
  assert.equal(read.status, 200);
  assert.match(read.text, /patched/);
});

test("remote write: an IPv4-mapped peer address counts, and a refused canvas answers as it does locally", async () => {
  const s = await serve();
  s.peer.addr = `::ffff:${MAC_IP}`;
  const r = await s.call("POST", "/api/canvas/M1", { key: key("M1"), body: `<Canvas title="t"><Image id="i" src="a.png" alt="a" /></Canvas>` });
  assert.equal(r.status, 422);
  assert.match(JSON.parse(r.text).message, /another machine/);
});

test("remote write: a crew not swept yet is asked of its host and accepted", async () => {
  const s = await serve();
  s.d.remote[MAC].agents.set("NEW", agent("NEW"));
  const r = await s.call("POST", "/api/canvas/NEW", { key: key("NEW"), body: BLUF });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(s.h.hostOf("NEW"), { serverId: MAC, label: "mac" });
});

test("remote write: anything short of address, key and existence on that host is the same 403, and changes nothing", async () => {
  const s = await serve((d) => {
    d.remote[MAC].agents.set("GONE", agent("GONE", { canvas: "on" }, "idle", { archivedAt: "2026-11-27T11:00:00.000Z" }));
  });
  s.h.set("M1", CANVAS);
  s.h.set("L1", CANVAS);
  const token = s.h.mintToken("/w");
  s.h.bind(token, "M1");
  const cases: [string, { addr?: string; id: string; key?: string; headers?: Record<string, string> }][] = [
    ["no key", { id: "M1" }],
    ["wrong key", { id: "M1", key: "0".repeat(64) }],
    ["short key", { id: "M1", key: "abc" }],
    ["long key", { id: "M1", key: key("M1") + "0" }],
    ["the relay key", { id: "M1", key: RELAY_KEY }],
    ["another crew's key", { id: "M1", key: key("M2") }],
    ["an address no host has", { id: "M1", key: key("M1"), addr: OTHER_IP }],
    ["no address", { id: "M1", key: key("M1"), addr: "" }],
    ["a forwarded header naming the host", { id: "M1", key: key("M1"), addr: OTHER_IP, headers: { "x-forwarded-for": MAC_IP, "x-real-ip": MAC_IP, forwarded: `for=${MAC_IP}` } }],
    ["an offline host's address", { id: "O1", key: key("O1"), addr: "100.70.0.2" }],
    ["a disabled host's address", { id: "D1", key: key("D1"), addr: "100.70.0.3" }],
    ["an agent of another host", { id: "O1", key: key("O1") }],
    ["a crew of one host from another's address", { id: "M1", key: key("M1"), addr: "100.70.0.9" }],
    ["a local agent", { id: "L1", key: key("L1") }],
    ["an unknown agent", { id: "nobody", key: key("nobody") }],
    ["an archived agent", { id: "GONE", key: key("GONE") }],
    ["a creation token", { id: token, key: key(token) }],
  ];
  const seen = new Set<string>();
  for (const [name, c] of cases) {
    s.peer.addr = c.addr ?? MAC_IP;
    for (const [method, path, body] of [["POST", "", BLUF], ["POST", "/patch", PATCH], ["GET", "", undefined]] as const) {
      const r = await s.call(method, `/api/canvas/${c.id}${path}`, { key: c.key, body, headers: c.headers });
      assert.equal(r.status, 403, `${name}: ${method} ${path} ${r.text}`);
      seen.add(r.text);
    }
  }
  assert.equal(seen.size, 1, "one answer for every failure");
  assert.doesNotMatch([...seen][0], /host|agent|exist|address|wrong/i);
  assert.equal(s.h.source("M1"), s.h.source("L1"), "both still as first written");
  assert.match(s.h.source("M1")!, /Picking a database/);
});

test("remote write: refused when the host goes offline, the directory cannot be read, or no relay key is configured", async () => {
  const s = await serve();
  assert.equal((await s.call("POST", "/api/canvas/M1", { key: key("M1"), body: BLUF })).status, 200);
  setOnline(s.d, MAC, false);
  await s.h.sweepHosts();
  assert.equal((await s.call("POST", "/api/canvas/M1", { key: key("M1"), body: BLUF })).status, 403);
  setOnline(s.d, MAC, true);
  s.d.st.listFails = true;
  await s.h.sweepHosts();
  assert.equal((await s.call("POST", "/api/canvas/M1", { key: key("M1"), body: BLUF })).status, 403);
  s.d.st.listFails = false;
  await s.h.sweepHosts();
  const l = await startHttp(s.h, 0, "127.0.0.1", () => {}, Date.now, { peer: () => MAC_IP });
  listeners.push(l);
  const r = await fetch(`http://127.0.0.1:${l.ports[0]}/api/canvas/M1`, { method: "POST", headers: { "x-canvas-key": key("M1") }, body: BLUF });
  assert.equal(r.status, 403);
});

test("remote write: PUT stays for this machine only", async () => {
  const s = await serve();
  assert.equal((await s.call("PUT", "/api/canvas/M1", { key: key("M1"), body: BLUF })).status, 403);
});

/** A request that announces a body and never sends it: only a check made before reading can answer. */
function headersOnly(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-length": "10000000", ...headers } }, (res) => { clearTimeout(late); resolve(res.statusCode!); res.resume(); req.destroy(); });
    const late = setTimeout(() => { reject(new Error("no answer before the body")); req.destroy(); }, 3000);
    req.on("error", reject);
    req.flushHeaders();
  });
}

test("remote write: a bad key or address is refused before the body is read, and without asking any host", async () => {
  const s = await serve();
  const calls = s.d.st.clientCalls.length, dirs = s.d.st.dirCalls;
  assert.equal(await headersOnly(s.port, "/api/canvas/M1", { "x-canvas-key": "nope" }), 403);
  assert.equal(await headersOnly(s.port, "/api/canvas/M1/patch", {}), 403);
  assert.equal(s.d.st.clientCalls.length, calls);
  assert.equal(s.d.st.dirCalls, dirs);
  s.peer.addr = OTHER_IP;
  assert.equal(await headersOnly(s.port, "/api/canvas/M1", { "x-canvas-key": key("M1") }), 403);
});

test("remote write: the body limit applies to an accepted crew too", async () => {
  const s = await serve();
  s.h.set("M1", CANVAS);
  const huge = `<Canvas title="t"><Bluf>${"x".repeat(300_000)}</Bluf></Canvas>`;
  const r = await s.call("POST", "/api/canvas/M1", { key: key("M1"), body: huge }).catch(() => ({ status: 0, text: "" }));
  assert.notEqual(r.status, 200);
  assert.match(s.h.source("M1")!, /Picking a database/);
});

test("routes: a valid remote crew reaches its canvas and nothing that is for this machine", async () => {
  const s = await serve();
  s.h.set("M1", CANVAS);
  const k = { key: key("M1") };
  const refused: [string, string, string?][] = [
    ["GET", "/api/fm/summary"], ["GET", "/api/fm/summary?agents=M1"], ["GET", "/api/fm/css"], ["GET", "/api/fm/card/M1"], ["GET", "/api/fm/card/M1?archived=1"],
    ["POST", "/api/fm/deliver", JSON.stringify({ agentId: "M1", askId: "db", value: "pg" })],
    ["POST", "/mcp/M1", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })], ["PUT", "/mcp/M1", "{}"],
    ["PUT", "/api/canvas/M1", BLUF], ["PUT", "/api/canvas/M1/patch", PATCH],
    ["GET", "/api/canvas/L1"], ["GET", "/api/canvas/M2"],
    ["POST", "/api/canvas/M2", BLUF], ["POST", "/api/canvas/L1", BLUF],
    ["POST", "/api/answer", JSON.stringify({ agentId: "M1", askId: "db", value: "pg" })],
  ];
  for (const [method, path, body] of refused) {
    const r = await s.call(method, path, { ...k, body });
    assert.equal(r.status, 403, `${method} ${path}: ${r.status} ${r.text.slice(0, 80)}`);
  }
  // even the relay key does not let another machine deliver
  assert.equal((await s.call("POST", "/api/fm/deliver", { key: RELAY_KEY, body: JSON.stringify({ agentId: "M1", askId: "db", value: "pg" }) })).status, 403);
  assert.doesNotMatch(s.h.source("M1")!, /answer=|pending=/);
  assert.equal(s.d.remote[MAC].sent.length, 0);
  // what the browser view always served to the tailnet is unchanged
  for (const path of ["/", "/frag/index", "/a/M1", "/frag/M1", "/api/health"]) assert.equal((await s.call("GET", path)).status, 200, path);
});

test("local: this machine writes and reads as before, with no key, by agent id or creation token", async () => {
  const s = await serve();
  s.peer.addr = "127.0.0.1";
  const token = s.h.mintToken("/w");
  s.h.bind(token, "L1");
  s.h.setOverride("L1", "on", "env");
  assert.equal((await s.call("POST", `/api/canvas/${token}`, { body: BLUF })).status, 200);
  assert.equal((await s.call("PUT", "/api/canvas/L1/patch", { body: PATCH })).status, 200);
  assert.match((await s.call("GET", `/api/canvas/${token}`)).text, /patched/);
  assert.equal((await s.call("POST", "/api/canvas/M1", { body: BLUF })).status, 200, "the first mate's machine may write any canvas");
  assert.equal((await s.call("POST", "/api/canvas/nobody", { body: BLUF })).status, 404);
  assert.equal((await s.call("GET", "/api/canvas/nobody")).text, "No canvas yet.");
});

test("remote write: an agent on the host that is not ours is refused, read and write alike", async () => {
  const s = await serve((d) => { d.remote[MAC].agents.set("THEIRS", stranger("THEIRS")); });
  for (const [method, path, body] of [["POST", "/api/canvas/THEIRS", BLUF], ["POST", "/api/canvas/THEIRS/patch", PATCH], ["GET", "/api/canvas/THEIRS", undefined]] as const) {
    const r = await s.call(method, path, { key: key("THEIRS"), body });
    assert.equal(r.status, 403, `${method} ${path}`);
  }
  assert.equal(s.h.view("THEIRS"), null);
  assert.equal(s.h.source("THEIRS"), null);
});
