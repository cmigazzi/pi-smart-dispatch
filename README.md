# pi-smart-dispatch

A Pi extension (Pi >= 1.5.2, Node >= 20) that exposes a `smart_dispatch`
tool: a classifier decision model picks a `(model, reasoning)` pair from your
config based on per-model usage criteria, then the task is dispatched to a
cold child `pi` subprocess on the winning model. Every dispatch runs in a
fresh context: the child receives only the task string, never the parent
conversation.

## Quickstart (dev only)

Nothing is installed globally. All work happens inside this repo:

```bash
pi -e ./src/index.ts --smart-dispatch-config ./examples/smart-dispatch.json
```

The flag (or `SMART_DISPATCH_CONFIG` env var) is the dev override and wins over
every other config source. `/smart-dispatch` prints the resolved config
summary and the last dispatch details without spawning anything.

To confirm a dev session left your live setup untouched, compare your own
checksum of `<agent-dir>/settings.json` and your extension list before and
after: this extension only reads config and never writes settings.

## Install / usage (from a local checkout)

This package is not published to npm (`"private": true` in `package.json`).
Use it from a local clone:

```bash
git clone <this-repo-url> pi-smart-dispatch
cd pi-smart-dispatch
npm test
pi -e ./src/index.ts --smart-dispatch-config <path-to-your-config>
```

`package.json` declares the entry point under `"pi".extensions` for
extension-aware tooling; to load it per session, point `pi` at the
checkout with `-e`, or install the checkout under your agent dir's extensions
directory per your Pi version's documentation to load it in every session.
Then place your config at one
of the locations in the precedence list below (or keep using the dev flag).

Copy `examples/smart-dispatch.json` as a starting template and edit the model
ids to match your own catalog. Verify ids with `pi --list-models` (the model
column is the id; the provider column is the provider). The example ids are
illustrative only — adjust them to your catalog and provider setup.

### Trigger surface

- **Skill**: `.pi/skills/smart-dispatch/SKILL.md` — project-local Pi skill
  (auto-discovered when Pi runs in this repo after project trust, and
  declared under `"skills"` in `package.json`'s `pi` manifest for package
  installs). It is the model-facing usage guide for `smart_dispatch`:
  when to delegate, how to write a self-contained task, and how to handle
  the result. This is what makes usage systematic — without it, nothing
  tells the model to call the tool. The skill changes no dispatch
  semantics; it only instructs the model. Nothing was installed globally
  to ship it.
