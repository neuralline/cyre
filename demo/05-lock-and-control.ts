// demo/05-lock-and-control.ts
import {Cyre, LogLevel, link} from 'cyre'

/*

      C.Y.R.E - L.I.V.E - A.N.D - L.O.C.K.E.D

      One running app, three actors (plan: claude/cyre-v5-plan.md, sections 3 and 4):

        public handle   cyre and every branch: register, subscribe, call, lock ITSELF
        lock tree       one lock per node; locks guard REGISTRATION only, never call()
        control handle  the only way to unlock, pause, intercept or shut down

      The story, in four acts, against a feed that keeps ticking the whole time:

        1. LIVE      subscribers join and leave a running feed, no restart, no registry
        2. LOCKED    boot is done: a rogue module is refused, the feed never notices
        3. TREE      lock one branch, siblings keep working; destroy needs the parent open
        4. CONTROL   what only `control` can do - pause, lock everything, unlock, shut down

      Lock model followed here is the IMPLEMENTED one (docs/CYRE-LOGIC.md):
        soft lock    -> no new channels, forget() or branches; on() stays open
        strict lock  -> on() closes too ({strict: true}, or control.lock())
      (the plan text still says "blocked on() on any lock"; the implementation record
      of 18 Nov relaxed that on purpose so late panels can still subscribe)

      Run: pnpm tsx demo/05-lock-and-control.ts

*/

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const act = (title: string) => console.log(`\n━━ ${title} ${'━'.repeat(Math.max(2, 64 - title.length))}`)
const say = (text: string) => console.log(`\n▶ ${text}`)

// ---- every registration attempt is printed AND judged against the lock model ----
let allowed = 0
let refused = 0
let surprises = 0

const worked = (result: unknown): boolean =>
  result === true || (typeof result === 'object' && result !== null && (result as {ok?: boolean}).ok !== false)

const attempt = (label: string, result: unknown, shouldWork: boolean) => {
  const ok = worked(result)
  const note = typeof result === 'object' && result !== null ? (result as {message?: string}).message : undefined
  ok ? allowed++ : refused++
  if (ok !== shouldWork) {
    surprises++
    process.exitCode = 1
    console.log(`   ❌ UNEXPECTED ${ok ? 'allowed' : 'refused'}  ${label}`)
    return
  }
  console.log(`   ${ok ? '✅ allowed' : '🚫 refused'}  ${label}${!ok && note ? `   (${note})` : ''}`)
}

