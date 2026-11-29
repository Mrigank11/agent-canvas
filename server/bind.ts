// Where the canvas HTTP server listens. Default: loopback (agents and the first mate's deck) plus the tailnet address
// (browsers, phones), not every interface. AGENT_CANVAS_BIND overrides it with a comma-separated list ("0.0.0.0" for all).
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createHmac, randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";

type Ifaces = ReturnType<typeof networkInterfaces>;

/** Tailscale hands out 100.64.0.0/10. */
export const isTailnetIp = (a: string) => { const p = a.split(".").map(Number); return p.length === 4 && p[0] === 100 && p[1] >= 64 && p[1] <= 127; };

const tailnetIps = (ifaces: Ifaces) => [...new Set(Object.values(ifaces).flatMap((l) => l ?? []).filter((a) => a.family === "IPv4" && !a.internal && isTailnetIp(a.address)).map((a) => a.address))];

export function bindHosts(env: string | undefined, ifaces: Ifaces = networkInterfaces()): string[] {
  const set = env?.split(",").map((x) => x.trim()).filter(Boolean);
  if (set?.length) return set;
  return ["127.0.0.1", ...tailnetIps(ifaces)];
}

/** An address a crew can be told to write to: http(s) host, port and path, and nothing a shell command would mangle. */
const REMOTE_URL = /^https?:\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(:\d{1,5})?(\/[A-Za-z0-9._~\/-]*)?$/;
/**
 * The base URL crews on other hosts write to: the first usable override (env, then the setting), else the tailnet address
 * this server listens on. Null when there is neither.
 */
export function remoteBase(overrides: (string | undefined)[], bind: string[], port: number, ifaces: Ifaces = networkInterfaces()): string | null {
  for (const o of overrides) {
    const url = o?.trim();
    if (url && REMOTE_URL.test(url)) return url.replace(/\/+$/, "");
  }
  const ip = bind.find(isTailnetIp) ?? (bind.includes("0.0.0.0") || bind.includes("::") ? tailnetIps(ifaces)[0] : undefined);
  return ip ? `http://${ip}:${port}` : null;
}

/** The relay key: minted on first start, then read back. Owner-only (0600). */
export function relayKey(file: string): string {
  try { const k = readFileSync(file, "utf8").trim(); if (k.length >= 32) return k; } catch {}
  const k = randomBytes(32).toString("hex");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${k}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return k;
}

/**
 * The write key of one crew on another Paseo host (x-canvas-key): HMAC-SHA256 of its agent id under the relay key, hex.
 * It only opens that crew's own canvas. Deleting relay.key rotates every one of them.
 */
export const agentKey = (relayKey: string, agentId: string) => createHmac("sha256", relayKey).update(agentId).digest("hex");
