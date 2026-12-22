import { ACTIONS, ACTION_SUMMARIES } from "./actions.ts";

/**
 * Model-facing text for the `smart_dispatch` tool. Single source of truth:
 * the tool description and parameter description travel with the tool schema,
 * and GUIDANCE_SECTION is injected into the system prompt (see index.ts).
 * Keep everything static (no dates, paths or per-turn data) so the prompt
 * cache stays stable.
 */

export const TOOL_DESCRIPTION =
  "Delegate one self-contained task to a cold, one-shot child pi agent. You choose `action` and `difficulty`; the user's config maps that pair to a model and reasoning effort, otherwise the Pi default model runs. Pass `model` only when the user names a model. The child starts in a fresh context and sees ONLY the `task` string (no conversation history, no files you have read), so paste every fact it needs, and it cannot be asked follow-up questions. Treat its reply as a claim to verify, not as ground truth. One dispatch per call; keep dispatches small and atomic.";

export const TASK_PARAM_DESCRIPTION =
  "Complete brief for the child, which sees only this string in a fresh context. Include five parts: (1) objective: what to do; (2) scope: exact files, paths and line ranges; (3) constraints: read-only or may write, what to avoid; (4) context: the facts and decisions it needs, plus prior failed attempts (what was tried and the result); (5) expected output: what the reply must contain.";

export const ACTION_PARAM_DESCRIPTION = `Type of output wanted; ${ACTIONS.map((a) => `${a}: ${ACTION_SUMMARIES[a]}`).join("; ")}.`;

export const DIFFICULTY_PARAM_DESCRIPTION =
  "Scope and risk. easy: one file or known location, mechanical, reversible, exact requirements. medium: one module or layer, a few files, clear requirements with some judgment. hard: multi-module or open-ended, real trade-offs, security/data/public-contract risk, or at least one prior failed attempt. When torn, pick higher for debug, audit, design and review, lower for find and report.";

/** Rendered by pi as `<smart_dispatch>…</smart_dispatch>`; the name must match ^[a-z][a-z0-9_-]*$. */
export const GUIDANCE_SECTION_NAME = "smart_dispatch";

export const GUIDANCE_SECTION = [
  "Use `smart_dispatch` for self-contained subtasks that benefit from a cold context or a different model, or when the user asks you to delegate.",
  "Do not use it for one-line tasks or for interactive, multi-turn work: the child is one-shot and keeps no session state.",
  "The child sees only the `task` string. Paste every fact it needs; never write \"as we discussed\" or point at context it cannot see.",
  "Write the task with five parts: objective, scope (exact paths and lines), constraints (read-only or may write), context, and expected output.",
  "Pass `action` and `difficulty` on every call (see the `smart-dispatch` skill for definitions). Pick the action by the type of output wanted and the difficulty by scope and risk.",
  "After a weak or failed reply, re-dispatch one difficulty higher, pasting the prior failed attempts into `task`: what was tried and the result.",
  "One dispatch per call. Keep dispatches small and atomic.",
  "Pass `model` only when the user names a model, exactly as the user wrote it.",
  "Treat the child's reply as a claim: verify it against the real files. If facts are missing, dispatch again naming the exact gap.",
  "If the reply carries an `[Output truncated` or `[smart_dispatch warning` marker, treat it as incomplete.",
  "If the tool returns an error, report what failed to the user instead of guessing.",
].join("\n");
