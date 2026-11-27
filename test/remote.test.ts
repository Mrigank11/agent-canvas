// Crews on other Paseo hosts (the daemon's host links): discovery, per-host routing, offline hosts, keyed tailnet writes.
import { test, after } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { Hub, NUDGE, type HubOptions } from "../server/hub.ts";
import { startHttp } from "../server/http.ts";
import { agentKey } from "../server/bind.ts";
import { recipe } from "../server/recipe.ts";

type A = { id: string; title: string; status: string; cwd: string; workspaceId: string; labels: Record<string, string>; archivedAt?: string | null; updatedAt?: string };
type Daemon = ReturnType<typeof daemon>;

/** One fake daemon's agent API: the agents it holds, what was sent to them, and switches to make calls fail. */
function agentsApi(list: A[]) {
  const agents = new Map(list.map((a) => [a.id, a]));
  const st = { agents, sent: [] as { to: string; text: string }[], items: new Map<string, any[]>(), down: false, listFails: false, refetchFails: false };
  const guard = () => { if (st.down) throw new Error("host link closed"); };
  const api: any = {
    agents: {
      list: async () => { guard(); if (st.listFails) throw new Error("list failed"); return { entries: [...agents.values()].map((agent) => ({ agent })) }; },
      ref: (id: string) => ({
        current: () => (st.down ? null : agents.get(id) ?? null),
        refresh: async () => { guard(); if (!agents.has(id)) throw new Error("not found"); return { agent: agents.get(id) }; },
        send: async (text: string) => { guard(); if (!agents.has(id)) throw new Error("not found"); st.sent.push({ to: id, text }); },
        timeline: {
          append: async () => ({}),
          refetch: async () => { guard(); if (st.refetchFails) throw new Error("refetch failed"); return { agent: agents.get(id), window: { maxSeq: 1 }, entries: (st.items.get(id) ?? []).map((item, i) => ({ item, seqStart: i })) }; },
        },
      }),
    },
  };
  return { api, ...st, st };
}

const agent = (id: string, labels: Record<string, string> = { canvas: "on" }, status = "idle"): A => ({ id, title: `T-${id}`, status, cwd: "/w", workspaceId: "ws", labels });
type HostRow = { registrationId: string; serverId: string | null; label: string | null; enabled: boolean; status: string; targetDescription: string; lastOnlineAt: string | null; error: null; source: { id: string; key: string }; metadata: Record<string, string>; nextRetryAt: null };
const hostRow = (serverId: string, label: string, ip: string, status = "online", enabled = true): HostRow =>
  ({ registrationId: `reg-${serverId}`, serverId, label, enabled, status, targetDescription: `tcp://${ip}:6767`, lastOnlineAt: "2026-11-27T10:00:00.000Z", error: null, source: { id: "s", key: "k" }, metadata: {}, nextRetryAt: null });

/** A local daemon with host links: `hosts` is the directory, `remote[serverId]` each host's own agents. */
function daemon(local: A[], hosts: HostRow[], remote: Record<string, A[]>) {
  const loc = agentsApi(local);
  const rem = Object.fromEntries(Object.entries(remote).map(([sid, list]) => [sid, agentsApi(list)]));
  const st = { hosts, listFails: false, clientCalls: [] as string[], disposed: [] as string[] };
  loc.api.hosts = {
    list: async () => { if (st.listFails) throw new Error("hosts.list failed"); return { self: { serverId: "srv_local", label: "linux" }, hosts: st.hosts.map((h) => ({ ...h })) }; },
    client: async (sid: string) => {
      st.clientCalls.push(sid);
      const r = rem[sid];
      const h = st.hosts.find((x) => x.serverId === sid);
      if (!r || !h || h.status !== "online") throw new Error(`host ${sid} is not connected`);
      return { ...r.api, dispose: async () => { st.disposed.push(sid); } };
    },
    observe: () => ({ subscriptionId: null, ready: new Promise(() => {}), subscribe: () => () => {}, release: async () => {} }),
  };
  return { local: loc, remote: rem, st };
}

