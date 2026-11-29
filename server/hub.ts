// The hub owns every agent's canvas and keeps three things in step: what the agent wrote, what Paseo says is
// true about the agent (run state, tool calls, current tool), and the plugin row drawn in the agent's pane.
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";
import { randomUUID } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { autoCanvas, type AutoItem } from "../shared/auto.ts";
import { BG_MONITOR_STARTED, BG_SHELL_STARTED, classifyActivity, oneLine, parseExitCode, type ActivityCall, type RecentCall } from "../shared/ui-spec.ts";
import { findNode, parseCanvas, patchCanvas, serialize, walk, type Node, type PatchOp } from "../shared/canvas.ts";
import { type BgJob, type CanvasView } from "../shared/contract.ts";
import { checkHonesty, summarize, type RunState } from "../shared/honesty.ts";
import { statusPlan } from "../shared/plan.ts";
import { HEADLINE, asksHuman, checkPointers, checkStrict, recapOf, rootAppendRejection, sizeNotes, type RootAppendRejection, type Rejection } from "../shared/needs-you.ts";
import { Assets } from "./render/assets.ts";
import { remoteCurl } from "./recipe.ts";
import { imagesOf, parseMarkdown } from "../shared/markdown.ts";
import { LABEL_KEY, KIND_LABEL, isFreeKind, NUDGE_LABEL, RELAY_LABEL, STRICT_LABEL, TASK_LABEL, firstOverride, parseOverride, resolveCanvas, type CanvasPolicy, type Override, type Resolved } from "../shared/config.ts";

type PaseoApi = PluginHandlerContext["paseo"];
type Handle = ReturnType<PaseoApi["agents"]["ref"]>;
type Page = Awaited<ReturnType<Handle["timeline"]["refetch"]>>;
type Item = Page["entries"][number]["item"];
type AgentRow = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];
/** A registered Paseo host (a daemon this one holds a host link to), as the last directory read showed it. */
type HostState = { serverId: string; label: string; enabled: boolean; status: string; /** the addresses its target resolves to */ ips: string[]; lastOnlineAt: number | null };
/** The agent's host when it is not this daemon. */
export type HostRef = { serverId: string; label: string };
/** A message for a crew on another host, until its host has taken it. `id` is the Paseo message id: the host drops a repeat. */
type Out = { id: string; to: string; text: string; at: number; /** the plugin's own message (recipe, reminder): sent as the plugin, and not while a permission prompt is open */ auto?: boolean; /** it could not go at once */ waited?: boolean; done?: boolean };
/** What stands for a crew's key wherever a text is kept or shown. */
const KEY_MARK = "‹canvas-key›";
/** A crew on another host fires no hooks: one created this recently that has already had a turn counts as just started. One
 * never read whose record changed this recently is worth loading to read. */
const RECENT_CREW_MS = 10 * 60_000;
/** The longest a call to another host may take. A sleeping host still listed online would hold it for the SDK's 60 s, and the
 * deck gives up on an answer after 10. */
export const HOST_TIMEOUT_MS = 6_000;
class HostTimeout extends Error {}
/** A send given up on: the host may still take it. */
class MaybeSent extends Error {}
/** Who the plugin's own messages to a crew on another host are from. A message with no sending agent is a person's: Paseo
 * denies the permission prompts it meets, also one opened after it was sent and before the crew read it. */
const PLUGIN_SENDER = "agent-canvas";
/** The label Paseo puts on an agent started from another daemon: which one. */
const PARENT_SERVER_LABEL = "paseo.parent-server-id";
/** The host directory is read again for a keyed write when it is older than this, or, for an unknown address, than the second. */
const DIR_STALE_MS = 30_000, DIR_RETRY_MS = 5_000;
const waitsForPermission = (a: { pendingPermissions?: unknown; attentionReason?: unknown }) => (Array.isArray(a.pendingPermissions) ? a.pendingPermissions.length > 0 : a.attentionReason === "permission");

/** What the agent wrote and when. */
type Authored = { source: Node; updatedAt: number; callsAtUpdate: number };
/** What Paseo says. */
type Live = { activity: ActivityCall | null; recent: RecentCall[]; seenRunning: Map<string, number>; seenDone: Map<string, number>; /** background jobs by the launching call's id */ bg: Map<string, BgJob>; /** call ids already read as a possible job start, and notifications already counted */ bgChecked: Set<string>; bgNotes: Set<string>; loaded: boolean; title: string | null; workspaceId: string | null; runState: RunState; callIds: Set<string>; items: AutoItem[]; currentTool: string | null; lastActivityAt: number; seq: number };

export type HubOptions = { log: (m: string) => void; stateFile: string | null; publicBase: string; localBase: string;
  /** The agent's page in the Paseo app; `serverId` is set for a crew on another host (null: this daemon). */
  agentLink?: (agentId: string, serverId?: string | null) => string | null;
  /** The current host-wide settings. */
  policy?: () => CanvasPolicy;
  /** The message that teaches an agent without the tools to use the HTTP endpoint. `remote` is set for a crew on another host. */
  recipe?: (agentId: string, remote?: { url: string; key: string }) => string; now?: () => number;
  /** How a crew on another host reaches this server: the tailnet base URL (null: it cannot) and its per-agent key. */
  remote?: { base: string | null; key: (agentId: string) => string } | null;
  /** How often the registered hosts are re-read (their crews have no hooks here). 0 turns the timer off. Default 20 s. */
  hostSweepMs?: number;
  /** The longest one call to another host may take (default HOST_TIMEOUT_MS). */
  hostTimeoutMs?: number;
  /** Resolves a host name in a host's target to addresses (default: DNS). */
  lookup?: (host: string) => Promise<string[]> };

/** What `GET /api/fm/summary` returns per agent. */
export type FmSummary = {
  agentId: string; rev: number; archived: boolean; title: string;
  verdict: { label: string; flags: { signal: string; text: string }[]; needsYou: boolean };
  bluf: string; /* the "You asked / I did" recap block, lifted out for the deck; null when the canvas has none */ recap: { asked: string; did: string } | null; steps: { done: number; total: number; current: string | null };
  openAsks: { id: string; question: string; options: { value: string; label: string }[]; blocking: boolean; pending?: string }[];
  updatedAt: number | null; runState: RunState; activity: CanvasView["activity"]; url: string; agentUrl: string | null; auto: boolean;
  /** The agent is inside one long tool call, not ignoring its canvas. */
  longStep?: boolean;
  /** Reminders sent to the agent this run, and when the last one went. */
  nudges?: { count: number; lastAt: number | null };
  /** The last write the structure gate refused (cleared by the next accepted write); null otherwise. */
  lastRejection: { code: string; at: number; /** the full refusal text, template included */ error: string; errors: string[]; /** same as error, kept for older readers */ message: string; missing?: string[]; outOfOrder?: string[] } | null;
  /** Set for a crew on another Paseo host. */
  host?: HostRef;
  /** That host is offline (or could not be read): the card is its last known state, not a live one. `since` is ms. */
  hostOffline?: { label: string; since: number };
};

/** A refused write: the messages, and for the structure gate the machine-readable detail (the deck keys on `gate.code`). */
export type Refusal = { ok: false; errors: string[]; gate?: Rejection | RootAppendRejection };
/** The reminder to a stale agent (see `nudge`). */
export const NUDGE = { max: 3, spacingMs: 10 * 60_000 };

const isRunState = (s: string): s is RunState => ["initializing", "idle", "running", "error", "closed"].includes(s);

function toolLabel(c: Extract<Item, { type: "tool_call" }>): { label: string; file?: string } {
  const d = c.detail;
  // a label is one short line: a shell command can be a 40-line heredoc
  switch (d.type) {
    case "shell": return { label: oneLine(`Shell: ${d.command}`) };
    case "read": return { label: oneLine(`Read ${d.filePath}`), file: undefined };
    case "edit": return { label: oneLine(`Edit ${d.filePath}`), file: d.filePath };
    case "write": return { label: oneLine(`Write ${d.filePath}`), file: d.filePath };
    case "search": return { label: oneLine(`Search ${d.query}`) };
    case "fetch": return { label: oneLine(`Fetch ${d.url}`) };
    default: return { label: oneLine(c.name.replace(/^mcp__/, "").replace(/__/g, ":")) };
  }
}

const MAX_COMMAND = 4000;
type ToolCall = Extract<Item, { type: "tool_call" }>;
const isTaskNotification = (c: ToolCall) => /^task_?notification$/i.test(c.name.replace(/\s+/g, "_"));
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** The text a finished call returned, whatever shape its detail has. */
function resultText(c: ToolCall): string {
  const d = c.detail;
  if (d.type === "shell") return d.output ?? "";
  if (d.type === "plain_text") return d.text ?? d.label ?? "";
  if (d.type === "unknown") return typeof d.output === "string" ? d.output : JSON.stringify(d.output ?? "");
  return "";
}

/** Read a launching call as the start of a background job (Claude Code's wording), or null. */
export function parseJobStart(c: ToolCall): Pick<BgJob, "id" | "kind" | "command" | "description" | "expires"> | null {
  if (c.status === "running" || isTaskNotification(c)) return null;
  const text = resultText(c);
  const input = c.detail.type === "unknown" && c.detail.input && typeof c.detail.input === "object" && !Array.isArray(c.detail.input) ? (c.detail.input as Record<string, unknown>) : {};
  const mon = BG_MONITOR_STARTED.exec(text);
  if (mon) return { id: mon[1], kind: "monitor", command: (str(input.command) ?? "").slice(0, MAX_COMMAND), description: str(input.description), expires: mon[2]?.trim() || undefined };
  const sh = BG_SHELL_STARTED.exec(text);
  if (sh) return { id: sh[1], kind: "shell", command: (c.detail.type === "shell" ? c.detail.command : str(input.command) ?? "").slice(0, MAX_COMMAND), description: str(input.description) };
  return null;
}

/** What a task notification says, from the summary text and the synthetic item's metadata. */
export function parseNotification(c: ToolCall): { taskId?: string; toolUseId?: string; status?: string; summary: string; event?: string } {
  const md = (c.metadata ?? {}) as Record<string, unknown>;
  const d = c.detail;
  const summary = d.type === "plain_text" ? d.label ?? "" : "";
  const raw = d.type === "plain_text" ? d.text ?? "" : "";
  return { taskId: str(md.taskId), toolUseId: str(md.toolUseId), status: str(md.status)?.toLowerCase(), summary, event: /<event>\s*([\s\S]*?)\s*<\/event>/i.exec(raw)?.[1] };
}

/** A tool call as the Now row wants it: kind and the raw fields, not a flattened label. */
export function rawCall(c: Extract<Item, { type: "tool_call" }>): Omit<ActivityCall, "startedAt"> & { exitCode?: number | null } {
  const d = c.detail;
  switch (d.type) {
    case "shell": return { kind: "shell", name: c.name, command: d.command.slice(0, MAX_COMMAND), exitCode: d.exitCode };
    case "read": return { kind: "read", name: c.name, path: d.filePath };
    case "edit": return { kind: "edit", name: c.name, path: d.filePath };
    case "write": return { kind: "write", name: c.name, path: d.filePath };
    case "search": return { kind: "search", name: c.name, query: d.query };
    case "fetch": return { kind: "fetch", name: c.name, url: d.url };
    default: return { kind: "other", name: c.name };
  }
}

