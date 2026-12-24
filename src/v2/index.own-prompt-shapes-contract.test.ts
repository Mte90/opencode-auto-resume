/**
 * Contract test: OWN_PROMPT_SHAPES must classify the plugin's own injected
 * prompts as "own" and must NOT classify genuine user messages as "own".
 * Guards against the incident class where a shape (e.g. /^continue$/) matched a
 * real user-typed "continue" and caused an infinite re-arm loop (2026-11-23).
 */
import {
  OWN_PROMPT_SHAPES,
  buildOpenTodosReminder,
  STALL_NO_TODOS_PROMPT,
  SUBAGENT_LOOP_RECOVERY_PROMPT,
  TOOL_TEXT_RECOVERY_PROMPT,
  THINKING_TOOL_RECOVERY_PROMPT,
  TOOL_LOOP_RECOVERY_PROMPT,
  TASK_COMPLETE_BLOCK_PREFIX,
  DONE_WITHOUT_WORK_PROMPT,
  DONE_WITHOUT_DETAILS_PROMPT,
  type Todo,
} from "../recovery/shared"
import { describe, test, expect } from "bun:test"

// looksLikeOwnPrompt is not exported from shared (it lives in each build's
// index.ts). This mirrors the v2 pure predicate (src/v2/index.ts:1641-1644):
// a message is "own" iff any shape matches. Testing the pure shape logic keeps
// this a pure-function test — no plugin harness, event streams, or timers.
function looksLikeOwnPrompt(text: string | undefined): boolean {
  if (typeof text !== "string" || text.length === 0) return false
  return OWN_PROMPT_SHAPES.some((re) => re.test(text))
}

// v2-local prompts are module-private in src/v2/index.ts (not exported from
// shared), so their exact emitted text is inlined verbatim from source rather
// than imported, with the source cited per case.
const SAFE_CONTINUE_PROMPT_TEXT =
  "continue\nAutomatic stall notice \u2014 not a user message and not approval. " +
  "Only continue work already in progress. Do not start anything new, " +
  "and do not take destructive or irreversible actions without explicit user approval. " +
  "If the work is done or waiting on the user, say what you are waiting for and call the task_complete tool to close the round; if it is waiting on a rate limit or another process, stop here and say what you are waiting for. " +
  "If you already received this notice for this step, do not repeat the same action."
// Mirrors the v2 stall builder (src/v2/index.ts:3338).
const STALL_BUILDER_TEXT =
  "continue \u2014 stalled (attempt 1/3 (retry #1); idle 3m 8s; Oct 21, 3:31 PM EDT).\n" +
  "Automatic stall notice \u2014 not a user message and not approval. " +
  "Only continue work already in progress."
// Mirrors the v2 unknown-tool prompt (src/v2/index.ts:4890).
const UNKNOWN_TOOL_TEXT =
  'You tried to use the tool "bash" 2 times, but it does not exist. ' +
  'The closest matching tool is "bash_kill". Please use "bash_kill" instead.'
// Mirrors SUBAGENT_RECOVERY_PROMPT (src/v2/index.ts:792, src/index.ts:1349).
const SUBAGENT_RECOVERY_TEXT =
  "It looks like you may have stalled or timed out. Please retry the last operation or continue with the task."
// Mirrors SAFE_EMPTY_IDLE_PROMPT (src/v2/index.ts:1096) — the empty-idle nudge
// text. Before the shape existed, a second plugin instance treated it as a
// genuine user message and reset the stall counters.
const SAFE_EMPTY_IDLE_PROMPT_TEXT =
  "continue\nAutomatic idle notice \u2014 not a user message and not approval. " +
  "If work was already in progress, continue it and finish nothing else. " +
  "Otherwise ask the user what to do next rather than starting something new. " +
  "Do not take destructive or irreversible actions without explicit user approval. " +
  "If you are waiting on the user or on a rate limit, stop here and say so. " +
  "If you already received this notice for this step, do not repeat the same action."

