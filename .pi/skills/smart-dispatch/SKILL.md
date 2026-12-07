---
name: smart-dispatch
description: "For the ORCHESTRATOR (main) agent only: delegate well-scoped implementation, refactoring, review, or lookup tasks to a cold child pi process via the smart_dispatch tool, which routes to a classifier-chosen model. Worker/subagent sessions must NOT use smart_dispatch (the tool is unavailable there) and should ignore this skill. Use when a task matches the usage criteria in smart-dispatch.json (implementation/refactoring, final code review, information lookup/triage) and a different model or reasoning level would help."
---

# Smart dispatch

The `smart_dispatch` tool classifies the task against the usage criteria
in the loaded `smart-dispatch.json`, picks a `(model, reasoning)` pair,
and runs the task in a cold child `pi` process. One dispatch per call.

If you are a worker/subagent session, ignore this skill — `smart_dispatch` is unavailable to you; execute your assigned task directly.

## Fresh context (always)

Every dispatch runs in a **fresh context**. The child knows **nothing**
about your conversation: not prior decisions, not earlier tool results,
not anything you discussed with the user. It receives only the `task`
string you pass — nothing else is sent.

That is why the task must be fully self-contained (see below).

## When to use

- **Implementation / refactoring** — multi-step feature work or
  cross-file refactoring that benefits from a stronger model.
- **Final / code review** — audit of a completed change by a fresh model
  with no stake in the change.
- **Information lookup / triage** — factual questions, log scanning,
  cheap classification where a lighter model is enough.
- Any well-scoped subtask where a different model or reasoning level
  would beat answering inline.

## When not to use

- Trivial one-liners you can answer or do directly.
- Interactive or multi-turn user-facing work — the child is one-shot.
- Work needing full session state — the child has none of it.
- Work that needs your own tools, credentials, or live session context.

## Writing the task

The task string is the child's **entire** knowledge of the world. Make
it fully self-contained:

- State the goal plainly.
- Include file paths, relevant code excerpts or pointers to them, and
  any constraints or conventions that apply.
- Include the acceptance criteria: what "done" looks like.
- Include any facts from this conversation the child needs — prior
  decisions, error messages, tool output — pasted **into** the task.

Never write "fix the thing we discussed" or "continue from before" —
restate the thing itself. If the child needs prior context, you must
put the necessary facts into the task; there is no other channel.

## Optional params

- `cwd` — run the child in another directory (resolved against yours).
- `tools` — tool allowlist for the child.
- `timeoutMs` — default 300s; raise for long builds.

There is no `contextMode` or other context option: every dispatch is
fresh-context, unconditionally.

## After dispatch

You receive the child's text plus details (model, thinking,
probabilities, usage). Synthesize the final answer from it — do not
relay raw child output. On a tool error (timeout, spawn failure, bad
config), answer yourself or retry once with adjusted params; do not
loop.