/** What an auto canvas draws of a timeline, small enough to keep: a crew on another host is not read again until it changes. */
function keptItems(items: readonly AutoItem[]): AutoItem[] {
  const last = (kind: AutoItem["kind"]) => [...items].reverse().find((i) => i.kind === kind);
  const keep = new Set([items.find((i) => i.kind === "user"), last("assistant"), last("todo"), last("error")]);
  return items.filter((i) => i.kind === "tool" || keep.has(i)).map((i) => ("text" in i ? { ...i, text: i.text.slice(0, 600) } : i));
}

export function toAutoItems(items: readonly Item[]): AutoItem[] {
  const out: AutoItem[] = [];
  for (const it of items) {
    switch (it.type) {
      case "user_message": out.push({ kind: "user", text: it.text }); break;
      case "assistant_message": out.push({ kind: "assistant", text: it.text }); break;
      case "error": out.push({ kind: "error", text: it.message }); break;
      case "todo": out.push({ kind: "todo", items: it.items.map((t) => ({ text: t.text, status: t.status ?? (t.completed ? "completed" : "pending") })) }); break;
      case "tool_call": {
        // the plugin's own canvas tool calls are bookkeeping, not work
        if (/canvas_(set|patch|get)/.test(c(it))) break;
        out.push({ kind: "tool", status: it.status, ...toolLabel(it) });
        break;
      }
      default: break;
    }
  }
  return out;
}
const c = (it: Extract<Item, { type: "tool_call" }>) => it.name;

export class Hub {
  private api: PaseoApi | null = null;
  private authored = new Map<string, Authored>();
  private live = new Map<string, Live>();
  private tokens = new Map<string, string | null>();
  private pending: { token: string; cwd: string; at: number }[] = [];
  private poller: ReturnType<typeof setInterval> | null = null;
  private busy = new Set<string>();
  /** Failed refreshes back off per agent, and are logged once until one succeeds. */
  private fails = new Map<string, { n: number; retryAt: number }>();
  private now: () => number;
  /** Rich blocks: validation, hashes, the render cache. Lives next to the state file. */
  readonly assets: Assets;
  /** Each agent's workspace folder: the only place an <Image> may come from. */
  private cwds = new Map<string, string>();

  private o: HubOptions;
  get publicBase() { return this.o.publicBase; }
  /** Per-agent overrides by where they came from. The latest explicit one wins: runtime (the pill), then env at creation, then label. */
  private ovRuntime = new Map<string, Override>();
  private ovEnv = new Map<string, Override>();
  private ovLabel = new Map<string, Override>();
  private recipeSent = new Set<string>();
  /** Relay mode (label canvas.relay=<agentId>): a pick is sent to that agent instead of the crew. `task` is the fm.task label, for the message. */
  private relay = new Map<string, { to: string; task?: string }>();
  /** Crews dispatched with canvas.strict=on (the needs-you gate) and canvas.nudge=on (the stale reminder). */
  private strict = new Set<string>();
  private nudgeOn = new Set<string>();
  /** Crews with a canvas.kind other than issue: free-form, the strict gate does not apply to them. */
  private freeKind = new Set<string>();
  /** Agents whose labels were read successfully, so a first write knows whether it is strict. */
  private labelsRead = new Set<string>();
  /** Reminders sent per agent this run, and when the last one went. The count resets when the run ends. */
  private nudged = new Map<string, { count: number; lastAt: number | null }>();
  /** Permission requests an agent is waiting on (a steer would deny them). */
  private perms = new Map<string, Set<string>>();
  /** The last write the gate refused, per agent; cleared by the next accepted write. */
  private rejected = new Map<string, NonNullable<FmSummary["lastRejection"]>>();
  /** Bumped on every change to an agent's view, so a consumer can skip the ones it already has. */
  private revs = new Map<string, number>();
  /** Agents whose first turn has started (the recipe must not overtake the initial prompt), and those still waiting for one. */
  private started = new Set<string>();
  private recipeWanted = new Set<string>();
  /** Canvases read back from disk at start-up: dropped if their agent turns out to be gone. */
  private restored = new Set<string>();
  /** Agents archived this session: late hooks (closed, turn_ended) must not bring them back. */
  private archived = new Set<string>();

  // ---------- other Paseo hosts (crews reached over the daemon's host links) ----------
  /** Which host owns an agent that is not on this daemon. Absent: a local agent. */
  private owners = new Map<string, HostRef>();
  /**
   * The agents on other hosts shown to be this daemon's (it started them, or their canvas.relay is an agent here). Once shown it
   * stays so. An owner that is not in here (read from an older state file) is neither shown nor sent to until its host's record
   * settles it.
   */
  private ours = new Set<string>();
  /** This daemon's own server id, from the host directory. */
  private selfId: string | null = null;
  /** What a crew's host last said of it, and what that was when its timeline was last read: a read loads an unloaded agent. */
  private listed = new Map<string, { status: string; updated: number }>();
  private lastRead = new Map<string, { status: string; updated: number }>();
  /** The host directory as last read, and whether that read worked. */
  private hosts = new Map<string, HostState>();
  private dirState: "unread" | "ok" | "failed" = "unread";
  private dirAt = 0;
  private dirFailedSince: number | null = null;
  /** First time a host was seen not online or not registered, and hosts whose own list call failed. */
  private offlineSince = new Map<string, number>();
  /** Hosts this server has seen online: when one of them is gone, "since" is when that was first seen. */
  private seenUp = new Set<string>();
  private listFailed = new Map<string, number>();
  /** The offline mark each crew was last seen with, so a change moves its revision. */
  private offlineShown = new Map<string, string>();
  /** Crews their host has shown or confirmed since this process started. */
  private confirmed = new Set<string>();
  /** One SDK handle per host, made on first use; a failure drops it so the next call makes a fresh one. */
  private clients = new Map<string, Promise<PaseoApi>>();
  /** Messages to crews on other hosts that their host has not taken yet, oldest first (kept across restarts). */
  private outbox: Out[] = [];
  /** One send at a time per crew, so nothing overtakes an earlier message. */
  private lanes = new Map<string, Promise<void>>();
  private hostSweeps = new Map<string, Promise<void>>();
  private lastSweep = 0;
  private hostTimer: ReturnType<typeof setInterval> | null = null;
  private hostSub: { release(): Promise<void> } | null = null;
  private discovering: Promise<void> = Promise.resolve();
  private noRemoteBaseLogged = false;
  private stopped = false;
  private bootAt: number;
  constructor(o: HubOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.bootAt = this.now();
    this.assets = new Assets(o.stateFile ? join(dirname(o.stateFile), "cache") : null, this.now);
    this.restore();
    this.noteOffline();
    this.pruneArchive();
  }

  // ---------- plumbing ----------

  /** The log never carries a crew's key, whatever an error message quotes. */
  private log(m: string) { this.o.log(m.replace(/[0-9a-f]{64}/gi, KEY_MARK)); }

  /** Remember the SDK handle a hook or RPC callback was given. The poller starts with the first one. */
  capture(ctx: { paseo?: PaseoApi | null } | null | undefined, source: string) {
    const api = ctx?.paseo;
    if (!api || api === this.api || this.stopped) return;
    const first = !this.api;
    this.api = api;
    // host clients hang off the handle they were made from
    if (!first) for (const sid of [...this.clients.keys()]) this.dropClient(sid);
    if (first) {
      this.log(`SDK handle captured (from ${source})`);
      this.discovering = this.discover().catch((e) => this.log(`discover failed: ${(e as Error).message}`)).then(() => this.watchHosts());
      this.poller = setInterval(() => void this.tick(), 2500);
    }
  }
  /** Settles when the first discovery (this daemon and every online host) is done. */
  discovered(): Promise<void> { return this.discovering; }

  stop() {
    if (this.poller) clearInterval(this.poller);
    if (this.hostTimer) clearInterval(this.hostTimer);
    void this.hostSub?.release().catch(() => {});
    this.hostSub = null;
    this.persist();
    // from here on the state file belongs to the next instance
    this.stopped = true;
    for (const sid of [...this.clients.keys()]) this.dropClient(sid, 0);
  }

  private persist() {
    if (!this.o.stateFile || this.stopped) return;
    try {
      mkdirSync(dirname(this.o.stateFile), { recursive: true });
      const tmp = `${this.o.stateFile}.tmp`;
      // what was last known of a crew on another host: its host may be away when the plugin next starts
      const remote = [...this.owners.keys()].flatMap((id) => { const l = this.live.get(id); return l ? [[id, { title: l.title, workspaceId: l.workspaceId, runState: l.runState, lastActivityAt: l.lastActivityAt, recent: l.recent, bg: [...l.bg], ...(this.authored.has(id) ? {} : { items: keptItems(l.items) }) }]] : []; });
      writeFileSync(tmp, JSON.stringify({ authored: [...this.authored], tokens: [...this.tokens], ovRuntime: [...this.ovRuntime], ovEnv: [...this.ovEnv], ovLabel: [...this.ovLabel], recipeSent: [...this.recipeSent], relay: [...this.relay], strict: [...this.strict], nudgeOn: [...this.nudgeOn], freeKind: [...this.freeKind], ...(this.owners.size ? { owners: [...this.owners], ours: [...this.ours], remote, lastRead: [...this.lastRead] } : {}), ...(this.seenUp.size || this.offlineSince.size ? { hostSeen: { up: [...this.seenUp], offline: [...this.offlineSince] } } : {}), ...(this.outbox.length ? { outbox: this.outbox } : {}) }));
      renameSync(tmp, this.o.stateFile);
    } catch (e) { this.log(`persist failed: ${(e as Error).message}`); }
  }
  private restore() {
    if (!this.o.stateFile) return;
    try {
      const s = JSON.parse(readFileSync(this.o.stateFile, "utf8"));
      this.authored = new Map(s.authored);
      this.restored = new Set(this.authored.keys());
      this.tokens = new Map(s.tokens);
      this.ovRuntime = new Map(s.ovRuntime ?? []);
      this.ovEnv = new Map(s.ovEnv ?? []);
      this.ovLabel = new Map(s.ovLabel ?? []);
      this.recipeSent = new Set(s.recipeSent ?? []);
      this.relay = new Map(s.relay ?? []);
      this.strict = new Set(s.strict ?? []);
      this.nudgeOn = new Set(s.nudgeOn ?? []);
      this.freeKind = new Set(s.freeKind ?? []);
      this.owners = new Map(s.owners ?? []);
      this.ours = new Set(s.ours ?? []);
      this.lastRead = new Map(s.lastRead ?? []);
      this.seenUp = new Set(s.hostSeen?.up ?? []);
      this.offlineSince = new Map(s.hostSeen?.offline ?? []);
      for (const [id, { bg, ...known }] of (s.remote ?? []) as [string, Partial<Omit<Live, "bg">> & { bg?: [string, BgJob][] }][]) if (this.owners.has(id)) Object.assign(this.liveFor(id), known, { bg: new Map(bg ?? []) });
      this.outbox = ((s.outbox ?? []) as Out[]).filter((m) => this.owners.has(m.to)).map((m) => ({ ...m, id: m.id ?? randomUUID(), waited: true }));
    } catch {}
  }

