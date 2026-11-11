// src/components/cyre-timekeeper.ts
// Timer system with centralized timeline and quartz engine

import type {Timer, TimerDuration, TimerRepeat} from '../types/timer'
import {TIMING} from '../config/cyre-config'
import {sensor} from '../components/sensor'
import {timeline, quartzState} from '../context/state'
import {metricsState} from '../context/metrics-state'

/*
      C.Y.R.E. - T.I.M.E.K.E.E.P.E.R.

      Rock-solid timer system, built for Node servers:
      - Centralized timeline as single source of truth
      - Quartz engine: sleeps until the nearest due timer, tight-loop
        polling only in the final ~1ms before one is due - efficient by default
      - Drift compensation for accuracy
      - Interval + precision grouping for fast lookups
      - Bounded sleep windows so very large intervals just take a few
        extra wake-ups instead of overflowing setTimeout or busy-polling
      - Stress-aware: system load stretches both timer intervals and the
        engine's own polling cadence (via metricsState)
      - Hibernation is decided by metricsState - quartz only obeys the flag
      - High precision below HIGH_PRECISION_THRESHOLD ms, standard above
      - Recompute-aware: a timer can carry a recompute(from) function
        (see Timer['recompute'] in types/timer.ts) so calendar-based
        recurrence (cron/time-of-day, owned by cyre-calendar.ts and used by
        cyre-schedule.ts/orchestration-engine.ts) reschedules by asking for
        the next absolute occurrence instead of doing interval math - this
        is what makes both the normal post-execution reschedule AND
        TimeKeeper.resume() (after a pause) correctly recalculate a
        calendar timer's next fire time, in one place, rather than each
        caller hand-rolling its own re-arm logic on top of TimeKeeper.

      Used by: orchestration, scheduler, repeat, delay, debounce, interval
*/

// Environment detection - Node server focus
const TimerEnvironment = {
  hasHrTime:
    typeof process !== 'undefined' && typeof process.hrtime === 'function',
  hasPerformance:
    typeof performance !== 'undefined' && typeof performance.now === 'function',
  isNode: typeof process !== 'undefined' && !!process.versions?.node,
  isTest: typeof process !== 'undefined' && process.env.NODE_ENV === 'test',
  // setImmediate/clearImmediate are Node-only globals - browsers have
  // neither, and calling them unguarded threw "setImmediate is not
  // defined" the moment the quartz engine's tight-loop mode (delay <= 0,
  // used for sub-ms-accuracy fast-recurring timers, and by wake()) ran in
  // a browser. scheduleImmediate()/clearImmediateHandle() below fall back
  // to setTimeout(fn, 0)/clearTimeout, which the whole rest of this file
  // already treats as the "not tight-loop" path - so the fallback costs a
  // macrotask-queue hop (a few ms of jitter under real browser load)
  // rather than true sub-ms precision, but it runs instead of crashing.
  hasSetImmediate: typeof setImmediate === 'function'
}

const scheduleImmediate: (fn: () => void) => NodeJS.Immediate | NodeJS.Timeout =
  TimerEnvironment.hasSetImmediate
    ? fn => setImmediate(fn)
    : fn => setTimeout(fn, 0)

const clearImmediateHandle = (handle: NodeJS.Immediate | NodeJS.Timeout): void => {
  if (TimerEnvironment.hasSetImmediate) clearImmediate(handle as NodeJS.Immediate)
  else clearTimeout(handle as NodeJS.Timeout)
}

// High precision time measurement
const now = (): number => {
  if (TimerEnvironment.hasPerformance) {
    return performance.now()
  }
  if (TimerEnvironment.hasHrTime) {
    const [seconds, nanoseconds] = process.hrtime()
    return seconds * 1000 + nanoseconds / 1000000
  }
  return Date.now()
}

// Timeline interface to avoid circular dependency
interface TimelineInterface {
  add: (timer: Timer) => void
  get: (id: string) => Timer | undefined
  forget: (id: string) => boolean
  clear: () => void
  getAll: () => Timer[]
  getActive: () => Timer[]
  activeCount: () => number
}

