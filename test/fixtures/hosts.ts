// A fake Paseo with host links, behaving as the 0.17.4 daemon and client do where the plugin depends on it:
// - agents.list pages (limit/cursor), leaves archived agents out, and shows background ones only with filter.includeBackground;
// - ref().refresh() of an unknown agent is null, not an error, and ref().current() of a fresh ref is null;
// - a message sent to an archived agent UNARCHIVES it;
// - a message sent without sourceAgentId is a person's: it denies the permission prompts the agent has open, and those it
//   opens before it reads the message. One sent with it is an agent's and denies none;
// - a message id already delivered is accepted again without delivering (the daemon's message receipts);
// - reading the timeline of an agent that is not loaded (listed closed) LOADS it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hub, type HubOptions } from "../../server/hub.ts";

export type A = { id: string; title: string; status: string; cwd: string; workspaceId: string; labels: Record<string, string>; archivedAt?: string | null; updatedAt?: string; createdAt?: string; background?: boolean; hidden?: boolean; pendingPermissions?: unknown[]; attentionReason?: string | null };
export type Sent = { to: string; text: string; messageId?: string; sourceAgentId?: string };

/** One fake daemon's agent API: the agents it holds, what was delivered to them, and switches to make calls fail. */
export function agentsApi(list: A[]) {
  const agents = new Map(list.map((a) => [a.id, a]));
  const receipts = new Set<string>();
  const st = {
    agents, sent: [] as Sent[], items: new Map<string, any[]>(), listCalls: [] as any[], unarchived: [] as string[],
    down: false, listFails: false, refetchFails: false, refreshFails: false, noBackground: false,
    /** Every timeline read, and those that loaded an unloaded (closed) agent. */
    reads: [] as string[], loadedByRead: [] as string[],
    /** When set, a lookup of one agent, or a listing, waits for it (a host that is asleep but still listed online). */
    holdRefresh: null as null | Promise<void>,
    holdList: null as null | Promise<void>,
    /** The message is delivered but the reply is lost. */
    loseReply: false,
    /** The daemon cannot tell whether an earlier attempt was delivered. */
    outcomeUnknown: false,
    sendFails: false,
    /** When set, sends wait for it (to overlap calls). */
    holdSend: null as null | Promise<void>,
    holdRefetch: null as null | Promise<void>,
  };
  const guard = () => { if (st.down) throw new Error("host link closed"); };
  const api: any = {
    agents: {
      list: async (options: any = {}) => {
        st.listCalls.push(options);
        if (st.holdList) await st.holdList;
        guard();
        if (st.listFails) throw new Error("list failed");
        const bg = !!options.filter?.includeBackground;
        if (bg && st.noBackground) throw new Error("Update the host to use background workspaces.");
        const all = [...agents.values()].filter((a) => !a.archivedAt && !a.hidden && (bg || !a.background));
        const limit = options.page?.limit ?? 200;
        const from = Number(options.page?.cursor ?? 0);
        const entries = all.slice(from, from + limit).map((agent) => ({ agent: { ...agent } }));
        const more = from + limit < all.length;
        return { entries, pageInfo: { nextCursor: more ? String(from + limit) : null, prevCursor: null, hasMore: more } };
      },
      ref: (id: string) => ({
        current: () => null,
        refresh: async () => { if (st.holdRefresh) await st.holdRefresh; guard(); if (st.refreshFails) throw new Error("refresh failed"); const a = agents.get(id); return a ? { agent: { ...a } } : null; },
        send: async (text: string, options?: { messageId?: string; sourceAgentId?: string }) => {
          if (st.holdSend) await st.holdSend;
          guard();
          if (st.sendFails) throw new Error("send failed");
          const a = agents.get(id);
          if (!a) throw new Error("Agent not found");
          if (st.outcomeUnknown) throw new Error("agent_request_outcome_unknown");
          if (options?.messageId && receipts.has(`${id}:${options.messageId}`)) return;
          if (a.archivedAt) { a.archivedAt = null; st.unarchived.push(id); }
          if (options?.messageId) receipts.add(`${id}:${options.messageId}`);
          st.sent.push({ to: id, text, messageId: options?.messageId, sourceAgentId: options?.sourceAgentId });
          if (st.loseReply) throw new Error("Timed out waiting for the reply");
        },
        timeline: {
          append: async () => ({}),
          refetch: async () => {
            st.reads.push(id);
            if (st.holdRefetch) await st.holdRefetch;
            guard();
            if (st.refetchFails) throw new Error("refetch failed");
            const a = agents.get(id);
            if (!a) throw new Error("Agent not found");
            if (a.status === "closed") { st.loadedByRead.push(id); a.status = "idle"; }
            return { agent: { ...a }, window: { maxSeq: 1 }, entries: (st.items.get(id) ?? []).map((item, i) => ({ item, seqStart: i })) };
          },
        },
      }),
    },
  };
  return { api, ...st, st };
}

