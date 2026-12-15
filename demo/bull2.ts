// demo/bull2.ts
import {Cyre, distinct, link} from 'cyre'

async function runToughLoveRound2() {
  console.log('🥊 Running CYRE v5 Tough-Love Suite — Round 2...\n')

  const {cyre, control} = Cyre.init()

  // --- TEST 1: distinct() Circular References + control.clear() Memory Reset ---
  console.log(
    '1️⃣  Testing distinct() with Circular Objects & control.clear()...'
  )
  let distinctHits = 0
  cyre.channel({id: 'edge/distinct', pipe: [distinct()]})
  cyre.on('edge/distinct', val => {
    distinctHits++
    return val
  })

  const circularA: any = {name: 'node-1'}
  circularA.self = circularA
  const circularB: any = {name: 'node-1'}
  circularB.self = circularB

  const r1 = await cyre.call('edge/distinct', circularA)
  const r2 = await cyre.call('edge/distinct', circularB) // Deep-equal circular object -> should skip!
  control.clear('edge/distinct') // Must wipe distinct()'s remembered value!
  const r3 = await cyre.call('edge/distinct', circularB) // After clear -> should execute again!

  console.log(
    `   Statuses: r1=${r1.status} | r2=${r2.status} (expected skipped) | r3=${r3.status} (expected executed) | Hits=${distinctHits}\n`
  )

  // --- TEST 2: Waterfall Dispatch Mid-Chain Crash (`errorStrategy: 'continue'`) ---
  console.log(
    '2️⃣  Testing Waterfall Mid-Chain Throw with errorStrategy: "continue"...'
  )
  let stage3Received: unknown = 'NOT_CALLED'
  cyre.channel({
    id: 'edge/waterfall',
    dispatch: 'waterfall',
    errorStrategy: 'continue'
  })
  cyre.on('edge/waterfall', (n: number) => n + 10) // 5 -> 15
  cyre.on('edge/waterfall', () => {
    throw new Error('Stage 2 exploded!')
  })
  cyre.on('edge/waterfall', val => {
    stage3Received = val
    return typeof val === 'number' ? val * 2 : 'fallback'
  })

  const wfRes = await cyre.call('edge/waterfall', 5)
  console.log(
    `   ok=${wfRes.ok} | Stage 3 received: ${JSON.stringify(stage3Received)} | Final payload: ${JSON.stringify(wfRes.payload)} | Msg: "${wfRes.message}"\n`
  )

  // --- TEST 3: Held Channel Thundering Herd (20 Concurrent Calls) + Failed Load Retry ---
  console.log(
    '3️⃣  Testing Held Channel Thundering Herd & Failed Loader Recovery...'
  )
  let loadAttempts = 0
  let heldExecutions = 0

  cyre.channel({
    id: 'edge/held',
    load: async () => {
      loadAttempts++
      await new Promise(r => setTimeout(r, 50))
      if (loadAttempts === 1) {
        throw new Error('Network hiccup during chunk import!')
      }
      cyre.on('edge/held', (x: number) => {
        heldExecutions++
        return x * 10
      })
    }
  })

  // First call: loader throws -> must fail cleanly without bricking future loads
  const failedLoadRes = await cyre.call('edge/held', 1)

  // Next: 20 simultaneous callers hit the held channel at once -> loader must run ONCE (loadAttempts === 2)
  const herd = await Promise.all(
    Array.from({length: 20}, (_, i) => cyre.call('edge/held', i + 1))
  )
  const herdSucceeded = herd.filter(r => r.ok).length
  console.log(
    `   1st failed load ok=${failedLoadRes.ok} | Total loader runs=${loadAttempts} (expected 2) | Herd succeeded=${herdSucceeded}/20 | Executions=${heldExecutions}\n`
  )

  // --- TEST 4: Timeout Ghost Handler Suppression (Late link() Must Not Fire) ---
  console.log(
    '4️⃣  Testing Timeout Ghost Suppression (Late link() After Timeout)...'
  )
  let downstreamTriggered = false
  cyre.channel({id: 'edge/slow-timeout', timeout: 40})
  cyre.channel({id: 'edge/ghost-target'})

  cyre.on('edge/ghost-target', () => {
    downstreamTriggered = true
    return 'GHOST_RAN'
  })

  cyre.on('edge/slow-timeout', async () => {
    await new Promise(r => setTimeout(r, 110)) // Finishes 70ms AFTER timeout!
    return link('edge/ghost-target', {late: true})
  })

  const timeoutRes = await cyre.call('edge/slow-timeout')
  await new Promise(r => setTimeout(r, 120)) // Wait past slow handler completion
  console.log(
    `   Timed out ok=${timeoutRes.ok} (${timeoutRes.status}) | Downstream ghost link fired? ${downstreamTriggered} (expected false)\n`
  )

  // --- TEST 5: TimeKeeper Reentrancy Guard (130ms Handler on 50ms Interval, repeat: 4) ---
  console.log(
    '5️⃣  Testing TimeKeeper Reentrancy Safety (Slow Handler on Fast Interval)...'
  )
  let activeRuns = 0
  let maxConcurrent = 0
  let totalTicks = 0

  cyre.channel({id: 'edge/reentrant-timer', interval: 50, repeat: 4})
  cyre.on('edge/reentrant-timer', async () => {
    activeRuns++
    totalTicks++
    if (activeRuns > maxConcurrent) maxConcurrent = activeRuns
    await new Promise(r => setTimeout(r, 120))
    activeRuns--
  })

  await cyre.call('edge/reentrant-timer')
  await new Promise(r => setTimeout(r, 750))
  console.log(
    `   Total timer runs: ${totalTicks}/4 | Max concurrent overlap: ${maxConcurrent} (expected 1 — zero overlap)\n`
  )

  await control.shutdown()
  console.log('✅ Tough-Love Round 2 complete.')
}

runToughLoveRound2()
