import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Hub, NUDGE } from "../server/hub.ts";
import { callTool } from "../server/mcp.ts";
import { startHttp } from "../server/http.ts";
import { parseCanvas } from "../shared/canvas.ts";
import { renderCanvas } from "../server/html.ts";
import { CAPS, recapOf, RECAP_CAP, checkNeedsYou, checkStrict, sizeNotes } from "../shared/needs-you.ts";
import { checkHonesty, type Facts } from "../shared/honesty.ts";

const root = (src: string) => { const r = parseCanvas(src); assert.ok(r.ok, JSON.stringify((r as any).errors)); return (r as any).root; };

/** The structure, parameterised so each test breaks one thing. */
const GOOD = (o: { ask?: string; status?: string; extra?: string; issue?: string; after?: string; order?: string[] } = {}) => {
  const sec: Record<string, string> = {
    bluf: `<Bluf>The build fails on two services. Pick a fix.</Bluf>`,
    recap: `<Markdown id="recap">**You asked:** Fix the build.\n\n**I did:** Found the cause.</Markdown>`,
    issue: `<Markdown id="issue">${o.issue ?? "The build skips the shared types."}</Markdown>`,
    impact: `<Markdown id="impact">Deploys are blocked.</Markdown>`,
    context: `<Markdown id="context">The web app and the shared library.</Markdown>`,
    changes: `<Markdown id="changes">The web build includes the shared types.</Markdown>`,
    fix: `<Markdown id="fix">1. Include them. 2. Rebuild.</Markdown>`,
    ask: o.ask ?? `<Ask id="q1" question="Go ahead?" blocking><Option value="y">Yes</Option></Ask>`,
  };
  const order = o.order ?? ["bluf", "recap", "issue", "impact", "context", "changes", "fix", "ask"];
  return `<Canvas title="T" status="${o.status ?? "waiting"}">${order.map((k) => sec[k]).join("")}${o.extra ?? ""}${o.after ?? `<Collapse title="Done so far"><Steps><Step id="s1" state="done">read</Step></Steps></Collapse>`}</Canvas>`;
};

test("gate: the full structure passes, with the Ask and a closed fold after it", () => {
  assert.equal(checkNeedsYou(root(GOOD())), null);
  assert.equal(checkNeedsYou(root(GOOD({ after: "" }))), null);
});

test("gate: a canvas that asks nothing is not checked", () => {
  assert.equal(checkNeedsYou(root(`<Canvas title="T" status="working"><Bluf>Building.</Bluf><Steps><Step id="a" state="active">a</Step></Steps></Canvas>`)), null);
  // a non-blocking open Ask or an answered one does not trigger it either
  assert.equal(checkNeedsYou(root(`<Canvas title="T" status="working"><Bluf>b</Bluf><Ask id="q" question="Q?"><Option value="y">Y</Option></Ask></Canvas>`)), null);
  assert.equal(checkNeedsYou(root(`<Canvas title="T" status="working"><Bluf>b</Bluf><Ask id="q" question="Q?" blocking answer="y"><Option value="y">Y</Option></Ask></Canvas>`)), null);
});

test("gate: an open blocking Ask, or status waiting/blocked, triggers it", () => {
  const bare = (attrs: string) => root(`<Canvas title="T" ${attrs}><Bluf>b</Bluf></Canvas>`);
  assert.equal(checkNeedsYou(bare(`status="waiting"`))?.code, "needs_you_structure");
  assert.equal(checkNeedsYou(bare(`status="blocked"`))?.code, "needs_you_structure");
  const ask = root(`<Canvas title="T" status="working"><Bluf>b</Bluf><Ask id="q" question="Q?" blocking><Option value="y">Y</Option></Ask></Canvas>`);
  assert.deepEqual(checkNeedsYou(ask)?.missing, ["issue", "impact", "context", "changes", "fix"]);
});

test("gate: a missing section is named; a missing Ask or Bluf too", () => {
  const r = checkNeedsYou(root(GOOD().replace(/<Markdown id="impact">.*?<\/Markdown>/, "")))!;
  assert.deepEqual(r.missing, ["impact"]);
  assert.match(r.template, /<Markdown id="impact">/);
  assert.deepEqual(checkNeedsYou(root(GOOD({ ask: "" })))?.missing, ["ask"]);
  assert.deepEqual(checkNeedsYou(root(GOOD().replace(/<Bluf>.*?<\/Bluf>/, "")))?.missing, ["bluf"]);
});

