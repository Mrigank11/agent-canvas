// Which agents on another host are this daemon's: those it started (label paseo.parent-server-id), or whose
// canvas.relay is an agent here. Everything else there belongs to someone else and is left completely alone.
import { test, after } from "node:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { CANVAS, MAC, MAC_IP, agent, daemon, dir, hostRow, setOnline, stopAll, stranger, up, wait, type A, type Daemon } from "./fixtures/hosts.ts";

after(stopAll);
const remote = { base: "http://100.64.1.10:6790", key: (id: string) => `key-${id}` };
const recipe = (id: string) => `recipe for ${id}`;
const opts = { remote, recipe, policy: () => ({ defaultOn: false, autoCanvas: true }) };
const world = (far: A[], local: A[] = [agent("L1")]) => daemon(local, [hostRow(MAC, "mac", MAC_IP)], { [MAC]: far });
const mac = (d: Daemon) => d.remote[MAC];

/** Nothing of this agent is shown, and nothing was sent to or read from its host about it. */
function untouched(h: Awaited<ReturnType<typeof up>>, d: Daemon, id: string) {
  assert.ok(!h.agents().includes(id), `${id} is not on the board`);
  assert.equal(h.view(id), null);
  assert.equal(h.summary(id), null);
  assert.equal(h.hostOf(id), null);
  assert.deepEqual(mac(d).sent.filter((s) => s.to === id), [], "never sent anything");
  assert.ok(!mac(d).reads.includes(id), "timeline never read");
  assert.equal(h.override(id), null, "labels not learned");
  assert.equal(h.relayOf(id), null);
  assert.equal(h.isStrict(id), false);
}

test("owner: agents on another host that are not ours are ignored completely", async () => {
  const d = world([
    stranger("F1", { canvas: "on", "canvas.strict": "on" }),
    stranger("F2", { canvas: "on", "canvas.relay": "F3", "canvas.nudge": "on" }, "running"),
    stranger("F3", { canvas: "on", "paseo.parent-server-id": "srv_other", "paseo.parent-agent-id": "L1" }, "running"),
    stranger("F4", { canvas: "on", "canvas.relay": "nobody" }),
  ]);
  const h = await up(d, opts);
  await h.sweepHosts();
  await (h as any).tick();
  await wait();
  for (const id of ["F1", "F2", "F3", "F4"]) {
    untouched(h, d, id);
    assert.equal(await h.existsOn(MAC, id), false);
    assert.equal(await h.resolve(id), null);
  }
});

test("owner: the pill on a foreign agent sends its host nothing", async () => {
  const d = world([stranger("F1", {})]);
  const h = await up(d, opts);
  h.setOverride("F1", "on", "runtime");
  await wait();
  await h.sweepHosts();
  assert.deepEqual(mac(d).sent, []);
  assert.ok(!mac(d).reads.includes("F1"));
});

test("owner: an agent this daemon started is ours", async () => {
  const d = world([stranger("M1", { canvas: "on", "paseo.parent-server-id": "srv_local" }, "running")]);
  const h = await up(d, opts);
  await wait();
  assert.ok(h.agents().includes("M1"));
  assert.deepEqual(mac(d).sent.map((s) => s.to), ["M1"]);
});

test("owner: an agent whose canvas.relay is an agent here is ours", async () => {
  const d = world([stranger("M1", { canvas: "on", "canvas.relay": "L1" }, "running")]);
  const h = await up(d, opts);
  await wait();
  assert.ok(h.agents().includes("M1"));
  assert.deepEqual(mac(d).sent.map((s) => s.to), ["M1"]);
});

test("owner: the relay must be exactly an agent here, and not an archived one", async () => {
  const d = world(
    [stranger("F1", { canvas: "on", "canvas.relay": "short" }), stranger("F2", { canvas: "on", "canvas.relay": "OLD" })],
    [agent("L1"), agent("OLD", {}, "idle", { archivedAt: "2026-11-27T11:00:00.000Z" })],
  );
  d.local.agents.set("short", agent("short-and-the-rest", {}, "idle", { archivedAt: null })); // the daemon resolves prefixes
  d.local.agents.get("short")!.hidden = true;
  const h = await up(d, opts);
  untouched(h, d, "F1");
  untouched(h, d, "F2");
});

test("owner: a crew claimed later (the relay label added) is picked up at the next sweep", async () => {
  const d = world([stranger("M1", { canvas: "on" }, "running")]);
  const h = await up(d, opts);
  untouched(h, d, "M1");
  mac(d).agents.get("M1")!.labels["canvas.relay"] = "L1";
  await h.sweepHosts();
  await wait();
  assert.ok(h.agents().includes("M1"));
  assert.deepEqual(mac(d).sent.map((s) => s.to), ["M1"]);
});

test("owner: a crew stays ours when its relay agent is archived later, across a restart too", async () => {
  const file = join(dir(), "state.json");
  const d = world([stranger("M1", { canvas: "on", "canvas.relay": "L1" })]);
  const h = await up(d, { ...opts, stateFile: file });
  h.set("M1", CANVAS);
  d.local.agents.get("L1")!.archivedAt = "2026-11-27T11:00:00.000Z";
  h.forget("L1");
  await h.sweepHosts();
  assert.ok(h.view("M1"));
  h.stop();
  const h2 = await up(d, { ...opts, stateFile: file });
  assert.ok(h2.view("M1"));
  assert.deepEqual(await h2.answer("M1", "db", "pg"), { ok: true }, "and can still be sent to");
});