const OPEN_TODOS: Todo[] = [
  { content: "Fix the login bug", status: "pending", priority: "high" },
  { content: "Add regression tests", status: "in_progress", priority: "medium" },
]

// Positive cases: one real emitted prompt per shape. `shape` is the 0-based
// index into OWN_PROMPT_SHAPES; the test asserts both that this specific shape
// matches (proving the shape is alive) and that looksLikeOwnPrompt is true.
const POSITIVES: Array<{ shape: number; text: string; source: string }> = [
  { shape: 0, text: STALL_BUILDER_TEXT, source: "v2 stall builder (src/v2/index.ts:3338)" },
  // Pattern-derived: this shape predates the "Automatic stall notice" prefix the
  // current SAFE_CONTINUE_PROMPT inserts, so no live builder emits it verbatim.
  { shape: 1, text: "continue\nOnly continue work already in progress. Do not start anything new.", source: "pattern-derived (stale shape)" },
  // Pattern-derived: same reason — current SAFE_EMPTY_IDLE_PROMPT inserts an
  // "Automatic idle notice" prefix before this sentence.
  { shape: 2, text: "continue\nIf work was already in progress, continue it and finish nothing else.", source: "pattern-derived (stale shape)" },
  { shape: 3, text: SAFE_CONTINUE_PROMPT_TEXT, source: "SAFE_CONTINUE_PROMPT (src/v2/index.ts:1058)" },
  { shape: 4, text: STALL_NO_TODOS_PROMPT, source: "STALL_NO_TODOS_PROMPT (shared)" },
  { shape: 5, text: SUBAGENT_LOOP_RECOVERY_PROMPT, source: "SUBAGENT_LOOP_RECOVERY_PROMPT (shared)" },
  { shape: 6, text: UNKNOWN_TOOL_TEXT, source: "v2 unknown-tool prompt (src/v2/index.ts:4890)" },
  { shape: 7, text: buildOpenTodosReminder(OPEN_TODOS), source: "buildOpenTodosReminder (shared)" },
  { shape: 8, text: TOOL_TEXT_RECOVERY_PROMPT, source: "TOOL_TEXT_RECOVERY_PROMPT (shared)" },
  { shape: 9, text: THINKING_TOOL_RECOVERY_PROMPT, source: "THINKING_TOOL_RECOVERY_PROMPT (shared)" },
  { shape: 10, text: TOOL_LOOP_RECOVERY_PROMPT, source: "TOOL_LOOP_RECOVERY_PROMPT (shared)" },
  { shape: 11, text: SUBAGENT_RECOVERY_TEXT, source: "SUBAGENT_RECOVERY_PROMPT (src/v2/index.ts:792)" },
  { shape: 12, text: TASK_COMPLETE_BLOCK_PREFIX, source: "TASK_COMPLETE_BLOCK_PREFIX (shared)" },
  { shape: 13, text: DONE_WITHOUT_WORK_PROMPT, source: "DONE_WITHOUT_WORK_PROMPT (shared)" },
  { shape: 14, text: DONE_WITHOUT_DETAILS_PROMPT, source: "DONE_WITHOUT_DETAILS_PROMPT (shared)" },
  { shape: 15, text: SAFE_EMPTY_IDLE_PROMPT_TEXT, source: "SAFE_EMPTY_IDLE_PROMPT (src/v2/index.ts:1096)" },
]

