// demo/crdt-sync.ts
import {Cyre, link, useBranch} from 'cyre'
import {useMetrics} from 'cyre/metrics'
import {orchestration} from 'cyre/orchestration'
import {schedule} from 'cyre/schedule'

type CrdtOp = {
  opId: string
  clientId: string
  clock: number
  field: string
  value: string
  timestamp: number
}

async function runCollaborativeSyncEngine() {
  console.log('📝 Booting CYRE Local-First Collaborative CRDT Sync Engine...\n')

  const {cyre, control} = Cyre.init()
  const vitals = useMetrics(cyre, {slowMs: 30})

  // Shared server truth + per-client local replicas
  const serverDoc: Record<
    string,
    {value: string; clock: number; author: string}
  > = {
    title: {value: 'Untitled Spec', clock: 0, author: 'system'},
    status: {value: 'DRAFT', clock: 0, author: 'system'}
  }
  let serverOnline = true

  const CLIENTS = ['alice-laptop', 'bob-tablet']
  const clientDocs: Record<string, typeof serverDoc> = {
    'alice-laptop': structuredClone(serverDoc),
    'bob-tablet': structuredClone(serverDoc)
  }
  const offlineOutbox: Record<string, CrdtOp[]> = {
    'alice-laptop': [],
    'bob-tablet': []
  }

  // 1. Provision Isolated Client Replicas via `useBranch`
  // Replaces: separate Redux/Zustand stores + local debounce/buffer queues
  for (const clientId of CLIENTS) {
    const client = useBranch(cyre, {id: clientId})

    client.channel([
      {
        id: 'local-edit',
        buffer: {window: 80, strategy: 'append'} // Coalesce rapid keystrokes into sync batches
      },
      {
        id: 'push-sync',
        retry: {attempts: 2, backoff: 30} // Auto-retry transient network blips
      },
      {
        id: 'apply-remote' // Outpost listener updating local client state
      }
    ])

    // Factory handler: optimistic local update + queue to server sync
    client.on('local-edit', async batch => {
      const ops: CrdtOp[] = Array.isArray(batch) ? batch : [batch]
      for (const op of ops) {
        const current = clientDocs[clientId][op.field]
        if (!current || op.clock >= current.clock) {
          clientDocs[clientId][op.field] = {
            value: op.value,
            clock: op.clock,
            author: clientId
          }
        }
        offlineOutbox[clientId].push(op)
      }
      console.log(
        `⌨️  [${clientId}] Applied ${ops.length} optimistic edit(s) locally`
      )
      return link(`${clientId}/push-sync`, {clientId})
    })

    // Sync handler: pushes queued outbox ops to cloud server (or holds in outbox if offline!)
    client.on('push-sync', async () => {
      if (!serverOnline) {
        throw new Error(
          `${clientId} is OFFLINE — holding ${offlineOutbox[clientId].length} op(s) in outbox`
        )
      }
      const pending = offlineOutbox[clientId].splice(0)
      if (pending.length === 0) return {synced: 0}

      const res = await cyre.call('cloud/merge-ops', {clientId, ops: pending})
      return res.payload
    })

    // Outpost handler: converge local replica when server broadcasts merged state
    client.on('apply-remote', (mergedDoc: typeof serverDoc) => {
      clientDocs[clientId] = structuredClone(mergedDoc)
      return {converged: true, clientId}
    })

    client.lock({strict: true})
  }

  // 2. Cloud Merge & Conflict-Resolution Pipeline (`waterfall` dispatch!)
  // Replaces: separate CRDT merge middleware + broadcast pub/sub
  cyre.channel([
    {
      id: 'cloud/merge-ops',
      dispatch: 'waterfall', // Stage 1: Vector-Clock LWW Merge -> Stage 2: Audit Log -> Stage 3: Broadcast
      concurrency: {limit: 1, queue: 20}
    },
    {
      id: 'cloud/broadcast-doc',
      dispatch: 'parallel'
    }
  ])

  // Waterfall Stage 1: Last-Write-Wins (Vector Clock + Deterministic Tie-Breaker)
  cyre.on(
    'cloud/merge-ops',
    ({clientId, ops}: {clientId: string; ops: CrdtOp[]}) => {
      let appliedCount = 0
      for (const op of ops) {
        const existing = serverDoc[op.field]
        const winsTie =
          op.clock === existing?.clock && op.clientId > existing.author
        if (!existing || op.clock > existing.clock || winsTie) {
          serverDoc[op.field] = {
            value: op.value,
            clock: op.clock,
            author: op.clientId
          }
          appliedCount++
        }
      }
      console.log(
        `☁️  [CLOUD MERGE] Merged ${appliedCount}/${ops.length} op(s) from ${clientId}`
      )
      return {appliedCount, doc: structuredClone(serverDoc)}
    }
  )

  // Waterfall Stage 2: Trigger parallel broadcast to all connected clients
  cyre.on(
    'cloud/merge-ops',
    async (stage1: {appliedCount: number; doc: typeof serverDoc}) => {
      if (stage1.appliedCount > 0 && serverOnline) {
        await cyre.call('cloud/broadcast-doc', stage1.doc)
      }
      return stage1
    }
  )

  // Fan-out converged document to all client branches in parallel
  for (const clientId of CLIENTS) {
    cyre.on('cloud/broadcast-doc', async (doc: typeof serverDoc) => {
      return (await cyre.call(`${clientId}/apply-remote`, doc)).payload
    })
  }

  // 3. Reconnect Reconciliation Workflow (`cyre/orchestration`) + Periodic Background Sync (`cyre/schedule`)
  // Replaces: XState + node-cron
  orchestration.keep({
    id: 'reconnect-reconcile',
    triggers: [],
    workflow: [
      {
        name: 'flush-alice',
        type: 'action',
        targets: 'alice-laptop/push-sync'
      },
      {
        name: 'flush-bob',
        type: 'action',
        targets: 'bob-tablet/push-sync'
      }
    ]
  })

  schedule.interval(400, {
    id: 'background-anti-entropy',
    channels: ['alice-laptop/push-sync', 'bob-tablet/push-sync']
  })

  cyre.lock({strict: true})
  console.log('🔒 Collaborative sync engine locked.\n')

  // --- SCENARIO 1: Online Typing Coalesced by Buffer & Synced Across Clients ---
  console.log('--- SCENARIO 1: Alice Types Rapidly While Online ---')
  await Promise.all([
    cyre.call('alice-laptop/local-edit', {
      opId: '1',
      clientId: 'alice-laptop',
      clock: 1,
      field: 'title',
      value: 'CYRE Arch',
      timestamp: 100
    }),
    cyre.call('alice-laptop/local-edit', {
      opId: '2',
      clientId: 'alice-laptop',
      clock: 2,
      field: 'title',
      value: 'CYRE Architecture v5',
      timestamp: 110
    })
  ])
  await new Promise(r => setTimeout(r, 150))
  console.log(
    '   Bob converged title:',
    clientDocs['bob-tablet'].title.value,
    '\n'
  )

  // --- SCENARIO 2: Network Drops! Alice & Bob Edit Same Field Offline Concurrently ---
  console.log('--- SCENARIO 2: Network Partition! Concurrent Offline Edits ---')
  serverOnline = false
  schedule.pause('background-anti-entropy')

  // Alice edits `status` at clock=3; Bob edits `status` concurrently at clock=4 (higher clock wins!)
  await cyre.call('alice-laptop/local-edit', {
    opId: '3',
    clientId: 'alice-laptop',
    clock: 3,
    field: 'status',
    value: 'REVIEW',
    timestamp: 200
  })
  await cyre.call('bob-tablet/local-edit', {
    opId: '4',
    clientId: 'bob-tablet',
    clock: 4,
    field: 'status',
    value: 'APPROVED',
    timestamp: 205
  })
  await new Promise(r => setTimeout(r, 150))
  console.log(
    `   Outbox queued while offline -> Alice: ${offlineOutbox['alice-laptop'].length}, Bob: ${offlineOutbox['bob-tablet'].length}\n`
  )

  // --- SCENARIO 3: Reconnect! Orchestration Reconciles Both Outboxes & Converges Replicas ---
  console.log('--- SCENARIO 3: Reconnect Reconciliation Workflow ---')
  serverOnline = true
  await orchestration.call('reconnect-reconcile')

  console.log('   Server truth:', JSON.stringify(serverDoc))
  console.log('   Alice state: ', JSON.stringify(clientDocs['alice-laptop']))
  console.log('   Bob state:   ', JSON.stringify(clientDocs['bob-tablet']))
  console.log(
    '   Perfect convergence across server + both offline clients?',
    JSON.stringify(serverDoc) === JSON.stringify(clientDocs['alice-laptop']) &&
      JSON.stringify(serverDoc) === JSON.stringify(clientDocs['bob-tablet'])
  )

  schedule.cancel('background-anti-entropy')
  orchestration.forget('reconnect-reconcile')
  vitals.stop()
  await control.shutdown()
  console.log('\n✅ Collaborative CRDT sync simulation complete.')
}

runCollaborativeSyncEngine()
