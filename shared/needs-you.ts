// The needs-you structure. For a crew dispatched with the label `canvas.strict=on`, a canvas that asks the human something
// (an open blocking Ask, or status waiting/blocked) must be readable in 30 seconds, always in this order:
//
//   Bluf -> issue -> impact -> context -> changes -> fix -> Ask, then closed Collapses only.
//
// Pure functions of the parsed tree, so the hub, the tests and any renderer agree. "By name" is what a machine can check:
// the section ids, their order, their length and the absence of code at the top level. Whether the prose is good it cannot judge.
import { walk, type Node } from "./canvas.ts";

/** The seven sections in order. `bluf` is the Bluf tag; `ask` is one or more Ask tags; the rest are top-level nodes with that id. */
export const SECTIONS = ["bluf", "issue", "impact", "context", "changes", "fix", "ask"] as const;
export type Section = (typeof SECTIONS)[number];
const PROSE = ["issue", "impact", "context", "changes", "fix"] as const;

/** Characters of visible text per section (figure bodies - Svg, Diagram, Chart, Diff - do not count). */
export const CAPS: Record<Exclude<Section, "ask">, number> = { bluf: 280, issue: 500, impact: 500, context: 800, changes: 1200, fix: 800 };
/** A note (not a refusal) once the canvas has more top-level blocks than this. */
export const MAX_TOP_LEVEL = 9;

export const CODE = "needs_you_structure";

/** The recap block: a top-level Markdown with this id, required on a strict crew's canvas when it asks the human or is done. */
export const RECAP_ID = "recap";
export const RECAP_CAP = 500;
const RECAP_ASKED = /you asked\b/i;
const RECAP_DID = /\bi did\b/i;
/** The recap's two halves as plain text, or null when the canvas has none (or it lacks a half). */
export function recapOf(root: Node): { asked: string; did: string } | null {
  const n = root.children.find((c) => c.id === RECAP_ID && c.tag === "Markdown");
  if (!n) return null;
  const m = /you asked:\s*([\s\S]*?)\s*\bi did:\s*([\s\S]*)/i.exec(n.text.replace(/\*\*|__/g, ""));
  const clean = (t: string) => t.replace(/\s+/g, " ").trim();
  return m && clean(m[1]) && clean(m[2]) ? { asked: clean(m[1]), did: clean(m[2]) } : null;
}
/** Does this canvas have to carry the recap? (Asking, or finished.) */
export function needsRecap(root: Node): boolean { return asksHuman(root) || root.attrs.status === "done"; }
/** Problems with the recap block of a canvas that needs one; empty when fine or not needed. */
export function recapProblems(root: Node): string[] {
  if (!needsRecap(root)) return [];
  const idx = root.children.findIndex((n) => n.id === RECAP_ID);
  const hint = `add <Markdown id="recap"> as a top-level block right after the Bluf: "**You asked:** <what the captain last asked, one or two lines>" then "**I did:** <what you did about it, one or two lines>" (max ${RECAP_CAP} characters)`;
  if (idx < 0) return [`the recap is missing: ${hint}`];
  const n = root.children[idx];
  const out: string[] = [];
  const text = visibleText(n);
  if (n.tag !== "Markdown" || !RECAP_ASKED.test(text) || !RECAP_DID.test(text)) out.push(`the recap must be a <Markdown id="recap"> with both "**You asked:**" and "**I did:**": ${hint}`);
  if (text.length > RECAP_CAP) out.push(`"recap" is ${text.length} characters, the cap is ${RECAP_CAP}: cut it`);
  const ask = root.children.findIndex((c) => c.tag === "Ask");
  if (ask >= 0 && idx > ask) out.push('"recap" must come before the Ask, right after the Bluf');
  return out;
}
export const ROOT_APPEND_CODE = "root_append";

