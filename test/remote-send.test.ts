// Messages to crews on other hosts: the outbox, relayed picks, turn-driven behaviour, the recipe, and the key's secrecy.
import { test, after } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { NUDGE, type HubOptions } from "../server/hub.ts";
import { agentKey } from "../server/bind.ts";
import { CANVAS, MAC, TWO_ASKS, agent, daemon, dir, hostRow, setOnline, standard, stopAll, up, wait, type Daemon } from "./fixtures/hosts.ts";

after(stopAll);
const RELAY_KEY = "r".repeat(64);
const BASE = "http://100.64.1.10:6790";
const KEY = agentKey(RELAY_KEY, "M1");
const remote: HubOptions["remote"] = { base: BASE, key: (id) => agentKey(RELAY_KEY, id) };
const recipe: HubOptions["recipe"] = (id, r) => (r ? `RECIPE ${r.url} -H 'x-canvas-key: ${r.key}'` : `LOCAL RECIPE ${id}`);
const mac = (d: Daemon) => d.remote[MAC];
const bodies = (d: Daemon) => mac(d).sent.map((s) => s.text);

// ---------- the outbox ----------

async function offlineWithCanvas(extra: Partial<HubOptions> = {}, canvas = TWO_ASKS) {
  const d = standard();
  const h = await up(d, extra);
  assert.equal(h.set("M1", canvas).ok, true);
  setOnline(d, MAC, false);
  await h.sweepHosts();
  return { h, d };
}

test("outbox: a pick for a crew on an offline host is reported queued, and delivered once, in order, when it is back", async () => {
  const { h, d } = await offlineWithCanvas();
  assert.deepEqual(await h.answer("M1", "a1", "y"), { ok: true, queued: true });
  assert.deepEqual(await h.answer("M1", "a2", "y"), { ok: true, queued: true });
  assert.equal(mac(d).sent.length, 0);
  await h.sweepHosts();
  assert.equal(mac(d).sent.length, 0, "still offline");
  setOnline(d, MAC, true);
  await h.sweepHosts();
  await h.sweepHosts();
  assert.equal(bodies(d).length, 2);
  assert.match(bodies(d)[0], /First\?/);
  assert.match(bodies(d)[1], /Second\?/);
  assert.equal(d.local.sent.length, 0);
});

test("outbox: a failed send on an online host is queued too, and retried", async () => {
  const d = standard();
  const h = await up(d);
  h.set("M1", CANVAS);
  mac(d).st.sendFails = true;
  assert.deepEqual(await h.answer("M1", "db", "pg"), { ok: true, queued: true });
  mac(d).st.sendFails = false;
  await h.sweepHosts();
  assert.equal(mac(d).sent.length, 1);
});

test("outbox: survives a plugin restart and still delivers once", async () => {
  const file = join(dir(), "state.json");
  const { h } = await offlineWithCanvas({ stateFile: file });
  await h.answer("M1", "a1", "y");
  h.stop();
  const d2 = standard();
  const h2 = await up(d2, { stateFile: file });
  assert.equal(bodies(d2).length, 1);
  assert.match(bodies(d2)[0], /First\?/);
  h2.stop();
  const d3 = standard();
  await up(d3, { stateFile: file });
  assert.equal(mac(d3).sent.length, 0, "not again after the next restart");
});

test("outbox: a delivery whose reply was lost is retried under the same message id, so the crew gets it once", async () => {
  const d = standard();
  const h = await up(d);
  h.set("M1", CANVAS);
  mac(d).st.loseReply = true;
  assert.deepEqual(await h.answer("M1", "db", "pg"), { ok: true, queued: true });
  mac(d).st.loseReply = false;
  await h.sweepHosts();
  assert.equal(mac(d).sent.length, 1);
  assert.ok(mac(d).sent[0].messageId);
  await h.sweepHosts();
  assert.equal((h as any).outbox.length, 0);
});

