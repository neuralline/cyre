// demo/ai.ts
// Terminal demo showing CYRE's AI-powered orchestration and incident response system

import {Cyre, distinct, link, map, required, when} from 'cyre'
import {useMetrics} from 'cyre/metrics'
import {orchestration} from 'cyre/orchestration'

async function runMission() {
  console.log('🛰️  Booting Orbital Station OS...\n')

  // 1. Initialize: separate app handle (`cyre`) from privileged shell (`control`)
  const {cyre, control} = Cyre.init()

  // Live push-based telemetry (zero polling)
  const vitals = useMetrics(cyre, {slowMs: 25})
  vitals.on('channel-error', e => {
    console.log(
      `🚨 [ALERT] Containment caught error on "${e.channelId}": ${e.message}`
    )
  })

  // 2. Commission the Explicit Allowlist (Factory Channels)
  cyre.channel([
    {
      id: 'telemetry/co2',
      throttle: 200, // Protect against sensor spam
      pipe: [
        required(),
        distinct(), // Ignore duplicate readings
        map((ppm: number) => ({ppm, critical: ppm > 1200})),
        when(reading => reading.critical) // Only escalate dangerous CO2 spikes
      ],
      link: 'incident/trigger' // Automatically chain critical spikes to incident response
    },
    {
      id: 'incident/trigger',
      priority: {level: 'critical'}
    },
    {
      id: 'scrubbers/boost',
      retry: {attempts: 2, backoff: 50} // Auto-retry flaky hardware
    },
    {
      id: 'crew/alert',
      dispatch: 'parallel',
      errorStrategy: 'continue' // One broken speaker must NOT stop cabin lights from flashing
    },
    {
      id: 'station/heartbeat',
      interval: 400,
      repeat: 3 // Driven by TimeKeeper heartbeat
    }
  ])

  // 3. Attach Factory Handlers (Domain Logic)
  let scrubberAttempts = 0

  cyre.on('telemetry/co2', reading => {
    console.log(`⚠️  [SENSOR] Critical CO2 spike detected: ${reading.ppm} ppm`)
    return reading
  })

  cyre.on('incident/trigger', async reading => {
    console.log(
      `🧠 [FACTORY] Escalating CO2 emergency (${reading.ppm} ppm) to orchestration...`
    )
    await orchestration.call('co2-emergency-protocol', reading)
    return {escalated: true}
  })

  cyre.on('scrubbers/boost', () => {
    scrubberAttempts++
    if (scrubberAttempts === 1) {
      throw new Error('Scrubber valve #1 jammed!') // Simulated hardware throw
    }
    console.log(
      `🔧 [HARDWARE] CO2 scrubbers running at 200% (attempt #${scrubberAttempts})`
    )
    return {airflow: 'MAX'}
  })

  // 4. Attach Outpost Handlers (1-to-Many Local Delivery)
  cyre.on('crew/alert', () => {
    throw new Error('Deck B intercom offline!') // Unguarded throw — CYRE contains it
  })

  cyre.on('crew/alert', ({ppm}) => {
    console.log(
      `💡 [OUTPOST - LIGHTS] Flashing red emergency strobes (CO2: ${ppm} ppm)`
    )
  })

  cyre.on('crew/alert', ({ppm}) => {
    console.log(
      `📟 [OUTPOST - HUD] Updating crew wrist displays: "HIGH CO2 (${ppm} ppm)"`
    )
  })

  cyre.on('station/heartbeat', () => {
    console.log('💓 [TIMEKEEPER] Station heartbeat nominal')
  })

  // 5. Define Multi-Step Emergency Workflow
  orchestration.keep({
    id: 'co2-emergency-protocol',
    triggers: [],
    workflow: [
      {name: 'boost-scrubbers', type: 'action', targets: 'scrubbers/boost'},
      {name: 'notify-crew', type: 'action', targets: 'crew/alert'}
    ]
  })

  // 6. Lock the Control Plane — no unauthorized channels or handlers allowed at runtime
  cyre.lock({strict: true})
  console.log('🔒 Control plane locked. Runtime traffic starting...\n')

  // --- LIVE SIMULATION ---

  // A. Rogue module tries to inject an unauthorized backdoor channel
  const rogue = cyre.channel({id: 'airlock/override'})
  console.log(`🛡️  Rogue channel blocked? ${!rogue.ok} (${rogue.message})\n`)

  // B. Sensor floods noisy data: normal readings, duplicates, throttled bursts, then a real spike
  await cyre.call('telemetry/co2', 420) // Skipped by `when(ppm > 1200)`
  await cyre.call('telemetry/co2', 1450) // Passes pipe -> triggers orchestration -> retries scrubber -> alerts crew!
  const burst = await cyre.call('telemetry/co2', 1500) // Throttled (within 200ms window)
  console.log(
    `⏱️  Rapid sensor burst status: "${burst.status}" (${burst.message})\n`
  )

  // Interval channels start on their first call - then TimeKeeper repeats them
  await cyre.call('station/heartbeat')

  // Let TimeKeeper finish the 3 heartbeats
  await new Promise(r => setTimeout(r, 1400))

  // 7. Clean teardown via privileged `control` handle
  vitals.stop()
  await control.shutdown()
  console.log(
    '\n✅ Station shutdown complete. Process survived all faults cleanly.'
  )
}

runMission()