/** What a refusal carries, as JSON on the HTTP reply. The deck keys on `code`. */
export type Rejection = {
  code: typeof CODE;
  /** Section names that are absent from the top level of the canvas. */
  missing: Section[];
  /** Present sections that sit before one that should come earlier. */
  outOfOrder: Section[];
  /** Top-level blocks that are not a section and not a closed fold after the Ask (by id). */
  extra: string[];
  tooLong: { section: Section; chars: number; max: number }[];
  /** Code, a diff or a file path in the open (outside a closed fold). */
  code_in_open: { section: Section | string; kind: "code fence" | "diff" | "file path" }[];
  problems: string[];
  template: string;
};

/** The skeleton a crew copies when it has to ask. */
export const TEMPLATE = `<Canvas title="…" status="waiting">
  <Bluf>one or two plain sentences: the outcome, then what you need from the captain (max ${CAPS.bluf} characters)</Bluf>
  <Markdown id="recap">**You asked:** the captain's latest request, in their terms (1-2 lines)

**I did:** what you did about it (1-2 lines; max ${RECAP_CAP} characters in all)</Markdown>
  <Markdown id="issue">what is wrong, in 2-4 lines (max ${CAPS.issue})</Markdown>
  <Markdown id="impact">who or what it affects and what it costs if left (max ${CAPS.impact})</Markdown>
  <Markdown id="context">the components involved and how they fit (max ${CAPS.context})</Markdown>
  <Markdown id="changes">changes by component, in behaviour, no code (max ${CAPS.changes})</Markdown>
  <Markdown id="fix">the fix plan, numbered steps (max ${CAPS.fix})</Markdown>
  <Ask id="q1" question="…" blocking><Option value="a">…</Option><Option value="b">…</Option></Ask>
  <Collapse title="Done so far"><Steps><Step id="s1" state="done">…</Step></Steps></Collapse>
</Canvas>`;

