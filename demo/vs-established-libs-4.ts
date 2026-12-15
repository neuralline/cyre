// demo/vs-established-libs-4.ts
import {Cyre, link, map, useBranch} from 'cyre'

async function runLibraryReplacementsPart4() {
  console.log(
    '⚔️  Running CYRE v5 vs. Established Libraries — Part 4 (Finale)...\n'
  )

  const {cyre, control} = Cyre.init()

  // =========================================================================
  // 1. REPLACING OPENTELEMETRY: Automatic Distributed Trace & Span Collector
  // =========================================================================
  console.log(
    '1️⃣  [OpenTelemetry Pattern] Zero-Instrumentation Trace & Span Tree...'
  )
  type TraceSpan = {
    spanId: string
    parentId: string | null
    channel: string
    durationMs: number
    ok: boolean
    status: string
  }
  const collectedSpans: TraceSpan[] = []
  // Open spans, innermost last. A link() chain nests each hop inside the
  // previous one (before A, before B, after B, after A), so a stack gives
  // every span its parent with no instrumentation inside the handlers.
  const openSpans: Array<{spanId: string; startedAt: number}> = []
  let spanCounter = 0

  control.intercept({
    before: id => {
      if (id.startsWith('svc/')) {
        openSpans.push({spanId: `span-${++spanCounter}`, startedAt: performance.now()})
      }
      return true
    },
    after: (id, _payload, res) => {
      if (!id.startsWith('svc/')) return
      const span = openSpans.pop()
      if (!span) return
      collectedSpans.push({
        spanId: span.spanId,
        parentId: openSpans.at(-1)?.spanId ?? null,
        channel: id,
        durationMs: Number((performance.now() - span.startedAt).toFixed(3)),
        ok: res.ok,
        status: res.status
      })
    }
  })

  cyre.channel([
    {id: 'svc/api-gateway', link: 'svc/auth-verify'},
    {id: 'svc/auth-verify', link: 'svc/billing-quote'},
    {id: 'svc/billing-quote'}
  ])

  cyre.on('svc/api-gateway', req => ({...req, gatewayAt: Date.now()}))
  cyre.on('svc/auth-verify', req => ({...req, userRole: 'enterprise'}))
  cyre.on('svc/billing-quote', req => ({quote: 499, role: req.userRole}))

  const traceRes = await cyre.call('svc/api-gateway', {requestId: 'req-900'})
  // Each hop's response carries the next hop's in metadata.chainResult:
  // walk to the end of the chain for the final service's output
  let leaf = traceRes
  while (leaf.metadata?.chainResult) leaf = leaf.metadata.chainResult as typeof traceRes
  console.log('   Final chained response:', leaf.payload)
  console.log(
    `   Captured ${collectedSpans.length} correlated spans automatically (root first):`
  )
  for (const span of [...collectedSpans].reverse()) {
    console.log(
      `     ${span.spanId} <- parent ${span.parentId ?? 'none'} | ${span.channel} | ${span.durationMs}ms | ${span.status}`
    )
  }
  console.log('')

  // =========================================================================
  // 2. REPLACING LAUNCHDARKLY / UNLEASH: Feature Flags, Canary & Kill-Switch
  // =========================================================================
  console.log(
    '2️⃣  [LaunchDarkly Pattern] Canary Percentage Rollout + Instant Kill-Switch...'
  )
  const flags = useBranch(cyre, {id: 'flags'})

  flags.channel([
    {
      id: 'new-checkout-ui',
      pipe: [
        // Deterministic 50% canary bucket based on userId hash
        map((ctx: {userId: number}) => ({
          userId: ctx.userId,
          enabled: ctx.userId % 2 === 0,
          variant: ctx.userId % 2 === 0 ? 'v2-canary' : 'v1-control'
        }))
      ]
    },
    {
      id: 'ai-assistant-beta',
      block: true // Instant emergency kill-switch (`block: true` rejects all calls immediately!)
    }
  ])

  flags.on('new-checkout-ui', evalResult => evalResult)
  flags.on('ai-assistant-beta', () => ({enabled: true}))
  flags.lock({strict: true})

  const user101 = await flags.call('new-checkout-ui', {userId: 101})
  const user102 = await flags.call('new-checkout-ui', {userId: 102})
  const killedFeature = await flags.call('ai-assistant-beta', {userId: 102})

  console.log('   User 101 (odd bucket): ', user101.payload)
  console.log('   User 102 (even bucket):', user102.payload)
  console.log(
    `   Kill-switched flag ok=${killedFeature.ok} (status="${killedFeature.status}")\n`
  )

  // =========================================================================
  // 3. REPLACING MQTT / AEDES BROKER: IoT Edge Topics + Retained Messages
  // =========================================================================
  console.log(
    '3️⃣  [MQTT Broker Pattern] IoT Device Topics + Retained Last-Known State...'
  )
  const sensor01 = useBranch(cyre, {id: 'sensor-01'})

  sensor01.channel({
    id: 'temperature',
    state: true, // Acts like an MQTT "Retained Message": the latest reading stays readable via value()
    throttle: 50, // Protects broker from noisy hardware chatter
    payload: {celsius: 20.0, status: 'BOOT'}
  })

  sensor01.on('temperature', reading => reading)
  sensor01.lock({strict: true})

  // Edge sensor publishes a reading, then goes silent
  await sensor01.call('temperature', {celsius: 24.6, status: 'NOMINAL'})
  // Rapid noisy duplicate 5ms later is throttled
  const noisy = await sensor01.call('temperature', {
    celsius: 24.7,
    status: 'NOISY'
  })

  // A late-joining dashboard reads the retained last-known reading without
  // triggering the channel (a call here would itself be throttled)
  const retained = sensor01.value('temperature')
  console.log(
    `   Noisy sensor spike throttled? ${noisy.status === 'throttled'}`
  )
  console.log(
    `   Late-joining dashboard retained reading: ${JSON.stringify(retained)}\n`
  )

  await control.shutdown()
  console.log('✅ All 4 library replacement showcases complete!')
}

runLibraryReplacementsPart4()
