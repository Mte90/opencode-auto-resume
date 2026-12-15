import { describe, test, expect } from "bun:test"
import plugin from "./index"
import { capturePluginLogs, waitForLogLine } from "./test-utils"

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

const OPEN_TODOS = [{ content: "Write the migration guide", status: "pending", priority: "high" }]

function makeEventStream() {
  const queue: any[] = []
  const waiters: ((ev: any) => void)[] = []
  let closed = false
  const stream = {
    push(ev: any) {
      if (waiters.length) waiters.shift()!(ev)
      else queue.push(ev)
    },
    close() {
      closed = true
      while (waiters.length) waiters.shift()!(null)
    },
    subscribe: () => stream,
    [Symbol.asyncIterator]() {
      return {
        next: () =>
          new Promise((resolve) => {
            if (queue.length) return resolve({ value: queue.shift(), done: false })
            if (closed) return resolve({ value: undefined, done: true })
            waiters.push((e) =>
              resolve(e === null ? { value: undefined, done: true } : { value: e, done: false })
            )
          }),
        return: () => {
          closed = true
          return Promise.resolve({ value: undefined, done: true })
        },
      }
    },
  }
  return stream
}

const ev = (sid: string, type: string, data: Record<string, unknown> = {}) => ({
  type,
  data: { sessionID: sid, ...data },
})

const userMessage = (sid: string, text: string, at: number) => ({
  type: "user",
  id: `msg_u_${sid}_${at}`,
  time: { created: at },
  content: [{ type: "text", text }],
})

const assistantMessage = (sid: string, text: string, at: number) => ({
  type: "assistant",
  id: `msg_a_${sid}_${at}`,
  time: { created: at },
  content: [{ type: "text", text }],
  finish: "stop",
  tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
})

type Turn = {
  text: string
  userMessages?: Array<{ text: string; at: number }>
  /** Poll until this line appears before moving on to the next turn. */
  waitFor?: string
}

async function replay(args: {
  sid: string
  turns: Turn[]
  todos: unknown[] | undefined
  opts?: Record<string, unknown>
  client?: any
  /** Seed history only, push no events: exercises the discovery/unknown-status driver path. */
  preseed?: boolean
}): Promise<{ logs: string[]; injected: string[] }> {
  const { sid, turns, todos, opts = {}, client, preseed = false } = args
  const stream = makeEventStream()
  const capture = capturePluginLogs()
  const history: any[] = []
  const injected: string[] = []

  const ctx: any = {
    app: { name: "opencode", version: "2.0.27", channel: "stable" },
    event: stream,
    options: {
      // Fast passes; debug on so suppression and budget dbg lines are captured.
      // injectIntervalMs: the 15 s default debounces reminder #2 behind #1,
      // which the budget test counts on.
      toolTextCheckDelayMs: 100,
      discoveryDelayMs: 100,
      injectIntervalMs: 50,
      debug: true,
      // These tests count budget attempts, not loop escalations: keep the
      // continues-loop guard (default 3 per 10 min) out of the way.
      loopMaxContinues: 99,
      ...opts,
      registryScope: "IdleOpenTodosTest",
    },
    session: {
      context: async () => history,
      active: async () => ({}),
      interrupt: async () => ({}),
      synthetic: async (a: any) => (injected.push(a?.text ?? ""), {}),
      prompt: async (a: any) => (injected.push(a?.text ?? ""), {}),
    },
    client: client ?? {
      session: {
        get: async () => ({ data: {} }),
        list: async () => ({ data: [] }),
      },
    },
    storage: {
      get: async () => ({ todos: todos ?? [], updatedAt: Date.now() }),
      set: async () => {},
      remove: async () => {},
    },
    tool: { transform: async () => ({ dispose() {} }), list: async () => [] },
  }

  let cleanup: (() => void) | undefined
  try {
    cleanup = await (plugin as any).setup(ctx)
    for (const turn of turns) {
      for (const m of turn.userMessages ?? []) history.push(userMessage(sid, m.text, m.at))
      history.push(assistantMessage(sid, turn.text, Date.now() - 30_000))
    }
    if (preseed) {
      // No events: the session stays unknown; only the post-discovery
      // structural pass can reach it. Wait for the armed pass to actually
      // fire — cleanup() below disposes the plugin and clears its timers,
      // so returning at the structural line would kill the +delay timer
      // before it runs.
      const seen = await waitForLogLine(capture, "post-discovery structural pass", 6000)
      if (!seen) throw new Error("post-discovery structural pass never ran")
      const fired = await waitForLogLine(capture, `${SEND} (1/3)`, 6000)
      if (!fired) {
        if (process.env.IDLE_TODOS_DEBUG) process.stdout.write(capture.lines.join("\n") + "\n")
        throw new Error("post-discovery pass never fired the idle-open-todos reminder")
      }
    } else {
      for (const turn of turns) {
        for (const e of [
          "session.execution.started",
          "session.step.started",
          "session.step.ended",
          "session.idle",
        ]) {
          if (process.env.IDLE_TODOS_DEBUG) process.stdout.write(`[push] ${e}\n`)
          stream.push(ev(sid, e))
          await wait(10)
        }
        if (turn.waitFor) {
          const seen = await waitForLogLine(capture, turn.waitFor, 4000)
          if (!seen) {
            if (process.env.IDLE_TODOS_DEBUG) process.stdout.write(capture.lines.join("\n") + "\n")
            throw new Error(`expected line not observed within 4s: ${turn.waitFor}`)
          }
        }
      }
    }
    return { logs: capture.lines, injected }
  } finally {
    cleanup?.()
    capture.stop()
  }
}

