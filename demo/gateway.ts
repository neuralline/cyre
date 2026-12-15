// demo/gateway.ts
import {Cyre, link, useBranch} from 'cyre'
import {errorProne, mostGated, useMetrics} from 'cyre/metrics'

type ApiRequest = {
  tenantId: 'acme' | 'globex'
  apiKey: string
  event: string
  payload: Record<string, unknown>
}

async function runMultiTenantGateway() {
  console.log(
    '🌐 Booting CYRE Multi-Tenant API Gateway & Webhook Dispatcher...\n'
  )

  const {cyre, control} = Cyre.init()
  const vitals = useMetrics(cyre, {slowMs: 60})

  // Valid API keys & tenant quarantine state
  const VALID_KEYS: Record<string, string> = {
    acme: 'sk_live_acme_991',
    globex: 'sk_live_globex_774'
  }
  const quarantinedTenants = new Set<string>()
  const deadLetterQueue: Array<{
    tenantId: string
    event: string
    reason: string
  }> = []

  // 1. Global Security & Quarantine Firewall via `control.intercept()`
  control.intercept({
    before: (id, payload: any) => {
      if (id === 'gateway/ingest') {
        const req = payload as ApiRequest
        // Scenario A: Block forged / missing API keys at the edge
        if (!req?.tenantId || VALID_KEYS[req.tenantId] !== req.apiKey) {
          console.log(
            `🛡️  [FIREWALL] Rejected forged/invalid API key for tenant "${req?.tenantId ?? 'unknown'}"`
          )
          return false
        }
        // Scenario E: Block auto-quarantined tenants
        if (quarantinedTenants.has(req.tenantId)) {
          console.log(
            `⛔ [QUARANTINE] Blocked traffic from quarantined tenant "${req.tenantId}"`
          )
          return false
        }
      }
      return true
    }
  })

  // 2. Provision Isolated Tenant Branches (Independent Rate Limits + Webhook Egress)
  // Tenant ACME: Strict 100ms throttle, flaky webhook that recovers on attempt #3
  const acme = useBranch(cyre, {id: 'acme'})
  acme.channel([
    {id: 'ingress', throttle: 100},
    {
      id: 'webhook-deliver',
      retry: {attempts: 3, backoff: attempt => attempt * 35}, // 35ms -> 70ms exponential backoff
      timeout: 120
    }
  ])

  let acmeWebhookCalls = 0
  acme.on('ingress', (req: ApiRequest) => {
    return link('acme/webhook-deliver', req)
  })
  acme.on('webhook-deliver', async (req: ApiRequest) => {
    acmeWebhookCalls++
    if (acmeWebhookCalls <= 2) {
      throw new Error(
        `HTTP 503 Service Unavailable (attempt #${acmeWebhookCalls})`
      )
    }
    console.log(
      `✅ [ACME WEBHOOK] Delivered "${req.event}" on attempt #${acmeWebhookCalls}!`
    )
    return {delivered: true, attempt: acmeWebhookCalls}
  })
  acme.lock({strict: true})

  // Tenant GLOBEX: Fast 30ms throttle, but endpoint hangs (Slowloris) or crashes repeatedly
  const globex = useBranch(cyre, {id: 'globex'})
  globex.channel([
    {id: 'ingress', throttle: 30},
    {
      id: 'webhook-deliver',
      retry: {attempts: 2, backoff: 20},
      timeout: 55 // Strict 55ms SLA timeout against hanging customer servers
    }
  ])

  globex.on('ingress', (req: ApiRequest) => {
    return link('globex/webhook-deliver', req)
  })
  globex.on('webhook-deliver', async (req: ApiRequest) => {
    if (req.event === 'slowloris.hang') {
      await new Promise(r => setTimeout(r, 200)) // Hangs way past 55ms timeout!
      return {delivered: true}
    }
    throw new Error('HTTP 500 Internal Server Error (Globex endpoint down)')
  })
  globex.lock({strict: true})

  // 3. Central Gateway Router
  cyre.channel({id: 'gateway/ingest'})
  cyre.on('gateway/ingest', async (req: ApiRequest) => {
    const res = await cyre.call(`${req.tenantId}/ingress`, req)
    // Throttled requests go back to the client as HTTP 429 (it retries).
    // Only deliveries that actually failed are dead-lettered.
    if (!res.ok && res.status !== 'throttled') {
      deadLetterQueue.push({
        tenantId: req.tenantId,
        event: req.event,
        reason: res.message
      })
    }
    return res
  })

  // 4. Live SLA Monitor: Auto-Quarantine Any Tenant With High Error Ratio!
  vitals.on('channel-error', err => {
    if (err.channelId.startsWith('globex/')) {
      const rows = vitals.channels()
      const bad = errorProne(rows, {minRatio: 0.5})
      if (
        bad.some(r => r.id.startsWith('globex/')) &&
        !quarantinedTenants.has('globex')
      ) {
        quarantinedTenants.add('globex')
        console.log(
          `🚨 [SLA AUTO-QUARANTINE] Globex breached error threshold -> circuit opened!`
        )
      }
    }
  })

  cyre.lock({strict: true})
  console.log(
    '🔒 Multi-tenant gateway locked. Simulating 5 adversarial traffic scenarios...\n'
  )

  // --- SCENARIO 1: Forged API Key Attack ---
  console.log('1️⃣  Scenario 1: Forged API Key Injection...')
  const forged = await cyre.call('gateway/ingest', {
    tenantId: 'acme',
    apiKey: 'sk_forged_hacker_000',
    event: 'invoice.paid',
    payload: {amount: 9999}
  })
  console.log(`   Result: ok=${forged.ok}, status="${forged.status}"\n`)

  // --- SCENARIO 2: Noisy Neighbor Flood (ACME spams 5 requests; Globex stays unaffected!) ---
  console.log(
    '2️⃣  Scenario 2: Noisy Neighbor Burst (ACME throttled while Globex stays fast)...'
  )
  const acmeBurst = await Promise.all(
    Array.from({length: 5}, (_, i) =>
      cyre.call('gateway/ingest', {
        tenantId: 'acme',
        apiKey: VALID_KEYS.acme,
        event: `order.created.${i}`,
        payload: {index: i}
      })
    )
  )
  const acmeAccepted = acmeBurst.filter(r => r.ok && r.payload?.ok).length
  const acmeThrottled = acmeBurst.filter(
    r => r.payload?.status === 'throttled'
  ).length
  console.log(
    `   ACME burst -> ${acmeAccepted} delivered (after 2 auto-retries!), ${acmeThrottled} throttled\n`
  )

  // --- SCENARIO 3: Slowloris Hanging Customer Webhook (55ms Timeout Containment) ---
  console.log(
    '3️⃣  Scenario 3: Globex Slowloris Hanging Webhook (200ms hang vs 55ms timeout)...'
  )
  const hangStart = performance.now()
  const hangRes = await cyre.call('gateway/ingest', {
    tenantId: 'globex',
    apiKey: VALID_KEYS.globex,
    event: 'slowloris.hang',
    payload: {}
  })
  const hangElapsed = performance.now() - hangStart
  console.log(
    `   Contained in ${hangElapsed.toFixed(1)}ms | Inner ok=${hangRes.payload?.ok} | Msg="${hangRes.payload?.message}"\n`
  )

  // --- SCENARIO 4: Sustained Globex Outage -> SLA Auto-Quarantine -> Post-Quarantine Reject ---
  console.log('4️⃣  Scenario 4: Globex Outage Triggers Auto-Quarantine...')
  await new Promise(r => setTimeout(r, 40))
  await cyre.call('gateway/ingest', {
    tenantId: 'globex',
    apiKey: VALID_KEYS.globex,
    event: 'user.signup',
    payload: {userId: 42}
  })

  // Next request from Globex is blocked immediately at the edge firewall without touching worker queues!
  const blockedPostQuarantine = await cyre.call('gateway/ingest', {
    tenantId: 'globex',
    apiKey: VALID_KEYS.globex,
    event: 'user.signup',
    payload: {userId: 43}
  })
  console.log(
    `   Post-quarantine request ok=${blockedPostQuarantine.ok} (status="${blockedPostQuarantine.status}")\n`
  )

  // --- SCENARIO 5: Post-Incident Gateway Telemetry & Dead-Letter Queue Report ---
  console.log('5️⃣  Scenario 5: Gateway Telemetry & Dead-Letter Queue Audit...')
  const rows = vitals.channels()
  console.log(
    '   Most gated channels:',
    mostGated(rows, 2)
      .map(c => `${c.id} (throttled:${c.throttleCount})`)
      .join(', ')
  )
  console.log(
    `   Dead-Letter Queue entries (${deadLetterQueue.length}):`,
    deadLetterQueue
  )

  vitals.stop()
  await control.shutdown()
  console.log('\n✅ Multi-tenant API gateway simulation complete.')
}

runMultiTenantGateway()
