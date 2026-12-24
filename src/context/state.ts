// src/context/state.ts
// Cyre state management with payload separation

import type {
  BranchStore,
  IO,
  ISubscriber,
  ListenerRecord,
  StateActionMetrics,
  Timer
} from '../types/core'
import type {MetricsState} from './metrics-state'
import {payloadState} from './payload-state'
import type {StateKey} from '../types/core'
import {createStore} from './create-store'
import {sensor} from '../components/sensor'

/*

      C.Y.R.E - S.T.A.T.E
      
      State management with clean separation:
      - IO store: Channel configuration and behavior only
      - Payload state: Separate payload management
      - Clean interfaces and backward compatibility
      - Enhanced state operations

*/

// Create stores with proper typing
const ioStore = createStore<IO>() // Channels
const subscriberStore = createStore<ISubscriber>() // .on subscribers/listeners
const timelineStore = createStore<Timer>() // schedules and queued tasks used by TimeKeeper
//const actionMetrics = createStore<StateActionMetrics>()
export const branchStore = createStore<BranchStore>()

/**
 * IO operations - configuration only, no payload data
 * // channel information store
 */
export const io = Object.freeze({
  /**
   * Set action configuration (no payload)
   */
  set: (action: IO): void => {
    try {
      if (!action?.id) throw new Error('IO state: Channel must have an id')
      const id = action.id

      const channel: IO = {
        ...action,
        _timestamp: Date.now()
      }

      ioStore.set(id, channel)
    } catch (error) {
      sensor.critical(
        `IO state corruption detected: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
      throw error
    }
  },

  /**
   * Get action configuration
   */
  get: (id: StateKey): IO | undefined => ioStore.get(id),

  /**
   * Patch a few fields onto an already-registered channel's config
   * WITHOUT cloning the whole record - added because the hot dispatch
   * path (cyre-dispatch.ts's per-strategy handlers, plus app.ts's
   * throttle/debounce branches) was calling `io.set({...action, ...})`
   * on every single successful call just to bump a handful of numeric
   * counters (_executionTime/_lastExecTime/_executionCount, etc). That
   * spread clones the ENTIRE IO record (which can carry a compiled
   * `_pipeline` array, schema/condition/selector/transform closures, and
   * every protection field) - and set() then spreads it AGAIN internally
   * - twice per call, on the path this project's own comments call
   * "ultra-fast single handler execution". touch() mutates the existing
   * stored object's fields in place instead: no IO record is ever
   * exposed through the public API by reference (cyre.get()/branch.get()
   * both return payload state, not the raw channel config - see
   * claude/cyre-codebase-analysis.md's README-vs-code section), so
   * nothing depends on a channel's config object staying an immutable
   * snapshot between calls. A no-op if the id isn't currently registered
   * (e.g. a stale reference from mid-teardown), matching set()'s existing
   * "channel must have an id" guard in spirit rather than throwing.
   */
  touch: (id: StateKey, patch: Partial<IO>): void => {
    const existing = ioStore.get(id)
    if (!existing) return
    Object.assign(existing, patch, {_timestamp: Date.now()})
  },

  /**
   * Remove action configuration
   */
  forget: (id: StateKey): boolean => {
    // Also remove payload
    payloadState.forget(id) //remove chanel's payload state
    return ioStore.forget(id) // finally forget channel
  },

  /**
   * Clear all action configurations
   *
   * Channel/payload-store cleanup only - deliberately does NOT touch
   * metricsState. It used to call metricsState.reset() directly here as
   * an undocumented side effect, which meant any cyre.clear()/cyre.reset()
   * call mid-session silently wiped _init/_shutdown/config back to
   * defaults (system reported "System not initialized" right after a
   * clear()). Callers that want metricsState reset too (app.ts's
   * clear()/reset()) now do that explicitly at the call site, so the two
   * concerns don't get bundled together again by accident.
   */
  clear: (): void => {
    try {
      //actionMetrics.clear()
      ioStore.clear()

      payloadState.clear() // Clear payload state
    } catch (error) {
      sensor.critical(`System clear failed: ${error}`)
      throw error
    }
  },

  /**
   * Get all action configurations
   */
  getAll: (): IO[] => ioStore.getAll(),

  /**
   * Get action metrics
   */
  getMetrics: (id: StateKey): StateActionMetrics | undefined => {
    const action = ioStore.get(id)
    if (action) {
      const newMetrics: StateActionMetrics = {
        lastExecutionTime: action._lastExecTime || 0,
        executionCount: action._executionCount || 0,
        errors: action.errors || []
      }

      return newMetrics
    }

    return undefined
  }
})

// Listener ids are numbered for the life of the process: neither clear() nor
// shutdown() restarts the count, so a handle kept from before can never
// match a listener registered later.
let listenerCount = 0

const isActive = (listener: ListenerRecord): boolean =>
  !listener.selfSuspended && !listener.controlSuspended

// Suspended branches by node path. Each owner holds its own flag, the same
// rule as for listeners: the branch cannot lift control's suspend.
export type SuspendOwner = 'self' | 'control'

let suspendedNodes: Record<string, Partial<Record<SuspendOwner, true>>> = {}
// timers a branch suspend paused - only these are resumed when it wakes
const heldTimers = new Set<string>()

export const suspension = Object.freeze({
  /** set or lift one owner's suspend on a branch; true if anything changed */
  set: (path: string, owner: SuspendOwner, value: boolean): boolean => {
    const flags = suspendedNodes[path]
    if ((flags?.[owner] === true) === value) return false
    const next = {...flags}
    if (value) next[owner] = true
    else delete next[owner]
    if (next.self || next.control) suspendedNodes[path] = next
    else delete suspendedNodes[path]
    return true
  },
  /** the branch's own flags, not its parents' */
  flags: (path: string): Partial<Record<SuspendOwner, true>> | undefined =>
    suspendedNodes[path],
  /** is this node, or any branch above it, suspended? */
  isNodeSuspended: (path: string): boolean =>
    Object.keys(suspendedNodes).some(
      node => path === node || path.startsWith(`${node}/`)
    ),
  /** does this channel id sit inside a suspended branch? */
  isChannelSuspended: (id: string): boolean => {
    const nodes = Object.keys(suspendedNodes)
    if (nodes.length === 0) return false
    // a registered channel belongs to its path; an id with a listener but
    // no channel yet is placed by its prefix
    const channel = ioStore.get(id)
    const home = channel ? channel.path || '' : id
    return nodes.some(
      node => (channel && home === node) || home.startsWith(`${node}/`)
    )
  },
  /** drop a destroyed branch and everything under it */
  forgetNode: (path: string): void => {
    for (const node of Object.keys(suspendedNodes)) {
      if (node === path || node.startsWith(`${path}/`)) delete suspendedNodes[node]
    }
  },
  hold: (timerId: string): void => {
    heldTimers.add(timerId)
  },
  release: (timerId: string): void => {
    heldTimers.delete(timerId)
  },
  releaseAll: (): void => heldTimers.clear(),
  held: (): string[] => [...heldTimers],
  clear: (): void => {
    suspendedNodes = {}
    heldTimers.clear()
  }
})

/**
 * .on() listeners by channel id. set() derives `handlers` (the active ones)
 * from `listeners` into a NEW array: suspending costs one rebuild, dispatch
 * costs nothing, and a dispatch already running keeps the list it started with.
 */
export const subscribers = {
  set: (subscriber: Pick<ISubscriber, 'id' | 'listeners'>): void => {
    if (!subscriber?.id || !Array.isArray(subscriber.listeners)) {
      throw new Error('Invalid subscriber format')
    }
    const {id, listeners} = subscriber
    subscriberStore.set(id, {
      id,
      listeners,
      // a suspended branch has no active handlers, late registrations too
      handlers: suspension.isChannelSuspended(id)
        ? []
        : listeners.filter(isActive).map(listener => listener.handler)
    })
  },
  nextListenerId: (id: StateKey): string => `${id}#${++listenerCount}`,
  get: (id: StateKey): ISubscriber | undefined => subscriberStore.get(id),
  forget: (id: StateKey): boolean => subscriberStore.forget(id),
  clear: (): void => subscriberStore.clear(),
  getAll: (): ISubscriber[] => subscriberStore.getAll()
}

// scheduled task store
//
// activeTimerCount is kept incrementally. add()/forget() used to rebuild
// `getAll().filter(active)` and push the count through metricsState.update()
// (a full state spread + flag recompute) on EVERY timer add or removal -
// so arming a debounce cost more the more timers were already active
// (measured: 25us per call at 500 timers, 175us at 8,000). The count is now
// one integer adjusted in place; metricsState reads it via
// timeline.activeCount() when it reports (getMetrics / the breathing tick).
let activeTimerCount = 0

const clearTimerHandles = (timer: Timer): void => {
  if (timer.timeoutId) clearTimeout(timer.timeoutId)
  if (timer.recuperationInterval) clearTimeout(timer.recuperationInterval)
}

export const timeline = {
  add: (timer: Timer): void => {
    if (!timer.id) return
    const previous = timelineStore.get(timer.id)
    if (previous?.status === 'active') activeTimerCount--
    if (timer.status === 'active') activeTimerCount++
    timelineStore.set(timer.id, timer)
  },

  get: (id: StateKey): Timer | undefined => timelineStore.get(id),

  forget: (id: StateKey): boolean => {
    const timer = timelineStore.get(id)
    if (!timer) return false
    clearTimerHandles(timer)
    if (timer.status === 'active') activeTimerCount--
    return timelineStore.forget(id)
  },

  clear: (): void => {
    timelineStore.getAll().forEach(clearTimerHandles)
    timelineStore.clear()
    activeTimerCount = 0
  },

  getAll: (): Timer[] => timelineStore.getAll(),

  getActive: (): Timer[] => {
    return timelineStore.getAll().filter(timer => timer.status === 'active')
  },

  /** Number of active timers - O(1), see activeTimerCount above */
  activeCount: (): number => activeTimerCount
}

// Quartz engine state (cyre-timekeeper.ts). Lives here rather than as
// fields on an engine object inside the component, so the engine itself is
// plain functions over context state like the rest of Cyre - and so the
// rest of the app can see it (TimeKeeper.status() reports from here).
export interface QuartzState {
  handle: ReturnType<typeof setTimeout> | ReturnType<typeof setImmediate> | null
  isImmediateMode: boolean
  lastScheduledDelay: number
  isRunning: boolean
  lastTickTime: number
  // Date.now() instant the currently scheduled tick is due - lets keep()
  // skip a wake-up when the engine will already tick before the new timer
  nextWakeAt: number
  // Wall-clock/monotonic pair from the previous tick - clock-jump detection
  lastWallTime: number
  lastMonoTime: number
  // Source of Timer._token - identifies ONE keep() of a timer id, so the
  // engine can tell "the timer I executed" from "a newer timer that was
  // kept under the same id while my callback was still running"
  tokenSequence: number
  // Timers currently mid-execution - prevents an overlapping tick from
  // re-entering a timer whose async callback hasn't settled yet
  dispatching: Set<string>
  metrics: {
    totalTicks: number
    missedTicks: number
    driftCompensations: number
    executionErrors: number
    clockJumps: number
  }
}

export const quartzState: QuartzState = {
  handle: null,
  isImmediateMode: false,
  lastScheduledDelay: 0,
  isRunning: false,
  lastTickTime: 0,
  nextWakeAt: 0,
  lastWallTime: 0,
  lastMonoTime: 0,
  tokenSequence: 0,
  dispatching: new Set<string>(),
  metrics: {
    totalTicks: 0,
    missedTicks: 0,
    driftCompensations: 0,
    executionErrors: 0,
    clockJumps: 0
  }
}

// Call-rate tracking - a bare incrementing counter, not a full
// metricsState.update() call. Cyre's fast path is the hot path this whole
// library is built around ("agility and responsiveness is it's main
// feature" - see the project's own notes) - doing a full state-store write
// with flag recomputation on every single cyre.call() would undercut
// exactly the thing breathing is supposed to protect. app.ts's call()
// increments this once per invocation (including blocked/rejected calls -
// it's meant to measure how hard the system is being hit, not just
// successes); context/metrics-state.ts's updateBreathingFromMetrics()
// (the breathing tick, once per second) is the only thing that ever reads
// and resets it, folding the result into metricsState.performance.
// callsPerSecond. This used to sit permanently at 0 - nothing in the
// codebase ever wrote to it - which meant call-rate stress could never
// contribute to the breathing system's combined stress score.
let callCount = 0

export const callTracker = Object.freeze({
  increment: (): void => {
    callCount++
  },
  sampleAndReset: (): number => {
    const count = callCount
    callCount = 0
    return count
  }
})

// Per-process monotonic sequence for dispatch correlation ids (was a
// module-local counter inside cyre-dispatch.ts)
let dispatchSequence = 0

export const dispatchCounter = Object.freeze({
  next: (): number => dispatchSequence++
})

// Export readonly stores
export const stores = Object.freeze({
  io: ioStore,
  subscribers: subscriberStore,
  timeline: timelineStore,
  //quantum: metricsState,
  branch: branchStore
})

// Export types
export type {MetricsState as QuantumState, StateKey}
