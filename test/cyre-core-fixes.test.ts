// test/cyre-core-fixes.test.ts
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  vi
} from 'vitest'
import {
  Cyre,
  cyre,
  distinct,
  link,
  required,
  select,
  when
} from '../src/index'
import type {CyreControl} from '../src/index'
import {TimeKeeper} from '../src/components/cyre-timekeeper'
import {systemMonitor} from '../src/context/system-monitor'
import {timeline, io} from '../src/context/state'

/*

      C.Y.R.E - C.O.R.E - F.I.X.E.S - T.E.S.T

      Regression tests for the v4.7.2 core fixes
      (see claude/cyre-analysis-2026-10.md, items 1.1, 1.2, 1.3, 2.1):
      - quartz engine no longer tight-loops while idle
      - multi-handler dispatch clears its timeout timer
      - memory stress reads real memory pressure, not heapUsed/heapTotal
      - extra handlers are never dropped by registration order

      ...and for the v4.8.3 fixes (see claude/cyre-analysis-2026-11.md):
      - a timer's callback can no longer undo what happened to its id
        while it ran (lost debounce call, forget/pause undone)
      - calls landing mid-dispatch belong to the next window
      - multi-handler results, race, sync throws, single-handler timeout
      - payload and talent semantics (no-payload call, null, repeat: 0,
        selector -> undefined, deep detectChanges, required + Date)
      - forget()/re-register reach deferred timers
      - response `status`, IntraLink cycle guard and opt-out

*/

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('Cyre core fixes (v4.7.2)', () => {
  let control: CyreControl

  beforeAll(() => {
    const init = Cyre.init()
    control = init.control!
  })

  beforeEach(() => {
    vi.useRealTimers()
    control.reset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    control.reset()
  })

  afterAll(async () => {
    await control.shutdown()
  })

  describe('handlers are never dropped by registration order (2.1)', () => {
    it('runs every handler when .on() is called before action()', async () => {
      const first = vi.fn()
      const second = vi.fn()

      cyre.on('order-before', first)
      cyre.on('order-before', second)
      cyre.channel({id: 'order-before'})

      const result = await cyre.call('order-before', 'x')

      expect(result.ok).toBe(true)
      expect(first).toHaveBeenCalledWith('x')
      expect(second).toHaveBeenCalledWith('x')
    })

    it('runs every handler after the channel is re-registered', async () => {
      const first = vi.fn()
      const second = vi.fn()

      cyre.channel({id: 'order-reregister'})
      cyre.on('order-reregister', first)
      cyre.on('order-reregister', second)
      cyre.channel({id: 'order-reregister', payload: 1})

      await cyre.call('order-reregister')

      expect(first).toHaveBeenCalledTimes(1)
      expect(second).toHaveBeenCalledTimes(1)
    })

    it('keeps the declared dispatch strategy after re-registration', async () => {
      const order: string[] = []

      cyre.channel({id: 'order-waterfall', dispatch: 'waterfall'})
      cyre.on('order-waterfall', (n: number) => {
        order.push('a')
        return n + 1
      })
      cyre.on('order-waterfall', (n: number) => {
        order.push('b')
        return n * 10
      })
      cyre.channel({id: 'order-waterfall', dispatch: 'waterfall'})

      const result = await cyre.call('order-waterfall', 1)

      expect(order).toEqual(['a', 'b'])
      expect(result.payload).toBe(20)
    })
  })

  describe('multi-handler dispatch timeout (1.2)', () => {
    it('clears its timeout timer once handlers settle', async () => {
      const TIMEOUT = 4321
      const setSpy = vi.spyOn(globalThis, 'setTimeout')
      const clearSpy = vi.spyOn(globalThis, 'clearTimeout')

      cyre.channel({id: 'timeout-cleanup', timeout: TIMEOUT})
      cyre.on('timeout-cleanup', () => 1)
      cyre.on('timeout-cleanup', () => 2)

      for (let i = 0; i < 5; i++) {
        const result = await cyre.call('timeout-cleanup')
        expect(result.ok).toBe(true)
      }

      const dispatchTimers = setSpy.mock.calls
        .map((call, index) => ({delay: call[1], handle: setSpy.mock.results[index]?.value}))
        .filter(entry => entry.delay === TIMEOUT)

      expect(dispatchTimers.length).toBe(5)
      const cleared = new Set(clearSpy.mock.calls.map(call => call[0]))
      for (const {handle} of dispatchTimers) {
        expect(cleared.has(handle)).toBe(true)
      }
    })

    it('still times out a hung multi-handler dispatch', async () => {
      cyre.channel({id: 'timeout-hang', timeout: 150})
      cyre.on('timeout-hang', () => 'fast')
      cyre.on('timeout-hang', () => sleep(400).then(() => 'slow'))

      const result = await cyre.call('timeout-hang')

      expect(result.ok).toBe(false)
      expect(result.message).toContain('timeout after 150ms')
    })
  })

  describe('quartz engine (1.1)', () => {
    it('does not tight-loop while only the breathing timer is active', async () => {
      const immediateSpy = vi.spyOn(globalThis, 'setImmediate')

      await sleep(300)

      // Pre-fix this was thousands of setImmediate calls per 300ms
      expect(immediateSpy.mock.calls.length).toBeLessThan(20)
    })

    it('still fires a fast interval timer on schedule', async () => {
      let fired = 0
      TimeKeeper.keep(
        50,
        async () => {
          fired++
        },
        3,
        'core-fixes-fast-timer'
      )

      await sleep(400)

      expect(fired).toBe(3)
    })
  })

  describe('memory stress reading (1.3)', () => {
    it('reports resident memory against available memory', async () => {
      const {memory} = await systemMonitor.sample()

      expect(memory).toBeGreaterThanOrEqual(0)
      expect(memory).toBeLessThanOrEqual(100)

      const proc = process as NodeJS.Process & {availableMemory?: () => number}
      if (typeof proc.availableMemory === 'function' && proc.availableMemory() > 0) {
        const rss = process.memoryUsage().rss
        const expected = (rss / (rss + proc.availableMemory())) * 100
        expect(Math.abs(memory - expected)).toBeLessThan(5)
      }
    })
  })
})

