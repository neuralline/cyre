// demo/tough-love-claims.ts
// Tough-love audit: checks every "CYRE replaces X" claim against live behaviour

/*

      C.Y.R.E - T.O.U.G.H - L.O.V.E - C.L.A.I.M.S

      Each row of the "libraries CYRE replaces" table is put to a test
      that the replaced library would pass. The verdict is computed from
      what was measured, never hard-coded:

        HOLDS    the claim is true as written
        PARTIAL  the core works, but the library does something CYRE does not
        GAP      the claim, as written, is not true today

      Run: npx tsx demo/tough-love-claims.ts

*/

import {existsSync, readFileSync} from 'fs'
import {dirname, join} from 'path'
import * as cyreApi from 'cyre'
import {Cyre, LogLevel, distinct, map} from 'cyre'
import {orchestration} from 'cyre/orchestration'
import {schedule} from 'cyre/schedule'
import {hottest, useMetrics} from 'cyre/metrics'

type Verdict = 'HOLDS' | 'PARTIAL' | 'GAP'
const rows: Array<{claim: string; verdict: Verdict; evidence: string}> = []
const record = (claim: string, verdict: Verdict, evidence: string): void => {
  rows.push({claim, verdict, evidence})
  const mark = verdict === 'HOLDS' ? '✅' : verdict === 'PARTIAL' ? '🟡' : '❌'
  console.log(`${mark} ${verdict.padEnd(7)} ${claim}\n           ${evidence}`)
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function audit(): Promise<void> {
  const {cyre, control} = Cyre.init()
  // Expected failures (thrown handlers, timeouts) are part of the tests -
  // keep the console to the verdicts
  control.logLevel(LogLevel.CRITICAL)
  console.log('\n🥊 CYRE v5 tough-love audit: every library claim, tested live\n')

  // ---------------------------------------------------------------------
  // 1. EventEmitter3 / mitt: an allowlisted bus that never throws
  // ---------------------------------------------------------------------
  cyre.channel({id: 'bus/boom'})
  cyre.on('bus/boom', () => {
    throw new Error('handler crashed')
  })
  let threw = false
  let ghost, boom
  try {
    ghost = await cyre.call('bus/not-registered', 1)
    boom = await cyre.call('bus/boom', 1)
  } catch {
    threw = true
  }
  record(
    'Event bus (EventEmitter3, mitt): allowlist + never-throw',
    !threw && ghost?.status === 'rejected' && boom?.ok === false ? 'HOLDS' : 'GAP',
    `unregistered id -> ${ghost?.status}; crashing handler -> ok=${boom?.ok} (${boom?.status}); call() threw: ${threw}`
  )

  // ---------------------------------------------------------------------
  // 2a. RxJS operators: debounce + map + distinct
  // ---------------------------------------------------------------------
  const searches: string[] = []
  cyre.channel({
    id: 'rx/search',
    debounce: 30,
    pipe: [map((q: string) => q.trim().toLowerCase()), distinct()]
  })
  cyre.on('rx/search', (q: string) => {
    searches.push(q)
    return q
  })
  cyre.call('rx/search', ' Cy')
  cyre.call('rx/search', ' Cyr')
  await cyre.call('rx/search', ' CYRE ')
  await cyre.call('rx/search', 'cyre')
  record(
    'RxJS operators (debounceTime, map, distinctUntilChanged)',
    searches.length === 1 && searches[0] === 'cyre' ? 'HOLDS' : 'GAP',
    `4 keystrokes + 1 duplicate -> handler ran ${searches.length}x with ${JSON.stringify(searches)}`
  )

  // ---------------------------------------------------------------------
  // 2b. RxJS switchMap: a newer request cancels the one in flight
  // ---------------------------------------------------------------------
  const finished: string[] = []
  cyre.channel({id: 'rx/fetch'})
  cyre.on('rx/fetch', async (q: string) => {
    await sleep(40)
    finished.push(q) // a side effect switchMap would never let happen
    return q
  })
  const first = new AbortController()
  const stale = cyre.call('rx/fetch', 'old', {signal: first.signal})
  await sleep(5)
  first.abort()
  await cyre.call('rx/fetch', 'new')
  const staleRes = await stale
  record(
    'RxJS switchMap: cancel the in-flight request',
    staleRes.status === 'cancelled' && !finished.includes('old')
      ? 'HOLDS'
      : staleRes.status === 'cancelled'
        ? 'PARTIAL'
        : 'GAP',
    `caller of the old request -> ${staleRes.status}, but its handler still finished: ${finished.includes('old')} (handlers get no AbortSignal)`
  )

  // ---------------------------------------------------------------------
  // 3. XState: guarded workflow + an exported machine primitive
  // ---------------------------------------------------------------------
  let shipped = false
  cyre.channel([{id: 'xs/charge'}, {id: 'xs/ship'}])
  cyre.on('xs/charge', () => {
    throw new Error('card declined')
  })
  cyre.on('xs/ship', () => {
    shipped = true
  })
  let paid = false
  orchestration.keep({
    id: 'xs/checkout',
    triggers: [],
    workflow: [
      {name: 'charge', type: 'action', targets: 'xs/charge'},
      {name: 'paid?', type: 'condition', condition: () => paid, onError: 'abort'},
      {name: 'ship', type: 'action', targets: 'xs/ship'}
    ]
  })
  const saga = await orchestration.call('xs/checkout', {})
  const hasMachine = 'useMachine' in cyreApi || 'createMachine' in cyreApi
  record(
    'XState: guarded workflows + state machines',
    !saga.ok && !shipped && hasMachine ? 'HOLDS' : !saga.ok && !shipped ? 'PARTIAL' : 'GAP',
    `failed charge aborts before ship: ${!shipped} (ok=${saga.ok}); machine primitive exported: ${hasMachine} (useMachine exists only as a demo)`
  )
  orchestration.forget('xs/checkout')

  // ---------------------------------------------------------------------
  // 4a. p-queue / fastq: bounded concurrency
  // ---------------------------------------------------------------------
  let active = 0
  let peak = 0
  cyre.channel({id: 'q/work', concurrency: {limit: 2, queue: 10}})
  cyre.on('q/work', async (n: number) => {
    peak = Math.max(peak, ++active)
    await sleep(10)
    active--
    return n
  })
  const jobs = await Promise.all([1, 2, 3, 4, 5, 6].map(n => cyre.call('q/work', n)))
  record(
    'p-queue / fastq: bounded worker pool',
    peak === 2 && jobs.every(r => r.ok) ? 'HOLDS' : 'GAP',
    `6 jobs, limit 2 -> peak concurrency ${peak}, ${jobs.filter(r => r.ok).length}/6 completed`
  )

  // ---------------------------------------------------------------------
  // 4b. BullMQ priority lanes: a critical job jumps a queue of low ones
  // ---------------------------------------------------------------------
  const order: string[] = []
  cyre.channel({id: 'q/lanes', concurrency: {limit: 1, queue: 10}})
  cyre.on('q/lanes', async (job: string) => {
    order.push(job)
    await sleep(5)
  })
  await Promise.all([
    cyre.call('q/lanes', 'running'),
    cyre.call('q/lanes', 'low-1'),
    cyre.call('q/lanes', 'low-2'),
    cyre.call('q/lanes', 'critical', {priority: 'critical'} as any)
  ])
  record(
    'BullMQ: priority lanes (low -> critical)',
    order[1] === 'critical' ? 'HOLDS' : 'GAP',
    `run order ${order.join(' -> ')}: queues are FIFO; priority only matters during breathing recuperation. No persistence across restarts either`
  )

  // ---------------------------------------------------------------------
  // 5. p-retry / p-timeout
  // ---------------------------------------------------------------------
  let tries = 0
  cyre.channel({id: 'rt/flaky', retry: {attempts: 3, backoff: attempt => attempt * 5}})
  cyre.on('rt/flaky', () => {
    if (++tries < 3) throw new Error('transient')
    return 'ok'
  })
  const flaky = await cyre.call('rt/flaky', 1)
  cyre.channel({id: 'rt/slow'})
  cyre.on('rt/slow', () => sleep(200))
  const startedAt = performance.now()
  const slow = await cyre.call('rt/slow', 1, {timeout: 30})
  const settledMs = performance.now() - startedAt
  record(
    'p-retry / p-timeout: retries with backoff, call timeouts',
    flaky.ok && tries === 3 && slow.status === 'failed' && settledMs < 80 ? 'HOLDS' : 'GAP',
    `flaky handler ok after ${tries} tries; 200ms handler with 30ms timeout settled in ${settledMs.toFixed(0)}ms (${slow.status})`
  )

  // ---------------------------------------------------------------------
  // 6. opossum / cockatiel: flip a kill switch at runtime, after lock
  // ---------------------------------------------------------------------
  cyre.channel({id: 'cb/payments'})
  cyre.on('cb/payments', () => 'charged')
  const beforeKill = await cyre.call('cb/payments')
  const kill = cyre.channel({id: 'cb/payments', block: true}) // re-register blocked
  const whileKilled = await cyre.call('cb/payments')
  cyre.channel({id: 'cb/payments'}) // re-register unblocked
  const revived = await cyre.call('cb/payments')
  const hasRuntimeToggle =
    typeof (control as any).block === 'function' || typeof (cyre as any).block === 'function'
  const hasBreaker = 'circuitBreaker' in cyreApi || 'breaker' in cyreApi
  record(
    'opossum / cockatiel: circuit breaker + runtime kill switch',
    hasBreaker && hasRuntimeToggle ? 'HOLDS' : whileKilled.status === 'rejected' ? 'PARTIAL' : 'GAP',
    `kill by re-registering: ${beforeKill.payload} -> ${whileKilled.status} -> ${revived.ok ? revived.payload : revived.status} (registration ok=${kill.ok}); ` +
      `toggle without re-registering: ${hasRuntimeToggle}; re-registering is refused once locked; built-in breaker: ${hasBreaker}`
  )

  // ---------------------------------------------------------------------
  // 7. node-cron / croner: cron parsing, validation, next-run visibility
  // ---------------------------------------------------------------------
  cyre.channel({id: 'cron/tick'})
  cyre.on('cron/tick', () => 'tick')
  const valid = schedule.task({
    id: 'cron/weekday-9am',
    triggers: [{cron: '0 9 * * 1-5', timezone: 'Europe/London', channels: ['cron/tick']}]
  })
  const invalid = schedule.task({
    id: 'cron/bad',
    triggers: [{cron: '61 25 * * *', channels: ['cron/tick']}]
  })
  const task = schedule.get('cron/weekday-9am') as any
  const nextRunVisible = !!task && Object.keys(task).some(k => /next/i.test(k))
  schedule.cancel('cron/weekday-9am')
  schedule.cancel('cron/bad')
  record(
    'node-cron / croner: cron + timezones',
    valid.ok && !invalid.ok && nextRunVisible ? 'HOLDS' : valid.ok ? 'PARTIAL' : 'GAP',
    `'0 9 * * 1-5' Europe/London accepted: ${valid.ok}; impossible '61 25 * * *' rejected: ${!invalid.ok}; ` +
      `next run readable: ${nextRunVisible}; timezone defaults to UTC, not local`
  )

  // ---------------------------------------------------------------------
  // 8. Redux / Zustand: state + undo
  // ---------------------------------------------------------------------
  cyre.channel({id: 'st/text', history: 10})
  cyre.on('st/text', (text: string) => text.toUpperCase())
  for (const t of ['a', 'ab', 'abc']) await cyre.call('st/text', t)
  const latest = cyre.value('st/text')
  const past = cyre.history('st/text')
  const handlerState = cyre.get('st/text')?.res?.payload
  record(
    'Redux / Zustand: standing state + time-travel undo',
    past.length === 3 && past.includes(latest) ? 'HOLDS' : 'PARTIAL',
    `value()=${JSON.stringify(latest)}, history()=${JSON.stringify(past)} (latest excluded), ` +
      `handler result ${JSON.stringify(handlerState)} not in history: undo replays inputs, you rebuild state`
  )

  // ---------------------------------------------------------------------
  // 9. TanStack Query / SWR: a stampede shares ONE in-flight result
  // ---------------------------------------------------------------------
  let dbHits = 0
  cyre.channel({id: 'cache/rate', share: true})
  cyre.on('cache/rate', async () => {
    dbHits++
    await sleep(10)
    return {usd: 1.27}
  })
  const herd = await Promise.all(Array.from({length: 10}, () => cyre.call('cache/rate')))
  const served = herd.filter(r => r.ok && r.payload?.usd).length
  record(
    'TanStack Query / SWR: stampede protection',
    dbHits === 1 && served === 10 ? 'HOLDS' : dbHits === 1 ? 'PARTIAL' : 'GAP',
    `10 concurrent misses on a share: true channel -> ${dbHits} DB hit, ${served}/10 callers got the data (no cache keys or invalidation - that part is yours)`
  )

  // ---------------------------------------------------------------------
  // 10. DataLoader: batch, dedupe keys, give each caller ITS value
  // ---------------------------------------------------------------------
  let sqlQueries = 0
  let lastBatch: number[] = []
  cyre.channel({id: 'dl/users', buffer: {window: 20, strategy: 'append'}})
  cyre.on('dl/users', (ids: number | number[]) => {
    sqlQueries++
    lastBatch = Array.isArray(ids) ? ids : [ids]
    return lastBatch.map(id => ({id, name: `user-${id}`}))
  })
  const loads = await Promise.all([1, 2, 1, 3].map(id => cyre.call('dl/users', id)))
  const ownValue = loads.every((r, i) => (r.payload as any)?.id === [1, 2, 1, 3][i])
  const deduped = lastBatch.length === 3
  record(
    'DataLoader: batching',
    sqlQueries === 1 && ownValue && deduped ? 'HOLDS' : sqlQueries === 1 ? 'PARTIAL' : 'GAP',
    `4 loads -> ${sqlQueries} query; batch ${JSON.stringify(lastBatch)} (key 1 deduped: ${deduped}); ` +
      `each caller got its own user: ${ownValue} (every caller gets the whole array)`
  )

  // ---------------------------------------------------------------------
  // 11. Express / Fastify / Hono: route lookup and path params
  // ---------------------------------------------------------------------
  cyre.channel([{id: 'POST /api/orders'}, {id: 'GET /api/orders/:id'}])
  cyre.on('POST /api/orders', () => ({created: true}))
  cyre.on('GET /api/orders/:id', () => ({found: true}))
  const exact = await cyre.call('POST /api/orders', {})
  const param = await cyre.call('GET /api/orders/42')
  record(
    'Express / Fastify / Hono: HTTP routing',
    exact.ok && param.ok ? 'HOLDS' : exact.ok ? 'PARTIAL' : 'GAP',
    `exact route -> ${exact.status}; 'GET /api/orders/42' vs ':id' route -> ${param.status} (no params); no server, parsing or middleware - needs node:http`
  )

  // ---------------------------------------------------------------------
  // 12. OpenTelemetry: correlate overlapping async calls to their spans
  // ---------------------------------------------------------------------
  const opened: string[] = []
  let canCorrelate = false
  const stopTracing = control.intercept({
    before: id => {
      if (id === 'otel/req') opened.push(id)
      return true
    },
    after: (id, _payload, res) => {
      // a tracer needs a per-call id here to pair this with its before()
      if (id === 'otel/req') {
        canCorrelate ||= Object.keys(res.metadata ?? {}).some(k => /call|trace|span|request/i.test(k))
      }
    }
  })
  cyre.channel({id: 'otel/req'})
  cyre.on('otel/req', (ms: number) => sleep(ms))
  await Promise.all([cyre.call('otel/req', 30), cyre.call('otel/req', 5)])
  stopTracing()
  record(
    'OpenTelemetry: in-app spans',
    canCorrelate ? 'HOLDS' : 'PARTIAL',
    `before()/after() fire (${opened.length} opened), but overlapping calls to one channel carry no per-call id - ` +
      `spans only nest cleanly along link() chains; no exporters or context propagation`
  )

  // ---------------------------------------------------------------------
  // 13. prom-client: metrics + analyzers
  // ---------------------------------------------------------------------
  const vitals = useMetrics(cyre)
  cyre.channel({id: 'pm/hit'})
  cyre.on('pm/hit', () => 'ok')
  for (let i = 0; i < 20; i++) await cyre.call('pm/hit', i) // clearly the hottest
  await cyre.call('bus/boom', 1) // a handler that ran and threw
  const metricRows = vitals.channels()
  vitals.stop()
  const byRate = hottest(metricRows, 1)[0] // default ranking
  const byCount = hottest(metricRows, 1, 'count')[0]
  const boomRow = metricRows.find(r => r.id === 'bus/boom')
  const promText = 'toPrometheus' in cyreApi
  const analyzersRight = byRate?.id === 'pm/hit' && boomRow?.neverExecuted === false
  record(
    'prom-client: runtime metrics',
    analyzersRight && promText ? 'HOLDS' : byCount?.id === 'pm/hit' ? 'PARTIAL' : 'GAP',
    `hottest(rows) -> ${byRate?.id} (${byRate?.count} runs; rate ties fall back to count); hottest(rows, 1, 'count') -> ${byCount?.id} x${byCount?.count}; ` +
      `crashed-but-ran channel reported neverExecuted: ${boomRow?.neverExecuted}; Prometheus text export: ${promText}`
  )

  // ---------------------------------------------------------------------
  // 14. "~6.11 KB minified ESM entry"
  // ---------------------------------------------------------------------
  const entry = join(process.cwd(), 'dist/index.js')
  if (existsSync(entry)) {
    const seen = new Set<string>()
    const walk = (file: string): number => {
      if (seen.has(file) || !existsSync(file)) return 0
      seen.add(file)
      const code = readFileSync(file, 'utf8')
      let bytes = Buffer.byteLength(code)
      for (const m of code.matchAll(/(?:from|import)\s*["'](\.[^"']+)["']/g)) {
        bytes += walk(join(dirname(file), m[1]))
      }
      return bytes
    }
    const entryKb = Buffer.byteLength(readFileSync(entry, 'utf8')) / 1024
    const totalKb = walk(entry) / 1024
    record(
      '"~6.11 KB minified ESM entry"',
      totalKb < entryKb * 2 ? 'HOLDS' : 'PARTIAL',
      `entry file ${entryKb.toFixed(2)} KB, but importing it loads ${totalKb.toFixed(1)} KB across ${seen.size} files (unzipped)`
    )
  } else {
    console.log('ℹ️  dist/ not built - run pnpm build to include the bundle-size check')
  }

  // ---------------------------------------------------------------------
  // Scoreboard
  // ---------------------------------------------------------------------
  const count = (v: Verdict) => rows.filter(r => r.verdict === v).length
  console.log(
    `\n📋 ${rows.length} claims: ✅ ${count('HOLDS')} hold | 🟡 ${count('PARTIAL')} partial | ❌ ${count('GAP')} gap`
  )
  console.log('   Partial and gap rows describe what to fix or to reword in the comparison table.\n')

  await control.shutdown()
}

audit()
