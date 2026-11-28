// The plain-HTTP instructions for an agent that has no canvas tools. Used by the plugin (sent to a label- or pill-enabled
// agent) and by `node server/brief-snippet.ts` (pasted into a brief, so the agent has it from its very first turn).
import { VOCAB_DOC, freeVocabDoc } from "./vocab-doc.ts";
import { isFreeKind } from "../shared/config.ts";

/** The curl a crew on another host runs: errors shown, a time limit, and its key. Every command it is sent starts with this. */
export const remoteCurl = (key: string) => `curl -sS -m 20 -H 'x-canvas-key: ${key}'`;

/**
 * `url` is the agent's endpoint, e.g. http://127.0.0.1:6790/api/canvas/<agentId> or .../$PASEO_AGENT_ID. With `key`, the
 * recipe for a crew on another host: `url` is the server's tailnet address and every command carries the crew's key.
 */
export function recipe(url: string, kind?: string, key?: string): string {
  const doc = isFreeKind(kind) ? freeVocabDoc() : VOCAB_DOC;
  const curl = key ? remoteCurl(key) : "curl -s";
  const far = key
    ? `
The canvas server runs on another machine, reached over the tailnet. The key in these commands is yours alone: do not share it or put it on your canvas. Use these exact commands and ignore any 127.0.0.1 canvas URL elsewhere in your instructions (it does not reach the canvas from your machine).
If curl cannot connect or times out, that machine is down or unreachable: carry on with your work and retry the write later, at your next step and again before you finish. If it answers "not accepted from here" although you copied the command exactly, the server has probably just restarted: retry the same way.
<Image> and Markdown images do not work from your machine (the server cannot read your files): draw with <Svg>, <Diagram> or <Chart>.
This message and later ones from agent-canvas may reach you with XML entities (quot, apos, lt, gt, amp): read them as the characters they stand for before you run or copy anything.`
    : "";
  return `You have a live canvas the human watches instead of your chat. This session has no canvas tool, so use plain HTTP with curl:
  set:   ${curl} -X POST ${url} --data-binary @canvas.tsx
  patch: ${curl} -X POST ${url}/patch -H 'content-type: application/json' -d '[{"id":"build","set":{"state":"done"}}]'
  read:  ${curl} ${url}
Errors come back as JSON; fix them and retry. If it says the canvas is off for this agent right after you started, wait a few seconds and retry.${far}

${doc}`;
}

/** The recipe with the agent's own id taken from its shell environment: no per-agent value to fill in, so it can sit in a brief. */
export function briefSnippet(port = 6790, kind?: string): string {
  return `${recipe(`http://127.0.0.1:${port}/api/canvas/$PASEO_AGENT_ID`, kind)}

On another machine than the canvas server (these 127.0.0.1 commands cannot connect)? Then the plugin sends you your own commands in a message: use those. Carry on with your work until it arrives.`;
}
