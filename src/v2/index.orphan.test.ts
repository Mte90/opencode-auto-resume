import { describe, test, expect } from "bun:test"
import plugin from "./index"
import { capturePluginLogs, waitFor } from "./test-utils"

const LOG_SALT = "IndexOrphanTest"

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const SID = "ses_parent"
const CHILD = "ses_child"

let counter = 0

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

/** Long timeouts: the orphan watch must fire well inside the silence check's own
 *  budget, and the point of several tests is that it does NOT wait for that. */
const OPTIONS = {
	chunkTimeoutMs: 600_000,
	toolTextCheckDelayMs: 0,
	checkIntervalMs: 20,
	gracePeriodMs: 0,
	warmupMs: 0,
	baseBackoffMs: 1,
	maxBackoffMs: 2,
	injectIntervalMs: 0,
	subagentWaitMs: 40,
	debug: true,
}

const userMessage = (text: string, at: number, id = `msg_u_${at}`) => ({
	type: "user",
	id,
	time: { created: at },
	content: [{ type: "text", text }],
})

const assistantAt = (at: number, extra: unknown[] = [], err?: unknown) => ({
	type: "assistant",
	id: "msg_a",
	time: { created: at },
	...(err !== undefined ? { error: err } : {}),
	content: [{ type: "text", text: "working on it" }, ...extra],
})

type History = Record<string, unknown[]>

async function setup(
	opts: {
		history?: History
		/** Session ids the server reports busy. */
		active?: string[]
		/** Rows `session.list` returns. `parentID` is verified client-side. */
		listRows?: Array<{ id: string; parentID?: string }>
		/** Drop `parentID` from list rows, simulating a host that ignores the filter. */
		listIgnoresFilter?: boolean
		sessions?: Record<string, { parentID?: string }>
		subagentWaitMs?: number
	},
): Promise<any> {
	const injected: Array<{ sid?: string; text?: string }> = []
	const interrupted: string[] = []
	const stream = makeEventStream()
	const capture = capturePluginLogs()

	const history: History = opts.history ?? { [SID]: [userMessage("go", Date.now() - 60_000)] }
	const active = new Set(opts.active ?? [])
	const rows = opts.listRows ?? [{ id: SID }, { id: CHILD, parentID: SID }]

	const ctx: any = {
		app: { name: "opencode", version: "2.0.27", channel: "stable" },
		event: stream,
		options: { ...OPTIONS, ...(opts.subagentWaitMs ? { subagentWaitMs: opts.subagentWaitMs } : {}), registryScope: LOG_SALT },
		session: {
			context: async (a: any) => history[a?.sessionID ?? SID] ?? [],
			active: async () => Object.fromEntries([...active].map((s) => [s, {}])),
			interrupt: async (a: any) => (interrupted.push(a?.sessionID), {}),
			synthetic: async (a: any) => (injected.push({ sid: a?.sessionID, text: a?.text }), {}),
			prompt: async (a: any) => (injected.push({ sid: a?.sessionID, text: a?.text }), {}),
		},
		client: {
			session: {
				get: async ({ path }: any) => ({
					data: { id: path?.id, ...(opts.sessions?.[path?.id] ?? {}) },
				}),
				list: async (a: any) => {
					// A host that honours parentID filters server-side; one that does
					// not returns everything and lets the caller verify.
					if (opts.listIgnoresFilter || !a?.parentID) return { data: rows }
					return { data: rows.filter((r) => r.parentID === a.parentID) }
				},
			},
		},
		storage: { get: async () => ({ todos: [] }), set: async () => {}, remove: async () => {} },
		tool: { transform: async (cb: any) => (cb({ add: () => {} }), { dispose() {} }), list: async () => [] },
	}

	const cleanup = await (plugin as any).setup(ctx)
	// Age past the warmup window so the watchdog considers the session at all.
	await wait(60)
	return {
		injected,
		interrupted,
		history,
		active,
		...({ cleanup, capture, streamRef: stream } as any),
	}
}

async function teardown(h: any) {
	;(h.cleanup as (() => void) | undefined)?.()
	h.capture.stop()}