// Metrics interface to avoid circular dependency
interface MetricsInterface {
  get: () => {
    hibernating: boolean
    stress?: {combined: number}
    breathing: {currentRate: number}
    config?: {timing: {recuperation: number}}
  }
  update: (update: any) => void
}

const getTimeline = (): TimelineInterface => {
  return timeline
}

const getMetricsState = (): MetricsInterface => {
  return metricsState
}

// Timer state management with immutability
const createTimerState = (timer: Timer, updates: Partial<Timer>): Timer => ({
  ...timer,
  ...updates,
  metrics: timer.metrics
    ? {
        ...timer.metrics,
        ...updates.metrics
      }
    : timer.metrics
})

// Duration conversion utility
const convertDurationToMs = (duration: TimerDuration): number => {
  return (
    (duration.days ?? 0) * 24 * 60 * 60 * 1000 +
    (duration.hours ?? 0) * 60 * 60 * 1000 +
    (duration.minutes ?? 0) * 60 * 1000 +
    (duration.seconds ?? 0) * 1000 +
    (duration.milliseconds ?? 0)
  )
}

// Below this, a timer is treated as fast-recurring and gets tight-loop polling
const HIGH_PRECISION_THRESHOLD = 1016 // ms

// Poll bounds for the adaptive sleep - keeps the engine efficient (never
// busy-polls) while guaranteeing very large intervals never overflow
// setTimeout and are still checked on a bounded cadence
const QUARTZ_MIN_POLL = 10 // ms

// A timer due within this many ms gets an immediate (setImmediate) re-check
// instead of a setTimeout sleep - the only case where tight-loop polling is
// still worth its cost (see scheduleNextTick below)
const QUARTZ_IMMEDIATE_WINDOW = 1 // ms

// Was a module-load-time constant (TIMING.RECUPERATION), captured once
// before cyre.init(userConfig) could ever run. Now a live read off
// metricsState so a user-supplied timing.recuperation override (applied
// during init()) actually takes effect - falls back to the TIMING default
// if metricsState hasn't been initialized yet (e.g. very first tick).
const quartzMaxPoll = (): number =>
  getMetricsState().get().config?.timing.recuperation ?? TIMING.RECUPERATION

// Precision tier calculation
const getPrecisionTier = (interval: number): 'high' | 'standard' =>
  interval < HIGH_PRECISION_THRESHOLD ? 'high' : 'standard'

// Drift compensation calculation
const calculateDriftCompensation = (
  scheduledTime: number,
  actualTime: number,
  baseInterval: number
): number => {
  const drift = actualTime - scheduledTime

  // Only compensate if drift is significant (>5% of interval)
  if (Math.abs(drift) > baseInterval * 0.05) {
    return Math.max(1, baseInterval - drift)
  }

  return baseInterval
}

// A wall clock that moves BACKWARDS by more than this between two ticks
// (NTP step, manual change, VM restore) is treated as a clock jump - see
// compensateClockJump() below
const CLOCK_JUMP_THRESHOLD = 5000 // ms

// Quartz Engine - centralized execution coordinator.
// Plain functions over quartzState (context/state.ts) - no engine object,
// no `this`, no module-local maps.
const q = quartzState

const clearQuartzHandle = (): void => {
  if (!q.handle) return
  if (q.isImmediateMode) {
    clearImmediateHandle(q.handle as NodeJS.Immediate | NodeJS.Timeout)
  } else {
    clearTimeout(q.handle as NodeJS.Timeout)
  }
  q.handle = null
}

const startQuartz = (): void => {
  if (q.isRunning) return

  q.isRunning = true
  q.lastTickTime = now()
  q.lastWallTime = 0
  q.lastMonoTime = 0
  scheduleTick(0)
}

