// Crews on other Paseo hosts (the daemon's host links): discovery, per-host routing, offline hosts.
// Sending (the outbox, relays, reminders, the recipe) is in remote-send.test.ts, keyed tailnet writes in remote-http.test.ts.
import { test, after } from "node:test";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { renderCanvas } from "../server/html.ts";
import { statusPlan } from "../shared/plan.ts";
import { recipe } from "../server/recipe.ts";
import { CANVAS, LAST_ONLINE, MAC, agent, daemon, dir, hostRow, setOnline, standard, stopAll, up, mk, wait, type Daemon } from "./fixtures/hosts.ts";

after(stopAll);
const SVG = `<svg viewBox="0 0 120 60"><rect x="4" y="4" width="50" height="30" fill="#c33"/></svg>`;

// ---------- discovery and routing ----------

test("hosts: discovery covers the local daemon and every online, enabled host; a Mac crew gets a timeline canvas and its own app link", async () => {
  const d = standard();
  d.remote[MAC].items.set("M1", [{ type: "user_message", text: "Build the thing" }, { type: "assistant_message", text: "Working on the Mac" }]);
  const h = await up(d, { agentLink: (id, sid) => `http://app/h/${sid ?? "srv_local"}/agent/${id}` });
  assert.deepEqual(h.agents().sort(), ["L1", "M1"]);
  assert.ok(!d.st.clientCalls.includes("srv_off") && !d.st.clientCalls.includes("srv_dis"), "offline and disabled hosts are not asked");
  const v = h.view("M1")!;
  assert.equal(v.auto, true);
  assert.match(JSON.stringify(v.tree), /Working on the Mac/);
  assert.equal(v.agentUrl, "http://app/h/srv_mac/agent/M1");
  assert.equal(h.view("L1")!.agentUrl, "http://app/h/srv_local/agent/L1");
  assert.deepEqual(h.summary("M1")!.host, { serverId: MAC, label: "mac" });
  assert.equal(h.summary("M1")!.hostOffline, undefined);
  assert.equal(h.summary("L1")!.host, undefined);
});

test("hosts: labels, writes and answers for a Mac crew go to the Mac, never the local daemon", async () => {
  const d = standard();
  const h = await up(d);
  assert.equal(h.set("M1", CANVAS).ok, true);
  assert.deepEqual(await h.answer("M1", "db", "pg"), { ok: true });
  assert.deepEqual(d.remote[MAC].sent.map((s) => s.to), ["M1"]);
  assert.equal(d.local.sent.length, 0);
});

test("hosts: the host client is cached; a failed call drops it and the next call makes a fresh one", async () => {
  const d = standard();
  const h = await up(d);
  const n = d.st.clientCalls.filter((s) => s === MAC).length;
  await h.learnLabels("M1");
  assert.equal(d.st.clientCalls.filter((s) => s === MAC).length, n, "cached");
  d.remote[MAC].st.refetchFails = true;
  d.remote[MAC].agents.get("M1")!.status = "running"; // something new to read
  await h.sweepHosts();
  d.remote[MAC].st.refetchFails = false;
  await h.learnLabels("M1");
  assert.equal(d.st.clientCalls.filter((s) => s === MAC).length, n + 1, "a fresh client after the failure");
});

test("hosts: stopping releases the host clients", async () => {
  const d = standard();
  const h = await up(d);
  h.stop();
  await wait();
  assert.deepEqual(d.st.disposed, [MAC]);
});

test("hosts: a daemon without host links behaves as before (no hosts API at all)", async () => {
  const d = standard();
  delete d.local.api.hosts;
  const h = await up(d);
  assert.deepEqual(h.agents(), ["L1"]);
  assert.equal(h.summary("L1")!.host, undefined);
});

// ---------- listing: more than one page, background workspaces ----------

test("listing: every page of a host's agents is read, background ones included", async () => {
  const many = Array.from({ length: 450 }, (_, i) => agent(`m${i}`, {}));
  const d = daemon([], [hostRow(MAC, "mac", "100.64.1.20")], { [MAC]: [...many, agent("bg", {}, "idle", { background: true })] });
  const h = await up(d, { policy: () => ({ defaultOn: false, autoCanvas: true }) });
  assert.equal(h.agents().length, 451);
  assert.ok(h.agents().includes("m449") && h.agents().includes("bg"));
  assert.deepEqual(d.remote[MAC].listCalls[0].filter, { includeBackground: true });
});

test("listing: a host that cannot show background workspaces is still listed", async () => {
  const d = standard();
  d.remote[MAC].st.noBackground = true;
  const h = await up(d);
  assert.ok(h.agents().includes("M1"));
  assert.equal(h.summary("M1")!.hostOffline, undefined);
});

