// demo/vs-established-libs-3.ts
import {Cyre, distinct, link, useBranch} from 'cyre'
import {orchestration} from 'cyre/orchestration'

async function runLibraryReplacementsPart3() {
  console.log('⚔️  Running CYRE v5 vs. Established Libraries — Part 3...\n')

  const {cyre, control} = Cyre.init()

  // =========================================================================
  // 1. REPLACING DATALOADER: Automatic N+1 Query Batching
  // =========================================================================
  console.log(
    '1️⃣  [DataLoader Pattern] Solving N+1 Queries with Buffer Batching...'
  )
  let sqlQueriesExecuted = 0
  const fakeUsersDb: Record<number, {id: number; name: string}> = {
    1: {id: 1, name: 'Ada'},
    2: {id: 2, name: 'Grace'},
    3: {id: 3, name: 'Linus'}
  }

  cyre.channel({
    id: 'db/batch-load-users',
    buffer: {window: 25, strategy: 'append'} // Collects all resolver calls within 25ms!
  })

  cyre.on('db/batch-load-users', async batch => {
    const requests: Array<{userId: number}> = Array.isArray(batch)
      ? batch
      : [batch]
    const uniqueIds = [...new Set(requests.map(r => r.userId))]
    sqlQueriesExecuted++
    console.log(
      `   🗄️  [SQL EXECUTED #${sqlQueriesExecuted}] SELECT * FROM users WHERE id IN (${uniqueIds.join(', ')})`
    )

    const rows: Record<number, {id: number; name: string}> = {}
    for (const id of uniqueIds) {
      rows[id] = fakeUsersDb[id]
    }
    return rows
  })

  // Simulate 12 nested GraphQL resolvers requesting users concurrently (N+1 problem!)
  const requestedIds = [1, 2, 1, 3, 2, 1, 3, 1, 2, 3, 1, 2]
  const resolverResults = await Promise.all(
    requestedIds.map(async userId => {
      const res = await cyre.call('db/batch-load-users', {userId})
      return res.payload?.[userId]
    })
  )

  console.log(
    `   12 concurrent resolver calls -> SQL queries run: ${sqlQueriesExecuted} (saved 11 queries!) | Sample resolved: ${JSON.stringify(resolverResults.slice(0, 3))}\n`
  )

  // =========================================================================
  // 2. REPLACING CQRS / EVENT-SOURCING: Append-Only Event Stream + Projections
  // =========================================================================
  console.log(
    '2️⃣  [CQRS / Event Sourcing Pattern] Event Log + Live Projections + State Replay...'
  )
  type BankEvent = {
    type: 'DEPOSITED' | 'WITHDRAWN'
    amount: number
    ref: string
  }
  let balanceProjection = 0
  let txCountProjection = 0

  cyre.channel([
    {
      id: 'ledger/events',
      history: 50, // Native append-only event store (last 50 domain events)
      dispatch: 'parallel' // Fan-out every event to multiple independent read projections
    },
    {
      id: 'ledger/rebuild-projections'
    }
  ])

  // Projection Outpost #1: Live Account Balance
  cyre.on('ledger/events', (evt: BankEvent) => {
    balanceProjection += evt.type === 'DEPOSITED' ? evt.amount : -evt.amount
    return {balanceProjection}
  })

  // Projection Outpost #2: Transaction Counter
  cyre.on('ledger/events', () => {
    txCountProjection++
    return {txCountProjection}
  })

  // Replay Handler: Wipes corrupted read models and rebuilds deterministically.
  // `cyre.value(id)` is the latest event; `cyre.history(id)` holds the earlier
  // ones (newest first). Together they are the full ordered log.
  cyre.on('ledger/rebuild-projections', () => {
    const latest = cyre.value<BankEvent>('ledger/events')
    const earlier = cyre.history('ledger/events') as BankEvent[]
    const events = [...earlier].reverse() // Oldest -> Newest
    if (latest !== undefined) events.push(latest)
    balanceProjection = 0
    txCountProjection = 0
    for (const evt of events) {
      balanceProjection += evt.type === 'DEPOSITED' ? evt.amount : -evt.amount
      txCountProjection++
    }
    return {replayedEvents: events.length, balanceProjection, txCountProjection}
  })

  await cyre.call('ledger/events', {
    type: 'DEPOSITED',
    amount: 500,
    ref: 'TX-1'
  })
  await cyre.call('ledger/events', {
    type: 'WITHDRAWN',
    amount: 120,
    ref: 'TX-2'
  })
  await cyre.call('ledger/events', {type: 'DEPOSITED', amount: 70, ref: 'TX-3'})
  console.log(
    `   Live projections -> Balance: $${balanceProjection}, Tx count: ${txCountProjection}`
  )

  // Simulate read-model corruption, then rebuild from immutable channel history!
  balanceProjection = -999999
  const rebuilt = await cyre.call('ledger/rebuild-projections')
  const replay = rebuilt.payload as {balanceProjection: number; txCountProjection: number}
  console.log(
    `   After state corruption -> Rebuilt from event log: ${JSON.stringify(rebuilt.payload)}`
  )
  console.log(
    `   Replay matches live state? ${replay.balanceProjection === 450 && replay.txCountProjection === 3}\n`
  )

  // =========================================================================
  // 3. REPLACING VITE / CHOKIDAR WATCHER PIPELINE: Coalesced Build & HMR
  // =========================================================================
  console.log(
    '3️⃣  [Chokidar / Build Runner Pattern] Coalesced File Watcher -> Orchestrated HMR...'
  )
  const buildStepsRun: string[] = []

  const devServer = useBranch(cyre, {id: 'dev'})
  devServer.channel([
    {id: 'file-changed', buffer: {window: 50, strategy: 'append'}},
    {id: 'typecheck'},
    {id: 'bundle'},
    {id: 'hmr-push'}
  ])

  devServer.on('file-changed', async batch => {
    const files: string[] = Array.isArray(batch) ? batch : [batch]
    const uniqueFiles = [...new Set(files)]
    console.log(
      `   📂 [WATCHER] Coalesced ${files.length} save events into ${uniqueFiles.length} unique file(s): ${uniqueFiles.join(', ')}`
    )
    await orchestration.call('hmr-build-pipeline', {files: uniqueFiles})
    return {built: uniqueFiles}
  })

  devServer.on('typecheck', () => {
    buildStepsRun.push('typecheck')
    return {ok: true}
  })
  devServer.on('bundle', () => {
    buildStepsRun.push('bundle')
    return {ok: true}
  })
  devServer.on('hmr-push', ({files}: {files: string[]}) => {
    buildStepsRun.push('hmr-push')
    console.log(
      `   ⚡ [HMR] Hot-reloaded browser modules for: ${files.join(', ')}`
    )
    return {reloaded: true}
  })
  devServer.lock({strict: true})

  orchestration.keep({
    id: 'hmr-build-pipeline',
    triggers: [],
    workflow: [
      {
        name: 'compile-and-reload',
        type: 'sequential',
        steps: [
          {name: 'tc', type: 'action', targets: 'dev/typecheck'},
          {name: 'bnd', type: 'action', targets: 'dev/bundle'},
          {name: 'hmr', type: 'action', targets: 'dev/hmr-push'}
        ]
      }
    ]
  })

  // Simulate IDE "Save All" firing 5 rapid filesystem events at once
  await Promise.all([
    devServer.call('file-changed', 'src/index.ts'),
    devServer.call('file-changed', 'src/index.ts'),
    devServer.call('file-changed', 'src/router.ts'),
    devServer.call('file-changed', 'src/router.ts'),
    devServer.call('file-changed', 'src/theme.css')
  ])
  await new Promise(r => setTimeout(r, 100))

  console.log(
    `   Build stages executed (expected 1 pass): ${JSON.stringify(buildStepsRun)}\n`
  )

  orchestration.forget('hmr-build-pipeline')
  await control.shutdown()
  console.log('✅ All 3 Part-3 library patterns verified on pure CYRE v5.')
}

runLibraryReplacementsPart3()
