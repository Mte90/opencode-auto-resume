import { afterEach, describe, expect, test } from "bun:test";
import plugin from "./index";
import { capturePluginLogs, waitFor } from "./test-utils";

const SID = "ses_pump";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterEach(() => {
  delete (globalThis as any).__auto_resume_instant_fired__;
});

function makeLiveStream() {
  const q: any[] = []; const ws: ((e: any) => void)[] = [];
  return {
    push(e: any) { if (ws.length) ws.shift()!(e); else q.push(e); },
    subscribe() { return this; },
    [Symbol.asyncIterator]() {
      return { next: () => new Promise((res) => {
        if (q.length) return res({ value: q.shift(), done: false });
        ws.push((e) => res({ value: e, done: false }));
      }) };
    },
  };
}

describe("auto-resume event pump", () => {
  test("reconnects after the event stream fails, then handles a later interrupt", async () => {
    const capture = capturePluginLogs();
    const injected: any[] = [];
    const live = makeLiveStream();
    let subscribes = 0;
    const broken = {
      subscribe() { subscribes += 1; return this; },
      async *[Symbol.asyncIterator]() { throw new Error("Failed to drain Session"); },
    };
    const streams = [broken, live];
    const ctx: any = {
      app: { name: "opencode", version: "2.0.27", channel: "stable" },
      event: { subscribe() { return streams[Math.min(subscribes++, streams.length - 1)]; } },
      options: { chunkTimeoutMs: 150, toolTextCheckDelayMs: 0, checkIntervalMs: 20, gracePeriodMs: 0, warmupMs: 0, baseBackoffMs: 1, maxBackoffMs: 2, maxRetries: 3, injectIntervalMs: 0, subagentWaitMs: 40, debug: false, registryScope: "EventPumpReconnectTest" },
      session: {
        context: async () => ([
          { type: "user", id: "u1", time: { created: Date.now() - 60000 }, content: [{ type: "text", text: "go" }] },
          { type: "assistant", id: "a1", time: { created: Date.now() - 30000 }, content: [{ type: "text", text: "working" }] },
        ]),
        active: async () => ({ [SID]: {} }),
        interrupt: async () => ({}),
        synthetic: async (a: any) => (injected.push(a), {}),
        prompt: async (a: any) => (injected.push(a), {}),
      },
      client: { session: { get: async () => ({ data: {} }), list: async () => ({ data: [{ id: SID }] }) } },
      storage: { get: async () => ({ todos: [] }), set: async () => {}, remove: async () => {} },
      tool: { transform: async () => ({ dispose() {} }), list: async () => [] },
    };
    const cleanup = await (plugin as any).setup(ctx);
    await wait(350); // let the broken stream fail and the pump reconnect
    expect(subscribes).toBeGreaterThanOrEqual(2);
    live.push({ type: "session.execution.interrupted", data: { sessionID: SID, reason: "user" } });
    await wait(600);
    const log = capture.lines.join("\n");
    cleanup?.();
    capture.stop();
    expect(log).toContain("event stream ended");
    expect(injected.some((i: any) => i.sessionID === SID)).toBe(true);
  });
});

