import { describe, test, expect } from "bun:test"
import plugin from "./index"
import { capturePluginLogs } from "./test-utils"

// I1 regression (2026-12-05 report): the first nudge of an episode read retry #2.
// Root cause: a genuine user message that lands just before a compaction is
// folded into the summary and no longer returned by session.context(), so the
// episode-reset never runs and workRetries/resumeAttempts carry into the next
// claim. Second defect: the durable resume-counters record was only removed on
// a reset; when storage.remove is unavailable/fails it keeps a stale high value
// that a reload restores.
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const SID = "ses_i1_probe"

function makeEventStream() {
	const queue: any[] = []
	const waiters: ((ev: any) => void)[] = []
	let closed = false
	const stream = {
		push(ev: any) { if (waiters.length) waiters.shift()!(ev); else queue.push(ev) },
		close() { closed = true; while (waiters.length) waiters.shift()!(null) },
		subscribe: () => stream,
		[Symbol.asyncIterator]() {
			return {
				next: () => new Promise((resolve) => {
					if (queue.length) return resolve({ value: queue.shift(), done: false })
					if (closed) return resolve({ value: undefined, done: true })
					waiters.push((ev) => resolve(ev === null ? { value: undefined, done: true } : { value: ev, done: false }))
				}),
				return: () => { closed = true; return Promise.resolve({ value: undefined, done: true }) },
			}
		},
	}
	return stream
}

const ev = (type: string, sid: string, data: Record<string, unknown> = {}) => ({ type, data: { sessionID: sid, ...data } })
const retryOf = (t?: string) => { const m = /retry #(\d+)/.exec(t ?? ""); return m ? Number(m[1]) : null }

async function waitFor(what: () => boolean, budgetMs = 4000): Promise<boolean> {
	const deadline = Date.now() + budgetMs
	while (Date.now() < deadline) { if (what()) return true; await wait(10) }
	return what()
}

async function setup(historyRef: { current: any[] }): Promise<any> {
	const injected: Array<{ text?: string }> = []
	const stream = makeEventStream()
	const capture = capturePluginLogs()
	const ctx: any = {
		app: { name: "opencode", version: "2.0.27", channel: "stable" },
		event: stream,
		options: {
			registryScope: `i1-${Math.random()}`,
			chunkTimeoutMs: 60,
			checkIntervalMs: 20,
			gracePeriodMs: 0,
			warmupMs: 0,
			baseBackoffMs: 1,
			maxBackoffMs: 2,
			maxRetries: 3,
			loopMaxContinues: 99,
			injectIntervalMs: 0,
			shareWatchState: false,
			debug: true,
		},
		session: {
			context: async () => historyRef.current,
			active: async () => ({}),
			interrupt: async () => ({}),
			synthetic: async (a: any) => (injected.push({ text: a?.text }), {}),
			prompt: async (a: any) => (injected.push({ text: a?.text }), {}),
		},
		client: {
			session: {
				get: async ({ path }: any) => ({ data: { id: path?.id } }),
				list: async () => ({ data: [{ id: SID }] }),
				message: { list: async () => historyRef.current },
			},
		},
		storage: { get: async () => null, set: async () => {}, remove: async () => {} },
		tool: { transform: async (cb: any) => (cb({ add: () => {} }), { dispose() {} }), list: async () => [] },
	}
	const cleanup = await (plugin as any).setup(ctx)
	await wait(50)
	return { injected, cleanup, capture, streamRef: stream }
}

const FAIL = { error: { type: "provider.invalid-request", message: "streaming error" } }

describe("I1 counter carry-over", () => {
	test("user message folded into a compaction summary still resets the episode", async () => {		const now = Date.now()
		const historyRef = { current: [] as any[] }
		const h = await setup(historyRef)
		try {
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h.injected.length >= 1)
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			// The user's genuine message is in history right before compaction ...
			historyRef.current = [
				{ role: "user", id: "msg_user_continue", time: { created: now - 5000 }, content: [{ type: "text", text: "continue" }] },
			]
			h.streamRef.push(ev("session.compaction.started", SID))
			await wait(30)
			// ... and compaction replaces it with a summary. The post-compaction
			// view carries nothing newer than what the plugin already saw, so
			// ONLY the read at compaction.started can recover the episode.
			historyRef.current = []
			h.streamRef.push(ev("session.compaction.ended", SID))
			await waitFor(() => h.injected.length >= 2)
			const retries = h.injected.map((i) => retryOf(i.text)).filter((n) => n !== null)
			expect(retries.length).toBeGreaterThanOrEqual(2)
			expect(retries[1]).toBe(1)
		} finally {
			h.cleanup?.(); h.capture.stop()
		}
	})
})