test("gate: a section nested inside a Collapse counts as missing, with the reason", () => {
  const r = checkNeedsYou(root(GOOD().replace(/<Markdown id="fix">(.*?)<\/Markdown>/, `<Collapse title="Plan"><Markdown id="fix">$1</Markdown></Collapse>`)))!;
  assert.deepEqual(r.missing, ["fix"]);
  assert.ok(r.problems.some((p) => /"fix" must be a top-level block/.test(p)));
});

test("gate: sections out of order are listed", () => {
  const r = checkNeedsYou(root(GOOD({ order: ["bluf", "impact", "issue", "context", "changes", "fix", "ask"] })))!;
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.outOfOrder, ["issue"]);
  assert.ok(checkNeedsYou(root(GOOD({ order: ["issue", "bluf", "impact", "context", "changes", "fix", "ask"] })))!.outOfOrder.length > 0);
  assert.ok(checkNeedsYou(root(GOOD({ order: ["bluf", "issue", "impact", "context", "changes", "ask", "fix"] })))!.outOfOrder.includes("fix"));
});

test("gate: only closed folds may follow the Ask; other blocks and open folds are extra", () => {
  assert.deepEqual(checkNeedsYou(root(GOOD({ after: `<Steps id="st"><Step id="a" state="done">a</Step></Steps>` })))?.extra, ["st"]);
  assert.deepEqual(checkNeedsYou(root(GOOD({ after: `<Collapse id="c1" title="Open" open><Markdown id="m">x</Markdown></Collapse>` })))?.extra, ["c1"]);
  assert.equal(checkNeedsYou(root(GOOD({ after: `<Collapse title="A"><Markdown id="m1">x</Markdown></Collapse><Collapse title="B"><Markdown id="m2">y</Markdown></Collapse>` }))), null);
  // a block wedged between the sections is extra too
  assert.deepEqual(checkNeedsYou(root(GOOD({ extra: "" }).replace(`<Markdown id="impact">`, `<Metric id="mx" label="a" value="1" /><Markdown id="impact">`)))?.extra, ["mx"]);
});

test("gate: the per-section length caps", () => {
  assert.equal(checkNeedsYou(root(GOOD({ issue: "x".repeat(CAPS.issue) }))), null);
  const r = checkNeedsYou(root(GOOD({ issue: "x".repeat(CAPS.issue + 1) })))!;
  assert.deepEqual(r.tooLong, [{ section: "issue", chars: CAPS.issue + 1, max: CAPS.issue }]);
  const bluf = checkNeedsYou(root(GOOD().replace(/<Bluf>.*?<\/Bluf>/, `<Bluf>${"y".repeat(CAPS.bluf + 1)}</Bluf>`)))!;
  assert.equal(bluf.tooLong[0].section, "bluf");
});

test("gate: code, a diff or a file path in the open is refused; in a closed fold it is fine; URLs are not paths", () => {
  const fence = checkNeedsYou(root(GOOD({ issue: "see\n```\nconst a = 1\n```" })))!;
  assert.deepEqual(fence.code_in_open, [{ section: "issue", kind: "code fence" }]);
  assert.equal(checkNeedsYou(root(GOOD({ issue: "it breaks in src/server/hub.ts today" })))!.code_in_open[0].kind, "file path");
  assert.equal(checkNeedsYou(root(GOOD({ issue: "@@ -1,2 +1,3 @@\n-a\n+b" })))!.code_in_open[0].kind, "diff");
  assert.equal(checkNeedsYou(root(GOOD().replace(/<Bluf>.*?<\/Bluf>/, "<Bluf>Fix is in src/server/app.ts</Bluf>")))!.code_in_open[0].section, "bluf");
  assert.equal(checkNeedsYou(root(GOOD({ issue: "see https://example.com/docs/page.html and a/b" }))), null);
  const folded = GOOD({ after: `<Collapse title="Code"><Diff file="src/app.ts">@@ -1 +1 @@\n-a\n+b</Diff><Markdown id="m">in src/app.ts</Markdown></Collapse>` });
  assert.equal(checkNeedsYou(root(folded)), null);
});

