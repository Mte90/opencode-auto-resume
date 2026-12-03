import { describe, test, expect } from "bun:test"
import plugin from "./index"
import { capturePluginLogs, waitForLogLine } from "./test-utils"

const SID = "ses_quota"
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

function makeStream() {
  const q: any[] = []; const ws: ((e: any)=>void)[] = []
  const s: any = {
    push(e:any){ if(ws.length) ws.shift()!(e); else q.push(e) },
    subscribe: () => s,
    [Symbol.asyncIterator](){ return { next: () => new Promise((res)=>{ if(q.length) return res({value:q.shift(),done:false}); ws.push((e)=>res({value:e,done:false})) }) } },
  }
  return s
}

async function setup(extra: unknown[] = [], base?: unknown[]){
  const stream=makeStream()
  const capture=capturePluginLogs()
  const history: Record<string,unknown[]> = { [SID]: [
    { type:"user", id:"u1", time:{created:Date.now()-60000}, content:[{type:"text",text:"do the work"}] },
    { type:"assistant", id:"a1", time:{created:Date.now()-1000}, content:[] },
    ...extra,
  ]}
  const ctx:any={
    app:{name:"opencode",version:"2.0.27",channel:"stable"},
    event:stream,
    options:{ chunkTimeoutMs:150, toolTextCheckDelayMs:0, checkIntervalMs:20, gracePeriodMs:0, warmupMs:0, baseBackoffMs:1, maxBackoffMs:2, maxRetries:3, injectIntervalMs:0, subagentWaitMs:40, debug:false, registryScope:"FixQuotaTestB" },
    session:{ context:async(a:any)=>history[a?.sessionID??SID]??[], active:async()=>({[SID]:{}}), interrupt:async()=>({}), synthetic:async()=>({}), prompt:async()=>({}) },
    client:{session:{get:async()=>({data:{}}),list:async()=>({data:[{id:SID}]})}},
    storage:{get:async()=>({todos:[]}),set:async()=>{},remove:async()=>{}},
    tool:{transform:async()=>({dispose(){}}),list:async()=>[]},
  }
  const cleanup=await (plugin as any).setup(ctx)
  await wait(60)
  return {cleanup,stream,history,capture}
}

describe("quota arm from errors on non-assistant records",()=>{
  test("a 429 on an idle record after a genuine user message arms the ladder", async()=>{
    const h=await setup([
      { type:"idle", id:"idle429", time:{created:Date.now()-500},
        error:{type:"provider.free-limit", message:"Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.", status:429} },
    ])
    await wait(150)
    expect(await waitForLogLine(h.capture,/rate limited \(provider\.free-limit\)|quota-armed sid=/)).toBe(true)
    h.cleanup?.(); h.capture.stop()
  })
})

describe("quota arm negative cases (PR60 scan boundaries)",()=>{
  test("a 429 older than the last user message does not arm the ladder", async()=>{
    const t=Date.now()
    // The scan stops at the newest user message: an error record positioned
    // before it is a finished episode and must never re-arm the ladder.
    const h=await setup([],[
      { type:"idle", id:"old429", time:{created:t-70000},
        error:{type:"provider.free-limit", message:"Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.", status:429} },
      { type:"user", id:"u1", time:{created:t-60000}, content:[{type:"text",text:"do the work"}] },
      { type:"assistant", id:"a1", time:{created:t-1000}, content:[] },
    ])
    await wait(600)
    const log=h.capture.lines.join("\n")
    expect(/rate limited \(provider\.free-limit\)|quota-armed sid=/.test(log)).toBe(false)
    h.cleanup?.(); h.capture.stop()
  })
  test("a non-rate-limit error on an idle record does not arm the ladder", async()=>{
    const t=Date.now()
    const h=await setup([],[
      { type:"user", id:"u1", time:{created:t-60000}, content:[{type:"text",text:"do the work"}] },
      { type:"assistant", id:"a1", time:{created:t-1000}, content:[] },
      { type:"idle", id:"idle503", time:{created:t-500},
        error:{type:"provider.unavailable", message:"service unavailable", status:503} },
    ])
    await wait(600)
    const log=h.capture.lines.join("\n")
    expect(/rate limited \(provider\.free-limit\)|quota-armed sid=/.test(log)).toBe(false)
    h.cleanup?.(); h.capture.stop()
  })
})

describe("fix B: quota fail-loop stand-down",()=>{
  test("repeated rate-limit failures latch a stand-down", async()=>{
    const h=await setup()
    for(let i=0;i<8;i++){
      h.stream.push({type:"session.step.failed",data:{sessionID:SID,error:{type:"provider.rate-limit",message:"429 too many requests"}}})
      await wait(100)
    }
    await wait(300)
    const log=h.capture.lines.join("\n")
    expect(/quota loop \(\d+ rate-limit recoveries/.test(log)).toBe(true)
    h.cleanup?.(); h.capture.stop()
  })
})