// ---------- leaving the board ----------

test("gone: a crew archived on its host leaves the board at the next sweep, keeping its final snapshot and host", async () => {
  const d = standard();
  const h = await up(d, { stateFile: join(dir(), "state.json") });
  h.set("M1", CANVAS);
  d.remote[MAC].agents.get("M1")!.archivedAt = "2026-11-27T11:00:00.000Z";
  await h.sweepHosts();
  assert.equal(h.view("M1"), null);
  const s = h.summary("M1")!;
  assert.equal(s.archived, true);
  assert.equal(s.runState, "closed");
  assert.equal(s.bluf, "Picking a database");
  assert.deepEqual(s.host, { serverId: MAC, label: "mac" });
  assert.equal(await h.resolve("M1"), null);
});

test("gone: a crew its host no longer knows at all leaves the board the same way", async () => {
  const d = standard();
  const h = await up(d, { stateFile: join(dir(), "state.json") });
  h.set("M1", CANVAS);
  d.remote[MAC].agents.delete("M1");
  await h.sweepHosts();
  assert.equal(h.view("M1"), null);
  assert.equal(h.summary("M1")!.archived, true);
});

test("gone: a crew that is only missing from the listing, or that cannot be asked about, stays", async () => {
  const d = standard();
  const h = await up(d);
  h.set("M1", CANVAS);
  d.remote[MAC].agents.get("M1")!.hidden = true;
  await h.sweepHosts();
  assert.ok(h.view("M1"), "unlisted but alive");
  d.remote[MAC].st.refreshFails = true;
  await h.sweepHosts();
  assert.ok(h.view("M1"), "unknown, not gone");
});

test("gone: a refresh that was in flight when the crew was archived does not bring it back", async () => {
  const d = standard();
  d.remote[MAC].agents.get("M1")!.status = "running";
  const h = await up(d);
  let release!: () => void;
  d.remote[MAC].st.holdRefetch = new Promise((r) => (release = r));
  const reads = d.remote[MAC].reads.length;
  const p = h.refresh("M1");
  await wait(5);
  assert.equal(d.remote[MAC].reads.length, reads + 1, "the read is in flight");
  h.forget("M1");
  release();
  await p;
  assert.ok(!h.agents().includes("M1"));
});

// ---------- offline hosts: unknown, not gone ----------

async function restoredWith(mutate: (d: Daemon) => void, before: (d: Daemon) => Promise<void> | void = () => {}) {
  const file = join(dir(), "state.json");
  const d1 = standard();
  await before(d1);
  const h1 = await up(d1, { stateFile: file });
  assert.equal(h1.set("M1", CANVAS).ok, true);
  h1.stop();
  const d2 = standard();
  mutate(d2);
  const h2 = await up(d2, { stateFile: file, now: () => 5_000_000 });
  return { h: h2, d: d2, file };
}

test("offline: a restored canvas of an offline host's crew is kept, and marked with the host and since when", async () => {
  const { h } = await restoredWith((d) => setOnline(d, MAC, false));
  assert.ok(h.view("M1"), "kept");
  assert.match(h.source("M1")!, /Picking a database/);
  // the host was seen online, so "since" is when it was first seen gone: its lastOnlineAt is when it last CONNECTED
  assert.deepEqual(h.summary("M1")!.hostOffline, { label: "mac", since: 5_000_000 });
});

test("offline: the card and the page date the status line and drop what only a live crew has", async () => {
  const { h } = await restoredWith((d) => setOnline(d, MAC, false));
  const v = h.view("M1")!;
  const label = h.summary("M1")!.verdict.label;
  assert.deepEqual(v.hostOffline, { label: "mac", since: 5_000_000 });
  for (const embed of [true, false]) {
    const html = renderCanvas(v, 5_000_000, { embed });
    assert.ok(html.includes(`Last seen: ${label}`), `embed=${embed}`);
    assert.ok(html.includes("mac offline"));
    assert.doesNotMatch(html, /Paseo: /);
  }
  // a tool that was running when the link dropped is not shown as running now
  const busy = { ...v, runState: "running" as const, activity: { kind: "shell" as const, name: "Bash", command: "npm test", startedAt: 4_999_000 } };
  assert.ok(statusPlan({ ...busy, hostOffline: undefined }, 5_000_000).activity, "the same view online has a Now row");
  assert.equal(statusPlan(busy, 5_000_000).activity, null);
  // nor is a finished background job said to be about to be picked up
  const finished = { ...v, runState: "idle" as const, lastActivityAt: 4_990_000, background: [{ id: "j1", kind: "shell" as const, command: "sleep 45", state: "done" as const, startedAt: 4_991_000, endedAt: 4_999_000 }] };
  const said = (x: typeof finished) => statusPlan(x, 5_000_000).facts.some((f) => /will pick it up/.test(f.text));
  assert.ok(said({ ...finished, hostOffline: undefined }), "online it says so");
  assert.ok(!said(finished));
});

