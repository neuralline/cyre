// demo/07-suspend-listeners.ts
import {Cyre, LogLevel} from 'cyre'

/*

      C.Y.R.E - S.U.S.P.E.N.D - A.N.D - R.E.S.U.M.E

      A shop dashboard. Listeners go quiet and come back without ever being
      re-registered.

        sub.suspend() / sub.resume()   a listener manages itself
        control.listeners(id?, name?)  the app shell manages any listener
        sub.unsubscribe()              the listener is gone for good
        branch.suspend() / resume()    a whole branch sleeps and wakes

      The story, in five acts:

        1. HIDDEN PANEL  a panel suspends itself, then comes back with the latest value
        2. LOAD SHEDDING control mutes every chart by name; each side keeps its own flag
        3. LOCKED        on() is refused, suspend and resume still work
        4. ORDER         a resumed listener is back in its old place in the line
        5. BRANCH        a whole page sleeps: listeners, timers, sub-branches

      Run: pnpm tsx demo/07-suspend-listeners.ts

*/

interface Cart {
  items: number
  total: number
}

const act = (title: string) => console.log(`\n━━ ${title} ${'━'.repeat(Math.max(2, 64 - title.length))}`)
const say = (text: string) => console.log(`\n▶ ${text}`)

// ---- every claim the demo makes is checked, so it cannot drift from the engine ----
let surprises = 0
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) {
    surprises++
    process.exitCode = 1
  }
  console.log(`   ${ok ? '✅' : '❌'} ${label}: ${JSON.stringify(actual)}`)
}

async function main() {
  const {cyre, control} = Cyre.init()
  if (!control) throw new Error('Cyre was already initialized elsewhere')
  control.logLevel(LogLevel.CRITICAL)

  cyre.channel([
    {id: 'cart/updated', state: true}, // holds its current value
    {id: 'order/placed'},
    {id: 'order/pipeline', dispatch: 'sequential'}
  ])

  // the demo's screen: who received what during one call
  let heard: string[] = []
  const send = async (id: string, payload?: unknown) => {
    heard = []
    const res = await cyre.call(id, payload)
    return {status: res.status, heard}
  }

  const badge = cyre.on('cart/updated', (c: Cart) => void heard.push(`badge:${c.items}`), {name: 'badge'})
  const panel = cyre.on('cart/updated', (c: Cart) => void heard.push(`panel:${c.items}`), {name: 'panel'})

  // =========================================================================
  act('1. HIDDEN PANEL: a listener suspends itself')
  // =========================================================================
  check('both listening', await send('cart/updated', {items: 1, total: 20}), {
    status: 'executed',
    heard: ['badge:1', 'panel:1']
  })

  say('the panel is closed: panel.suspend()')
  panel.suspend?.()
  check('only the badge hears it', await send('cart/updated', {items: 2, total: 45}), {
    status: 'executed',
    heard: ['badge:2']
  })

  say('the panel is opened: panel.resume({latest: true}) - it catches up at once')
  heard = []
  panel.resume?.({latest: true})
  check('delivered on resume', heard, ['panel:2'])

  // =========================================================================
  act('2. LOAD SHEDDING: control mutes by name')
  // =========================================================================
  cyre.on('order/placed', () => void heard.push('invoice'), {name: 'invoice'})
  const sales = cyre.on('order/placed', () => void heard.push('sales-chart'), {name: 'chart'})
  const stock = cyre.on('order/placed', () => void heard.push('stock-chart'), {name: 'chart'})

  say('the sales chart is off screen and already suspended itself')
  sales.suspend?.()

  say('control.listeners("order/placed", "chart") -> suspend all')
  control.listeners('order/placed', 'chart').forEach(l => l.suspend())
  check('only the essential listener runs', await send('order/placed'), {
    status: 'executed',
    heard: ['invoice']
  })
  check('a chart cannot wake itself while control holds it', stock.resume?.(), false)

  say('load is back to normal: control resumes the charts')
  control.listeners('order/placed', 'chart').forEach(l => l.resume())
  check('the chart that suspended itself stays asleep', await send('order/placed'), {
    status: 'executed',
    heard: ['invoice', 'stock-chart']
  })
  sales.resume?.()
  check('until it resumes itself', (await send('order/placed')).heard.length, 3)

  say('what control sees')
  for (const l of control.listeners('order/placed')) {
    console.log(`   ${l.id.padEnd(18)} ${String(l.name).padEnd(8)} ${l.suspended ? `suspended by ${l.suspendedBy}` : 'active'}`)
  }

  // =========================================================================
  act('3. LOCKED: a strict lock freezes on(), not suspend/resume')
  // =========================================================================
  cyre.lock({strict: true})
  check('a new listener is refused', cyre.on('cart/updated', () => {}).ok, false)
  badge.suspend?.()
  panel.suspend?.()
  check('a state channel still stores the value', await send('cart/updated', {items: 3, total: 60}), {
    status: 'executed',
    heard: []
  })
  check('current value', cyre.value<Cart>('cart/updated')?.items, 3)
  badge.resume?.()
  panel.resume?.()
  check('both are back', (await send('cart/updated', {items: 4, total: 80})).heard, ['badge:4', 'panel:4'])

  control.listeners('order/placed').forEach(l => l.suspend())
  check('an event channel with everyone suspended', await send('order/placed'), {
    status: 'skipped',
    heard: []
  })
  control.unlock()

  // =========================================================================
  act('4. ORDER: a resumed listener keeps its place')
  // =========================================================================
  cyre.on('order/pipeline', () => void heard.push('validate'))
  const charge = cyre.on('order/pipeline', () => void heard.push('charge'))
  cyre.on('order/pipeline', () => void heard.push('ship'))

  charge.suspend?.()
  check('suspended step is skipped', (await send('order/pipeline')).heard, ['validate', 'ship'])
  charge.resume?.()
  check('and returns in the middle', (await send('order/pipeline')).heard, ['validate', 'charge', 'ship'])

  say('charge.unsubscribe() is for good')
  charge.unsubscribe?.()
  check('nothing to resume', charge.resume?.(), false)

  // =========================================================================
  act('5. BRANCH: a whole page goes to sleep')
  // =========================================================================
  const page = cyre.branch('reports')
  if (!page) throw new Error('branch refused')
  page.channel([
    {id: 'total', state: true},
    {id: 'clock', interval: 20, repeat: true}
  ])
  page.on('total', (n: number) => void heard.push(`total:${n}`))
  let ticks = 0
  page.on('clock', () => void ticks++)
  await page.call('clock')
  await new Promise(resolve => setTimeout(resolve, 60))

  say('the user leaves the page: page.suspend()')
  page.suspend()
  const asleepAt = ticks
  check('a state channel stores, nobody hears', await send('reports/total', 9), {status: 'executed', heard: []})
  await new Promise(resolve => setTimeout(resolve, 60))
  check('its timer stands still', ticks === asleepAt, true)

  say('the user returns: page.resume({latest: true})')
  heard = []
  page.resume({latest: true})
  await new Promise(resolve => setTimeout(resolve, 60))
  check('it catches up', heard, ['total:9'])
  check('and the timer runs again', ticks > asleepAt, true)

  say('control.suspend("reports") - the page cannot wake itself')
  control.suspend('reports')
  check('page.resume()', page.resume(), false)
  check('control.resume("reports")', control.resume('reports'), true)

  await control.shutdown()
  console.log(`\n${surprises === 0 ? '🎯 all checks passed' : `❌ ${surprises} unexpected`}`)
}

main()
