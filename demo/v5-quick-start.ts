// demo/v5-quick-start.ts
// Cyre v5 in one file: init, control, channel, pipe, link, branches, locks, clear/reset

import {Cyre, cyre, link, schema, required, when, distinct, map} from '../src'
import {object, string, number} from '../src/entries/schema'

/*

      C.Y.R.E - V.5 - Q.U.I.C.K - S.T.A.R.T

      Run: pnpm tsx demo/v5-quick-start.ts

      1. The app entry calls Cyre.init() once and keeps `control`.
      2. Everything else imports `cyre` - it can register, subscribe and
         call, but cannot unlock, clear, reset or shut down.
      3. Talents are an ordered `pipe`; chaining is `return link(...)`.
      4. Each node locks itself; control.lock() locks everything.

*/

const show = (label: string, value: unknown) =>
  console.log(`  ${label.padEnd(44)} ${JSON.stringify(value)}`)

const main = async () => {
  // 1. app entry
  const {control} = Cyre.init()
  if (!control) throw new Error('someone else owns this Cyre')
  console.log('\n1) Cyre.init()')
  show('second init gets control?', Cyre.init().control !== undefined)

  // 2. factory handlers: channels with a pipe, chained with link()
  console.log('\n2) channel + pipe + link')
  const order = object({sku: string(), qty: number()})

  cyre.channel([
    {
      id: 'order/place',
      pipe: [required(), schema(order), when(o => o.qty > 0), distinct(), map(o => ({...o, at: 'now'}))]
    },
    {id: 'order/placed'}
  ])
  cyre.on('order/place', o => link('order/placed', o))
  cyre.on('order/placed', o => `confirmed ${o.qty} x ${o.sku}`)

  const placed = await cyre.call('order/place', {sku: 'tea', qty: 2})
  show('call order/place', placed.status)
  show('chain result', placed.metadata?.chainResult?.payload)
  show('same order again (distinct)', (await cyre.call('order/place', {sku: 'tea', qty: 2})).status)
  show('qty 0 (when)', (await cyre.call('order/place', {sku: 'tea', qty: 0})).status)
  show('bad shape (schema)', (await cyre.call('order/place', {sku: 1})).status)

  // 3. branches and the lock tree
  console.log('\n3) branches and locks')
  const editor = cyre.branch('editor')
  if (!editor) throw new Error('editor branch')
  cyre.lock() // root frozen; editor was registered before, so it carries on

  show('root channel after cyre.lock()', cyre.channel({id: 'late'}).ok)
  show('new branch after cyre.lock()', cyre.branch('sidebar') !== false)
  show('lazy editor registers after root lock', editor.channel({id: 'save'}).ok)
  editor.on('save', (doc: string) => `saved ${doc}`)
  editor.lock()
  show('editor after editor.lock()', editor.channel({id: 'more'}).ok)
  show('calls still work', (await cyre.call('editor/save', 'draft.fountain')).payload)

  // 4. call options
  console.log('\n4) per-call options')
  control.unlock()
  cyre.channel({id: 'slow'})
  cyre.on('slow', () => new Promise(resolve => setTimeout(() => resolve('late'), 200)))
  show('timeout: 50', (await cyre.call('slow', undefined, {timeout: 50})).status)

  // 5. control: clear vs reset
  console.log('\n5) control.clear() / control.reset()')
  cyre.channel({id: 'counter', payload: 0})
  cyre.on('counter', (n: number) => n)
  await cyre.call('counter', 41)
  show('value before clear', cyre.value('counter'))
  control.clear()
  show('value after clear (default)', cyre.value('counter'))
  show('reset removed channels', control.reset().removed)
  show('counter after reset', (await cyre.call('counter')).status)

  await control.shutdown()
  console.log('\nshutdown - the process keeps running; control is now inert:', control.lock().ok, '\n')
}

main()
