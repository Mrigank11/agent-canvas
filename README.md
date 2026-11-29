# agent-canvas

A standalone Paseo plugin: any agent shows its work as a live canvas instead of the chat transcript. The agent writes it in a whitelisted, TSX-like vocabulary (steps, progress, metrics, questions with buttons, diffs, charts, tables). It is parsed, never executed, and patched by element id. It draws natively in the agent's pane, in an Explorer side panel, in a Canvases screen, and as HTML in a browser. A Paseo-owned status line, which the agent cannot write into, flags canvases that say "done" while the agent is still running, stale canvases and errors.

Status: prototype, running on Paseo 0.12 (`requirements.paseo: >=0.12.0 <0.13.0`). Extracted from the paseo-firstmate repo with its history.

## Develop and test

```
npm install        # dev dependencies for typechecking and tests only; Paseo supplies the runtime modules
npm run typecheck
npm test           # node --test, no network, no daemon needed
```

## Install into a Paseo daemon

```
paseo plugin install /absolute/path/to/agent-canvas        # add --host <url> or --home <dir> to target a daemon
paseo plugin ls
```
Plugins are trusted code; read `OVERVIEW.md` for what it does and where it listens (port 6790, `AGENT_CANVAS_PORT`; set `AGENT_CANVAS_PUBLIC_URL` and `AGENT_CANVAS_APP_URL` to the host name clients should use, the default is `127.0.0.1`; or copy `agent-canvas.local.example.json` to the gitignored `agent-canvas.local.json` in the plugin dir to set both once; env vars win over the file).

## Demo

`demo/start.sh` starts six small demo agents against an isolated daemon (`CANVAS_DEMO_HOME`, default `~/.paseo-canvas-demo`; it refuses to run against `~/.paseo`). See `DEMO.md`.

## Layout

- `shared/` vocabulary, parser, validator, patching, honesty checks, render plan, UI tokens and rules (pure, tested)
- `server/` hub (state and Paseo facts), MCP and HTTP server, HTML renderer
- `client/` React Native renderer, screens, side panel, pill, settings
- `skill/agent-canvas/` the agent-facing skill; `demo/` demo agents; `test/` unit tests

## Content blocks (vocabulary v3)

Standard formats for content, custom tags for state. `<Markdown>` takes CommonMark + GFM (headings, lists, task lists, tables, fenced code, links, `> [!WARNING]` alerts) written as-is; the body is parsed server-side by `shared/markdown.ts`, our own dependency-free parser (the plugin has no runtime `node_modules`), into a tree that both renderers draw (`mdBlock` in `server/html.ts`, `MdBlockView` in `client/blocks.tsx`). Raw HTML is shown as text and links keep only `http(s):`/`mailto:`. Body limit 8,000 chars. `Table`/`Row`, `Note`, `Link` and `Code` are retired: they still parse for one release, are validated as before, then become a `Markdown` node with the same id (`convertRetired` in `shared/canvas.ts`), so patches and round-trips only ever see the new vocabulary. Tests: `test/markdown.test.ts`, `test/parity.test.ts`.

### Layout: `<Grid>` and `<Collapse>`

`<Grid cols={1..3}>` lays any blocks side by side; `<Collapse title [open]>` folds them away (closed unless `open`). `<Diff>` is a fold too: its header is one line (`src/app.ts · +5 −2`, or `3 files · +40 −12`) until tapped. Every fold is keyed (`data-k`), so one opened in the browser stays open across live updates. Both hold any block (including each other) and count toward the nesting limit, now 5. The plan (`grid`, `collapse` in `shared/plan.ts`) nests; the browser draws CSS grid and `<details>`, native draws flex rows and a pressable section. Below `GRID_COMPACT_BELOW` (560 px, `shared/ui-spec.ts`) both draw one column: the browser by media query, native by `gridColumns`. An unanswered `<Ask>` inside a Collapse forces it open, and surfaces that show only some kinds (timeline, popover, pill) see through layout to the Steps and Ask inside. Tests: `test/layout.test.ts`.

### Pictures: `<Svg>`, `<Image>` and Markdown images

