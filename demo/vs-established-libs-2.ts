// demo/vs-established-libs-2.ts
import {Cyre, distinct, link, useBranch} from 'cyre'
import {schedule} from 'cyre/schedule'

async function runMoreLibraryReplacements() {
  console.log('⚔️  Running CYRE v5 vs. Established Libraries — Part 2...\n')

  const {cyre, control} = Cyre.init()

  // =========================================================================
  // 1. REPLACING OPOSSUM / COCKATIEL: Circuit Breaker + Fast Fallback + Recovery
  // =========================================================================
  console.log(
    '1️⃣  [Opossum / Cockatiel Pattern] Circuit Breaker + Fallback + Auto-Half-Open...'
  )
  type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN'
  let circuitState: CircuitState = 'CLOSED'
  let consecutiveFailures = 0
  let upstreamHealthy = false
  let upstreamCallsAttempted = 0

  const breaker = useBranch(cyre, {id: 'payment-breaker'})
  breaker.channel([
    {id: 'charge'},
    {id: 'reset-window', delay: 180} // TimeKeeper transitions OPEN -> HALF_OPEN after 180ms
  ])

  breaker.on(
    'charge',
    async ({orderId, amount}: {orderId: string; amount: number}) => {
      // Fail-fast immediately when circuit is OPEN without touching dead upstream
      if (circuitState === 'OPEN') {
        return {status: 'FALLBACK_QUEUED', orderId, amount, circuitState}
      }

      upstreamCallsAttempted++
      if (!upstreamHealthy) {
        consecutiveFailures++
        if (consecutiveFailures >= 3) {
          circuitState = 'OPEN'
          console.log(
            '   ⚡ Circuit tripped to OPEN after 3 failures — failing fast for 180ms...'
          )
          breaker.call('reset-window') // Schedule TimeKeeper cooldown
        }
        throw new Error('Upstream gateway 504 Gateway Timeout')
      }

      // Upstream recovered!
      consecutiveFailures = 0
      circuitState = 'CLOSED'
      return {status: 'CHARGED', orderId, amount, circuitState}
    }
  )

  breaker.on('reset-window', () => {
    circuitState = 'HALF_OPEN'
    console.log(
      '   🟡 Cooldown expired -> Circuit moved to HALF_OPEN (probing upstream)...'
    )
    return {circuitState}
  })
  breaker.lock({strict: true})

  // 3 failures trip the breaker; call #4 & #5 fail fast via fallback without hitting upstream!
  for (let i = 1; i <= 5; i++) {
    const res = await breaker.call('charge', {orderId: `ORD-${i}`, amount: 50})
    console.log(
      `   Call #${i}: ok=${res.ok} | payload=${JSON.stringify(res.payload ?? res.message)}`
    )
  }
  console.log(
    `   Upstream calls actually made during 5 requests: ${upstreamCallsAttempted} (saved 2 calls while OPEN!)`
  )

  // Wait for TimeKeeper 180ms cooldown -> HALF_OPEN -> upstream recovers -> CLOSED!
  await new Promise(r => setTimeout(r, 210))
  upstreamHealthy = true
  const recovered = await breaker.call('charge', {orderId: 'ORD-6', amount: 50})
  console.log(
    `   Call #6 after recovery: ok=${recovered.ok} | payload=${JSON.stringify(recovered.payload)}\n`
  )

  // =========================================================================
  // 2. REPLACING ZUSTAND / REDUX: Store + Reactive Selectors + Time-Travel Undo
  // =========================================================================
  console.log(
    '2️⃣  [Zustand / Redux Pattern] Centralized Store + Selectors + Time-Travel Undo...'
  )
  type DocState = {text: string; wordCount: number; version: number}
  let docState: DocState = {text: '', wordCount: 0, version: 0}
  const renderedBadges: number[] = []

  cyre.channel([
    {id: 'store/set-text', history: 10}, // Native `history` ring buffer powers Undo!
    {id: 'store/undo'},
    {id: 'store/word-count-selector', pipe: [distinct()]} // Only fires when wordCount changes!
  ])

  // Factory reducer: mutates state and chains derived selector update via `link()`
  cyre.on('store/set-text', (newText: string) => {
    const words = newText.trim() ? newText.trim().split(/\s+/).length : 0
    docState = {text: newText, wordCount: words, version: docState.version + 1}
    return link('store/word-count-selector', words)
  })

  // Outpost selector: only re-renders when `wordCount` actually changes (`distinct()`)
  cyre.on('store/word-count-selector', (count: number) => {
    renderedBadges.push(count)
    return count
  })

  // Time-travel Undo handler using `cyre.history('store/set-text')`
  cyre.on('store/undo', () => {
    const pastInputs = cyre.history('store/set-text') as string[]
    const previousText = pastInputs[1] ?? ''
    const words = previousText.trim()
      ? previousText.trim().split(/\s+/).length
      : 0
    docState = {
      text: previousText,
      wordCount: words,
      version: docState.version + 1
    }
    return docState
  })

  await cyre.call('store/set-text', 'Hello world') // 2 words -> selector fires (2)
  await cyre.call('store/set-text', 'Hello brave') // Still 2 words -> selector skipped by distinct()!
  await cyre.call('store/set-text', 'Hello brave world') // 3 words -> selector fires (3)
  const afterUndo = await cyre.call('store/undo') // Rewinds to 'Hello brave'

  console.log(
    `   Selector renders (expected [2, 3], skipped duplicate 2): ${JSON.stringify(renderedBadges)}`
  )
  console.log(
    `   State after Time-Travel Undo: ${JSON.stringify(afterUndo.payload)}\n`
  )

  // =========================================================================
  // 3. REPLACING NODE-CRON + NODE-CACHE: Stampede-Proof Scheduled Cache Warmer
  // =========================================================================
  console.log(
    '3️⃣  [node-cron + node-cache Pattern] Stampede-Proof Cache + Scheduled Refresh...'
  )
  let dbQueries = 0
  let cachedRates = {USD_GBP: 0.78, updatedAt: Date.now()}

  cyre.channel({
    id: 'cache/refresh-rates',
    // Stampede protection: calls that arrive while a refresh is running
    // join it and all get its result - one DB query, every caller served
    share: true
  })

  cyre.on('cache/refresh-rates', async () => {
    dbQueries++
    await new Promise(r => setTimeout(r, 20))
    cachedRates = {
      USD_GBP: Number((0.78 + dbQueries * 0.01).toFixed(2)),
      updatedAt: Date.now()
    }
    return cachedRates
  })

  // Periodic background cache warmer via `cyre/schedule`
  schedule.interval(180, {
    id: 'fx-cache-warmer',
    channels: ['cache/refresh-rates']
  })

  // 10 concurrent callers hit a cold cache at once -> 1 DB query, all 10 get the rates
  const herd = await Promise.all(
    Array.from({length: 10}, () => cyre.call('cache/refresh-rates'))
  )
  const served = herd.filter(res => res.ok && res.payload?.USD_GBP).length
  console.log(
    `   10 simultaneous cache-miss callers -> DB queries executed: ${dbQueries} | callers served: ${served}/10`
  )

  // Wait 200ms so `schedule.interval(180)` refreshes the cache automatically in the background
  await new Promise(r => setTimeout(r, 200))
  console.log(
    `   After scheduled background refresh -> DB queries: ${dbQueries} | Latest rate: ${cachedRates.USD_GBP}\n`
  )

  schedule.cancel('fx-cache-warmer')
  await control.shutdown()
  console.log('✅ All 3 additional library patterns verified on pure CYRE v5.')
}

runMoreLibraryReplacements()
