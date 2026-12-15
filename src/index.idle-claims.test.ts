/**
 * v1 (src/index.ts) claim-window wiring + no-signal idle nudge.
 *
 * Regression context: a stalled session ended its turn with
 * "THE BATCH IS FULLY CLOSED." at the TOP of a 30-line message. The
 * tail-scoped done-claim check (containsDoneClaimPattern) only reads the
 * last line, so the verdict escaped and the false-positive completion path
 * (done-claim + open todos -> DONE_WITHOUT_WORK_PROMPT) never fired.
 *
 * The second describe covers the no-signal path: Italian completion text
 * ("la giornata chiusa", "tutto fatto") matches the tail-only detector
 * (English-only by design), yet the open-todos nudge still fires for an
 * idle session with open todos — it needs no textual signal at all.
 *
 * Poll-based waits only (waitFor from ./v2/test-utils); no fixed sleeps.
 */

import { describe, test, expect } from "bun:test"
import { AutoResumePlugin } from "./index"
import {
  buildOpenTodosReminder,
  containsDoneClaimPattern,
  DONE_WITHOUT_WORK_PROMPT,
  type Todo,
} from "./recovery/shared"
import { waitFor } from "./v2/test-utils"

type PromptCall = {
  path: { id: string }
  body: { parts: Array<{ type: string; text: string }> }
}

function makeCtx(
  sessions: Array<{ id: string; status: string }>,
  messages: Record<string, Array<Record<string, unknown>>>,
  todos: Record<string, Todo[]>,
) {
  const promptCalls: PromptCall[] = []
  const logMessages: Array<{ level: string; message: string }> = []
  const ctx: any = {
    serverUrl: "http://127.0.0.1:1",
    client: {
      session: {
        list: async () => ({ data: sessions }),
        status: async () => ({}),
        get: async () => ({}),
        messages: async ({ path: { id } }: { path: { id: string } }) =>
          messages[id] ?? [],
        todo: async ({ path: { id } }: { path: { id: string } }) => ({
          data: todos[id] ?? [],
        }),
        prompt: async (cfg: PromptCall) => {
          promptCalls.push(cfg)
          return {}
        },
        abort: async () => ({}),
      },
      app: {
        // The plugin calls app.log({ body: { service, level, message } }).
        log: async (payload: { body: { service: string; level: string; message: string } }) => {
          logMessages.push({ level: payload.body.level, message: payload.body.message })
        },
      },
    },
  }
  return { ctx, promptCalls, logMessages }
}

function options() {
  return {
    enabled: true,
    chunkTimeoutMs: 10,
    gracePeriodMs: 5,
    toolTextCheckDelayMs: 10,
    noRunCheckDelayMs: 30,
    maxRecoveryRetries: 2,
    baseBackoffMs: 1,
    maxRetries: 2,
    maxBackoffMs: 10,
    checkIntervalMs: 60_000,
    discoveryDelayMs: 60_000,
  } as any
}

function promptTexts(calls: PromptCall[]): string[] {
  return calls.map((c) => c.body?.parts?.[0]?.text ?? "")
}

describe("v1 claim window: strong claim at the top of a long message", () => {
  test("top-of-message claim escapes the tail-only detector; the idle-open-todos nudge covers the revival", async () => {
    const sid = "ses_claim"
    // 30 lines: the verdict is line 1, the tail is an ordinary progress note.
    const message =
      "THE BATCH IS FULLY CLOSED.\n" +
      Array.from(
        { length: 29 },
        (_, i) => `filler line ${i + 1}: ordinary progress note, no claims`,
      ).join("\n")
    const openTodos: Todo[] = [{ content: "open task", status: "pending", priority: "medium" }]
    const { ctx, promptCalls, logMessages } = makeCtx(
      [{ id: sid, status: "idle" }],
      { [sid]: [{ role: "assistant", parts: [{ type: "text", text: message }] }] },
      { [sid]: openTodos },
    )
    const plugin: any = await AutoResumePlugin(ctx, options())

    // Busy first so the watch exists and no nudge fires; the todo event seeds
    // w.todos (the production path would populate it via session.status idle);
    // the legacy idle event then arms the tool-text check (10ms).
    await plugin.event!({
      event: { type: "session.status", sessionID: sid, properties: { status: "busy" } },
    })
    await plugin.event!({
      event: { type: "todo.updated", sessionID: sid, properties: { todos: openTodos } },
    })
    await plugin.event!({ event: { type: "session.idle", sessionID: sid } })

    // Author decision 2026-12-15: claim detection is tail-only and the
    // whole-message strong-claim helper was removed. A line-1 verdict in a
    // 30-line message is a documented by-design gap for the claim detector;
    // the text-agnostic idle-open-todos nudge is the designed cover. So:
    // no done-claim prompt for this shape, but the open-todos reminder fires.
    await waitFor(() => promptTexts(promptCalls).includes(buildOpenTodosReminder(openTodos)))
    expect(promptTexts(promptCalls).includes(DONE_WITHOUT_WORK_PROMPT)).toBe(false)
    expect(
      logMessages.some((l) => l.message.includes("model claims done but todos remain open")),
    ).toBe(false)
  })
})

describe("v1 no-signal idle nudge: Italian completion text", () => {
  test("Italian completion text matches neither claim detector (by design)", () => {
    for (const text of ["la giornata chiusa", "tutto fatto", "La giornata chiusa.", "Tutto fatto."]) {
      expect(containsDoneClaimPattern(text)).toBe(false)

    }
  })

  test("idle session with open todos gets the nudge despite unrecognised completion text", async () => {
    const sid = "ses_it"
    const message = "La giornata chiusa.\nTutto fatto."
    const openTodos: Todo[] = [{ content: "open task", status: "pending", priority: "medium" }]
    const { ctx, promptCalls, logMessages } = makeCtx(
      [{ id: sid, status: "idle" }],
      { [sid]: [{ role: "assistant", parts: [{ type: "text", text: message }] }] },
      { [sid]: openTodos },
    )
    const plugin: any = await AutoResumePlugin(ctx, options())

    // session.status idle runs the open-todos nudge block directly — no
    // textual signal required, so the unrecognised Italian text cannot veto it.
    await plugin.event!({
      event: { type: "session.status", sessionID: sid, properties: { status: "idle" } },
    })

    const reminder = buildOpenTodosReminder(openTodos)
    await waitFor(() => promptTexts(promptCalls).includes(reminder))
    expect(
      logMessages.some((l) => l.message.includes("Idle with open todos")),
    ).toBe(true)
  })
})
