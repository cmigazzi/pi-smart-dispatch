export const ACTIONS = ["find", "search", "implement", "debug", "plan", "specify", "design", "review", "audit", "report"] as const;
export const DIFFICULTIES = ["easy", "medium", "hard"] as const;

export type Action = (typeof ACTIONS)[number];
export type Difficulty = (typeof DIFFICULTIES)[number];

export function isAction(x: unknown): x is Action {
  return typeof x === "string" && (ACTIONS as readonly string[]).includes(x);
}

export function isDifficulty(x: unknown): x is Difficulty {
  return typeof x === "string" && (DIFFICULTIES as readonly string[]).includes(x);
}

export const ACTION_SUMMARIES: Record<Action, string> = {
  find: "locate a known thing (file, symbol, value, log line) and report where",
  search: "exploratory read-only research synthesizing several sources",
  implement: "write/change code, tests or config to a clear spec (includes refactor, writing tests)",
  debug: "find the root cause of a failing behaviour from a symptom and optionally fix it",
  plan: "produce an ordered step-by-step implementation plan",
  specify: "turn intent into requirements, acceptance criteria, interface or test spec",
  design: "choose architecture/data model/contract among trade-offs with rationale",
  review: "critique an existing diff/change for correctness, bugs, quality",
  audit: "adversarial check against a standard (security, auth, payments, data integrity, performance)",
  report: "summarize, reformat, extract or write docs from supplied material",
};