test("size notes: more than 9 top-level blocks, or a section over its cap, is a note and never a refusal", () => {
  const many = root(`<Canvas title="T" status="working">${Array.from({ length: 10 }, (_, i) => `<Markdown id="m${i}">x</Markdown>`).join("")}</Canvas>`);
  assert.match(sizeNotes(many)[0], /10 top-level blocks/);
  assert.match(sizeNotes(root(GOOD({ issue: "x".repeat(CAPS.issue + 5) }))).join(), /"issue" is 505 characters/);
  assert.deepEqual(sizeNotes(root(GOOD())), []);
});

// ---------- the hub: labels decide who is gated ----------

function fake(labels: Record<string, string> = {}, status = "running") {
  const agent: any = { id: "c1", title: "Crew", status, cwd: "/w", workspaceId: "ws", labels, attentionReason: null, updatedAt: new Date().toISOString() };
  const sent: string[] = [];
  let items: any[] = [];
  const api: any = {
    agents: {
      list: async () => ({ entries: [] }),
      ref: () => ({
        current: () => agent,
        refresh: async () => ({ agent }),
        send: async (t: string) => { sent.push(t); },
        timeline: { refetch: async () => ({ agent, window: { maxSeq: 1 }, entries: items.map((item, i) => ({ item, seqStart: i })) }) },
      }),
    },
  };
  return { api, agent, sent, setItems: (x: any[]) => { items = x; } };
}
const hubs: Hub[] = [];
after(() => { for (const h of hubs) h.stop(); });
async function crew(labels: Record<string, string>, clock = { t: 1_000_000 }) {
  const f = fake(labels);
  const h = new Hub({ log: () => {}, stateFile: null, publicBase: "http://h:1", localBase: "http://127.0.0.1:1", policy: () => ({ defaultOn: true, autoCanvas: true }), now: () => clock.t });
  hubs.push(h);
  h.capture({ paseo: f.api }, "test");
  await h.learnLabels("c1");
  return { h, f, clock };
}
const ASKING_BARE = `<Canvas title="T" status="waiting"><Bluf>Need a call.</Bluf><Ask id="q1" question="Go?" blocking><Option value="y">Yes</Option></Ask></Canvas>`;

test("hub: a strict crew's bare question is refused and nothing changes; the structured one is accepted", async () => {
  const { h } = await crew({ canvas: "on", "canvas.strict": "on" });
  assert.equal(h.set("c1", `<Canvas title="T" status="working"><Bluf>b</Bluf></Canvas>`).ok, true);
  const before = h.source("c1");
  const bad = h.set("c1", ASKING_BARE);
  assert.equal(bad.ok, false);
  assert.equal((bad as any).gate.code, "needs_you_structure");
  assert.equal(h.source("c1"), before);
  assert.equal(h.set("c1", GOOD()).ok, true);
});

test("hub: unlabelled and merely nudged crews behave exactly as before (no gate, no root-append refusal, no notes)", async () => {
  for (const labels of [{ canvas: "on" }, { canvas: "on", "canvas.nudge": "on" }, { canvas: "on", "canvas.strict": "off" }] as Record<string, string>[]) {
    const { h } = await crew(labels);
    const wide = `<Canvas title="T" status="waiting">${Array.from({ length: 10 }, (_, i) => `<Markdown id="m${i}">x</Markdown>`).join("")}<Ask id="q1" question="Go?" blocking><Option value="y">Yes</Option></Ask></Canvas>`;
    const r = h.set("c1", wide);
    assert.deepEqual(r.ok && r.notes, []);
    const p = h.patch("c1", [{ parent: "canvas1", append: `<Markdown id="late">more</Markdown>` }]);
    assert.equal(p.ok, true, JSON.stringify(p));
  }
});