- **Tool**: `smart_dispatch` — `task` (required, must be fully
  self-contained — see [Fresh context (always)](#fresh-context-always)),
  plus optional per-call `cwd`, `tools` (allowlist; an explicit empty list
  disables all child tools via `--no-tools`), and `timeoutMs`. One
  dispatch per call. There is no context option: every dispatch is
  fresh-context.
- **Debug command**: `/smart-dispatch` — shows the resolved config summary and
  the last dispatch details; never spawns a child.

## Config reference

`smart-dispatch.json`, validated at the boundary. Unknown fields are rejected
(strict). Invalid config returns a clear tool error with a JSON path and never
throws into the session.

| Field       | Required | Meaning                                                        |
| ----------- | -------- | -------------------------------------------------------------- |
| `decision`  | yes      | `"provider/modelId"` classifier string, split on the first `/` |
| `models`    | yes      | Map of model ref → entries (ref is `provider/modelId`, or a bare catalog id) |
| `default`   | no       | Fallback `{model, reasoning}` when classification fails        |
| `timeoutMs` | no       | Child timeout (default 300000)                                 |
| `tools`     | no       | Tool allowlist for the child (empty list → `--no-tools`)       |
| `childSystemPrompt` | no | Child system prompt override: inline text, or a `.md`/`.txt` file path (relative to the config file's directory, then cwd). Replaces the shipped default worker prompt. |
| `progress` | no | Live activity view while a child runs: `{mode, lines}`. `mode` is `tail` (default), `compact`, or `off`; `lines` is an integer in `[5, 40]` (default `15`). Unknown keys inside `progress` are rejected with a `$.progress.<key>` JSON-path error. |

`progress` controls only the *partial* (running) rendering. Example: `{ "progress": { "mode": "tail", "lines": 20 } }`. With no `progress` key, the resolved defaults are `{mode: "tail", lines: 15}` and behavior is otherwise identical to earlier configs.

`childSystemPrompt` resolution is deterministic: if the string ends in `.md`/`.txt`, it is treated as a file path and must resolve to an existing file (otherwise a config error — there is no silent inline fallback); any other string is inline prompt text. Non-string or empty values are rejected with a `$.childSystemPrompt` JSON-path error.

```json
{ "childSystemPrompt": "./prompts/worker.md" }
```

Each entry of a model is `{reasoning, usage}`:

| Field      | Meaning                                                                   |
| ---------- | -------------------------------------------------------------------------- |
| `reasoning` | Thinking level: `off\|minimal\|low\|medium\|high\|xhigh\|max`           |
| `usage`    | Non-empty usage criteria strings shown to the classifier                  |

There is no context field. Older configs carrying a per-entry `context`,
or top-level `contextMode`, `inheritTurns`, or `classifierContext`, are
rejected with a strict unknown-field error naming the removed field and
its JSON path — remove those keys to migrate.

Precedence when several config sources exist:

1. Dev override flag / env var
2. `<agentDir>/smart-dispatch.json`
3. `<cwd>/.pi/smart-dispatch.json` — honored **only** if `ctx.isProjectTrusted()` (otherwise ignored with a warning)
4. `"smart-dispatch"` key via `pi.getSettings()`

Entries whose model does not resolve in `ctx.modelRegistry` are skipped with a
warning; if all are skipped, the tool returns an error.

## Routing and fallback chain

Each call first runs the decision (classifier) model — 15s timeout — over the
flattened `usage` criteria, then falls back in order:

1. **Classifier** winner (if it resolves in the catalog)
2. **Configured `default`** (if it resolves)
3. **Parent model** — the model of the current session
4. **Error** — no usable model; the tool reports an error and the session
   continues

The winning entry's `reasoning` becomes the child's thinking level, and the
source (`classifier` / `default` / `parent`) is recorded in the tool details.

Fallback entries carry no entry directive unless the `default` reasoning
unambiguously matches **exactly one** entry for that model; otherwise no entry
is attached — a fallback never inherits another entry's directive.

## Fresh context (always)

Every dispatch is isolated: the child prompt is **exactly** the task
string, in a cold session. The child knows nothing about the parent
conversation — not prior decisions, not earlier tool results, not the
system prompt or transcript of the parent. No transcript is rendered,
no history is inherited, and the classifier sees only the task and the
`usage` criteria.

Why always-fresh:

- **Simplicity** — there is no context mode to configure, parse, or get
  wrong: one code path, one prompt shape.
- **No transcript cost or contamination** — no inherited text counts
  against the child's window or tokens, and earlier conversation cannot
  steer or mislead the child. Each dispatch starts clean.
- **Predictable routing** — the classifier judges only the task against
  per-model `usage` criteria.

The consequence is a hard requirement on the caller: **the task must be
fully self-contained**. Include the goal, file paths, relevant code
excerpts or pointers, constraints, and acceptance criteria; paste any
facts from the parent conversation the child needs into the task itself.
Never write "fix the thing we discussed" — restate the thing.

Context inheritance is deferred to a future iteration. If it is ever
added, it will be a new, opt-in mechanism — it does not exist in this
version, and configs relying on the removed fields are rejected (see
[Config reference](#config-reference)).

## Child system prompt

A child is not a plain `pi` session: it receives a dedicated worker
system prompt instead of the orchestrator's own. The default prompt
ships in the repo at `src/worker-prompt.md` (loaded by
`src/worker-prompt.ts`, with an identical embedded copy as fallback);
it tells the child to execute its one assigned task directly and
completely, not to delegate or spawn subagents, not to call
`smart_dispatch` (unavailable in the child session), to ignore any
orchestrator instructions it may see elsewhere, and to return only the
work product or answer.

- **Replace, not append**: the child is spawned with
  `--system-prompt <file>`, which replaces the base system prompt
  entirely (Pi skips its `SYSTEM.md` discovery for the child) and
  passes the task string as the positional prompt, unchanged.
- **Still loaded on top**: `AGENTS.md` (project context) and the
  skills list are still appended on top of `--system-prompt`. That is
  why there is deliberately no `--no-skills` flag — skills stay
  available to workers. The child prompt still lists the
  `smart-dispatch` skill name and description, so the description
  itself carries the "orchestrator-only, workers ignore" signal, and
  the worker prompt reinforces it.
- **Override**: set `childSystemPrompt` in the config (see
  [Config reference](#config-reference)) to replace the shipped
  default with your own inline text or prompt file. The effective
  source (`default` / `config-inline` / `config-file`) is recorded in
  the dispatch details as `details.workerPromptSource` and shown by
  `/smart-dispatch`.
- **Temp file lifecycle**: on each dispatch the effective prompt is
  written to a temp file under `os.tmpdir()`
  (`smart-dispatch-worker-XXXXXX/prompt.md`), passed as the
  `--system-prompt` argument, and the temp directory is deleted when
  the child finishes, errors, or fails to spawn — no leaks. The child
  reads the file at startup, so deletion happens on the close/finish
  path, not synchronously after `spawn()` returns.

## Child transcript view

Each dispatch retains a bounded, display-only transcript of the child
session, stored in the tool details as `details.transcript`
(`{v: 1, events, droppedEvents, droppedBytes}`). It is rendered by the
tool result view; it is never sent to the parent model. The parent
content is exactly the truncated final text, as before — the transcript
only changes what the expanded view shows.

### Live activity tail (while running)

- **Live tail in the collapsed block**: while the child runs,
  partial tool updates carry a structured `details.activity` snapshot
  (a rolling activity buffer of the last 50 events, byte-capped at
  64 KiB and maintained independently of transcript retention so the
  live tail keeps moving after the transcript cap is hit, plus
  `totalEvents` counting all events seen,
  `droppedEvents`/`droppedBytes`, cumulative usage, elapsed time, and
  the last assistant text capped at 8 KiB — never thinking text). In the default
  `progress.mode: "tail"` the collapsed running block shows at most
  `progress.lines` lines (default 15): header with status (`\u2026 running`),
  model, thinking level and elapsed (`42s` / `1m05s`), a divider, the
  newest activity rows that fit (tail semantics — newest at the bottom,
  reusing the same role tags as the transcript view: `USER` / `ASSISTANT` /
  `TOOL` / `TOOL-CALL` / `THINKING` chars-only), a muted `\u2191 N earlier events`
  marker when rows were dropped from the visible window or the snapshot
  itself was bounded, and a footer with stats (`turn N \u00b7 in X out Y \u00b7 $Z \u00b7 elapsed \u00b7 ctx C`)
  plus the expand hint. `in`/`out` are cumulative totals over all turns,
  while `ctx` is only the last turn's input (\u2248 the context size just now);
  token counts render compactly (`999`, `1k`, `12.3k`, `1.5M`), and a
  missing/non-finite `ctx` renders as `?`. Pending tool calls — matched FIFO, so each
  tool result completes the oldest pending call and orphan results are
  ignored — are marked `\u25b6` (more than one may be pending),
  completed steps `\u2713`, and error tool results `\u2717`.
- **Uncapped expanded live view**: expanding mid-run shows the
  same activity rows *without* the `lines` cap (everything in the snapshot,
  plus the `\u2191 N earlier events` marker when the snapshot itself is bounded),
  plus footer stats and a collapse hint.
- **Modes**: `compact` shows header + current-step line + footer stats
  (\u2264 5 lines) when collapsed; `off` restores exactly the legacy partial
  rendering (header + preview, or header + raw text when expanded).
  Malformed or missing activity data falls back to the legacy partial
  rendering and never throws.
- **Update cadence**: `runDispatch` keeps the existing `onUpdate(text)`
  behavior untouched and adds `onActivity(snapshot)`, emitted after each
  child `message_end` coalesced/throttled to ~250ms (`ACTIVITY_THROTTLE_MS`)
  so a chatty child cannot spam re-renders, plus a 1s heartbeat interval
  (`ACTIVITY_HEARTBEAT_MS`) while running so elapsed time stays fresh during
  long tool calls. The tool wires the legacy `onUpdate` handler only in
  `progress.mode: "off"`; in `tail`/`compact` only activity partials are
  published. The heartbeat legitimately runs until the child closes —
  abort/timeout only initiate the kill, so snapshots may continue briefly
  after abort/timeout is requested until the child actually exits; timers
  are cleared in `finish` on child close, with no leaks and no callbacks
  after resolve. Snapshot data is a copy (bounded to the last 50 events),
  never a live reference, and thinking text is never included (only
  `thinkingChars`).
- **Collapse on completion**: when the dispatch finishes, the partial
  activity view is replaced by the completed rendering. The done-collapsed
  view is the previous 3-line summary (header, preview, expand hint), now
  with a step count appended to the header usage segment (e.g.
  `\u00b7 12 tool calls`, from the issued-call count
  `details.toolCallCount` recorded at ingestion, falling back to the
  `toolResult` event count for older details that lack it).
  The done-expanded view is unchanged (full retained transcript).

- **Expand / collapse** is handled by the host. In the fullscreen TUI,
  clicking a tool row toggles that one row; `ctrl+o`
  (`app.tools.expand`) toggles all tool results. When the dispatch is done,
  the collapsed view shows the header, a one-line preview, and a hint naming the
  expand keybinding; the expanded view shows the retained transcript. While
  running, the collapsed/expanded views show the live activity described above.
  Block colors follow the active Pi theme tokens (no hardcoded colors):
  body text uses `toolOutput`/default text tokens, meta uses `muted`,
  and status is glyph plus word (`\u2713 ok` / `\u2717 failed` /
  `\u2026 running`).
  There is no fullscreen pager for the transcript.
- **Retained per event** (display-shaped only, no raw JSON): user prompt
  text; assistant text blocks, tool calls (name plus a short arguments
  preview), and per-message usage; tool results (tool name, error flag,
  capped text, and size). Thinking blocks contribute only a marker and
  a character count — their text is not retained.
- **Caps**: at most 200 events, 8 KiB of text per event, and 64 KiB
  retained in total. When a cap is exceeded, growth stops but counting
  continues (`droppedEvents` / `droppedBytes`, including discarded
  overlong partial output lines); the final assistant answer is always
  retained. Usage aggregation, the final text, and error reporting are
  unaffected.
- **Expanded view**: header (model, thinking level, exit code, stop
  reason, usage, event count), one role-tagged row per retained event
  (`USER` / `ASSISTANT` / `TOOL` / `THINKING`), tool results as one-line
  summaries, per-event truncation markers, and a footer distinguishing
  the final-text prefix the parent received from the full retained
  transcript, with the dropped counts.
- **Older sessions** recorded before transcript retention have no
  `details.transcript`; their expanded view falls back to the previous
  output with a muted "transcript unavailable" note and never throws.
- `/smart-dispatch` shows the last dispatch details with transcript
  event text truncated to 200 characters for debugging.

## Security notes

- The child is spawned with an argv array and `shell: false`; the task text
  is passed as a single argument and is never interpolated into a shell
  command, so task content cannot inject shell commands.
- Child kills escalate `SIGTERM` → `SIGKILL` after 5s, targeting the child's
  whole process group (`detached: true`, kill of `-pid`; falls back to the
  direct child where process groups are unavailable); the child timeout is
  enforced in-process and parent aborts propagate to the child.
- Recursion is prevented without disabling other extensions: the child is
  spawned with `SMART_DISPATCH_CHILD=1` in its environment, and this
  extension skips registering `smart_dispatch` when that marker is set, so a
  child `pi` process cannot re-expose the tool and delegate recursively.
- Project-level config (`.pi/smart-dispatch.json`) is honored only when the
  project is trusted; otherwise it is ignored with a warning.
- Config is validated strictly (unknown fields rejected) before use, and the
  extension performs no writes to settings or the agent directory — it only
  reads config and spawns child processes.

## Why no model pinning (Q4)

Every dispatch re-runs classification and spawns a **cold child session** on whichever model wins. There is no warm session and no prompt cache shared between dispatches — pinning a model across dispatches would save nothing (each child is a fresh session), would go stale when the catalog changes, and would silently ignore better routing as usage patterns evolve. Re-routing is therefore correct and cheap: the classifier call is tiny compared to a child session.

## Coexistence

Other extensions and everything under `<agent-dir>/` are untouched. This
extension registers `smart_dispatch` + `/smart-dispatch` only when loaded with
`-e` (or installed as an extension); with no config found it never throws —
the tool reports a clear error and the session continues.

## Layout

- `.pi/skills/smart-dispatch/SKILL.md` — project-local skill guiding the model to use `smart_dispatch`
- `src/index.ts` — extension factory (tool + command + `tool_result` error hook)
- `src/config.ts` — strict config load/validation (tool params are declared with TypeBox in `index.ts`)
- `src/router.ts` — classifier routing with default → parent fallback chain
- `src/dispatch.ts` — child spawn (argv array, `shell: false`), truncation, kill path
- `src/worker-prompt.ts` — default worker prompt + `childSystemPrompt` resolution (inline vs file)
- `src/worker-prompt.md` — shipped default worker prompt text

## Tests

```bash
npm test   # node --test, fully offline (mocked registry, mocked child process;
           # includes an integration test through the registered tool)
```

## Limitations

- **Bounded buffering**: stderr is capped (last 8000 chars retained), an
  unterminated stdout line over ~64 KiB is discarded up to its next newline
  (later lines are kept, and the discarded bytes are counted in the
  transcript's dropped byte count), usage is aggregated incrementally
  (the parent receives only the last assistant text), and the retained
  child transcript is capped at 200 events / 8 KiB per event / 64 KiB in
  total. Failure evidence caps stderr to its last 2000 chars. A pathological
  child spewing output can still consume CPU, but in-memory growth is
  bounded as above.
- **Child output truncation**: returned text is capped at 50 KiB / 2000 lines
  (a single long line keeps a prefix up to the cap, with the omitted byte
  count in the notice).
- **No type-check step**: `npm test` runs the tests only; the repo ships a
  `tsconfig.json` but TypeScript is not a dependency, so there is no offline
  `tsc` step — types are checked by the Pi runtime / your editor, not CI here.
- **Classifier dependency**: routing requires a classifier-capable decision
  model in your catalog; without one, every dispatch uses the fallback chain.

## License / usage

No license is declared in `package.json` and the package is marked private.
Add a `LICENSE` file and a license field before publishing or redistributing
this package publicly.