const stopQuartz = (): void => {
  q.isRunning = false
  clearQuartzHandle()

  q.executionGroups.clear()
  q.precisionGroups.clear()
  q.dispatching.clear()

  sensor.info('quartz', 'Quartz engine stopped')
}

// Schedules the next tick. delay <= 0 uses setImmediate (needed for sub-ms
// accuracy on a timer that is due right now); anything else sleeps via
// setTimeout so the engine isn't spinning for no reason. Always replaces
// whatever was scheduled before - there is exactly ONE pending tick at any
// time, never two chains ticking side by side.
const scheduleTick = (delay: number): void => {
  if (!q.isRunning) return

  clearQuartzHandle()
  q.lastScheduledDelay = delay

  if (delay <= 0) {
    q.isImmediateMode = true
    q.nextWakeAt = Date.now()
    q.handle = scheduleImmediate(tick)
  } else {
    q.isImmediateMode = false
    q.nextWakeAt = Date.now() + delay
    q.handle = setTimeout(tick, delay)
  }
}

// Cancels whatever's currently scheduled and rechecks promptly.
const wake = (): void => {
  if (!q.isRunning) return
  scheduleTick(0)
}

// Wake only if the engine would otherwise sleep past `dueTime`. Called
// whenever a timer settles (added, resumed, or finished executing) so it
// never sits stuck behind a long idle sleep that was scheduled before it.
//
// This used to be an unconditional wake(): every keep() and every finished
// timer forced an immediate full tick (a scan of all active timers), so
// arming N timers or having N timers fire together cost O(N^2). Now a
// timer that is due AFTER the already-scheduled tick costs nothing here -
// that tick will see it.
const wakeFor = (dueTime: number): void => {
  if (!q.isRunning) return

  if (q.handle) {
    // A tick is already imminent
    if (q.isImmediateMode) return
    // The scheduled tick is still ahead of us and comes before this timer
    if (Date.now() < q.nextWakeAt && q.nextWakeAt <= dueTime) return
  }

  scheduleTick(0)
}

// Relative timers (interval/delay/debounce/buffer) are stored as absolute
// Date.now() instants, so a wall clock stepped BACKWARDS pushes every one
// of them that far into the future - an interval that should fire in 1s
// suddenly waits an hour. Compare wall-clock progress against the
// monotonic clock between ticks; on a backward step, shift relative timers
// by the same amount. Calendar timers (recompute) are absolute by design
// and are left alone. Forward jumps are not compensated: timers simply
// fire on the next tick, which is the same thing that happens after the
// machine wakes from sleep. Skipped under NODE_ENV=test, where fake timers
// may advance Date and performance.now() independently.
const compensateClockJump = (wallTime: number, monoTime: number): void => {
  const previousWall = q.lastWallTime
  const previousMono = q.lastMonoTime
  q.lastWallTime = wallTime
  q.lastMonoTime = monoTime

  if (previousWall === 0 || TimerEnvironment.isTest) return

  const jump = wallTime - previousWall - (monoTime - previousMono)
  if (jump > -CLOCK_JUMP_THRESHOLD) return

  q.metrics.clockJumps++
  sensor.warn(
    `System clock moved back ${Math.round(-jump)}ms - shifting relative timers`
  )

  const timeline = getTimeline()
  for (const timer of timeline.getAll()) {
    if (timer.recompute) continue
    timeline.add(
      createTimerState(timer, {
        nextExecutionTime: timer.nextExecutionTime + jump
      })
    )
  }
}

