import { describe, test, expect } from "bun:test"
import plugin from "./index"
import { capturePluginLogs } from "./test-utils"

// Fix B: repeated rate-limit failures with no user turn keep renewing the
// cooldown ladder, so it never exhausts and the session is nudged forever.
// A counter must latch a stand-down after a few such recoveries. The stand-down
// is observable in the plugin log line "quota loop ... standing down".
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

async function setup(extra: unknown[] = [], extraOpts: Record<string, unknown> = {}){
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
    options:{ chunkTimeoutMs:150, toolTextCheckDelayMs:0, checkIntervalMs:20, gracePeriodMs:0, warmupMs:0, baseBackoffMs:1, maxBackoffMs:2, maxRetries:3, injectIntervalMs:0, subagentWaitMs:40, debug:false, registryScope:"FixQuotaTestB", ...extraOpts },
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
    const log=h.capture.lines.join("\n")
    // Expected: quotaGuard notices the idle-carried 429 and arms the ladder.
    expect(/rate limited \(provider\.free-limit\)|quota-armed sid=/.test(log)).toBe(true)
    h.cleanup?.(); h.capture.stop()
  })
})

describe("quota re-arm after a served rung",()=>{
  test("a fresh 429 inside the served rung's cooldown re-arms the next rung", async()=>{
    const h=await setup([], { rateLimitCooldownsMs:[40,80,160,320,640,1280,2560,5120], checkIntervalMs:10 })
    const fail=()=>h.stream.push({type:"session.step.failed",data:{sessionID:SID,error:{type:"provider.rate-limit",message:"429 too many requests"}}})
    fail()
    await wait(120)
    let log=h.capture.lines.join("\n")
    expect(/rate-limit cooldown served — retrying \(attempt 1\//.test(log)).toBe(true)
    fail() // fresh 429 while rung 2's cooldown is running
    await wait(160)
    log=h.capture.lines.join("\n")
    expect(/rate-limit cooldown served — retrying \(attempt 2\//.test(log)).toBe(true)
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
