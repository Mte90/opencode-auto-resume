import { describe, test, expect } from "bun:test"
import plugin from "./index"
import { capturePluginLogs } from "./test-utils"

// I2 regression: two consecutive session.step.failed recoveries in one
// episode must read retry #1 then #2 — never restart at #1.
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const SID = "ses_i2_probe"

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

async function setup(scope: string, extraOpts: Record<string, unknown> = {}, storage?: any): Promise<any> {
	const injected: Array<{ text?: string }> = []
	const stream = makeEventStream()
	const capture = capturePluginLogs()
	const ctx: any = {
		app: { name: "opencode", version: "2.0.27", channel: "stable" },
		event: stream,
		options: {
			registryScope: scope,
			chunkTimeoutMs: 600_000, // park silence stalls; failure-driven only
			toolTextCheckDelayMs: 0,
			checkIntervalMs: 600_000,
			gracePeriodMs: 0,
			warmupMs: 0,
			baseBackoffMs: 1,
			maxBackoffMs: 2,
			maxRetries: 3,
			loopMaxContinues: 99,
			injectIntervalMs: 0,
			subagentWaitMs: 40,
			shareWatchState: true,
			debug: true,
			...extraOpts,
		},
		session: {
			context: async () => [],
			active: async () => ({}),
			interrupt: async () => ({}),
			synthetic: async (a: any) => (injected.push({ text: a?.text }), {}),
			prompt: async (a: any) => (injected.push({ text: a?.text }), {}),
		},
		client: {
			session: {
				get: async ({ path }: any) => ({ data: { id: path?.id } }),
				list: async () => ({ data: [{ id: SID }] }),
				message: { list: async () => [] },
			},
		},
		storage: storage ?? { get: async () => null, set: async () => {}, remove: async () => {} },
		tool: { transform: async (cb: any) => (cb({ add: () => {} }), { dispose() {} }), list: async () => [] },
	}
	const cleanup = await (plugin as any).setup(ctx)
	await wait(50)
	return { injected, cleanup, capture, streamRef: stream }
}

const retryOf = (t?: string) => { const m = /retry #(\d+)/.exec(t ?? ""); return m ? Number(m[1]) : null }

const FAIL = { error: { type: "provider.invalid-request", message: "streaming error" } }

describe("I2 counter loss", () => {
	test("consecutive session.step.failed, no reload, no genuine user: retry #1 then #2", async () => {
		const h = await setup("i2-repro-noreload", {}, undefined)
		try {
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h.injected.length >= 1)
			// real opencode: our own injected nudge starts a turn, then fails again
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h.injected.length >= 2)
			const retries = h.injected.map((i) => retryOf(i.text)).filter((n) => n !== null)
			console.log("RETRIES(noreload):", JSON.stringify(retries))
			expect(retries.slice(0, 2)).toEqual([1, 2])
		} finally {
			h.cleanup?.(); h.capture.stop()
		}
	})

	test("persisted workRetries survives provider-retry execution.started (not wiped, not reset)", async () => {
		// window-2 shape: a provider retry scheduled by opencode fires
		// session.execution.started with selfRecovery=false and providerRetryFresh=true
		// (ownRung=false). The workRetries ordinal must NOT be wiped in memory
		// (8fd3404) and the persisted resume-counters record must NOT be removed,
		// or a reload restores retry #1.
		const kv = new Map<string, any>()
		const storage = {
			get: async (k: string) => kv.get(k) ?? null,
			set: async (k: string, v: any) => { kv.set(k, v) },
			remove: async (k: string) => { kv.delete(k) },
		}
		const h = await setup("i2-provider-retry", {}, storage)
		try {
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			h.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h.injected.length >= 1)
			// own injected nudge turn starts (clears selfRecovery)
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			// provider schedules its own retry, then starts a turn
			h.streamRef.push(ev("session.retry.scheduled", SID, { error: { type: "retryable", message: "streaming" } }))
			await wait(10)
			h.streamRef.push(ev("session.execution.started", SID))
			await wait(20)
			const counterKey = `resume-counters/${SID}`
			const rec = kv.get(counterKey)
			console.log("KV after provider-retry:", JSON.stringify(rec))
			// in-memory + persisted ordinal must still be 1, not wiped to 0
			expect(rec).toBeTruthy()
			expect(rec.workRetries).toBe(1)
		} finally { h.cleanup?.(); h.capture.stop() }
	})

	test("retry ordinal survives plugin reload + persisted restore", async () => {
		// shared in-memory map across setups + persisted kv, like production reload
		const kv = new Map<string, any>()
		const storage = {
			get: async (k: string) => kv.get(k) ?? null,
			set: async (k: string, v: any) => { kv.set(k, v) },
			remove: async (k: string) => { kv.delete(k) },
		}
		const scope = "i2-repro-reload"
		const h1 = await setup(scope, {}, storage)
		try {
			h1.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
			h1.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h1.injected.length >= 1)
			h1.streamRef.push(ev("session.execution.started", SID))
			await wait(10)
		} finally { h1.cleanup?.(); h1.capture.stop() }
		// reload: new setup, same scope + same persisted storage
		const h2 = await setup(scope, {}, storage)
		try {
			h2.streamRef.push(ev("session.step.failed", SID, FAIL))
			await waitFor(() => h2.injected.length >= 1)
			const retries = h2.injected.map((i) => retryOf(i.text)).filter((n) => n !== null)
			console.log("RETRIES(reload):", JSON.stringify(retries), "kv:", JSON.stringify([...kv.entries()]))
			expect(retries.slice(0, 1)).toEqual([2])
		} finally { h2.cleanup?.(); h2.capture.stop() }
	})
})

async function waitFor(what: () => boolean, budgetMs = 3000): Promise<boolean> {
	const deadline = Date.now() + budgetMs
	while (Date.now() < deadline) { if (what()) return true; await wait(10) }
	return what()
}
