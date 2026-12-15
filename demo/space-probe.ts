// demo/space-probe.ts
import {Cyre, LogLevel, distinct, map, required, useLog} from 'cyre'
import {useMetrics} from 'cyre/metrics'
import {orchestration} from 'cyre/orchestration'
import {schedule} from 'cyre/schedule'

async function runDeepSpaceMission() {
  console.log(
    '🚀 Launching Deep-Space Probe Long-Running Operations (6s mission)...\n'
  )

  const {cyre, control} = Cyre.init()

  // 1. Live Log Stream & Push Metrics
  const logStream = useLog({level: LogLevel.ERROR})
  const stopLogs = logStream.on(evt => {
    console.log(`📡 [LOG STREAM] ${evt.message}`)
  })

  const vitals = useMetrics(cyre, {slowMs: 80})
  vitals.on('slow-task', e => {
    console.log(
      `🐢 [SLOW TASK] "${e.channelId}" took ${e.durationMs.toFixed(1)}ms`
    )
  })

  // 2. Mission State & Channels
  let fuelLevel = 100
  let sciencePackets = 0
  let relaySynced = 0

  cyre.channel([
    {
      id: 'thrusters/burn',
      concurrency: {limit: 1, queue: 5}, // Serialize thruster burns strictly 1 at a time
      pipe: [required(), map((delta: number) => ({delta}))]
    },
    {
      id: 'science/collect',
      interval: 500, // TimeKeeper repeating channel every 500ms
      repeat: true
    },
    {
      id: 'science/compress',
      debounce: 300 // Collapse rapid science bursts before compressing
    },
    {
      id: 'relay/uplink',
      dispatch: 'parallel',
      timeout: 250 // Enforce per-execution timeout
    },
    {
      id: 'probe/diagnostics',
      pipe: [distinct()]
    }
  ])

  // 3. Handlers (Factory + Outposts)
  cyre.on('thrusters/burn', async ({delta}) => {
    await new Promise(r => setTimeout(r, 95)) // Deliberately > 80ms to trigger slow-task telemetry
    fuelLevel = Math.max(0, fuelLevel - delta)
    console.log(
      `🔥 [THRUSTERS] Course correction burn (-${delta}% fuel -> ${fuelLevel}% remaining)`
    )
    return {fuelLevel}
  })

  cyre.on('science/collect', () => {
    sciencePackets++
    console.log(`🔭 [SENSORS] Collected deep-space packet #${sciencePackets}`)
    cyre.call('science/compress', {packet: sciencePackets})
    return {sciencePackets}
  })

  cyre.on('science/compress', ({packet}) => {
    console.log(
      `🗜️  [COMPRESSOR] Debounced batch ready up to packet #${packet}`
    )
    return {compressedUpTo: packet}
  })

  // Parallel uplink outposts (Antenna A + Telemetry Ledger)
  cyre.on('relay/uplink', async () => {
    await new Promise(r => setTimeout(r, 40))
    relaySynced++
    console.log(`📶 [ANTENNA-A] Transmitted sync #${relaySynced} to Earth`)
    return {antenna: 'A', sync: relaySynced}
  })

  cyre.on('relay/uplink', async () => {
    await new Promise(r => setTimeout(r, 20))
    console.log(`💾 [BLACKBOX] Archived sync #${relaySynced} locally`)
    return {archived: true}
  })

  cyre.on('probe/diagnostics', status => {
    console.log(`🩺 [DIAGNOSTICS] Probe status changed -> ${status}`)
    return status
  })

  // 4. Scheduled Tasks via `cyre/schedule` (powered by TimeKeeper)
  schedule.interval(1200, {
    id: 'earth-uplink-cron',
    channels: ['relay/uplink']
  })

  schedule.once(800, {
    id: 'boot-diagnostic',
    channels: ['probe/diagnostics'],
    payload: 'NOMINAL'
  })

  // 5. Multi-Step Orchestration with Condition + Loop + Sequential Steps
  orchestration.keep({
    id: 'orbital-insertion-maneuver',
    triggers: [],
    workflow: [
      {
        name: 'verify-fuel',
        type: 'condition',
        condition: () => fuelLevel >= 20,
        onError: 'abort'
      },
      {
        name: 'burn-sequence',
        type: 'loop',
        iterations: 3, // Runs 3 serialized thruster burns via concurrency queue
        steps: [
          {
            name: 'fire-engine',
            type: 'action',
            targets: 'thrusters/burn',
            payload: 8
          }
        ]
      },
      {
        name: 'post-burn-sync',
        type: 'sequential',
        steps: [
          {
            name: 'update-status',
            type: 'action',
            targets: 'probe/diagnostics',
            payload: 'ORBIT_LOCKED'
          },
          {name: 'final-uplink', type: 'action', targets: 'relay/uplink'}
        ]
      }
    ]
  })

  // Lock control plane before starting mission clock
  cyre.lock({strict: true})
  console.log(
    '🔒 Control plane locked. Starting TimeKeeper mission timeline...\n'
  )

  // Kick off the repeating sensor channel
  await cyre.call('science/collect')

  // T+1.5s: Trigger the multi-step orbital insertion maneuver
  setTimeout(async () => {
    console.log('\n⏱️  [T+1.5s] Executing Orbital Insertion Orchestration...')
    const res = await orchestration.call('orbital-insertion-maneuver')
    console.log(
      `✅ [ORCHESTRATION] Maneuver complete (ok=${res.ok}, fuel=${fuelLevel}%)\n`
    )
  }, 1500)

  // T+3.0s: Pause sensor collection & scheduled Earth uplink during solar flare
  setTimeout(() => {
    console.log(
      '\n☀️  [T+3.0s] SOLAR FLARE! Pausing sensors & scheduled uplink for 1.5s...'
    )
    cyre.pause('science/collect')
    schedule.pause('earth-uplink-cron')
  }, 3000)

  // T+4.5s: Resume paused timers cleanly without losing schedule
  setTimeout(() => {
    console.log(
      '\n🌤️  [T+4.5s] Flare passed! Resuming sensors & scheduled uplink...'
    )
    cyre.resume('science/collect')
    schedule.resume('earth-uplink-cron')
  }, 4500)

  // T+6.0s: End mission, inspect metrics, and shut down cleanly
  await new Promise(r => setTimeout(r, 6000))

  console.log('\n--- 📊 END-OF-MISSION SUMMARY ---')
  console.log(
    `Fuel remaining: ${fuelLevel}% | Science packets: ${sciencePackets} | Earth syncs: ${relaySynced}`
  )
  console.log(
    'Tracked channels:',
    vitals
      .channels()
      .map(c => `${c.id} (runs:${c.count}, max:${c.maxMs.toFixed(1)}ms)`)
      .join(' | ')
  )

  schedule.cancel('earth-uplink-cron')
  orchestration.forget('orbital-insertion-maneuver')
  stopLogs()
  vitals.stop()
  await control.shutdown()
  console.log('\n🛰️  Deep-space mission shutdown complete.')
}

runDeepSpaceMission()