async function main() {
  const {cyre, control} = Cyre.init()
  if (!control) throw new Error('Cyre was already initialized elsewhere')
  control.logLevel(LogLevel.CRITICAL)

  // =========================================================================
  // BOOT: channels and branches are declared first, while the app is still open
  // =========================================================================
  cyre.channel([
    {id: 'feed/tick', interval: 150, repeat: 60}, // the heartbeat: starts on its first call
    {id: 'feed/price'} // what subscribers actually listen to
  ])

  // The standing price IS the latest payload of feed/price: no module-level state
  cyre.on('feed/tick', () => {
    const last = cyre.value<{n: number; price: number}>('feed/price') ?? {n: 0, price: 100}
    const n = last.n + 1
    const price = +(last.price + [1.5, -0.5, 2, -1][n % 4]).toFixed(1)
    console.log(`   ⏱  tick ${String(n).padStart(2)}  $${price.toFixed(1)}`)
    return link('feed/price', {n, price}) // chain: tick -> price -> every subscriber
  })

  // Factory handler: owns the feed. A channel only stores a payload while it has a
  // handler, so this permanent one keeps the standing price alive; the outposts
  // below (dashboard, alerts) are the ones that come and go.
  cyre.on('feed/price', (p: {price: number}) => p)

  const editor = cyre.branch('editor')
  const sidebar = cyre.branch('sidebar')
  if (!editor || !sidebar) throw new Error('branches should exist at boot')
  const tools = editor.branch('tools')
  if (!tools) throw new Error('sub-branch should exist at boot')
  editor.channel({id: 'save'})
  editor.on('save', (doc: string) => `saved ${doc}`)
  tools.channel({id: 'bold'})
  sidebar.channel({id: 'toggle'})

  // =========================================================================
  // ACT 1 - LIVE: subscribers come and go while the feed keeps running
  // =========================================================================
  act('1. LIVE: subscribe and unsubscribe on a running feed')

  const dashboard = (p: {price: number}) => console.log(`      📊 dashboard   ${p.price.toFixed(1)}`)
  const alerts = (p: {price: number}) => {
    if (p.price > 102) console.log(`      🚨 alerts      price above 102: ${p.price.toFixed(1)}`)
  }

  await cyre.call('feed/tick') // interval channels start on their first call
  say('the feed is ticking and no outpost is listening yet')
  await wait(400)

  say('dashboard joins live')
  const dashSub = cyre.on('feed/price', dashboard)
  await wait(450)

  say('alerts joins live too')
  const alertSub = cyre.on('feed/price', alerts)
  await wait(450)

  say('dashboard leaves live (the feed does not blink)')
  dashSub.unsubscribe?.()
  await wait(450)

  // =========================================================================
  // ACT 2 - LOCKED: boot is over, freeze the shape of the app
  // =========================================================================
  act('2. LOCKED: root lock, soft then strict, while the feed keeps ticking')

  say('cyre.lock()   (soft: registration frozen, on() still open)')
  cyre.lock()
  attempt('rogue module: cyre.channel({id: "feed/backdoor"})', cyre.channel({id: 'feed/backdoor'}), false)
  attempt('rogue module: cyre.forget("feed/price")', cyre.forget('feed/price'), false)
  attempt('rogue module: cyre.branch("shadow")', cyre.branch('shadow'), false)
  const lateSub = cyre.on('feed/price', dashboard)
  attempt('late panel: cyre.on("feed/price") - soft lock keeps on() open', lateSub, true)
  await wait(450)

  say('cyre.lock({strict: true})   (on() closes too)')
  cyre.lock({strict: true})
  attempt('another late panel: cyre.on("feed/price")', cyre.on('feed/price', () => {}), false)
  attempt('alerts leaves: unsubscribe() always works', alertSub.unsubscribe?.(), true)
  attempt('cyre.call("editor/save") is never gated by a lock', await cyre.call('editor/save', 'doc'), true)
  console.log(`   ↳ public handle has: ${Object.keys(cyre).join(', ')}`)
  console.log('     (no unlock, pause, reset or shutdown - those are control\'s)')

  // =========================================================================
  // ACT 3 - TREE: each node owns its lock (plan section 4.1 table)
  // =========================================================================
  act('3. TREE: lock one branch, the others keep working')

  say('root is strictly locked, yet existing branches still register')
  attempt('sidebar.channel({id: "resize"})', sidebar.channel({id: 'resize'}), true)
  attempt('editor.channel({id: "export"})', editor.channel({id: 'export'}), true)

  say('editor.lock()   (soft, this node only)')
  editor.lock()
  attempt('editor.channel({id: "print"})', editor.channel({id: 'print'}), false)
  attempt('editor.on("save") - soft lock keeps on() open', editor.on('save', () => 'second saver'), true)
  attempt('tools.channel({id: "italic"}) - child not locked by a shallow lock', tools.channel({id: 'italic'}), true)
  attempt('sidebar.channel({id: "collapse"}) - sibling untouched', sidebar.channel({id: 'collapse'}), true)

  say('editor.lock({deep: true})   (the sub-branch goes too)')
  editor.lock({deep: true})
  attempt('tools.channel({id: "underline"})', tools.channel({id: 'underline'}), false)

  say('destroying a branch is a registration on its PARENT as well')
  attempt('editor.destroy() while locked', editor.destroy(), false)
  control.unlock('editor')
  control.unlock('editor/tools')
  attempt('editor.destroy() after unlocking editor - root is still locked', editor.destroy(), false)
  control.unlock('') // the root node
  attempt('editor.destroy() after unlocking root too', editor.destroy(), true)
  attempt('cyre.call("editor/save") into the destroyed branch', await cyre.call('editor/save', 'x'), false)

  // =========================================================================
  // ACT 4 - CONTROL: what only the control handle can do
  // =========================================================================
  act('4. CONTROL: the privileged handle')

  const flags = () => (control.metrics() as {flags: {canCall: boolean; canAction: boolean}}).flags

  say('control.pause("feed/tick") ... control.resume("feed/tick")')
  control.pause('feed/tick')
  console.log('   (paused: no ticks for 500 ms)')
  await wait(500)
  control.resume('feed/tick')
  console.log('   (resumed)')
  await wait(450)

  say('control.lock()   (everything, strictly)')
  control.lock()
  console.log(`   flags: canCall=${flags().canCall}  canAction=${flags().canAction}`)
  attempt('sidebar.channel({id: "late"}) under control.lock()', sidebar.channel({id: 'late'}), false)
  console.log('   the feed ticked on through all of it:')
  await wait(450)

  say('control.unlock()   (the only way back)')
  control.unlock()
  console.log(`   flags: canCall=${flags().canCall}  canAction=${flags().canAction}`)
  attempt('sidebar.channel({id: "late"}) after unlock', sidebar.channel({id: 'late'}), true)

  say('control.shutdown()   (the control handle dies with the instance)')
  const stale = control
  await control.shutdown()
  attempt('stale control.lock()', stale.lock(), false)

  const next = Cyre.init()
  console.log(`   a fresh Cyre.init() hands out a new control: ${next.control !== undefined}`)
  await next.control?.shutdown()

  // =========================================================================
  // TALLY
  // =========================================================================
  console.log(`\n🔐 ${allowed} allowed, ${refused} refused, ${surprises} unexpected`)
}

main()
