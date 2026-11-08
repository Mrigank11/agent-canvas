import { readFileSync } from "node:fs";
import { join } from "node:path";

export const LOCAL_CONFIG = "agent-canvas.local.json";

/**
 * Where `agent-canvas.local.json` may live, best first. The daemon runs the plugin as an evaluated bundle where
 * `import.meta.dirname` is undefined, so the plugin's own folder cannot be taken from the module: it is read from the daemon's
 * config (`plugins.agent-canvas.path`, for a directory-sourced plugin), with `<home>/agent-canvas/` as a place that always works.
 */
export function configDirs(home: string, moduleDir?: unknown): string[] {
  const dirs: string[] = [];
  if (typeof moduleDir === "string" && moduleDir) dirs.push(moduleDir);
  try {
    const p = JSON.parse(readFileSync(join(home, "config.json"), "utf8"))?.plugins?.["agent-canvas"];
    if (p?.source === "directory" && typeof p.path === "string" && p.path) dirs.push(p.path);
  } catch {}
  dirs.push(join(home, "agent-canvas"));
  return dirs;
}

/** The two URLs clients are sent to: env vars first, then `agent-canvas.local.json` (first of `dir` that has one), then localhost. */
export function resolveUrls(env: Record<string, string | undefined>, dir: string | string[], port: number): { publicUrl: string; appUrl: string } {
  let local: { publicUrl?: unknown; appUrl?: unknown } = {};
  for (const d of Array.isArray(dir) ? dir : [dir]) {
    try { local = JSON.parse(readFileSync(join(d, LOCAL_CONFIG), "utf8")) ?? {}; break; } catch {}
  }
  const pick = (...v: unknown[]) => v.find((x): x is string => typeof x === "string" && x !== "");
  const strip = (s: string) => s.replace(/\/$/, "");
  return {
    publicUrl: strip(pick(env.AGENT_CANVAS_PUBLIC_URL, local.publicUrl) ?? `http://127.0.0.1:${port}`),
    appUrl: strip(pick(env.AGENT_CANVAS_APP_URL, local.appUrl) ?? "http://127.0.0.1:6781"),
  };
}
