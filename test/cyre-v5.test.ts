// test/cyre-v5.test.ts
// v5 API: Cyre.init ownership, public/control handles, lock tree, clear/reset/shutdown,
// pipe operators, link(), call options, retry, concurrency, interceptors

import {describe, it, expect, beforeEach} from 'vitest'
import {
  Cyre,
  cyre,
  link,
  schema,
  required,
  when,
  select,
  map,
  tap,
  distinct,
  SKIP,
  fail,
  useBranch,
  useCyre
} from '../src/index'
import type {CyreControl} from '../src/index'

/*

      C.Y.R.E - V.5 - T.E.S.T.S

*/

let control: CyreControl

const fresh = async (): Promise<void> => {
  if (control) await control.shutdown()
  const result = Cyre.init()
  if (!result.control) throw new Error(`no control: ${result.message}`)
  control = result.control
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('Cyre v5', () => {
  beforeEach(async () => {
    await fresh()
  })

  describe('Cyre.init ownership', () => {
    it('gives control to the first init only', () => {
      const second = Cyre.init({timing: {recuperation: 1}} as any)
      expect(second.ok).toBe(false)
      expect(second.control).toBeUndefined()
      expect(second.cyre).toBe(cyre)
    })

    it('retires the control handle on shutdown and hands a new one to the next init', async () => {
      const old = control
      await old.shutdown()
      expect(old.lock().ok).toBe(false)
      expect(old.reset().ok).toBe(false)

      const next = Cyre.init()
      expect(next.ok).toBe(true)
      expect(next.control).toBeDefined()
      control = next.control!
    })

    it('rejects calls and registration after shutdown until init', async () => {
      await control.shutdown()
      expect(cyre.channel({id: 'late'}).ok).toBe(false)
      const res = await cyre.call('late')
      expect(res.ok).toBe(false)
      expect(res.status).toBe('rejected')
      control = Cyre.init().control!
    })
  })

  describe('public handle', () => {
    it('has no privileged methods', () => {
      for (const name of ['shutdown', 'clear', 'reset', 'unlock', 'init', 'action', 'configure']) {
        expect((cyre as any)[name]).toBeUndefined()
      }
      expect(Object.isFrozen(cyre)).toBe(true)
    })

    it('registers with channel(), subscribes and calls', async () => {
      expect(cyre.channel({id: 'greet'}).ok).toBe(true)
      cyre.on('greet', (name: string) => `hi ${name}`)
      const res = await cyre.call('greet', 'ada')
      expect(res.ok).toBe(true)
      expect(res.status).toBe('executed')
      expect(res.payload).toBe('hi ada')
    })

    it('has() tells whether a channel is registered', () => {
      const b = cyre.branch('hasb')
      if (!b) throw new Error('b')
      b.channel({id: 'x'})
      expect(b.has('x')).toBe(true)
      expect(cyre.has('hasb/x')).toBe(true)
      expect(b.has('y')).toBe(false)
    })

    it('rejects v4 talent fields with the v5 replacement in the message', () => {
      const res = cyre.channel({id: 'old', condition: () => true} as any)
      expect(res.ok).toBe(false)
      expect(res.message).toContain('when(fn)')
    })

    it('rejects a manual path - branches own paths', () => {
      const res = cyre.channel({id: 'x', path: 'a/b'} as any)
      expect(res.ok).toBe(false)
      expect(res.message).toContain('branch')
    })
  })

  describe('lock tree', () => {
    it('root lock blocks root registration but not existing branches', async () => {
      const editor = cyre.branch('editor')
      expect(editor).not.toBe(false)
      if (!editor) return

      cyre.channel({id: 'app/ready'})
      cyre.lock()

      expect(cyre.channel({id: 'late'}).ok).toBe(false)
      expect(cyre.branch('sidebar')).toBe(false)

      expect(editor.channel({id: 'save'}).ok).toBe(true)
      expect(editor.on('save', () => 'saved').ok).toBe(true)
      expect((await cyre.call('editor/save')).payload).toBe('saved')
    })

    it('a branch lock freezes only that branch', () => {
      const a = cyre.branch('a')
      const b = cyre.branch('b')
      if (!a || !b) throw new Error('branches')
      a.lock()
      expect(a.channel({id: 'x'}).ok).toBe(false)
      expect(b.channel({id: 'x'}).ok).toBe(true)
      expect(a.isLocked()).toBe(true)
      expect(b.isLocked()).toBe(false)
    })

    it('existing sub-branches carry on after their parent locks', () => {
      const parent = cyre.branch('parent')
      if (!parent) throw new Error('parent')
      const child = parent.branch('child')
      if (!child) throw new Error('child')
      parent.lock()
      expect(parent.branch('other')).toBe(false)
      expect(child.channel({id: 'ok'}).ok).toBe(true)
    })

    it('lock({deep: true}) also locks existing sub-branches', () => {
      const parent = cyre.branch('deep')
      if (!parent) throw new Error('parent')
      const child = parent.branch('child')
      if (!child) throw new Error('child')
      parent.lock({deep: true})
      expect(child.channel({id: 'no'}).ok).toBe(false)
    })

    it('control.lock() locks everything and only control unlocks', () => {
      const editor = cyre.branch('ed')
      if (!editor) throw new Error('editor')
      control.lock()
      expect(editor.channel({id: 'x'}).ok).toBe(false)
      expect(cyre.channel({id: 'y'}).ok).toBe(false)
      control.unlock()
      expect(editor.channel({id: 'x'}).ok).toBe(true)
    })

    it('calls keep working after lock; forget is blocked', async () => {
      cyre.channel({id: 'live'})
      cyre.on('live', () => 1)
      cyre.lock()
      expect((await cyre.call('live')).ok).toBe(true)
      expect(cyre.forget('live')).toBe(false)
      expect(control.forget('live')).toBe(true)
    })

    it('a node cannot forget another node\'s channel', () => {
      const shop = cyre.branch('shop')
      if (!shop) throw new Error('shop')
      shop.channel({id: 'cart'})
      expect(cyre.forget('shop/cart')).toBe(false)
      expect(shop.forget('cart')).toBe(true)
    })
  })

  describe('clear / reset', () => {
    it('clear() resets payloads to defaults and keeps channels and handlers', async () => {
      cyre.channel({id: 'counter', payload: 0})
      cyre.on('counter', (n: number) => n)
      await cyre.call('counter', 5)
      expect(cyre.value('counter')).toBe(5)

      const res = control.clear()
      expect(res.ok).toBe(true)
      expect(cyre.value('counter')).toBe(0)
      expect((await cyre.call('counter', 2)).payload).toBe(2)
    })

    it('clear() cancels an open debounce window', async () => {
      cyre.channel({id: 'search', debounce: 200})
      cyre.on('search', (q: string) => q)
      const pending = cyre.call('search', 'abc')
      control.clear('search')
      const res = await pending
      expect(res.status).toBe('cancelled')
    })

    it('clear(id, {keepWindows: true}) lets an open debounce window settle', async () => {
      cyre.channel({id: 'unsaved', debounce: 30})
      cyre.on('unsaved', (v: boolean) => v)
      const pending = cyre.call('unsaved', true)
      control.clear('unsaved', {keepWindows: true})
      expect((await pending).status).toBe('executed')
    })

    it('reset() removes every channel and keeps the instance running', async () => {
      cyre.channel({id: 'one'})
      cyre.branch('b')
      const res = control.reset()
      expect(res.removed).toBeGreaterThanOrEqual(1)
      expect((await cyre.call('one')).status).toBe('rejected')
      expect(cyre.channel({id: 'two'}).ok).toBe(true)
      expect(cyre.branch('b')).not.toBe(false)
    })

    it('reset() clears locks', () => {
      control.lock()
      control.reset()
      expect(cyre.channel({id: 'after'}).ok).toBe(true)
    })
  })

  describe('pipe operators', () => {
    it('runs operators in written order', async () => {
      const order: string[] = []
      cyre.channel({
        id: 'ordered',
        pipe: [
          tap(() => order.push('a')),
          map((n: number) => n + 1),
          tap(() => order.push('b')),
          map((n: number) => n * 10)
        ]
      })
      cyre.on('ordered', (n: number) => n)
      expect((await cyre.call('ordered', 1)).payload).toBe(20)
      expect(order).toEqual(['a', 'b'])
    })

    it('when() skips, required() fails', async () => {
      cyre.channel({id: 'gated', pipe: [required(), when((n: number) => n > 0)]})
      cyre.on('gated', (n: number) => n)
      expect((await cyre.call('gated', -1)).status).toBe('skipped')
      expect((await cyre.call('gated', null)).status).toBe('failed')
      expect((await cyre.call('gated', 3)).status).toBe('executed')
    })

    it('select() returning undefined delivers undefined', async () => {
      let received: any = 'unset'
      cyre.channel({id: 'sel', pipe: [select((p: any) => p.missing)]})
      cyre.on('sel', (p: any) => {
        received = p
        return true
      })
      await cyre.call('sel', {a: 1})
      expect(received).toBeUndefined()
    })

    it('distinct() skips an unchanged payload, by value', async () => {
      cyre.channel({id: 'dist', pipe: [distinct()]})
      cyre.on('dist', () => true)
      expect((await cyre.call('dist', {a: {b: 1}})).status).toBe('executed')
      expect((await cyre.call('dist', {a: {b: 1}})).status).toBe('skipped')
      expect((await cyre.call('dist', {a: {b: 2}})).status).toBe('executed')
    })

    it('schema() fails invalid data', async () => {
      cyre.channel({id: 'typed', pipe: [schema((p: any) => typeof p === 'number')]})
      cyre.on('typed', (n: number) => n)
      expect((await cyre.call('typed', 'x')).status).toBe('failed')
      expect((await cyre.call('typed', 4)).payload).toBe(4)
    })

    it('custom operators can return SKIP or fail(reason)', async () => {
      cyre.channel({
        id: 'custom',
        pipe: [(p: any) => (p === 'skip' ? SKIP : p === 'bad' ? fail('bad input') : p)]
      })
      cyre.on('custom', (p: any) => p)
      expect((await cyre.call('custom', 'skip')).status).toBe('skipped')
      const bad = await cyre.call('custom', 'bad')
      expect(bad.status).toBe('failed')
      expect(bad.message).toContain('bad input')
    })

    it('distinct() dedupes at its own position, before a stamping map()', async () => {
      let runs = 0
      cyre.channel({id: 'stamped', pipe: [distinct(), map((p: any) => ({...p, at: Math.random()}))]})
      cyre.on('stamped', () => ++runs)
      await cyre.call('stamped', {v: 1})
      expect((await cyre.call('stamped', {v: 1})).status).toBe('skipped')
      await cyre.call('stamped', {v: 2})
      expect(runs).toBe(2)
    })

    it('distinct() works with keepPayload: false', async () => {
      cyre.channel({id: 'nokeep', keepPayload: false, pipe: [distinct()]})
      cyre.on('nokeep', () => true)
      await cyre.call('nokeep', 1)
      expect((await cyre.call('nokeep', 1)).status).toBe('skipped')
    })

    it('control.clear() resets distinct() memory', async () => {
      cyre.channel({id: 'mem', pipe: [distinct()]})
      cyre.on('mem', () => true)
      await cyre.call('mem', 'x')
      control.clear('mem')
      expect((await cyre.call('mem', 'x')).status).toBe('executed')
    })

    it('a channel without pipe keeps the fast path', () => {
      const res = cyre.channel({id: 'plain'})
      expect(res.payload?._hasFastPath).toBe(true)
    })
  })

  describe('link()', () => {
    it('chains only on link(), not on a plain {id} return', async () => {
      const seen: string[] = []
      cyre.channel([{id: 'start'}, {id: 'next'}, {id: 'data'}])
      cyre.on('next', (p: any) => {
        seen.push(`next:${p}`)
        return 'done'
      })
      cyre.on('start', (p: any) => link('next', p))
      cyre.on('data', () => ({id: 'next', payload: 'nope'}))

      const res = await cyre.call('start', 'go')
      expect(seen).toEqual(['next:go'])
      expect(res.metadata?.chainResult?.payload).toBe('done')

      await cyre.call('data')
      expect(seen).toEqual(['next:go'])
    })
  })

  describe('call options', () => {
    it('timeout resolves the caller with failed', async () => {
      cyre.channel({id: 'slow'})
      cyre.on('slow', async () => {
        await sleep(100)
        return 'late'
      })
      const res = await cyre.call('slow', undefined, {timeout: 20})
      expect(res.status).toBe('failed')
      expect(res.error).toBe('timeout')
    })

    it('an aborted signal resolves the caller with cancelled', async () => {
      cyre.channel({id: 'abortable'})
      cyre.on('abortable', async () => {
        await sleep(100)
        return 'x'
      })
      const controller = new AbortController()
      const pending = cyre.call('abortable', undefined, {signal: controller.signal})
      controller.abort()
      expect((await pending).status).toBe('cancelled')
    })
  })

  describe('retry and concurrency', () => {
    it('retries a failed execution', async () => {
      let attempts = 0
      cyre.channel({id: 'flaky', retry: {attempts: 2, backoff: 1}})
      cyre.on('flaky', () => {
        attempts++
        if (attempts < 3) throw new Error('boom')
        return 'ok'
      })
      const res = await cyre.call('flaky')
      expect(attempts).toBe(3)
      expect(res.ok).toBe(true)
      expect(res.payload).toBe('ok')
    })

    it('does not retry a payload the pipe rejected', async () => {
      let runs = 0
      cyre.channel({id: 'strict', retry: {attempts: 3}, pipe: [required()]})
      cyre.on('strict', () => ++runs)
      const res = await cyre.call('strict', null)
      expect(res.status).toBe('failed')
      expect(res.metadata?.attempts).toBeUndefined()
      expect(runs).toBe(0)
    })

    it('limits concurrent executions and queues the rest', async () => {
      let running = 0
      let peak = 0
      cyre.channel({id: 'limited', concurrency: {limit: 2, queue: 5}})
      cyre.on('limited', async () => {
        running++
        peak = Math.max(peak, running)
        await sleep(20)
        running--
        return true
      })
      const results = await Promise.all([1, 2, 3, 4].map(() => cyre.call('limited')))
      expect(peak).toBe(2)
      expect(results.every(r => r.ok)).toBe(true)
    })

    it('rejects beyond the queue', async () => {
      cyre.channel({id: 'tight', concurrency: 1})
      cyre.on('tight', async () => {
        await sleep(20)
        return true
      })
      const [a, b] = await Promise.all([cyre.call('tight'), cyre.call('tight')])
      expect(a.ok).toBe(true)
      expect(b.status).toBe('rejected')
    })
  })

  describe('control extras', () => {
    it('intercept() can stop a call and observe results', async () => {
      const seen: string[] = []
      cyre.channel([{id: 'open'}, {id: 'secret'}])
      cyre.on('open', () => 1)
      cyre.on('secret', () => 2)
      const stop = control.intercept({
        before: id => id !== 'secret',
        after: (id, _p, res) => seen.push(`${id}:${res.status}`)
      })
      expect((await cyre.call('open')).ok).toBe(true)
      expect((await cyre.call('secret')).status).toBe('rejected')
      stop()
      expect((await cyre.call('secret')).ok).toBe(true)
      expect(seen).toEqual(['open:executed', 'secret:rejected'])
    })

    it('onError() receives handler failures', async () => {
      const errors: any[] = []
      control.onError(event => errors.push(event))
      cyre.channel({id: 'thrower'})
      cyre.on('thrower', () => {
        throw new Error('kaboom')
      })
      await cyre.call('thrower')
      expect(errors.length).toBeGreaterThan(0)
    })
  })

  describe('soft and strict locks', () => {
    it('a locked node still accepts on() - late outposts', async () => {
      const ui = cyre.branch('ui5')
      if (!ui) throw new Error('ui')
      ui.channel({id: 'opened'})
      ui.lock()
      expect(ui.channel({id: 'more'}).ok).toBe(false)
      expect(ui.on('opened', () => 'late').ok).toBe(true)
      expect((await cyre.call('ui5/opened')).payload).toBe('late')
    })

    it('lock({strict: true}) and control.lock() also refuse on()', () => {
      const a = cyre.branch('strict-a')
      if (!a) throw new Error('a')
      a.channel({id: 'x'})
      a.lock({strict: true})
      expect(a.on('x', () => 1).ok).toBe(false)

      cyre.channel({id: 'root-x'})
      control.lock()
      expect(cyre.on('root-x', () => 1).ok).toBe(false)
    })

    it('root lock keeps on() open for root channels', () => {
      cyre.channel({id: 'broadcast'})
      cyre.lock()
      expect(cyre.on('broadcast', () => 1).ok).toBe(true)
    })
  })

  describe('held channels and branches', () => {
    it('a channel with load registers its handler on the first call', async () => {
      let loads = 0
      const load = async () => {
        loads++
        await sleep(5)
        cyre.on('panel/open', (p: any) => `opened ${p}`)
      }
      cyre.channel({id: 'panel/open', throttle: 1000, load})
      cyre.lock() // late handler is still allowed (soft lock)
      const first = await cyre.call('panel/open', 'help')
      expect(first.payload).toBe('opened help')
      expect(loads).toBe(1)
    })

    it('concurrent first calls share one load', async () => {
      let loads = 0
      const load = async () => {
        loads++
        await sleep(10)
        cyre.on('shared/open', () => 'ok')
      }
      cyre.channel({id: 'shared/open', load})
      const results = await Promise.all([cyre.call('shared/open'), cyre.call('shared/open')])
      expect(loads).toBe(1)
      expect(results.every(r => r.payload === 'ok')).toBe(true)
    })

    it('a failed load reports failed and is retried on the next call', async () => {
      let attempt = 0
      const load = () => {
        attempt++
        if (attempt === 1) throw new Error('offline')
        cyre.on('flaky/open', () => 'ok')
      }
      cyre.channel({id: 'flaky/open', load})
      const first = await cyre.call('flaky/open')
      expect(first.status).toBe('failed')
      expect(first.message).toContain('offline')
      expect((await cyre.call('flaky/open')).payload).toBe('ok')
    })

    it('a held branch registers its channels on the first call, then locks', async () => {
      let loads = 0
      const share = cyre.branch('share5', {
        load: () => {
          loads++
          share.channel([{id: 'create'}, {id: 'list'}])
          share.on('create', (p: any) => `created ${p}`)
          share.on('list', () => [])
        }
      }) as any
      cyre.lock()
      expect(share.isLoaded()).toBe(false)
      const res = await cyre.call('share5/create', 'link')
      expect(res.payload).toBe('created link')
      expect(loads).toBe(1)
      expect(share.isLoaded()).toBe(true)
      expect(share.isLocked()).toBe(true)
      expect((await cyre.call('share5/missing')).status).toBe('rejected')
    })

    it('branch.load() prefetches', async () => {
      const lib = cyre.branch('lib5', {
        load: () => {
          lib.channel({id: 'get'})
          lib.on('get', () => 'entry')
        },
        lockAfterLoad: false
      }) as any
      expect((await lib.load()).ok).toBe(true)
      expect(lib.isLocked()).toBe(false)
      expect((await cyre.call('lib5/get')).payload).toBe('entry')
    })
  })

  describe('node pause/resume', () => {
    it('a branch pauses its own timers but not another node\'s', () => {
      const clock = cyre.branch('clock5')
      if (!clock) throw new Error('clock')
      clock.channel({id: 'tick', interval: 60000, repeat: true})
      expect(clock.pause('tick')).toBe(true)
      expect(clock.pause('other-branch/tick')).toBe(false)
      expect(cyre.pause('clock5/tick')).toBe(true)
      expect(clock.resume('tick')).toBe(true)
    })
  })

  describe('hooks on v5 nodes', () => {
    it('useBranch and useCyre work on the public handle', async () => {
      const panel = useBranch(cyre, {id: 'panel'})
      if (!panel) throw new Error('panel')
      const hook = useCyre<number, number>(panel, {id: 'double'})
      hook.on(n => n * 2)
      expect((await hook.call(4)).payload).toBe(8)
      expect((await cyre.call('panel/double', 5)).payload).toBe(10)
      expect(panel.getStats().channelCount).toBe(1)
    })
  })
})