const SEND = "idle-open-todos detected — sending targeted prompt"
const sends = (logs: string[]) => logs.filter((l) => l.includes(SEND)).length

describe("idle open-todos nudge", () => {
  test("fires when idle with open todos and no activity", async () => {
    const sid = "ses_idleTodos_fire"
    const { logs, injected } = await replay({
      sid,
      turns: [{ text: "some text", waitFor: `${SEND} (1/3)` }],
      todos: OPEN_TODOS,
    })
    expect(sends(logs)).toBe(1)
    expect(injected.length).toBe(1)
    expect(injected[0]).toContain("migration guide")
  })

  test("suppressed when the user was recently active", async () => {
    const sid = "ses_idleTodos_active"
    const { logs } = await replay({
      sid,
      turns: [
        {
          text: "some text",
          userMessages: [{ text: "hey", at: Date.now() - 2 * 60_000 }],
          waitFor: "was recently active — standing down",
        },
      ],
      todos: OPEN_TODOS,
    })
    expect(sends(logs)).toBe(0)
  })

  test("suppressed for child sessions", async () => {
    const sid = "ses_idleTodos_child"
    const { logs } = await replay({
      sid,
      turns: [{ text: "some text", waitFor: "nudge suppressed: subagent session" }],
      todos: OPEN_TODOS,
      client: {
        session: {
          get: async () => ({ data: { parentID: "ses_parent" } }),
          list: async () => ({ data: [] }),
        },
      },
    })
    expect(sends(logs)).toBe(0)
  })

  test("budget stops at three reminders per episode", async () => {
    const sid = "ses_idleTodos_budget"
    let out
    try {
      out = await replay({
      sid,
      turns: [
        { text: "some text", waitFor: `${SEND} (1/3)` },
        { text: "some text", waitFor: `${SEND} (2/3)` },
        { text: "some text", waitFor: `${SEND} (3/3)` },
        { text: "some text", waitFor: "idle-open-todos budget exhausted" },
      ],
      todos: OPEN_TODOS,
      })
    } catch (e) {
      console.log(out?.logs?.join("\n") ?? "(no logs)")
      throw e
    }
    const { logs, injected } = out!
    expect(sends(logs)).toBe(3)
    expect(injected.length).toBe(3)
  })

  test("no reminder with an empty todo list", async () => {
    const sid = "ses_idleTodos_empty"
    const { logs } = await replay({
      sid,
      turns: [{ text: "some text" }],
      todos: [],
    })
    // The empty list falls through quietly: no dbg line marks the rung, so
    // give the pattern pass (fires ~100 ms after idle) time to have run
    // before judging absence — 600 ms is six times the pass delay.
    await wait(600)
    expect(sends(logs)).toBe(0)
  })

  test("fires for an unknown-status session via the post-discovery pass", async () => {
    const sid = "ses_idleTodos_unknown"
    let out: Awaited<ReturnType<typeof replay>> | undefined
    try {
      out = await replay({
      sid,
      turns: [{ text: "some text" }],
      todos: OPEN_TODOS,
      preseed: true,
      client: {
        session: {
          get: async () => ({ data: {} }),
          list: async () => ({ data: [{ id: sid }] }),
        },
      },
      })
    } catch (e) {
      if (process.env.IDLE_TODOS_DEBUG) process.stdout.write(out?.logs?.join("\n") + "\n")
      throw e
    }
    const { logs, injected } = out
    // The driver's pass is a +100 ms timer; replay returns as soon as the
    // structural pass logs, so poll for the fire instead of asserting cold.
    const fired = await waitForLogLine({ lines: logs }, `${SEND} (1/3)`, 3000)
    if (process.env.IDLE_TODOS_DEBUG && !fired) process.stdout.write(logs.join("\n") + "\n")
    expect(fired).toBe(true)
    expect(injected.length).toBe(1)
  })
})