const tick = (): void => {
  if (!q.isRunning) return

  // This tick's handle has fired - nothing is pending until we reschedule
  q.handle = null

  const tickStart = now()
  const currentTime = Date.now()
  const systemState = getMetricsState().get()

  q.metrics.totalTicks++

  // Track tick timing against what we actually asked for, not a fixed
  // constant - the poll cadence is intentionally variable now
  if (q.lastTickTime > 0) {
    const actualGap = tickStart - q.lastTickTime
    if (actualGap > q.lastScheduledDelay + QUARTZ_MIN_POLL * 2) {
      q.metrics.missedTicks++
    }
  }
  q.lastTickTime = tickStart

  // Hibernation is a system-level decision made by metricsState - quartz
  // just obeys the flag rather than deciding shutdown itself
  if (systemState.hibernating) {
    scheduleTick(quartzMaxPoll())
    return
  }

  compensateClockJump(currentTime, tickStart)

  const activeTimers = getTimeline().getActive()

  // Group by precision tier for optimal execution order
  const highPrecision: Timer[] = []
  const standardPrecision: Timer[] = []
  let earliestNextExecution = Infinity

  for (const timer of activeTimers) {
    // Already executing (slow async callback) - don't re-enter it
    if (q.dispatching.has(timer.id)) continue

    if (currentTime >= timer.nextExecutionTime) {
      const tier = getPrecisionTier(timer.duration)
      if (tier === 'high') {
        highPrecision.push(timer)
      } else {
        standardPrecision.push(timer)
      }
    } else if (timer.nextExecutionTime < earliestNextExecution) {
      earliestNextExecution = timer.nextExecutionTime
    }
  }

  // Sleep first, execute second: anything a callback arms synchronously
  // below (or a timer that reschedules itself) goes through wakeFor(),
  // which compares against the sleep scheduled here
  scheduleNextTick(systemState, earliestNextExecution)

  // Execute high precision first
  for (const timer of highPrecision) {
    executeTimer(timer, currentTime)
  }

  // Then standard precision
  for (const timer of standardPrecision) {
    executeTimer(timer, currentTime)
  }
}

// Decides how soon to check again: sleep until the nearest due timer
// (bounded by quartzMaxPoll() so it stays responsive to newly added
// work), and only re-check immediately when that timer is due within
// QUARTZ_IMMEDIATE_WINDOW ms - setTimeout can't resolve below ~1ms, and
// scheduleNext()'s drift compensation absorbs the remaining jitter.
//
// FIX (v4.7.2): this used to drop into a permanent setImmediate tight
// loop whenever ANY timer under HIGH_PRECISION_THRESHOLD (1016ms) was
// active - and init()'s own 1000ms 'system-breathing' timer always is,
// so an idle Cyre with zero channels burned ~1/3 of a CPU core forever
// (and every sub-second debounce window did the same). That spin also
// fed straight back into the breathing system's own CPU stress reading.
const scheduleNextTick = (
  systemState: ReturnType<MetricsInterface['get']>,
  earliestNextExecution: number
): void => {
  if (earliestNextExecution === Infinity) {
    // Nothing scheduled - poll less often the more stressed the system is
    const idleStressFactor = 1 + (systemState.stress?.combined || 0)
    scheduleTick(quartzMaxPoll() * idleStressFactor)
    return
  }

  const rawDelay = earliestNextExecution - Date.now()

  if (rawDelay <= QUARTZ_IMMEDIATE_WINDOW) {
    scheduleTick(0)
    return
  }

  scheduleTick(Math.min(rawDelay, quartzMaxPoll()))
}

// The timer as it is in the timeline RIGHT NOW, if it is still the same
// keep() we started executing. undefined means that during the (async)
// callback the timer was forgotten, or a new timer was kept under the same
// id - either way the engine must not touch the timeline for it.
//
// FIX (v4.8.3): executeTimer used to write its pre-callback snapshot back
// (timeline.add) and then, when the repeat count ran out, forget the id.
// A debounced call that landed while the previous window's handler was
// still running re-armed `debounce-<id>` - and that new timer was
// overwritten and deleted when the old callback returned, so the new
// payload never executed. The same write-back resurrected a timer that
// its own callback had just forgotten (cyre.forget(id) inside an interval
// handler left the interval running forever) and undid a pause().
const stillCurrent = (timer: Timer): Timer | undefined => {
  const current = getTimeline().get(timer.id)
  return current && current._token === timer._token ? current : undefined
}

