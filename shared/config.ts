// Who gets a canvas. One resolver, used by the daemon hooks, the hub and the settings screen.
//
//   per-agent override  >  global switch  >  default
//
// The override is set per agent: by env `AGENT_CANVAS=on|off` at creation (CLI, SDK), by label `canvas=on|off`
// (the only thing the MCP create_agent tool can set), or later from the Canvas pill. The latest explicit one wins.
import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const ENV_KEY = "AGENT_CANVAS";
export const LABEL_KEY = "canvas";
/** Label `canvas.relay=<agentId>`: a pick on the agent's canvas goes to that agent (the first mate) to deliver, not to the agent. */
export const RELAY_LABEL = "canvas.relay";
/** Label `canvas.strict=on`: this crew's canvas must have the needs-you structure before it asks the human anything (see needs-you.ts), and may not append at the top level. */
export const STRICT_LABEL = "canvas.strict";
/** Label `canvas.kind=issue|plan|research|explainer|review`: only `issue` (and an unlabelled crew) keeps the strict needs-you structure; every other kind is a free-form canvas, no structure check at all. */
export const KIND_LABEL = "canvas.kind";
/** Does this `canvas.kind` label value leave the canvas free-form? Absent, empty or `issue` = strict-capable (unchanged). */
export function isFreeKind(raw: unknown): boolean {
  const k = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return k !== "" && k !== "issue";
}
/** Label `canvas.nudge=on`: a canvas that goes stale while the agent runs earns it a short reminder (at most 3, 10 minutes apart). Off unless set. */
export const NUDGE_LABEL = "canvas.nudge";
/** Label `fm.task`: the task the agent works on, used to name it in a relayed pick. */
export const TASK_LABEL = "fm.task";

/** Host-wide defaults, editable under Settings > Plugins > Agent canvas. */
export const canvasSettings = defineSettings({
  id: "canvas",
  scope: "host",
  version: 1,
  schema: z.object({
    /** Give every new agent the canvas tools. Off by default: a canvas is opt-in per agent. */
    defaultOn: z.boolean().default(false),
    /** Show a canvas built from the timeline for agents that never write one (and have no override). */
    autoCanvas: z.boolean().default(true),
    /** The base URL crews on other Paseo hosts write their canvas to; empty: this machine's tailnet address. Env AGENT_CANVAS_REMOTE_URL beats it. */
    remoteUrl: z.string().default(""),
  }),
});
/** The settings that decide who gets a canvas. */
export type CanvasPolicy = Pick<z.output<typeof canvasSettings.schema>, "defaultOn" | "autoCanvas">;
export const DEFAULT_POLICY: CanvasPolicy = { defaultOn: false, autoCanvas: true };

export type Override = "on" | "off";

/** "on"/"true"/"1"/"yes" and "off"/"false"/"0"/"no" (any case); anything else is no override. */
export function parseOverride(raw: unknown): Override | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (["on", "true", "1", "yes"].includes(v)) return "on";
  if (["off", "false", "0", "no"].includes(v)) return "off";
  return null;
}

/** The first explicit override among the sources, latest first. */
export function firstOverride(...sources: unknown[]): Override | null {
  for (const s of sources) {
    const o = parseOverride(s);
    if (o) return o;
  }
  return null;
}

export type Resolved = {
  /** The agent is given canvas_set / canvas_patch (at creation, or the curl recipe afterwards). */
  tools: boolean;
  /** The agent appears anywhere (pane card, side panel, Canvases list, browser). */
  show: boolean;
  /** While it has written nothing, show a canvas built from its timeline. */
  auto: boolean;
};

/**
 *  override on   -> tools, shown, auto until it writes
 *  override off  -> nothing at all: no tools, no auto canvas, hidden
 *  no override   -> tools follow `defaultOn`; the auto canvas follows `autoCanvas` (and is implied by `defaultOn`)
 * "Off" therefore means: no tools and, unless the auto toggle is on, no canvas of any kind for the agent.
 */
export function resolveCanvas(override: Override | null, policy: CanvasPolicy): Resolved {
  if (override === "on") return { tools: true, show: true, auto: true };
  if (override === "off") return { tools: false, show: false, auto: false };
  const auto = policy.defaultOn || policy.autoCanvas;
  return { tools: policy.defaultOn, show: auto, auto };
}