  // ---------- binding a creation token to the agent it became ----------

  mintToken(cwd: string): string {
    const token = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
    this.tokens.set(token, null);
    this.pending.push({ token, cwd, at: this.now() });
    return token;
  }
  bind(token: string, agentId: string) {
    if (this.tokens.get(token) === agentId) return;
    this.tokens.set(token, agentId);
    const was = this.pending.find((p) => p.token === token);
    if (was?.cwd) this.cwds.set(agentId, was.cwd);
    this.pending = this.pending.filter((p) => p.token !== token);
    this.log(`canvas ${token.slice(0, 6)}… bound to agent ${agentId}`);
    this.persist();
  }
  /** Fallback when the session-open hook does not carry the token: match a fresh agent by working directory. */
  bindByCwd(agentId: string, cwd: string) {
    if ([...this.tokens.values()].includes(agentId)) return;
    if (cwd) this.cwds.set(agentId, cwd);
    const hit = [...this.pending].reverse().find((p) => p.cwd === cwd && this.now() - p.at < 120_000);
    if (hit) this.bind(hit.token, agentId);
  }
  /** The agent a write key stands for: a creation token's agent, or an agent id that Paseo knows (null for anything else). */
  async resolve(key: string): Promise<string | null> {
    if (this.tokens.has(key)) return this.tokens.get(key) ?? null;
    return (await this.exists(key)) ? key : null;
  }
  /** Is this a real, live agent? Known ones are trusted; others are asked of Paseo (and then become known). */
  async exists(agentId: string): Promise<boolean> {
    if (this.archived.has(agentId)) return false;
    const own = this.owners.get(agentId);
    if (own && this.hidden(agentId)) return this.existsOn(own.serverId, agentId);
    if (this.live.has(agentId) || this.authored.has(agentId)) return true;
    if (own) return this.existsOn(own.serverId, agentId);
    if (!this.api) return false;
    try {
      const h = this.api.agents.ref(agentId);
      const a = h.current?.() ?? (await h.refresh?.())?.agent ?? null;
      if (!a || a.archivedAt) return false;
      this.noteAgent(agentId, a.title, a.workspaceId, a.cwd);
      void this.learnLabels(agentId);
      return true;
    } catch { return false; }
  }
  tokenFor(agentId: string): string | null {
    for (const [t, a] of this.tokens) if (a === agentId) return t;
    return null;
  }

  // ---------- who gets a canvas: override > global switch > default ----------

  policy(): CanvasPolicy { return this.o.policy?.() ?? { defaultOn: false, autoCanvas: true }; }
  override(agentId: string): Override | null { return firstOverride(this.ovRuntime.get(agentId), this.ovEnv.get(agentId), this.ovLabel.get(agentId)); }
  resolved(agentId: string): Resolved { return resolveCanvas(this.override(agentId), this.policy()); }

  /** Record where an override came from. `null` clears a runtime override only. */
  setOverride(agentId: string, value: Override | null, source: "runtime" | "env" | "label") {
    const map = source === "runtime" ? this.ovRuntime : source === "env" ? this.ovEnv : this.ovLabel;
    if (value) map.set(agentId, value); else map.delete(agentId);
    this.persist();
    this.changed(agentId);
    // an env override arrives while the agent is still being created: it does not exist to read yet (agent.created reads it)
    if (source !== "env" && this.resolved(agentId).show) void this.refresh(agentId);
    void this.ensureTools(agentId, source === "runtime");
  }

  /** The agent began a turn: a recipe that was waiting for the initial prompt can go now. */
  turnStarted(agentId: string) {
    this.started.add(agentId);
    if (this.recipeWanted.delete(agentId)) void this.ensureTools(agentId, true);
  }

  /** The run ended: the reminder budget is for one run. */
  turnEnded(agentId: string) { const n = this.nudged.get(agentId); if (n) n.count = 0; }
  /** A permission prompt opened or closed. A message to the agent while one is open would deny it, so no reminder is sent. */
  permission(agentId: string, requestId: string, open: boolean) {
    let set = this.perms.get(agentId);
    if (open) { if (!set) this.perms.set(agentId, (set = new Set())); set.add(requestId); }
    else if (set) { set.delete(requestId); if (!set.size) this.perms.delete(agentId); }
  }
  private permissionPending(agentId: string): boolean {
    if (this.perms.get(agentId)?.size) return true;
    if (this.owners.has(agentId)) return false; // read off its host's snapshots (observeCrew)
    try { return this.api?.agents.ref(agentId).current?.()?.attentionReason === "permission"; } catch { return false; }
  }

  /** An agent that should have the canvas but was not given the MCP tools gets the plain-HTTP recipe, once. */
  async ensureTools(agentId: string, now = true) {
    if (!this.api || !this.o.recipe || this.recipeSent.has(agentId) || this.hidden(agentId)) return;
    if (this.override(agentId) !== "on" || this.tokenFor(agentId) || this.authored.has(agentId)) return;
    // Sent straight away for a runtime choice; for a label, after the first turn has started so the initial prompt goes first.
    if (!now && !this.started.has(agentId)) { this.recipeWanted.add(agentId); return; }
    // a crew on another host is sent the tailnet URL and its own key; without a tailnet URL it cannot be told anything that works
    const remote = this.owners.has(agentId) ? this.remoteEndpoint(agentId) : null;
    if (this.owners.has(agentId) && !remote) {
      if (!this.noRemoteBaseLogged) this.log(`no tailnet URL for crews on other hosts (set AGENT_CANVAS_REMOTE_URL): recipe for ${agentId} not sent`);
      this.noRemoteBaseLogged = true;
      return;
    }
    this.recipeSent.add(agentId);
    this.persist();
    try { await this.send(agentId, remote ? this.o.recipe(agentId, remote) : this.o.recipe(agentId), remote ? { auto: true } : {}); } catch (e) { this.recipeSent.delete(agentId); this.log(`recipe to ${agentId} failed: ${(e as Error).message}`); }
  }

  /** Read the agent's labels from Paseo (the only place a label override is visible: not in the create hook). */
  async learnLabels(agentId: string) {
    if (!this.api || this.hidden(agentId)) return;
    try {
      const own = this.owners.get(agentId);
      const here = this.api.agents.ref(agentId);
      const a = own ? await this.fetchCrew(own.serverId, agentId) : here.current() ?? (await here.refresh())?.agent ?? null;
      const o = parseOverride(a?.labels?.[LABEL_KEY]);
      if (o !== (this.ovLabel.get(agentId) ?? null)) this.setOverride(agentId, o, "label");
      this.learnRelay(agentId, a?.labels);
      this.learnFlag(this.strict, agentId, a?.labels?.[STRICT_LABEL]);
      this.learnFlag(this.nudgeOn, agentId, a?.labels?.[NUDGE_LABEL]);
      this.learnKind(agentId, a?.labels?.[KIND_LABEL]);
      if (a) this.labelsRead.add(agentId);
    } catch { /* an agent whose record cannot be read (a provider that is too old) is simply left alone */ this.failedOn(agentId); }
  }

  private learnKind(agentId: string, raw: unknown) {
    const free = isFreeKind(raw);
    if (free === this.freeKind.has(agentId)) return;
    if (free) this.freeKind.add(agentId); else this.freeKind.delete(agentId);
    this.persist();
  }
  private learnFlag(set: Set<string>, agentId: string, raw: unknown) {
    const on = parseOverride(raw) === "on";
    if (on === set.has(agentId)) return;
    if (on) set.add(agentId); else set.delete(agentId);
    this.persist();
  }
  /** This crew's canvas is held to the needs-you structure (label canvas.strict=on). */
  isStrict(agentId: string): boolean { return this.strict.has(agentId) && !this.freeKind.has(agentId); }

  private learnRelay(agentId: string, labels: Record<string, string> | undefined | null) {
    const to = labels?.[RELAY_LABEL]?.trim();
    const was = this.relay.get(agentId);
    if (!to) { if (was) { this.relay.delete(agentId); this.persist(); } return; }
    const task = labels?.[TASK_LABEL]?.trim() || undefined;
    if (was?.to === to && was.task === task) return;
    this.relay.set(agentId, { to, task });
    this.persist();
    this.changed(agentId);
  }
  /** Who a pick on this agent's canvas goes to instead of the agent (null: the agent itself). */
  relayOf(agentId: string): string | null { return this.relay.get(agentId)?.to ?? null; }

  stateOf(agentId: string): { override: Override | null; tools: boolean; show: boolean } {
    const r = this.resolved(agentId);
    return { override: this.override(agentId), tools: r.tools, show: r.show };
  }

  /** Settings changed: every row and view is re-derived. */
  policyChanged() { for (const id of this.agents()) { this.changed(id); if (this.resolved(id).show) void this.refresh(id); } }

  // ---------- what the agent writes ----------

  /**
   * The slow half of canvas_set/canvas_patch (laying out diagrams and charts), run before the synchronous `set`/`patch`.
   * Anything that would fail there anyway (off, unparseable, no canvas) is left for them to report.
   */
  async prepare(agentId: string, change: { source: string } | { ops: PatchOp[] }): Promise<{ ok: true; notes: string[] } | { ok: false; errors: string[] }> {
    // the first write must know whether the crew is strict, and the label is only readable once the agent exists
    if (!this.labelsRead.has(agentId)) await this.learnLabels(agentId);
    let root: Node | null = null;
    if ("source" in change) { const r = parseCanvas(change.source); if (r.ok) root = r.root; }
    else { const cur = this.authored.get(agentId); const r = cur && change.ops.length ? patchCanvas(cur.source, change.ops) : null; if (r?.ok) root = r.root; }
    return root ? this.assets.prepare(root) : { ok: true, notes: [] };
  }

