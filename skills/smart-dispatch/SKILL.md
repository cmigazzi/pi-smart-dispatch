---
name: smart-dispatch
description: "For the ORCHESTRATOR (main) agent only: delegate a well-scoped sub task to a cold child pi process via the smart_dispatch tool by choosing an `action` and a `difficulty`. Worker/subagent sessions must NOT use smart_dispatch and should ignore this skill."
---

# Smart dispatch

`smart_dispatch` runs one self-contained task in a cold child `pi` process. One dispatch per call.

If you are a worker/subagent session, ignore this skill and execute your assigned task directly.

## Fresh context (always)

The child knows **nothing** about your conversation: no prior decisions, no earlier tool results, no files you have read. It receives only the `task` string. Every dispatch is fresh-context; there is no other channel.

## How routing works

You pick `action` and `difficulty` on every call (both required). The extension maps the pair to a model and reasoning effort through the user's config. Never name a model unless the user did. If no config exists for the pair, the child runs on the Pi default model.

## Choosing the action

Pick by the type of output wanted.

| Action | Definition | Pick when |
| --- | --- | --- |
| `find` | Locate a known thing (file, symbol, value, log line) and report where. | You know what you look for, not where it is. Triage is `find`. |
| `search` | Exploratory read-only research synthesizing several sources. | The target is unknown or the question spans many sources. |
| `implement` | Write/change code, tests or config to a clear spec. | The spec is clear. Refactoring and writing tests are `implement`. |
| `debug` | Find the root cause of a failing behaviour from a symptom, optionally fix it. | You start from an error, failing test or odd behaviour, not a spec. |
| `plan` | Produce an ordered step-by-step implementation plan. | The goal is known and you need the steps. |
| `specify` | Turn intent into requirements, acceptance criteria, interface or test spec. | You need the what (requirements), not the steps. |
| `design` | Choose architecture/data model/contract among trade-offs with rationale. | Several viable options exist and one must be chosen. |
| `review` | Critique an existing diff/change for correctness, bugs, quality. | General quality check of a change. |
| `audit` | Adversarial check against a standard (security, auth, payments, data integrity, performance). | A specific standard or threat model must hold. |
| `report` | Summarize, reformat, extract or write docs from supplied material. | The content is supplied; no new investigation. Documentation is `report`. |

Disambiguation:

- `find` vs `search`: known target vs exploratory.
- `implement` vs `debug`: clear spec vs starting from a symptom.
- `plan` vs `design`: steps for a known goal vs choosing among trade-offs.
- `plan` vs `specify`: steps vs requirements/acceptance criteria.
- `review` vs `audit`: general quality vs adversarial check against a standard.

## Choosing the difficulty

- `easy`: one file or known location, mechanical, reversible, exact requirements, fits in a paragraph.
- `medium`: one module or layer, a few files, clear requirements with some judgment.
- `hard`: multi-module or cross-repo or open-ended, real trade-offs, security/data/public-contract risk, or at least one prior failed attempt.

When torn, pick higher for `debug`, `audit`, `design`, `review`; lower for `find`, `report`.

## Sizing a dispatch

A cold child drifts on large tasks, a failed small slice is cheap to retry, and you can verify each return before the next step. Keep every call small and atomic.

- **Rule**: one dispatch is one verifiable outcome, stated in about one objective sentence.
- **Size**: roughly 1-3 files, or one layer/module. If the task needs "and then", or the expected output lists more than one deliverable, split it; a change plus its own test counts as one.
- **Thinking vs doing**: `plan`, `specify` and `design` are their own dispatch, separate from the `implement` that follows.
- **Non-trivial feature**: dispatch `plan` first, asking for steps sized by the rule above, then one `implement` per plan step, in order. Paste the previous step's verified result (what actually changed, interfaces, names) into the next task.
- **Parallelism**: independent slices may go in the same tool-call block only if they touch disjoint files and share no generated state (for example two migrations in the same app). Slices touching the same files run sequentially.
- **Do not over-slice**: every dispatch re-pays the context paste, and too many slices lose coherence (inconsistent naming and interfaces). Do not split a mechanical one-file edit, and do not dispatch what you can do directly in one trivial step. State shared interfaces and names explicitly in each task.
- **Review**: not per slice by default. Verify each slice cheaply yourself (read the changed lines, run the tests), then run one `review` on the cumulative diff once the slices are done.

Atomic slices are mostly `easy` or `medium`; keep `hard` mainly for `design`, `audit` and escalation after a failed attempt.

Example:

| Bad | Good |
| --- | --- |
| One `implement`: "implement feature X". | `plan` X, then `implement` "add model field + migration", `implement` "add serializer + test", `implement` "wire view + test". |

## Escalation

After a weak or failed reply, re-dispatch the same action one difficulty higher and paste the failed attempts (what was tried, the result) into `task`.

## Writing the task

Make the task fully self-contained, in five parts:

1. **Objective**: what to do, stated plainly.
2. **Scope**: exact files, paths, line ranges.
3. **Constraints**: phase, read-only or may write, what to avoid.
4. **Context**: facts, decisions, error messages, prior failed attempts, pasted into the task.
5. **Expected output**: what the reply must contain.

Action and difficulty are params, not prose. Never write "fix the thing we discussed"; restate the thing.

## Optional params

- `cwd`: run the child in another directory (resolved against yours).
- `tools`: tool allowlist for the child.
- `model` / `reasoning`: explicit override, only when the user names a model, exactly as written.

## When not to use

- Trivial one-liners you can do directly.
- Interactive or multi-turn work; the child is one-shot.
- Work needing your own session state, tools or credentials.
- A whole feature in a single call; decompose it first (see "Sizing a dispatch").

## After dispatch

Treat the reply as a claim to verify against the real files; do not relay raw output. On a tool error (spawn failure, bad config), retry once with adjusted params or do it yourself; do not loop.