- **`<Svg alt>`** takes agent-written SVG. It is *rebuilt*, not stripped (`shared/svg.ts`): a strict XML parse (no DTD or custom entities, so entity expansion is refused), then only `svg g rect circle ellipse line polyline polygon path text tspan defs marker linearGradient radialGradient stop clipPath` with presentation attributes are re-emitted, ids namespaced per drawing. `script`, `foreignObject`, `style`, `use`, `image`, `a`, `on*`, `style=`, any `href` that is not a local `#id` on a gradient, any `url()` that is not `url(#id)`, and the `xlink` namespace are gone. `viewBox` is required; max 48,000 chars and 2,000 elements. Corpus: `test/svg.test.ts`.
- **`<Image src alt>`** and Markdown `![alt](path)` show a file from the agent's own workspace (`server/render/images.ts`): `realpath` must stay inside the agent's cwd (symlinks out are refused), type by magic bytes (png, jpeg, webp, gif; SVG is refused here), at most 3 MB and 4096 px a side, never a URL (so the daemon cannot be made to fetch from the tailnet). The checked bytes are the ones cached and served. Max 8 pictures per canvas; total source limit is now 96,000 chars.
- **Pipeline** (`server/render/assets.ts`): a `RichRenderer` per format validates synchronously at `canvas_set`/`canvas_patch` (a bad picture fails the call, nothing changes), makes a content-addressed artefact (`sha256`), and later gives the browser safe markup (`inline`) or the phone a PNG (`raster`, light or dark, at the asked width). PNGs and image copies are cached on disk under `<paseo home>/agent-canvas/cache/` (pruned after a week). S3/S4 (DOT, Vega-Lite) are two more renderers that end in SVG and reuse `inline` and `rasterize`.
- **What reaches the clients:** the RPCs carry a *wire* tree (`Assets.wire`): drawings and images hold a hash and a size instead of their body (a canvas with two 45 KB drawings serialises to about 1 KB). The browser inlines the rebuilt SVG and loads raster images from `/asset/<hash>`; native asks the plugin RPC `canvas.asset({hash, theme, width})`, which returns a PNG (or the small original) as base64 for a data URI, so it works over the Paseo connection on a phone.
- **`<Diagram lang="dot">` and `<Chart lang="vega-lite">`** (S3/S4) are two more renderers on the same pipeline; both end in a rebuilt SVG kept under a content hash (memory, plus `<cache>/svg/` on disk so a restarted daemon can still draw a saved canvas), so the browser inlines it, native fetches PNGs through `canvas.asset`, and the plan reads them as the same `svg` block. Because layout is async and `canvas_set`/`canvas_patch` must stay atomic, the MCP tools first `await Hub.prepare` (`Assets.prepare` renders every new body), then run the synchronous `set`/`patch`, whose `check` only looks the artefact up.
  - **DOT** (`shared/dot.ts`, `server/render/dot.ts`): body max 8,000 chars and 300 nodes. A tokenizer (so a label that merely says `URL=` is left alone) removes `URL href tooltip target image shapefile fontpath imagepath stylesheet class id` and HTML-label `<IMG>`, maps `color=ok|run|warn|err|idle` to the signal hues, and injects theme defaults first so the agent can override them (rounded boxes, Helvetica 11, ink = a placeholder swapped for `currentColor`, so one SVG serves light and dark). Graphviz 16 compiled to wasm (`@hpcc-js/wasm-graphviz`) runs in a `worker_thread` started from a `data:` URL, with a 3 s hard timeout (the worker is terminated and replaced, one layout at a time, idle worker dropped after 30 s). Errors such as `syntax error in line 1 near '}'` go back to the agent. The output passes the rebuilding sanitiser with the larger renderer-output limits (`RENDERED_LIMITS`).
  - **Vega-Lite** (`shared/vegaspec.ts`, `server/render/vega.ts`): JSON spec max 16,000 chars, inline `data.values` only (max 5,000 rows); `url`, `href`, `usermeta`, `sequence`, `loader`, mark `image`, URL-looking strings, unknown top-level properties and sizes over 2,000 are refused. `vega-lite` compiles, Vega runs with the AST interpreter (`vega-interpreter`: no `Function`/`eval` on agent expressions) and `toSVG()` draws it with no DOM or canvas (text widths are Vega's estimates). A theme config makes axes, labels and titles `currentColor` with a transparent background. Full JSON-schema validation (ajv) was tried and dropped: compiling the vega-lite schema took 1.8 s and 150 MB, so the structural checks above plus vega-lite's own compile errors are used.
  - The old `<Chart kind data>` converts to a Vega-Lite spec at parse time (`legacyChartSpec`), so charts are PNGs on native now (bars before). Sequence diagrams are hand-written `<Svg>`.
  - Vendored by `scripts/vendor-render.mjs` (`server/vendor/graphviz-worker.ts`, `vega-bundle.ts`, gzipped base64; licences Apache-2.0/EPL-1.0 for Graphviz, BSD-3 for vega). The server bundle grows from about 2 MB to about 4 MB. Measured in a clean directory with no `node_modules` (esbuild bundle, Node 26): a first DOT layout plus a Vega render plus two PNGs peaked at 176 MB RSS for the whole process (about 45 MB of that is Node itself; Graphviz worker ~50 MB, freed after 30 s idle); DOT layout 150 ms warm, Vega 50 ms. Tests: `test/diagrams.test.ts`.
- **Web and desktop clients draw the real SVG.** `canvas.asset` takes an optional `format: "svg"`; the client sends it only for drawings (`<Svg>`, and later Diagram/Chart output) when `Platform.OS === "web"` (browser UI and Electron). It gets the sanitiser's rebuilt SVG (plus the theme ink on the root) and shows it as an image from a data URI. Chosen over inline DOM SVG and a sandboxed iframe because an image document cannot run script, load subresources or reach the host page, which makes the sanitiser a second line of defence rather than the only one. Phones, and every raster (`<Image>`, Markdown images), keep the PNG path. `shared/asset-format.ts` holds the platform rule.
- **No runtime dependencies, no native addon.** Paseo bundles `index.server.ts` with esbuild and runs it with no `node_modules` next to it; esbuild cannot load a `.node` file, so `@resvg/resvg-js` is out. `@resvg/resvg-wasm` is pure JS plus wasm and is *vendored*: `scripts/vendor-resvg.mjs` writes `server/vendor/` (the JS glue, the wasm gzipped as base64, and Liberation Sans Regular and Bold for text, since wasm has no system fonts). The server bundle is about 2 MB; resvg is initialised on first use. Licences: resvg MPL-2.0, Liberation Sans OFL.
- **Native `Image` is read off the host `react-native` module at render time** (`client/blocks.tsx`): Paseo documents only View, Text, Pressable, ScrollView and TextInput for plugin screens, and the host passes its whole `react-native` module through, so `Image` is expected but not promised. If it is missing, the alt text and an "Open in the browser view" link are shown instead of a crash. The native component has not been run on a device or in a renderer (none is available in this repo's test setup); `test/parity.test.ts` checks it reads the same plan fields as the HTML.
- Tests: `test/svg.test.ts`, `test/assets.test.ts` (fixtures in `test/fixtures/`), `test/parity.test.ts`.

## Background jobs

A Claude Code agent that starts a background command or a Monitor and goes idle is waiting, not stuck. The status line shows one **Background** row per job under the Now row (spinner and timer while it runs, a check and the exit code for 10 minutes after, one red-tinted row for a failure), a compact chip ("2 in background") in the Canvases list and the pill popover, and a **Waiting** verdict (pill "Waiting · 2") for an idle agent with a running job. A canvas that says done while a job runs, or that has not caught up with a failed job, is **Disputed**; jobs left running when the agent errors or closes are **lost**.

What the plugin can see (Paseo 0.12, Claude Code only): the start from Claude's result text (`running in background with ID: …`, `Monitor started (task …`), pinned in `shared/ui-spec.ts` with fixture tests; the finish from Paseo's `task_notification` items (`metadata.toolUseId` joins it to the launch, `metadata.status` decides done, failed or killed, the exit code is parsed from the summary text); times are the hub's first-seen stamps, so a job already running when the plugin first reads an agent shows "≥ 3m". A finish whose start was not recognised still appears, as a finished job. Codex and OpenCode agents show nothing. No output tails: that needs the daemon's disk, outside the Paseo API. Rules: `shared/honesty.ts`; rows and chip: `backgroundPlan` in `shared/plan.ts`; tests: `test/background.test.ts`.

## Relay, consumer API and write hardening

**Relay mode.** An agent with the label `canvas.relay=<agentId>` (and optionally `fm.task=<name>`) does not receive a captain's pick directly. A pick on any surface (pane card, pill, panel, browser) is recorded on the Ask as `pending` ("Sent to the first mate: Postgres", no buttons) and sent to the relay agent as `## Canvas answer · <fm.task or agentId> · ask <id>: <value> (<label>)` plus an `agent … · question …` line. A second pick while one is pending is refused. If the relay agent no longer exists, the pick goes to the agent as before. The relay agent delivers with `POST /api/fm/deliver` (`{agentId, askId, value}` or `{agentId, askId, decline: "<why>"}`, header `x-canvas-key`): the Ask is answered, or closed with the reason, and the agent is told.

**Consumer API** (this machine only: loopback or the host's own addresses; others get 403):

| Endpoint | Returns |
|---|---|
| `GET /api/fm/summary?agents=a,b` (no `agents`: all) | `{agents: [{agentId, rev, archived, title, verdict: {label, flags[], needsYou}, bluf, steps: {done, total, current}, openAsks: [{id, question, options[], blocking, pending?}], updatedAt, runState, activity, url, agentUrl, auto}], missing: [ids]}`. `rev` is bumped on every change to the agent's canvas (the label of a time-based verdict such as Stale can change without it). An archived agent's snapshot answers with `archived: true`. |
| `GET /api/fm/card/<agentId>[?archived=1]` | The canvas as an HTML fragment in embed mode inside `<div class="acv">`: no script, no buttons (open asks say "Answer on the card"), sections closed, images at absolute `AGENT_CANVAS_PUBLIC_URL` URLs. |
| `GET /api/fm/css[?theme=light\|dark]` | The stylesheet scoped under `.acv`; with `theme` the dark rules follow it instead of the OS setting. |
| `POST /api/fm/deliver` | See above. Loopback and `x-canvas-key` (401 missing, 403 wrong). |

**Final canvas.** When an agent is archived its last view is written to `<daemon home>/agent-canvas/archive/<agentId>.json` (instead of being dropped) and pruned after 30 days. It is what `summary` and `card?archived=1` read once the agent is gone.

**Write hardening.**
- `POST /api/canvas/<key>` and `/mcp/<key>` resolve `<key>` to a creation token or to an agent id Paseo knows (not archived); anything else is 404. They are accepted from this machine only, except a crew on another Paseo host writing its own canvas (see "Crews on other hosts").
- `POST /api/answer` needs the page token (`x-canvas-token`, a per-process secret the served pages carry, so a blind cross-site or script POST fails) or the relay key; 401 with neither, 403 with a wrong one. The read pages stay open on the tailnet.
- The relay key is minted on first start at `<daemon home>/agent-canvas/relay.key` (0600).
- Listening: `127.0.0.1` plus the tailnet address (the Tailscale CGNAT range) by default, not `0.0.0.0`. `AGENT_CANVAS_BIND` takes a comma-separated list (`0.0.0.0` for every interface, as before).

## Crews on other hosts

An agent of ours on another host registered with this daemon (`api.hosts`, Paseo 0.17.4) gets a canvas like a local one: the same labels, recipe, reminders, answers and relay (`canvas.relay` names a local agent). It writes over the tailnet with curl; there are no MCP tools for it, and `<Image>` and Markdown images are refused because the server cannot read its files. No hooks fire here for it, so a sweep (about every 20 s) lists each online host (every page, background workspaces included), reads run state and permission prompts, and takes an archived or deleted crew off the board with its final snapshot. A host that is offline, missing from the directory or failing to list removes nothing.

**Whose crew.** An agent on another host is ours only if its label `paseo.parent-server-id` is this daemon's server id (`hosts.list().self.serverId`), or its `canvas.relay` label names a live agent on this daemon (the firstmate-deck uses the same rule). Any other is ignored completely: not shown or summarised, never sent anything, its timeline never read, its keyed writes refused. The sweep looks again, so a relay label added later claims it. Once claimed it stays ours, also when the relay agent is archived. A failed local lookup decides nothing.

**Reading.** Reading a timeline loads an agent that is not loaded, so a remote crew's is read only while it is running, when it has changed since the last read, or, if never read, when it changed in the last 10 minutes; never while it is listed `closed`. What the card needs is saved with the plugin state, so a restart does not read it again.

**Slow hosts.** Every call to another host is given up after 6 s (a sleeping host can still be listed online). An answer then reports `queued`, and the message is retried under the same id. The host links appear with the first hook or app call after a plugin start; until then remote writes are refused.

**URL.** `AGENT_CANVAS_REMOTE_URL`, else the plugin setting "Canvas URL for other machines" (`remoteUrl`), else `http://<this machine's tailnet address>:<port>` when the server listens there. With none, no remote recipe or reminder is sent.

**Writes.** From another machine only `POST /api/canvas/<agentId>`, `POST /api/canvas/<agentId>/patch` and `GET /api/canvas/<agentId>` are accepted, and only when all of these hold: the header `x-canvas-key` is the hex HMAC-SHA256 of the agent id under `relay.key`; the TCP peer is the address of a registered, enabled, online host (forwarded headers are ignored); and that host has that agent. Anything else is one 403 that does not say which check failed. A reverse proxy in front of the server would make every peer look local, so do not add one. Deleting `relay.key` rotates every key; running crews are not sent the new one by themselves (nor a changed URL).

**Delivery.** Messages to a remote crew (recipe, answers, reminders) go over the host link. While the host is offline they wait in an outbox saved with the plugin state, in order and with a message id so a retry is not delivered twice; the answer call then returns `queued: true`. Queued messages and automatic ones are held while a permission prompt is open. The plugin's own messages (recipe, reminders) are sent as the agent `agent-canvas`, because Paseo treats a message with no sending agent as a person's and denies the permission prompts it meets, including one opened after it was sent; the crew may see such a message with XML entities, which the recipe tells it to read as characters. An answer is a person's, so it still replaces an open prompt, as on this machine. A reminder is never queued, and nothing is sent to an archived crew (that would unarchive it).

**Summary fields.** `/api/fm/summary` adds `host: {serverId, label}` to a remote agent (archived ones too) and `hostOffline: {label, since}` (`since` in ms) while its host cannot be reached.

## Needs-you gate and stale reminder (labels)

Both are opt-in per agent by label; an agent without them behaves as before.

**`canvas.strict=on`: the needs-you gate.** A write that would leave an open blocking `<Ask>` (or status `waiting`/`blocked`) is refused unless the top level is, in order: `<Bluf>`, `<Markdown>` blocks with the ids `issue`, `impact`, `context`, `changes`, `fix`, the `<Ask>`, then only closed `<Collapse>` blocks. Caps (characters of visible text): Bluf 280, issue 500, impact 500, context 800, changes 1200, fix 800. No code fence, diff or file path outside a closed fold. The same crews also cannot `append` to the top level of the canvas (`code: "root_append"`); every accepted write returns a note when the canvas has more than 9 top-level blocks or a section is over its cap. The same gate requires a top-level `<Markdown id="recap">` right after the Bluf, on any canvas that asks the human or has status `done`: `**You asked:** …` and `**I did:** …`, at most 500 characters in all (`code: "needs_you_structure"`, the problem starts "the recap is missing"); the firstmate-deck lifts it onto the card. A refusal changes nothing and is HTTP 422 with `{ok:false, message, code:"needs_you_structure", missing, outOfOrder, extra, tooLong, code_in_open, problems, template}` (MCP: the same text). The last refusal is kept per agent as `lastRejection` in `/api/fm/summary` (`{code, at, error, errors, message, missing, outOfOrder}`) and cleared by the next accepted write.

**`canvas.kind=issue|plan|research|explainer|review`: which crews the gate holds.** Only `issue`, and a crew with no `canvas.kind` label, keeps the `canvas.strict` gate above. Any other kind is a free-form canvas like a normal page: no required sections, no recap check, no top-level-append refusal, no size notes, content allowed above the Ask. The label is read like `canvas.strict`, so a running crew without it is unchanged.

**`canvas.nudge=on`: the stale reminder.** When a running agent's canvas is Stale, the plugin steers one short message into it ("rewrite the sections, don't append"), at most 3 per run and 10 minutes apart. It never sends while a tool call is running, a permission prompt is open (a steer denies a pending permission), a question is open, or the canvas says done. Independent of the label, an agent inside one tool call that has run a minute or more shows "in a long step" instead of Stale.

## Who gets a canvas (configuration)

Precedence: **per-agent override, then the global switch, then the default.** One resolver, `shared/config.ts` (`resolveCanvas`), unit-tested for every combination.

**Global switch** (Settings → Plugins → agent-canvas ⋯ → Agent canvas; stored at `<daemon home>/plugin-settings/agent-canvas/canvas.json`):

| Setting | Default | Meaning |
|---|---|---|
| `defaultOn` | off | Give every new agent the canvas tools (the MCP server is injected at creation). Off: only agents with the override get them. |
| `autoCanvas` | on | Show a canvas built from the agent's timeline for agents that write none and have no override. Its own toggle. |

Everything off means an agent with no override has no canvas of any kind: no tools, no pane card, not in the Canvases list or the browser view.

**Per-agent override** (beats the global switch both ways; values `on`/`true`/`1`/`yes`, `off`/`false`/`0`/`no`):

| How | When | What it gives |
|---|---|---|
| env `AGENT_CANVAS=on` (or `off`) | at creation: `paseo run --env AGENT_CANVAS=on`, SDK create with `env` | `on`: the real `canvas_set`/`canvas_patch` tools. `off`: no tools, no canvas, even if the global switch is on. |
| label `canvas=on` (or `off`) | at creation, via `labels` | The only thing the MCP `create_agent` tool can set (it has no env). Nothing is visible in the create hook, so the plugin reads the label once the agent exists and, after its first turn starts, sends it the plain-HTTP (curl) recipe. `off` hides it. |
| Canvas pill → Turn on / off for this agent | at runtime | Same as the label for `on` (recipe sent at once); wins over env and label until "Use the default". |

The latest explicit source wins: pill, then env, then label.

**What Phase 5 (first mate) calls** to enable the canvas for an agent it starts:

```
mcp__paseo__create_agent({
  provider: "...", title: "...", initialPrompt: "...", workspaceId: "...",
  labels: { "canvas": "on" }          // plus whatever fm.* labels it uses
})
```
This gives the agent the HTTP recipe, not MCP tools; every provider with a shell can use it. If real tools are wanted, either turn the global `defaultOn` switch on (first-mate agents then get the MCP tools at creation), or create through the CLI/SDK with `AGENT_CANVAS=on` in the env.

### Label path timing, and how Phase 5 avoids waiting

Labels are not visible to the plugin when an agent is created (the `agent.create` and `agent.session_open` hooks carry only the config and env; checked on 0.12). The plugin reads the label right after creation and, once the agent's first turn has started, sends it the curl recipe as a steering message. On a normal first turn this lands before the agent's first tool call (checked), but it is a message **after** the initial prompt, so a first turn that is only a few seconds long, or a provider that queues steering until the turn ends, can finish first and the recipe starts a second turn.

To have the recipe from the very first token, put it in the brief. Every agent's shell has its own id in `$PASEO_AGENT_ID`, so one fixed snippet works for any agent:

```
node server/brief-snippet.ts 6790      # prints the recipe with .../api/canvas/$PASEO_AGENT_ID
```

Paste its output under a "## Your canvas" heading in the crew brief and still set `labels: { canvas: "on" }`: the label turns the canvas on for that agent (the endpoint answers "off for this agent" until the label has been read, a few hundred milliseconds after creation, and the snippet tells the agent to retry), and the snippet removes the wait.