/** An agent as a daemon lists it, with no sign of who started it. */
export const stranger = (id: string, labels: Record<string, string> = { canvas: "on" }, status = "idle", extra: Partial<A> = {}): A => ({ id, title: `T-${id}`, status, cwd: "/w", workspaceId: "ws", updatedAt: new Date().toISOString(), labels, ...extra });
/** An agent this daemon (srv_local) started, wherever it runs: on another host that is what makes it ours. */
export const agent = (id: string, labels: Record<string, string> = { canvas: "on" }, status = "idle", extra: Partial<A> = {}): A => stranger(id, { "paseo.parent-server-id": "srv_local", ...labels }, status, extra);
export type HostRow = { registrationId: string; serverId: string | null; label: string | null; enabled: boolean; status: string; targetDescription: string; lastOnlineAt: string | null; error: null; source: { id: string; key: string }; metadata: Record<string, string>; nextRetryAt: null };
export const LAST_ONLINE = "2026-11-27T10:00:00.000Z";
export const hostRow = (serverId: string, label: string, ip: string, status = "online", enabled = true): HostRow =>
  ({ registrationId: `reg-${serverId}`, serverId, label, enabled, status, targetDescription: `tcp://${ip}:6767`, lastOnlineAt: LAST_ONLINE, error: null, source: { id: "s", key: "k" }, metadata: {}, nextRetryAt: null });

/** A local daemon with host links: `hosts` is the directory, `remote[serverId]` each host's own agents. */
export function daemon(local: A[], hosts: HostRow[], remote: Record<string, A[]>) {
  const loc = agentsApi(local);
  const rem = Object.fromEntries(Object.entries(remote).map(([sid, list]) => [sid, agentsApi(list)]));
  const st = { hosts, listFails: false, dirCalls: 0, clientCalls: [] as string[], disposed: [] as string[] };
  loc.api.hosts = {
    list: async () => { st.dirCalls++; if (st.listFails) throw new Error("hosts.list failed"); return { self: { serverId: "srv_local", label: "linux" }, hosts: st.hosts.map((h) => ({ ...h })) }; },
    client: async (sid: string) => {
      st.clientCalls.push(sid);
      const r = rem[sid];
      const h = st.hosts.find((x) => x.serverId === sid);
      if (!r || !h || h.status !== "online") throw new Error(`host ${sid} is not connected`);
      return { ...r.api, dispose: async () => { st.disposed.push(sid); } };
    },
    observe: () => ({ subscriptionId: null, ready: new Promise(() => {}), subscribe: () => () => {}, release: async () => {} }),
  };
  return { local: loc, remote: rem, st };
}
export type Daemon = ReturnType<typeof daemon>;

export const MAC = "srv_mac";
export const MAC_IP = "100.64.1.20";
export const standard = () => daemon(
  [agent("L1")],
  [hostRow(MAC, "mac", MAC_IP), hostRow("srv_off", "old", "100.70.0.2", "offline"), hostRow("srv_dis", "dis", "100.70.0.3", "online", false)],
  { [MAC]: [agent("M1")], srv_off: [agent("O1")], srv_dis: [agent("D1")] },
);

export const hubs: Hub[] = [];
export function mk(extra: Partial<HubOptions> = {}) {
  const h = new Hub({ log: () => {}, stateFile: null, publicBase: "http://pub:1", localBase: "http://127.0.0.1:1", policy: () => ({ defaultOn: false, autoCanvas: true }), hostSweepMs: 0, ...extra });
  hubs.push(h);
  return h;
}
export async function up(d: Daemon, extra: Partial<HubOptions> = {}) {
  const h = mk(extra);
  h.capture({ paseo: d.local.api }, "test");
  await h.discovered();
  return h;
}
export const stopAll = () => { for (const h of hubs.splice(0)) h.stop(); };
export const dir = () => mkdtempSync(join(tmpdir(), "ac-remote-"));
export const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
/** Put the host offline (the directory says so and its calls fail), or back. */
export function setOnline(d: Daemon, sid: string, on: boolean) {
  d.st.hosts.find((h) => h.serverId === sid)!.status = on ? "online" : "offline";
  d.remote[sid].st.down = !on;
}
export const CANVAS = `<Canvas title="Crew" status="working"><Bluf id="b">Picking a database</Bluf><Ask id="db" question="Which database?"><Option value="pg">Postgres</Option><Option value="lite">SQLite</Option></Ask></Canvas>`;
export const TWO_ASKS = `<Canvas title="Crew" status="working"><Bluf id="b">Two picks</Bluf><Ask id="a1" question="First?"><Option value="y">Yes</Option></Ask><Ask id="a2" question="Second?"><Option value="y">Yes</Option></Ask></Canvas>`;
