import { afterEach, describe, expect, test } from "bun:test";
import plugin from "./index";
import { capturePluginLogs } from "./test-utils";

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