test("online: the status line reads as it did", async () => {
  const d = standard();
  const h = await up(d);
  assert.equal(h.set("M1", CANVAS).ok, true);
  const v = h.view("M1")!;
  assert.equal(v.hostOffline, undefined);
  const html = renderCanvas(v, Date.now(), { embed: true });
  assert.match(html, /Paseo: /);
  assert.doesNotMatch(html, /Last seen|mac offline/);
});

test("offline: since is when the host was first seen gone, and survives a restart; a host never seen online uses its lastOnlineAt", async () => {
  const file = join(dir(), "state.json");
  const d = standard();
  let t = 6_000_000;
  const h = await up(d, { stateFile: file, now: () => t });
  h.set("M1", CANVAS);
  t = 7_000_000;
  setOnline(d, MAC, false);
  await h.sweepHosts();
  assert.equal(h.summary("M1")!.hostOffline!.since, 7_000_000);
  h.stop();
  const d2 = standard();
  setOnline(d2, MAC, false);
  const h2 = await up(d2, { stateFile: file, now: () => 9_000_000 });
  assert.equal(h2.summary("M1")!.hostOffline!.since, 7_000_000);
  h2.stop();
  // no memory of it ever being online
  const s = JSON.parse(readFileSync(file, "utf8"));
  delete s.hostSeen;
  writeFileSync(file, JSON.stringify(s));
  const d3 = standard();
  setOnline(d3, MAC, false);
  const h3 = await up(d3, { stateFile: file, now: () => 9_000_000 });
  assert.equal(h3.summary("M1")!.hostOffline!.since, Date.parse(LAST_ONLINE));
});

test("offline: kept when the host directory cannot be read, or the host's own list call fails", async () => {
  const a = await restoredWith((d) => { d.st.listFails = true; });
  assert.ok(a.h.view("M1"));
  assert.deepEqual(a.h.summary("M1")!.hostOffline, { label: "mac", since: 5_000_000 });
  const b = await restoredWith((d) => { d.remote[MAC].st.listFails = true; });
  assert.ok(b.h.view("M1"));
  assert.equal(b.h.summary("M1")!.hostOffline?.label, "mac");
});

test("offline: kept when the host is not in the directory, or has no server id yet", async () => {
  const a = await restoredWith((d) => { d.st.hosts.splice(0, 1); });
  assert.ok(a.h.view("M1"));
  assert.deepEqual(a.h.summary("M1")!.hostOffline, { label: "mac", since: 5_000_000 });
  assert.deepEqual(a.h.summary("M1")!.hostOffline, { label: "mac", since: 5_000_000 }, "since does not move");
  const b = await restoredWith((d) => { d.st.hosts[0].serverId = null; d.st.hosts[0].status = "connecting"; });
  assert.ok(b.h.view("M1"));
});

test("offline: a restart keeps the crew's last known title and run state, and a crew that never wrote stays listed", async () => {
  const { h } = await restoredWith(
    (d) => setOnline(d, MAC, false),
    (d) => { d.remote[MAC].agents.get("M1")!.status = "running"; d.remote[MAC].agents.set("M2", agent("M2", {}, "running")); },
  );
  assert.equal(h.summary("M1")!.runState, "running");
  assert.equal(h.view("M2")?.title, "T-M2");
  assert.equal(h.view("M2")?.runState, "running");
  assert.equal(h.summary("M2")!.hostOffline?.label, "mac");
});

test("offline: before the SDK handle arrives a restored remote crew is not shown as live", async () => {
  const { file } = await restoredWith(() => {});
  const h = mk({ stateFile: file, now: () => 7_000_000 });
  assert.deepEqual(h.summary("M1")!.hostOffline, { label: "mac", since: 7_000_000 });
});

test("offline: the revision moves when a crew's host goes offline or comes back, so a consumer notices", async () => {
  const d = standard();
  const h = await up(d);
  h.set("M1", CANVAS);
  const a = h.summary("M1")!.rev;
  setOnline(d, MAC, false);
  await h.sweepHosts();
  const b = h.summary("M1")!;
  assert.ok(b.hostOffline && b.rev > a);
  await h.sweepHosts();
  assert.equal(h.summary("M1")!.rev, b.rev, "once per change");
  setOnline(d, MAC, true);
  await h.sweepHosts();
  const c = h.summary("M1")!;
  assert.ok(!c.hostOffline && c.rev > b.rev);
});