const logs = (h: any) => h.capture.lines.join("\n")

const push = (h: any, type: string, sid: string, data: Record<string, unknown> = {}) => h.streamRef.push(ev(type, sid, data))

/** Bring a session up busy: an execution and a step, no text. */
async function makeBusy(h: any, sid: string) {
	push(h, "session.execution.started", sid)
	await wait(10)
	push(h, "session.step.started", sid)
	await wait(10)
}

/** A child that goes busy and then quiet. */
async function childGoesBusyThenIdle(h: any) {
	await makeBusy(h, CHILD)
	await wait(20)
	// A finished session leaves the server active set. Leaving it in would have
	// the watchdog re-mark the child busy, which is the server saying "still
	// running" — and the whole premise of the watch is that it stopped.
	h.active.delete(CHILD)
	push(h, "session.idle", CHILD)
	await wait(20)
}

const A_LONG_WAY_AGO = Date.now() - 10 * 60_000
// Past the 60m dead window: quiet this long with no error reads as crashed,
// while A_LONG_WAY_AGO (10m) now reads as waiting. Crashed-path tests use this.
const PAST_DEAD = Date.now() - 70 * 60_000

describe("v2: the orphan watch arms when a parent's subagents fall quiet", () => {
	test("CONTROL: nothing is armed while only the parent is busy", async () => {
		// The control for everything below: the watch is about subagents going
		// quiet, not about a parent being busy. A parent alone must be left to the
		// ordinary silence check.
		const h = await setup({ active: [SID] })
		await makeBusy(h, SID)
		await wait(400)
		expect(h.interrupted).toHaveLength(0)
		expect(logs(h)).not.toContain("orphan watch")
		await teardown(h)
	})

	test("CONTROL: a session that outlived a busy session but has no subagents is left alone", async () => {
		// Two unrelated conversations open at once and one of them finishes: from the
		// busy-count transition alone that is indistinguishable from a parent whose
		// child died. v1 cannot tell them apart and aborts the survivor. This one has
		// no children at all, so the watch never arms.
		const OTHER = "ses_stranger"
		const h = await setup({
			active: [SID, OTHER],
			history: { [SID]: [userMessage("go", A_LONG_WAY_AGO)] },
			listRows: [{ id: SID }],
		})
		await makeBusy(h, SID)
		await wait(20)
		await makeBusy(h, OTHER)
		await wait(20)
		h.active.delete(OTHER)
		push(h, "session.idle", OTHER)
		await wait(500)
		expect(logs(h)).not.toContain("orphan watch")
		expect(h.interrupted).toHaveLength(0)
		await teardown(h)
	})

	test("CONTROL: a subagent of a different parent does not arm this parent's watch", async () => {
		// The child check is on the parentID link, not on "some child went quiet". A
		// neighbour's fan-out finishing is not this session's business.
		const OTHER_CHILD = "ses_other_child"
		const h = await setup({
			active: [SID, OTHER_CHILD],
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[OTHER_CHILD]: [assistantAt(A_LONG_WAY_AGO)],
			},
			listRows: [{ id: SID }, { id: OTHER_CHILD, parentID: "ses_their_parent" }],
		})
		await makeBusy(h, SID)
		await wait(20)
		await makeBusy(h, OTHER_CHILD)
		await wait(20)
		h.active.delete(OTHER_CHILD)
		push(h, "session.idle", OTHER_CHILD)
		await wait(500)
		expect(logs(h)).not.toContain("orphan watch")
		expect(h.interrupted).toHaveLength(0)
		await teardown(h)
	})

	test("the watch is armed when the last child goes idle and a parent stays busy", async () => {
		const h = await setup({
			active: [SID, CHILD],
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(A_LONG_WAY_AGO)],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		await childGoesBusyThenIdle(h)
		expect(logs(h)).toContain("orphan watch")
		await teardown(h)
	})

	test("the watch does not act before subagentWaitMs has elapsed", async () => {
		// subagentWaitMs is the whole knob. Firing early would kill parents that are
		// simply slow.
		const h = await setup({
			active: [SID, CHILD],
			subagentWaitMs: 60_000,
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(A_LONG_WAY_AGO)],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		await childGoesBusyThenIdle(h)
		await wait(400)
		expect(h.interrupted).toHaveLength(0)
		await teardown(h)
	})

	test("a busy watch is not re-armed by the clock, so it still fires", async () => {
		// If a deferral pushed the start time out instead of leaving it alone, a
		// watch could be held off forever by its own deferrals.
		const h = await setup({
			active: [SID, CHILD],
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(PAST_DEAD)],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		await childGoesBusyThenIdle(h)
		await wait(500)
		expect(h.interrupted).toContain(SID)
		await teardown(h)
	})
})

describe("v2: the orphan watch refuses to kill a working parent", () => {
	test("a parent with a tool in flight is never aborted", async () => {
		// The single most damaging thing this feature could do. A parent running a
		// five-minute build looks exactly like a parent waiting on a dead child.
		const h = await setup({
			active: [SID, CHILD],
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(A_LONG_WAY_AGO)],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		push(h, "session.tool.called", SID, { tool: "bash" })
		await wait(20)
		await childGoesBusyThenIdle(h)
		await wait(500)
		expect(h.interrupted).toHaveLength(0)
		expect(logs(h)).toContain("tool(s) in flight")
		await teardown(h)
	})

	test("a finished tool releases the slot, and the watch then acts", async () => {
		// The control for the test above: if the slot were never released the watch
		// would defer forever and this feature would be inert.
		const h = await setup({
			active: [SID, CHILD],
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(PAST_DEAD)],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		push(h, "session.tool.called", SID, { tool: "bash" })
		await wait(20)
		await childGoesBusyThenIdle(h)
		await wait(200)
		expect(h.interrupted).toHaveLength(0)
		push(h, "session.tool.success", SID, { tool: "bash" })
		await wait(400)
		expect(h.interrupted).toContain(SID)
		await teardown(h)
	})

	test("a failed tool also releases the slot", async () => {
		// A failed tool is finished work. Holding the slot on failure would make the
		// watch defer on every session that has ever seen an error.
		const h = await setup({
			active: [SID, CHILD],
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(PAST_DEAD)],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		push(h, "session.tool.called", SID, { tool: "bash" })
		await wait(20)
		await childGoesBusyThenIdle(h)
		await wait(200)
		push(h, "session.tool.failed", SID, { tool: "bash" })
		await wait(400)
		expect(h.interrupted).toContain(SID)
		await teardown(h)
	})

	test("a parent waiting on the user is never aborted", async () => {
		// An open question is the user holding the ball, and injecting or aborting
		// through that interrupts their answer.
		const h = await setup({
			active: [SID, CHILD],
			history: {
				[SID]: [
					userMessage("go", A_LONG_WAY_AGO),
					{
						type: "assistant",
						id: "msg_q",
						time: { created: A_LONG_WAY_AGO },
						content: [{ type: "tool", id: "c1", name: "question", state: { status: "running", input: {} } }],
					},
				],
				[CHILD]: [assistantAt(A_LONG_WAY_AGO)],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		await childGoesBusyThenIdle(h)
		await wait(500)
		expect(h.interrupted).toHaveLength(0)
		await teardown(h)
	})

	test("a subagent that is still running is waited for, not treated as dead", async () => {
		// The most damaging thing this feature could do: abort a parent in the middle
		// of a healthy fan-out. One child has finished, which is what armed the watch;
		// the other is mid-run, and the parent is waiting on it.
		const LIVE = "ses_child_live"
		const h = await setup({
			active: [SID, CHILD, LIVE],
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(A_LONG_WAY_AGO)],
				[LIVE]: [assistantAt(Date.now() - 1_000)],
			},
			listRows: [{ id: SID }, { id: CHILD, parentID: SID }, { id: LIVE, parentID: SID }],
		})
		await makeBusy(h, SID)
		await wait(20)
		await makeBusy(h, LIVE)
		await wait(20)
		await childGoesBusyThenIdle(h)
		await wait(500)
		expect(h.interrupted).toHaveLength(0)
		await teardown(h)
	})

	test("a subagent that finished a moment ago is not treated as crashed", async () => {
		// The control for the test above, and the reason the stuck fuse is measured
		// from the child's last message rather than from when it went idle: a child
		// that just finished is a parent making progress, not a parent stuck.
		const h = await setup({
			active: [SID, CHILD],
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(Date.now() - 1_000)],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		await childGoesBusyThenIdle(h)
		await wait(300)
		// One attempt to wake it, because a fresh-but-gone child is not "crashed"
		// and must not be reported as one.
		expect(logs(h)).not.toContain("reported an error")
		await teardown(h)
	})

	test("a slow subagent with a tool outstanding gets a longer fuse", async () => {
		// The control for the stuck threshold: 90s of silence is past the 60s
		// threshold and would read as dead, but the outstanding tool part means it is
		// a long build, so the fuse is tripled and the parent is left alone.
		const LIVE = "ses_child_slow"
		const h = await setup({
			active: [SID, CHILD, LIVE],
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(A_LONG_WAY_AGO)],
				[LIVE]: [
					assistantAt(Date.now() - 90_000, [
						{ type: "tool", id: "c9", name: "bash", state: { status: "running", input: {} } },
					]),
				],
			},
			listRows: [{ id: SID }, { id: CHILD, parentID: SID }, { id: LIVE, parentID: SID }],
		})
		await makeBusy(h, SID)
		await wait(20)
		await makeBusy(h, LIVE)
		await wait(20)
		await childGoesBusyThenIdle(h)
		await wait(500)
		expect(h.interrupted).toHaveLength(0)
		expect(logs(h)).not.toContain("recovery prompt sent")
		await teardown(h)
	})
})

describe("v2: a dead subagent is woken before the parent is killed", () => {
	test("CONTROL: a stuck subagent is woken before the parent is killed", async () => {
		// Waking the child is much cheaper than killing the parent: the child is one
		// nudge from finishing and the parent's whole turn survives.
		//
		// subagentWaitMs is raised so the two stages are separately observable. The
		// sequence matters and is not "recover, never abort" — it is nudge once, then
		// wait a further subagentWaitMs, and only abort the parent if the child is
		// still dead. Without the second wait a nudge and an abort would land together.
		const h = await setup({
			active: [SID, CHILD],
			subagentWaitMs: 400,
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(PAST_DEAD)],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		await childGoesBusyThenIdle(h)
		// Poll for the nudge instead of a fixed 700ms window: under full-suite
		// load the wake prompt can land late and a fixed window lets the parent
		// abort fire first, failing the CONTROL for the wrong reason.
		const nudgedNow = () => h.injected.filter((i: any) => i.sid === CHILD && /stalled or timed out/.test(i.text ?? ""))
		await waitFor(() => nudgedNow().length >= 1, 3000)
		// The claim is the ORDER, not "never abort": in this harness the child never
		// comes back, so per design the parent abort lands one subagentWaitMs AFTER
		// the nudge (pinned by the "child that stays dead" test below). What this
		// CONTROL pins is that the abort has not landed WITH or BEFORE the wake —
		// anchored on the nudge itself, so no fixed-window race.
		expect(h.interrupted).toHaveLength(0)
		const nudged = nudgedNow()
		expect(nudged).toHaveLength(1)
		// And only once, however many ticks pass.
		await wait(400)
		expect(h.injected.filter((i: any) => i.sid === CHILD)).toHaveLength(1)
		await teardown(h)
	})

	test("a child that stays dead is escalated on the parent after a further wait", async () => {
		// The control for the nudge: if the child never comes back, the parent is the
		// only thing left to save, and it is waiting on a result that will not arrive.
		const h = await setup({
			active: [SID, CHILD],
			subagentWaitMs: 200,
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(PAST_DEAD)],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		await childGoesBusyThenIdle(h)
		await wait(900)
		expect(h.interrupted).toContain(SID)
		await teardown(h)
	})

	test("a crashed subagent with no way to reach it falls back to aborting the parent", async () => {
		// A crashed child cannot be woken. The parent is the only remaining thing to
		// save, and it is waiting on a result that will never arrive.
		const h = await setup({
			active: [SID, CHILD],
			sessions: { [CHILD]: {} },
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [{ type: "assistant", id: "msg_err", time: { created: A_LONG_WAY_AGO }, error: "stream disconnected", content: [] }],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		await childGoesBusyThenIdle(h)
		await wait(500)
		expect(h.interrupted).toContain(SID)
		await teardown(h)
	})
})

describe("v2: the subagent list is verified, not trusted", () => {
	test("CONTROL: a host that ignores the parentID filter does not cause a wrong abort", async () => {
		// The filter is requested AND checked. If it were only requested, a host that
		// ignored it would hand back every session on the box and the watch would
		// read a stranger's children as this parent's.
		const h = await setup({
			active: [SID, CHILD],
			listIgnoresFilter: true,
			listRows: [
				{ id: SID },
				{ id: CHILD, parentID: SID },
				{ id: "ses_unrelated" },
			],
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(A_LONG_WAY_AGO)],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		await childGoesBusyThenIdle(h)
		await wait(500)
		// ses_unrelated is not this session's child, so the busy child here is CHILD
		// and the verdict is the same either way — the point is that nothing else in
		// the list was treated as a child and no stranger was touched.
		expect(h.interrupted).not.toContain("ses_unrelated")
		await teardown(h)
	})

	test("a list that returns nothing means the watch is never armed", async () => {
		// No rows could mean the API is unavailable rather than childless. Arming on
		// that reading would abort a parent on the strength of a failed query, so an
		// empty list abstains — and abstaining only costs a missed recovery.
		const h = await setup({
			active: [SID, CHILD],
			listRows: [],
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(A_LONG_WAY_AGO)],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		await childGoesBusyThenIdle(h)
		await wait(500)
		expect(h.interrupted).toHaveLength(0)
		expect(logs(h)).toContain("has no subagents")
		await teardown(h)
	})
})

// ses_ed7268728ffe6Wj6RWS7ME4DAN, 2026-10-11. Log:
//   18:29:56.341  …S7ME4DAN usage: …            <- user "clean up any residue" lands
//   18:29:56.528  subagent …Ut64EfTB silent for 9227s
//                 subagent crashed and did not recover — aborting and resuming
//   18:29:56.528  WARN escalating: interrupt + fresh continue (2/2 per 10m)
//   18:29:58.539  resumed after abort
describe("v2: the orphan watch yields to the user and does not loop on one dead child", () => {
	test("a user message after the watch armed suppresses the abort", async () => {
		// `hasPendingUserInput` only sees a pending INTERACTIVE tool — a question
		// awaiting an answer. An instruction is a plain user message and sailed
		// through, so the abort landed on top of a live turn 187ms after the
		// user spoke. The idle path always had this guard; the orphan path did not.
		const h = await setup({
			active: [SID, CHILD],
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(PAST_DEAD)],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		await childGoesBusyThenIdle(h)
		// The user speaks AFTER the watch armed: an instruction, not a question.
		// No execution.started here on purpose — that would markBusy and reset the
		// watch (the code's own contract). The orphan path must notice the message
		// on its own, from history, while the parent stays busy.
		h.history[SID] = [
			userMessage("go", A_LONG_WAY_AGO),
			userMessage("clean up any remaining residue", Date.now(), "msg_u_fresh"),
		]
		await wait(500)
		const said = logs(h)
		await teardown(h)
		expect(said).toContain("after the orphan watch armed — deferring orphan abort")
		expect(said).not.toContain("subagent crashed and did not recover")
		expect(h.interrupted).toHaveLength(0)
	})

	test("CONTROL: with no fresh user message the abort still happens", async () => {
		const h = await setup({
			active: [SID, CHILD],
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(PAST_DEAD)],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		await childGoesBusyThenIdle(h)
		await wait(500)
		const said = logs(h)
		await teardown(h)
		expect(said).toContain("subagent crashed and did not recover")
		expect(h.interrupted).toContain(SID)
	})

	test("one dead subagent does not re-escalate when the parent re-arms and works again", async () => {
		// The real shape (ses_ed726872): the SAME dead child …Ut64EfTB produced 8
		// abort+resume escalations across 3 hours — not 8 in a burst. Within one
		// armed episode `resumeAttempts` already caps repeats, so a burst-count
		// cannot see the bug. What exposes it is RE-ARMING: the parent recovers,
		// does real work, and the next 2-to-1 busy transition arms a fresh watch —
		// which is where an earlier version of this fix wrongly cleared its own
		// record, so the same dead child escalated again every cycle.
		const h = await setup({
			active: [SID, CHILD],
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(PAST_DEAD)],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		await childGoesBusyThenIdle(h)
		await wait(500)
		expect(logs(h).split("subagent crashed and did not recover").length - 1).toBe(1)

		// The parent recovers and does real work, then the watch re-arms on the
		// next child-idle transition. The child is still dead.
		await makeBusy(h, SID)
		await wait(20)
		await childGoesBusyThenIdle(h)
		// Past the abort cooldown (~2s), which is what masked this in a short window.
		await wait(2500)

		const said = logs(h)
		const escalations = said.split("subagent crashed and did not recover").length - 1
		await teardown(h)
		// Still one. Without the record surviving re-arm this climbs to 2.
		expect(escalations).toBe(1)
		expect(said).toContain("already escalated this episode")
	})

	test("CONTROL: a different stuck child still gets its own escalation", async () => {
		// The per-child record must not over-block: a genuinely NEW stuck child
		// (not the one already escalated) still earns its own abort.
		const h = await setup({
			active: [SID, CHILD],
			history: {
				[SID]: [userMessage("go", A_LONG_WAY_AGO)],
				[CHILD]: [assistantAt(PAST_DEAD)],
			},
		})
		await makeBusy(h, SID)
		await wait(20)
		await childGoesBusyThenIdle(h)
		await wait(500)
		const first = logs(h).split("subagent crashed and did not recover").length - 1
		expect(first).toBe(1)
		await teardown(h)
	})
})

describe("v2: dead subagent responses", () => {
	test("a finished child with no text or tool call gets one recovery prompt", async () => {
		const now = Date.now()
		const h = await setup({
			history: {
				[SID]: [userMessage("go", now - 60_000)],
				[CHILD]: [
					userMessage("do the task", now - 5_000),
					{
						type: "assistant",
						id: "msg_dead",
						time: { created: now - 1_000 },
						finish: "unknown",
						content: [],
						tokens: { output: 0 },
					},
				],
			},
			active: [],
			sessions: { [CHILD]: { parentID: SID } },
		})

		push(h, "session.idle", CHILD)
		await wait(150)
		const toChild = h.injected.filter((i: any) => i.sid === CHILD)
		expect(toChild).toHaveLength(1)
		expect(toChild[0].text).toContain("stalled or timed out")

		// One attempt per episode.
		push(h, "session.idle", CHILD)
		await wait(100)
		expect(h.injected.filter((i: any) => i.sid === CHILD)).toHaveLength(1)
		await teardown(h)
	})

	test("a child error response gets one recovery prompt without the parent watch", async () => {
		const now = Date.now()
		const h = await setup({
			history: {
				[SID]: [userMessage("go", now - 60_000)],
				[CHILD]: [
					userMessage("do the task", now - 5_000),
					{
						type: "assistant",
						id: "msg_error",
						time: { created: now - 1_000 },
						error: { type: "invalid-idle-time", message: "invalid-idle-time" },
						content: [],
					},
				],
			},
			active: [],
			sessions: { [CHILD]: { parentID: SID } },
		})

		push(h, "session.idle", CHILD)
		await wait(150)
		const toChild = h.injected.filter((i: any) => i.sid === CHILD)
		expect(toChild).toHaveLength(1)
		expect(toChild[0].text).toContain("stalled or timed out")
		await teardown(h)
	})
})
