// The tailnet URL, the recipe a crew on another host is sent, and the plugin entry that wires them together.
import { test, after } from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { agentKey, remoteBase } from "../server/bind.ts";
import { recipe } from "../server/recipe.ts";
import { answerRpc } from "../shared/contract.ts";
import { canvasSettings, DEFAULT_POLICY } from "../shared/config.ts";
import { MAC, agent, daemon, dir, hostRow, stopAll, wait } from "./fixtures/hosts.ts";

const cleanups: (() => unknown)[] = [];
after(async () => { for (const c of cleanups) await c(); stopAll(); });

const ifaces = { lo: [{ family: "IPv4", internal: true, address: "127.0.0.1" }], tailscale0: [{ family: "IPv4", internal: false, address: "100.64.1.10" }], eth0: [{ family: "IPv4", internal: false, address: "192.168.1.4" }] } as never;

test("remote URL: the tailnet address the server listens on, by default", () => {
  assert.equal(remoteBase([undefined, ""], ["127.0.0.1", "100.64.1.10"], 6790, ifaces), "http://100.64.1.10:6790");
  assert.equal(remoteBase([], ["0.0.0.0"], 6790, ifaces), "http://100.64.1.10:6790");
});

test("remote URL: none when the server is not reachable over the tailnet and nothing overrides it", () => {
  assert.equal(remoteBase([], ["127.0.0.1"], 6790, ifaces), null);
  assert.equal(remoteBase([], ["0.0.0.0"], 6790, { lo: [] } as never), null);
});

test("remote URL: the first usable override wins; one that cannot sit in a shell command is passed over", () => {
  const bind = ["127.0.0.1", "100.64.1.10"];
  assert.equal(remoteBase(["https://box.ts.net/canvas/", "http://other"], bind, 6790, ifaces), "https://box.ts.net/canvas");
  assert.equal(remoteBase([undefined, "http://box:6790"], ["127.0.0.1"], 6790, ifaces), "http://box:6790");
  for (const bad of ["box:6790", "ftp://box", "http://box/$(id)", "http://box/a b", "http://box';x", "http://user:pw@box", "http://box?a=1&b=2"]) {
    assert.equal(remoteBase([bad], bind, 6790, ifaces), "http://100.64.1.10:6790", bad);
  }
});

test("recipe: every curl line for a crew on another host carries its key and the tailnet URL", () => {
  const url = "http://100.64.1.10:6790/api/canvas/M1";
  const text = recipe(url, undefined, "abc123");
  const curls = text.split("\n").filter((l) => /^\s+\w+:\s+curl /.test(l));
  assert.deepEqual(curls.map((l) => l.trim().split(":")[0]), ["set", "patch", "read"]);
  for (const l of curls) assert.ok(l.includes("curl -sS -m 20 -H 'x-canvas-key: abc123'") && l.includes(url), l);
  assert.equal(text.split("curl -").length - 1, 3, "no command without the key");
  assert.match(text, /cannot connect or times out[\s\S]*retry/);
  assert.match(text, /ignore any 127\.0\.0\.1/);
  assert.match(text, /<Image>[\s\S]*not work/);
});

test("recipe: the local one is unchanged", () => {
  const url = "http://127.0.0.1:6790/api/canvas/a1";
  const text = recipe(url);
  assert.ok(text.startsWith(`You have a live canvas the human watches instead of your chat. This session has no canvas tool, so use plain HTTP with curl:
  set:   curl -s -X POST ${url} --data-binary @canvas.tsx
  patch: curl -s -X POST ${url}/patch -H 'content-type: application/json' -d '[{"id":"build","set":{"state":"done"}}]'
  read:  curl -s ${url}
Errors come back as JSON; fix them and retry. If it says the canvas is off for this agent right after you started, wait a few seconds and retry.

`));
  assert.doesNotMatch(text, /x-canvas-key|another machine/);
});