test("outbox: when the host cannot say whether an earlier attempt arrived, it is not sent again", async () => {
  const logs: string[] = [];
  const d = standard();
  const h = await up(d, { log: (m) => logs.push(m) });
  h.set("M1", CANVAS);
  mac(d).st.outcomeUnknown = true;
  assert.equal((await h.answer("M1", "db", "pg")).ok, true);
  assert.equal((h as any).outbox.length, 0);
  assert.ok(logs.some((l) => /may already have been delivered/.test(l)), logs.join("\n"));
});

test("outbox: a message sent while an earlier one is failing does not overtake it", async () => {
  const d = standard();
  const h = await up(d);
  let release!: () => void;
  mac(d).st.holdSend = new Promise((r) => (release = r));
  const first = h.send("M1", "first");
  await wait();
  mac(d).st.holdSend = null; // the second one would get straight through
  const second = h.send("M1", "second");
  await wait();
  assert.deepEqual(bodies(d), [], "it waits for the first");
  mac(d).st.sendFails = true;
  release();
  assert.deepEqual(await first, { queued: true });
  assert.deepEqual(await second, { queued: true });
  mac(d).st.sendFails = false;
  await h.sweepHosts();
  assert.deepEqual(bodies(d), ["first", "second"]);
});

test("outbox: nothing is ever sent to a crew that was archived on its host (a send would unarchive it)", async () => {
  const { h, d } = await offlineWithCanvas();
  await h.answer("M1", "a1", "y");
  mac(d).agents.get("M1")!.archivedAt = "2026-11-27T11:00:00.000Z";
  setOnline(d, MAC, true);
  await h.sweepHosts();
  assert.equal(mac(d).sent.length, 0);
  assert.deepEqual(mac(d).unarchived, []);
  assert.equal((h as any).outbox.length, 0);
});

test("outbox: a pick for a crew archived since the last sweep is an error, not a revival", async () => {
  const d = standard();
  const h = await up(d);
  h.set("M1", CANVAS);
  mac(d).agents.get("M1")!.archivedAt = "2026-11-27T11:00:00.000Z";
  const r = await h.answer("M1", "db", "pg");
  assert.equal(r.ok, false);
  assert.match(r.error!, /archived on mac/);
  assert.deepEqual(mac(d).unarchived, []);
});

test("outbox: a message that had to wait is held while the crew has a permission prompt open (it would deny it)", async () => {
  const { h, d } = await offlineWithCanvas();
  await h.answer("M1", "a1", "y");
  mac(d).agents.get("M1")!.pendingPermissions = [{ id: "p1" }];
  setOnline(d, MAC, true);
  await h.sweepHosts();
  assert.equal(mac(d).sent.length, 0);
  mac(d).agents.get("M1")!.pendingPermissions = [];
  await h.sweepHosts();
  assert.equal(mac(d).sent.length, 1);
});

test("outbox: a stopped plugin instance does not write over the state the next one is using", async () => {
  const file = join(dir(), "state.json");
  const d = standard();
  const h = await up(d, { stateFile: file });
  let release!: () => void;
  mac(d).st.holdSend = new Promise((r) => (release = r));
  const p = h.send("M1", "in flight");
  await wait();
  h.stop();
  const before = readFileSync(file, "utf8");
  release();
  await p.catch(() => {});
  h.forget("M1"); // anything that would persist
  assert.equal(readFileSync(file, "utf8"), before);
});

test("outbox: the crew's key is not written to disk; it is filled in when the message goes", async () => {
  const file = join(dir(), "state.json");
  const d = standard();
  const h = await up(d, { stateFile: file, remote, recipe });
  setOnline(d, MAC, false);
  await h.sweepHosts();
  await h.send("M1", `curl -H 'x-canvas-key: ${KEY}' x`);
  assert.ok(!readFileSync(file, "utf8").includes(KEY));
  setOnline(d, MAC, true);
  await h.sweepHosts();
  assert.ok(bodies(d).some((t) => t.includes(`x-canvas-key: ${KEY}`)));
});

// ---------- the relay ----------