test("hub: a patch that breaks the structure while the question is open is refused; one that keeps it is accepted", async () => {
  const { h } = await crew({ canvas: "on", "canvas.strict": "on" });
  assert.equal(h.set("c1", GOOD()).ok, true);
  const broke = h.patch("c1", [{ id: "fix", remove: true }]);
  assert.equal(broke.ok, false);
  assert.deepEqual((broke as any).gate.missing, ["fix"]);
  const long = h.patch("c1", [{ id: "issue", text: "x".repeat(CAPS.issue + 1) }]);
  assert.equal(long.ok, false);
  assert.match(h.source("c1")!, /The build skips the shared types/);
  assert.equal(h.patch("c1", [{ id: "issue", text: "Rewritten in place." }]).ok, true);
  // once the human has answered, the question is no longer open and the crew may go back to a working canvas
  assert.equal(h.set("c1", `<Canvas title="T" status="working"><Bluf>Proceeding.</Bluf><Steps id="s"><Step id="a" state="active">a</Step></Steps></Canvas>`).ok, true);
});

test("hub: a top-level append is refused for a strict crew, even on a canvas that asks nothing; appends inside a list stay allowed", async () => {
  const { h } = await crew({ canvas: "on", "canvas.strict": "on" });
  assert.equal(h.set("c1", `<Canvas title="T" status="working"><Bluf>b</Bluf><Steps id="s"><Step id="a" state="active">a</Step></Steps></Canvas>`).ok, true);
  const root = h.patch("c1", [{ parent: "canvas1", append: `<Markdown id="late">more</Markdown>` }]);
  assert.equal(root.ok, false);
  assert.equal((root as any).gate.code, "root_append");
  assert.match((root as any).errors[0], /rewrite a section in place/);
  assert.doesNotMatch(h.source("c1")!, /late/);
  assert.equal(h.patch("c1", [{ parent: "s", append: `<Step id="b" state="pending">b</Step>` }]).ok, true);
});

test("hub: the size note comes back on an accepted strict write", async () => {
  const { h } = await crew({ canvas: "on", "canvas.strict": "on" });
  const r = h.set("c1", `<Canvas title="T" status="working">${Array.from({ length: 10 }, (_, i) => `<Markdown id="m${i}">x</Markdown>`).join("")}</Canvas>`);
  assert.equal(r.ok, true);
  assert.match((r as any).notes.join(), /10 top-level blocks/);
});

test("hub: the label is read before the first write (prepare), so a crew cannot slip a bare question in first", async () => {
  const f = fake({ canvas: "on", "canvas.strict": "on" });
  const h = new Hub({ log: () => {}, stateFile: null, publicBase: "http://h:1", localBase: "http://127.0.0.1:1", policy: () => ({ defaultOn: true, autoCanvas: true }) });
  hubs.push(h);
  h.capture({ paseo: f.api }, "test");
  const r = await callTool(h, "c1", "canvas_set", { source: ASKING_BARE });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Missing: issue, impact, context, changes, fix/);
  assert.match(r.content[0].text, /Template:\n<Canvas/);
});

test("the rejection is kept as lastRejection in the fm summary and cleared by the next accepted write", async () => {
  const { h } = await crew({ canvas: "on", "canvas.strict": "on" });
  h.set("c1", `<Canvas title="T" status="working"><Bluf>b</Bluf></Canvas>`);
  h.set("c1", ASKING_BARE);
  const s = h.summary("c1")!;
  assert.equal(s.lastRejection?.code, "needs_you_structure");
  assert.deepEqual(s.lastRejection?.missing, ["issue", "impact", "context", "changes", "fix"]);
  assert.equal(typeof s.lastRejection?.at, "number");
  assert.match(s.lastRejection!.error, /Missing: issue, impact, context, changes, fix\.[\s\S]*Template:\n<Canvas/);
  assert.ok(Array.isArray(s.lastRejection!.errors) && s.lastRejection!.message === s.lastRejection!.error);
  h.set("c1", GOOD());
  assert.equal(h.summary("c1")!.lastRejection, null);
});

