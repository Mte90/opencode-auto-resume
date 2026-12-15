import { describe, test, expect } from "bun:test"
import plugin from "./index"
import { capturePluginLogs } from "./test-utils"

/** Unique per test FILE: bun runs every file in one process, so two files
 *  starting their counters at 0 derive the SAME tmpdir log path and read each
 *  other's writes. Discovered 2026-10-10 while chasing suite flakiness. */
const LOG_SALT = "IndexDupProgressTest"

/**
 * v2: silent tool completions defeat the exact-duplicate skip.
 *
 * The in-memory skip promises "identical text and zero model progress" but
 * measured only assistant-text growth plus in-flight tools: a tool that
 * RAN SILENTLY (completed, no text) left no trace, so the second identical
 * prod was suppressed and the only recovery never fired. Tool completions
 * (success/failed) and shell exits since the last prod now count as
 * progress — the skip requires all three quiet.
 */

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

const ev = (type: string, data: Record<string, unknown> = {}) => ({ type, data: { sessionID: SID, ...data } })

async function setup(extraEvents: Array<{ at: number; event: any }>, waitMs: number): Promise<any> {
	const injected: Array<{ text?: string }> = []
	const stream = makeEventStream()
	const capture = capturePluginLogs()

	const ctx: any = {
		app: { name: "opencode", version: "2.0.27", channel: "stable" },
		event: stream,
		options: {
			registryScope: LOG_SALT,
			chunkTimeoutMs: 50,
			gracePeriodMs: 0,
			checkIntervalMs: 20,
			warmupMs: 0,
			baseBackoffMs: 1,
			maxBackoffMs: 2,
			maxRetries: 12,
			// Open-ended lifetime budget: this test exercises the exact-duplicate
			// skip gate, not the lifetime cap. With 20ms ticks the default cap
			// of 9 burns in ~230ms — before the tool event below — and the
			// session stands down no matter what the skip does (2026-10-15).
			lifetimeMaxContinues: 99,
			loopMaxContinues: 99,
			injectIntervalMs: 0,
			continuePrompt: "go",
			debug: false,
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
		storage: { get: async () => ({ todos: [] }), set: async () => {}, remove: async () => {} },
		tool: { transform: async (cb: any) => (cb({ add: () => {} }), { dispose() {} }), list: async () => [] },
	}

	const cleanup = await (plugin as any).setup(ctx)
	const started = Date.now()
	let extraIdx = 0
	stream.push(ev("session.execution.started"))
	await wait(10)
	while (Date.now() - started < waitMs) {
		while (extraIdx < extraEvents.length && Date.now() - started >= extraEvents[extraIdx].at) {
			stream.push(extraEvents[extraIdx].event)
			extraIdx++
		}
		await wait(10)
	}
	await wait(50)
	capture.stop()
	;(cleanup as (() => void) | undefined)?.()
	return { injected }
}

describe("v2: silent tool completions defeat the exact-duplicate skip", () => {
	test("a tool that ran silently between prods re-arms the stall prod", async () => {
		// Attempt 1 sends "go". A tool COMPLETES with no text — modelled as
		// success-without-called (the start predates plugin load, so no
		// in-flight window ever opens and the duplicate check is the only
		// thing standing between the next stall and its prod). Pre-fix the
		// next identical prod was suppressed as no-progress and recovery
		// died after one shot; post-fix the completion counts as progress.
		// Fired at 100ms: late enough to land mid-ladder (first prod ~60ms),
		// early enough to beat the lifetime-cap burn (~230ms at 20ms ticks).
		// The 900ms window is part of the test's contract, not a fragile
		// wait: the assertions are scoped to the first ladder cycle, and a
		// longer window admits later-rung prods with different text (the
		// control test showed a second injection between 900ms and 5s).
		const { injected } = await setup(
			[{ at: 100, event: ev("session.tool.success", { tool: "read", id: "c1" }) }],
			900,
		)
		expect(injected.length).toBeGreaterThanOrEqual(2)
		expect(injected.every((i: any) => i.text === "go")).toBe(true)
	})

	test("CONTROL: no intervening work stays suppressed", async () => {
		// Nothing happens between attempts: identical text, zero progress —
		// exactly one prod, as before. Window stays 900ms with the positive
		// test: both are scoped to the first ladder cycle.
		const { injected } = await setup([], 900)
		expect(injected).toHaveLength(1)
		expect(injected[0].text).toBe("go")
	})
})
