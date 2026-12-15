import { describe, test, expect } from "bun:test"
import plugin from "./index"
import { capturePluginLogs, waitForLogLine } from "./test-utils"

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

// targetedRecovery logs `${kind} detected — sending targeted prompt (N/max)`
// on every delivered reminder; (1/3) pins the first fire of an episode.
const FIRE_1 = "idle-open-todos detected — sending targeted prompt (1/3)"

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
	/** Events pushed before this turn's lifecycle (tool calls, reverts). */
	pre?: Array<{ type: string; data?: Record<string, unknown> }>
	/** Poll until this log line appears before moving on. */
	waitFor?: string
	/** Poll until this many injections have landed before finishing. */
	waitForInjected?: number
}

async function replay(args: {
	sid: string
	turns: Turn[]
	/** Todo list the plugin storage mock serves for the session. */
	todos: unknown[]
}): Promise<{ injected: string[] }> {
	const { sid, turns, todos } = args
	const stream = makeEventStream()
	const capture = capturePluginLogs()
	const history: any[] = []
	const injected: string[] = []

	const ctx: any = {
		app: { name: "opencode", version: "2.0.27", channel: "stable" },
		event: stream,
		options: {
			toolTextCheckDelayMs: 100,
			discoveryDelayMs: 100,
			injectIntervalMs: 50,
			debug: true,
			loopMaxContinues: 99,
			registryScope: "TodoCacheTest",
		},
		session: {
			context: async () => history,
			active: async () => ({}),
			interrupt: async () => ({}),
			synthetic: async (a: any) => (injected.push(a?.text ?? ""), {}),
			prompt: async (a: any) => (injected.push(a?.text ?? ""), {}),
		},
		client: {
			session: {
				get: async () => ({ data: {} }),
				list: async () => ({ data: [] }),
			},
		},
		storage: {
			get: async (key: string) => {
				if (key.startsWith("todos/")) {
					return { todos }
				}
				return { todos: [] }
			},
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
		for (const turn of turns) {
			for (const p of turn.pre ?? []) {
				stream.push(ev(sid, p.type, p.data ?? {}))
				await wait(10)
			}
			for (const e of [
				"session.execution.started",
				"session.step.started",
				"session.step.ended",
				"session.idle",
			]) {
				stream.push(ev(sid, e))
				await wait(10)
			}
			if (turn.waitFor) {
				const seen = await waitForLogLine(capture, turn.waitFor, 4000)
				if (!seen) {
					if (process.env.TODO_CACHE_DEBUG) {
						process.stdout.write("\n=== captured lines ===\n" + capture.lines.join("\n") + "\n=== end ===\n")
					}
					throw new Error(`expected line not observed within 4s: ${turn.waitFor}`)
				}
			}
			if (turn.waitForInjected) {
				const deadline = Date.now() + 4000
				while (injected.length < turn.waitForInjected && Date.now() < deadline) await wait(25)
				if (injected.length < turn.waitForInjected) {
					throw new Error(`expected ${turn.waitForInjected} injections, saw ${injected.length}`)
				}
			}
		}
		return { injected }
	} finally {
		cleanup?.()
		capture.stop()
	}
}

// The todowrite success event carries the full updated list in metadata.todos;
// within the cache TTL that list must win over the storage fallback.
const todowritePair = (callId: string, todos: unknown[]) => [
	{ type: "session.tool.called", data: { id: callId, tool: "todowrite" } },
	{ type: "session.tool.success", data: { id: callId, metadata: { todos } } },
]

describe("todo cache via event pump", () => {
	test("todowrite success caches the event list within TTL", async () => {
		const sid = "ses_todoCache_write-" + Date.now()
		const { injected } = await replay({
			sid,
			turns: [
				{
					text: "working on it",
					pre: todowritePair("call_1", [{ content: "from-event", status: "pending" }]),
					waitFor: FIRE_1,
				},
			],
			todos: [{ content: "from-storage", status: "pending" }],
		})
		expect(injected[0]).toContain("from-event")
		expect(injected[0]).not.toContain("from-storage")
	})

	test("revert drops the cached list; the next read falls back to storage", async () => {
		const sid = "ses_todoCache_revert-" + Date.now()
		const { injected } = await replay({
			sid,
			turns: [
				{
					text: "working on it",
					pre: todowritePair("call_1", [{ content: "from-event", status: "pending" }]),
					waitFor: FIRE_1,
				},
				{
					text: "still working",
					pre: [{ type: "session.revert.committed" }],
					waitForInjected: 2,
				},
			],
			todos: [{ content: "from-storage", status: "pending" }],
		})
		expect(injected[0]).toContain("from-event")
		expect(injected[1]).toContain("from-storage")
		expect(injected[1]).not.toContain("from-event")
	})

	test("non-todowrite success does not touch the cache", async () => {
		const sid = "ses_todoCache_nonTodo-" + Date.now()
		const { injected } = await replay({
			sid,
			turns: [
				{
					text: "working on it",
					pre: [
						{ type: "session.tool.called", data: { id: "call_1", tool: "bash" } },
						{
							type: "session.tool.success",
							data: { id: "call_1", metadata: { todos: [{ content: "from-event", status: "pending" }] } },
						},
					],
					waitFor: FIRE_1,
				},
			],
			todos: [{ content: "from-storage", status: "pending" }],
		})
		expect(injected[0]).toContain("from-storage")
		expect(injected[0]).not.toContain("from-event")
	})
})