test("HTTP contract: 422 with ok:false, code needs_you_structure, the missing and out-of-order lists and the template", async () => {
  const { h } = await crew({ canvas: "on", "canvas.strict": "on" });
  const l = await startHttp(h, 0, "127.0.0.1", () => {});
  const base = `http://127.0.0.1:${l.ports[0]}/api/canvas/c1`;
  try {
    const res = await fetch(base, { method: "POST", body: ASKING_BARE });
    assert.equal(res.status, 422);
    const j = await res.json() as any;
    assert.equal(j.ok, false);
    assert.equal(j.code, "needs_you_structure");
    assert.deepEqual(j.missing, ["issue", "impact", "context", "changes", "fix"]);
    assert.deepEqual(j.outOfOrder, []);
    assert.match(j.template, /<Markdown id="issue">/);
    assert.ok(Array.isArray(j.problems) && typeof j.message === "string");
    assert.equal((await fetch(base, { method: "POST", body: GOOD() })).status, 200);
    const ra = await (await fetch(`${base}/patch`, { method: "POST", body: JSON.stringify([{ parent: "canvas1", append: `<Markdown id="x">x</Markdown>` }]) })).json() as any;
    assert.equal(ra.code, "root_append");
  } finally { l.close(); l.closeAllConnections(); h.stop(); }
});

// ---------- long step ----------

const facts = (o: Partial<Facts> = {}): Facts => ({ runState: "running", canvasUpdatedAt: 0, toolCallsSinceUpdate: 12, now: 1_000_000, ...o });
const WORKING = root(`<Canvas title="T" status="working"><Bluf>Building.</Bluf><Steps><Step id="a" state="active">a</Step></Steps></Canvas>`);

test("a long single tool call shows as 'in a long step', not Stale", () => {
  const stale = checkHonesty(WORKING, facts());
  assert.equal(stale.label, "Stale");
  const long = checkHonesty(WORKING, facts({ runningCall: { name: "Bash", startedAt: 1_000_000 - 90_000 } }));
  assert.equal(long.label, "Working");
  assert.ok(!long.flags.some((f) => f.code === "stale"));
  assert.ok(long.flags.some((f) => f.code === "long-step"));
  assert.equal(long.longStep?.name, "Bash");
  // a call that has only just started does not excuse a canvas that fell behind earlier
  assert.equal(checkHonesty(WORKING, facts({ runningCall: { name: "Bash", startedAt: 1_000_000 - 5_000 } })).label, "Stale");
});

// ---------- the reminder ----------

const RUNNING_CALL = [{ type: "tool_call", callId: "k1", name: "Bash", status: "running", detail: { type: "shell", command: "npm test" } }];
const calls = (n: number) => Array.from({ length: n }, (_, i) => ({ type: "tool_call", callId: `d${i}`, name: "Read", status: "completed", detail: { type: "read", filePath: `/w/f${i}` } }));
const WORK = `<Canvas title="T" status="working"><Bluf>Building.</Bluf><Steps id="s"><Step id="a" state="active">a</Step></Steps></Canvas>`;

/** A nudged crew whose canvas was written, then fell behind by 12 calls and 5 minutes. */
async function stale(labels: Record<string, string> = { canvas: "on", "canvas.nudge": "on" }) {
  const c = await crew(labels);
  c.h.set("c1", WORK);
  c.f.setItems(calls(12));
  c.clock.t += 5 * 60_000;
  return c;
}
const nudges = (c: { f: { sent: string[] } }) => c.f.sent.filter((t) => /^Canvas reminder/.test(t));