  /** canvas_set: replace the canvas. */
  set(agentId: string, source: string): { ok: true; ids: string[]; notes: string[] } | Refusal {
    if (!this.resolved(agentId).tools) return { ok: false, errors: ["the canvas is off for this agent (if it was only just created with canvas=on, wait a few seconds and retry)"] };
    const r = parseCanvas(this.veil(agentId, source));
    if (!r.ok) return { ok: false, errors: r.errors.map((e) => `${e.line ? `line ${e.line}: ` : ""}${e.message}`) };
    const far = this.farImages(agentId, r.root);
    if (far) return { ok: false, errors: far };
    const rich = this.assets.check(r.root, this.cwdOf(agentId));
    if (!rich.ok) return { ok: false, errors: rich.errors };
    const gate = this.gate(agentId, r.root);
    if (!gate.ok) return gate;
    this.authored.set(agentId, { source: r.root, updatedAt: this.now(), callsAtUpdate: this.callCount(agentId) });
    const ids: string[] = [];
    walk(r.root, (n) => ids.push(n.id));
    this.changed(agentId);
    return { ok: true, ids, notes: [...rich.notes, ...gate.notes] };
  }
  /** canvas_patch: atomic. */
  patch(agentId: string, ops: PatchOp[]): { ok: true; notes: string[] } | Refusal {
    if (!this.resolved(agentId).tools) return { ok: false, errors: ["the canvas is off for this agent (if it was only just created with canvas=on, wait a few seconds and retry)"] };
    const cur = this.authored.get(agentId);
    if (!cur) return { ok: false, errors: ["there is no canvas yet: call canvas_set first"] };
    if (this.isStrict(agentId)) {
      const ra = rootAppendRejection(cur.source.id, ops as { parent?: string; append?: string }[]);
      if (ra) return this.refuse(agentId, ra.code, ra.problems, ra);
    }
    const r = patchCanvas(cur.source, this.veilDeep(agentId, ops));
    if (!r.ok) return { ok: false, errors: r.errors.map((e) => e.message) };
    const far = this.farImages(agentId, r.root);
    if (far) return { ok: false, errors: far };
    const rich = this.assets.check(r.root, this.cwdOf(agentId));
    if (!rich.ok) return { ok: false, errors: rich.errors };
    const gate = this.gate(agentId, r.root);
    if (!gate.ok) return gate;
    this.authored.set(agentId, { source: r.root, updatedAt: this.now(), callsAtUpdate: this.callCount(agentId) });
    this.changed(agentId);
    return { ok: true, notes: [...rich.notes, ...gate.notes] };
  }

  /** The needs-you gate: for a strict crew, a canvas that asks the human must have the structure. Also yields the size notes. */
  private gate(agentId: string, root: Node): { ok: true; notes: string[] } | Refusal {
    // a free-form kind has no structure to check, but it still may not point at a file: the canvas is the whole deliverable
    if (!this.isStrict(agentId)) {
      const ptr = this.strict.has(agentId) ? checkPointers(root) : null;
      if (ptr) return this.refuse(agentId, ptr.code, ptr.problems, ptr);
      this.rejected.delete(agentId);
      return { ok: true, notes: [] };
    }
    const rej = checkStrict(root);
    if (rej) return this.refuse(agentId, rej.code, [...(asksHuman(root) ? [HEADLINE] : []), ...(rej.missing.length ? [`Missing: ${rej.missing.join(", ")}.`] : []), ...rej.problems], rej);
    this.rejected.delete(agentId);
    return { ok: true, notes: sizeNotes(root) };
  }
  private refuse(agentId: string, code: string, errors: string[], gate: Refusal["gate"]): Refusal {
    const error = `${errors.join("\n")}${gate && "template" in gate && gate.template ? `\n\nTemplate:\n${gate.template}` : ""}`;
    this.rejected.set(agentId, { code, at: this.now(), error, errors, message: error, missing: gate && "missing" in gate ? gate.missing : undefined, outOfOrder: gate && "outOfOrder" in gate ? gate.outOfOrder : undefined });
    this.changed(agentId);
    return { ok: false, errors, gate };
  }
  /** A crew on another host cannot show workspace images: this machine cannot read its disk. The errors, or null. */
  private farImages(agentId: string, root: Node): string[] | null {
    const own = this.owners.get(agentId);
    if (!own) return null;
    const why = `this crew runs on another machine (${own.label}) and the canvas server cannot read its files: draw it with <Svg>, <Diagram> or <Chart> instead`;
    const errors: string[] = [];
    walk(root, (n) => {
      if (n.tag === "Image") errors.push(`<Image id="${n.id}">: ${why}`);
      else if (n.tag === "Markdown") { const md = parseMarkdown(n.text); if (md.ok) for (const im of imagesOf(md.blocks)) errors.push(`<Markdown id="${n.id}"> image ![${im.alt.slice(0, 30)}](${im.src.slice(0, 80)}): ${why}`); }
    });
    return errors.length ? errors : null;
  }
  /** The agent's workspace folder, from the creation hook or Paseo's record; null until one is known (always, for a crew on another host). */
  cwdOf(agentId: string): string | null {
    if (this.owners.has(agentId)) return null;
    const known = this.cwds.get(agentId);
    if (known) return known;
    let cwd: string | null | undefined;
    try { cwd = this.api?.agents.ref(agentId).current?.()?.cwd; } catch { /* no record yet */ }
    if (cwd) this.cwds.set(agentId, cwd);
    return cwd ?? null;
  }
  source(agentId: string): string | null {
    const a = this.authored.get(agentId);
    return a ? serialize(a.source) : null;
  }

  /** The open Ask `askId` with its option for `value`, or the reason there is none. */
  private openAsk(agentId: string, askId: string, value: string | null): { cur: Authored; ask: Node; option?: Node } | { error: string } {
    const cur = this.hidden(agentId) ? undefined : this.authored.get(agentId);
    const ask = cur && findNode(cur.source, askId);
    if (!cur || !ask || ask.tag !== "Ask") return { error: "no such question on this canvas" };
    if (ask.attrs.answer) return { error: "already answered" };
    const option = value === null ? undefined : ask.children.find((o) => o.attrs.value === value);
    if (value !== null && !option) return { error: `"${value}" is not one of the options` };
    return { cur, ask, option };
  }

  /**
   * Record the human's pick on the Ask (without counting it as the agent's update). Normally it is delivered to the agent.
   * With a relay (label canvas.relay) it is only recorded as pending and sent to the relay agent, which delivers it later;
   * if the relay agent is gone, the pick goes straight to the agent after all.
   */
  async answer(agentId: string, askId: string, value: string): Promise<{ ok: boolean; error?: string; pending?: boolean; /** the recipient's host cannot take it yet: it will be sent when it can */ queued?: boolean }> {
    const r = this.openAsk(agentId, askId, value);
    if ("error" in r) return { ok: false, error: r.error };
    const { ask, option } = r;
    const relay = this.relay.get(agentId);
    if (relay && (await this.exists(relay.to))) {
      if (ask.attrs.pending) return { ok: false, error: `already pending: "${ask.attrs.pending}" was sent to the first mate` };
      ask.attrs.pending = value;
      this.changed(agentId);
      this.persist();
      let queued = false;
      try {
        const q = oneLine(String(ask.attrs.question), 200);
        queued = (await this.send(relay.to, `## Canvas answer · ${relay.task ?? agentId} · ask ${askId}: ${value} (${option!.text || value})\nagent ${agentId} · question "${q}"`)).queued;
      } catch (e) {
        delete ask.attrs.pending;
        this.changed(agentId);
        return { ok: false, error: `could not reach the relay agent: ${(e as Error).message}` };
      }
      return queued ? { ok: true, pending: true, queued } : { ok: true, pending: true };
    }
    ask.attrs.answer = value;
    delete ask.attrs.pending;
    this.changed(agentId);
    this.persist();
    let queued = false;
    try {
      queued = (await this.send(agentId, `Canvas answer to "${ask.attrs.question}": ${value} (${option!.text || value}).`)).queued;
    } catch (e) {
      delete ask.attrs.answer;
      this.changed(agentId);
      return { ok: false, error: `could not reach the agent: ${(e as Error).message}` };
    }
    return queued ? { ok: true, queued } : { ok: true };
  }

  /**
   * The relay agent's side: put a pick on the Ask for good and tell the agent. With `decline` the Ask is closed with the
   * note instead and the agent is told why. A pending pick is cleared either way; `value` need not match it (the relay
   * agent may deliver a different one).
   */
  async deliver(agentId: string, askId: string, d: { value: string } | { decline: string }): Promise<{ ok: boolean; error?: string; queued?: boolean }> {
    const r = this.openAsk(agentId, askId, "value" in d ? d.value : null);
    if ("error" in r) return { ok: false, error: r.error };
    const { ask, option } = r;
    const was = ask.attrs.pending;
    delete ask.attrs.pending;
    if ("value" in d) ask.attrs.answer = d.value; else { ask.attrs.answer = "declined"; ask.attrs.note = d.decline.slice(0, 300); }
    this.changed(agentId);
    this.persist();
    const text = "value" in d
      ? `Canvas answer to "${ask.attrs.question}": ${d.value} (${option!.text || d.value}).`
      : `Canvas question "${ask.attrs.question}" was closed without an answer: ${d.decline}`;
    let queued = false;
    try { queued = (await this.send(agentId, text)).queued; } catch (e) {
      delete ask.attrs.answer; delete ask.attrs.note;
      if (was) ask.attrs.pending = was;
      this.changed(agentId);
      return { ok: false, error: `could not reach the agent: ${(e as Error).message}` };
    }
    return queued ? { ok: true, queued } : { ok: true };
  }

