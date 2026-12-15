// demo/bull.ts
import {Cyre, link, useBranch} from 'cyre'

async function runAdversarialTests() {
  console.log('🧪 Running CYRE v5 Adversarial Edge-Case Suite...\n')

  const {cyre, control} = Cyre.init({
    breathing: {
      rates: {min: 20, base: 100, max: 400, recovery: 200},
      stress: {low: 0.2, medium: 0.4, high: 0.6, critical: 0.75},
      limits: {maxEventLoop: 25}
    },
    timing: {recuperation: 600}
  })

  // --- TEST 1: Concurrency Queue Overflow + AbortSignal Cancellation ---
  console.log(
    '1️⃣  Testing Concurrency Limit (2), Queue (2), and AbortSignal...'
  )
  let startedJobs = 0
  cyre.channel({
    id: 'worker/heavy',
    concurrency: {limit: 2, queue: 2}
  })
  cyre.on('worker/heavy', async (jobId: number) => {
    startedJobs++
    await new Promise(r => setTimeout(r, 80))
    return `done-${jobId}`
  })

  const abortCtrl = new AbortController()
  const calls = [
    cyre.call('worker/heavy', 1),
    cyre.call('worker/heavy', 2),
    cyre.call('worker/heavy', 3, {signal: abortCtrl.signal}),
    cyre.call('worker/heavy', 4),
    cyre.call('worker/heavy', 5),
    cyre.call('worker/heavy', 6)
  ]

  setTimeout(() => abortCtrl.abort(), 15)
  const results = await Promise.all(calls)
  console.log(
    '   Statuses:',
    results.map((r, i) => `#${i + 1}:${r.status}`).join(' | ')
  )
  console.log(
    `   Jobs actually executed: ${startedJobs} (expected 3: #1, #2, #4)\n`
  )

  // --- TEST 2: Debounce Shared Promise + Mid-Window control.clear() ---
  console.log(
    '2️⃣  Testing 50-Caller Debounce Burst & Mid-Window control.clear()...'
  )
  let debouncedExecutions = 0
  cyre.channel({id: 'search/autocomplete', debounce: 80})
  cyre.on('search/autocomplete', (q: string) => {
    debouncedExecutions++
    return `results-for-${q}`
  })

  const burst = Array.from({length: 50}, (_, i) =>
    cyre.call('search/autocomplete', `query-${i}`)
  )
  const burstRes = await Promise.all(burst)
  const allMatched = burstRes.every(
    r => r.ok && r.payload === 'results-for-query-49'
  )
  console.log(
    `   50 concurrent callers -> ${debouncedExecutions} execution(s), all resolved latest? ${allMatched}`
  )

  const pendingClear = cyre.call('search/autocomplete', 'will-be-cancelled')
  await new Promise(r => setTimeout(r, 20))
  control.clear('search/autocomplete')
  const cancelledRes = await pendingClear
  console.log(
    `   Mid-window control.clear() status: "${cancelledRes.status}" (expected "cancelled")\n`
  )

  // --- TEST 3: Infinite Link Cycle Guard (10-Hop Limit) ---
  console.log('3️⃣  Testing Infinite link() Cycle Guard (Ping <-> Pong)...')
  let hops = 0
  cyre.channel({id: 'loop/ping'})
  cyre.channel({id: 'loop/pong'})
  cyre.on('loop/ping', () => {
    hops++
    return link('loop/pong', {hops})
  })
  cyre.on('loop/pong', () => {
    hops++
    return link('loop/ping', {hops})
  })

  const cycleRes = await cyre.call('loop/ping')
  console.log(
    `   Root ok=${cycleRes.ok} | Chain ok=${cycleRes.metadata?.chainResult?.ok} | Total hops: ${hops} | Chain msg: "${cycleRes.metadata?.chainResult?.message ?? cycleRes.message}"\n`
  )

  // --- TEST 4: Real Event-Loop Lag -> Breathing Recuperation -> Priority Bypass ---
  console.log('4️⃣  Testing Real Event-Loop Lag & Breathing Load-Shedding...')
  cyre.channel({id: 'traffic/low', priority: {level: 'low'}})
  cyre.channel({id: 'traffic/critical', priority: {level: 'critical'}})
  cyre.on('traffic/low', () => 'low-ok')
  cyre.on('traffic/critical', () => 'critical-ok')

  const stallEnd = Date.now() + 1100
  while (Date.now() < stallEnd) {
    const spin = Date.now() + 85
    while (Date.now() < spin) {}
    await new Promise(r => setTimeout(r, 15))
  }

  const lowUnderStress = await cyre.call('traffic/low')
  const critUnderStress = await cyre.call('traffic/critical')
  const sysMetrics = control.metrics().system
  console.log(
    `   System stress: ${JSON.stringify(sysMetrics.stress)} | Breathing: ${JSON.stringify(sysMetrics.breathing)}`
  )
  console.log(
    `   Low priority ok=${lowUnderStress.ok} (${lowUnderStress.status}) | Critical priority ok=${critUnderStress.ok}\n`
  )

  // --- TEST 5: 1,000 Branch Create/Destroy Churn (Memory & Store Leak Check) ---
  console.log(
    '5️⃣  Testing 1,000 Branch Create -> Subscribe -> Destroy Cycles...'
  )
  const beforeStores = {...control.metrics().stores}
  for (let i = 0; i < 1000; i++) {
    const b = useBranch(cyre, {id: `ephemeral-${i}`})
    b.channel({id: 'ping'})
    b.on('ping', () => i)
    b.destroy()
  }
  const afterStores = {...control.metrics().stores}
  console.log(`   Stores before: ${JSON.stringify(beforeStores)}`)
  console.log(`   Stores after:  ${JSON.stringify(afterStores)}\n`)

  await control.shutdown()
  console.log('✅ Adversarial suite finished.')
}

runAdversarialTests()