test("nudge: a stale running agent with canvas.nudge=on gets one reminder that says rewrite, don't append", async () => {
  const c = await stale();
  await c.h.refresh("c1");
  assert.equal(nudges(c).length, 1);
  assert.match(nudges(c)[0], /1 of 3/);
  assert.match(nudges(c)[0], /Rewrite the sections that are out of date, don't append/);
  assert.match(nudges(c)[0], /\/api\/canvas\/c1\/patch/);
  assert.deepEqual(c.h.summary("c1")!.nudges, { count: 1, lastAt: c.clock.t });
});

test("nudge: off unless the label is set", async () => {
  const c = await stale({ canvas: "on" });
  await c.h.refresh("c1");
  assert.equal(nudges(c).length, 0);
});

test("nudge: at most 3, 10 minutes apart; the budget is per run", async () => {
  const c = await stale();
  await c.h.refresh("c1");
  c.clock.t += NUDGE.spacingMs - 1;
  c.h.maybeNudge("c1");
  assert.equal(nudges(c).length, 1, "too soon");
  for (let i = 0; i < 4; i++) { c.clock.t += NUDGE.spacingMs; c.h.maybeNudge("c1"); }
  assert.equal(nudges(c).length, 3, "capped");
  assert.match(nudges(c)[2], /3 of 3/);
  c.h.turnEnded("c1");
  c.clock.t += NUDGE.spacingMs;
  c.h.maybeNudge("c1");
  assert.equal(nudges(c).length, 4, "a new run starts a new budget");
});

test("nudge: never during a long single tool call", async () => {
  const c = await stale();
  c.f.setItems([...calls(12), ...RUNNING_CALL]);
  await c.h.refresh("c1");
  assert.equal(nudges(c).length, 0);
  assert.equal(c.h.summary("c1")!.longStep, false, "just started");
  c.clock.t += 120_000;
  await c.h.refresh("c1");
  assert.equal(nudges(c).length, 0);
  assert.equal(c.h.summary("c1")!.longStep, true);
  assert.notEqual(c.h.summary("c1")!.verdict.label, "Stale");
});

test("nudge: never while a permission prompt is open (a steer denies it), whether the hook or the record says so", async () => {
  const c = await stale();
  c.h.permission("c1", "req1", true);
  await c.h.refresh("c1");
  assert.equal(nudges(c).length, 0);
  c.h.permission("c1", "req1", false);
  c.f.agent.attentionReason = "permission";
  c.h.maybeNudge("c1");
  assert.equal(nudges(c).length, 0);
  c.f.agent.attentionReason = null;
  c.h.maybeNudge("c1");
  assert.equal(nudges(c).length, 1);
});

test("nudge: never with an open question, a canvas that says done, a fresh canvas, or an agent that is not running", async () => {
  const asking = await stale();
  asking.h.set("c1", `<Canvas title="T" status="working"><Bluf>b</Bluf><Ask id="q" question="Q?" blocking><Option value="y">Y</Option></Ask></Canvas>`);
  asking.f.setItems(calls(12)); asking.clock.t += 5 * 60_000;
  await asking.h.refresh("c1");
  assert.equal(nudges(asking).length, 0, "open ask");

  const done = await stale();
  done.h.set("c1", `<Canvas title="T" status="done"><Bluf>Shipped.</Bluf></Canvas>`);
  done.clock.t += 5 * 60_000;
  await done.h.refresh("c1");
  assert.equal(nudges(done).length, 0, "done");

  const fresh = await crew({ canvas: "on", "canvas.nudge": "on" });
  fresh.h.set("c1", WORK);
  fresh.f.setItems(calls(2));
  await fresh.h.refresh("c1");
  assert.equal(nudges(fresh).length, 0, "not stale");

  const idle = await stale();
  idle.f.agent.status = "idle";
  await idle.h.refresh("c1");
  assert.equal(nudges(idle).length, 0, "idle");
});

test("nudge: a failed send gives the reminder back, so it is retried", async () => {
  const c = await stale();
  const real = c.f.api.agents.ref;
  let fail = true;
  c.f.api.agents.ref = (id: string) => ({ ...real(id), send: async (t: string) => { if (fail) throw new Error("down"); c.f.sent.push(t); } });
  await c.h.refresh("c1");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(c.h.summary("c1")!.nudges!.count, 0);
  fail = false;
  c.h.maybeNudge("c1");
  assert.equal(nudges(c).length, 1);
});

const RECAP = `<Markdown id="recap">**You asked:** Fix the build.\n\n**I did:** Found the cause.</Markdown>`;
const DONE = (mid: string) => `<Canvas title="T" status="done"><Bluf>Shipped.</Bluf>${mid}<Markdown id="m">ok</Markdown></Canvas>`;

test("recap: required on an asking canvas and on a done one, not on a working one", () => {
  assert.equal(checkStrict(root(GOOD())), null);
  const noRecap = checkStrict(root(GOOD().replace(RECAP, "")))!;
  assert.match(noRecap.problems.join("\n"), /recap is missing/);
  assert.equal(checkStrict(root(DONE(RECAP))), null);
  assert.match(checkStrict(root(DONE("")))!.problems.join(), /recap is missing/);
  assert.equal(checkStrict(root(`<Canvas title="T" status="working"><Bluf>b</Bluf></Canvas>`)), null);
});

test("recap: needs both labels, a cap, and a place before the Ask", () => {
  const only = (t: string) => `<Markdown id="recap">${t}</Markdown>`;
  assert.match(checkStrict(root(DONE(only("**You asked:** x"))))!.problems.join(), /both/);
  assert.match(checkStrict(root(DONE(only("**You asked:** x **I did:** " + "y".repeat(RECAP_CAP)))))!.problems.join(), /cap is 500/);
  assert.match(checkStrict(root(GOOD({ order: ["bluf", "issue", "impact", "context", "changes", "fix", "ask", "recap"] })))!.problems.join(), /before the Ask/);
});

test("recap: a strict crew's HTTP refusal names it, and the template carries it", async () => {
  const { h } = await crew({ canvas: "on", "canvas.strict": "on" });
  const bad = h.set("c1", GOOD().replace(RECAP, "")) as any;
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(), /recap/);
  assert.match(bad.gate.template, /id="recap"/);
  assert.equal(h.set("c1", GOOD()).ok, true);
});