  /**
   * Steer a message into the agent, on whichever host owns it. For a crew on another host it goes through the outbox: if its
   * host cannot take it now the answer is `queued`, and it goes, in order, when the host can. `queue: false` (a reminder)
   * throws instead of waiting. `auto` marks the plugin's own messages, which never go into an open permission prompt.
   */
  async send(agentId: string, text: string, opts: { queue?: boolean; auto?: boolean } = {}): Promise<{ queued: boolean }> {
    const own = this.owners.get(agentId);
    if (!own) {
      if (!this.api) throw new Error("no SDK handle yet");
      await this.api.agents.ref(agentId).send(text, { activeTurnBehavior: "steer" });
      return { queued: false };
    }
    const m: Out = { id: randomUUID(), to: agentId, text: this.veil(agentId, text), at: this.now(), ...(opts.auto ? { auto: true } : {}) };
    const gone = () => new Error(`the agent is gone (archived on ${own.label})`);
    if (opts.queue === false) {
      await this.inLane(agentId, async () => {
        if (this.outbox.some((x) => x.to === agentId)) throw new Error("earlier messages are still waiting");
        if (this.hostDown(agentId)) throw new Error(`${own.label} is offline`);
        const r = await this.deliverOnHost(m);
        if (r === "gone") throw gone();
        if (r === "held") throw new Error("a permission prompt is open");
      });
      return { queued: false };
    }
    this.enqueue(m);
    // the caller waits one limit at most, also behind an earlier message that hangs
    await this.within("delivering", this.drain(agentId)).catch(() => {});
    if (this.outbox.includes(m)) return { queued: true };
    if (!m.done) throw gone();
    return { queued: false };
  }
  private enqueue(m: Out) {
    if (this.outbox.some((x) => x.to === m.to)) m.waited = true;
    this.outbox.push(m);
    if (this.outbox.length > 500) { const drop = this.outbox.splice(0, this.outbox.length - 500); this.log(`outbox full: ${drop.length} oldest messages dropped`); }
    this.persist();
  }
  private inLane<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.lanes.get(agentId) ?? Promise.resolve()).then(fn);
    const tail: Promise<void> = next.then(() => {}, () => {}).then(() => { if (this.lanes.get(agentId) === tail) this.lanes.delete(agentId); });
    this.lanes.set(agentId, tail);
    return next;
  }
  /** Send what waits for this crew, oldest first, stopping at the first one that cannot go. */
  private drain(agentId: string): Promise<void> {
    return this.inLane(agentId, async () => {
      for (;;) {
        const m = this.outbox.find((x) => x.to === agentId);
        if (!m || this.stopped) return;
        if (this.hostDown(agentId)) { m.waited = true; return; }
        try {
          const r = await this.deliverOnHost(m);
          if (r === "held") { m.waited = true; return; }
          if (r === "gone") return; // forget() dropped everything for it
        } catch (e) {
          if (!m.waited) this.log(`message to ${agentId} on ${this.owners.get(agentId)?.label} queued until it can be delivered: ${(e as Error).message}`);
          m.waited = true;
          return;
        }
        m.done = true;
        this.outbox = this.outbox.filter((x) => x !== m);
        this.persist();
      }
    });
  }
  /** A call to another host, given up after the limit. The call is not cancelled: what it asked for may still happen. */
  private within<T>(what: string, call: Promise<T>): Promise<T> {
    const ms = this.o.hostTimeoutMs ?? HOST_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new HostTimeout(`no answer from the host within ${ms / 1000} s (${what})`)), ms);
      call.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }
  /**
   * One delivery to a crew on another host. The host is asked about the crew first, never sent to blind: Paseo unarchives an
   * archived agent that is sent a message. A message that is the plugin's own, or that had to wait, is held while the crew has
   * a permission prompt open (a message would deny it).
   */
  private async deliverOnHost(m: Out): Promise<"sent" | "held" | "gone"> {
    const own = this.owners.get(m.to);
    if (!own) return "gone";
    const row = await this.fetchCrew(own.serverId, m.to);
    if (!row || row.archivedAt) {
      this.log(`message to ${m.to} dropped: it is archived or gone on ${own.label}`);
      this.forget(m.to);
      return "gone";
    }
    // nothing goes to an agent not shown to be ours
    if (!(await this.claim(row, own))) return this.owners.has(m.to) ? "held" : "gone";
    if ((m.auto || m.waited) && waitsForPermission(row)) return "held";
    try {
      await this.within("sending", this.hostClient(own.serverId).then((c) => c.agents.ref(m.to).send(this.unveil(m.to, m.text), { activeTurnBehavior: "steer", messageId: m.id, ...(m.auto ? { sourceAgentId: PLUGIN_SENDER } : {}) })));
    } catch (e) {
      const why = (e as Error).message;
      // the host took an earlier attempt and cannot say what became of it: once is better than twice
      if (why.includes("agent_request_outcome_unknown")) { this.log(`message to ${m.to} on ${own.label} may already have been delivered: not sent again`); return "sent"; }
      // the same id with other text (the keys were rotated in between): it is a new message now
      if (why.includes("agent_request_key_conflict")) { m.id = randomUUID(); this.persist(); }
      this.dropClient(own.serverId);
      throw e instanceof HostTimeout ? new MaybeSent(why) : e;
    }
    return "sent";
  }

  // ---------- a crew's key ----------

  private keyOf(agentId: string): string | null { return this.owners.has(agentId) ? this.o.remote?.key(agentId) ?? null : null; }
  private veil(agentId: string, text: string): string { const k = this.keyOf(agentId); return k ? text.split(k).join(KEY_MARK) : text; }
  private unveil(agentId: string, text: string): string { const k = this.keyOf(agentId); return k ? text.split(KEY_MARK).join(k) : text; }
  private veilDeep<T>(agentId: string, v: T): T {
    const k = this.keyOf(agentId);
    if (!k) return v;
    const raw = JSON.stringify(v);
    return raw.includes(k) ? (JSON.parse(raw.split(k).join(KEY_MARK)) as T) : v;
  }

  // ---------- what Paseo says ----------

  private callCount(agentId: string) { return this.live.get(agentId)?.callIds.size ?? 0; }
  private liveFor(agentId: string): Live {
    let l = this.live.get(agentId);
    if (!l) this.live.set(agentId, (l = { activity: null, recent: [], seenRunning: new Map(), seenDone: new Map(), bg: new Map(), bgChecked: new Set(), bgNotes: new Set(), loaded: false, title: null, workspaceId: null, runState: "idle", callIds: new Set(), items: [], currentTool: null, lastActivityAt: this.now(), seq: 0 }));
    return l;
  }

  /** Agents already running when the plugin started: on this daemon, and on every online host it links to. */
  private async discover() {
    try {
      const r = await this.api!.agents.list({ page: { limit: 100 } });
      const alive = new Set<string>();
      for (const { agent } of r.entries) if (!agent.archivedAt) { alive.add(agent.id); this.owners.delete(agent.id); this.ours.delete(agent.id); const l0 = this.liveFor(agent.id); l0.title = agent.title; l0.workspaceId = agent.workspaceId ?? null; if (agent.cwd) this.cwds.set(agent.id, agent.cwd); const lo = parseOverride(agent.labels?.[LABEL_KEY]); if (lo) this.ovLabel.set(agent.id, lo); this.learnRelay(agent.id, agent.labels); if (this.resolved(agent.id).show) await this.refresh(agent.id); }
      // a canvas restored from disk for an agent that is archived or gone does not belong on the board (crews on other hosts
      // are judged by their own host, in the sweep)
      for (const id of this.restored) if (!alive.has(id) && !this.owners.has(id)) this.authored.delete(id);
      this.restored.clear();
    } catch (e) { this.log(`discover failed: ${(e as Error).message}`); }
    await this.sweepHosts();
  }

  // ---------- other hosts ----------

  private hasHosts(): boolean { return typeof this.api?.hosts?.list === "function" && typeof this.api.hosts.client === "function"; }
  /** The host that owns this agent, or null for an agent on this daemon. */
  hostOf(agentId: string): HostRef | null { return this.owners.get(agentId) ?? null; }

  /**
   * Re-read the registered hosts, then for each online one: its crews, which of ours it no longer has, and what waits for
   * them. Hosts are swept side by side, so a slow one holds up nothing else.
   */
  async sweepHosts(): Promise<void> {
    if (this.stopped || !this.hasHosts()) return;
    this.lastSweep = this.now();
    if (!(await this.loadDirectory())) return;
    await Promise.all([...this.hosts.values()].filter((h) => h.enabled && h.status === "online").map((h) => {
      let p = this.hostSweeps.get(h.serverId);
      if (!p) {
        p = this.sweepHost(h).catch((e) => this.log(`sweep of ${h.label} failed: ${(e as Error).message}`)).finally(() => this.hostSweeps.delete(h.serverId));
        this.hostSweeps.set(h.serverId, p);
      }
      return p;
    }));
  }
  private async sweepHost(h: HostState) {
    let entries: { agent: AgentRow }[];
    try {
      entries = await this.listHost(h.serverId);
    } catch (e) {
      this.dropClient(h.serverId);
      if (!this.listFailed.has(h.serverId)) {
        this.listFailed.set(h.serverId, this.now());
        this.log(`host ${h.label}: listing its agents failed (keeping its crews as they were): ${(e as Error).message}`);
      }
      this.noteOffline();
      return;
    }
    this.listFailed.delete(h.serverId);
    this.noteOffline();
    const seen = new Set<string>();
    for (const { agent } of entries) {
      if (agent.archivedAt) continue;
      seen.add(agent.id);
      await this.adopt(agent, h);
    }
    // not listed is not yet gone: the host is asked about each one
    for (const [id, own] of [...this.owners]) if (own.serverId === h.serverId && !seen.has(id)) await this.confirm(id, h);
    await Promise.all([...new Set(this.outbox.filter((m) => this.owners.get(m.to)?.serverId === h.serverId).map((m) => m.to))].map((id) => this.drain(id)));
  }
  /** Every agent a host lists, all pages, those in background workspaces included where the host can show them. */
  private async listHost(serverId: string): Promise<{ agent: AgentRow }[]> {
    const api = await this.within("connecting", this.hostClient(serverId));
    const pages = async (filter?: { includeBackground: boolean }) => {
      const all: { agent: AgentRow }[] = [];
      let cursor: string | undefined;
      for (let n = 0; n < 50; n++) {
        const r = await this.within("listing", api.agents.list({ ...(filter ? { filter } : {}), page: { limit: 200, ...(cursor ? { cursor } : {}) } }));
        all.push(...r.entries);
        cursor = r.pageInfo?.hasMore ? r.pageInfo.nextCursor ?? undefined : undefined;
        if (!cursor) break;
      }
      return all;
    };
    try { return await pages({ includeBackground: true }); }
    catch (e) { if (!/background/i.test((e as Error).message)) throw e; return pages(); }
  }
  /** The host's record of one agent (null: it has none). A failed call drops the host's client and throws. */
  private async fetchCrew(serverId: string, agentId: string): Promise<AgentRow | null> {
    try {
      return ((await this.within("looking an agent up", this.hostClient(serverId).then((c) => c.agents.ref(agentId).refresh())))?.agent ?? null) as AgentRow | null;
    } catch (e) { this.dropClient(serverId); throw e; }
  }
  /** A crew its host did not list: archived or unknown there means it leaves the board; no answer means nothing changes. */
  private async confirm(agentId: string, h: HostState) {
    let row: AgentRow | null;
    try { row = await this.fetchCrew(h.serverId, agentId); } catch { return; }
    if (this.owners.get(agentId)?.serverId !== h.serverId) return;
    if (row && !row.archivedAt) return this.adopt(row, h);
    // gone: one of ours keeps its final card; one never shown to be ours leaves without a trace (unless that cannot be told yet)
    if (this.ours.has(agentId) || (row && (await this.claim(row, h)))) this.forget(agentId);
    else if (!row) this.disown(agentId);
  }
  /** Is this exactly a live agent of this daemon? null: it could not be asked. */
  private async isHere(agentId: string): Promise<boolean | null> {
    if (!this.api) return null;
    if (this.owners.has(agentId) || this.archived.has(agentId)) return false;
    try {
      // the daemon also resolves prefixes and titles: only the exact id counts
      const a = (await this.api.agents.ref(agentId).refresh())?.agent;
      return !!a && a.id === agentId && !a.archivedAt;
    } catch { return null; }
  }
  /**
   * Whose is an agent on another host? Ours when this daemon started it, or its canvas.relay is an agent here; anything else
   * belongs to someone else (an orchestrator on that machine, say). "unknown": it could not be told, so nothing is decided.
   */
  private async ownershipOf(agent: Pick<AgentRow, "labels">): Promise<"ours" | "foreign" | "unknown"> {
    const parent = agent.labels?.[PARENT_SERVER_LABEL];
    if (parent && parent === this.selfId) return "ours";
    const mate = agent.labels?.[RELAY_LABEL]?.trim();
    const here = mate ? await this.isHere(mate) : false;
    if (here) return "ours";
    return here === null || (!!parent && !this.selfId) ? "unknown" : "foreign";
  }
  /**
   * May this host's agent be treated as ours? Settled once, then kept (its relay agent may be archived later). One held from
   * an older state file that proves to be someone else's is dropped.
   */
  private async claim(agent: Pick<AgentRow, "id" | "labels">, h: HostRef): Promise<boolean> {
    const id = agent.id;
    const local = () => !this.owners.has(id) && (this.live.has(id) || this.authored.has(id));
    if (local()) return false; // one of this daemon's own
    if (!(this.ours.has(id) && this.owners.get(id)?.serverId === h.serverId)) {
      const whose = await this.ownershipOf(agent);
      if (this.stopped || this.archived.has(id) || local()) return false;
      if (whose !== "ours") {
        if (whose === "foreign" && !this.ours.has(id) && this.owners.get(id)?.serverId === h.serverId) this.disown(id);
        return false;
      }
    }
    const was = this.owners.get(id);
    if (!this.ours.has(id) || was?.serverId !== h.serverId || was.label !== h.label) {
      this.ours.add(id);
      this.owners.set(id, { serverId: h.serverId, label: h.label });
      this.persist();
      this.noteOffline();
      this.changed(id);
    }
    return true;
  }
  /** Held, but not shown to be ours: neither shown nor sent to. */
  private hidden(agentId: string): boolean { return this.owners.has(agentId) && !this.ours.has(agentId); }
  /** Someone else's agent: everything held of it goes, with nothing sent and no final card. It can be claimed later. */
  private disown(agentId: string) {
    for (const m of [this.authored, this.live, this.owners, this.lastRead, this.listed, this.relay, this.ovLabel, this.ovRuntime, this.ovEnv, this.nudged, this.perms, this.offlineShown, this.revs, this.rejected]) m.delete(agentId);
    for (const set of [this.recipeSent, this.strict, this.nudgeOn, this.freeKind, this.labelsRead, this.confirmed, this.started, this.recipeWanted, this.restored]) set.delete(agentId);
    this.outbox = this.outbox.filter((m) => m.to !== agentId);
    this.persist();
  }
  /** A crew seen on another host: remember its owner, read its labels, refresh it when it is new or has moved. */
  private async adopt(agent: AgentRow, h: HostState) {
    const id = agent.id;
    if (this.archived.has(id) || !(await this.claim(agent, h))) return;
    this.confirmed.add(id);
    const l = this.liveFor(id);
    const updated = Date.parse(agent.updatedAt ?? "") || 0;
    const moved = !l.loaded || updated > l.lastActivityAt || agent.status !== l.runState;
    if (!l.loaded && updated) l.lastActivityAt = updated;
    l.workspaceId = agent.workspaceId ?? l.workspaceId;
    const lo = parseOverride(agent.labels?.[LABEL_KEY]);
    if (lo !== (this.ovLabel.get(id) ?? null)) { if (lo) this.ovLabel.set(id, lo); else this.ovLabel.delete(id); this.persist(); this.changed(id); }
    this.learnRelay(id, agent.labels);
    this.learnFlag(this.strict, id, agent.labels?.[STRICT_LABEL]);
    this.learnFlag(this.nudgeOn, id, agent.labels?.[NUDGE_LABEL]);
    this.learnKind(id, agent.labels?.[KIND_LABEL]);
    this.labelsRead.add(id);
    this.observeCrew(id, this.veilDeep(id, agent), false);
    if (this.resolved(id).show && moved) await this.refresh(id);
    void this.ensureTools(id, false);
  }
  /**
   * What a host's snapshot says about a crew that fires no hooks here: its title and run state, whether a permission prompt is
   * open, and where its turns start and end. `history`: its timeline is known to hold something.
   */
  private observeCrew(agentId: string, a: Partial<AgentRow>, history: boolean) {
    const l = this.liveFor(agentId);
    const was = l.runState, title = l.title;
    l.title = a.title ?? l.title;
    if (a.status && isRunState(a.status)) { l.runState = a.status; this.listed.set(agentId, { status: a.status, updated: Date.parse(a.updatedAt ?? "") || 0 }); }
    // a closed crew is not read again, so what was running when it was last read is settled here
    if (l.runState === "closed") { l.activity = null; l.currentTool = null; for (const j of l.bg.values()) if (j.state === "running") { j.state = "lost"; j.endedAt = this.now(); } }
    if (waitsForPermission(a)) this.perms.set(agentId, new Set(["host"])); else this.perms.delete(agentId);
    if (!this.started.has(agentId) && (l.runState === "running" || (history && this.now() - (Date.parse(a.createdAt ?? "") || 0) < RECENT_CREW_MS))) this.turnStarted(agentId);
    if (was === "running" && l.runState !== "running") this.turnEnded(agentId);
    if (was !== l.runState || title !== l.title) { this.changed(agentId); this.persist(); }
  }
  /**
   * Is there something new in a remote crew's timeline? Reading it loads an agent that is not loaded, so: never a closed one;
   * a running one; otherwise only one that changed since it was last read, or, never read, changed just now.
   */
  private mayRead(agentId: string): boolean {
    const is = this.listed.get(agentId);
    if (!is || is.status === "closed") return false;
    if (is.status === "running" || is.status === "initializing") return true;
    const was = this.lastRead.get(agentId);
    const recent = this.now() - is.updated < RECENT_CREW_MS;
    return was ? is.updated > was.updated || (recent && is.status !== was.status) : recent;
  }
  /** hosts.list(): every registered host but this daemon, with the addresses its target resolves to. */
  private async loadDirectory(): Promise<boolean> {
    const t = this.now();
    this.dirAt = t;
    try {
      const d = await this.api!.hosts.list();
      this.selfId = d.self?.serverId || this.selfId;
      const next = new Map<string, HostState>();
      let seenChanged = false;
      for (const h of d.hosts) {
        if (!h.serverId || h.serverId === d.self?.serverId) continue;
        const up = h.enabled && h.status === "online";
        next.set(h.serverId, { serverId: h.serverId, label: h.label || h.serverId, enabled: h.enabled, status: h.status, ips: await this.addressesOf(h.targetDescription), lastOnlineAt: h.lastOnlineAt ? Date.parse(h.lastOnlineAt) || null : null });
        if (up) {
          if (this.offlineSince.delete(h.serverId) || !this.seenUp.has(h.serverId)) { this.seenUp.add(h.serverId); seenChanged = true; }
        } else {
          // lastOnlineAt is when the host last connected, so it only stands in for a host never seen online here
          const seen = next.get(h.serverId)!.lastOnlineAt;
          if (!this.offlineSince.has(h.serverId)) { this.offlineSince.set(h.serverId, this.seenUp.has(h.serverId) ? t : seen ?? t); seenChanged = true; }
          this.dropClient(h.serverId);
        }
      }
      this.hosts = next;
      if (seenChanged) this.persist();
      if (this.dirState === "failed") this.log("host directory readable again");
      this.dirState = "ok";
      this.dirFailedSince = null;
      this.noteOffline();
      return true;
    } catch (e) {
      if (this.dirState !== "failed") { this.dirFailedSince = t; this.log(`host directory unreadable (crews on other hosts kept as they were): ${(e as Error).message}`); }
      this.dirState = "failed";
      this.noteOffline();
      return false;
    }
  }
  /** `tcp://100.64.1.20:6767` → its address; a host name is resolved. */
  private async addressesOf(target: string): Promise<string[]> {
    let host: string;
    try { host = new URL(target).hostname.replace(/^\[|\]$/g, ""); } catch { return []; }
    if (!host) return [];
    if (isIP(host)) return [host.toLowerCase()];
    try { return (await (this.o.lookup ?? (async (n: string) => (await dnsLookup(n, { all: true })).map((a) => a.address)))(host)).map((a) => a.toLowerCase()); } catch { return []; }
  }
  /** Follow the directory between sweeps; the timer is the safety net (and the only path on a daemon without observe). */
  private watchHosts() {
    if (this.stopped || !this.hasHosts()) return;
    const ms = this.o.hostSweepMs ?? 20_000;
    if (ms > 0) { this.hostTimer = setInterval(() => void this.sweepHosts(), ms); this.hostTimer.unref?.(); }
    try {
      const sub = this.api!.hosts.observe?.();
      if (!sub) return;
      this.hostSub = sub;
      const poke = () => { if (this.now() - this.lastSweep > 2_000) void this.sweepHosts(); };
      sub.subscribe({ snapshot: poke, update: poke, error: () => {} });
    } catch (e) { this.log(`hosts.observe unavailable, sweeping every ${ms / 1000} s: ${(e as Error).message}`); }
  }

  /** The registered, enabled, online hosts at this address (the directory is read again when it may be out of date). */
  async hostsAt(addr: string | undefined): Promise<HostRef[]> {
    if (!addr || !this.hasHosts()) return [];
    const a = addr.replace(/^::ffff:/i, "").toLowerCase();
    const find = () => (this.dirState === "ok" ? [...this.hosts.values()].filter((h) => h.enabled && h.status === "online" && h.ips.includes(a)).map((h) => ({ serverId: h.serverId, label: h.label })) : []);
    const age = this.now() - this.dirAt;
    if (age > DIR_STALE_MS || (age > DIR_RETRY_MS && !find().length)) await this.loadDirectory();
    return find();
  }
  /** Is this a live agent on that host (and not on this daemon or another host)? A crew not seen yet is asked of the host. */
  async existsOn(serverId: string, agentId: string): Promise<boolean> {
    if (this.archived.has(agentId)) return false;
    const own = this.owners.get(agentId);
    if (own ? own.serverId !== serverId : this.live.has(agentId) || this.authored.has(agentId)) return false;
    if (own && this.confirmed.has(agentId)) return true;
    try {
      const row = await this.fetchCrew(serverId, agentId);
      // the host also resolves prefixes and titles: only the exact id counts
      if (!row || row.id !== agentId || row.archivedAt) return false;
      await this.adopt(row, this.hosts.get(serverId) ?? { serverId, label: serverId, enabled: true, status: "online", ips: [], lastOnlineAt: null });
      return this.ours.has(agentId) && this.owners.get(agentId)?.serverId === serverId;
    } catch { return false; }
  }
  /** The tailnet endpoint and key a crew on another host writes with; null when no tailnet URL is configured. */
  private remoteEndpoint(agentId: string): { url: string; key: string } | null {
    const r = this.o.remote;
    const base = r?.base;
    return r && base ? { url: `${base}/api/canvas/${agentId}`, key: r.key(agentId) } : null;
  }
  /** A crew whose host is offline, disabled, unregistered, not read yet or unreadable: which and since when, else null. */
  private offlineOf(agentId: string): { label: string; since: number } | null {
    const own = this.owners.get(agentId);
    if (!own) return null;
    if (this.dirState === "unread") return { label: own.label, since: this.offlineSince.get(own.serverId) ?? this.bootAt };
    if (this.dirState === "failed") return { label: own.label, since: this.dirFailedSince ?? this.bootAt };
    const h = this.hosts.get(own.serverId);
    if (!h) {
      if (!this.offlineSince.has(own.serverId)) this.offlineSince.set(own.serverId, this.now());
      return { label: own.label, since: this.offlineSince.get(own.serverId)! };
    }
    if (!h.enabled || h.status !== "online") return { label: h.label, since: this.offlineSince.get(h.serverId) ?? this.bootAt };
    const lf = this.listFailed.get(h.serverId);
    return lf != null ? { label: h.label, since: lf } : null;
  }
  private noteOffline() {
    for (const id of this.owners.keys()) {
      const off = this.offlineOf(id);
      const mark = off ? `${off.label}\0${off.since}` : "";
      if ((this.offlineShown.get(id) ?? "") !== mark) { this.offlineShown.set(id, mark); this.changed(id); }
    }
  }
  /** Not worth calling: the agent's host is known to be offline (or unreadable). */
  private hostDown(agentId: string): boolean {
    const own = this.owners.get(agentId);
    if (!own) return false;
    if (this.dirState === "failed") return true;
    const h = this.hosts.get(own.serverId);
    return this.dirState === "ok" && (!h || !h.enabled || h.status !== "online");
  }

  private hostClient(serverId: string): Promise<PaseoApi> {
    if (this.stopped) return Promise.reject(new Error("the plugin is stopping"));
    if (!this.hasHosts()) return Promise.reject(new Error("this Paseo has no host links"));
    let p = this.clients.get(serverId);
    if (!p) {
      const made: Promise<PaseoApi> = this.api!.hosts.client(serverId);
      made.catch(() => { if (this.clients.get(serverId) === made) this.clients.delete(serverId); });
      this.clients.set(serverId, (p = made));
    }
    return p;
  }
  /** Forget a host's client (its link failed or closed): the next call makes a fresh one. The old one is released a little later, so calls in flight finish. */
  private dropClient(serverId: string, graceMs = 30_000) {
    const p = this.clients.get(serverId);
    if (!p) return;
    this.clients.delete(serverId);
    void p.then((c) => {
      const release = () => void c.dispose?.().catch(() => {});
      if (graceMs) setTimeout(release, graceMs).unref?.(); else release();
    }, () => {});
  }
  /** The handle for the agent's host: this daemon's, or the owning host's client. */
  private async apiFor(agentId: string): Promise<PaseoApi> {
    const own = this.owners.get(agentId);
    if (!own) { if (!this.api) throw new Error("no SDK handle yet"); return this.api; }
    return this.hostClient(own.serverId);
  }
  /**
   * Run a call on the agent's host; a failure there drops the host's client. A local agent's call is made at once, with no
   * extra await in front of it: callers that overlap a running refresh depend on that ordering.
   */
  private onHost<T>(agentId: string, fn: (api: PaseoApi) => Promise<T>): Promise<T> {
    if (!this.owners.has(agentId)) return this.api ? fn(this.api) : Promise.reject(new Error("no SDK handle yet"));
    return this.within("reading an agent", this.apiFor(agentId).then(fn)).catch((e) => { this.failedOn(agentId); throw e; });
  }
  private failedOn(agentId: string) { const own = this.owners.get(agentId); if (own) this.dropClient(own.serverId); }
  noteAgent(agentId: string, title?: string | null, workspaceId?: string | null, cwd?: string | null) {
    if (this.archived.has(agentId)) return;
    if (cwd) this.cwds.set(agentId, cwd);
    const l = this.liveFor(agentId);
    if (title !== undefined) l.title = title;
    if (workspaceId) l.workspaceId = workspaceId;
    if (this.resolved(agentId).show) void this.refresh(agentId);
  }
  /** Archived agents leave the board; their last canvas is kept for 30 days where a consumer can still read it. */
  forget(agentId: string) {
    this.snapshot(agentId);
    this.archived.add(agentId);
    this.live.delete(agentId);
    this.confirmed.delete(agentId);
    this.offlineShown.delete(agentId);
    this.listed.delete(agentId);
    this.lastRead.delete(agentId);
    this.ours.delete(agentId);
    const queued = this.outbox.length;
    this.outbox = this.outbox.filter((m) => m.to !== agentId);
    const hadCanvas = this.authored.delete(agentId), wasRemote = this.owners.delete(agentId);
    if (hadCanvas || wasRemote || queued !== this.outbox.length) this.persist();
  }

  /** Pull the timeline tail and the run state for one agent. */
  async refresh(agentId: string) {
    if (!this.api || this.busy.has(agentId)) return;
    // Nothing is read for an agent that has no canvas, no override and no auto canvas: on a daemon where the
    // canvas is off for most agents this keeps the plugin silent.
    if (!this.resolved(agentId).show) return;
    if (this.hostDown(agentId)) return;
    const f = this.fails.get(agentId);
    if (f && this.now() < f.retryAt) return;
    const own = this.owners.get(agentId);
    if (own && !this.mayRead(agentId)) return;
    this.busy.add(agentId);
    try {
      if (own) {
        // the listing may be a sweep old, and a crew closed since then must not be loaded again
        const row = await this.fetchCrew(own.serverId, agentId);
        if (this.archived.has(agentId)) return;
        if (!row || row.archivedAt) { this.forget(agentId); return; }
        this.observeCrew(agentId, this.veilDeep(agentId, row), false);
        if (!this.mayRead(agentId)) return;
      }
      const got = await this.onHost(agentId, (api) => api.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 200, projection: "projected" }));
      if (this.archived.has(agentId)) return; // archived while the call was out: it must not come back
      const remote = this.owners.has(agentId);
      if (remote && got.agent?.archivedAt) { this.forget(agentId); return; }
      const page = this.veilDeep(agentId, got);
      if (remote && page.agent) this.observeCrew(agentId, page.agent, page.entries.length > 0);
      const l = this.liveFor(agentId);
      const items = [...page.entries].sort((a, b) => a.seqStart - b.seqStart).map((e) => e.item);
      if (page.agent) {
        l.title = page.agent.title ?? l.title;
        if (isRunState(page.agent.status)) l.runState = page.agent.status;
        l.lastActivityAt = Date.parse(page.agent.updatedAt ?? "") || l.lastActivityAt;
      }
      for (const it of items) if (it.type === "tool_call" && !/canvas_(set|patch|get)/.test(it.name)) l.callIds.add(it.callId);
      l.seq = page.window?.maxSeq ?? l.seq;
      this.trackCalls(l, items);
      l.items = toAutoItems(items);
      const running = [...l.items].reverse().find((i) => i.kind === "tool" && i.status === "running");
      l.currentTool = running?.kind === "tool" ? running.label : null;
      const read = remote ? this.listed.get(agentId) : undefined;
      if (read) {
        this.lastRead.set(agentId, { ...read });
        // kept for after a restart; a running crew is read again anyway
        if (read.status !== "running" && read.status !== "initializing") this.persist();
      }
      this.fails.delete(agentId);
      this.changed(agentId);
      this.maybeNudge(agentId);
    } catch (e) {
      const n = (this.fails.get(agentId)?.n ?? 0) + 1;
      // 3 s (an agent still being created), then 30 s, 1 min, 2 min ... capped at 15 min; only the first failure is logged
      this.fails.set(agentId, { n, retryAt: this.now() + (n === 1 ? 3_000 : Math.min(30_000 * 2 ** (n - 2), 15 * 60_000)) });
      if (n === 1) this.log(`refresh ${agentId} failed (retrying with backoff, not logged again): ${(e as Error).message}`);
    } finally { this.busy.delete(agentId); }
  }

  /**
   * The stale reminder (label canvas.nudge=on). One short steer when the canvas has fallen behind a running agent, at most
   * NUDGE.max per run and NUDGE.spacingMs apart. Never while: a tool call is running (a long build cannot answer, and the
   * steer would only queue), a permission prompt is open (a steer DENIES it), a question is open, or the canvas says done.
   */
  maybeNudge(agentId: string) {
    if (!this.nudgeOn.has(agentId)) return;
    const cur = this.authored.get(agentId);
    const l = this.live.get(agentId);
    if (!cur || !l || l.runState !== "running" || l.activity) return;
    const sum = summarize(cur.source);
    if (sum.claimsDone || sum.openAsks > 0 || this.permissionPending(agentId)) return;
    const now = this.now();
    const calls = Math.max(0, l.callIds.size - cur.callsAtUpdate);
    const verdict = checkHonesty(cur.source, { runState: l.runState, canvasUpdatedAt: cur.updatedAt, toolCallsSinceUpdate: calls, now, runningCall: null });
    if (!verdict.flags.some((f) => f.code === "stale")) return;
    const st = this.nudged.get(agentId) ?? { count: 0, lastAt: null };
    if (st.count >= NUDGE.max || (st.lastAt != null && now - st.lastAt < NUDGE.spacingMs)) return;
    // a crew on another host writes over the tailnet with its key; with no tailnet URL there is nothing useful to remind it of
    const far = this.owners.has(agentId) ? this.remoteEndpoint(agentId) : null;
    if (this.owners.has(agentId) && !far) return;
    this.nudged.set(agentId, { count: st.count + 1, lastAt: now });
    const url = far?.url ?? `${this.o.localBase}/api/canvas/${agentId}`;
    const curl = far ? remoteCurl(far.key) : "curl -s";
    const down = far ? " If curl cannot connect, the canvas server's machine is down: carry on and retry later." : "";
    const mins = Math.max(1, Math.round((now - cur.updatedAt) / 60_000));
    const text = `Canvas reminder (${st.count + 1} of ${NUDGE.max}): your canvas has not changed for ${calls} tool calls and ${mins} min. Rewrite the sections that are out of date, don't append: patch the Bluf and the active step now (${curl} -X POST ${url}/patch -H 'content-type: application/json' -d '[{"id":"<id>","text":"…"}]'), then carry on.${down} This is the plugin, not the captain.`;
    this.changed(agentId);
    // never queued: a failed reminder gives its slot back, so the next refresh (once the host is back) sends a fresh one
    void this.send(agentId, text, { queue: false, auto: true }).catch((e) => {
      // one that may still arrive keeps its slot
      if (!(e instanceof MaybeSent)) this.nudged.set(agentId, { count: st.count, lastAt: st.lastAt });
      this.log(`reminder to ${agentId} failed: ${(e as Error).message}`);
    });
  }

  /**
   * The Now row's data. Timeline items carry no timestamps, so the hub stamps the first time it sees a call running
   * (startedAt, good to about the poll interval) and the first time it sees one finished (endedAt). Calls already finished
   * when an agent is first read are stamped with the agent's last activity, not "now".
   */
  private trackCalls(l: Live, items: readonly Item[]) {
    // Claude's own task notifications are not actions the agent took
    const calls = items.filter((i): i is Extract<Item, { type: "tool_call" }> => i.type === "tool_call" && !/^task_?notification$/i.test(i.name.replace(/\s+/g, "_")));
    const first = !l.loaded;
    l.loaded = true;
    const t = this.now();
    this.trackBackground(l, items, first, t);
    for (const c of calls) {
      if (c.status === "running") { if (!l.seenRunning.has(c.callId)) l.seenRunning.set(c.callId, t); }
      else if (!l.seenDone.has(c.callId)) l.seenDone.set(c.callId, first ? l.lastActivityAt : t);
    }
    const running = [...calls].reverse().find((c) => c.status === "running");
    l.activity = running ? { ...rawCall(running), startedAt: l.seenRunning.get(running.callId) ?? t } : null;
    l.recent = [...calls]
      .filter((c) => c.status !== "running")
      .reverse()
      .map((c) => ({ c, raw: rawCall(c) }))
      .filter(({ raw }) => !classifyActivity(raw).bookkeeping)
      .slice(0, 3)
      .map(({ c, raw }) => ({ kind: raw.kind, label: classifyActivity(raw).past, ok: c.status === "completed" && (raw.exitCode == null || raw.exitCode === 0), exitCode: raw.exitCode ?? null, endedAt: l.seenDone.get(c.callId) ?? t }));
    // bounded: forget calls that fell out of the 200-item window
    if (l.seenRunning.size > 400) for (const k of [...l.seenRunning.keys()].slice(0, 200)) l.seenRunning.delete(k);
    if (l.seenDone.size > 400) for (const k of [...l.seenDone.keys()].slice(0, 200)) l.seenDone.delete(k);
  }

  /**
   * Background jobs, for Claude Code agents. A job opens on the launching call's result text, closes on the task
   * notification whose toolUseId is that call's id, and a Monitor event is a notification with no status. Timeline items carry no
   * time, so start and end are first-seen stamps (a job already running when the agent is first read is marked approximate).
   * A notification whose start was not recognised still shows, as a finished job, so a wording change never hides one.
   */
  private trackBackground(l: Live, items: readonly Item[], first: boolean, t: number) {
    const ended = first ? l.lastActivityAt : t;
    const calls = items.filter((i): i is ToolCall => i.type === "tool_call");
    for (const c of calls) {
      if (isTaskNotification(c)) continue;
      if (l.bgChecked.has(c.callId) || c.status === "running") continue;
      l.bgChecked.add(c.callId);
      const start = parseJobStart(c);
      if (start) l.bg.set(c.callId, { ...start, state: "running", startedAt: t, ...(first ? { approx: true } : {}) });
    }
    for (const c of calls) {
      if (!isTaskNotification(c) || l.bgNotes.has(c.callId)) continue;
      l.bgNotes.add(c.callId);
      const n = parseNotification(c);
      const key = (n.toolUseId && l.bg.has(n.toolUseId) ? n.toolUseId : null) ?? [...l.bg].find(([, j]) => n.taskId && j.id === n.taskId)?.[0] ?? null;
      let job = key ? l.bg.get(key) : undefined;
      if (!job) {
        // a finish (or event) without a recognised start: keep it as a job whose start we did not see
        const isMon = /^Monitor event/i.test(n.summary);
        job = { id: n.taskId ?? c.callId, kind: isMon ? "monitor" : "shell", command: isMon ? "" : /Background command "([\s\S]*?)" (?:completed|failed|was stopped|has been)/.exec(n.summary)?.[1]?.slice(0, MAX_COMMAND) ?? "", description: isMon ? /Monitor event: "([\s\S]*?)"/.exec(n.summary)?.[1] : undefined, state: "running", startedAt: t, approx: true, unrecognised: true };
        l.bg.set(n.toolUseId ?? `note:${c.callId}`, job);
      }
      if (job.state !== "running") continue;
      const status = n.status;
      const expiry = job.kind === "monitor" && !status && !/^Monitor event/i.test(n.summary) && /\b(expired|ended|timed out|stopped)\b/i.test(n.summary);
      if (job.kind === "monitor" && !status && !expiry) {
        job.events = (job.events ?? 0) + 1;
        job.lastEvent = oneLine(n.event ?? n.summary, 160);
        continue;
      }
      const code = parseExitCode(n.summary);
      const state: BgJob["state"] = status === "failed" || status === "error" ? "failed" : status && /^(killed|stopped|cancel+ed)$/.test(status) ? "killed" : code != null && code !== 0 ? "failed" : "done";
      job.state = state;
      job.endedAt = ended;
      if (code != null) job.exitCode = code;
    }
    if (l.runState === "error" || l.runState === "closed") for (const j of l.bg.values()) if (j.state === "running") { j.state = "lost"; j.endedAt = t; }
    // bounded
    if (l.bg.size > 60) for (const [k, j] of [...l.bg]) if (j.state !== "running" && l.bg.size > 40) l.bg.delete(k);
    if (l.bgChecked.size > 600) for (const k of [...l.bgChecked].slice(0, 300)) l.bgChecked.delete(k);
    if (l.bgNotes.size > 600) for (const k of [...l.bgNotes].slice(0, 300)) l.bgNotes.delete(k);
  }

  private async tick() {
    for (const [id, l] of this.live) {
      // Running agents every tick; a recently-active or errored one a few more times so the final state lands.
      if (!this.resolved(id).show) continue;
      if (!(l.runState === "running" || l.runState === "initializing" || this.now() - l.lastActivityAt < 15_000 || [...l.bg.values()].some((j) => j.state === "running"))) continue; // an idle agent waiting on a job is the one that must be watched
      // another host's crew is not waited for: a slow link must not stall the local agents
      if (this.owners.has(id)) void this.refresh(id); else await this.refresh(id);
    }
  }

  // ---------- the final canvas of an archived agent ----------

  private archiveDir(): string | null { return this.o.stateFile ? join(dirname(this.o.stateFile), "archive") : null; }
  private snapshot(agentId: string) {
    const dir = this.archiveDir();
    const v = dir && /^[\w-]+$/.test(agentId) ? this.view(agentId) : null;
    if (!dir || !v) return;
    try {
      mkdirSync(dir, { recursive: true });
      const tmp = join(dir, `${agentId}.json.tmp`);
      writeFileSync(tmp, JSON.stringify({ archivedAt: this.now(), rev: this.revs.get(agentId) ?? 0, host: this.owners.get(agentId), view: { ...v, runState: "closed", activity: null, currentTool: null, hostOffline: undefined } }));
      renameSync(tmp, join(dir, `${agentId}.json`));
    } catch (e) { this.log(`snapshot of ${agentId} failed: ${(e as Error).message}`); }
    this.pruneArchive();
  }
  /** Snapshots older than 30 days are deleted. */
  pruneArchive(maxAgeMs = 30 * 24 * 3600_000) {
    const dir = this.archiveDir();
    if (!dir) return;
    try {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (this.now() - statSync(p).mtimeMs > maxAgeMs) unlinkSync(p);
      }
    } catch { /* no archive yet */ }
  }
  /** The last canvas of an archived agent, or null. */
  archivedView(agentId: string): { view: CanvasView; rev: number; archivedAt: number; host?: HostRef } | null {
    const dir = this.archiveDir();
    if (!dir || !/^[\w-]+$/.test(agentId)) return null;
    try { const s = JSON.parse(readFileSync(join(dir, `${agentId}.json`), "utf8")); return { view: s.view, rev: s.rev ?? 0, archivedAt: s.archivedAt, ...(s.host ? { host: s.host } : {}) }; } catch { return null; }
  }

  // ---------- what a consumer (the first mate's deck) pulls ----------

  /** One agent as a card header: verdict, BLUF, steps, open questions. A live agent, or else its archived snapshot. */
  summary(agentId: string, now: number = this.now()): FmSummary | null {
    const live = this.view(agentId);
    const arch = live ? null : this.archivedView(agentId);
    const v = live ?? arch?.view ?? null;
    if (!v) return null;
    const sp = statusPlan(v, now);
    let bluf = "", done = 0, total = 0, current: string | null = null;
    const openAsks: FmSummary["openAsks"] = [];
    walk(v.tree, (n) => {
      if (n.tag === "Bluf" && !bluf) bluf = n.text;
      if (n.tag === "Step") { total++; if (n.attrs.state === "done") done++; if (n.attrs.state === "active" && current === null) current = n.text; }
      if (n.tag === "Ask" && !n.attrs.answer) openAsks.push({ id: n.id, question: String(n.attrs.question), options: n.children.map((o) => ({ value: String(o.attrs.value), label: o.text || String(o.attrs.value) })), blocking: n.attrs.blocking === true, ...(n.attrs.pending ? { pending: String(n.attrs.pending) } : {}) });
    });
    return {
      agentId, rev: live ? this.revs.get(agentId) ?? 0 : arch!.rev, archived: !live, title: v.title,
      verdict: { label: sp.label, flags: sp.flags.map((f) => ({ signal: f.signal, text: f.text })), needsYou: sp.label === "Needs you" },
      bluf, recap: recapOf(v.tree), steps: { done, total, current }, openAsks, updatedAt: v.updatedAt, runState: v.runState, activity: v.activity, url: v.url, agentUrl: v.agentUrl, auto: v.auto,
      longStep: sp.facts.some((f) => f.text.startsWith("in a long step")),
      nudges: { count: this.nudged.get(agentId)?.count ?? 0, lastAt: this.nudged.get(agentId)?.lastAt ?? null },
      lastRejection: this.rejected.get(agentId) ?? null,
      ...(() => { const host = this.owners.get(agentId) ?? arch?.host; return host ? { host: { ...host } } : {}; })(),
      ...(() => { const off = this.offlineOf(agentId); return off ? { hostOffline: off } : {}; })(),
    };
  }

  // ---------- the view ----------

  agents(): string[] {
    return [...new Set([...this.live.keys(), ...this.authored.keys()])].filter((id) => !this.hidden(id));
  }

  view(agentId: string): CanvasView | null {
    const live = this.live.get(agentId);
    const a = this.authored.get(agentId);
    if ((!live && !a) || this.hidden(agentId)) return null;
    const res = this.resolved(agentId);
    if (!res.show || (!a && !res.auto)) return null;
    const l = live ?? this.liveFor(agentId);
    // the clients get hashes and sizes in place of drawing bodies (the row is capped at 64 KiB)
    const tree = a ? this.assets.wire(a.source, this.cwdOf(agentId)) : autoCanvas(l.title, l.items, l.runState === "running");
    return {
      agentId,
      workspaceId: l.workspaceId,
      title: a?.source.attrs.title ? String(a.source.attrs.title) : l.title ?? agentId.slice(0, 8),
      tree,
      auto: !a,
      updatedAt: a?.updatedAt ?? null,
      callsAtUpdate: a?.callsAtUpdate ?? 0,
      callsNow: l.callIds.size,
      runState: l.runState,
      currentTool: l.currentTool,
      activity: l.activity,
      recent: l.recent,
      background: [...l.bg.values()].map((j) => ({ ...j })),
      lastActivityAt: l.lastActivityAt,
      url: `${this.o.publicBase}/a/${agentId}`,
      agentUrl: this.o.agentLink?.(agentId, this.owners.get(agentId)?.serverId ?? null) ?? null,
      ...(() => { const off = this.offlineOf(agentId); return off ? { hostOffline: off } : {}; })(),
    };
  }

  // ---------- change tracking ----------

  /** Something changed: bump the revision the consumer API reports (clients poll the RPCs, nothing is written to the timeline). */
  private changed(agentId: string) {
    this.revs.set(agentId, (this.revs.get(agentId) ?? 0) + 1);
  }
}
