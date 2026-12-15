// demo/raft.ts
import {Cyre, useBranch} from 'cyre'

type LogEntry = {term: number; index: number; key: string; value: string}

async function runConsensusCluster() {
  console.log(
    '🏛️  Booting 5-Node Raft-Style Consensus Cluster on Pure CYRE Channels...\n'
  )

  const {cyre, control} = Cyre.init()
  const NODE_IDS = ['node-1', 'node-2', 'node-3', 'node-4', 'node-5']
  const QUORUM = 3 // Majority of 5

  // Cluster-wide state tracked per node
  const nodeState: Record<
    string,
    {
      role: 'leader' | 'follower' | 'crashed'
      term: number
      log: LogEntry[]
      kv: Record<string, string>
    }
  > = {}

  // 1. Provision 5 Isolated Database Nodes via `useBranch`
  for (const id of NODE_IDS) {
    nodeState[id] = {role: 'follower', term: 1, log: [], kv: {}}
    const node = useBranch(cyre, {id})

    // Local node channels (pure core primitives: channel, on, call, history)
    node.channel([
      {id: 'append-entry', history: 20}, // Replicate a WAL entry from Leader
      {id: 'vote-request'}, // Participate in Leader Election
      {id: 'read-local'} // Serve local KV read
    ])

    // Handler: Replicate log entry & commit to local KV store
    node.on('append-entry', (entry: LogEntry) => {
      const state = nodeState[id]
      if (state.role === 'crashed') {
        throw new Error(`${id} is unreachable (network partition / crash)`)
      }
      state.term = Math.max(state.term, entry.term)
      state.log.push(entry)
      state.kv[entry.key] = entry.value
      return {node: id, ackIndex: entry.index}
    })

    // Handler: Cast election vote
    node.on(
      'vote-request',
      ({term, candidate}: {term: number; candidate: string}) => {
        const state = nodeState[id]
        if (state.role === 'crashed') {
          throw new Error(`${id} offline during election`)
        }
        if (term >= state.term) {
          state.term = term
          state.role = id === candidate ? 'leader' : 'follower'
          return {voter: id, granted: true}
        }
        return {voter: id, granted: false}
      }
    )

    // Handler: Read committed local state
    node.on('read-local', (key: string) => {
      const state = nodeState[id]
      if (state.role === 'crashed') throw new Error(`${id} offline`)
      return {
        node: id,
        value: state.kv[key] ?? null,
        logLength: state.log.length
      }
    })

    // Lock each node's internal surface
    node.lock({strict: true})
  }

  // 2. Cluster Control Plane Channels (Quorum Broadcasts + Dynamic Leader Routing)
  cyre.channel([
    {
      id: 'cluster/elect-leader',
      dispatch: 'parallel',
      errorStrategy: 'continue',
      collectResults: 'all'
    },
    {
      id: 'cluster/replicate-quorum',
      dispatch: 'parallel',
      errorStrategy: 'continue',
      collectResults: 'all'
    },
    {
      id: 'client/write'
    },
    {
      id: 'client/read',
      dispatch: 'race' // Fastest healthy replica wins the read
    }
  ])

  // Broadcast vote requests across all 5 branches in parallel
  for (const id of NODE_IDS) {
    cyre.on('cluster/elect-leader', async req => {
      const res = await cyre.call(`${id}/vote-request`, req)
      if (!res.ok) throw new Error(res.message)
      return res.payload
    })

    // Fan-out log replication to all 5 branches in parallel
    cyre.on('cluster/replicate-quorum', async (entry: LogEntry) => {
      const res = await cyre.call(`${id}/append-entry`, entry)
      if (!res.ok) throw new Error(res.message)
      return res.payload
    })

    // Race reads across all nodes (fastest live node wins)
    cyre.on('client/read', async (key: string) => {
      const res = await cyre.call(`${id}/read-local`, key)
      if (!res.ok) throw new Error(res.message)
      return res.payload
    })
  }

  // Client write gateway: finds active leader, appends to WAL, and checks Quorum ACK
  let commitIndex = 0
  cyre.on(
    'client/write',
    async ({key, value}: {key: string; value: string}) => {
      const leaderId = NODE_IDS.find(id => nodeState[id].role === 'leader')
      if (!leaderId) {
        return {committed: false, reason: 'NO_LEADER_ELECTED'}
      }

      commitIndex++
      const entry: LogEntry = {
        term: nodeState[leaderId].term,
        index: commitIndex,
        key,
        value
      }
      const rep = await cyre.call('cluster/replicate-quorum', entry)
      const acks = Array.isArray(rep.payload) ? rep.payload.length : 0

      return {
        committed: acks >= QUORUM,
        leader: leaderId,
        acks: `${acks}/${NODE_IDS.length}`,
        entry
      }
    }
  )

  // Freeze entire cluster topology
  cyre.lock({strict: true})
  console.log('🔒 5-node cluster topology locked.\n')

  // --- SCENARIO 1: Elect node-1 as Leader & Commit Writes ---
  const election1 = await cyre.call('cluster/elect-leader', {
    term: 1,
    candidate: 'node-1'
  })
  const votes1 = Array.isArray(election1.payload) ? election1.payload.length : 0
  console.log(`🗳️  Election Term 1: ${votes1}/5 votes -> Leader: node-1`)

  const w1 = await cyre.call('client/write', {
    key: 'config:region',
    value: 'eu-west-2'
  })
  const w2 = await cyre.call('client/write', {
    key: 'config:replicas',
    value: '5'
  })
  console.log('✍️  Write #1:', w1.payload)
  console.log('✍️  Write #2:', w2.payload)

  // --- SCENARIO 2: Leader (`node-1`) & `node-2` Crash! Cluster Survives with 3/5 Quorum ---
  console.log('\n💥 CHAOS EVENT: Leader node-1 and follower node-2 crash!')
  nodeState['node-1'].role = 'crashed'
  nodeState['node-2'].role = 'crashed'

  // Re-elect node-3 in Term 2 with the 3 surviving nodes
  const election2 = await cyre.call('cluster/elect-leader', {
    term: 2,
    candidate: 'node-3'
  })
  const votes2 = Array.isArray(election2.payload) ? election2.payload.length : 0
  console.log(`🗳️  Election Term 2: ${votes2}/5 votes -> New Leader: node-3`)

  // Client writes seamlessly route to new leader `node-3` and achieve 3/5 quorum
  const w3 = await cyre.call('client/write', {
    key: 'config:failover',
    value: 'active'
  })
  console.log('✍️  Write #3 (post-failover):', w3.payload)

  // Race read across surviving nodes
  const readRes = await cyre.call('client/read', 'config:failover')
  console.log('⚡ Fastest quorum read (`race` dispatch):', readRes.payload)

  // --- SCENARIO 3: 3rd Node Crashes -> Quorum Lost (2/5 < 3) -> Writes Safely Rejected ---
  console.log(
    '\n💥 CHAOS EVENT: node-4 crashes! Only 2/5 nodes alive (below quorum)...'
  )
  nodeState['node-4'].role = 'crashed'

  const w4 = await cyre.call('client/write', {
    key: 'config:unsafe',
    value: 'should-fail'
  })
  console.log('🛑 Write #4 (split-brain protection):', w4.payload)

  // Inspect WAL history stored natively inside surviving leader `node-3`
  console.log(
    '\n📜 Surviving Leader (node-3) native channel history count:',
    cyre.history('node-3/append-entry').length
  )

  await control.shutdown()
  console.log('\n✅ Consensus cluster simulation complete.')
}

runConsensusCluster()
