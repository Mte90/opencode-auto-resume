import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { chmod, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "./index"
import { capturePluginLogs } from "./test-utils"

// Guard: the execution.started busy-handler wipe (the ownRung walk) must
// classify an injection carrying the durable `auto-resume:` description as
// our own prompt, even when its body matches no known prompt shape. Wiping
// lifetimeContinues/emptyIdleNudged on it would re-open a finished episode
// and double-nudge — same class as the noteInboundUserMessage own-desc fix.

const LOG_SALT = "IndexBusyOwnDesc"

let tempHome = ""
let prevHome: string | undefined
let prevState: string | undefined
let prevXdg: string | undefined
let prevConfig: string | undefined

const SID = "ses_busy_own_desc"
const COUNTER_PREFIX = "resume-counters/"

beforeAll(async () => {
	tempHome = await mkdtemp(join(tmpdir(), "oc-ar-busy-own-desc-"))
	prevHome = process.env.HOME
	prevState = process.env.XDG_STATE_HOME
	prevXdg = process.env.XDG_CONFIG_HOME
	prevConfig = process.env.OPENCODE_CONFIG_DIR
	process.env.HOME = tempHome
	process.env.XDG_STATE_HOME = join(tempHome, ".local", "state")
	process.env.XDG_CONFIG_HOME = join(tempHome, ".config")
	process.env.OPENCODE_CONFIG_DIR = join(tempHome, ".config", "opencode")
	await chmod(tempHome, 0o700)
})

afterAll(async () => {
	if (prevHome === undefined) delete process.env.HOME
	else process.env.HOME = prevHome
	if (prevState === undefined) delete process.env.XDG_STATE_HOME
	else process.env.XDG_STATE_HOME = prevState
	if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME
	else process.env.XDG_CONFIG_HOME = prevXdg
	if (prevConfig === undefined) delete process.env.OPENCODE_CONFIG_DIR
	else process.env.OPENCODE_CONFIG_DIR = prevConfig
	if (tempHome) await rm(tempHome, { recursive: true, force: true })
})

afterEach(() => {
	try {
		;(globalThis as any).__opencodeAutoResumeV2Registry = undefined
	} catch {}
})

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

function makeEventStream() {
	const queue: any[] = []
	const waiters: Array<(ev: any) => void> = []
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
	maxRetries: 3,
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

async function setup(history: Record<string, unknown[]>): Promise<any> {
	const injected: Array<{ sid?: string; text?: string }> = []
	const removes: string[] = []
	const stream = makeEventStream()
	const capture = capturePluginLogs()

	const ctx: any = {
		app: { name: "opencode", version: "2.0.27", channel: "stable" },
		event: stream,
		options: { ...OPTIONS, registryScope: LOG_SALT },
		session: {
			context: async (a: any) => history[a?.sessionID ?? SID] ?? [],
			active: async () => ({ [SID]: {} }),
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
		storage: {
			get: async () => ({ todos: [] }),
			set: async () => {},
			remove: async (k: any) => {
				removes.push(String(k))
			},
		},
		tool: { transform: async () => ({ dispose() {} }), list: async () => [] },
	}

	const cleanup = await (plugin as any).setup(ctx)
	await wait(60)
	return { injected, removes, cleanup, capture, streamRef: stream, history }
}

async function teardown(h: any) {
	;(h.cleanup as (() => void) | undefined)?.()
	h.capture.stop()
}

const push = (h: any, type: string, sid: string, data: Record<string, unknown> = {}) => h.streamRef.push(ev(type, sid, data))

async function waitFor(what: () => boolean, budgetMs = 4000): Promise<boolean> {
	const deadline = Date.now() + budgetMs
	while (Date.now() < deadline) {
		if (what()) return true
		await wait(10)
	}
	return what()
}

const counterWipes = (h: any) => h.removes.filter((k: string) => k.startsWith(COUNTER_PREFIX)).length

describe("busy-handler wipe: durable-description injections are own prompts", () => {
	test("a described injection after the inject does not wipe the counter record", async () => {
		const h = await setup({ [SID]: [userMessage("go", Date.now() - 60_000, "msg_u1")] })
		push(h, "session.execution.started", SID)
		expect(await waitFor(() => h.injected.length >= 1, 5000)).toBe(true)
		const baseline = counterWipes(h)
		// Lands AFTER lastInjectAt with a body matching no OWN_PROMPT_SHAPES:
		// only the durable description can identify it as our own prompt.
		h.history[SID].push({
			id: "u_desc",
			role: "user",
			time: { created: Date.now() },
			text: "please also review the docs",
			description: "auto-resume: continue — stalled (attempt 1/3 (retry #1); idle).",
		})
		push(h, "session.execution.started", SID)
		await wait(300)
		const wipes = counterWipes(h)
		await teardown(h)
		expect(wipes).toBe(baseline)
	})

	test("a genuine user message after the inject does wipe the counter record (control)", async () => {
		const h = await setup({ [SID]: [userMessage("go", Date.now() - 60_000, "msg_u1")] })
		push(h, "session.execution.started", SID)
		expect(await waitFor(() => h.injected.length >= 1, 5000)).toBe(true)
		const baseline = counterWipes(h)
		h.history[SID].push({
			id: "u_real",
			role: "user",
			time: { created: Date.now() },
			text: "please also review the docs",
		})
		push(h, "session.execution.started", SID)
		const grew = await waitFor(() => counterWipes(h) > baseline, 3000)
		await teardown(h)
		expect(grew).toBe(true)
	})
})