const executeTimer = async (
  timer: Timer,
  currentTime: number
): Promise<void> => {
  q.dispatching.add(timer.id)
  const executionStart = now()

  try {
    // Calculate drift
    const drift = currentTime - timer.nextExecutionTime

    // Execute callback
    await Promise.resolve(timer.callback())

    const executionDuration = now() - executionStart

    const current = stillCurrent(timer)
    if (!current) return

    // Update timer state immutably - based on `current`, not the
    // pre-callback snapshot, so a pause() made during the callback sticks
    const updatedTimer = createTimerState(current, {
      executionCount: current.executionCount + 1,
      lastExecutionTime: currentTime,
      hasExecutedOnce: true,
      delay: undefined, // Clear delay after first execution
      repeat:
        typeof current.repeat === 'number' && current.repeat > 0
          ? current.repeat - 1
          : current.repeat
    })

    // Update metrics
    if (updatedTimer.metrics) {
      updatedTimer.metrics.totalExecutions++
      updatedTimer.metrics.successfulExecutions++
      updatedTimer.metrics.lastExecutionTime = executionDuration
      updatedTimer.metrics.averageExecutionTime =
        (updatedTimer.metrics.averageExecutionTime *
          (updatedTimer.metrics.totalExecutions - 1) +
          executionDuration) /
        updatedTimer.metrics.totalExecutions

      if (executionDuration > updatedTimer.metrics.longestExecutionTime) {
        updatedTimer.metrics.longestExecutionTime = executionDuration
      }
      if (executionDuration < updatedTimer.metrics.shortestExecutionTime) {
        updatedTimer.metrics.shortestExecutionTime = executionDuration
      }
    }

    // Save updated state
    getTimeline().add(updatedTimer)

    if (!shouldContinue(updatedTimer)) {
      // Timer completed
      removeFromGroups(updatedTimer)
      getTimeline().forget(updatedTimer.id)
    } else if (updatedTimer.status === 'active') {
      // Paused during its own callback: resume() reschedules it later
      scheduleNext(updatedTimer, currentTime, drift)
    }
  } catch (error) {
    q.metrics.executionErrors++

    // TimeKeeper isn't the error handler - it reports and moves on.
    // metricsState's existing stress adaptation is what actually slows
    // a struggling timer down; no separate backoff logic lives here.
    sensor.error(timer.id, String(error), 'timer-execution')

    const current = stillCurrent(timer)
    if (!current) return

    // Immutable update, mirroring the success path. A failed run still
    // uses up one of a counted timer's repeats - otherwise a one-shot
    // timer (debounce, delay, buffer) whose callback throws would retry
    // on its interval forever.
    const updatedTimer = createTimerState(current, {
      repeat:
        typeof current.repeat === 'number' && current.repeat > 0
          ? current.repeat - 1
          : current.repeat
    })
    if (updatedTimer.metrics) {
      updatedTimer.metrics.failedExecutions++
    }

    getTimeline().add(updatedTimer)

    // Continue with repeat logic even on error
    if (!shouldContinue(updatedTimer)) {
      removeFromGroups(updatedTimer)
      getTimeline().forget(updatedTimer.id)
    } else if (updatedTimer.status === 'active') {
      scheduleNext(updatedTimer, currentTime, 0)
    }
  } finally {
    q.dispatching.delete(timer.id)
    // Whatever now sits under this id (the rescheduled timer, or a newer
    // one kept during the callback, which ticks skipped while this id was
    // dispatching) must not be left waiting behind a sleep that was
    // computed before it existed
    const next = getTimeline().get(timer.id)
    if (next && next.status === 'active') {
      wakeFor(next.nextExecutionTime)
    }
  }
}

const shouldContinue = (timer: Timer): boolean => {
  return (
    timer.repeat === true ||
    timer.repeat === Infinity ||
    (typeof timer.repeat === 'number' && timer.repeat > 0)
  )
}

