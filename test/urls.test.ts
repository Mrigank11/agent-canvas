import { test } from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { configDirs, resolveUrls, LOCAL_CONFIG } from "../server/urls.ts";

test("urls: env beats the local file, which beats the localhost defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-urls-"));
  assert.deepEqual(resolveUrls({}, dir, 6790), { publicUrl: "http://127.0.0.1:6790", appUrl: "http://127.0.0.1:6781" });
  writeFileSync(join(dir, LOCAL_CONFIG), JSON.stringify({ publicUrl: "http://h.example.ts.net:6790/", appUrl: "http://h.example.ts.net:6781" }));
  assert.deepEqual(resolveUrls({}, dir, 6790), { publicUrl: "http://h.example.ts.net:6790", appUrl: "http://h.example.ts.net:6781" });
  assert.deepEqual(resolveUrls({ AGENT_CANVAS_PUBLIC_URL: "http://env/" }, dir, 6790), { publicUrl: "http://env", appUrl: "http://h.example.ts.net:6781" });
  writeFileSync(join(dir, LOCAL_CONFIG), "not json");
  assert.equal(resolveUrls({}, dir, 7000).publicUrl, "http://127.0.0.1:7000");
});

test("urls: the first folder that has the file wins; configDirs finds the plugin folder from the daemon config when import.meta.dirname is undefined", () => {
  const home = mkdtempSync(join(tmpdir(), "ac-home-"));
  const plugin = mkdtempSync(join(tmpdir(), "ac-plugin-"));
  writeFileSync(join(plugin, LOCAL_CONFIG), JSON.stringify({ publicUrl: "http://tail.example:6790" }));
  assert.equal(resolveUrls({}, configDirs(home, undefined), 6790).publicUrl, "http://127.0.0.1:6790", "no daemon config entry, no file: localhost");
  writeFileSync(join(home, "config.json"), JSON.stringify({ plugins: { "agent-canvas": { source: "directory", path: plugin, enabled: true } } }));
  assert.deepEqual(configDirs(home, undefined), [plugin, join(home, "agent-canvas")]);
  assert.equal(resolveUrls({}, configDirs(home, undefined), 6790).publicUrl, "http://tail.example:6790");
  // a file in <home>/agent-canvas works too, and the module's own folder (when there is one) wins
  mkdirSync(join(home, "agent-canvas"));
  writeFileSync(join(home, "agent-canvas", LOCAL_CONFIG), JSON.stringify({ publicUrl: "http://home.example:6790" }));
  assert.equal(resolveUrls({}, [join(home, "agent-canvas")], 6790).publicUrl, "http://home.example:6790");
  assert.equal(configDirs(home, "/mod")[0], "/mod");
  // a missing or broken daemon config is skipped
  writeFileSync(join(home, "config.json"), "{");
  assert.deepEqual(configDirs(home, undefined), [join(home, "agent-canvas")]);
});