test("offline: a crew its online host no longer has is pruned after a restart, as a local one is", async () => {
  const { h } = await restoredWith((d) => { d.remote[MAC].agents.delete("M1"); });
  assert.equal(h.view("M1"), null);
  assert.equal(h.summary("M1")!.archived, true, "with its final snapshot");
});

test("offline: a crew archived while its host was away is pruned when the host is back", async () => {
  const { h, d } = await restoredWith((d) => setOnline(d, MAC, false));
  d.remote[MAC].agents.get("M1")!.archivedAt = "2026-11-27T11:00:00.000Z";
  setOnline(d, MAC, true);
  await h.sweepHosts();
  assert.equal(h.view("M1"), null);
  assert.equal(h.summary("M1")!.archived, true);
});

test("offline: a host coming back clears the marker", async () => {
  const { h, d } = await restoredWith((d) => setOnline(d, MAC, false));
  setOnline(d, MAC, true);
  await h.sweepHosts();
  assert.equal(h.summary("M1")!.hostOffline, undefined);
});

test("hosts: a crew that appears on a host later is found by the next sweep", async () => {
  const d = standard();
  const h = await up(d);
  d.remote[MAC].agents.set("M2", agent("M2"));
  await h.sweepHosts();
  assert.ok(h.agents().includes("M2"));
});

test("hosts: a slow call to another host does not hold up the poll of local agents", async () => {
  const d = standard();
  d.remote[MAC].agents.get("M1")!.status = "running";
  d.local.agents.set("L2", agent("L2", {}, "running"));
  const h = await up(d);
  d.remote[MAC].st.holdRefetch = new Promise(() => {});
  d.local.items.set("L2", [{ type: "assistant_message", text: "fresh local news" }]);
  // the remote agent first in the poll order
  const live = (h as any).live as Map<string, unknown>;
  const l2 = live.get("L2")!;
  live.delete("L2");
  live.set("L2", l2);
  void (h as any).tick();
  await wait();
  assert.match(JSON.stringify(h.view("L2")!.tree), /fresh local news/);
});

// ---------- the Image block ----------

test("image: <Image> and Markdown images are refused for a Mac crew; drawings still work; a local crew is unaffected", async () => {
  const d = standard();
  const h = await up(d);
  const img = h.set("M1", `<Canvas title="t"><Image id="i" src="shot.png" alt="a" /></Canvas>`);
  assert.equal(img.ok, false);
  assert.match((img as any).errors.join("\n"), /<Image id="i">.*another machine \(mac\)/);
  const md = h.set("M1", `<Canvas title="t"><Markdown id="m">![a](shot.png)</Markdown></Canvas>`);
  assert.equal(md.ok, false);
  assert.match((md as any).errors.join("\n"), /<Markdown id="m">.*another machine/);
  assert.equal(h.set("M1", `<Canvas title="t"><Svg id="s" alt="d">${SVG}</Svg></Canvas>`).ok, true);
  const patched = h.patch("M1", [{ parent: h.view("M1")!.tree.id, append: `<Image id="late" src="shot.png" alt="a" />` }]);
  assert.equal(patched.ok, false);
  assert.match((patched as any).errors.join("\n"), /<Image id="late">.*another machine/);
  assert.doesNotMatch(h.source("M1")!, /shot\.png/, "nothing changed");
  const loc = h.set("L1", `<Canvas title="t"><Image id="i" src="shot.png" alt="a" /></Canvas>`);
  assert.doesNotMatch(((loc as any).errors ?? []).join("\n"), /another machine/);
});

// Paseo shows an agent's message with XML entities, and the recipe is full of quotes
test("the recipe for a crew on another machine says to read XML entities as characters", () => {
  const far = recipe("http://100.64.1.10:6790/api/canvas/M1", undefined, "k".repeat(64));
  assert.match(far, /XML entities \(quot, apos, lt, gt, amp\)/);
  assert.doesNotMatch(recipe("http://127.0.0.1:6790/api/canvas/L1"), /XML entities/);
});

test("the brief snippet tells a crew on another machine to use the commands the plugin sends it", async () => {
  const { briefSnippet, recipe } = await import("../server/recipe.ts");
  assert.match(briefSnippet(6790), /On another machine than the canvas server.*the plugin sends you your own commands/s);
  assert.doesNotMatch(recipe("http://127.0.0.1:6790/api/canvas/a"), /another machine/);
});
