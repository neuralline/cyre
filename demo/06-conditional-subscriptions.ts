// demo/06-conditional-subscriptions.ts
import {Cyre, LogLevel, when} from 'cyre'
import type {CyrePublic, SubscriptionResponse} from 'cyre'

/*

      C.Y.R.E - C.O.N.D.I.T.I.O.N.A.L - S.U.B.S.C.R.I.P.T.I.O.N.S

      Ground station for a satellite. Listeners come and go with the
      telemetry, so nobody polls and nothing runs "just in case".

      Three small helpers, built on nothing but .on() and unsubscribe():

        onceWhen(...)    - fires the FIRST time a condition is true, then removes itself
        onWhile(...)     - fires while a condition holds, removes itself the moment it stops
        subscribeIf(...) - a live rule: subscribes a handler when a condition turns
                           true, unsubscribes it when it turns false, as often as needed

      Also shown:
      - a pipe when() gate, the other way to be conditional: it filters inside the
        channel (for every listener) instead of changing who is listening
      - a strict lock mid-mission: rules can still UNSUBSCRIBE, but a new
        subscription is refused (locks only guard registration, never call())

      What to watch in the output: the "SUBSCRIBED / unsubscribed" lines under each frame
      and the downlink / imaging line below them - the listeners change, the code that
      CALLS the channels never does.

      Two things the helpers rely on (read the toolkit at the bottom of the file):
      - await the watch call before calling the target, so the rules settle first
      - one handler function per rule: the same function cannot be subscribed twice to
        one channel, and the second attempt would be reported as refused

      Run: pnpm tsx demo/06-conditional-subscriptions.ts

*/

// ---------------------------------------------------------------------------
// scenario
// ---------------------------------------------------------------------------

interface Frame {
  t: number
  elevation: number // degrees above the horizon; <= 10 means no usable link
  battery: number
  sunlit: boolean
  tempC: number
}

const FRAMES: Frame[] = [
  {t: 0, elevation: -20, battery: 90, sunlit: true, tempC: 40},
  {t: 1, elevation: -5, battery: 86, sunlit: true, tempC: 45},
  {t: 2, elevation: 12, battery: 80, sunlit: true, tempC: 52},
  {t: 3, elevation: 35, battery: 72, sunlit: true, tempC: 60},
  {t: 4, elevation: 60, battery: 64, sunlit: true, tempC: 83},
  {t: 5, elevation: 35, battery: 55, sunlit: true, tempC: 85},
  {t: 6, elevation: 8, battery: 48, sunlit: false, tempC: 70},
  {t: 7, elevation: -15, battery: 40, sunlit: false, tempC: 55},
  {t: 8, elevation: -30, battery: 33, sunlit: false, tempC: 48},
  {t: 9, elevation: -10, battery: 52, sunlit: true, tempC: 44},
  {t: 10, elevation: 14, battery: 58, sunlit: true, tempC: 47},
  {t: 11, elevation: 40, battery: 63, sunlit: true, tempC: 50},
  {t: 12, elevation: -10, battery: 66, sunlit: true, tempC: 46},
  {t: 13, elevation: 20, battery: 70, sunlit: true, tempC: 49}
]

const LOCK_AT = 12

const section = (title: string) =>
  console.log(`\n━━ ${title} ${'━'.repeat(Math.max(2, 64 - title.length))}`)

const check = (label: string, actual: unknown, expected: unknown) => {
  const pass = actual === expected
  if (!pass) process.exitCode = 1
  console.log(pass ? `✅ ${label}: ${String(actual)}` : `❌ ${label}: got ${String(actual)}, expected ${String(expected)}`)
}

const pad = (value: number, width: number) => String(value).padStart(width, ' ')

