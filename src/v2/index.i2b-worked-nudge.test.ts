import { describe, test, expect } from "bun:test"
import plugin from "./index"
import { capturePluginLogs } from "./test-utils"

// I2 regression (2026-12-06 report): two delivered nudges both read retry #1
// with no user message between, on the deployed build.
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const SID = "ses_i2b_probe"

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

async function waitFor(what: () => boolean, budgetMs = 3000): Promise<boolean> {
	const deadline = Date.now() + budgetMs
	while (Date.now() < deadline) { if (what()) return true; await wait(10) }
	return what()
}

async function setup(historyRef: { current: any[] }, storage?: any, extraOpts: Record<string, unknown> = {}): Promise<any> {
	const injected: Array<{ text?: string }> = []
	const stream = makeEventStream()
	const capture = capturePluginLogs()
	const ctx: any = {
		app: { name: "opencode", version: "2.0.27", channel: "stable" },
		event: stream,
		options: {
			registryScope: `i2b-${Math.random()}`,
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
			...extraOpts,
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
		storage: storage ?? { get: async () => null, set: async () => {}, remove: async () => {} },
		tool: { transform: async (cb: any) => (cb({ add: () => {} }), { dispose() {} }), list: async () => [] },
	}
	const cleanup = await (plugin as any).setup(ctx)
	await wait(50)
	return { injected, cleanup, capture, streamRef: stream }
}

const FAIL = { error: { type: "provider.invalid-request", message: "streaming error" } }

describe("I2 retry ordinal across a worked nudge", () => {
	test("second delivered nudge after model work reads #2", async () => {
		const now = Date.now()
		const historyRef = { current: [] as any[] }
		const h = await setup(historyRef)
		try {
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h.injected.length >= 1)
			// our nudge starts its turn
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			// the model works: text deltas + a tool success
			h.streamRef.push(ev("session.text.delta", SID, { assistantMessageID: "m1", delta: "working on it" }))
			h.streamRef.push(ev("session.tool.success", SID, { tool: "read", id: "call_1" }))
			await wait(10)
			h.streamRef.push(ev("session.idle", SID))
			await wait(10)
			// then the step fails again
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h.injected.length >= 2)
			const retries = h.injected.map((i) => retryOf(i.text)).filter((n) => n !== null)
			expect(retries.length).toBeGreaterThanOrEqual(2)
			expect(retries[1]).toBe(2)
		} finally {
			h.cleanup?.(); h.capture.stop()
		}
	})

	test("watch replaced during backoff: next claim continues on the live watch", async () => {
		const historyRef = { current: [] as any[] }
		const h = await setup(historyRef, undefined, { baseBackoffMs: 300, maxBackoffMs: 300 })
		try {
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await wait(30)
			// Watch dropped and recreated while the claim timer is pending
			// (idle cleanup / revert in production, wid-proven 2026-12-08).
			h.streamRef.push(ev("session.deleted", SID))
			await wait(10)
			h.streamRef.push(ev("session.execution.started", SID))
			await waitFor(() => h.injected.some((i) => retryOf(i.text) !== null))
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h.injected.map((i) => retryOf(i.text)).filter((n) => n !== null).length >= 2)
			const retries = h.injected.map((i) => retryOf(i.text)).filter((n) => n !== null)
			expect(retries[1]).toBe(2)
		} finally {
			h.cleanup?.(); h.capture.stop()
		}
	})

	test("claim adopts a newer durable record when memory lost the ordinal", async () => {
		const now = Date.now()
		const historyRef = { current: [] as any[] }
		let record: any = null
		const storage = {
			get: async () => record,
			set: async () => {},
			remove: async () => {},
		}
		const h = await setup(historyRef, storage)
		try {
			// A previous delivered nudge persisted the ordinal; this process's
			// memory no longer has it (the silent-loss case).
			record = { v: 1, workRetries: 1, resumeAttempts: 0, at: now + 1000 }
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h.injected.length >= 1)
			const first = retryOf(h.injected[0]?.text)
			// The ordinal continues; it does not restart at #1.
			expect(first).toBe(2)
		} finally {
			h.cleanup?.(); h.capture.stop()
		}
	})

	test("own nudge read back with a leading newline does not reset the episode", async () => {
		const historyRef = { current: [] as any[] }
		const kv = new Map<string, any>()
		const storage = {
			get: async (k: string) => kv.get(k) ?? null,
			set: async (k: string, v: any) => { kv.set(k, v) },
			remove: async (k: string) => { kv.delete(k) },
		}
		const h = await setup(historyRef, storage)
		try {
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h.injected.length >= 1)
			const firstText = h.injected.map((i) => i.text).find((t) => retryOf(t) === 1)
			expect(firstText).toBeTruthy()
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			// History read-back joins parts with a leading newline (observed
			// shape behind the 2026-12-07 break): the shape/text own-checks
			// must not depend on it.
			historyRef.current = [
				{ role: "user", id: "msg_nudge1", time: { created: Date.now() }, content: [{ type: "text", text: "\n" + firstText }] },
			]
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h.injected.map((i) => retryOf(i.text)).filter((n) => n !== null).length >= 2)
			const retries = h.injected.map((i) => retryOf(i.text)).filter((n) => n !== null)
			expect(retries[1]).toBe(2)
		} finally {
			h.cleanup?.(); h.capture.stop()
		}
	})

	test("claim ignores a durable record older than the newest user message", async () => {
		const now = Date.now()
		const historyRef = { current: [] as any[] }
		let record: any = null
		const storage = {
			get: async () => record,
			set: async () => {},
			remove: async () => {}, // a failing remove leaves the old record behind
		}
		const h = await setup(historyRef, storage)
		try {
			record = { v: 1, workRetries: 5, resumeAttempts: 0, at: now - 60000 }
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			// The user speaks: episode boundary, even though the record survived.
			historyRef.current = [
				{ role: "user", id: "msg_u1", time: { created: now - 1000 }, content: [{ type: "text", text: "new request" }] },
			]
			h.streamRef.push(ev("session.idle", SID))
			await wait(30)
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h.injected.some((i) => retryOf(i.text) !== null))
			// the idle event's bare continue has no retry number; take the stall nudge
			const retries = h.injected.map((i) => retryOf(i.text)).filter((n) => n !== null)
			expect(retries[0]).toBe(1)
		} finally {
			h.cleanup?.(); h.capture.stop()
		}
	})
})