function relayed(extra: Parameters<typeof agent>[1] = {}) {
  return daemon([agent("mate", {})], [hostRow(MAC, "mac", "100.64.1.20")], { [MAC]: [agent("M1", { canvas: "on", "canvas.relay": "mate", "fm.task": "p9", ...extra })] });
}

test("relay: a Mac crew's pick goes to its local first mate, whose delivery goes back to the Mac", async () => {
  const d = relayed();
  const h = await up(d);
  h.set("M1", CANVAS);
  assert.equal(h.relayOf("M1"), "mate");
  assert.deepEqual(await h.answer("M1", "db", "pg"), { ok: true, pending: true });
  assert.deepEqual(d.local.sent.map((s) => s.to), ["mate"]);
  assert.match(d.local.sent[0].text, /^## Canvas answer · p9 · ask db: pg/);
  assert.equal(mac(d).sent.length, 0);
  assert.deepEqual(await h.deliver("M1", "db", { value: "pg" }), { ok: true });
  assert.deepEqual(mac(d).sent.map((s) => s.to), ["M1"]);
  assert.match(mac(d).sent[0].text, /Which database\?.*: pg/);
});

test("relay: with the Mac offline the first mate still gets the pick, and its delivery is reported queued", async () => {
  const d = relayed();
  const h = await up(d);
  h.set("M1", CANVAS);
  setOnline(d, MAC, false);
  await h.sweepHosts();
  assert.deepEqual(await h.answer("M1", "db", "pg"), { ok: true, pending: true });
  assert.deepEqual(await h.deliver("M1", "db", { value: "pg" }), { ok: true, queued: true });
  setOnline(d, MAC, true);
  await h.sweepHosts();
  assert.equal(mac(d).sent.length, 1);
});

test("relay: a first mate on an offline host gets the pick later, and the answer says so", async () => {
  const d = daemon([agent("L1")], [hostRow(MAC, "mac", "100.64.1.20")], { [MAC]: [agent("far-mate", {})] });
  d.local.agents.get("L1")!.labels = { canvas: "on", "canvas.relay": "far-mate" };
  const h = await up(d);
  await h.learnLabels("L1");
  h.set("L1", CANVAS);
  setOnline(d, MAC, false);
  await h.sweepHosts();
  assert.deepEqual(await h.answer("L1", "db", "pg"), { ok: true, pending: true, queued: true });
});

// ---------- turns, reminders, the recipe ----------

const toolCalls = (n: number) => Array.from({ length: n }, (_, i) => ({ type: "tool_call", callId: `c${i}`, name: "Bash", status: "completed", detail: { type: "shell", command: `echo ${i}` } }));

async function stale(labels: Record<string, string> = { canvas: "on", "canvas.nudge": "on" }) {
  const clock = { t: 1_000_000_000 };
  const d = daemon([], [hostRow(MAC, "mac", "100.64.1.20")], { [MAC]: [agent("M1", labels, "running")] });
  const h = await up(d, { remote, recipe, now: () => clock.t });
  mac(d).sent.length = 0;
  assert.equal(h.set("M1", CANVAS.replace(/<Ask[\s\S]*<\/Ask>/, "")).ok, true);
  mac(d).items.set("M1", toolCalls(12));
  clock.t += NUDGE.spacingMs;
  return { h, d, clock };
}
const reminders = (d: Daemon) => bodies(d).filter((t) => t.startsWith("Canvas reminder"));

test("reminder: a stale Mac crew is reminded over the host link, with the tailnet URL and its key", async () => {
  const { h, d } = await stale();
  await h.refresh("M1");
  await wait();
  assert.equal(reminders(d).length, 1);
  assert.ok(reminders(d)[0].includes(`curl -sS -m 20 -H 'x-canvas-key: ${KEY}' -X POST ${BASE}/api/canvas/M1/patch`), reminders(d)[0]);
  assert.doesNotMatch(reminders(d)[0], /127\.0\.0\.1/);
  assert.match(reminders(d)[0], /retry/);
});

test("reminder: never while the Mac crew has a permission prompt open", async () => {
  const { h, d } = await stale();
  mac(d).agents.get("M1")!.pendingPermissions = [{ id: "p1" }];
  await h.refresh("M1");
  await wait();
  assert.equal(reminders(d).length, 0);
  mac(d).agents.get("M1")!.pendingPermissions = [];
  await h.refresh("M1");
  await wait();
  assert.equal(reminders(d).length, 1);
});

test("reminder: a failed one is not queued and gives its slot back", async () => {
  const { h, d } = await stale();
  mac(d).st.sendFails = true;
  await h.refresh("M1");
  await wait();
  assert.equal((h as any).outbox.length, 0);
  assert.equal(h.summary("M1")!.nudges!.count, 0);
});

test("reminder: the budget resets when the sweep sees the Mac crew's run end", async () => {
  const { h, d } = await stale();
  await h.refresh("M1");
  await wait();
  assert.equal(h.summary("M1")!.nudges!.count, 1);
  mac(d).agents.get("M1")!.status = "idle";
  await h.sweepHosts();
  assert.equal(h.summary("M1")!.nudges!.count, 0);
});

test("reminder: none without a tailnet URL", async () => {
  const clock = { t: 1_000_000_000 };
  const d = daemon([], [hostRow(MAC, "mac", "100.64.1.20")], { [MAC]: [agent("M1", { "canvas.nudge": "on" }, "running")] });
  const h = await up(d, { remote: { base: null, key: remote!.key }, now: () => clock.t });
  h.set("M1", `<Canvas title="t"><Bluf>x</Bluf></Canvas>`);
  mac(d).items.set("M1", toolCalls(12));
  clock.t += NUDGE.spacingMs;
  await h.refresh("M1");
  await wait();
  assert.equal(mac(d).sent.length, 0);
});

const onMac = (a: ReturnType<typeof agent>) => daemon([], [hostRow(MAC, "mac", "100.64.1.20")], { [MAC]: [a] });

test("recipe: a running Mac crew labelled canvas=on is sent the tailnet recipe once", async () => {
  const d = onMac(agent("M1", { canvas: "on" }, "running"));
  const h = await up(d, { remote, recipe });
  await wait();
  await h.sweepHosts();
  await wait();
  assert.deepEqual(bodies(d), [`RECIPE ${BASE}/api/canvas/M1 -H 'x-canvas-key: ${KEY}'`]);
});

test("recipe: an old idle Mac crew is not woken for it; it gets it when it next runs", async () => {
  const old = new Date(Date.now() - 86_400_000).toISOString();
  const d = onMac(agent("M1", { canvas: "on" }, "idle", { createdAt: old }));
  mac(d).items.set("M1", [{ type: "assistant_message", text: "finished yesterday" }]);
  const h = await up(d, { remote, recipe });
  await h.sweepHosts();
  await wait();
  assert.equal(mac(d).sent.length, 0);
  mac(d).agents.get("M1")!.status = "running";
  await h.sweepHosts();
  await wait();
  assert.equal(mac(d).sent.length, 1);
});

test("recipe: a crew created moments ago whose first turn already ended gets it", async () => {
  const d = onMac(agent("M1", { canvas: "on" }, "idle", { createdAt: new Date().toISOString() }));
  mac(d).items.set("M1", [{ type: "assistant_message", text: "quick turn" }]);
  await up(d, { remote, recipe });
  await wait();
  assert.equal(mac(d).sent.length, 1);
});

// a person's message denies a permission prompt, also one the crew opens after the send and before it reads the message
test("the plugin's own messages go as an agent's, so they cannot deny a Mac crew's permission prompt", async () => {
  const { h, d } = await stale();
  const sentRecipe = (h as any).recipeSent.has("M1");
  assert.ok(sentRecipe);
  await h.refresh("M1");
  await wait();
  assert.equal(reminders(d).length, 1);
  assert.equal(mac(d).sent.find((s) => s.text.startsWith("Canvas reminder"))!.sourceAgentId, "agent-canvas");
  const fresh = onMac(agent("M1", { canvas: "on" }, "running"));
  await up(fresh, { remote, recipe });
  await wait();
  assert.equal(mac(fresh).sent[0].sourceAgentId, "agent-canvas");
});

test("a human's pick for a Mac crew goes as the human's, as it does for a local crew", async () => {
  const d = standard();
  const h = await up(d);
  h.set("M1", CANVAS);
  await h.answer("M1", "db", "pg");
  assert.equal(mac(d).sent[0].sourceAgentId, undefined);
});

test("recipe: waits for a permission prompt to close", async () => {
  const d = onMac(agent("M1", { canvas: "on" }, "running", { pendingPermissions: [{ id: "p" }] }));
  const h = await up(d, { remote, recipe });
  await wait();
  assert.equal(mac(d).sent.length, 0);
  mac(d).agents.get("M1")!.pendingPermissions = [];
  await h.sweepHosts();
  await wait();
  assert.equal(mac(d).sent.length, 1);
});

test("recipe: none without a tailnet URL, and it goes once there is one", async () => {
  const d = onMac(agent("M1", { canvas: "on" }, "running"));
  const cfg = { base: null as string | null, key: remote!.key };
  const logs: string[] = [];
  const h = await up(d, { remote: cfg, recipe, log: (m) => logs.push(m) });
  await wait();
  assert.equal(mac(d).sent.length, 0);
  assert.ok(logs.some((l) => /AGENT_CANVAS_REMOTE_URL/.test(l)));
  cfg.base = BASE;
  await h.sweepHosts();
  await wait();
  assert.equal(mac(d).sent.length, 1);
});

test("a Mac crew's strict label holds from its first write", async () => {
  const d = standard();
  const h = await up(d);
  mac(d).agents.set("S1", agent("S1", { canvas: "on", "canvas.strict": "on" }));
  assert.equal(await h.existsOn(MAC, "S1"), true);
  await h.prepare("S1", { source: CANVAS });
  const r = h.set("S1", `<Canvas title="t" status="waiting"><Bluf>Pick one</Bluf></Canvas>`);
  assert.equal(r.ok, false);
  assert.equal((r as any).gate.code, "needs_you_structure");
});

// ---------- the key is never shown ----------

test("secrecy: the crew's key never shows on its canvas, in the summary or in the log", async () => {
  const logs: string[] = [];
  const d = onMac(agent("M1", { canvas: "on" }, "running"));
  const cmd = `curl -sS -H 'x-canvas-key: ${KEY}' http://x/api/canvas/M1`;
  mac(d).items.set("M1", [
    { type: "user_message", text: `RECIPE ${cmd}` },
    { type: "assistant_message", text: `I will use ${KEY}` },
    { type: "tool_call", callId: "c1", name: "Bash", status: "completed", detail: { type: "shell", command: `echo ${KEY}`, output: KEY } },
    { type: "tool_call", callId: "c2", name: "Bash", status: "running", detail: { type: "shell", command: cmd } },
  ]);
  const h = await up(d, { remote, recipe, log: (m) => logs.push(m) });
  await h.refresh("M1");
  assert.ok(!JSON.stringify(h.view("M1")).includes(KEY), "auto canvas");
  assert.ok(!JSON.stringify(h.summary("M1")).includes(KEY), "summary");
  h.set("M1", `<Canvas title="t"><Bluf id="b">my key is ${KEY}</Bluf></Canvas>`);
  assert.ok(!h.source("M1")!.includes(KEY), "written canvas");
  h.patch("M1", [{ id: "b", text: `again ${KEY}` }]);
  assert.ok(!h.source("M1")!.includes(KEY), "patched canvas");
  mac(d).st.sendFails = true;
  mac(d).api.agents.ref = (() => { const ref = mac(d).api.agents.ref; return (id: string) => ({ ...ref(id), send: async (t: string) => { throw new Error(`bad request: ${t}`); } }); })();
  await h.send("M1", cmd);
  assert.ok(logs.length > 0 && !logs.join("\n").includes(KEY), logs.join("\n"));
});
