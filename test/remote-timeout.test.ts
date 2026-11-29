// A sleeping host can still be listed as online, and a call to it then hangs for the SDK's 60 s. Every call to another
// host is cut off well before the deck gives up on an answer (10 s); a message cut off is kept under its id and retried.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { HOST_TIMEOUT_MS } from "../server/hub.ts";
import { CANVAS, MAC, MAC_IP, TWO_ASKS, agent, daemon, hostRow, stopAll, up, wait, type Daemon } from "./fixtures/hosts.ts";

after(stopAll);
const LIMIT = 60;
const opts = { hostTimeoutMs: LIMIT, policy: () => ({ defaultOn: false, autoCanvas: true }) };
const world = (status = "idle") => daemon([], [hostRow(MAC, "mac", MAC_IP)], { [MAC]: [agent("M1", { canvas: "on" }, status)] });
const mac = (d: Daemon) => d.remote[MAC];
const never = () => new Promise<void>(() => {});
/** The result, or "hung" when the call outlived the limit several times over. */
const soon = <T>(p: Promise<T>) => Promise.race([p, wait(LIMIT * 4).then(() => "hung" as const)]);

test("timeout: the default leaves the deck's 10 s answer call room", () => {
  assert.ok(HOST_TIMEOUT_MS > 0 && HOST_TIMEOUT_MS <= 6_000);
});

for (const [what, hang] of [["the send", "holdSend"], ["looking the crew up", "holdRefresh"]] as const) {
  test(`timeout: an answer is reported queued when ${what} hangs, and is delivered once under the same id`, async () => {
    const d = world();
    const h = await up(d, opts);
    h.set("M1", CANVAS);
    let release!: () => void;
    mac(d).st[hang] = new Promise((r) => (release = r));
    const t = Date.now();
    assert.deepEqual(await soon(h.answer("M1", "db", "pg")), { ok: true, queued: true });
    assert.ok(Date.now() - t < LIMIT * 3);
    const [waiting] = (h as any).outbox as { id: string }[];
    assert.ok(waiting.id);
    mac(d).st[hang] = null;
    await h.sweepHosts();
    release(); // the first attempt arrives late
    await wait();
    assert.equal(mac(d).sent.length, 1);
    assert.equal(mac(d).sent[0].messageId, waiting.id);
    assert.equal((h as any).outbox.length, 0);
  });
}

test("timeout: a hung send does not hold up the next one, and order is kept", async () => {
  const d = world();
  const h = await up(d, opts);
  h.set("M1", TWO_ASKS);
  mac(d).st.holdSend = never();
  const first = h.answer("M1", "a1", "y");
  await wait(5);
  const t = Date.now();
  assert.deepEqual(await soon(h.answer("M1", "a2", "y")), { ok: true, queued: true });
  assert.ok(Date.now() - t < LIMIT * 1.8, "one limit, not one for each message in front of it");
  assert.deepEqual(await first, { ok: true, queued: true });
  await wait(LIMIT * 3); // both attempts give up
  mac(d).st.holdSend = null;
  await h.sweepHosts();
  await wait();
  assert.deepEqual(mac(d).sent.map((s) => /First|Second/.exec(s.text)![0]), ["First", "Second"]);
});

test("timeout: a deliver from the first mate answers in time too", async () => {
  const d = world();
  const h = await up(d, opts);
  h.set("M1", CANVAS);
  mac(d).st.holdSend = never();
  assert.deepEqual(await soon(h.deliver("M1", "db", { value: "pg" })), { ok: true, queued: true });
});

test("timeout: a hung timeline read is given up, and the crew is read again later", async () => {
  const d = world("running");
  const clock = { t: Date.now() };
  const h = await up(d, { ...opts, now: () => clock.t });
  mac(d).st.holdRefetch = never();
  assert.notEqual(await soon(h.refresh("M1")), "hung");
  mac(d).st.holdRefetch = null;
  mac(d).items.set("M1", [{ type: "assistant_message", text: "awake again" }]);
  clock.t += 60_000;
  await h.refresh("M1");
  assert.match(JSON.stringify(h.view("M1")!.tree), /awake again/);
});

test("timeout: a hung listing ends the sweep, shows the host offline, and the next sweep works", async () => {
  const d = world();
  const h = await up(d, opts);
  mac(d).st.holdList = never();
  assert.notEqual(await soon(h.sweepHosts()), "hung");
  assert.equal(h.summary("M1")!.hostOffline?.label, "mac");
  mac(d).st.holdList = null;
  await h.sweepHosts();
  assert.equal(h.summary("M1")!.hostOffline, undefined);
});

test("timeout: a reminder that may still arrive keeps its slot", async () => {
  const d = daemon([], [hostRow(MAC, "mac", MAC_IP)], { [MAC]: [agent("M1", { canvas: "on", "canvas.nudge": "on" }, "running")] });
  const clock = { t: Date.now() };
  const h = await up(d, { ...opts, now: () => clock.t, remote: { base: "http://100.64.1.10:6790", key: (id) => `key-${id}` } });
  h.set("M1", `<Canvas title="Crew" status="working"><Bluf id="b">Working</Bluf></Canvas>`);
  mac(d).items.set("M1", Array.from({ length: 12 }, (_, i) => ({ type: "tool_call", callId: `c${i}`, name: "Bash", status: "completed", detail: { type: "shell", command: "make" } })));
  mac(d).st.holdSend = never();
  clock.t += 20 * 60_000;
  await h.refresh("M1");
  await wait(LIMIT * 3);
  assert.equal(h.summary("M1")!.nudges!.count, 1);
});