test("recap: the summary lifts it out as {asked, did}, and the embedded card leaves it to the host page", async () => {
  const { h } = await crew({ canvas: "on", "canvas.strict": "on" });
  assert.equal(h.set("c1", GOOD()).ok, true);
  assert.deepEqual(h.summary("c1")!.recap, { asked: "Fix the build.", did: "Found the cause." });
  assert.equal(recapOf(root(`<Canvas title="T" status="working"><Bluf>b</Bluf></Canvas>`)), null);
  const v = h.view("c1")!;
  assert.match(renderCanvas(v, 0, {}), /Found the cause/);
  assert.doesNotMatch(renderCanvas(v, 0, { embed: true }), /Found the cause|You asked/);
});

test("hub: canvas.kind other than issue leaves a strict-labelled crew free-form; issue and unlabelled stay strict", async () => {
  for (const kind of ["plan", "research", "explainer", "review", "Plan"]) {
    const { h } = await crew({ canvas: "on", "canvas.strict": "on", "canvas.kind": kind });
    // a figure above the ask, no sections, no recap, 10 top-level blocks, a top-level append: all accepted, no notes
    const free = `<Canvas title="T" status="waiting"><Bluf>Pick one.</Bluf>${Array.from({ length: 10 }, (_, i) => `<Markdown id="m${i}">see the notes</Markdown>`).join("")}<Svg id="fig" alt="a"><svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg></Svg><Ask id="q1" question="Go?" blocking><Option value="y">Yes</Option></Ask></Canvas>`;
    const r = h.set("c1", free);
    assert.equal(r.ok, true, kind + JSON.stringify(r));
    assert.deepEqual(r.ok && r.notes, []);
    assert.equal(h.isStrict("c1"), false);
    assert.equal(h.patch("c1", [{ parent: "canvas1", append: `<Markdown id="late">more</Markdown>` }]).ok, true);
  }
  // ...but a free-form kind still may not point at a file: the canvas is the whole deliverable
  for (const kind of ["plan", "research"]) {
    const { h } = await crew({ canvas: "on", "canvas.strict": "on", "canvas.kind": kind });
    const done = (body: string) => `<Canvas title="T" status="done"><Bluf>Done.</Bluf>${body}</Canvas>`;
    const bad = h.set("c1", done(`<Markdown id="m">Full report: report.md</Markdown>`));
    assert.equal(bad.ok, false, kind);
    assert.equal((bad as any).gate.code, "needs_you_structure");
    assert.equal(h.set("c1", done(`<Markdown id="m">Fixed in src/app.ts</Markdown>`)).ok, true, "one folder part, no backticks: not a path");
    assert.equal(h.set("c1", done(`<Markdown id="m">Fixed in \`src/app.ts\`</Markdown>`)).ok, false);
    assert.equal(h.set("c1", done(`<Markdown id="m">Fixed in src/server/app.ts</Markdown>`)).ok, false);
    // a good write clears the recorded refusal
    assert.equal(h.summary("c1")!.lastRejection?.code, "needs_you_structure");
    assert.equal(h.set("c1", done(`<Markdown id="m">Fixed.</Markdown>`)).ok, true);
    assert.equal(h.summary("c1")!.lastRejection, null);
    assert.equal(h.set("c1", done(`<Markdown id="m">Done.</Markdown><Collapse title="Code"><Markdown id="c">src/app.ts, report.md</Markdown></Collapse>`)).ok, true);
    // a canvas that is neither asking nor done is not checked
    assert.equal(h.set("c1", `<Canvas title="T" status="working"><Bluf>Reading src/app.ts</Bluf></Canvas>`).ok, true);
  }
  for (const kind of ["issue", "", undefined]) {
    const labels: Record<string, string> = { canvas: "on", "canvas.strict": "on" };
    if (kind !== undefined) labels["canvas.kind"] = kind;
    const { h } = await crew(labels);
    const bad = h.set("c1", ASKING_BARE);
    assert.equal(bad.ok, false, String(kind));
    assert.equal((bad as any).gate.code, "needs_you_structure");
  }
});

