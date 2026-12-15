// demo/guide.ts
import {Cyre, link, map, required, useBranch} from 'cyre'
import {errorProne, hottest, mostGated, useMetrics} from 'cyre/metrics'
import {orchestration} from 'cyre/orchestration'

async function runGridSimulation() {
  console.log('⚡ Booting Autonomous Power Grid Controller...\n')

  // 1. Initialize with tuned breathing thresholds to observe live load-shedding
  const {cyre, control} = Cyre.init({
    breathing: {
      rates: {min: 25, base: 100, max: 500, recovery: 250},
      stress: {low: 0.2, medium: 0.4, high: 0.6, critical: 0.75},
      limits: {maxCallRate: 150}
    },
    timing: {recuperation: 800}
  })

  // 2. Push-based Telemetry & Recuperation Watcher
  const vitals = useMetrics(cyre, {slowMs: 20})
  let sawRecuperation = false
  vitals.on('recuperation', e => {
    if (e.recuperating) sawRecuperation = true
    console.log(
      e.recuperating
        ? '🫁 [BREATHING] CRITICAL STRESS -> Entering RECUPERATION (shedding non-critical calls)'
        : '🫁 [BREATHING] Stress subsided -> Exiting RECUPERATION'
    )
  })

  // 3. Hierarchical Branches (path + local id = full global address, e.g. 'north/meter-ingest')
  const north = useBranch(cyre, {id: 'north'})
  const south = useBranch(cyre, {id: 'south'})

  for (const [name, sub] of [
    ['north', north],
    ['south', south]
  ] as const) {
    // Local branch IDs stay slash-free so branch.call() prefixes `north/` or `south/`
    sub.channel([
      {
        id: 'meter-ingest',
        buffer: {window: 120, strategy: 'append'}
      },
      {
        id: 'transformer-load',
        dispatch: 'waterfall',
        pipe: [required(), map((kw: number) => ({substation: name, kw}))]
      }
    ])

    // Outpost listener for batched meter readings
    sub.on('meter-ingest', batch => {
      const readings = Array.isArray(batch) ? batch : [batch]
      const avg = readings.reduce((sum, r) => sum + r.kw, 0) / readings.length
      console.log(
        `📊 [${name.toUpperCase()} BUFFER] Flushed ${readings.length} meter packet(s) (avg: ${avg.toFixed(1)} kW)`
      )
      return {count: readings.length, avg}
    })

    // Waterfall Stage 1: Raw load -> Thermal factor
    sub.on('transformer-load', data => ({
      ...data,
      thermalTemp: 45 + data.kw * 0.08
    }))

    // Waterfall Stage 2: Check overload threshold
    sub.on('transformer-load', data => ({
      ...data,
      overloaded: data.thermalTemp > 95
    }))

    // Waterfall Stage 3: Route overload dynamically via link()
    sub.on('transformer-load', data => {
      if (data.overloaded) {
        console.log(
          `🔥 [${name.toUpperCase()} TRANSFORMER] OVERLOAD! Temp: ${data.thermalTemp.toFixed(1)}°C`
        )
        return link('grid/surge-balancer', data)
      }
      return data
    })

    // Lock each substation branch independently
    sub.lock({strict: true})
  }

  // 4. Held (Lazy-Loaded) Branch — hydrates on first call into 'emergency/isolate-sector'
  let emergencyModuleLoaded = false
  const emergencyBranch = cyre.branch('emergency', {
    lockAfterLoad: true,
    load: async () => {
      await new Promise(r => setTimeout(r, 30))
      emergencyModuleLoaded = true
      console.log(
        '📦 [LAZY LOAD] Emergency Dispatch branch hydrated on demand!'
      )

      emergencyBranch.channel({
        id: 'isolate-sector',
        priority: {level: 'critical'}
      })
      emergencyBranch.on('isolate-sector', ({substation, thermalTemp}) => {
        console.log(
          `🛑 [BREAKER TRIPPED] Isolated ${substation.toUpperCase()} at ${thermalTemp.toFixed(1)}°C!`
        )
        return {isolated: true, substation}
      })
    }
  })

  // 5. Root Grid Channels (Race Dispatch + Priority Gating)
  cyre.channel([
    {
      id: 'grid/surge-balancer',
      priority: {level: 'critical'},
      link: 'emergency/isolate-sector'
    },
    {
      id: 'grid/backup-sync',
      dispatch: 'race',
      priority: {level: 'critical'}
    },
    {
      id: 'analytics/telemetry-log',
      priority: {level: 'low'}
    }
  ])

  cyre.on('grid/surge-balancer', async alert => {
    console.log(
      `⚖️  [BALANCER] Redistributing surge from ${alert.substation}...`
    )
    await orchestration.call('blackout-prevention', alert)
    return alert
  })

  // 3 Competing Backup Generators for `race` dispatch
  cyre.on('grid/backup-sync', async () => {
    await new Promise(r => setTimeout(r, 90))
    return 'Hydro-Turbine-B (90ms)'
  })
  cyre.on('grid/backup-sync', async () => {
    await new Promise(r => setTimeout(r, 20))
    return 'Flywheel-Bank-A (20ms)'
  })
  cyre.on('grid/backup-sync', async () => {
    throw new Error('Diesel-Gen-C failed to ignite')
  })

  cyre.on('analytics/telemetry-log', () => ({logged: true}))

  // 6. Multi-Step Blackout Prevention Orchestration
  orchestration.keep({
    id: 'blackout-prevention',
    triggers: [],
    workflow: [
      {name: 'spin-up-backup', type: 'action', targets: 'grid/backup-sync'}
    ]
  })

  // Lock root now — substations are locked, held `emergency` branch remains armed
  cyre.lock({strict: true})
  console.log(
    '🔒 Root & substation branches locked (held emergency branch armed).\n'
  )

  // --- PHASE 1: Buffered Smart Meter Burst ---
  console.log('--- PHASE 1: Smart Meter Telemetry Burst ---')
  await Promise.all([
    north.call('meter-ingest', {kw: 310}),
    north.call('meter-ingest', {kw: 340}),
    north.call('meter-ingest', {kw: 325}),
    south.call('meter-ingest', {kw: 290})
  ])
  await new Promise(r => setTimeout(r, 160))

  // --- PHASE 2: Waterfall Overload -> Held Branch Hydration -> Race Backup ---
  console.log('\n--- PHASE 2: Solar Storm Surge & Waterfall Cascade ---')
  await north.call('transformer-load', 400) // 77°C (Normal)
  const surgeRes = await south.call('transformer-load', 750) // 105°C -> OVERLOAD!
  // Each hop's response carries the next hop's in metadata.chainResult:
  // walk to the end of the chain for the emergency breaker's own output
  let leaf = surgeRes
  while (leaf.metadata?.chainResult) leaf = leaf.metadata.chainResult as typeof surgeRes
  console.log(
    `🏆 [CHAIN RESULT] ok=${surgeRes.ok} | Emergency breaker output: ${JSON.stringify(leaf.payload)}`
  )
  console.log(
    `${emergencyModuleLoaded ? '✅' : '❌'} Held emergency branch loaded by link? ${emergencyModuleLoaded}\n`
  )

  // --- PHASE 3: Sustained 1.2s Stress Flood to Cross Breathing Sample Tick ---
  console.log(
    '--- PHASE 3: Sustained Stress Flood & Priority Load-Shedding ---'
  )
  let shedCount = 0
  let acceptedLow = 0
  const endAt = Date.now() + 1200
  while (Date.now() < endAt) {
    const res = await cyre.call('analytics/telemetry-log', {ts: Date.now()})
    if (!res.ok) shedCount++
    else acceptedLow++
    await new Promise(r => setTimeout(r, 2))
  }

  const criticalCheck = await cyre.call('grid/backup-sync')
  console.log(
    `📉 Low-priority analytics: ${acceptedLow} accepted, ${shedCount} shed by breathing guard`
  )
  if (!sawRecuperation) {
    console.log(
      '   (Stress stayed below the critical threshold on this machine, so recuperation never engaged and nothing was shed.)'
    )
  }
  console.log(
    `🚨 Critical channel under load: ok=${criticalCheck.ok} (${criticalCheck.payload})\n`
  )

  // --- PHASE 4: Live Metrics Report ---
  console.log('--- PHASE 4: Post-Incident Telemetry Analysis ---')
  const rows = vitals.channels()
  console.log(
    '🔥 Hottest channels:',
    hottest(rows, 3)
      .map(c => `${c.id} (${c.count})`)
      .join(', ')
  )
  console.log(
    '🚧 Most gated channels:',
    mostGated(rows, 2)
      .map(c => `${c.id} (buf:${c.bufferCount})`)
      .join(', ')
  )
  console.log(
    '💥 Error-prone channels:',
    errorProne(rows)
      .map(c => `${c.id} (${c.errors} errs)`)
      .join(', ') || 'none'
  )

  vitals.stop()
  await control.shutdown()
  console.log('\n✅ Grid simulation complete.')
}

runGridSimulation()