const hubs: Hub[] = [];
after(() => { for (const h of hubs) h.stop(); });
function mk(extra: Partial<HubOptions> = {}) {
  const h = new Hub({ log: () => {}, stateFile: null, publicBase: "http://pub:1", localBase: "http://127.0.0.1:1", policy: () => ({ defaultOn: false, autoCanvas: true }), hostSweepMs: 0, ...extra });
  hubs.push(h);
  return h;
}
async function up(d: Daemon, extra: Partial<HubOptions> = {}) {
  const h = mk(extra);
  h.capture({ paseo: d.local.api }, "test");
  await h.discovered();
  return h;
}
const dir = () => mkdtempSync(join(tmpdir(), "ac-remote-"));
const CANVAS = `<Canvas title="Crew" status="working"><Bluf id="b">Picking a database</Bluf><Ask id="db" question="Which database?"><Option value="pg">Postgres</Option></Ask></Canvas>`;
const SVG = `<svg viewBox="0 0 120 60"><rect x="4" y="4" width="50" height="30" fill="#c33"/></svg>`;
const MAC = "srv_mac";
const standard = () => daemon(
  [agent("L1")],
  [hostRow(MAC, "mac", "100.64.1.20"), hostRow("srv_off", "old", "100.70.0.2", "offline"), hostRow("srv_dis", "dis", "100.70.0.3", "online", false)],
  { [MAC]: [agent("M1")], srv_off: [agent("O1")], srv_dis: [agent("D1")] },
);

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
  await h.refresh("M1");
  d.remote[MAC].st.refetchFails = false;
  await h.learnLabels("M1");
  assert.equal(d.st.clientCalls.filter((s) => s === MAC).length, n + 1, "a fresh client after the failure");
});

test("hosts: a daemon without host links behaves as before (no hosts API at all)", async () => {
  const d = standard();
  delete d.local.api.hosts;
  const h = await up(d);
  assert.deepEqual(h.agents(), ["L1"]);
  assert.equal(h.summary("L1")!.host, undefined);
});

// ---------- offline hosts: unknown, not gone ----------

async function restoredWith(mutate: (d: Daemon) => void) {
  const file = join(dir(), "state.json");
  const d1 = standard();
  const h1 = await up(d1, { stateFile: file });
  assert.equal(h1.set("M1", CANVAS).ok, true);
  h1.stop();
  const d2 = standard();
  mutate(d2);
  const h2 = await up(d2, { stateFile: file, now: () => 5_000_000 });
  return { h: h2, d: d2 };
}

test("offline: a restored canvas of an offline host's crew is kept, and marked with the host and since when", async () => {
  const { h } = await restoredWith((d) => { d.st.hosts[0].status = "offline"; });
  assert.ok(h.view("M1"), "kept");
  assert.match(h.source("M1")!, /Picking a database/);
  assert.deepEqual(h.summary("M1")!.hostOffline, { label: "mac", since: Date.parse("2026-11-27T10:00:00.000Z") });
});

test("offline: kept when the host directory cannot be read, or the host's own list call fails", async () => {
  const a = await restoredWith((d) => { d.st.listFails = true; });
  assert.ok(a.h.view("M1"));
  assert.deepEqual(a.h.summary("M1")!.hostOffline, { label: "mac", since: 5_000_000 });
  const b = await restoredWith((d) => { d.remote[MAC].st.listFails = true; });
  assert.ok(b.h.view("M1"));
  assert.equal(b.h.summary("M1")!.hostOffline?.label, "mac");
});

test("offline: a crew its online host no longer lists is pruned, as a local one is", async () => {
  const { h } = await restoredWith((d) => { d.remote[MAC].agents.delete("M1"); });
  assert.equal(h.view("M1"), null);
});

test("offline: a host coming back clears the marker", async () => {
  const { h, d } = await restoredWith((d) => { d.st.hosts[0].status = "offline"; });
  d.st.hosts[0].status = "online";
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
  const loc = h.set("L1", `<Canvas title="t"><Image id="i" src="shot.png" alt="a" /></Canvas>`);
  assert.doesNotMatch(((loc as any).errors ?? []).join("\n"), /another machine/);
});
