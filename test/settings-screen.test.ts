// The settings screen's remote URL field: typed text is saved with the other settings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createElement as h } from "react";
import TestRenderer, { act } from "react-test-renderer";
import ts from "typescript";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// transpile the .tsx (node cannot run JSX) against stand-ins for the host-only modules
const out = new URL("../.tmp/settings", import.meta.url).pathname; // inside the package so react resolves; .tmp/ is gitignored
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "ui.mjs"), ["SettingsAction", "SettingsCard", "SettingsInput", "SettingsRow", "SettingsSection", "SettingsSwitch"].map((n) => `export const ${n} = "${n}";`).join("\n"));
writeFileSync(join(out, "client.mjs"), "export const useSettings = () => globalThis.__canvasSettings;");
writeFileSync(join(out, "rn.mjs"), 'export const Text = "Text";');
const js = ts
  .transpileModule(readFileSync(new URL("../client/settings.tsx", import.meta.url).pathname, "utf8"), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
  .outputText.replace(/from "@getpaseo\/plugin\/client\/ui"/, 'from "./ui.mjs"')
  .replace(/from "@getpaseo\/plugin\/client"/, 'from "./client.mjs"')
  .replace(/from "react-native"/, 'from "./rn.mjs"')
  .replace(/from "\.\.\/shared\/config"/, `from "${pathToFileURL(new URL("../shared/config.ts", import.meta.url).pathname).href}"`);
writeFileSync(join(out, "settings.mjs"), js);

test("settings screen: the remote URL is shown, and saving it keeps the other settings", async () => {
  const saved: unknown[] = [];
  const values = { defaultOn: true, autoCanvas: false, remoteUrl: "http://old:6790" };
  (globalThis as any).__canvasSettings = { status: "ready", values, revision: "7", saving: false, saveError: null, save: async (v: unknown, rev: string) => void saved.push([v, rev]) };
  const { CanvasSettings } = await import(pathToFileURL(join(out, "settings.mjs")).href);
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => void (r = TestRenderer.create(h(CanvasSettings, { theme: { colors: {} } }))));
  const input = r.root.find((n) => (n.type as unknown) === "SettingsInput");
  assert.equal(input.props.initialValue, "http://old:6790");
  await act(async () => input.props.onChangeText("  http://new:6790 "));
  await act(async () => r.root.find((n) => (n.type as unknown) === "SettingsAction").props.onPress());
  assert.deepEqual(saved, [[{ ...values, remoteUrl: "http://new:6790" }, "7"]]);
});