async function main() {
  const {cyre, control} = Cyre.init()
  if (!control) throw new Error('Cyre was already initialized elsewhere')
  control.logLevel(LogLevel.CRITICAL)

  // =========================================================================
  // A. Conditional DELIVERY: a pipe gate lives in the channel
  // =========================================================================
  section('A. pipe when(): a gate inside the channel')

  cyre.channel({id: 'sat/alert', pipe: [when((alert: {severity: number}) => alert.severity >= 3)]})
  cyre.on('sat/alert', (alert: {severity: number; text: string}) => `🔔 ${alert.text}`)

  const minor = await cyre.call('sat/alert', {severity: 1, text: 'solar panel wobble'})
  const major = await cyre.call('sat/alert', {severity: 4, text: 'reaction wheel fault'})
  check('severity 1 is skipped for every listener', minor.status, 'skipped')
  check('severity 4 reaches the handler', major.payload, '🔔 reaction wheel fault')
  console.log('   ↳ the gate filters payloads; the rules below change WHO is listening')

  // =========================================================================
  // B. Conditional SUBSCRIPTION: the listeners themselves come and go
  // =========================================================================
  section('B. the pass: 14 telemetry frames')

  cyre.channel({id: 'sat/telemetry'}) // the watch channel: one frame per minute
  cyre.channel({id: 'sat/downlink'}) // data packets, only useful while the link is up
  cyre.channel({id: 'sat/imaging'}) // camera trigger, only useful in sunlight with power

  let stored = 0
  let shots = 0
  let alarms = 0
  let windowFrames = 0
  let activations = 0
  let refusals = 0

  /** one line of output per rule change, indented under the frame it happened in */
  const say = (icon: string, name: string) => (event: RuleEvent, detail: string) => {
    if (event === 'subscribed') activations++
    if (event === 'refused') refusals++
    const text =
      event === 'subscribed'
        ? 'SUBSCRIBED'
        : event === 'unsubscribed'
          ? 'unsubscribed'
          : `REFUSED (${detail})`
    console.log(`      ${icon} ${name.padEnd(9)} ${text}`)
  }

  // live rules: the recorder is subscribed only while the satellite is above the horizon
  const recorder = subscribeIf<Frame>(cyre, {
    watch: 'sat/telemetry',
    target: 'sat/downlink',
    condition: frame => frame.elevation > 10,
    handler: () => {
      stored++
      return '💾 stored'
    },
    onChange: say('💾', 'recorder')
  })

  // the camera listens only in sunlight with enough battery
  const camera = subscribeIf<Frame>(cyre, {
    watch: 'sat/telemetry',
    target: 'sat/imaging',
    condition: frame => frame.sunlit && frame.battery > 50,
    handler: () => {
      shots++
      return '📷 shot'
    },
    onChange: say('📷', 'camera')
  })

  // a one-shot: first overheat raises the alarm, then the listener is gone
  onceWhen<Frame>(cyre, 'sat/telemetry', frame => frame.tempC > 80, frame => {
    alarms++
    console.log(`      🔥 OVERHEAT ${frame.tempC}°C - alarm raised, listener removes itself`)
  })

  // a bounded window: commissioning checks run for the first five minutes only
  onWhile<Frame>(
    cyre,
    'sat/telemetry',
    frame => frame.t < 5,
    () => {
      windowFrames++
    },
    frame => console.log(`      ⏱  commissioning window closed at t=${frame.t}`)
  )

  for (const frame of FRAMES) {
    if (frame.t === LOCK_AT) {
      console.log('\n   🔒 mission lock: cyre.lock({strict: true}) - the topology is frozen from here')
      cyre.lock({strict: true})
    }

    console.log(
      `\n   t=${pad(frame.t, 2)}  elev ${pad(frame.elevation, 3)}°  bat ${pad(frame.battery, 2)}%  ` +
        `${frame.sunlit ? '☀️ ' : '🌑'}  ${pad(frame.tempC, 2)}°C`
    )

    await cyre.call('sat/telemetry', frame) // every rule evaluates; edges (un)subscribe

    const link = await cyre.call('sat/downlink', {t: frame.t})
    const photo = await cyre.call('sat/imaging', {t: frame.t})
    console.log(
      `      downlink: ${link.ok ? link.payload : '📡 packet lost (no listener)'}   ` +
        `imaging: ${photo.ok ? photo.payload : '— camera idle'}`
    )
  }

  // =========================================================================
  // C. What the pass proved
  // =========================================================================
  section('C. what the pass proved')

  check('packets stored while the link was up', stored, 6)
  check('camera shots (sunlit, battery > 50%)', shots, 11)
  check('overheat alarm fired exactly once (t=4 and t=5 were both hot)', alarms, 1)
  check('commissioning window ran for frames 0-4 only', windowFrames, 5)
  check('rule activations (recorder x2, camera x2)', activations, 4)
  check('re-subscribe refused once the strict lock was on', refusals, 1)
  check('recorder is still inactive (refused, not subscribed)', recorder.isActive(), false)
  check('camera is still active', camera.isActive(), true)

  recorder.dispose()
  camera.dispose()
  await control.shutdown()
  console.log('\n🛰  Pass complete.')
}

// ---------------------------------------------------------------------------
// the toolkit: pure functions over a node (root cyre or any branch)
// ---------------------------------------------------------------------------

type Predicate<T> = (payload: T) => boolean
type Handler<T> = (payload: T) => unknown


/** run `handler` once, the first time `condition` is true, then unsubscribe */
const onceWhen = <T>(
  node: CyrePublic,
  id: string,
  condition: Predicate<T>,
  handler: Handler<T>
): (() => boolean) => {
  const sub = node.on(id, (payload: T) => {
    if (!condition(payload)) return
    sub.unsubscribe?.()
    return handler(payload)
  })
  return () => sub.unsubscribe?.() ?? false
}

/** run `handler` while `condition` holds; the first payload that breaks it ends the subscription */
const onWhile = <T>(
  node: CyrePublic,
  id: string,
  condition: Predicate<T>,
  handler: Handler<T>,
  onExpire?: (payload: T) => void
): (() => boolean) => {
  const sub = node.on(id, (payload: T) => {
    if (condition(payload)) return handler(payload)
    sub.unsubscribe?.()
    onExpire?.(payload)
    return undefined
  })
  return () => sub.unsubscribe?.() ?? false
}

type RuleEvent = 'subscribed' | 'unsubscribed' | 'refused'

interface Rule<T> {
  /** channel whose payloads are evaluated */
  watch: string
  /** channel the handler listens to while the condition holds */
  target: string
  condition: Predicate<T>
  handler: Handler<T>
  onChange?: (event: RuleEvent, detail: string) => void
}

/**
 * A live rule. Evaluated on every `watch` payload, but acts only on the
 * EDGES: false -> true subscribes, true -> false unsubscribes.
 */
const subscribeIf = <T>(node: CyrePublic, rule: Rule<T>) => {
  let current: SubscriptionResponse | undefined
  let refusedSince = false

  const gate = node.on(rule.watch, (payload: T) => {
    const wanted = rule.condition(payload)

    if (wanted && !current) {
      const result = node.on(rule.target, rule.handler)
      if (result.ok) {
        current = result
        refusedSince = false
        rule.onChange?.('subscribed', rule.target)
      } else if (!refusedSince) {
        refusedSince = true // report a refusal once per streak, not on every frame
        rule.onChange?.('refused', result.message)
      }
    } else if (!wanted && current) {
      current.unsubscribe?.()
      current = undefined
      refusedSince = false
      rule.onChange?.('unsubscribed', rule.target)
    }
  })

  return {
    isActive: () => current !== undefined,
    dispose: () => {
      current?.unsubscribe?.()
      current = undefined
      gate.unsubscribe?.()
    }
  }
}

main()