describe('Cyre core fixes (v4.8.3)', () => {
  let control: CyreControl

  beforeAll(() => {
    const init = Cyre.init()
    control = init.control!
  })

  beforeEach(() => {
    vi.useRealTimers()
    control.reset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    control.reset()
  })

  afterAll(async () => {
    await control.shutdown()
  })

  describe('timers and in-flight windows (N1, N2, N10, 2.10)', () => {
    it('runs a debounced call that lands while the previous window is still dispatching', async () => {
      const seen: number[] = []
      cyre.channel({id: 'deb-inflight', debounce: 40})
      cyre.on('deb-inflight', async (n: number) => {
        seen.push(n)
        await sleep(120)
        return `done-${n}`
      })

      const first = cyre.call('deb-inflight', 1)
      await sleep(90) // window fired at ~40ms, handler busy until ~160ms
      const second = cyre.call('deb-inflight', 2)

      const [r1, r2] = await Promise.all([first, second])

      expect(seen).toEqual([1, 2])
      expect(r1.payload).toBe('done-1')
      expect(r2.payload).toBe('done-2')
    })

    it('gives a buffered call that lands mid-dispatch the next window, without redelivering', async () => {
      const batches: unknown[] = []
      cyre.channel({id: 'buf-inflight', buffer: {window: 40, strategy: 'append'}})
      cyre.on('buf-inflight', async (batch: unknown) => {
        batches.push(batch)
        await sleep(100)
        return batch
      })

      const first = cyre.call('buf-inflight', 'a')
      cyre.call('buf-inflight', 'b')
      await sleep(80)
      const late = cyre.call('buf-inflight', 'c')

      const [r1, r2] = await Promise.all([first, late])

      expect(batches).toEqual([['a', 'b'], 'c'])
      expect(r1.payload).toEqual(['a', 'b'])
      expect(r2.payload).toBe('c')
    })

    it('stops an interval whose handler forgets its own channel', async () => {
      let runs = 0
      cyre.channel({id: 'self-forget', interval: 20, repeat: true})
      cyre.on('self-forget', () => {
        runs++
        if (runs === 2) cyre.forget('self-forget')
      })

      await cyre.call('self-forget')
      await sleep(150)

      expect(runs).toBe(2)
      expect(timeline.get('self-forget')).toBeUndefined()
    })

    it('keeps a timer paused when it is paused from inside its own callback', async () => {
      let runs = 0
      TimeKeeper.keep(
        20,
        async () => {
          runs++
          TimeKeeper.pause('self-pause')
        },
        true,
        'self-pause'
      )

      await sleep(120)

      expect(runs).toBe(1)
      expect(timeline.get('self-pause')?.status).toBe('paused')
    })

    it('does not retry a one-shot timer forever when its callback throws', async () => {
      let runs = 0
      TimeKeeper.keep(
        20,
        async () => {
          runs++
          throw new Error('boom')
        },
        1,
        'throwing-once'
      )

      await sleep(120)

      expect(runs).toBe(1)
      expect(timeline.get('throwing-once')).toBeUndefined()
    })

    it('leaves the breathing timer running on a global pause()', () => {
      cyre.channel({id: 'pausable', interval: 1000, repeat: true})
      cyre.on('pausable', () => undefined)
      cyre.call('pausable')

      control.pause()

      expect(timeline.get('system-breathing')?.status).toBe('active')
      control.resume()
    })

    it('re-arms breathing when init() follows shutdown()', async () => {
      await control.shutdown()
      expect(timeline.get('system-breathing')).toBeUndefined()

      const init = Cyre.init()
      control = init.control!

      expect(timeline.get('system-breathing')?.status).toBe('active')
    })
  })

  describe('multi-handler dispatch (N3, 2.3, 2.8, 2.9, 1.6)', () => {
    it('reports ok: false when every handler fails, and counts the failures', async () => {
      cyre.channel({id: 'all-fail'})
      cyre.on('all-fail', async () => {
        throw new Error('a')
      })
      cyre.on('all-fail', async () => {
        throw new Error('b')
      })

      const result = await cyre.call('all-fail')

      expect(result.ok).toBe(false)
      expect(result.status).toBe('failed')
      expect(io.get('all-fail')?._errorCount).toBe(2)
    })

    it('still reports ok: true when at least one handler succeeds', async () => {
      cyre.channel({id: 'some-fail'})
      cyre.on('some-fail', async () => {
        throw new Error('a')
      })
      cyre.on('some-fail', async () => 'fine')

      const result = await cyre.call('some-fail')

      expect(result.ok).toBe(true)
      expect(result.payload).toBe('fine')
    })

    it('race resolves with the first handler to SUCCEED', async () => {
      cyre.channel({id: 'race-any', dispatch: 'race'})
      cyre.on('race-any', async () => {
        throw new Error('fast fail')
      })
      cyre.on('race-any', async () => {
        await sleep(20)
        return 'slow ok'
      })

      const result = await cyre.call('race-any')

      expect(result.ok).toBe(true)
      expect(result.payload).toBe('slow ok')
    })

    it('race fails only when every handler fails', async () => {
      cyre.channel({id: 'race-none', dispatch: 'race'})
      cyre.on('race-none', async () => {
        throw new Error('one')
      })
      cyre.on('race-none', () => {
        throw new Error('two')
      })

      const result = await cyre.call('race-none')

      expect(result.ok).toBe(false)
      expect(result.message).toContain('one')
      expect(result.message).toContain('two')
    })

    it('a synchronous throw in one parallel handler does not skip the others', async () => {
      const second = vi.fn(() => 'ran')
      cyre.channel({id: 'sync-throw'})
      cyre.on('sync-throw', () => {
        throw new Error('sync')
      })
      cyre.on('sync-throw', second)

      const result = await cyre.call('sync-throw')

      expect(second).toHaveBeenCalledTimes(1)
      expect(result.ok).toBe(true)
    })

    it('honours timeout on a single-handler channel', async () => {
      cyre.channel({id: 'single-hung', timeout: 150})
      cyre.on('single-hung', () => new Promise(() => undefined))

      const result = await Promise.race([
        cyre.call('single-hung'),
        sleep(600).then(() => 'still hung')
      ])

      expect(result).not.toBe('still hung')
      expect((result as {ok: boolean}).ok).toBe(false)
      expect((result as {message: string}).message).toContain('timeout after 150ms')
    })

    it('keeps a bounded list of recent errors per channel', async () => {
      cyre.channel({id: 'error-ring'})
      cyre.on('error-ring', () => {
        throw new Error('x')
      })

      for (let i = 0; i < 50; i++) await cyre.call('error-ring')

      expect(io.get('error-ring')?._errorCount).toBe(50)
      expect((io.get('error-ring') as any).errors.length).toBeLessThanOrEqual(10)
    })
  })

  describe('payload and talent semantics (N4, N5, N6, N7, N8, 2.5)', () => {
    it('a no-payload call delivers the same thing with or without a protection', async () => {
      const fast = vi.fn()
      const guarded = vi.fn()
      cyre.channel({id: 'np-fast'})
      cyre.on('np-fast', fast)
      cyre.channel({id: 'np-guarded', throttle: 1})
      cyre.on('np-guarded', guarded)

      await cyre.call('np-fast', 'x')
      await cyre.call('np-fast')
      await cyre.call('np-guarded', 'x')
      await sleep(5)
      await cyre.call('np-guarded')

      expect(fast).toHaveBeenLastCalledWith(undefined)
      expect(guarded).toHaveBeenLastCalledWith(undefined)
    })

    it('delivers an explicit null as null', async () => {
      const handler = vi.fn()
      cyre.channel({id: 'null-payload', throttle: 1})
      cyre.on('null-payload', handler)

      await cyre.call('null-payload', 'x')
      await sleep(5)
      await cyre.call('null-payload', null)

      expect(handler).toHaveBeenLastCalledWith(null)
    })

    it('repeat: 0 registers but never executes', async () => {
      const handler = vi.fn()
      cyre.channel({id: 'repeat-zero', interval: 20, repeat: 0})
      cyre.on('repeat-zero', handler)

      const result = await cyre.call('repeat-zero')
      await sleep(80)

      expect(handler).not.toHaveBeenCalled()
      expect(result.status).toBe('skipped')
    })

    it('rejects buffer combined with throttle or debounce', () => {
      expect(
        cyre.channel({id: 'buf-thr', buffer: {window: 100}, throttle: 100}).ok
      ).toBe(false)
      expect(
        cyre.channel({id: 'buf-deb', buffer: {window: 100}, debounce: 100}).ok
      ).toBe(false)
    })

    it('a selector that returns undefined delivers undefined, not the original payload', async () => {
      const handler = vi.fn()
      cyre.channel({id: 'sel-undef', pipe: [select((p: any) => p.missing)]})
      cyre.on('sel-undef', handler)

      await cyre.call('sel-undef', {a: 1})

      expect(handler).toHaveBeenCalledWith(undefined)
    })

    it('distinct compares nested payloads by value', async () => {
      const handler = vi.fn()
      cyre.channel({id: 'deep-changes', pipe: [distinct()]})
      cyre.on('deep-changes', handler)

      await cyre.call('deep-changes', {user: {id: 1, tags: ['a']}})
      const same = await cyre.call('deep-changes', {user: {id: 1, tags: ['a']}})
      await cyre.call('deep-changes', {user: {id: 1, tags: ['b']}})

      expect(handler).toHaveBeenCalledTimes(2)
      expect(same.status).toBe('skipped')
    })

    it('distinct accepts a comparator', async () => {
      const handler = vi.fn()
      cyre.channel({
        id: 'custom-changes',
        pipe: [
          distinct({
            equals: (previous: any, next: any) => previous?.id === next.id
          })
        ]
      })
      cyre.on('custom-changes', handler)

      await cyre.call('custom-changes', {id: 1, at: 1})
      await cyre.call('custom-changes', {id: 1, at: 2})
      await cyre.call('custom-changes', {id: 2, at: 3})

      expect(handler).toHaveBeenCalledTimes(2)
    })

    it('required accepts a Date', async () => {
      cyre.channel({id: 'req-date', pipe: [required()]})
      cyre.on('req-date', (p: unknown) => p)

      expect((await cyre.call('req-date', new Date())).ok).toBe(true)
      expect((await cyre.call('req-date', {})).ok).toBe(false)
    })
  })

  describe('forget() and re-registration reach deferred timers (2.6, 2.7)', () => {
    it('forget() removes the channel debounce and buffer timers', () => {
      cyre.channel({id: 'gone-deb', debounce: 100})
      cyre.on('gone-deb', () => 1)
      cyre.call('gone-deb', 1)
      cyre.channel({id: 'gone-buf', buffer: {window: 100}})
      cyre.on('gone-buf', () => 1)
      cyre.call('gone-buf', 1)

      cyre.forget('gone-deb')
      cyre.forget('gone-buf')

      expect(timeline.get('debounce-gone-deb')).toBeUndefined()
      expect(timeline.get('buffer-gone-buf')).toBeUndefined()
    })

    it('does not deliver an old buffered payload to a re-registered channel', async () => {
      const handler = vi.fn()
      cyre.channel({id: 'rebuf', buffer: {window: 40}})
      cyre.on('rebuf', () => 1)
      const pending = cyre.call('rebuf', 'old')
      cyre.forget('rebuf')

      cyre.channel({id: 'rebuf'})
      cyre.on('rebuf', handler)
      await sleep(100)

      expect(handler).not.toHaveBeenCalled()
      expect((await pending).status).toBe('cancelled')
    })

    it('an interval stops when its channel is re-registered without scheduling', async () => {
      const handler = vi.fn()
      cyre.channel({id: 'resched', interval: 20, repeat: true})
      cyre.on('resched', handler)
      const scheduled = await cyre.call('resched', 'v1')
      await sleep(50)

      cyre.channel({id: 'resched'})
      const runsAtReRegister = handler.mock.calls.length
      await sleep(100)

      expect(scheduled.status).toBe('scheduled')
      expect(handler.mock.calls.length).toBe(runsAtReRegister)
      expect(timeline.get('resched')).toBeUndefined()
    })
  })

  describe('response status and IntraLink', () => {
    it('labels what happened to a call', async () => {
      cyre.channel({id: 'st-ok'})
      cyre.on('st-ok', () => 1)
      cyre.channel({id: 'st-cond', pipe: [when(() => false)]})
      cyre.on('st-cond', () => 1)
      cyre.channel({id: 'st-thr', throttle: 1000})
      cyre.on('st-thr', () => 1)
      cyre.channel({id: 'st-throw'})
      cyre.on('st-throw', () => {
        throw new Error('x')
      })

      expect((await cyre.call('st-ok')).status).toBe('executed')
      expect((await cyre.call('st-cond', 1)).status).toBe('skipped')
      await cyre.call('st-thr')
      expect((await cyre.call('st-thr')).status).toBe('throttled')
      expect((await cyre.call('st-throw')).status).toBe('failed')
      expect((await cyre.call('st-missing')).status).toBe('rejected')
    })

    it('stops an IntraLink cycle at the hop limit', async () => {
      let hops = 0
      cyre.channel({id: 'ping'})
      cyre.channel({id: 'pong'})
      cyre.on('ping', () => {
        hops++
        return link('pong')
      })
      cyre.on('pong', () => {
        hops++
        return link('ping')
      })

      const result = await Promise.race([
        cyre.call('ping'),
        sleep(1000).then(() => 'never settled')
      ])

      expect(result).not.toBe('never settled')
      expect(hops).toBeLessThanOrEqual(12)
    })

    it('intraLink: false returns {id} data without chaining', async () => {
      const target = vi.fn()
      cyre.channel({id: 'user-1'})
      cyre.on('user-1', target)
      cyre.channel({id: 'get-user', intraLink: false})
      cyre.on('get-user', () => ({id: 'user-1'}))

      const result = await cyre.call('get-user')

      expect(target).not.toHaveBeenCalled()
      expect(result.payload).toEqual({id: 'user-1'})
    })
  })
})