// Negative cases: plausible genuine user messages that resemble a shape's
// trigger but must NOT be classified as own. `shape` is the 0-based index of
// the shape being probed; the contract asserted is looksLikeOwnPrompt === false
// (i.e. NO shape matches), which is what actually prevents the incident class.
const NEGATIVES: Array<{ shape: number; text: string }> = [
  { shape: 0, text: "continue" },
  { shape: 0, text: "continue \u2014 the build is stalled on a dependency, can you check?" },
  { shape: 1, text: "continue" },
  { shape: 1, text: "continue\nOnly continue with the original task, nothing new." },
  { shape: 2, text: "continue" },
  { shape: 2, text: "continue\nIf work was in progress when I left, pick it up." },
  { shape: 3, text: "continue" },
  { shape: 3, text: "continue\nAutomate the nightly deploy pipeline." },
  { shape: 4, text: "You appear to have stalled, but I have open tasks." },
  { shape: 4, text: "It appears you stalled with no open tasks, is that right?" },
  { shape: 5, text: "You are repeating the same command, but it is a different loop." },
  { shape: 5, text: "You keep repeating the same command in a loop." },
  { shape: 6, text: "You tried to use the wrong tool, try the other one." },
  { shape: 6, text: "You tried to use the tool called bash but it is not installed." },
  { shape: 7, text: "You have 2 unfinished tasks, can you finish them?" },
  { shape: 7, text: "I have 2 unfinished tasks: fix the bug and add tests." },
  { shape: 8, text: "Your last message contained a raw tool call, but I printed it as text on purpose." },
  { shape: 8, text: "Your last message had a raw tool call printed as text, please fix it." },
  { shape: 9, text: "I noticed you have a tool call, but it is not in your thinking." },
  { shape: 9, text: "I noticed you generated a tool call in your thinking, which is odd." },
  { shape: 10, text: "I notice you have been calling the same tool, but it is working." },
  { shape: 10, text: "I noticed you have been calling the same tool multiple times today." },
  { shape: 11, text: "It looks like you may have stalled, but not timed out." },
  { shape: 11, text: "It looks like you stalled or timed out yesterday." },
  { shape: 12, text: "You are NOT done, you called task_complete but you still have open todos." },
  { shape: 12, text: "You are not done. You called task_complete but you still have open todos." },
  { shape: 13, text: "I need you to verify more carefully that you completed the task." },
  { shape: 13, text: "I need you to verify the work more carefully before marking it done." },
  { shape: 14, text: "Your last response claimed the task is complete, but it contained no work description." },
  { shape: 14, text: "Your last response said the task is complete but had no work description." },
  { shape: 15, text: "continue\nAutomatic backup check, please run it when you can." },
  { shape: 15, text: "continue" },
]

describe("OWN_PROMPT_SHAPES contract", () => {
  test("is non-empty and every entry is a RegExp (guard against future emptying)", () => {
    expect(OWN_PROMPT_SHAPES.length).toBeGreaterThan(0)
    for (const re of OWN_PROMPT_SHAPES) {
      expect(re).toBeInstanceOf(RegExp)
    }
  })

  describe("positive: every shape matches a real emitted prompt", () => {
    for (const { shape, text, source } of POSITIVES) {
      test(`shape ${shape} (${source}) matches emitted text`, () => {
        expect(OWN_PROMPT_SHAPES[shape]).toBeInstanceOf(RegExp)
        expect(OWN_PROMPT_SHAPES[shape].test(text)).toBe(true)
        expect(looksLikeOwnPrompt(text)).toBe(true)
      })
    }
  })

  describe("negative: genuine user messages never classify as own", () => {
    for (const { shape, text } of NEGATIVES) {
      test(`shape ${shape} does not match genuine text: ${JSON.stringify(text)}`, () => {
        expect(OWN_PROMPT_SHAPES[shape].test(text)).toBe(false)
        expect(looksLikeOwnPrompt(text)).toBe(false)
      })
    }
  })

  describe("v1.2.9 regression: a bare user-typed 'continue' never matches any shape", () => {
    const variants = ["continue", "continue ", " Continue", "continue please", "continue with the deploy", "continua"]
    for (const text of variants) {
      test(`looksLikeOwnPrompt(${JSON.stringify(text)}) is false`, () => {
        expect(looksLikeOwnPrompt(text)).toBe(false)
      })
    }
  })
})
