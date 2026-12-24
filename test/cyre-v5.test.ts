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
  useCyre,
  isLink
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

  describe('control.update', () => {
    it('adds, adjusts and removes a talent in place', async () => {
      cyre.channel({id: 'upd/search', payload: 'seed'})
      cyre.on('upd/search', (q: string) => q)

      expect(control.update('upd/search', {debounce: 40}).ok).toBe(true)
      const pending = cyre.call('upd/search', 'a')
      expect((await pending).status).toBe('executed')

      expect(control.update('upd/search', {debounce: 10}).ok).toBe(true)
      expect((await cyre.call('upd/search', 'b')).payload).toBe('b')

      expect(control.update('upd/search', {debounce: undefined}).ok).toBe(true)
      const res = await cyre.call('upd/search', 'c')
      expect(res.status).toBe('executed')
      expect(res.payload).toBe('c')
    })

    it('works on a locked node without unlocking it', async () => {
      cyre.channel({id: 'upd/locked'})
      cyre.on('upd/locked', (n: number) => n)
      control.lock()

      // the public handle is frozen out, control is not
      expect(cyre.channel({id: 'upd/locked', throttle: 1000}).ok).toBe(false)
      expect(control.update('upd/locked', {throttle: 1000}).ok).toBe(true)
      expect(cyre.channel({id: 'upd/new'}).ok).toBe(false)

      expect((await cyre.call('upd/locked', 1)).status).toBe('executed')
      expect((await cyre.call('upd/locked', 2)).status).not.toBe('executed')
    })

    it('keeps handlers and the stored payload', async () => {
      cyre.channel({id: 'upd/keep', payload: 0})
      cyre.on('upd/keep', (n: number) => n * 2)
      await cyre.call('upd/keep', 5)

      control.update('upd/keep', {throttle: 1})
      expect(cyre.value('upd/keep')).toBe(5)
      await sleep(5)
      expect((await cyre.call('upd/keep', 4)).payload).toBe(8)
      control.clear('upd/keep')
      expect(cyre.value('upd/keep')).toBe(0)
    })

    it('cancels an open debounce window only when debounce settings change', async () => {
      cyre.channel({id: 'upd/window', debounce: 80})
      cyre.on('upd/window', (v: string) => v)

      const kept = cyre.call('upd/window', 'x')
      control.update('upd/window', {description: 'unrelated change'})
      expect((await kept).status).toBe('executed')

      const dropped = cyre.call('upd/window', 'y')
      control.update('upd/window', {debounce: 20})
      expect((await dropped).status).toBe('cancelled')
    })

    it('can block and unblock a channel', async () => {
      cyre.channel({id: 'upd/kill'})
      cyre.on('upd/kill', () => 'ran')

      expect(control.update('upd/kill', {block: true}).ok).toBe(true)
      expect((await cyre.call('upd/kill')).ok).toBe(false)

      expect(control.update('upd/kill', {block: undefined}).ok).toBe(true)
      expect((await cyre.call('upd/kill')).status).toBe('executed')
    })

    it('swaps a pipe and a timeout', async () => {
      cyre.channel({id: 'upd/pipe', pipe: [schema((p: any) => typeof p === 'number')]})
      cyre.on('upd/pipe', (p: any) => p)
      expect((await cyre.call('upd/pipe', 'text')).ok).toBe(false)

      control.update('upd/pipe', {pipe: [schema((p: any) => typeof p === 'string')]})
      expect((await cyre.call('upd/pipe', 'text')).ok).toBe(true)

      cyre.channel({id: 'upd/timeout', timeout: 500})
      expect(control.update('upd/timeout', {timeout: 50}).ok).toBe(true)
      cyre.on('upd/timeout', () => sleep(150))
      expect((await cyre.call('upd/timeout')).ok).toBe(false)
    })

    it('refuses id and path changes, unknown channels and invalid patches', async () => {
      cyre.channel({id: 'upd/fixed', path: 'upd/area'})
      cyre.on('upd/fixed', (n: number) => n)

      expect(control.update('upd/fixed', {path: 'other/place'}).ok).toBe(false)
      expect(control.update('upd/fixed', {id: 'upd/renamed'} as any).ok).toBe(false)
      expect(control.update('upd/missing', {throttle: 10}).ok).toBe(false)

      // a bad value leaves the channel as it was
      expect(control.update('upd/fixed', {throttle: 'fast'} as any).ok).toBe(false)
      expect((await cyre.call('upd/fixed', 1)).status).toBe('executed')
      expect((await cyre.call('upd/fixed', 2)).status).toBe('executed')
    })

    it('is inert on a handle from before a shutdown', async () => {
      cyre.channel({id: 'upd/stale'})
      const old = control
      await old.shutdown()
      expect(old.update('upd/stale', {throttle: 10}).ok).toBe(false)
      const next = Cyre.init()
      control = next.control!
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

  describe('declared link and isLink', () => {
    it('isLink tells a chain signal from data', () => {
      expect(isLink(link('a/b', 1))).toBe(true)
      expect(isLink({id: 'a/b', payload: 1})).toBe(false)
      expect(isLink(null)).toBe(false)
    })

    it('a static link sends the result to the next channel', async () => {
      cyre.channel([{id: 'scene/select', link: 'scene/selected'}, {id: 'scene/selected'}])
      cyre.on('scene/select', (p: {n: number}) => ({key: `k${p.n}`}))
      cyre.on('scene/selected', (p: {key: string}) => `selected ${p.key}`)
      const res = await cyre.call('scene/select', {n: 4})
      expect(res.payload).toEqual({key: 'k4'})
      expect(res.metadata?.chainResult?.payload).toBe('selected k4')
      expect((res.metadata?.intraLink as any)?.declared).toBe(true)
    })

    it('a routed link picks the target from the result; undefined means no chain', async () => {
      const seen: string[] = []
      cyre.channel([
        {id: 'validate', link: (r: {valid: boolean}) => (r.valid ? 'process' : r.valid === false ? 'reject' : undefined)},
        {id: 'process'},
        {id: 'reject'}
      ])
      cyre.on('validate', (p: any) => p)
      cyre.on('process', () => seen.push('process'))
      cyre.on('reject', () => seen.push('reject'))
      await cyre.call('validate', {valid: true})
      await cyre.call('validate', {valid: false})
      const none = await cyre.call('validate', {})
      expect(seen).toEqual(['process', 'reject'])
      expect(none.metadata?.chainResult).toBeUndefined()
    })

    it('{to, map} reshapes what the next channel receives', async () => {
      cyre.channel([{id: 'file/save', link: {to: 'file/saved', map: (r: any) => ({path: r.path})}}, {id: 'file/saved'}])
      cyre.on('file/save', () => ({path: '/a.fountain', bytes: 10}))
      cyre.on('file/saved', (p: any) => p)
      const res = await cyre.call('file/save')
      expect(res.metadata?.chainResult?.payload).toEqual({path: '/a.fountain'})
    })

    it("a handler's own link() wins over the declared link", async () => {
      cyre.channel([{id: 'route', link: 'default'}, {id: 'default'}, {id: 'special'}])
      cyre.on('route', (p: string) => (p === 'special' ? link('special', p) : p))
      cyre.on('default', () => 'default')
      cyre.on('special', () => 'special')
      expect((await cyre.call('route', 'x')).metadata?.chainResult?.payload).toBe('default')
      expect((await cyre.call('route', 'special')).metadata?.chainResult?.payload).toBe('special')
    })

    it('links only on success', async () => {
      let reached = false
      cyre.channel([{id: 'gate', link: 'after', pipe: [when(() => false)]}, {id: 'after'}])
      cyre.on('gate', () => 1)
      cyre.on('after', () => (reached = true))
      expect((await cyre.call('gate')).status).toBe('skipped')
      expect(reached).toBe(false)
    })

    it('a link to an unregistered channel fails loudly', async () => {
      cyre.channel([{id: 'broken', link: 'nowhere'}, {id: 'broken2'}])
      cyre.on('broken', () => 1)
      cyre.on('broken2', () => link('nowhere', 1))
      const a = await cyre.call('broken')
      const b = await cyre.call('broken2')
      expect(a.status).toBe('failed')
      expect(a.error).toBe('link-target-missing')
      expect(b.status).toBe('failed')
      expect(b.message).toContain('nowhere')
    })

    it('rejects an invalid link at registration', () => {
      expect(cyre.channel({id: 'bad-link', link: 42 as any}).ok).toBe(false)
      expect(cyre.channel({id: 'bad-map', link: {to: 'x', map: 'nope'} as any}).ok).toBe(false)
    })

    it('a multi-handler channel links its collected result once', async () => {
      let hops = 0
      cyre.channel([{id: 'fan', link: 'fan/done', collectResults: 'last'}, {id: 'fan/done'}])
      cyre.on('fan', () => 1)
      cyre.on('fan', () => 2)
      cyre.on('fan/done', (p: any) => {
        hops++
        return p
      })
      const res = await cyre.call('fan')
      expect(hops).toBe(1)
      expect(res.metadata?.chainResult?.ok).toBe(true)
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

    it('useCyre registers on creation, so the hook still works after its node locks', async () => {
      const editor = cyre.branch('editor-hook')
      if (!editor) throw new Error('editor')
      const save = useCyre<string, string>(editor, {id: 'save'})
      expect(save.getStats().created).toBe(true)
      editor.lock() // soft lock: channels frozen, on() open
      expect(save.on(p => `saved ${p}`).ok).toBe(true)
      expect((await save.call('draft')).payload).toBe('saved draft')
    })

    it('a hook made inside a held branch loader survives lockAfterLoad', async () => {
      let open: ReturnType<typeof useCyre<string, string>> | undefined
      const share = cyre.branch('share-hook', {
        load: () => {
          open = useCyre<string, string>(share, {id: 'open'})
          open.on(p => `opened ${p}`)
        }
      }) as any
      expect((await cyre.call('share-hook/open', 'a')).payload).toBe('opened a')
      expect(share.isLocked()).toBe(true)
      expect((await open!.call('b')).payload).toBe('opened b')
    })

    it('hook.forget() is refused while its node is locked', async () => {
      const panel = cyre.branch('forget-hook')
      if (!panel) throw new Error('panel')
      const hook = useCyre(panel, {id: 'item'})
      panel.lock()
      expect(hook.forget()).toBe(false)
      expect(hook.getStats().created).toBe(true)
      control.unlock('forget-hook')
      expect(hook.forget()).toBe(true)
      expect(hook.getStats().created).toBe(false)
    })

    it('keeps falsy payload defaults for clear()', async () => {
      const zero = useCyre<number>(cyre, {id: 'zero-default', payload: 0})
      const off = useCyre<boolean>(cyre, {id: 'false-default', payload: false})
      expect(zero.config()?.payload).toBe(0)
      expect(off.config()?.payload).toBe(false)
      zero.on(n => n)
      await zero.call(5)
      expect(zero.value()).toBe(5)
      control.clear('zero-default')
      expect(zero.value()).toBe(0)
    })

    it('passes call options (timeout, signal) through', async () => {
      const slow = useCyre<void, string>(cyre, {id: 'slow-hook'})
      slow.on(async () => {
        await sleep(40)
        return 'late'
      })
      const timedOut = await slow.call(undefined, {timeout: 5})
      expect(timedOut.status).toBe('failed')
      expect(timedOut.error).toBe('timeout')

      const ac = new AbortController()
      ac.abort()
      expect((await slow.call(undefined, {signal: ac.signal})).status).toBe('cancelled')
    })

    it('reads created/subscribed from the stores, not hook-local flags', () => {
      const a = useCyre(cyre, {id: 'shared-stats'})
      const b = useCyre(cyre, {id: 'shared-stats'})
      const sub = a.on(() => 'x')
      expect(b.getStats().subscribed).toBe(true)
      sub.unsubscribe?.()
      expect(a.getStats().subscribed).toBe(false)
      expect(a.id).toBe('shared-stats')
    })
  })

  describe('link() chain failures', () => {
    it('a failing hop fails the root call and names where it broke', async () => {
      cyre.channel([{id: 'chain/root', link: 'chain/boom'}, {id: 'chain/boom'}])
      cyre.on('chain/root', () => 1)
      cyre.on('chain/boom', () => {
        throw new Error('kaboom')
      })
      const res = await cyre.call('chain/root')
      expect(res.ok).toBe(false)
      expect(res.status).toBe('failed')
      expect(res.metadata?.failedAt).toBe('chain/boom')
      expect(res.payload).toBe(1) // the root's own result is kept
    })

    it('a throttled hop is an outcome, not a failure', async () => {
      cyre.channel([{id: 'chain/a', link: 'chain/t'}, {id: 'chain/t', throttle: 1000}])
      cyre.on('chain/a', () => 1)
      cyre.on('chain/t', () => 2)
      await cyre.call('chain/a')
      const second = await cyre.call('chain/a')
      expect(second.ok).toBe(true)
      expect(second.metadata?.chainResult?.status).toBe('throttled')
    })

    it('a link() cycle resolves ok: false with max-chain-depth', async () => {
      cyre.channel([{id: 'loop/ping', link: 'loop/pong'}, {id: 'loop/pong', link: 'loop/ping'}])
      cyre.on('loop/ping', (n: number) => n + 1)
      cyre.on('loop/pong', (n: number) => n + 1)
      const res = await cyre.call('loop/ping', 0)
      expect(res.ok).toBe(false)
      expect(res.error).toBe('max-chain-depth')
    })

    it("retry does not re-run a channel for a failure further down its chain", async () => {
      let runs = 0
      cyre.channel([{id: 'chain/retry', link: 'chain/down', retry: {attempts: 2}}, {id: 'chain/down'}])
      cyre.on('chain/retry', () => ++runs)
      cyre.on('chain/down', () => {
        throw new Error('down')
      })
      await cyre.call('chain/retry')
      expect(runs).toBe(1)
    })

    it('a static link into a held branch loads the branch', async () => {
      let loaded = false
      const held: any = cyre.branch('held', {
        load: async () => {
          loaded = true
          held.channel({id: 'isolate'})
          held.on('isolate', (p: string) => ({isolated: p}))
        }
      } as any)
      cyre.channel({id: 'grid/surge', link: 'held/isolate'})
      cyre.on('grid/surge', () => 'south')
      const res = await cyre.call('grid/surge')
      expect(loaded).toBe(true)
      expect(res.ok).toBe(true)
      expect(res.metadata?.chainResult?.payload).toEqual({isolated: 'south'})
    })
  })

  describe('blocked channels and queued cancellation', () => {
    it('a block: true channel says it is blocked', async () => {
      cyre.channel({id: 'flag/off', block: true})
      const res = await cyre.call('flag/off')
      expect(res.status).toBe('rejected')
      expect(res.error).toBe('blocked')
      expect(res.message).toContain('blocked')
    })

    it('a call aborted while queued never runs its handler', async () => {
      let started = 0
      cyre.channel({id: 'q/one', concurrency: {limit: 1, queue: 2}})
      cyre.on('q/one', async (n: number) => {
        started++
        await sleep(30)
        return n
      })
      const abort = new AbortController()
      const calls = [cyre.call('q/one', 1), cyre.call('q/one', 2, {signal: abort.signal}), cyre.call('q/one', 3)]
      await sleep(5)
      abort.abort()
      const statuses = (await Promise.all(calls)).map(r => r.status)
      expect(statuses).toEqual(['executed', 'cancelled', 'executed'])
      expect(started).toBe(2)
    })
  })

  describe('share: true', () => {
    it('concurrent callers join one execution and all get its result', async () => {
      let hits = 0
      cyre.channel({id: 'cache/rate', share: true})
      cyre.on('cache/rate', async () => {
        hits++
        await sleep(15)
        return {usd: 1.27}
      })
      const herd = await Promise.all(Array.from({length: 10}, () => cyre.call('cache/rate')))
      expect(hits).toBe(1)
      expect(herd.every(r => r.ok && r.payload.usd === 1.27)).toBe(true)
      expect(herd.filter(r => r.metadata?.shared)).toHaveLength(9)
      await cyre.call('cache/rate')
      expect(hits).toBe(2) // runs again once the shared execution settled
    })

    it('callers that join do not spend the throttle', async () => {
      let hits = 0
      cyre.channel({id: 'cache/throttled', share: true, throttle: 200})
      cyre.on('cache/throttled', async () => {
        hits++
        await sleep(10)
        return 'v'
      })
      const herd = await Promise.all(Array.from({length: 5}, () => cyre.call('cache/throttled')))
      expect(hits).toBe(1)
      expect(herd.every(r => r.ok)).toBe(true)
      expect((await cyre.call('cache/throttled')).status).toBe('throttled')
    })

    it('a failure is shared too', async () => {
      let runs = 0
      cyre.channel({id: 'cache/down', share: true})
      cyre.on('cache/down', async () => {
        runs++
        await sleep(5)
        throw new Error('db down')
      })
      const results = await Promise.all([cyre.call('cache/down'), cyre.call('cache/down')])
      expect(runs).toBe(1)
      expect(results.map(r => r.status)).toEqual(['failed', 'failed'])
    })

    it('is rejected with debounce or buffer, and must be a boolean', () => {
      expect(cyre.channel({id: 'share/debounce', share: true, debounce: 100}).ok).toBe(false)
      expect(cyre.channel({id: 'share/buffer', share: true, buffer: {window: 50}}).ok).toBe(false)
      expect(cyre.channel({id: 'share/yes', share: 'yes' as any}).ok).toBe(false)
    })
  })
})
