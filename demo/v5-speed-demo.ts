// demo/v5-speed-demo.ts
// Cyre v5 speed, concurrency and behavior under load - every number measured live

import {Cyre, cyre, link, required, when, map, distinct, schema, LogLevel} from '../src'
import {object, string, number} from '../src/entries/schema'

/*

      C.Y.R.E - V.5 - S.P.E.E.D

      Run: pnpm benchmark:v5   (or: pnpm tsx demo/v5-speed-demo.ts)

      What it measures, on the v5 API only (no cyre/compat):
       1. registration cost      channels + handlers across branches
       2. fast path              sequential, concurrent, batched
       3. pipe operators         1, 3 and schema operators; the skip path
       4. protections            throttle guard, debounce collapse, buffer
       5. concurrency            limit + queue: peak, wall time, rejections
       6. retry                  attempts and the cost of a recovered failure
       7. multi-handler dispatch parallel / sequential / race / waterfall
       8. chains                 a 5-hop link() chain, the same declared with
                                 `link` on the channel, and a broken link
       9. call options           plain vs {timeout} vs {signal}
      10. interceptors           cost of one before/after pair
      11. locks                  calls after lock({deep}); refused registrations
      12. held channel           first call (runs load) vs later calls; shared load
      13. held branch            first call into the branch vs later calls
      14. mixed load             many channels, mixed configs, all at once

      "calls/s" is calls HANDLED per second - accepted, rejected, skipped
      and throttled alike - so a guard that refuses 99% of calls is
      measured by how fast it answers, not by how many it lets through.
      Numbers vary by machine and runtime; compare runs on one machine.

*/

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const now = () => performance.now()
const fmt = (n: number) => Math.round(n).toLocaleString('en-US')
const ms = (n: number) => `${n.toFixed(n < 10 ? 2 : 1)} ms`
/** cost of `slower` relative to `base`; run-to-run noise can make it negative */
const overhead = (base: number, slower: number) => {
  const pct = (1 - slower / base) * 100
  return pct < 3 ? 'no measurable overhead' : `${pct.toFixed(0)}% overhead`
}

interface Row {
  section: string
  label: string
  value: string
  note?: string
}
const rows: Row[] = []
let section = ''

const heading = (title: string) => {
  section = title
  console.log(`\n=== ${title} ===`)
}

const report = (label: string, value: string, note = '') => {
  rows.push({section, label, value, note})
  console.log(`  ${label.padEnd(44)} ${value.padStart(16)}${note ? `   ${note}` : ''}`)
}

/** n awaited calls, one after another */
const sequential = async (n: number, run: (i: number) => Promise<unknown>) => {
  const t = now()
  for (let i = 0; i < n; i++) await run(i)
  const elapsed = now() - t
  return {elapsed, perSec: n / (elapsed / 1000)}
}

/** n calls fired together, awaited together */
const concurrent = async (n: number, run: (i: number) => Promise<unknown>) => {
  const t = now()
  await Promise.all(Array.from({length: n}, (_, i) => run(i)))
  const elapsed = now() - t
  return {elapsed, perSec: n / (elapsed / 1000)}
}

/** median of `runs` sequential measurements (first run discarded as warm-up) */
const medianSequential = async (runs: number, n: number, run: (i: number) => Promise<unknown>) => {
  await sequential(Math.min(n, 2000), run)
  const results: number[] = []
  for (let r = 0; r < runs; r++) results.push((await sequential(n, run)).perSec)
  results.sort((a, b) => a - b)
  return results[Math.floor(results.length / 2)]
}

// ---------------------------------------------------------------------------
// the benchmark
// ---------------------------------------------------------------------------

