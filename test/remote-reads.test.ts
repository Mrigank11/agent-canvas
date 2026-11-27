// Reading a timeline loads an agent that is not loaded (Paseo 0.17.4), so a crew on another host is only read when there
// is something new to read: never when it is closed, not again while it is unchanged, not just because it exists.
import { test, after } from "node:test";
import { join } from "node:path";
import assert from "node:assert/strict";
import { CANVAS, MAC, MAC_IP, agent, daemon, dir, hostRow, stopAll, up, wait, type A, type Daemon } from "./fixtures/hosts.ts";

after(stopAll);
const T0 = Date.parse("2026-11-27T12:00:00.000Z");
const at = (ms: number) => new Date(ms).toISOString();
const opts = (clock: { t: number }) => ({ now: () => clock.t, policy: () => ({ defaultOn: false, autoCanvas: true }) });
const world = (far: A[]) => daemon([], [hostRow(MAC, "mac", MAC_IP)], { [MAC]: far });
const mac = (d: Daemon) => d.remote[MAC];
const SAID = [{ type: "user_message", text: "Build it" }, { type: "assistant_message", text: "Built on the Mac" }];
const tick = async (h: unknown) => { await (h as { tick(): Promise<void> }).tick(); await wait(10); };

test("reads: a closed crew's timeline is never read; its title and run state follow the listing and its canvas stays", async () => {
  const clock = { t: T0 };
  const d = world([agent("M1", { canvas: "on" }, "running", { updatedAt: at(T0) })]);
  mac(d).items.set("M1", [{ type: "tool_call", callId: "c1", name: "Bash", status: "running", detail: { type: "shell", command: "make" } }]);
  const h = await up(d, opts(clock));
  h.set("M1", CANVAS);
  assert.ok(h.view("M1")!.activity);
  const reads = mac(d).reads.length;
  Object.assign(mac(d).agents.get("M1")!, { status: "closed", title: "Renamed", updatedAt: at(T0 + 1000) });
  clock.t += 2000;
  await h.sweepHosts();
  await tick(h);
  await h.refresh("M1");
  h.setOverride("M1", "on", "runtime");
  await wait();
  assert.equal(mac(d).reads.length, reads);
  const v = h.view("M1")!;
  assert.equal(v.runState, "closed");
  assert.equal(v.activity, null);
  assert.equal(v.currentTool, null);
  assert.match(h.source("M1")!, /Picking a database/);
  assert.equal(h.summary("M1")!.runState, "closed");
});

test("reads: a crew that closed since it was last listed is not read either", async () => {
  const clock = { t: T0 };
  const d = world([agent("M1", { canvas: "on" }, "running", { updatedAt: at(T0) })]);
  const h = await up(d, opts(clock));
  const reads = mac(d).reads.length;
  mac(d).agents.get("M1")!.status = "closed";
  await tick(h);
  assert.equal(mac(d).reads.length, reads);
  assert.deepEqual(mac(d).loadedByRead, []);
  assert.equal(h.view("M1")!.runState, "closed");
});

test("reads: an idle crew is read once, and again only when it has changed", async () => {
  const clock = { t: T0 };
  const d = world([agent("M1", { canvas: "on" }, "idle", { updatedAt: at(T0 - 60_000) })]);
  mac(d).items.set("M1", SAID);
  const h = await up(d, opts(clock));
  assert.deepEqual(mac(d).reads, ["M1"]);
  assert.match(JSON.stringify(h.view("M1")!.tree), /Built on the Mac/);
  await h.sweepHosts();
  await tick(h);
  await h.refresh("M1");
  h.policyChanged();
  await wait();
  assert.deepEqual(mac(d).reads, ["M1"], "unchanged");
  mac(d).items.set("M1", [{ type: "assistant_message", text: "And then more" }]);
  mac(d).agents.get("M1")!.updatedAt = at(T0 + 5000);
  clock.t = T0 + 3600_000; // long ago by now, but newer than what was read
  await h.sweepHosts();
  assert.equal(mac(d).reads.length, 2);
  assert.match(JSON.stringify(h.view("M1")!.tree), /And then more/);
});

test("reads: after a restart an unchanged idle crew is not read again, and its card is as it was", async () => {
  const clock = { t: T0 };
  const file = join(dir(), "state.json");
  const d = world([agent("M1", { canvas: "on" }, "idle", { updatedAt: at(T0 - 60_000) })]);
  mac(d).items.set("M1", SAID);
  const h = await up(d, { ...opts(clock), stateFile: file });
  assert.deepEqual(mac(d).reads, ["M1"]);
  h.stop();
  const h2 = await up(d, { ...opts(clock), stateFile: file });
  await h2.sweepHosts();
  await tick(h2);
  assert.deepEqual(mac(d).reads, ["M1"]);
  assert.match(JSON.stringify(h2.view("M1")!.tree), /Built on the Mac/);
});

test("reads: an old idle crew never read is not loaded just to draw a card", async () => {
  const clock = { t: T0 };
  const d = world([agent("M1", { canvas: "on" }, "idle", { updatedAt: at(T0 - 11 * 60_000) })]);
  const h = await up(d, opts(clock));
  await h.sweepHosts();
  await tick(h);
  await h.refresh("M1");
  assert.deepEqual(mac(d).reads, []);
  assert.equal(h.view("M1")!.title, "T-M1", "it is still on the board");
  mac(d).agents.get("M1")!.status = "running";
  await h.sweepHosts();
  assert.deepEqual(mac(d).reads, ["M1"], "running is read");
});

test("reads: the end of a turn is read, so the card settles", async () => {
  const clock = { t: T0 };
  const d = world([agent("M1", { canvas: "on" }, "running", { updatedAt: at(T0) })]);
  const h = await up(d, opts(clock));
  const before = mac(d).reads.length;
  Object.assign(mac(d).agents.get("M1")!, { status: "idle", updatedAt: at(T0 + 4000) });
  clock.t = T0 + 5000;
  await h.sweepHosts();
  assert.equal(mac(d).reads.length, before + 1);
  await h.sweepHosts();
  await tick(h);
  assert.equal(mac(d).reads.length, before + 1);
});

test("reads: a local agent is read as before, however old or unchanged", async () => {
  const clock = { t: T0 };
  const d = daemon([agent("L1", { canvas: "on" }, "idle", { updatedAt: at(T0 - 3600_000) })], [], {});
  const h = await up(d, opts(clock));
  await h.refresh("L1");
  assert.deepEqual(d.local.reads, ["L1", "L1"]);
});

test("reads: after a restart a crew not read again still shows its background job and last actions", async () => {
  const clock = { t: T0 };
  const file = join(dir(), "state.json");
  const d = world([agent("M1", { canvas: "on" }, "idle", { updatedAt: at(T0 - 60_000) })]);
  mac(d).items.set("M1", [{ type: "tool_call", callId: "j", name: "Bash", status: "completed", detail: { type: "shell", command: "make all", output: "Command running in background with ID: abc123" } }]);
  const h = await up(d, { ...opts(clock), stateFile: file });
  h.set("M1", CANVAS);
  const before = h.view("M1")!;
  assert.equal(before.background.length, 1);
  assert.equal(before.recent.length, 1);
  h.stop();
  const h2 = await up(d, { ...opts(clock), stateFile: file });
  assert.deepEqual(mac(d).reads, ["M1"]);
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
  assert.deepEqual(plain(h2.view("M1")!.background), plain(before.background));
  assert.deepEqual(plain(h2.view("M1")!.recent), plain(before.recent));
});