const scheduleNext = (
  timer: Timer,
  currentTime: number,
  previousDrift: number
): void => {
  // Recompute-based rescheduling - calendar/cron triggers (see
  // Timer['recompute'] in types/timer.ts). This is an absolute
  // wall-clock instant computed fresh from `currentTime`, not a relative
  // interval, so none of the drift-compensation/stress-stretching logic
  // below applies - that machinery exists to correct or adapt a
  // RELATIVE interval, and recompute() already accounts for however
  // much time has actually passed (including a pause/resume gap, since
  // TimeKeeper.resume() also funnels through this same function).
  if (timer.recompute) {
    const nextExecutionTime = timer.recompute(currentTime)

    if (nextExecutionTime === undefined) {
      // No future occurrence (a one-off calendar date already fired, or
      // a cron search exhausted its lookahead window) - stop exactly
      // like a timer whose repeat count hit zero would.
      removeFromGroups(timer)
      getTimeline().forget(timer.id)
      return
    }

    const updatedTimer = createTimerState(timer, {
      nextExecutionTime,
      duration: Math.max(1, nextExecutionTime - currentTime),
      isInRecuperation: nextExecutionTime - currentTime > quartzMaxPoll()
    })

    addToGroups(updatedTimer)
    getTimeline().add(updatedTimer)
    return
  }

  const systemState = getMetricsState().get()
  const stressFactor = 1 + (systemState.stress?.combined || 0) * 0.1

  // Determine base interval
  let baseInterval: number
  if (!timer.hasExecutedOnce && timer.delay !== undefined) {
    baseInterval = timer.delay
  } else {
    baseInterval = timer.interval || timer.originalDuration
  }

  // Apply drift compensation for precision
  if (
    Math.abs(previousDrift) > 5 &&
    getPrecisionTier(baseInterval) === 'high'
  ) {
    baseInterval = calculateDriftCompensation(
      timer.nextExecutionTime,
      currentTime,
      baseInterval
    )
    q.metrics.driftCompensations++
  }

  // Apply stress adaptation
  const adaptedInterval = Math.max(1, Math.floor(baseInterval * stressFactor))
  const nextExecutionTime = currentTime + adaptedInterval

  // Update timer state - isInRecuperation is purely informational here:
  // the engine's own bounded polling (quartzMaxPoll()) is what actually
  // keeps very large intervals safe, regardless of this flag
  const updatedTimer = createTimerState(timer, {
    nextExecutionTime,
    duration: adaptedInterval,
    isInRecuperation: adaptedInterval > quartzMaxPoll()
  })

  // Update groups
  addToGroups(updatedTimer)

  // Save to timeline
  getTimeline().add(updatedTimer)

  // sensor.debug(updatedTimer.id, 'Next execution scheduled')
}

const addToGroups = (timer: Timer): void => {
  // Clear any stale membership first (e.g. tier changed after a stress
  // reschedule) so a timer never lingers in the wrong bucket
  removeFromGroups(timer)

  // Add to interval group
  const groupKey = Math.round(timer.duration / 10) * 10
  if (!q.executionGroups.has(groupKey)) {
    q.executionGroups.set(groupKey, new Set())
  }
  q.executionGroups.get(groupKey)!.add(timer.id)

  // Add to precision group
  const tier = getPrecisionTier(timer.duration)
  if (!q.precisionGroups.has(tier)) {
    q.precisionGroups.set(tier, new Set())
  }
  q.precisionGroups.get(tier)!.add(timer.id)
}

const removeFromGroups = (timer: Timer): void => {
  // Remove from interval groups - and drop a group once it is empty, so a
  // long-running server with many distinct durations doesn't accumulate
  // empty Sets forever
  for (const [key, group] of q.executionGroups) {
    if (group.delete(timer.id) && group.size === 0) {
      q.executionGroups.delete(key)
    }
  }

  // Remove from precision groups
  for (const [, group] of q.precisionGroups) {
    group.delete(timer.id)
  }
}