const main = async () => {
  const {control} = Cyre.init()
  if (!control) throw new Error('This demo must own the Cyre instance')
  control.logLevel(LogLevel.CRITICAL) // rejections and test failures are expected; keep the console clean

  console.log('\n' + '='.repeat(78))
  console.log('  C Y R E   v 5   S P E E D   —   speed, concurrency and behavior under load')
  console.log('='.repeat(78))
  console.log(`  runtime: ${typeof (globalThis as any).Bun !== 'undefined' ? 'Bun ' + (globalThis as any).Bun.version : 'Node ' + process.versions.node}`)

  // 1. registration --------------------------------------------------------
  heading('1) registration')
  {
    const t0 = now()
    const branches = Array.from({length: 50}, (_, b) => cyre.branch(`reg${b}`)!)
    for (const branch of branches) {
      branch.channel(
        Array.from({length: 20}, (_, c) => ({
          id: `c${c}`,
          description: 'registration benchmark channel',
          ...(c % 5 === 0 ? {debounce: 100} : {}),
          ...(c % 4 === 0 ? {pipe: [required(), distinct()]} : {})
        }))
      )
    }
    const t1 = now()
    let handlers = 0
    for (const branch of branches) {
      for (let c = 0; c < 20; c++) {
        branch.on(`c${c}`, (p: unknown) => p)
        branch.on(`c${c}`, (p: unknown) => p)
        handlers += 2
      }
    }
    const t2 = now()
    report('1,000 channels in 50 branches', ms(t1 - t0), `${fmt(1000 / ((t1 - t0) / 1000))} channels/s`)
    report(`${fmt(handlers)} handlers`, ms(t2 - t1), `${fmt(handlers / ((t2 - t1) / 1000))} handlers/s`)
    control.reset()
  }

  // 2. fast path -----------------------------------------------------------
  heading('2) fast path (no protections, one handler)')
  {
    cyre.channel({id: 'fast'})
    cyre.on('fast', (n: number) => n)
    const seq = await medianSequential(5, 20_000, i => cyre.call('fast', i))
    report('sequential (median of 5 x 20k)', `${fmt(seq)} calls/s`, 'each call awaited before the next')
    const con = await concurrent(20_000, i => cyre.call('fast', i))
    report('20k fired together', `${fmt(con.perSec)} calls/s`, `${ms(con.elapsed)} - every promise alive at once`)
    let batched = 0
    const tb = now()
    for (let b = 0; b < 200; b++) {
      await Promise.all(Array.from({length: 100}, (_, i) => cyre.call('fast', i)))
      batched += 100
    }
    report('batches of 100 (x200)', `${fmt(batched / ((now() - tb) / 1000))} calls/s`, 'typical burst shape')
  }

  // 3. pipe ----------------------------------------------------------------
  heading('3) pipe operators')
  {
    const reading = object({sensor: string(), value: number()})
    cyre.channel([
      {id: 'pipe/one', pipe: [map((n: number) => n + 1)]},
      {id: 'pipe/three', pipe: [required(), when((n: number) => n >= 0), map((n: number) => n * 2)]},
      {id: 'pipe/schema', pipe: [schema(reading)]},
      {id: 'pipe/skip', pipe: [when(() => false)]},
      {id: 'pipe/distinct', pipe: [distinct()]}
    ])
    for (const id of ['pipe/one', 'pipe/three', 'pipe/schema', 'pipe/skip', 'pipe/distinct']) cyre.on(id, (p: unknown) => p)

    report('map()', `${fmt(await medianSequential(3, 20_000, i => cyre.call('pipe/one', i)))} calls/s`)
    report('required() + when() + map()', `${fmt(await medianSequential(3, 20_000, i => cyre.call('pipe/three', i)))} calls/s`)
    report('schema(object)', `${fmt(await medianSequential(3, 20_000, i => cyre.call('pipe/schema', {sensor: 's1', value: i})))} calls/s`)
    report('when() -> skipped', `${fmt(await medianSequential(3, 20_000, i => cyre.call('pipe/skip', i)))} calls/s`, 'skip path: no dispatch')
    report('distinct(), every value new', `${fmt(await medianSequential(3, 20_000, i => cyre.call('pipe/distinct', {i})))} calls/s`, 'deep compare each call')
    let skipped = 0
    for (let i = 0; i < 1000; i++) if ((await cyre.call('pipe/distinct', {same: true})).status === 'skipped') skipped++
    report('distinct(), same value x1000', `${fmt(skipped)} skipped`, 'first one executes')
  }

  // 4. protections ---------------------------------------------------------
  heading('4) protections')
  {
    cyre.channel({id: 'guard/throttle', throttle: 1000})
    cyre.on('guard/throttle', (n: number) => n)
    let accepted = 0
    const throttled = await sequential(20_000, async i => {
      if ((await cyre.call('guard/throttle', i)).status === 'executed') accepted++
    })
    report('throttle 1 s, 20k calls', `${fmt(throttled.perSec)} calls/s`, `${accepted} executed, ${fmt(20_000 - accepted)} throttled`)

    let debounceRuns = 0
    cyre.channel({id: 'guard/debounce', debounce: 20})
    cyre.on('guard/debounce', (n: number) => {
      debounceRuns++
      return n
    })
    const td = now()
    const debounced = await Promise.all(Array.from({length: 5000}, (_, i) => cyre.call('guard/debounce', i)))
    const shared = new Set(debounced.map(r => r.payload)).size
    report('debounce 20 ms, 5k-call burst', ms(now() - td), `handler ran ${debounceRuns}x; all callers got ${shared === 1 ? 'the same result' : `${shared} results`}`)

    let batchSize = 0
    cyre.channel({id: 'guard/buffer', buffer: {window: 20, strategy: 'append'}})
    cyre.on('guard/buffer', (batch: unknown[]) => {
      batchSize = Array.isArray(batch) ? batch.length : 1
      return batchSize
    })
    const tbuf = now()
    await Promise.all(Array.from({length: 5000}, (_, i) => cyre.call('guard/buffer', i)))
    report('buffer 20 ms append, 5k-call burst', ms(now() - tbuf), `one batch of ${fmt(batchSize)}`)
  }

  // 5. concurrency ---------------------------------------------------------
  heading('5) concurrency limits')
  {
    let running = 0
    let peak = 0
    cyre.channel({id: 'pool/four', concurrency: {limit: 4, queue: 1000}})
    cyre.on('pool/four', async () => {
      running++
      peak = Math.max(peak, running)
      await sleep(5)
      running--
      return true
    })
    const t = now()
    const results = await Promise.all(Array.from({length: 200}, () => cyre.call('pool/four')))
    const wall = now() - t
    const queued = results.filter(r => (r.metadata as any)?.queued).length
    report('limit 4, queue 1000, 200 x 5 ms jobs', ms(wall), `peak ${peak} running, ${queued} queued, ideal ${ms((200 / 4) * 5)}`)

    cyre.channel({id: 'pool/one', concurrency: 1})
    cyre.on('pool/one', async () => {
      await sleep(5)
      return true
    })
    const burst = await Promise.all(Array.from({length: 100}, () => cyre.call('pool/one')))
    report('limit 1, no queue, 100 at once', `${burst.filter(r => r.ok).length} ran`, `${burst.filter(r => r.status === 'rejected').length} rejected at the limit`)

    cyre.channel({id: 'pool/fast', concurrency: {limit: 8, queue: 100_000}})
    cyre.on('pool/fast', (n: number) => n)
    const c = await concurrent(20_000, i => cyre.call('pool/fast', i))
    report('limit 8, sync handler, 20k at once', `${fmt(c.perSec)} calls/s`, 'slot bookkeeping cost')
  }

  // 6. retry ---------------------------------------------------------------
  heading('6) retry')
  {
    let attempts = 0
    cyre.channel({id: 'retry/flaky', retry: {attempts: 3}})
    cyre.on('retry/flaky', () => {
      attempts++
      if (attempts % 3 !== 0) throw new Error('transient')
      return 'ok'
    })
    let recovered = 0
    const r = await sequential(2000, async () => {
      const res = await cyre.call('retry/flaky')
      if (res.ok) recovered++
    })
    report('2 failures then success, x2000', `${fmt(r.perSec)} calls/s`, `${recovered}/2000 recovered, ${fmt(attempts)} attempts`)

    cyre.channel({id: 'retry/never', retry: {attempts: 3}, pipe: [required()]})
    cyre.on('retry/never', () => 'unreachable')
    const rejected = await cyre.call('retry/never', null)
    report('pipe rejection is not retried', rejected.status, `attempts: ${(rejected.metadata as any)?.attempts ?? 1}`)
  }

  // 7. dispatch ------------------------------------------------------------
  heading('7) multi-handler dispatch (3 handlers)')
  for (const strategy of ['parallel', 'sequential', 'race', 'waterfall'] as const) {
    const id = `dispatch/${strategy}`
    cyre.channel({id, dispatch: strategy})
    cyre.on(id, (n: number) => n + 1)
    cyre.on(id, (n: number) => n + 2)
    cyre.on(id, (n: number) => n + 3)
    report(strategy, `${fmt(await medianSequential(3, 5000, i => cyre.call(id, i)))} calls/s`)
  }

  // 8. link chains ---------------------------------------------------------
  heading('8) chains: link() and declared link')
  {
    for (let hop = 0; hop < 5; hop++) cyre.channel({id: `chain/${hop}`})
    for (let hop = 0; hop < 4; hop++) cyre.on(`chain/${hop}`, (n: number) => link(`chain/${hop + 1}`, n + 1))
    cyre.on('chain/4', (n: number) => n)
    const first = await cyre.call('chain/0', 0)
    const perSec = await medianSequential(3, 5000, i => cyre.call('chain/0', i))
    report('5-hop chain per call', `${fmt(perSec)} chains/s`, `${fmt(perSec * 5)} channel calls/s; end value ${(first.metadata as any)?.chainResult ? 'returned' : 'missing'}`)

    // the same 5 hops declared on the channels: handlers return plain data
    for (let hop = 0; hop < 5; hop++) cyre.channel({id: `declared/${hop}`, ...(hop < 4 ? {link: `declared/${hop + 1}`} : {})})
    for (let hop = 0; hop < 5; hop++) cyre.on(`declared/${hop}`, (n: number) => n + 1)
    const declared = await medianSequential(3, 5000, i => cyre.call('declared/0', i))
    report('5-hop declared link per call', `${fmt(declared)} chains/s`, `link: 'next/id' on each channel`)
    cyre.channel({id: 'declared/broken', link: 'declared/nowhere'})
    cyre.on('declared/broken', () => 1)
    const broken = await cyre.call('declared/broken')
    report('link to an unregistered channel', broken.status, String(broken.error))
  }

  // 9. call options --------------------------------------------------------
  heading('9) call options')
  {
    const plain = await medianSequential(3, 20_000, i => cyre.call('fast', i))
    const withTimeout = await medianSequential(3, 20_000, i => cyre.call('fast', i, {timeout: 1000}))
    const signal = new AbortController().signal
    const withSignal = await medianSequential(3, 20_000, i => cyre.call('fast', i, {signal}))
    cyre.channel({id: 'fast/timed', timeout: 1000})
    cyre.on('fast/timed', (n: number) => n)
    const channelTimeout = await medianSequential(3, 20_000, i => cyre.call('fast/timed', i))
    report('plain call', `${fmt(plain)} calls/s`)
    report('per call {timeout: 1000}', `${fmt(withTimeout)} calls/s`, `${overhead(plain, withTimeout)} (a promise + a timer per call)`)
    report('per call {signal}', `${fmt(withSignal)} calls/s`, `${overhead(plain, withSignal)} (a promise + a listener per call)`)
    report('channel {timeout: 1000}', `${fmt(channelTimeout)} calls/s`, `${overhead(plain, channelTimeout)} - no timer for a synchronous handler`)

    cyre.channel({id: 'slow'})
    cyre.on('slow', () => sleep(200).then(() => 'late'))
    const t = now()
    const timedOut = await cyre.call('slow', undefined, {timeout: 20})
    report('timeout 20 ms on a 200 ms handler', timedOut.status, `caller settled after ${ms(now() - t)}`)
    const controller = new AbortController()
    const pending = cyre.call('slow', undefined, {signal: controller.signal})
    controller.abort()
    report('abort while running', (await pending).status)
  }

  // 10. interceptors -------------------------------------------------------
  heading('10) interceptors')
  {
    const before = await medianSequential(3, 20_000, i => cyre.call('fast', i))
    let seen = 0
    const remove = control.intercept({before: () => undefined, after: () => void seen++})
    const during = await medianSequential(3, 20_000, i => cyre.call('fast', i))
    remove()
    const after = await medianSequential(3, 20_000, i => cyre.call('fast', i))
    report('none registered', `${fmt(before)} calls/s`)
    report('one before + one after', `${fmt(during)} calls/s`, `${overhead(before, during)}, ${fmt(seen)} observed`)
    report('after removing it', `${fmt(after)} calls/s`, 'back to the plain path')
  }

  // 11. locks --------------------------------------------------------------
  heading('11) locks')
  {
    const unlocked = await medianSequential(3, 20_000, i => cyre.call('fast', i))
    cyre.lock({deep: true})
    const locked = await medianSequential(3, 20_000, i => cyre.call('fast', i))
    report('calls before lock', `${fmt(unlocked)} calls/s`)
    report('calls after lock({deep: true})', `${fmt(locked)} calls/s`, 'locks are read at registration only')
    let refused = 0
    const tr = now()
    for (let i = 0; i < 1000; i++) if (!cyre.channel({id: `late/${i}`}).ok) refused++
    report('1,000 channel() after lock', `${refused} refused`, ms(now() - tr))
    report('on() after a soft lock', cyre.on('fast', () => 'late outpost').ok ? 'allowed' : 'refused', 'late outposts subscribe')
    control.reset() // also clears the locks
  }

  // 12. held channel -------------------------------------------------------
  heading('12) held channel: handler created on first call')
  {
    let loads = 0
    const load = async () => {
      loads++
      await sleep(30) // stands in for import('./Panel') + building the panel
      cyre.on('panel/open', (name: string) => `opened ${name}`)
    }
    cyre.channel({id: 'panel/open', load})
    cyre.lock()
    const t1 = now()
    const firstCalls = await Promise.all(Array.from({length: 50}, () => cyre.call('panel/open', 'help')))
    const first = now() - t1
    const later = await medianSequential(3, 10_000, () => cyre.call('panel/open', 'help'))
    report('50 concurrent first calls', ms(first), `load ran ${loads}x, ${firstCalls.filter(r => r.ok).length}/50 answered by the panel`)
    report('after load', `${fmt(later)} calls/s`, 'plain dispatch from then on')
    control.reset()
  }

  // 13. held branch --------------------------------------------------------
  heading('13) held branch: registered on first call into it')
  {
    let loads = 0
    const share = cyre.branch('share', {
      load: async () => {
        loads++
        await sleep(30)
        share.channel([{id: 'create'}, {id: 'list'}])
        share.on('create', (p: string) => `created ${p}`)
        share.on('list', () => [])
      }
    })
    if (!share) throw new Error('share branch')
    cyre.lock({deep: false})
    const t1 = now()
    const first = await Promise.all([cyre.call('share/create', 'a'), cyre.call('share/list'), cyre.call('share/create', 'b')])
    report('3 concurrent first calls', ms(now() - t1), `load ran ${loads}x, ${first.filter(r => r.ok).length}/3 ok, branch locked: ${share.isLocked()}`)
    const later = await medianSequential(3, 10_000, i => cyre.call('share/create', String(i)))
    report('after load', `${fmt(later)} calls/s`)
    const miss = await cyre.call('share/nothing')
    report('unknown id after load', miss.status, 'a real miss, no second load')
    control.reset()
  }

  // 14. mixed load ---------------------------------------------------------
  heading('14) mixed load: 60 channels, mixed configs, all at once')
  {
    const ids: string[] = []
    for (let i = 0; i < 60; i++) {
      const id = `mix/${i}`
      ids.push(id)
      const kind = i % 6
      cyre.channel({
        id,
        ...(kind === 1 ? {pipe: [when((n: number) => n % 2 === 0), map((n: number) => n * 2)]} : {}),
        ...(kind === 2 ? {throttle: 5} : {}),
        ...(kind === 3 ? {concurrency: {limit: 2, queue: 10_000}} : {}),
        ...(kind === 4 ? {pipe: [distinct()]} : {}),
        ...(kind === 5 ? {dispatch: 'parallel' as const} : {})
      })
      // async handlers (a microtask each), so the concurrency slots are really held
      cyre.on(id, async (n: number) => {
        await Promise.resolve()
        return n
      })
      if (kind === 5) cyre.on(id, (n: number) => n + 1)
    }
    const total = 60_000
    const statuses: Record<string, number> = {}
    const t = now()
    const results = await Promise.all(Array.from({length: total}, (_, i) => cyre.call(ids[i % ids.length], i)))
    const elapsed = now() - t
    for (const r of results) statuses[r.status] = (statuses[r.status] || 0) + 1
    const summary = Object.entries(statuses).map(([k, v]) => `${k} ${fmt(v)}`).join(', ')
    report(`${fmt(total)} calls across 60 channels`, `${fmt(total / (elapsed / 1000))} calls/s`, ms(elapsed))
    report('outcomes', summary)
    const failed = statuses.failed || 0
    report('unexpected failures', String(failed), failed === 0 ? 'none' : 'check the channel configs')
    const stress = (control.metrics() as any)?.system?.stress?.combined
    if (typeof stress === 'number') report('system stress after the burst', stress.toFixed(2), '0 = idle, 1 = critical')
  }

  console.log('\n' + '='.repeat(78))
  console.log(`  ${rows.length} measurements. Numbers vary by machine and runtime - compare runs on one machine.`)
  console.log('='.repeat(78) + '\n')

  await control.shutdown()
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