test("brief snippet: a free kind drops the strict ask-order rules and keeps the recap request; issue and no kind keep them", async () => {
  const { briefSnippet } = await import("../server/recipe.ts");
  for (const k of [undefined, "issue"]) assert.match(briefSnippet(6790, k), /Asking the human: .*first rewrite the canvas into this order/);
  for (const k of ["plan", "research", "explainer", "review"]) {
    const t = briefSnippet(6790, k);
    assert.doesNotMatch(t, /Asking the human:|needs_you_structure/);
    assert.match(t, /free-form/);
    assert.match(t, /id="recap"/);
  }
});

const DONECV = (open: string, fold = "") => `<Canvas title="T" status="done"><Bluf>Shipped.</Bluf><Markdown id="recap">**You asked:** Fix it.\n\n**I did:** Fixed it.</Markdown>${open}${fold}</Canvas>`;

test("pointers: a done or asking canvas that names report.md or a file path in the open is refused", () => {
  assert.equal(checkStrict(root(DONECV(`<Markdown id="n">All findings are here. See https://github.com/o/r/pull/3 for the PR.</Markdown>`))), null);
  const rep = checkStrict(root(DONECV(`<Markdown id="n">Full report: report.md</Markdown>`)));
  assert.equal(rep?.code, "needs_you_structure");
  assert.match(rep!.problems.join("\n"), /report\.md/);
  const path = checkStrict(root(DONECV(`<Markdown id="n">The change is in src/server/hub.ts.</Markdown>`)));
  assert.match(path!.problems.join("\n"), /local file path/);
  // code references inside a closed fold are fine, an open fold is not
  assert.equal(checkStrict(root(DONECV(`<Markdown id="n">Done.</Markdown>`, `<Collapse title="Code"><Markdown id="c">src/server/hub.ts and report.md</Markdown></Collapse>`))), null);
  assert.ok(checkStrict(root(DONECV(`<Collapse title="Code" open><Markdown id="c">src/server/hub.ts</Markdown></Collapse>`))));
  // ordinary tech-stack and prose text is not a path
  for (const t of ["a React/Next.js app", "TypeScript/Node.js and Vite/Bun.sh", "GPT-4/Claude.ai", "read/write.Done", "on/off.Then", "TCP/IP.", "pros/cons.", "iOS/macOS", "v1.2/v1.3", "and/or", "src/app", "12/34", "2026/11/08", "client/server.ts", "agent-canvas/SKILL.md", "**src/app.ts**"]) {
    assert.equal(checkStrict(root(DONECV(`<Markdown id="n">We built ${t} today.</Markdown>`))), null, t);
  }
  // clear paths are still refused
  for (const t of ["state/tasks/x/canvas.final.html", "./app.ts", "../x/y.md", "/etc/app.conf", "~/notes.md", "(state/tasks/x/canvas.final.html)", "`src/app.ts`", ".claude/skills/x.md"]) {
    assert.ok(checkStrict(root(DONECV(`<Markdown id="n">See ${t} for it.</Markdown>`))), t);
  }
  // a working canvas is not checked
  assert.equal(checkStrict(root(`<Canvas title="T" status="working"><Bluf>Reading src/app.ts and report.md</Bluf></Canvas>`)), null);
  // an asking canvas naming report.md is refused with the structure
  assert.match(checkStrict(root(GOOD({ issue: "see report.md for details" })))!.problems.join("\n"), /report\.md/);
});
