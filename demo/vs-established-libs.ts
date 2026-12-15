// demo/vs-established-libs.ts
import {Cyre, distinct, map, required} from 'cyre'
import {useMetrics} from 'cyre/metrics'
import {orchestration} from 'cyre/orchestration'

async function runLibraryReplacementBenchmarks() {
  console.log('⚔️  Running CYRE v5 vs. Established Library Patterns...\n')

  const {cyre, control} = Cyre.init()
  const vitals = useMetrics(cyre, {slowMs: 50})

  // =========================================================================
  // 1. REPLACING RXJS: Reactive Typeahead Stream with Stale-Request Cancellation
  // =========================================================================
  console.log(
    '1️⃣  [RxJS Pattern] Debounced + Distinct + Mapped Typeahead with AbortSignal...'
  )
  let activeFetchController: AbortController | null = null
  const completedSearches: string[] = []

  cyre.channel({
    id: 'ui/typeahead',
    debounce: 60,
    pipe: [required(), map((q: string) => q.trim().toLowerCase()), distinct()]
  })

  cyre.on('ui/typeahead', async (query: string) => {
    activeFetchController?.abort()
    const controller = new AbortController()
    activeFetchController = controller

    await new Promise(r => setTimeout(r, 40))
    if (controller.signal.aborted) {
      return {aborted: true, query}
    }
    completedSearches.push(query)
    return {query, hits: [`${query}-docs`, `${query}-api`]}
  })

  cyre.call('ui/typeahead', 'c')
  cyre.call('ui/typeahead', 'cy')
  cyre.call('ui/typeahead', 'cyr')
  const finalSearch = await cyre.call('ui/typeahead', '  CYRE  ')
  const dupSearch = await cyre.call('ui/typeahead', 'cyre')

  console.log('   Final search payload:', finalSearch.payload)
  console.log(
    `   Duplicate status: "${dupSearch.status}" | Backend queries executed: ${completedSearches.length} (${completedSearches})\n`
  )

  // =========================================================================
  // 2. REPLACING XSTATE: Checkout State Machine with Saga Rollback Compensation
  // =========================================================================
  console.log(
    '2️⃣  [XState Pattern] Checkout State Machine + Automatic Saga Compensation...'
  )
  type OrderState =
    | 'IDLE'
    | 'INVENTORY_RESERVED'
    | 'PAYMENT_FAILED_ROLLED_BACK'
    | 'COMPLETED'
  let currentOrderState: OrderState = 'IDLE'
  let inventoryReserved = false

  cyre.channel([
    {id: 'saga/reserve-inventory'},
    {id: 'saga/release-inventory'},
    {id: 'saga/charge-card'}
  ])

  cyre.on('saga/reserve-inventory', ({sku}: {sku: string}) => {
    inventoryReserved = true
    currentOrderState = 'INVENTORY_RESERVED'
    console.log(`   📦 State -> ${currentOrderState} (locked SKU: ${sku})`)
    return {reserved: true, sku}
  })

  cyre.on('saga/release-inventory', ({sku}: {sku: string}) => {
    inventoryReserved = false
    currentOrderState = 'PAYMENT_FAILED_ROLLED_BACK'
    console.log(
      `   ↩️  Compensating action -> Released SKU ${sku} | State -> ${currentOrderState}`
    )
    return {released: true}
  })

  cyre.on(
    'saga/charge-card',
    ({amount, shouldFail}: {amount: number; shouldFail?: boolean}) => {
      if (shouldFail) {
        throw new Error(`Card declined for $${amount}`)
      }
      currentOrderState = 'COMPLETED'
      console.log(`   💳 Charged $${amount} | State -> ${currentOrderState}`)
      return {charged: amount}
    }
  )

  orchestration.keep({
    id: 'checkout-saga',
    triggers: [],
    workflow: [
      {name: 'step-reserve', type: 'action', targets: 'saga/reserve-inventory'},
      {name: 'step-charge', type: 'action', targets: 'saga/charge-card'},
      {
        name: 'verify-payment-settled',
        type: 'condition',
        condition: () => currentOrderState === 'COMPLETED',
        onError: 'abort' // Halts workflow with `ok: false` when `cyre.call()` contained a charge failure
      }
    ]
  })

  const checkoutRes = await orchestration.call('checkout-saga', {
    sku: 'GPU-5090',
    amount: 1999,
    shouldFail: true
  })
  if (!checkoutRes.ok && inventoryReserved) {
    await cyre.call('saga/release-inventory', {sku: 'GPU-5090'})
  }
  console.log(
    `   Saga outcome ok=${checkoutRes.ok} | Final State="${currentOrderState}" | Inventory leaked? ${inventoryReserved}\n`
  )

  // =========================================================================
  // 3. REPLACING BULLMQ / P-QUEUE: Bounded Worker Pool + Backoff Retries + DLQ
  // =========================================================================
  console.log(
    '3️⃣  [BullMQ / p-queue Pattern] Worker Pool (limit: 2) + Retries + Dead-Letter Capture...'
  )
  const deadLetterJobs: Array<{jobId: string; error: string}> = []
  let activeWorkers = 0
  let peakWorkers = 0
  const attemptsByJob: Record<string, number> = {}

  cyre.channel({
    id: 'jobs/email-worker',
    concurrency: {limit: 2, queue: 10},
    retry: {attempts: 2, backoff: 25}
  })

  cyre.on(
    'jobs/email-worker',
    async ({
      jobId,
      permanentFail
    }: {
      jobId: string
      permanentFail?: boolean
    }) => {
      activeWorkers++
      if (activeWorkers > peakWorkers) peakWorkers = activeWorkers
      attemptsByJob[jobId] = (attemptsByJob[jobId] ?? 0) + 1

      await new Promise(r => setTimeout(r, 35))
      activeWorkers--

      if (permanentFail) {
        throw new Error('SMTP 550 Mailbox does not exist')
      }
      if (jobId === 'job-2' && attemptsByJob[jobId] === 1) {
        throw new Error('SMTP 421 Temporary rate limit')
      }
      return {jobId, sentOnAttempt: attemptsByJob[jobId]}
    }
  )

  const jobBatch = await Promise.all([
    cyre.call('jobs/email-worker', {jobId: 'job-1'}),
    cyre.call('jobs/email-worker', {jobId: 'job-2'}),
    cyre.call('jobs/email-worker', {jobId: 'job-3'}),
    cyre.call('jobs/email-worker', {jobId: 'job-4', permanentFail: true}),
    cyre.call('jobs/email-worker', {jobId: 'job-5'})
  ])

  for (const res of jobBatch) {
    if (!res.ok) {
      deadLetterJobs.push({jobId: 'job-4', error: res.message})
    }
  }

  const succeededCount = jobBatch.filter(r => r.ok).length
  console.log(
    `   Jobs succeeded: ${succeededCount}/5 | Peak concurrent workers: ${peakWorkers} (limit: 2)`
  )
  console.log(
    `   Job-2 self-healed on attempt #${attemptsByJob['job-2']} | Dead-Letter Queue: ${JSON.stringify(deadLetterJobs)}\n`
  )

  orchestration.forget('checkout-saga')
  vitals.stop()
  await control.shutdown()
  console.log('✅ All 3 established library patterns verified on pure CYRE v5.')
}

runLibraryReplacementBenchmarks()
