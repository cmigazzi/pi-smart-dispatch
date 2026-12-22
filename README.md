# pi-smart-dispatch

A Pi extension (Pi >= 1.5.2, Node >= 20) that exposes a `smart_dispatch`
tool. The orchestrating agent picks an `action` (what kind of output is
wanted) and a `difficulty` (`easy|medium|hard`) on every call; the extension
looks the pair up in the `actions` table of your config and spawns a cold
child `pi` subprocess on the configured `(model, reasoning)`. There is no
routing model and no extra LLM call: routing is a synchronous table lookup.
Every dispatch runs in a fresh context: the child receives only the task
string, never the parent conversation.

It works with no config at all, and with sparse configs: whenever there is
no config file, no `actions`, or no cell for the requested
`action`/`difficulty`, the child is spawned without `--model`/`--thinking`
and runs on the **Pi default model** (the default in `settings.json`, not the
parent session's current model). Without any config the tool warns once
(“no smart-dispatch.json found; action routing off, children run on the Pi
default model”).

**Cost risk**: a sparse (or absent) config does not fall back to a cheap
model. Every uncovered `action`/`difficulty` runs on whatever your Pi default
is, which may be your costliest model. Fill every cell you care about.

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

## Install

```bash
pi install npm:pi-smart-dispatch
```

Then place your config at one of the locations in the precedence list below.

### From a local checkout

```bash
git clone https://github.com/cmigazzi/pi-smart-dispatch.git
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

- **Tool**: `smart_dispatch`
  - `task` (required): must be fully self-contained, see
    [Fresh context (always)](#fresh-context-always).
  - `action` (required): `find`, `search`, `implement`, `debug`, `plan`,
    `specify`, `design`, `review`, `audit` or `report`, chosen by the type of
    output wanted.
  - `difficulty` (required): `easy`, `medium` or `hard`, chosen by scope and
    risk.
  - `model` / `reasoning` (optional): explicit override, to be passed only
    when the user names a model, see
    [Explicit model/reasoning override](#explicit-modelreasoning-override).
  - `cwd`, `tools` (allowlist; an explicit empty list disables all child
    tools via `--no-tools`) (optional).

  Tasks have no time limit: the child runs until it finishes, and aborting
  the dispatch (Esc) stops it.

  One dispatch per call. There is no context option: every dispatch is
  fresh-context. A missing or unknown `action`/`difficulty` is a tool error
  (values are matched exactly: lowercase, no surrounding whitespace).
- **Model guidance**: the tool description and the `action`, `difficulty`
  and `task` parameter descriptions always travel with the tool schema
  (action definitions, difficulty scale, the five parts of a good task:
  objective, scope, constraints, context, expected output). A short static
  `<smart_dispatch>` section is also injected into the system prompt through
  `before_agent_start`, only while the `smart_dispatch` tool is active and
  `promptGuidance` is not `false`; set `"promptGuidance": false` to opt out.
  Child sessions never get it. It is a named prompt section, not a
  replacement system prompt, so it also works with a custom `SYSTEM.md`.
- **Skill**: `skills/smart-dispatch/SKILL.md` ships in this repo and is
  declared under `"pi".skills` in `package.json`. It gives the orchestrator
  the full action table, the action and difficulty disambiguation rules,
  how to size a dispatch (one verifiable outcome, plan first then one
  `implement` per step) and the escalation rule (after a weak reply,
  re-dispatch the same action one difficulty higher, pasting the failed
  attempts into `task`). It is for the
  orchestrator only; workers ignore it.
- **Debug command**: `/smart-dispatch` shows the resolved config summary
  (source, the configured actions with their difficulty levels, child prompt
  source, one `toolFilter` status line, `promptGuidance` on/off;
  “unconfigured” when no config exists) and the last dispatch details; never
  spawns a child.

## Recommended orchestrator prompt (optional)

Nothing below is required: the tool description and the injected section
already explain how to use `smart_dispatch`. If you want the main session to
act purely as an orchestrator, you can add something like this to
`APPEND_SYSTEM.md` or `AGENTS.md`:

```md
Delegate all implementation work through `smart_dispatch`; never write code
yourself. If a dispatch fails, report the error, any partial effects and
read-only observations, then stop: do not fall back to doing the work
yourself. Verify every child reply against the real files before relying on it.
```

If your host system prompt (`SYSTEM.md`, `APPEND_SYSTEM.md`, `AGENTS.md`)
explains to the orchestrator how to call `smart_dispatch`, it must mention
the required `action` and `difficulty` params, and must not claim that the
tool has no model parameters (`model`/`reasoning` exist as an explicit
override, see below).

## Config reference

`smart-dispatch.json`, validated at the boundary. Unknown fields are rejected
(strict). A file that exists but is invalid returns a clear tool error with a
JSON path and never throws into the session. A missing config is not an error
(see [Routing](#routing)).

| Field       | Required | Meaning                                                        |
| ----------- | -------- | -------------------------------------------------------------- |
| `actions` | no | Routing table `actions[action][difficulty] = {model, reasoning?}`: `model` is `"provider/modelId"` (split on the first `/`), `reasoning` is optional. Sparse tables are legal; a missing action or difficulty runs on the Pi default model, which may be your most expensive one (see [Limitations](#limitations)). An empty `actions` object, or an action with no difficulty entries, is rejected: omit the key instead. Unknown action/difficulty keys are rejected with a JSON path. See [Routing](#routing). |
| `tools`     | no       | Tool allowlist for the child (empty list → `--no-tools`)       |
| `childSystemPrompt` | no | Child system prompt override: inline text, or a `.md`/`.txt` file path (relative to the config file's directory; only a trusted project `.pi/smart-dispatch.json` also falls back to cwd). Replaces the shipped default worker prompt. |
| `promptGuidance` | no | Boolean, default `true`. When `false`, the `<smart_dispatch>` system-prompt section is not injected (the tool description still is). Any non-boolean is rejected with `$.promptGuidance`. |
| `progress` | no | Live activity view while a child runs: `{mode, lines}`. `mode` is `tail` (default), `compact`, or `off`; `lines` is an integer in `[5, 40]` (default `15`). Unknown keys inside `progress` are rejected with a `$.progress.<key>` JSON-path error. |
| `toolFilter` | no | Soft, lossless-only de-noising of the child's tool outputs (see [Worker tool-output filter](#worker-tool-output-filter-toolfilter)): `{enabled, jsonCompact, jsonCompactPerTool, perTool}`. `enabled` and `jsonCompact` default `true`; `perTool` defaults to `read/bash/grep/ls/find: true`, `edit/write: false`; `jsonCompactPerTool` defaults to `read/bash: false`. `marker`, `ansi`, `crlf`, `blankLines`, `adjacentDedup` are deprecated no-ops (still accepted). Unknown keys are rejected with a `$.toolFilter.<key>` JSON-path error. |

`progress` controls only the *partial* (running) rendering. Example: `{ "progress": { "mode": "tail", "lines": 20 } }`. With no `progress` key, the resolved defaults are `{mode: "tail", lines: 15}` and behavior is otherwise identical to earlier configs.

## Worker tool-output filter (`toolFilter`)

Inside the child only, a standalone extension (`src/tool-filter-extension.ts`, loaded via `pi -e`) filters tool results before they reach the worker model. There are no filter byte/line caps, sampling, or summarization.

- **JSON compaction** validates a whole JSON object or array, then removes only syntax whitespace outside strings. Original number tokens, escapes, key order, and duplicate keys are retained. It is the only transform. It is **off by default for `read` and `bash`** (`jsonCompactPerTool: {read: false, bash: false}`): their output is often file content, and a compacted view would differ from the bytes on disk, breaking exact-match edits or compacting a file the worker rewrites. Opt back in per tool with `jsonCompactPerTool: {"read": true}`; `jsonCompact: false` turns compaction off for every tool; tools not listed in `jsonCompactPerTool` follow `jsonCompact`.
- **Deprecated no-ops**: `ansi`, `crlf`, `blankLines`, `adjacentDedup`, and `marker` never had any effect and are ignored. They are still accepted so existing configs load, but remove them: terminal-looking bytes, carriage returns, whitespace, blank lines, and repeated lines may be meaningful data, and a marker would make JSON invalid.

Error results are unchanged. When replacing text, the extension returns the original `structuredContent` unchanged: Pi otherwise drops it. Results with null `structuredContent` are skipped because Pi's agent loop treats null as absent. The structured and text representations can therefore differ in formatting; this filter is not a redaction mechanism. `perTool` switches the whole filter per tool (unknown tools default on). With `enabled: false` no filter extension or config is passed to the child. Disabling one tool leaves the extension enabled for others. The resolved config is written to `tool-filter.json` in the worker prompt's temp directory and removed when the child finishes. Filtered tool results may also appear in the parent-visible transcript; existing parent-side final-text and transcript caps remain unchanged.

```json
{ "toolFilter": { "enabled": true, "jsonCompactPerTool": { "read": false, "bash": false }, "perTool": { "bash": true, "edit": false } } }
```

`childSystemPrompt` resolution is deterministic: if the string ends in `.md`/`.txt`, it is treated as a file path and must resolve to an existing file (otherwise a config error — there is no silent inline fallback); any other string is inline prompt text. Non-string or empty values are rejected with a `$.childSystemPrompt` JSON-path error.

```json
{ "childSystemPrompt": "./prompts/worker.md" }
```

### `actions` table

```json
{
  "actions": {
    "find":      { "easy": { "model": "openrouter/deepseek/deepseek-v4-flash", "reasoning": "minimal" } },
    "implement": {
      "easy":   { "model": "openrouter/openai/gpt-5-mini", "reasoning": "low" },
      "medium": { "model": "openrouter/anthropic/claude-sonnet-5", "reasoning": "medium" },
      "hard":   { "model": "openrouter/anthropic/claude-sonnet-5", "reasoning": "high" }
    }
  }
}
```

Actions are `find`, `search`, `implement`, `debug`, `plan`, `specify`,
`design`, `review`, `audit`, `report`; difficulties are `easy`, `medium`,
`hard`. A cell's `reasoning` is a thinking level
`off|minimal|low|medium|high|xhigh|max`; when omitted, no `--thinking` flag
is passed. `examples/smart-dispatch.json` fills all 30 cells.

There is no context field: every dispatch is fresh-context. There is no
timeout field either: children run until they finish; abort the dispatch to
stop one.

Precedence when several config sources exist:

1. Dev override flag / env var
2. `<agentDir>/smart-dispatch.json`
3. `<cwd>/.pi/smart-dispatch.json` — honored **only** if `ctx.isProjectTrusted()` (otherwise ignored with a warning)
4. `"smart-dispatch"` key via `pi.getSettings()` (a relative `childSystemPrompt` file path is not resolvable here and is a config error; use inline text or an absolute path)
5. None of the above: built-in unconfigured mode (no action routing, so the Pi default model; default worker prompt; one warning). A missing `--smart-dispatch-config` / `SMART_DISPATCH_CONFIG` path is still an error.

## Routing

Routing is a synchronous lookup, with no model call:

1. If the caller passed `model`, the explicit override applies (see below).
2. Otherwise look up `actions[action][difficulty]`.
   - **Cell found**: its `model` must resolve in the model catalog
     (`ctx.modelRegistry`), and the child is spawned with that model and the
     cell's `reasoning`. A cell whose model does not resolve is a loud error:
     there is no fallback to another model.
   - **No cell** (no config file, no `actions`, or a sparse table with that
     action/difficulty missing): the child is spawned with no `--model` and
     no `--thinking`, so it runs on the **Pi default model** (the
     `settings.json` default, not the parent session's current model). A note
     is recorded in the tool details.

The source (`config` / `override` / `pi-default`), action, difficulty,
model and thinking level are recorded in the tool details and shown by
`/smart-dispatch`.

## Explicit model/reasoning override

When the user names a model (“use claude-opus-5”), the orchestrator passes
`model` as the user wrote it, and `reasoning` if the user gave a thinking
level. The name must match a model used in your `actions` table: a full
ref, a bare id or the last `/`-segment, always exact and case-insensitive,
never fuzzy. It wins over the table lookup (`action`/`difficulty` are still
required). Unknown, ambiguous or unresolvable names, an invalid `reasoning`,
or a config without any `actions` models are loud errors with no fallback.
An override never inherits the matching cell's `reasoning`: the thinking level is
passed only when the caller supplies `reasoning`. `reasoning` without `model` is ignored (with a note). Nothing is inferred
from the task text: only the `model` param triggers an override.

## Fresh context (always)

Every dispatch is isolated: the child prompt is the task string (plus a
leading newline when it would start with `@` or `-`, which `pi` would
otherwise read as a file include or an option), in a cold session. The
child knows nothing about the parent conversation — not prior decisions, not earlier tool results, not the
system prompt or transcript of the parent. No transcript is rendered,
no history is inherited.

Why always-fresh:

- **Simplicity** — there is no context mode to configure, parse, or get
  wrong: one code path, one prompt shape.
- **No transcript cost or contamination** — no inherited text counts
  against the child's window or tokens, and earlier conversation cannot
  steer or mislead the child. Each dispatch starts clean.
- **Predictable routing** — the model comes only from the
  `action`/`difficulty` params and your config, never from the task text.

The consequence is a hard requirement on the caller: **the task must be
fully self-contained**. Include the goal, file paths, relevant code
excerpts or pointers, constraints, and acceptance criteria; paste any
facts from the parent conversation the child needs into the task itself.
Never write "fix the thing we discussed" — restate the thing.

## Child system prompt

A child is not a plain `pi` session: it receives a dedicated worker
system prompt instead of the parent's own. The default prompt
ships in the repo at `src/worker-prompt.md` (loaded by
`src/worker-prompt.ts`, with an identical embedded copy as fallback);
it tells the child to execute its one assigned task directly and
completely, not to delegate or spawn subagents, not to call
`smart_dispatch` (unavailable in the child session), to ignore any
orchestrator instructions it may see elsewhere, and to return only the
work product or answer. It also constrains that answer to be complete
but compact (under 2000 lines and well under 50 KiB, essential content
only, critical facts — verdict, files changed, paths/line numbers,
test results, errors — early and complete, with pointers to details
or re-run commands instead of pasted verbose diffs/logs), so the full
result survives the parent's output cap without truncation loss.
Replies are free prose by default; the extension imposes no reply format.
To get a structured reply, set `childSystemPrompt` to a prompt that
defines one.

- **Replace, not append**: the child is spawned with
  `--system-prompt <file>`, which replaces the base system prompt
  entirely (Pi skips its `SYSTEM.md` discovery for the child) and
  passes the task string as the positional prompt, unchanged.
- **Still loaded on top**: `AGENTS.md` (project context) and the
  skills list are still appended on top of `--system-prompt`, so
  project rules and skills stay available to workers.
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
  `progress.lines` rows (default 15): a header with status (`… running`),
  action/difficulty, model and thinking level, usage and elapsed (`42s` /
  `1m05s`), a divider, the newest *steps* that fit (newest at the bottom), and a
  footer with stats (`turn N · in X out Y · $Z · elapsed`) plus the expand
  hint. `in`/`out` are cumulative totals over all turns; token counts render
  compactly (`999`, `1k`, `12.3k`, `1.5M`).
  - **Steps**: each tool call is one row,
    `<glyph> <name> <label>` with a right-aligned meta: the result size and
    duration (`4.8 KB  0.1s`) once done, `error  9.2s` when it failed, and
    `running 4s` while pending (time since the call was issued, refreshed by the
    1s heartbeat). Durations read `0.0s`/`4.2s` under 10 s, then `42s`, `1m05s`,
    `1h02m`. Each call shows the child's own measured duration (the
    `durationMs` pi records on the tool result, correct when calls of one
    message run in parallel); for data without it (older sessions or older pi),
    a sequential-batch estimate from event timestamps is used (each call of a
    message timed from the previous result of the same message). The
    label is readable rather than raw JSON (`$ <command>` for bash with a leading
    `cd … &&` removed and newlines shown as `⏎`, the path relative to the cwd
    for file tools plus a `:from-to` range or edit count, `/pattern/ path` for
    grep). Calls are paired with results by tool-call id: a result completes
    the pending call with its `toolCallId`; a result without an id (or with no
    pending call of that id) completes the oldest pending call (FIFO), and
    orphan results are ignored. Glyphs: `✓` done,
    `✗` failed (plus a `↳ <first result line>` row under it), `▶`
    pending (more than one may be pending). Assistant text is a muted
    `“<first line>”` row before the calls it announces; thinking is never
    shown, only a ` · thought` suffix when it fits. The brief is not repeated
    (the expanded call line above shows it); before the first step the block shows
    `… starting · waiting for first response`.
  - **Width-aware**: rows are built for the actual terminal width (no fixed
    160-column cut). The header drops usage, then the model, but always keeps
    status and elapsed; a long call label is cut with `…`, and the meta is
    dropped only when it would leave the label fewer than 12 columns. No row is
    ever wider than the terminal.
  - **Earlier marker**: `↑ K earlier steps` when older steps do not fit, and
    `N earlier events before the live window` when the snapshot itself is bounded.
- **Uncapped expanded live view**: expanding mid-run shows every step in the
  snapshot *without* the `lines` cap, with long labels wrapped under the label
  column (at most 3 rows, then `… +N chars`) and narration wrapped (at most 6
  rows, then `…`; `… N chars not retained` when the transcript cut it), a `… N earlier events not in the live window` marker when
  the snapshot is bounded, plus footer stats and a collapse hint.
- **Modes**: `compact` shows header + current-step row (the newest pending
  call, else the last step) + footer stats (≤ 5 rows) when collapsed; `off` restores exactly the legacy partial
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
  abort only initiates the kill, so snapshots may continue briefly
  after abort is requested until the child actually exits; timers
  are cleared in `finish` on child close, with no leaks and no callbacks
  after resolve. Snapshot data is a copy (bounded to the last 50 events),
  never a live reference, and thinking text is never included (only
  `thinkingChars`).
- **Collapse on completion**: when the dispatch finishes, the partial
  activity view is replaced by the completed, outcome-first summary
  (at most 8 rows, each cut to the terminal width with `…`):
  - **Header**: `✓ ok` / `✗ failed` (from process success, never from the child's
    `STATUS`), tool name, action/difficulty, model and thinking, usage, and
    `· N tool calls` (`· 1 tool call`; from `details.toolCallCount`, falling back to the
    `toolResult` count for older details), plus `(M failed)` when tool results failed.
    On a narrow terminal it drops usage, then the model, then the tool-call count;
    the status and `smart_dispatch <action>/<difficulty>` are always kept.
  - **Headline**: the child's `STATUS:` value (tagged `STATUS`) or the first
    substantive line of the answer. It wraps under its prefix for up to 3 rows
    (the last cut with `…`); the extra rows count toward the 8-row cap and are the
    first to go when it is tight (detail rows, digest and warnings keep their place). A *card* is an answer with at least two
    known labels (`STATUS`, `Verdict`, `Done`, `Not done`, `Partially done`,
    `Result`, `Found`, `Changed`, `Verified`, `Checked`, `Decision`, `Risk`,
    `Next`, `Summary`; bold or plain). Otherwise the answer is read as prose:
    headings, rules, table header and separator rows and fenced code are skipped.
    Trailing `[Output truncated…]` and `[smart_dispatch warning…]` lines are
    ignored; empty output shows `(no output)`.
  - **Detail rows**: for a card, `Changed`, `Risk` and `Next` in an 8-column
    label column; for prose, the next two lines. `… N more lines` counts what is not shown.
  - **Digest**: tool-call counts by name (`bash×14 read×7 edit×2`) and, when
    every issued call is retained, the first four edited or written paths
    (`· touched: a b c +N`). When the transcript dropped events or lacks issued calls the
    digest is partial: touched files are omitted and `(+N not retained)` (or
    `(partial transcript)`) is appended, so counts are never presented as complete.
  - **Warnings**: `⚠ incomplete — <reason>` (warning token), `⚠ output truncated`,
    `⚠ N output line(s) dropped`. A failed run shows its `errorMessage` and the
    last stderr line in place of the detail rows.
  - **Hint**: the expand keybinding and, when the job is in the registry,
    `· /dispatches <id> for the full log`.

  Missing data degrades gracefully: no transcript means no digest row; old details
  without `toolCallCount`, transcript or notes render as before; a malformed block
  falls back to header, preview and hint. Child text is sanitized (escape sequences
  and control characters removed) before display. The done-expanded view shows
  the retained transcript as steps (see below), and the parent model still
  receives only the final text.
- **Call line and brief**: the call row reads
  `smart_dispatch <action>/<difficulty> · <model thinking> — <objective>`. The
  objective is the task with a leading `OBJECTIVE:` removed, its first non-empty
  line, cut at the terminal width. On a narrow terminal the objective is cut,
  then dropped, then the model segment is cut, then dropped. The routed model comes from the job this tool call
  started (falling back to the last routing with the same task); when unknown,
  the ` · <model>` segment is omitted. When expanded (`ctrl+o`), the full brief is
  printed under the call row with a muted `│ ` gutter, sanitized, one row per
  line cut at the terminal width, capped at 25 rows, then `│ … N more lines (<size>)`.

- **Expand / collapse** is handled by the host. In the fullscreen TUI,
  clicking a tool row toggles that one row; `ctrl+o`
  (`app.tools.expand`) toggles all tool results. When the dispatch is done,
  the collapsed view shows the summary described above, ending with a hint naming
  the expand keybinding; the expanded view shows the retained transcript. While
  running, the collapsed/expanded views show the live activity described above.
  Block colors follow the active Pi theme tokens (no hardcoded colors):
  body text uses `toolOutput`/default text tokens, meta uses `muted`,
  and status is glyph plus word (`✓ ok` / `✗ failed` /
  `… running`).
  There is no fullscreen pager for the transcript.
- **Retained per event** (display-shaped only, no raw JSON): user prompt
  text; assistant text blocks, tool calls (name, tool-call `id` plus a short
  arguments preview), and per-message usage; tool results (tool name, the
  `toolCallId` they answer, error flag, capped text, size, and the child's
  measured `durationMs` when pi reports it); and on every
  event `at`, the ms since the dispatch started. Thinking blocks contribute only a marker and
  a character count — their text is not retained.
- **Caps**: at most 200 events, 8 KiB of text per event (1 KiB for tool-result
  previews; the full size is kept as `size`), and 96 KiB retained in total. The
  task brief is the last event evicted besides the final answer. When a cap is
  exceeded, growth stops but counting
  continues (`droppedEvents` / `droppedBytes`, including discarded
  overlong partial output lines); the final assistant answer is always
  retained. Usage aggregation, the final text, and error reporting are
  unaffected.
- **Expanded view**: header (status, action/difficulty, model, thinking
  level, usage, and `· <total time>` when the host reports the call's duration),
  an `exit · stop · events` line, a divider, a muted
  `N calls · <time> in tools` line (sum of the known call durations, so
  parallel calls count in full; ` (partial)` when events were dropped), a
  `… N events not retained (transcript cap)` marker when events were dropped,
  then every retained step in the same layout as the live view, wrapped to the
  terminal width: a muted `brief: <first line> (N lines)` row for the task, the
  narration (intermediate narration capped at 6 rows then `…`; the last one, the
  final answer, in full; `… N chars not retained` under a narration whose text
  hit the per-event cap), and one row per tool call with its result size and duration or
  `✗` and the first error line; a call whose result was not retained shows `?`
  and `no result retained` (no duration). The footer distinguishes the final-text prefix the
  parent received from the retained transcript, with the dropped counts
  (prefixed `⚠` when anything was dropped).
- **Older sessions** recorded before transcript retention have no
  `details.transcript`; their expanded view falls back to the previous
  output with a muted "transcript unavailable" note and never throws.
  Sessions recorded before timing and ids were retained have no `at`, `id`,
  `toolCallId` or `durationMs`: without `durationMs`, durations use the
  sequential estimate from `at`; without `at` they render as before, without durations, `running Ns` or the
  tools-time line, and pair calls with results FIFO. Malformed values of these
  fields are ignored, never rejecting the transcript.
- `/smart-dispatch` shows the last dispatch details with transcript
  event text truncated to 200 characters for debugging.

## Security notes

- The child is spawned with an argv array and `shell: false`; the task text
  is passed as a single argument and is never interpolated into a shell
  command, so task content cannot inject shell commands.
- Child kills escalate `SIGTERM` → `SIGKILL` after 5s, targeting the child's
  whole process group (`detached: true`, kill of `-pid`; falls back to the
  direct child where process groups are unavailable); parent aborts
  propagate to the child.
- Recursion is prevented without disabling other extensions: the child is
  spawned with `SMART_DISPATCH_CHILD=1` in its environment, and this
  extension skips registering `smart_dispatch` when that marker is set, so a
  child `pi` process cannot re-expose the tool and delegate recursively.
- Project-level config (`.pi/smart-dispatch.json`) is honored only when the
  project is trusted; otherwise it is ignored with a warning.
- Config is validated strictly (unknown fields rejected) before use, and the
  extension performs no writes to settings or the agent directory — it only
  reads config and spawns child processes.

## Why no model pinning

Every dispatch re-runs the table lookup and spawns a **cold child session**. There is no warm session and no prompt cache shared between dispatches, so pinning a model across dispatches would save nothing, would go stale when the catalog or config changes, and would ignore the action/difficulty the orchestrator just chose. The lookup is free.

## Coexistence

Other extensions and everything under `<agent-dir>/` are untouched. This
extension registers `smart_dispatch` + `/smart-dispatch` only when loaded with
`-e` (or installed as an extension); with no config found it never throws —
the tool warns once and children run on the Pi default model, and the session continues.

## Layout

- `src/index.ts` — extension factory (tool + command + `tool_result` error hook)
- `src/actions.ts` — the `ACTIONS` and `DIFFICULTIES` lists, their type guards and one-line action summaries
- `src/guidance.ts` — model-facing text: tool description, `task` parameter description and the injected `<smart_dispatch>` prompt section
- `src/prompt.ts` — child-prompt guard (newline prefix so the prompt never starts with `@` or `-`)
- `src/model-names.ts` — shared model-name matching (full ref / bare id / last segment) used by the override
- `src/config.ts` — strict config load/validation (tool params are declared with TypeBox in `index.ts`)
- `src/router.ts` — `actions[action][difficulty]` lookup (cell or Pi default) and explicit-override resolution
- `skills/smart-dispatch/SKILL.md` — orchestrator skill (action/difficulty guidance), declared in `package.json` `pi.skills`
- `examples/smart-dispatch.json` — complete example config (validated by `tests/example.test.ts`)
- `src/dispatch.ts` — child spawn (argv array, `shell: false`), truncation, kill path
- `src/tool-filter.ts` — pure tool-output filter core (JSON whitespace; no caps)
- `src/tool-filter-extension.ts` — standalone child extension (`-e`): `tool_result` handler gated on `SMART_DISPATCH_CHILD=1`
- `src/worker-prompt.ts` — default worker prompt + `childSystemPrompt` resolution (inline vs file)
- `src/worker-prompt.md` — shipped default worker prompt text

## Viewing dispatches in a floating pane

`/dispatches [job-id]` (or `ctrl+alt+d`, if your terminal passes it through) opens a floating overlay listing this session's `smart_dispatch` runs; it works while a dispatch is still running. Outside the TUI it prints a plain-text list instead.

Keys: `↑`/`↓` select, `enter` open, `esc` back/close, `pageUp`/`pageDown` scroll, `home`/`end` jump, `f` follow live output, `x` cancel a running dispatch.

Data is in-memory only, capped, and lost on reload.

## Diagnosing slow launches

Set `SMART_DISPATCH_TIMING=1` in the environment of the parent `pi` to append a
one-line timing summary to every `smart_dispatch` result (off by default; with
it unset nothing changes). It uses a monotonic clock and never includes task
text or credentials. Example:

```
Timing: prep=3ms boot(spawn→first stdout)=900ms boot(spawn→user msg)=1.4s first-update=2.1s first-assistant=18s child(spawn→close)=20s total=22s source=config model=anthropic/claude-opus-5 thinking=high
```

The summary ends with the routing outcome: `source=` is `config`, `override` or
`pi-default`; `model=` is the resolved `provider/id` followed by `thinking=` (or
`pi-default` when no `--model` was passed); `notes=` appears when the router
recorded notes.

| Phase | Meaning | A large value points at |
| --- | --- | --- |
| `prep` | parent-side temp dir + prompt/filter file writes before spawn | local disk |
| `boot(spawn→first stdout)` / `boot(spawn→user msg)` | child process cold start until it emits output / records the prompt | child boot cost (pi startup, extensions, auth) |
| `first-update` | user message recorded → first streamed assistant event | provider latency before the first token (queueing, prompt size) |
| `first-assistant` | user message recorded → first complete assistant message | thinking budget (`high`/`xhigh`) or a long first turn |
| `child(spawn→close)` / `total` | whole child run / whole tool call | everything above plus tool use |

Phases whose marks never occurred are omitted. While running, the tool also
reports status updates: `starting <action>/<difficulty> on <model>/<thinking>…`, `thinking…`
(first streamed assistant event).

## Tests

```bash
npm test   # node --test, fully offline (mocked registry, mocked child process;
           # includes an integration test through the registered tool)
```

## Limitations

- **Bounded buffering**: stderr is capped (last 8000 chars retained), an
  unterminated stdout line over 8 MiB is discarded up to its next newline
  (later lines are kept, the discarded bytes are counted in the transcript's
  dropped byte count, and a non-error result is marked incomplete with a
  warning note because the final message may have been lost; a clean exit
  whose last stopReason is `toolUse` or `length` is flagged the same way), usage is aggregated incrementally
  (the parent receives only the last assistant text), and the retained
  child transcript is capped at 200 events / 8 KiB per event (1 KiB per tool result) / 96 KiB in
  total. Failure evidence caps stderr to its last 2000 chars. A pathological
  child spewing output can still consume CPU, but in-memory growth is
  bounded as above.
- **Child output truncation**: returned text is capped at 50 KiB / 2000 lines
  (a single long line keeps a prefix up to the cap, with the omitted byte
  count in the notice). This is the parent-side final-text cap, unrelated to the
  worker-side `toolFilter`, which has no caps of its own.
- **No type-check step**: `npm test` runs the tests only; the repo ships a
  `tsconfig.json` but TypeScript is not a dependency, so there is no offline
  `tsc` step — types are checked by the Pi runtime / your editor, not CI here.
  Once `typescript` and the Pi type packages are available, run
  `tsc --noEmit` as an additional check.
- **Child lifetime**: children run in their own process group. If the parent
  `pi` exits normally mid-dispatch, an exit hook SIGKILLs every live child
  group; a hard crash or SIGKILL of the parent cannot run that hook and may
  leave the child running until it finishes.
- **Sparse config falls to the Pi default model**: any action/difficulty
  without a cell runs on the `settings.json` default, which may be your
  costliest model. Fill every cell you care about (the example does).
- **Routing quality depends on the orchestrator**: the extension trusts the
  `action` and `difficulty` it is given. A badly chosen pair routes to the
  wrong model; the skill and the injected guidance exist to prevent that.
- **Unresolvable cell models are errors**: a configured model missing from
  the catalog fails the dispatch instead of falling back.

## License

[MIT](LICENSE)