test("owner: a local agent that cannot be looked up decides nothing: no new crew is claimed, a known one stays", async () => {
  const d = world([stranger("M1", { canvas: "on", "canvas.relay": "mate" })], [agent("L1"), agent("mate", {}, "idle", { hidden: true })]);
  const h = await up(d, opts);
  await wait();
  assert.ok(h.agents().includes("M1"));
  d.local.st.refreshFails = true;
  d.local.st.listFails = true;
  mac(d).agents.set("M2", stranger("M2", { canvas: "on", "canvas.relay": "mate2" }));
  d.local.agents.set("mate2", agent("mate2", {}, "idle", { hidden: true }));
  await h.sweepHosts();
  assert.ok(h.agents().includes("M1"), "kept");
  untouched(h, d, "M2");
  d.local.st.refreshFails = false;
  await h.sweepHosts();
  assert.ok(h.agents().includes("M2"), "claimed once the lookup works");
});

/** A state file as the version that adopted every remote agent wrote it: owners without any proof they are ours. */
function oldState(ids: string[]) {
  const file = join(dir(), "state.json");
  const canvas = { tag: "Canvas", id: "c", attrs: { title: "Theirs" }, text: "", children: [{ tag: "Ask", id: "db", attrs: { question: "Which?" }, text: "", children: [{ tag: "Option", id: "o", attrs: { value: "pg" }, text: "Postgres", children: [] }] }] };
  writeFileSync(file, JSON.stringify({
    authored: ids.map((id) => [id, { source: canvas, updatedAt: 1, callsAtUpdate: 0 }]), tokens: [], ovLabel: ids.map((id) => [id, "on"]), strict: ids,
    owners: ids.map((id) => [id, { serverId: MAC, label: "mac" }]), remote: ids.map((id) => [id, { title: `T-${id}`, runState: "idle" }]),
    outbox: ids.map((id) => ({ id: `m-${id}`, to: id, text: "queued by the old version", at: 1 })),
  }));
  return file;
}

test("owner: a foreign owner restored from disk is dropped without sending anything, leaving no card or snapshot", async () => {
  const file = oldState(["F1", "GONE"]);
  const d = world([stranger("F1")]);
  const h = await up(d, { ...opts, stateFile: file });
  await h.sweepHosts();
  await wait();
  for (const id of ["F1", "GONE"]) {
    assert.equal(h.view(id), null);
    assert.equal(h.summary(id), null);
    assert.ok(!existsSync(join(file, "..", "archive", `${id}.json`)));
  }
  assert.deepEqual(mac(d).sent, []);
  assert.deepEqual(mac(d).reads, []);
  h.stop();
  assert.doesNotMatch(readFileSync(file, "utf8"), /F1|GONE/);
});

test("owner: a restored owner not yet proven is neither shown nor sent to while its host is away, and is kept if ours", async () => {
  const file = oldState(["M1"]);
  const d = world([agent("M1")]);
  setOnline(d, MAC, false);
  const h = await up(d, { ...opts, stateFile: file });
  assert.equal(h.view("M1"), null);
  assert.equal(h.summary("M1"), null);
  assert.ok(!h.agents().includes("M1"));
  assert.equal((await h.answer("M1", "db", "pg")).ok, false);
  setOnline(d, MAC, true);
  await h.sweepHosts();
  await wait();
  assert.equal(h.summary("M1")!.title, "Theirs", "its canvas was kept");
  assert.deepEqual(mac(d).sent.map((s) => s.text), ["queued by the old version"]);
});

test("owner: a restored owner stays unproven while the local lookup fails", async () => {
  const file = oldState(["M1"]);
  const d = world([stranger("M1", { canvas: "on", "canvas.relay": "mate" })], [agent("mate", {}, "idle", { hidden: true })]);
  d.local.st.refreshFails = true;
  const h = await up(d, { ...opts, stateFile: file });
  await h.sweepHosts();
  assert.equal(h.view("M1"), null);
  assert.deepEqual(mac(d).sent, []);
  d.local.st.refreshFails = false;
  await h.sweepHosts();
  await wait();
  assert.ok(h.view("M1"));
});

test("owner: two daemons that register each other leave each other's agents alone", async () => {
  // each side sees the other's agents: started there, relayed to an agent there
  const theirs = (sid: string, mate: string) => [stranger(mate, { canvas: "on" }), stranger(`crew-of-${mate}`, { canvas: "on", "canvas.relay": mate, "paseo.parent-server-id": sid }, "running")];
  const a = daemon([agent("mateA")], [hostRow("srv_b", "b", "100.70.0.8")], { srv_b: theirs("srv_b", "mateB") });
  const b = daemon([agent("mateB")], [hostRow("srv_a", "a", "100.70.0.7")], { srv_a: theirs("srv_a", "mateA") });
  b.local.api.hosts.list = async () => ({ self: { serverId: "srv_b", label: "b" }, hosts: b.st.hosts });
  a.local.api.hosts.list = async () => ({ self: { serverId: "srv_a", label: "a" }, hosts: a.st.hosts });
  const ha = await up(a, opts), hb = await up(b, opts);
  await ha.sweepHosts(); await hb.sweepHosts();
  await wait();
  assert.deepEqual(ha.agents(), ["mateA"]);
  assert.deepEqual(hb.agents(), ["mateB"]);
  assert.deepEqual([...a.remote.srv_b.sent, ...b.remote.srv_a.sent], []);
  assert.deepEqual([...a.remote.srv_b.reads, ...b.remote.srv_a.reads], []);
});
