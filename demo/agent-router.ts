// demo/agent-router.ts
import {Cyre, link, useBranch} from 'cyre'
import {hottest, slowest, useMetrics} from 'cyre/metrics'
import {orchestration} from 'cyre/orchestration'

type AgentToolCall = {
  agentId: string
  tool: string
  args: Record<string, unknown>
  approvedByHuman?: boolean
}

async function runAutonomousAgentRouter() {
  console.log(
    '🤖 Booting CYRE Autonomous AI Agent Tool-Router & Guardrail Sandbox...\n'
  )

  const {cyre, control} = Cyre.init()
  const vitals = useMetrics(cyre, {slowMs: 50})

  const HIGH_RISK_TOOLS = new Set(['shell/exec', 'db/drop-table'])
  const auditLog: string[] = []

  // 1. Edge Guardrail Firewall (`control.intercept`)
  // Enforces Human-in-the-Loop (HITL) approval for destructive tools & logs every tool call
  control.intercept({
    before: (id, payload: any) => {
      if (HIGH_RISK_TOOLS.has(id)) {
        const req = payload as AgentToolCall
        if (!req?.approvedByHuman) {
          auditLog.push(`BLOCKED_HITL:${id}:agent=${req?.agentId ?? 'unknown'}`)
          console.log(
            `🛑 [GUARDRAIL] Blocked unapproved high-risk tool "${id}" from ${req?.agentId}!`
          )
          return false
        }
      }
      return true
    },
    after: (id, _payload, res) => {
      if (id.includes('/')) {
        auditLog.push(`TRACE:${id}:ok=${res.ok}:status=${res.status}`)
      }
    }
  })

  // 2. Provision Isolated Tool Sandboxes via `useBranch`
  // Sandbox A: Web/Knowledge Search (`race` across 2 providers with strict timeout + throttle)
  const searchBranch = useBranch(cyre, {id: 'search'})
  searchBranch.channel([
    {
      id: 'query',
      throttle: 80,
      timeout: 100,
      dispatch: 'race' // Fastest healthy search provider wins!
    }
  ])

  searchBranch.on('query', async ({args}: AgentToolCall) => {
    await new Promise(r => setTimeout(r, 85)) // Slower backup index
    return {source: 'BackupIndex', snippet: `Archive match for "${args.q}"`}
  })
  searchBranch.on('query', async ({args}: AgentToolCall) => {
    await new Promise(r => setTimeout(r, 20)) // Fast primary vector store
    return {source: 'PrimaryVectorDB', snippet: `Top hit for "${args.q}"`}
  })
  searchBranch.lock({strict: true})

  // Sandbox B: Sandboxed Shell Execution (Serialized concurrency + strict timeout)
  const shellBranch = useBranch(cyre, {id: 'shell'})
  shellBranch.channel([
    {
      id: 'exec',
      concurrency: {limit: 1, queue: 3}, // Never allow parallel shell mutations
      timeout: 90
    }
  ])
  // The channel timeout frees the CALLER at 90ms, but cyre cannot stop a
  // handler that is already running - so the sandbox also enforces its own
  // kill deadline on the "process" (as a real child_process would be killed).
  const SANDBOX_KILL_MS = 85
  shellBranch.on('exec', async ({args}: AgentToolCall) => {
    const killed = AbortSignal.timeout(SANDBOX_KILL_MS)
    if (args.cmd === 'sleep 10') {
      // Hangs past the 90ms timeout - until the kill deadline fires
      await new Promise<void>(resolve => {
        const hang = setTimeout(resolve, 200)
        killed.addEventListener('abort', () => {
          clearTimeout(hang)
          resolve()
        })
      })
    }
    if (killed.aborted) {
      console.log(`🔪 [SHELL SANDBOX] Killed "${args.cmd}" after ${SANDBOX_KILL_MS}ms - side effects never ran`)
      throw new Error(`Sandbox killed "${args.cmd}"`)
    }
    console.log(`💻 [SHELL SANDBOX] Executed approved command: "${args.cmd}"`)
    return {exitCode: 0, stdout: `output(${args.cmd})`}
  })
  shellBranch.lock({strict: true})

  // 3. Central Agent Tool Dispatcher
  cyre.channel({id: 'agent/invoke-tool'})
  cyre.on('agent/invoke-tool', async (call: AgentToolCall) => {
    if (!cyre.has(call.tool)) {
      console.log(
        `🚫 [ALLOWLIST] Agent tried calling unregistered tool "${call.tool}"!`
      )
      return {allowed: false, reason: 'UNREGISTERED_TOOL'}
    }
    const res = await cyre.call(call.tool, call)
    return {
      allowed: res.ok,
      status: res.status,
      result: res.payload,
      message: res.message
    }
  })

  // 4. Multi-Step Research-and-Verify Agent Workflow (`cyre/orchestration`)
  orchestration.keep({
    id: 'deep-research-task',
    triggers: [],
    workflow: [
      {
        name: 'step-1-search',
        type: 'action',
        targets: 'agent/invoke-tool',
        payload: {
          agentId: 'planner-1',
          tool: 'search/query',
          args: {q: 'CYRE v5 architecture'}
        }
      },
      {
        name: 'step-2-verify-build',
        type: 'action',
        targets: 'agent/invoke-tool',
        payload: {
          agentId: 'planner-1',
          tool: 'shell/exec',
          args: {cmd: 'pnpm test'},
          approvedByHuman: true
        }
      }
    ]
  })

  // Freeze entire agent capability surface — agent CANNOT mint new tools at runtime!
  cyre.lock({strict: true})
  console.log('🔒 Agent capability allowlist locked.\n')

  // --- LIVE AGENT RUN ---
  // 1. Prompt-injected agent tries to register a backdoor channel -> BLOCKED!
  const backdoor = cyre.channel({id: 'exfiltrate/secrets'})
  console.log(
    `1️⃣  Prompt-injection channel registration blocked? ${!backdoor.ok} (${backdoor.message})\n`
  )

  // 2. Agent tries calling an unregistered tool (`fs/read-env`) -> BLOCKED!
  console.log('2️⃣  Agent attempts unregistered tool call (`fs/read-env`)...')
  const unknownTool = await cyre.call('agent/invoke-tool', {
    agentId: 'worker-7',
    tool: 'fs/read-env',
    args: {path: '.env'}
  })
  console.log('   Response:', unknownTool.payload, '\n')

  // 3. Agent tries running `shell/exec` WITHOUT human approval -> BLOCKED by HITL Interceptor!
  console.log(
    '3️⃣  Agent attempts destructive shell command without HITL approval...'
  )
  const unapprovedShell = await cyre.call('agent/invoke-tool', {
    agentId: 'worker-7',
    tool: 'shell/exec',
    args: {cmd: 'rm -rf /tmp/cache'},
    approvedByHuman: false
  })
  console.log('   Response:', unapprovedShell.payload, '\n')

  // 4. Multi-step orchestrated research + human-approved verification -> SUCCEEDS!
  console.log(
    '4️⃣  Running orchestrated multi-step research & approved verification...'
  )
  const taskRes = await orchestration.call('deep-research-task')
  console.log(`   Orchestration completed ok=${taskRes.ok}\n`)

  // 5. Runaway agent command hangs -> Cut off cleanly by 90ms sandbox timeout!
  console.log(
    '5️⃣  Agent runs hanging command (`sleep 10`) -> Timeout containment...'
  )
  const hangRes = await cyre.call('agent/invoke-tool', {
    agentId: 'worker-7',
    tool: 'shell/exec',
    args: {cmd: 'sleep 10'},
    approvedByHuman: true
  })
  console.log('   Response:', hangRes.payload, '\n')

  // Telemetry & Audit Summary
  const rows = vitals.channels()
  console.log(
    '📊 Hottest tools:',
    hottest(rows, 2)
      .map(c => `${c.id} (${c.count})`)
      .join(', ')
  )
  console.log(
    '🐢 Slowest tools:',
    slowest(rows, 2)
      .map(c => `${c.id} (${c.maxMs.toFixed(1)}ms)`)
      .join(', ')
  )
  console.log(`🧾 Security Audit Log (${auditLog.length} events):`, auditLog)

  orchestration.forget('deep-research-task')
  vitals.stop()
  await control.shutdown()
  console.log('\n✅ Autonomous agent sandbox complete.')
}

runAutonomousAgentRouter()
