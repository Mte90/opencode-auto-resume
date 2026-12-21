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
	/** Sleep before this turn's events — lets an in-memory TTL expire. */
	settleMs?: number
}

async function replay(args: {
	sid: string
	turns: Turn[]
	/** Todo list the plugin storage mock serves for the session. */
	todos: unknown[]
	/** "service" simulates opencode serve --service: no client at all, storage starts empty and records plugin writes. */
	mode?: "service"
}): Promise<{ injected: string[]; store: Map<string, unknown> }> {
	const { sid, turns, todos, mode } = args
	const stream = makeEventStream()
	const capture = capturePluginLogs()
	const history: any[] = []
	const injected: string[] = []
	const store = new Map<string, unknown>()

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
		storage: (mode === "service"
			? {
					get: async (key: string) => store.get(key) ?? null,
					set: async (key: string, value: unknown) => {
						store.set(key, value)
					},
					remove: async (key: string) => {
						store.delete(key)
					},
				}
			: {
					get: async (key: string) => {
						if (key.startsWith("todos/")) {
							return { todos }
						}
						return { todos: [] }
					},
					set: async () => {},
					remove: async () => {},
				}),
		tool: { transform: async () => ({ dispose() {} }), list: async () => [] },
	}
	if (mode !== "service") {
		ctx.client = {
			session: {
				get: async () => ({ data: {} }),
				list: async () => ({ data: [] }),
			},
		}
	}

	let cleanup: (() => void) | undefined
	try {
		cleanup = await (plugin as any).setup(ctx)
		for (const turn of turns) {
			for (const m of turn.userMessages ?? []) history.push(userMessage(sid, m.text, m.at))
			history.push(assistantMessage(sid, turn.text, Date.now() - 30_000))
		}
		for (const turn of turns) {
			if (turn.settleMs) await wait(turn.settleMs)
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
		return { injected, store }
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

// Service mode: `opencode serve --service` gives the plugin neither a client
// nor any HTTP candidate (no port env vars, no --port flag), so the only
// restart-surviving source is the record the plugin writes itself from
// todowrite events.
describe("todo cache in service mode", () => {
	const TODOS = [{ content: "field-marker", status: "pending" }]

	test("todowrite capture writes through to plugin storage and feeds the trigger", async () => {
		const sid = "ses_todoCache_service_write-" + Date.now()
		const { injected, store } = await replay({
			sid,
			mode: "service",
			turns: [{ text: "working on it", pre: todowritePair("call_1", TODOS), waitFor: FIRE_1 }],
			todos: [],
		})
		expect(injected[0]).toContain("field-marker")
		const record = store.get(`todos/${sid}`) as { todos?: Array<{ content?: string }> } | undefined
		expect(record?.todos?.map((t) => t.content)).toContain("field-marker")
	})

	test("after the in-memory TTL the self-written cache still feeds the trigger", async () => {
		const sid = "ses_todoCache_service_ttl-" + Date.now()
		const { injected, store } = await replay({
			sid,
			mode: "service",
			turns: [
				{ text: "working on it", pre: todowritePair("call_1", TODOS), waitFor: FIRE_1 },
				// The in-memory cache TTL is 3000ms; settle past it so the second
				// inspection can only be fed by the persisted record.
				{ text: "still working", settleMs: 3500, waitForInjected: 2 },
			],
			todos: [],
		})
		expect(injected[0]).toContain("field-marker")
		expect(injected[1]).toContain("field-marker")
		const record = store.get(`todos/${sid}`) as { todos?: unknown[] } | undefined
		expect(Array.isArray(record?.todos)).toBe(true)
	})

	test("an empty todowrite capture clears the trigger input", async () => {
		const sid = "ses_todoCache_service_empty-" + Date.now()
		const { injected, store } = await replay({
			sid,
			mode: "service",
			turns: [
				{ text: "working on it", pre: todowritePair("call_1", TODOS), waitFor: FIRE_1 },
				{ text: "board cleared", pre: todowritePair("call_2", []) },
			],
			todos: [],
		})
		const record = store.get(`todos/${sid}`) as { todos?: unknown[] } | undefined
		expect(Array.isArray(record?.todos)).toBe(true)
		expect((record?.todos ?? []).length).toBe(0)
		expect(injected.some((t) => t.includes("field-marker") && t !== injected[0])).toBe(false)
	})
})

// Real host payload shapes (v2.x server stream, per the host's own reducer
// fixtures): `session.tool.input.started` carries {sessionID, assistantMessageID,
// callID, name} and `session.tool.input.delta` carries {sessionID,
// assistantMessageID, callID, delta}, whose deltas concatenate into the tool's
// input JSON. On this host generation the success event carries NO todo list —
// the list arrives as the streamed input.
describe("todo capture from streamed tool input", () => {
	const streamedTodowrite = (callId: string, todos: unknown[]) => {
		const input = JSON.stringify({ todos })
		return [
			{ type: "session.tool.called", data: { id: callId, tool: "todowrite" } },
			{
				type: "session.tool.input.started",
				data: { assistantMessageID: "msg_a", callID: callId, name: "todowrite" },
			},
			{ type: "session.tool.input.delta", data: { assistantMessageID: "msg_a", callID: callId, delta: input.slice(0, 25) } },
			{ type: "session.tool.input.delta", data: { assistantMessageID: "msg_a", callID: callId, delta: input.slice(25) } },
			{ type: "session.tool.success", data: { id: callId } },
		]
	}

	test("service mode: streamed todowrite input populates the cache and fires the trigger", async () => {
		const sid = "ses_todoInput_service-" + Date.now()
		const { injected, store } = await replay({
			sid,
			mode: "service",
			turns: [
				{
					text: "working on it",
					pre: streamedTodowrite("call_1", [{ content: "from-deltas", status: "pending" }]),
					waitFor: FIRE_1,
				},
			],
			todos: [],
		})
		expect(injected[0]).toContain("from-deltas")
		const record = store.get(`todos/${sid}`) as { todos?: Array<{ content?: string }> } | undefined
		expect(record?.todos?.map((t) => t.content)).toContain("from-deltas")
	})

	test("input that fails to parse writes nothing; a later valid capture still works", async () => {
		const sid = "ses_todoInput_broken-" + Date.now()
		const { injected, store } = await replay({
			sid,
			mode: "service",
			turns: [
				{
					text: "broken write",
					pre: [
						{ type: "session.tool.called", data: { id: "call_bad", tool: "todowrite" } },
						{
							type: "session.tool.input.started",
							data: { assistantMessageID: "msg_a", callID: "call_bad", name: "todowrite" },
						},
						{
							type: "session.tool.input.delta",
							data: { assistantMessageID: "msg_a", callID: "call_bad", delta: '{"todos":[{"broken' },
						},
						{ type: "session.tool.success", data: { id: "call_bad" } },
					],
				},
				{
					text: "working on it",
					pre: streamedTodowrite("call_good", [{ content: "fresh-list", status: "pending" }]),
					waitFor: FIRE_1,
				},
			],
			todos: [],
		})
		expect(injected.filter((t) => t.includes("fresh-list")).length).toBe(1)
		expect(injected.some((t) => t.includes("broken"))).toBe(false)
		const record = store.get(`todos/${sid}`) as { todos?: Array<{ content?: string }> } | undefined
		expect(record?.todos?.map((t) => t.content)).toContain("fresh-list")
		expect(record?.todos?.map((t) => t.content)).not.toContain("broken")
	})

	test("a failed todowrite drops its buffered input; a later call captures only its own list", async () => {
		const sid = "ses_todoInput_failed-" + Date.now()
		const { injected, store } = await replay({
			sid,
			mode: "service",
			turns: [
				{
					text: "failed write",
					pre: [
						{ type: "session.tool.called", data: { id: "call_a", tool: "todowrite" } },
						{
							type: "session.tool.input.started",
							data: { assistantMessageID: "msg_a", callID: "call_a", name: "todowrite" },
						},
						{
							type: "session.tool.input.delta",
							data: {
								assistantMessageID: "msg_a",
								callID: "call_a",
								delta: JSON.stringify({ todos: [{ content: "stale-chunk", status: "pending" }] }),
							},
						},
						{ type: "session.tool.failed", data: { id: "call_a" } },
					],
				},
				{
					text: "working on it",
					pre: streamedTodowrite("call_b", [{ content: "fresh-list", status: "pending" }]),
					waitFor: FIRE_1,
				},
			],
			todos: [],
		})
		expect(injected.filter((t) => t.includes("fresh-list")).length).toBe(1)
		expect(injected.some((t) => t.includes("stale-chunk"))).toBe(false)
		const record = store.get(`todos/${sid}`) as { todos?: Array<{ content?: string }> } | undefined
		expect(record?.todos?.map((t) => t.content)).toEqual(["fresh-list"])
	})

	test("event-surface instrumentation records observed payload keys and types once per event name", async () => {
		const sid = "ses_todoInput_surface-" + Date.now()
		const { store } = await replay({
			sid,
			mode: "service",
			turns: [{ text: "idle turn" }],
			todos: [],
		})
		const surfaceKey = [...store.keys()].find((k) => k.startsWith("event-surface/"))
		expect(surfaceKey).toBeDefined()
		const surface = store.get(surfaceKey!) as Record<string, { keys?: string[]; types?: Record<string, string> }>
		expect(Object.keys(surface).length).toBeGreaterThanOrEqual(2)
		const idleEntry = surface["session.idle"]
		expect(idleEntry).toBeDefined()
		expect(idleEntry.keys).toContain("sessionID")
		expect(idleEntry.types?.sessionID).toBe("string")
	})
})

// Host v2.6.6 schema (packages/schema/src/session-event.ts): session.tool.called
// carries {sessionID, assistantMessageID, id, input: Record, executed, native?} —
// the parsed input record — and the todowrite input is exactly {todos: [...]}.
// The event may carry no tool-name field at all, so a capture gate on this
// surface must be shape-based. This path matters when the input stream is
// ephemeral and never delivered to plugins.
describe("todo capture from session.tool.called input", () => {
	const calledTodowrite = (callId: string, todos: unknown[]) => [
		{
			type: "session.tool.called",
			data: { assistantMessageID: "msg_a", id: callId, input: { todos }, executed: true },
		},
		{ type: "session.tool.success", data: { id: callId } },
	]

	test("service mode: called input todos populate the cache without any input stream", async () => {
		const sid = "ses_todoCalled_service-" + Date.now()
		const { injected, store } = await replay({
			sid,
			mode: "service",
			turns: [
				{
					text: "working on it",
					pre: calledTodowrite("call_1", [{ content: "from-called", status: "pending" }]),
					waitFor: FIRE_1,
				},
			],
			todos: [],
		})
		expect(injected[0]).toContain("from-called")
		const record = store.get(`todos/${sid}`) as { todos?: Array<{ content?: string }> } | undefined
		expect(record?.todos?.map((t) => t.content)).toContain("from-called")
	})
})