// PR #61 pump loop paths beyond the throw-reconnect case above: clean close
// (for-await ends without throwing), backoff reset after observed events, and
// dispose landing inside the backoff sleep.
describe("auto-resume event pump reconnect paths", () => {
  const SID2 = "ses_pump_paths";
  const usageEvent = () => ({
    type: "session.usage.updated",
    data: { sessionID: SID2, tokens: { input: 12000, output: 345 } },
  });
  const liveStream = () => {
    const s = makeLiveStream();
    (s as any).isLive = true;
    return s;
  };
  // Generator completes after yielding: for-await ends WITHOUT throwing.
  const oneEventThenEnd = () => ({
    subscribe() { return this; },
    async *[Symbol.asyncIterator]() { yield usageEvent(); },
  });
  const throwsNoEvents = () => ({
    subscribe() { return this; },
    async *[Symbol.asyncIterator]() { throw new Error("boom"); },
  });

  function makeCtx(streams: any[], times: number[]): any {
    const injected: any[] = [];
    (makeCtx as any).lastInjected = injected;
    return {
      app: { name: "opencode", version: "2.0.27", channel: "stable" },
      event: {
        subscribe() {
          times.push(Date.now());
          return streams[Math.min(times.length - 1, streams.length - 1)];
        },
      },
      options: { chunkTimeoutMs: 150, toolTextCheckDelayMs: 0, checkIntervalMs: 20, gracePeriodMs: 0, warmupMs: 0, baseBackoffMs: 1, maxBackoffMs: 2, maxRetries: 3, injectIntervalMs: 0, subagentWaitMs: 40, debug: true, registryScope: "EventPumpPathsTest" },
      session: {
        context: async () => ([
          { type: "user", id: "u1", time: { created: Date.now() - 60000 }, content: [{ type: "text", text: "go" }] },
          { type: "assistant", id: "a1", time: { created: Date.now() - 30000 }, content: [{ type: "text", text: "working" }] },
        ]),
        active: async () => ({ [SID2]: {} }),
        interrupt: async () => ({}),
        synthetic: async (a: any) => (injected.push(a), {}),
        prompt: async (a: any) => (injected.push(a), {}),
      },
      client: { session: { get: async () => ({ data: {} }), list: async () => ({ data: [{ id: SID2 }] }) } },
      storage: { get: async () => ({ todos: [] }), set: async () => {}, remove: async () => {} },
      tool: { transform: async () => ({ dispose() {} }), list: async () => [] },
    };
  }

  test("resubscribes after a CLEAN stream close (no error logged), then handles events from the new stream", async () => {
    const capture = capturePluginLogs();
    const live = liveStream();
    const times: number[] = [];
    const ctx = makeCtx([oneEventThenEnd(), live], times);
    const cleanup = await (plugin as any).setup(ctx);
    await waitFor(() => times.length >= 2, 2000);
    // An event on the SECOND (live) stream must be handled: proves the pump
    // iterates the resubscribed stream, not just the one that ended.
    live.push(usageEvent());
    await waitFor(() => capture.debug.some((l: string) => l.includes("usage: 12345 tokens")), 2000);
    const log = capture.lines.join("\n");
    cleanup?.();
    capture.stop();
    expect(times.length).toBeGreaterThanOrEqual(2);
    expect(log).not.toContain("event stream ended");
    expect(capture.debug.some((l: string) => l.includes("usage: 12345 tokens"))).toBe(true);
  });

  test("backoff RESETS after observed events: third reconnect is ~250ms, not grown", async () => {
    const capture = capturePluginLogs();
    const live = liveStream();
    const times: number[] = [];
    // Cycle 1 throws with no events (backoff 250), cycle 2 throws with no
    // events (backoff 500), cycle 3 yields an event then ends cleanly
    // (sawEvent=true resets backoff to 250). Without the reset the fourth
    // subscribe would arrive ~1000ms after the third.
    const ctx = makeCtx([throwsNoEvents(), throwsNoEvents(), oneEventThenEnd(), live], times);
    const cleanup = await (plugin as any).setup(ctx);
    await waitFor(() => times.length >= 4, 4000);
    cleanup?.();
    capture.stop();
    expect(times.length).toBeGreaterThanOrEqual(4);
    const gap = times[3] - times[2];
    expect(gap).toBeLessThan(800);
  });

  test("dispose during the backoff sleep stops the pump: no further subscribe", async () => {
    const capture = capturePluginLogs();
    const times: number[] = [];
    const ctx = makeCtx([throwsNoEvents(), liveStream()], times);
    const cleanup = await (plugin as any).setup(ctx);
    await wait(100); // pump is now inside its first backoff sleep
    cleanup?.();
    await wait(700); // longer than the 250ms sleep: pump must exit, not resubscribe
    capture.stop();
    expect(times.length).toBeLessThanOrEqual(1);
  });
});