// System-owned timers (the breathing loop) - a global pause() leaves these
// running: pausing 'system-breathing' froze stress/recuperation at whatever
// value they had, so a system paused while recuperating kept rejecting
// every non-critical call until resume().
const isSystemTimer = (id: string): boolean => id.startsWith('system-')

// Timer creation
const createTimer = (
  id: string,
  interval: number,
  callback: () => void | Promise<void>,
  repeat?: TimerRepeat,
  delay?: number,
  recompute?: (from: number) => number | undefined
): Timer => {
  const currentTime = Date.now()
  const systemState = getMetricsState().get()
  const stressFactor = 1 + (systemState.stress?.combined || 0) * 0.1

  const initialDuration = delay !== undefined ? delay : interval
  const adaptedDuration = Math.max(
    1,
    Math.floor(initialDuration * stressFactor)
  )

  const timer: Timer = {
    id,
    startTime: currentTime,
    duration: adaptedDuration,
    originalDuration: interval,
    callback,
    repeat,
    executionCount: 0,
    lastExecutionTime: 0,
    nextExecutionTime: currentTime + adaptedDuration,
    isInRecuperation: adaptedDuration > quartzMaxPoll(),
    status: 'active',
    isActive: true,
    delay,
    interval,
    hasExecutedOnce: false,
    recompute,
    _token: ++q.tokenSequence
  }

  return timer
}

// Result type for functional error handling
export type Result<T, E = Error> =
  | {ok: 'ok'; value: T}
  | {ok: 'error'; error: E}

