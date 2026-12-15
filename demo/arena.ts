// demo/arena.ts
import {Cyre, link, useBranch} from 'cyre'
import {useMetrics} from 'cyre/metrics'
import {schedule} from 'cyre/schedule'

type PlayerInput = {tick: number; dx: number; dy: number; fire?: boolean}
type WorldSnapshot = {
  tick: number
  players: Record<string, {x: number; y: number; hp: number}>
}

async function runArenaNetcode() {
  console.log(
    '🎮 Booting CYRE Authoritative 20Hz Arena Netcode & Rollback Server...\n'
  )

  const {cyre, control} = Cyre.init()
  const vitals = useMetrics(cyre, {slowMs: 15})

  const PLAYERS = ['p1-nova', 'p2-viper']
  const world: WorldSnapshot = {
    tick: 0,
    players: {
      'p1-nova': {x: 0, y: 0, hp: 100},
      'p2-viper': {x: 10, y: 0, hp: 100}
    }
  }
  const inputLog: Array<{playerId: string; input: PlayerInput}> = []
  let matchActive = true

  // 1. Provision Isolated Player Branches (Buffered Input Batching per Player)
  for (const playerId of PLAYERS) {
    const pBranch = useBranch(cyre, {id: playerId})

    pBranch.channel([
      {
        id: 'input-stream',
        buffer: {window: 45, strategy: 'append'} // Batch rapid client packets into 50ms server ticks
      },
      {
        id: 'hud-sync' // Outpost channel pushed down to each player's client
      }
    ])

    // Factory handler: normalize batched inputs into authoritative simulation queue
    pBranch.on('input-stream', batch => {
      if (!matchActive) return {dropped: true}
      const packets: PlayerInput[] = Array.isArray(batch) ? batch : [batch]
      for (const pkt of packets) {
        inputLog.push({playerId, input: pkt})
        const p = world.players[playerId]
        p.x += pkt.dx
        p.y += pkt.dy
        if (pkt.fire) {
          const targetId = PLAYERS.find(id => id !== playerId)!
          const target = world.players[targetId]
          if (Math.abs(p.x - target.x) <= 5) {
            target.hp = Math.max(0, target.hp - 25)
            console.log(
              `💥 [HIT] ${playerId} hit ${targetId} at tick #${world.tick}! (${targetId} HP: ${target.hp})`
            )
          }
        }
      }
      return {applied: packets.length}
    })

    // Outpost handler: player-specific state snapshot delivery
    pBranch.on('hud-sync', (snap: WorldSnapshot) => {
      return {
        deliveredTo: playerId,
        tick: snap.tick,
        hp: snap.players[playerId].hp
      }
    })

    pBranch.lock({strict: true})
  }

  // 2. Server Tick Loop (20Hz = 50ms -> activates TimeKeeper's <1016ms High-Precision Tier!)
  cyre.channel([
    {
      id: 'server/world-tick',
      interval: 50,
      repeat: true
    },
    {
      // Rolling ring buffer of the last 20 world snapshots for rollback.
      // history() records what a channel is CALLED with, and the tick is
      // called with no payload - so each tick writes its snapshot here.
      id: 'server/snapshots',
      state: true,
      history: 20
    },
    {
      id: 'server/rollback-resim',
      concurrency: {limit: 1, queue: 5} // Serialize lag-compensation rollbacks
    },
    {
      id: 'server/broadcast-state',
      dispatch: 'parallel'
    },
    {
      id: 'server/match-over'
    }
  ])

  // Authoritative 50ms Physics & State Snapshot Tick
  cyre.on('server/world-tick', () => {
    if (!matchActive) return world
    world.tick++
    const snapshot: WorldSnapshot = structuredClone(world)
    cyre.call('server/snapshots', snapshot)
    // Chain every 4th tick to broadcast snapshots to all player outposts
    if (world.tick % 4 === 0) {
      return link('server/broadcast-state', snapshot)
    }
    return snapshot
  })

  // Fan-out snapshot to every player branch in parallel
  for (const playerId of PLAYERS) {
    cyre.on('server/broadcast-state', async (snap: WorldSnapshot) => {
      const res = await cyre.call(`${playerId}/hud-sync`, snap)
      return res.payload
    })
  }

  const allSnapshots = (): WorldSnapshot[] => {
    const latest = cyre.value<WorldSnapshot>('server/snapshots')
    const earlier = cyre.history('server/snapshots') as WorldSnapshot[]
    return latest ? [latest, ...earlier] : earlier
  }

  // Lag-Compensation Rollback Handler (rewinds state using `cyre.history()`, injects late packet, re-simulates!)
  cyre.on(
    'server/rollback-resim',
    ({latePlayer, lateInput}: {latePlayer: string; lateInput: PlayerInput}) => {
      // newest first: the latest snapshot, then the earlier ones
      const snapshots = allSnapshots()
      const rewindTarget =
        snapshots.find(s => s.tick <= lateInput.tick) ??
        snapshots[snapshots.length - 1]
      console.log(
        `⏪ [ROLLBACK] Late packet from ${latePlayer} (for tick #${lateInput.tick})! Rewinding from tick #${world.tick} -> #${rewindTarget?.tick ?? 0}...`
      )

      // Restore historical positions & re-apply late input + subsequent inputs
      if (rewindTarget) {
        world.players = structuredClone(rewindTarget.players)
      }
      const p = world.players[latePlayer]
      p.x += lateInput.dx
      p.y += lateInput.dy
      if (lateInput.fire) {
        const targetId = PLAYERS.find(id => id !== latePlayer)!
        const target = world.players[targetId]
        if (Math.abs(p.x - target.x) <= 5) {
          target.hp = Math.max(0, target.hp - 25)
          console.log(
            `🎯 [ROLLBACK HIT CONFIRMED] ${latePlayer}'s lag-compensated shot landed! (${targetId} HP: ${target.hp})`
          )
        }
      }
      return {
        rewoundTo: rewindTarget?.tick ?? 0,
        currentTick: world.tick,
        players: structuredClone(world.players)
      }
    }
  )

  // Match-Over Handler triggered by `cyre/schedule`
  cyre.on('server/match-over', () => {
    matchActive = false
    cyre.pause('server/world-tick')
    console.log(
      '\n🏁 [MATCH OVER] Scheduled match timer expired! Final World State:',
      JSON.stringify(world.players)
    )
    return world
  })

  // Schedule match end at +900ms via `cyre/schedule`
  schedule.once(900, {
    id: 'arena-match-clock',
    channels: ['server/match-over']
  })

  // Lock server topology
  cyre.lock({strict: true})
  console.log(
    '🔒 Authoritative game server locked. Starting 20Hz TimeKeeper tick loop...\n'
  )

  // Kick off the 50ms authoritative world tick
  await cyre.call('server/world-tick')

  // --- SIMULATE LIVE MULTIPLAYER MATCH ---
  // Burst of rapid movement inputs from both players (collapsed by 45ms input buffers)
  await Promise.all([
    cyre.call('p1-nova/input-stream', {tick: 1, dx: 3, dy: 0}),
    cyre.call('p1-nova/input-stream', {tick: 2, dx: 3, dy: 0}),
    cyre.call('p2-viper/input-stream', {tick: 1, dx: -2, dy: 0})
  ])

  await new Promise(r => setTimeout(r, 250))

  // Nova moves closer and fires!
  await cyre.call('p1-nova/input-stream', {tick: 5, dx: 2, dy: 0, fire: true})

  await new Promise(r => setTimeout(r, 250))

  // Simulate a 150ms lagged packet arriving late from Viper -> triggers Rollback & Re-Simulation!
  const rollbackRes = await cyre.call('server/rollback-resim', {
    latePlayer: 'p2-viper',
    lateInput: {tick: Math.max(1, world.tick - 4), dx: -1, dy: 0, fire: true}
  })
  console.log('   Rollback result:', JSON.stringify(rollbackRes.payload))

  // Wait for `schedule.once(900)` to end the match cleanly
  await new Promise(r => setTimeout(r, 500))

  const tickMetrics = cyre.metrics('server/world-tick')
  console.log(
    `📊 Server tick executions: ${tickMetrics.executionCount} | Stored rollback snapshots: ${allSnapshots().length}`
  )

  schedule.cancel('arena-match-clock')
  vitals.stop()
  await control.shutdown()
  console.log('\n✅ Arena netcode simulation complete.')
}

runArenaNetcode()