const FIGURES = new Set(["Svg", "Diagram", "Chart", "Diff", "Image"]);
const FENCE = /^\s*(```|~~~)/m;
const HUNK = /^(@@ -\d+(,\d+)? \+\d+(,\d+)? @@|diff --git |--- a\/|\+\+\+ b\/)/m;
// URLs are removed before the path check.
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const EXT = String.raw`[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,4}\b`;
// Only text that clearly is a path counts, so tech-stack prose ("TypeScript/Node.js", "read/write.Done") passes: a leading dot, slash or tilde; two or more folder parts; or anything in backticks.
const PATH_FORMS = [
  new RegExp(String.raw`(?:^|[\s(\`"'])(?:\.{1,2}\/|\/|~\/|\.[\w@-]+\/)(?:[\w.@-]+\/)*${EXT}`),
  new RegExp(String.raw`(?:^|[\s("'])(?:[\w.@-]+\/){2,}${EXT}`),
  new RegExp(String.raw`\`(?:[\w.@~-]*\/)+${EXT}\``),
];
const PATH = { test: (t: string): boolean => PATH_FORMS.some((r) => r.test(t)) };

/** The text a reader sees in a node, without figure bodies. */
function visibleText(n: Node): string {
  if (FIGURES.has(n.tag)) return "";
  return [n.text, ...n.children.map(visibleText)].filter(Boolean).join(" ");
}
/** Raw text for the code detector: Markdown keeps its line breaks. */
function rawText(n: Node): string {
  return [n.text, ...n.children.map(rawText)].filter(Boolean).join("\n");
}

function sectionOf(n: Node): Section | null {
  if (n.tag === "Bluf") return "bluf";
  if (n.tag === "Ask") return "ask";
  return (PROSE as readonly string[]).includes(n.id) ? (n.id as Section) : null;
}

/** Does this canvas ask the human something? (Only then does the gate apply.) */
export function asksHuman(root: Node): boolean {
  if (root.attrs.status === "waiting" || root.attrs.status === "blocked") return true;
  let open = false;
  walk(root, (n) => { if (n.tag === "Ask" && n.attrs.blocking && !n.attrs.answer) open = true; });
  return open;
}

/** Notes (never a refusal) about size: too many top-level blocks, or a section over its cap. */
export function sizeNotes(root: Node): string[] {
  const notes: string[] = [];
  if (root.children.length > MAX_TOP_LEVEL) notes.push(`the canvas has ${root.children.length} top-level blocks (aim for at most ${MAX_TOP_LEVEL}): rewrite sections in place and fold what is old into a closed "Done so far" Collapse`);
  for (const n of root.children) {
    const s = sectionOf(n);
    if (s && s !== "ask") {
      const chars = visibleText(n).length;
      if (chars > CAPS[s]) notes.push(`section "${s}" is ${chars} characters (cap ${CAPS[s]}): cut it`);
    }
  }
  return notes;
}

// A canvas is the whole deliverable: the captain does not open files. So a canvas that asks or is done may not point at a
// report file or any local file path in the open. Refused: the words report.md, and a path with a directory part and an
// extension (src/app.ts). Not refused: URLs, anything inside a closed Collapse, figure bodies (Svg, Diagram, Chart, Diff, Image).
const REPORT_FILE = /\breport\.md\b/i;
/** Visible text of the nodes a reader sees without tapping: closed Collapses and figures are skipped. */
function openText(n: Node): string {
  if (FIGURES.has(n.tag) || (n.tag === "Collapse" && !n.attrs.open)) return "";
  return [n.text, ...n.children.map(openText)].filter(Boolean).join("\n");
}
/** Problems with pointers to files in the open of a canvas that asks the human or is done; empty otherwise. */
export function pointerProblems(root: Node): string[] {
  if (!needsRecap(root)) return [];
  const text = openText(root).replace(URL_RE, " ");
  const out: string[] = [];
  if (REPORT_FILE.test(text)) out.push("the canvas names report.md: the canvas is the report, so write the findings, evidence, recommendation and what you did not verify on the canvas itself (long evidence in closed Collapse blocks)");
  else if (PATH.test(text)) out.push("the canvas names a local file path in the open: the captain will not open files, so describe it in words, or put the evidence in a closed Collapse");
  return out;
}

/** The gate for a crew whose canvas kind is free-form (no structure, no recap): only the no-pointer check, as a refusal. Null when fine. */
export function checkPointers(root: Node): Rejection | null {
  const problems = pointerProblems(root);
  return problems.length ? { code: CODE, missing: [], outOfOrder: [], extra: [], tooLong: [], code_in_open: [], problems, template: "" } : null;
}

/** The strict-crew gate: the needs-you structure (when asking), the recap and the no-pointer check (when asking or done). Null when fine. */
export function checkStrict(root: Node): Rejection | null {
  const rej = checkNeedsYou(root);
  const rp = [...recapProblems(root), ...pointerProblems(root)];
  if (!rp.length) return rej;
  if (rej) return { ...rej, problems: [...rej.problems, ...rp] };
  return { code: CODE, missing: [], outOfOrder: [], extra: [], tooLong: [], code_in_open: [], problems: rp, template: TEMPLATE };
}

/** Check a canvas that asks the human. Returns null when it is fine (or does not ask). */
export function checkNeedsYou(root: Node): Rejection | null {
  if (!asksHuman(root)) return null;
  const kids = root.children;
  const found = new Map<Section, number>(); // first position of each section at the top level
  const extra: string[] = [];
  const problems: string[] = [];
  let lastAsk = -1;
  kids.forEach((n, i) => {
    const s = sectionOf(n);
    if (s === "ask") { if (!found.has("ask")) found.set("ask", i); lastAsk = i; }
    else if (s && !found.has(s)) found.set(s, i);
  });
  const missing = SECTIONS.filter((s) => !found.has(s));
  // a section id used somewhere deeper is the usual reason it is "missing"
  const nested: string[] = [];
  walk(root, (n) => { if ((PROSE as readonly string[]).includes(n.id) && !kids.includes(n)) nested.push(n.id); });
  for (const id of nested) if (missing.includes(id as Section)) problems.push(`"${id}" must be a top-level block of the canvas, not nested inside another block`);
  if (missing.includes("bluf")) problems.push("start with a <Bluf> as the first block");
  if (missing.includes("ask")) problems.push('add the <Ask id=… question=… blocking> with its <Option>s after "fix"');

  const outOfOrder: Section[] = [];
  let maxIdx = -1;
  const present = SECTIONS.filter((s) => found.has(s)).sort((a, b) => found.get(a)! - found.get(b)!);
  for (const s of present) {
    const idx = SECTIONS.indexOf(s);
    if (idx < maxIdx) outOfOrder.push(s); else maxIdx = idx;
  }
  if (outOfOrder.length) problems.push(`order must be ${SECTIONS.join(" → ")}; out of place: ${outOfOrder.join(", ")}`);

  kids.forEach((n, i) => {
    const s = sectionOf(n);
    const isFirstOfSection = s && found.get(s) === i;
    if (s === "ask") return;
    if (isFirstOfSection) return;
    if (n.id === RECAP_ID && i < (lastAsk < 0 ? kids.length : lastAsk)) return; // the recap sits between the Bluf and the Ask
    // after the last Ask only closed Collapses are allowed; anything else not a section is extra
    if (i > lastAsk && lastAsk >= 0 && n.tag === "Collapse" && !n.attrs.open) return;
    extra.push(n.id);
    if (i > lastAsk && lastAsk >= 0) problems.push(`after the Ask only closed <Collapse> blocks are allowed ("${n.id}" is a ${n.tag}${n.tag === "Collapse" ? " that is open" : ""})`);
    else problems.push(`"${n.id}" (${n.tag}) is not one of the sections: fold it into a closed Collapse after the Ask or delete it`);
  });

  const tooLong: Rejection["tooLong"] = [];
  const codeInOpen: Rejection["code_in_open"] = [];
  for (const s of present) {
    if (s === "ask") continue;
    const n = kids[found.get(s)!];
    const chars = visibleText(n).length;
    if (chars > CAPS[s]) { tooLong.push({ section: s, chars, max: CAPS[s] }); problems.push(`"${s}" is ${chars} characters, the cap is ${CAPS[s]}: cut it`); }
    const raw = rawText(n);
    const noUrls = raw.replace(URL_RE, " ");
    let hasDiff = false;
    walk(n, (m) => { if (m.tag === "Diff") hasDiff = true; });
    if (hasDiff || HUNK.test(raw)) codeInOpen.push({ section: s, kind: "diff" });
    else if (FENCE.test(raw)) codeInOpen.push({ section: s, kind: "code fence" });
    else if (PATH.test(noUrls)) codeInOpen.push({ section: s, kind: "file path" });
  }
  // blocks outside the sections (extras) are already refused; code in a closed Collapse is fine
  for (const c of codeInOpen) problems.push(`"${c.section}" has a ${c.kind}: describe the change in words, or put the evidence in a closed Collapse after the Ask`);

  if (!problems.length && !missing.length) return null;
  return { code: CODE, missing, outOfOrder, extra, tooLong, code_in_open: codeInOpen, problems, template: TEMPLATE };
}

/** The first line of a refusal. */
export const HEADLINE = "This canvas asks the captain something, so it must have this structure first (Bluf → issue → impact → context → changes → fix → Ask, then closed Collapses only).";

/** A top-level append, refused for a strict crew. */
export type RootAppendRejection = { code: typeof ROOT_APPEND_CODE; problems: string[]; sections: string[] };
export function rootAppendRejection(rootId: string, ops: readonly { parent?: string; append?: string }[]): RootAppendRejection | null {
  const bad = ops.map((op, i) => ({ op, i })).filter(({ op }) => typeof op.append === "string" && op.parent === rootId);
  if (!bad.length) return null;
  return {
    code: ROOT_APPEND_CODE,
    sections: [...PROSE],
    problems: bad.map(({ i }) => `op ${i + 1}: appending to the top level of the canvas is not allowed: rewrite a section in place ({id:"issue", text:"…"}), append inside a list, the Steps or the "Done so far" Collapse, or use canvas_set to restructure`),
  };
}
