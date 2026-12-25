import { describe, test, expect } from "bun:test"
import plugin from "./index"
import { capturePluginLogs } from "./test-utils"

/** Unique per test FILE: bun runs every file in one process, so two files
 *  starting their counters at 0 derive the SAME tmpdir log path. */
const LOG_SALT = "IndexDeadCancelCapTest"

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const SID = "ses_parent"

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
						waiters.push((ev) =>
							resolve(ev === null ? { value: undefined, done: true } : { value: ev, done: false }),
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

const ev = (type: string, sid: string, data: Record<string, unknown> = {}) => ({ type, data: { sessionID: sid, ...data } })

const OPTIONS = {
	chunkTimeoutMs: 300,
	toolTextCheckDelayMs: 0,
	checkIntervalMs: 20,
	gracePeriodMs: 0,
	warmupMs: 0,
	baseBackoffMs: 1,
	maxBackoffMs: 2,
	maxRetries: 10,
	injectIntervalMs: 0,
	subagentWaitMs: 40,
	debug: false,
}

const userMessage = (text: string, at: number, id = "msg_u") => ({
	type: "user",
	id,
	time: { created: at },
	content: [{ type: "text", text }],
})

async function setup(history: Record<string, unknown[]>, extraOpts: Record<string, unknown> = {}): Promise<any> {
	const injected: Array<{ sid?: string; text?: string }> = []
	const stream = makeEventStream()
	const capture = capturePluginLogs()
	let active = true

	const ctx: any = {
		app: { name: "opencode", version: "2.0.27", channel: "stable" },
		event: stream,
		options: { ...OPTIONS, registryScope: LOG_SALT, ...extraOpts },
		session: {
			context: async (a: any) => history[a?.sessionID ?? SID] ?? [],
			active: async () => (active ? { [SID]: {} } : {}),
			interrupt: async () => ({}),
			synthetic: async (a: any) => (injected.push({ sid: a?.sessionID, text: a?.text }), {}),
			prompt: async (a: any) => (injected.push({ sid: a?.sessionID, text: a?.text }), {}),
		},
		client: {
			session: {
				get: async ({ path }: any) => ({ data: { id: path?.id } }),
				list: async () => ({ data: [{ id: SID }] }),
			},
		},
		storage: { get: async () => ({ todos: [] }), set: async () => {}, remove: async () => {} },
		tool: { transform: async (cb: any) => (cb({ add: () => {} }), { dispose() {} }), list: async () => [] },
	}

	const cleanup = await (plugin as any).setup(ctx)
	await wait(60)
	return { injected, cleanup, capture, streamRef: stream, history, setActive: (v: boolean) => { active = v } }
}

async function teardown(h: any) {
	;(h.cleanup as (() => void) | undefined)?.()
	h.capture.stop()
}

const push = (h: any, type: string, sid: string, data: Record<string, unknown> = {}) => h.streamRef.push(ev(type, sid, data))

const realNow0 = Date.now
async function waitForLog(capture: any, needle: string, timeoutMs = 5000): Promise<boolean> {
	const deadline = realNow0() + timeoutMs
	for (;;) {
		if (capture.lines.join("\n").includes(needle)) return true
		if (realNow0() >= deadline) return false
		await wait(25)
	}
}

async function waitForCount(h: any, min: number, timeoutMs = 8000): Promise<boolean> {
	const deadline = realNow0() + timeoutMs
	while (realNow0() < deadline) {
		if (h.injected.filter((i: any) => i.sid === SID).length >= min) return true
		await wait(50)
	}
	return h.injected.filter((i: any) => i.sid === SID).length >= min
}

/** Advance the plugin's Date.now() by `ms` without waiting in real time.
 *  Timers still run on the real clock; only the plugin's clock moves. */
function makeClock() {
	const realNow = Date.now
	let offset = 0
	Date.now = () => realNow() + offset
	return {
		advance(ms: number) {
			offset += ms
		},
		restore() {
			Date.now = realNow
		},
	}
}

describe("v2: fused stall-detection interval is capped at 15 minutes", () => {
	test("after 3 episode refires the 4th stall fires at the cap, not at x8 backoff", async () => {
		// Long test: three recovery cycles polled on real timers.
		const now = Date.now()
		const history: Record<string, unknown[]> = {
			[SID]: [userMessage("go", now - 60_000, "msg_u1")],
		}
		// chunkTimeout 200s: uncapped thresholds are 200s, 400s, 800s, 1600s.
		// The cap (900s) sits between the 3rd and 4th uncapped thresholds.
		const h = await setup(history, { chunkTimeoutMs: 200_000, debug: true })
		const clock = makeClock()
		try {
			push(h, "session.execution.started", SID)
			// Wait for a fresh busy-silent tick after the push: a tick only
			// logs busy-silent for a busy session, so this proves the event
			// pump processed `started` (markBusy stamps lastActivityAt).
			// Waiting on the "idle/unknown -> busy" log is not enough — that
			// line already exists from setup's first checkActiveSessions.
			const beforeLines = h.capture.lines.length
			{
				const deadline = realNow0() + 4000
				while (realNow0() < deadline && !h.capture.lines.slice(beforeLines).some((l) => l.includes("busy-silent"))) {
					await wait(20)
				}
				expect(h.capture.lines.slice(beforeLines).some((l) => l.includes("busy-silent"))).toBe(true)
			}
			const stall = async (advance: number) => {
				const before = h.injected.filter((i: any) => i.sid === SID).length
				clock.advance(advance)
				expect(await waitForCount(h, before + 1, 8000)).toBe(true)
			}
			// Prime: the first stall path learns the user message and touches
			// lastActivityAt, so its inject is declined once ("still busy and
			// live at inject time"). Wait it out, then a second advance lands.
			clock.advance(210_000)
			await wait(600)
			expect(h.injected.filter((i: any) => i.sid === SID)).toHaveLength(0)
			await stall(210_000)
			// Three progress cycles: a successful tool between refires raises
			// episodeRefires 0->1->2->3, doubling the fuse each time. Without
			// progress the fuse never doubles and the cap cannot bind.
			await stall(210_000)
			push(h, "session.tool.success", SID, { id: "call_1" })
			await wait(30)
			await stall(410_000)
			push(h, "session.tool.success", SID, { id: "call_2" })
			await wait(30)
			await stall(810_000)
			push(h, "session.tool.success", SID, { id: "call_3" })
			await wait(30)
			// 4th stall: silence crosses the 900s cap but not the uncapped
			// 1600s threshold. Capped: fires. Uncapped: still waiting.
			await stall(950_000)
			// The 950s stall above was still on fuse x4 (800s). The third
			// progress cycle raised episodeRefires to 3 (fuse x8, uncapped
			// 1600s); this advance only fires under the 900s cap.
			await stall(950_000)
		} finally {
			clock.restore()
			await teardown(h)
		}
	}, 40000)
})