test("answer RPC: a queued or pending pick is reported to the app, not dropped", () => {
  assert.deepEqual(answerRpc.output.parse({ ok: true, queued: true, pending: true }), { ok: true, queued: true, pending: true });
});

test("settings: the remote URL is a setting, empty by default, and older stored settings stay valid", () => {
  const schema = (canvasSettings as unknown as { schema: { parse(v: unknown): Record<string, unknown> } }).schema;
  assert.deepEqual(schema.parse({ defaultOn: true, autoCanvas: false }), { defaultOn: true, autoCanvas: false, remoteUrl: "" });
  assert.deepEqual(DEFAULT_POLICY, { defaultOn: false, autoCanvas: true });
});

test("plugin: a crew on another host gets the recipe with the configured URL and its own key, and its own app link", async () => {
  const home = dir();
  writeFileSync(join(home, "server-id"), "srv_local\n");
  Object.assign(process.env, { PASEO_HOME: home, AGENT_CANVAS_PORT: "0", AGENT_CANVAS_BIND: "127.0.0.1", AGENT_CANVAS_APP_URL: "http://app" });
  delete process.env.AGENT_CANVAS_REMOTE_URL;
  const logs: string[] = [];
  const log = console.log;
  console.log = (m: string) => void logs.push(String(m));
  cleanups.push(() => { console.log = log; });
  const { default: contribute } = await import("../index.server.ts");
  const hooks = new Map<string, (e: unknown, ctx: unknown) => unknown>();
  const rpcs = new Map<string, (i: any, ctx: any) => any>();
  let push: (st: unknown) => void = () => {};
  const server: any = {
    registerSettings: () => ({ read: async () => ({ status: "ready", values: { defaultOn: false, autoCanvas: true, remoteUrl: "http://from-settings:7000/" }, revision: "1" }), subscribe: (f: typeof push) => { push = f; return () => {}; } }),
    before: () => {},
    on: (name: string, fn: (e: unknown, ctx: unknown) => unknown) => hooks.set(name, fn),
    handle: (rpc: { name: string }, fn: (i: any, ctx: any) => any) => rpcs.set(rpc.name, fn),
  };
  const stop = contribute(server) as () => unknown;
  cleanups.push(stop);
  await wait(40); // settings read
  const d = daemon([], [hostRow(MAC, "mac", "100.64.1.20")], { [MAC]: [agent("M1", { canvas: "on" }, "running"), agent("M2", {})] });
  const ctx = { paseo: d.local.api };
  await rpcs.get("canvas.list")!({}, ctx);
  await wait(80);
  const key = agentKey(readFileSync(join(home, "agent-canvas", "relay.key"), "utf8").trim(), "M1");
  assert.equal(d.remote[MAC].sent.length, 1);
  assert.ok(d.remote[MAC].sent[0].text.includes(`curl -sS -m 20 -H 'x-canvas-key: ${key}' -X POST http://from-settings:7000/api/canvas/M1 --data-binary @canvas.tsx`), d.remote[MAC].sent[0].text.slice(0, 600));
  const { view } = await rpcs.get("canvas.get")!({ agentId: "M1" }, ctx);
  assert.equal(view.agentUrl, "http://app/h/srv_mac/agent/M1");

  // the env var beats the setting
  process.env.AGENT_CANVAS_REMOTE_URL = "http://from-env:8000";
  push({ status: "ready", values: { defaultOn: false, autoCanvas: true, remoteUrl: "" }, revision: "2" });
  await rpcs.get("canvas.override")!({ agentId: "M2", value: "on" }, ctx);
  await wait(80);
  const second = d.remote[MAC].sent.find((s) => s.to === "M2");
  assert.ok(second?.text.includes("http://from-env:8000/api/canvas/M2"), second?.text.slice(0, 300) ?? "no recipe");
  assert.ok(!logs.join("\n").includes(key), "the key is never logged");
  assert.match(logs.join("\n"), /crews on other hosts write to http:\/\/from-settings:7000/);
});
