// demo/bull3.ts
import {Cyre, useBranch} from 'cyre'
import {orchestration} from 'cyre/orchestration'
import {schedule} from 'cyre/schedule'

async function runToughLoveRound3() {
  console.log('🔬 Running CYRE v5 Adversarial Suite — Round 3...\n')

  const {cyre, control} = Cyre.init()

  // --- TEST 1: Global Interceptors (`before` Firewall + `after` Audit Trail) ---
  console.log('1️⃣  Testing control.intercept({ before, after }) Firewall...')
  const auditTrail: string[] = []
  let handlerExecuted = 0

  control.intercept({
    before: (id, payload: any) => {
      if (id === 'vault/transfer' && payload?.amount > 10_000) {
        auditTrail.push(`BLOCKED:${id}:${payload.amount}`)
        return false // Block high-value transfer at interceptor gate
      }
      return true
    },
    after: (id, _payload, res) => {
      if (id === 'vault/transfer') {
        auditTrail.push(`AFTER:${id}:ok=${res.ok}:status=${res.status}`)
      }
    }
  })

  cyre.channel({id: 'vault/transfer'})
  cyre.on('vault/transfer', ({amount}: {amount: number}) => {
    handlerExecuted++
    return {transferred: amount}
  })

  const smallTx = await cyre.call('vault/transfer', {amount: 500})
  const hugeTx = await cyre.call('vault/transfer', {amount: 50_000})
  console.log(
    `   Small tx ok=${smallTx.ok} | Huge tx ok=${hugeTx.ok} (${hugeTx.status})`
  )
  console.log(
    `   Handler executions: ${handlerExecuted} (expected 1) | Audit: ${JSON.stringify(auditTrail)}\n`
  )

  // --- TEST 2: `state: true` Replay vs. `keepPayload: false` Zero-Retention ---
  console.log(
    '2️⃣  Testing state: true Replay vs. keepPayload: false Privacy...'
  )
  cyre.channel({id: 'config/theme', state: true, payload: {mode: 'dark'}})
  cyre.on('config/theme', cfg => cfg)

  await cyre.call('config/theme', {mode: 'solarized'})
  const replayed = await cyre.call('config/theme') // Call with NO payload -> should replay 'solarized'

  cyre.channel({id: 'auth/secret-token', keepPayload: false})
  let secretSeenByHandler = false
  cyre.on('auth/secret-token', (token: string) => {
    secretSeenByHandler = token === 'sk-live-999'
    return {verified: true}
  })
  await cyre.call('auth/secret-token', 'sk-live-999')
  const storedReq = cyre.get('auth/secret-token')?.req

  console.log(
    `   state:true no-arg replay: ${JSON.stringify(replayed.payload)} (expected {"mode":"solarized"})`
  )
  console.log(
    `   keepPayload:false -> handler saw secret? ${secretSeenByHandler} | stored req: ${storedReq} (expected undefined)\n`
  )

  // --- TEST 3: Orchestration Condition Abort (`onError: 'abort'`) ---
  console.log('3️⃣  Testing Orchestration Mid-Workflow Condition Abort...')
  let finalStepRan = false
  let balance = 10

  cyre.channel([{id: 'bank/check'}, {id: 'bank/deduct'}, {id: 'bank/receipt'}])
  cyre.on('bank/check', () => ({balance}))
  cyre.on('bank/deduct', () => {
    balance -= 50
    return {balance}
  })
  cyre.on('bank/receipt', () => {
    finalStepRan = true
    return {sent: true}
  })

  orchestration.keep({
    id: 'guarded-withdrawal',
    triggers: [],
    workflow: [
      {name: 'read-balance', type: 'action', targets: 'bank/check'},
      {
        name: 'ensure-funds',
        type: 'condition',
        condition: () => balance >= 50, // Fails (10 < 50) -> must abort before deduct & receipt!
        onError: 'abort'
      },
      {name: 'deduct-funds', type: 'action', targets: 'bank/deduct'},
      {name: 'send-receipt', type: 'action', targets: 'bank/receipt'}
    ]
  })

  const wfRes = await orchestration.call('guarded-withdrawal')
  console.log(
    `   Workflow aborted ok=${wfRes.ok} | Final step ran? ${finalStepRan} (expected false) | Balance untouched: ${balance}\n`
  )

  // --- TEST 4: Full `control.reset()` Cold-Boot Re-Registration ---
  console.log('4️⃣  Testing control.reset() Cold-Boot Wipe & Re-Registration...')
  const branchA = useBranch(cyre, {id: 'tenant-a'})
  branchA.channel({id: 'ping'})
  branchA.on('ping', () => 'v1')
  schedule.interval(5000, {id: 'temp-cron', channels: ['vault/transfer']})
  cyre.lock({strict: true})

  control.reset() // Must clear locks, branches, channels, handlers, schedules, orchestrations!

  // Re-register the exact same IDs after reset
  const reRegisterRoot = cyre.channel({id: 'vault/transfer'})
  cyre.on('vault/transfer', () => 'v2-after-reset')
  const branchAfterReset = useBranch(cyre, {id: 'tenant-a'})
  const reRegisterBranch = branchAfterReset.channel({id: 'ping'})
  branchAfterReset.on('ping', () => 'v2-branch')

  const postResetRoot = await cyre.call('vault/transfer')
  const postResetBranch = await branchAfterReset.call('ping')
  console.log(
    `   Root re-registered ok=${reRegisterRoot.ok} (${postResetRoot.payload}) | Branch re-registered ok=${reRegisterBranch.ok} (${postResetBranch.payload})\n`
  )

  // --- TEST 5: Fast-Path Throughput Benchmark (10,000 Sequential + Concurrent Calls) ---
  console.log('5️⃣  Benchmarking Fast-Path Throughput (10,000 calls)...')
  cyre.channel({id: 'bench/fast'})
  cyre.on('bench/fast', (n: number) => n + 1)

  const seqStart = performance.now()
  for (let i = 0; i < 10_000; i++) {
    await cyre.call('bench/fast', i)
  }
  const seqMs = performance.now() - seqStart
  const seqOps = Math.round(10_000 / (seqMs / 1000))

  const concStart = performance.now()
  await Promise.all(
    Array.from({length: 10_000}, (_, i) => cyre.call('bench/fast', i))
  )
  const concMs = performance.now() - concStart
  const concOps = Math.round(10_000 / (concMs / 1000))

  console.log(
    `   Sequential 10k: ${seqMs.toFixed(1)}ms (~${seqOps.toLocaleString()} ops/sec)`
  )
  console.log(
    `   Concurrent 10k: ${concMs.toFixed(1)}ms (~${concOps.toLocaleString()} ops/sec)\n`
  )

  await control.shutdown()
  console.log('✅ Tough-Love Round 3 complete.')
}

runToughLoveRound3()