// Main TimeKeeper API
export const TimeKeeper = {
  keep: (
    interval: number | TimerDuration,
    callback: () => Promise<any>,
    repeat?: TimerRepeat,
    id: string = `timer-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 9)}`,
    delay?: number,
    // Calendar-based recurrence hook - see Timer['recompute'] in
    // types/timer.ts. When set, every reschedule (both the normal
    // post-execution path and a resume() after pause()) calls
    // recompute(currentTime) for the next absolute fire time instead of
    // adding a fixed interval.
    recompute?: (from: number) => number | undefined
  ): Result<Timer, Error> => {
    try {
      // Validate inputs
      const intervalMs =
        typeof interval === 'number' ? interval : convertDurationToMs(interval)

      if (interval !== undefined && intervalMs < 0) {
        throw new Error('Interval cannot be negative')
      }
      if (delay !== undefined && delay < 0) {
        throw new Error('Delay cannot be negative')
      }
      if (typeof callback !== 'function') {
        throw new Error('Callback must be a function')
      }

      const timeline = getTimeline()

      // Remove existing timer with same ID
      const existing = timeline.get(id)
      if (existing) {
        removeFromGroups(existing)
        timeline.forget(id)
      }

      // Create new timer
      const timer = createTimer(
        id,
        intervalMs,
        callback,
        repeat,
        delay,
        recompute
      )

      // Add to timeline
      timeline.add(timer)

      // Add to execution groups
      addToGroups(timer)

      // Start quartz if not running, otherwise make sure this timer isn't
      // stuck behind a sleep that was scheduled before it existed
      if (!q.isRunning) {
        startQuartz()
      } else {
        wakeFor(timer.nextExecutionTime)
      }

      return {ok: 'ok', value: timer}
    } catch (error) {
      sensor.error(id, String(error), 'TimeKeeper/Keep')
      return {
        ok: 'error',
        error: error instanceof Error ? error : new Error(String(error))
      }
    }
  },

  wait: (
    duration: number,
    id: string = `wait-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
  ): Promise<void> => {
    if (duration <= 0) {
      return Promise.resolve()
    }

    return new Promise((resolve, reject) => {
      const result = TimeKeeper.keep(
        duration,
        async () => {
          TimeKeeper.forget(id)
          resolve()
          return undefined // ✅ Explicit return for consistency
        },
        1,
        id
      )

      if (result.ok === 'error') {
        reject(result.error)
      }
    })
  },

  forget: (id: string): void => {
    const timeline = getTimeline()
    const timer = timeline.get(id)

    if (timer) {
      removeFromGroups(timer)
      timeline.forget(id)
    }
  },

  pause: (id?: string): void => {
    const timeline = getTimeline()

    if (id) {
      const timer = timeline.get(id)
      if (timer) {
        const updated = createTimerState(timer, {
          status: 'paused',
          isActive: false
        })
        timeline.add(updated)
        removeFromGroups(updated)
        sensor.debug(id, 'Timer paused')
      }
    } else {
      // Pause all - except system timers, see isSystemTimer()
      timeline.getAll().forEach(timer => {
        if (isSystemTimer(timer.id)) return
        const updated = createTimerState(timer, {
          status: 'paused',
          isActive: false
        })
        timeline.add(updated)
        removeFromGroups(updated)
      })
      sensor.debug('system', 'All timers paused')
    }
  },

  resume: (id?: string): void => {
    const timeline = getTimeline()
    const systemState = getMetricsState().get()

    if (systemState.hibernating) {
      sensor.warn('Cannot resume timers while hibernating')
      return
    }

    if (id) {
      const timer = timeline.get(id)
      if (timer && timer.status === 'paused') {
        const updated = createTimerState(timer, {
          status: 'active',
          isActive: true
        })
        timeline.add(updated)
        // scheduleNext() itself checks updated.recompute - a calendar
        // timer paused, say, three days ago correctly recalculates its
        // next occurrence from Date.now() here rather than resuming on
        // whatever interval it happened to be armed with pre-pause.
        scheduleNext(updated, Date.now(), 0)

        if (!q.isRunning) {
          startQuartz()
        } else {
          wake()
        }

        sensor.debug(id, 'Timer resumed')
      }
    } else {
      // Resume all
      const timers = timeline.getAll()
      timers.forEach(timer => {
        if (timer.status === 'paused') {
          const updated = createTimerState(timer, {
            status: 'active',
            isActive: true
          })
          timeline.add(updated)
          scheduleNext(updated, Date.now(), 0)
        }
      })

      if (!q.isRunning && timeline.activeCount() > 0) {
        startQuartz()
      } else if (q.isRunning) {
        wake()
      }

      sensor.debug('system', 'All timers resumed')
    }
  },

  hibernate: (): void => {
    sensor.debug('TimeKeeper entering hibernation')

    // Stop quartz first
    stopQuartz()

    // Clear timeline
    getTimeline().clear()

    // Update metrics state
    getMetricsState().update({hibernating: true})

    sensor.info('system', 'TimeKeeper hibernated')
  },

  reset: (): void => {
    // Stop quartz
    stopQuartz()

    // Clear timeline
    getTimeline().clear()

    // Reset hibernation state
    getMetricsState().update({hibernating: false})

    // Reset quartz metrics
    q.metrics = {
      totalTicks: 0,
      missedTicks: 0,
      driftCompensations: 0,
      executionErrors: 0,
      clockJumps: 0
    }

    sensor.info('system', 'TimeKeeper reset complete')
  },

  status: () => {
    const timeline = getTimeline()
    const timers = timeline.getAll()
    const activeTimers = timeline.getActive()
    const systemState = getMetricsState().get()

    return {
      activeFormations: timeline.activeCount(),
      totalFormations: timers.length,
      inRecuperation: timers.some(t => t.isInRecuperation),
      hibernating: systemState.hibernating,
      quartzRunning: q.isRunning,
      executionGroups: q.executionGroups.size,
      formations: timers,
      environment: TimerEnvironment,
      quartzMetrics: q.metrics,

      // Group statistics
      groupStats: Array.from(q.executionGroups.entries()).map(
        ([interval, ids]) => ({
          interval,
          timerCount: ids.size,
          timerIds: Array.from(ids)
        })
      ),

      // Precision tier breakdown
      precisionTiers: {
        high: q.precisionGroups.get('high')?.size || 0,
        standard: q.precisionGroups.get('standard')?.size || 0
      }
    }
  }
}

export default TimeKeeper
