// src/app.ts - Updated with intelligent system orchestration

import type {
  IO,
  ActionPayload,
  CyreResponse,
  EventHandler,
  ListenerOptions,
  SubscriptionResponse
} from './types/core'
import type {CyreUserConfig} from './types/system'
import {MSG} from './config/cyre-config'
import {subscribe} from './components/cyre-on'
import TimeKeeper from './components/cyre-timekeeper'
import {
  io,
  subscribers,
  timeline,
  callTracker,
  stores,
  suspension
} from './context/state'
import {holdSuspendedTimers} from './components/cyre-suspend'
import {metricsState, updateBreathingFromMetrics} from './context/metrics-state'
import {sensor} from './components/sensor'
import {bufferState} from './context/buffer-state'
import {pendingState} from './context/pending-state'
import {CyreChannel, updateChannelConfig} from './components/cyre-channel'
import {processCall} from './components/cyre-call'
import {pathEngine} from './schema/path-engine'

import payloadState from './context/payload-state'
import type {ChannelPayload} from './context/payload-state'

// Import advanced systems

import {registerCallChained, useDispatch} from './components/cyre-dispatch'
import {controlState} from './context/control-state'
import {operatorState} from './context/operator-state'

/*
    Neural Line
    Reactive event manager
    C.Y.R.E ~/`SAYER`/
    Q0.0U0.0A0.0N0.0T0.0U0.0M0 - I0.0N0.0C0.0E0.0P0.0T0.0I0.0O0.0N0.0S0
    Version 5.2.1 2026 - owned instance, control plane, pipe operators

    Intelligent system processes:
    - Adaptive breathing with stress-responsive adjustments
    - Smart memory cleanup with performance impact analysis
    - Proactive performance monitoring with actionable insights
    - Automated state persistence with conflict resolution
    - Comprehensive health checks with self-healing
    - Dynamic load balancing and adaptive optimization

        example use:
        cyre.action({id: 'taxi', payload: 44085648634})
        cyre.on('taxi', number => {
            console.log('Calling taxi @', number)
        })
        cyre.call('taxi')



        Path System Features:
        - Hierarchical channel organization: 'app/users/profile/settings'
        - Pattern-based operations: 'building/* /temperature'
        - Foreign key indexing for O(1) performance
        - Clean plugin architecture with private internals
        - Backward compatibility with existing flat IDs

        example use:
        cyre.action({id: 'user-profile', payload: userData})
        cyre.on('user-profile', handler)
        cyre.call('user-profile', newData)

        // path-based
        cyre.action({id: 'user-profile', path: 'app/users/profile', payload: userData})

    Flow: call() → processCall() → applyPipeline() → dispatch() → cyreExecute() → .on() → [IntraLink → call()]


    Cyre's first law: A robot can not injure a human being or allow a human being to be harmed by not helping.



    CYRE v4.7.0 BREAKING CHANGE - debounce/buffer now settle for real:
    cyre.call() on a debounced or buffered channel used to return an
    immediate {ok: true, payload: <echo of your request>, message:
    "...scheduled..."} ack BEFORE the real handler ever ran - the actual
    execution happened later inside a TimeKeeper callback whose result
    nothing could reach. Any caller (HTTP handler, awaiting code, anything)
    that used that return value got stale/empty data while believing it
    had a real answer (see claude/server/cyre-client.ts for exactly this
    surfacing as an empty 200 response). cyre.call() on a debounced/
    buffered channel now returns a promise that resolves with the REAL
    processCall() result once that window's deferred execution actually
    runs - every caller who called into the same window shares and
    resolves off the same promise. This means await cyre.call(...) on
    such a channel now genuinely waits up to the full debounce/buffer
    window before resolving, instead of returning near-instantly - if you
    were relying on the old fire-and-forget timing, that has changed.
    See src/context/pending-state.ts for the settle mechanism itself.

    CYRE v4.7.1 FIX - throttle now closes a concurrent-burst race:
    cyre.call()'s throttle gate used to check `action._lastExecTime`,
    which is only written AFTER a handler resolves (see cyre-dispatch.ts's
    executeSingleHandler) - on the other side of an await boundary. A
    burst of concurrent, un-awaited cyre.call()s on the same throttled
    channel (e.g. `for (...) { promises.push(cyre.call(id)) }` with no
    await between iterations) would each run synchronously up to their
    own first internal await before yielding back to the loop, so every
    one of them read the same stale _lastExecTime and ALL passed the
    gate - throttle only ever protected sequential/awaited calls, not
    concurrent ones. Fixed by reserving the slot synchronously (via a new
    `_throttleReservedAt` field, written with io.set() before any await)
    the instant a call passes the gate, and rolling that reservation back
    if the call's execution ultimately fails - so a failed call still
    doesn't cost the caller a legitimate retry, matching prior behavior.
    See the throttle branch in call() below.

*/

/**
 * The engine's full function set. Not exported from the package root:
 * v5 code holds the public handle (components/cyre-node.ts) and the
 * control handle (components/cyre-control.ts); cyre/compat rebuilds the
 * v4 object from this.
 */
export interface CyreCore {
  init: (
    userConfig?: CyreUserConfig
  ) => Promise<{ok: boolean; payload: number | null; message: string}>
  initSync: (
    userConfig?: CyreUserConfig
  ) => {ok: boolean; payload: number | null; message: string}
  action: (config: IO | IO[]) => {ok: boolean; message: string; payload?: any}
  on: (
    id: string,
    handler: EventHandler,
    options?: ListenerOptions
  ) => SubscriptionResponse
  call: (
    id: string,
    payload?: ActionPayload,
    cancelled?: () => boolean
  ) => Promise<CyreResponse>
  forget: (id: string) => boolean
  /** Reset one channel's stored payload to its default (see resetPayload) */
  resetPayload: (id: string) => boolean
  /** v5 control.clear(): reset payloads, cancel open debounce/buffer
   *  windows and throttle windows; channels and handlers stay */
  clearPayloads: (id?: string, options?: {keepWindows?: boolean}) => number
  /** v5 control.update(): change a channel's talents in place, ignoring
   *  locks; open debounce/buffer windows are cancelled when they change */
  updateChannel: (
    id: string,
    patch: Partial<IO>
  ) => {ok: boolean; message: string; payload?: any}
  /** remove every channel, handler, timer and branch; keeps init + config */
  clear: () => void
  /** clear() plus metrics state back to defaults (uninitialised) */
  reset: () => void
  /** re-arm breathing and the timer engine after clear() */
  rearm: () => void
  /** {req, prevReq, res, metadata} record of a channel */
  get: (id: string) => ChannelPayload | undefined
  hasChanged: (id: string, payload: ActionPayload) => boolean
  getPrevious: (id: string) => ActionPayload | undefined
  getHistory: (id: string) => ActionPayload[]
  value: <T = ActionPayload>(id: string) => T | undefined
  pause: (id?: string) => void
  resume: (id?: string) => void
  /** lock everything (metricsState._isLocked) */
  lock: () => {ok: boolean; message: string; payload: null}
  unlock: () => {ok: boolean; message: string; payload: null}
  shutdown: (options?: {readonly exit?: boolean; readonly code?: number}) => void
  getMetrics: (
    channelId?: string
  ) =>
    | import('./types/system').ChannelMetricsResult
    | import('./types/system').SystemMetricsResult
    | {error: string; available: false}
}

/**
 * Initialize with standardized system intelligence
 *
 * Accepts an optional userConfig (breathing rates/stress/limits, timing.
 * recuperation) merged into metricsState's config - see types/system.ts's
 * CyreUserConfig/CyreConfig and context/metrics-state.ts's mergeConfig().
 * This runs BEFORE initializeBreathing()/TimeKeeper.resume() so the
 * breathing loop and Quartz engine both read the live (possibly
 * user-overridden) config from their very first tick, rather than racing
 * against defaults that get swapped out underneath them.
 */
const initSync = (
  userConfig?: CyreUserConfig
): {
  ok: boolean
  payload: number | null
  message: string
} => {
  try {
    if (metricsState.isInit()) {
      // cyre.clear() keeps the system initialized but TimeKeeper.reset()
      // inside it removes every timer, the breathing loop included. This
      // early return used to leave it that way: after any clear(), stress
      // tracking and recuperation stayed off until a hard reset().
      if (!timeline.get(BREATHING_TIMER_ID)) {
        initializeBreathing()
        TimeKeeper.resume()
      }
      sensor.sys('System already initialized')
      return {ok: true, payload: Date.now(), message: MSG.ONLINE}
    }

    sensor.sys(MSG.QUANTUM_HEADER)

    // Initialize advanced systems
    //initializeQuerySystem()

    metricsState.init(userConfig)

    initializeBreathing()
    TimeKeeper.resume()

    sensor.debug('system', 'success', 'system-initialization')

    sensor.success('Cyre online')

    return {ok: true, payload: Date.now(), message: MSG.ONLINE}
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    sensor.critical(`Cyre failed to initialize : ${errorMessage}`)
    sensor.critical('system', errorMessage, 'system-initialization')
    // Back to a clean, uninitialised state - never shutdown() here: that exits the host process (with code 0), so a
    // failed init on a server used to take the whole server down silently. The caller sees ok: false and decides.
    reset()
    return {ok: false, payload: null, message: errorMessage}
  }
}

/** v4 signature: async. Nothing in init awaits; v5's Cyre.init() uses initSync */
const init = async (
  userConfig?: CyreUserConfig
): Promise<{ok: boolean; payload: number | null; message: string}> =>
  initSync(userConfig)

const BREATHING_TIMER_ID = 'system-breathing'

/** Breathing and the engine back on after clear() wiped the timeline */
const rearm = (): void => {
  if (!metricsState.isInit()) return
  if (!timeline.get(BREATHING_TIMER_ID)) {
    initializeBreathing()
    TimeKeeper.resume()
  }
}

/**
 * Initialize breathing system with metrics integration
 */
const initializeBreathing = (): void => {
  TimeKeeper.keep(
    1000,
    async () => {
      //callback on each reputation
      try {
        await updateBreathingFromMetrics()
        return undefined // ✅ Explicit return for async function
      } catch (error) {
        // Silent fail to prevent log spam
        sensor.error('system', 'Breathing update error:', 'initialize')
        return undefined // ✅ Return in catch block too
      }
    },
    true,
    BREATHING_TIMER_ID,
    1000
  )

  sensor.info('system', 'Breathing system initialized with metrics integration')
}
/**
 * Register one channel, gated by the lock of the node it belongs to (its
 * path; root for a channel without one). Registration-time only - call()
 * never reads the lock tree.
 */
const registerOne = (config: IO): {ok: boolean; message: string; payload?: any} => {
  if (!config || typeof config !== 'object') {
    return {ok: false, message: 'Channel config must be an object'}
  }
  const {allowed, messages} = controlState.canRegisterAt(config.path || '')
  if (!allowed) {
    sensor.error(messages, 'system-error', 'Channel-registration')
    return {ok: false, message: messages.join(', ')}
  }
  return CyreChannel(config)
}

/**
 * Channel registration - one config or a batch
 */
const action = (
  attribute: IO | IO[]
): {ok: boolean; message: string; payload?: any} => {
  try {
    if (Array.isArray(attribute)) {
      const results = attribute.map(registerOne)
      const successful = results.filter(r => r.ok).length
      return {
        ok: successful > 0,
        message: `Registered ${successful}/${results.length} channels`,
        payload: results
      }
    }
    return registerOne(attribute)
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    sensor.error(
      'system',
      `Channel registration failed: ${errorMessage}`,
      'app/channel'
    )
    return {ok: false, message: `Channel registration failed: ${errorMessage}`}
  }
}

/**
 * Call execution with pre-pipeline protections
 */
export const call = (
  id: string,
  payload?: ActionPayload,
  cancelled?: () => boolean
): Promise<CyreResponse> => callChained(id, payload, 0, cancelled)

/**
 * First call into a held branch: run its loader (once - concurrent calls
 * share it), lock the branch if asked, then call the now-registered id.
 */
const callHeld = async (
  id: string,
  payload: ActionPayload | undefined,
  chainDepth: number,
  held: {path: string; loader: {load: () => unknown; lockAfterLoad: boolean}},
  cancelled?: () => boolean
): Promise<CyreResponse> => {
  const loaded = await controlState.loadBranch(held.path)
  if (!loaded.ok) {
    const message = `Loading branch ${held.path} failed: ${loaded.error}`
    sensor.error(message, id)
    return {ok: false, payload: null, message, error: loaded.error, status: 'failed'}
  }
  if (!io.get(id)) {
    const message = `${MSG.CALL_INVALID_ID}: ${id}. Branch ${held.path} loaded, but has no such channel`
    sensor.error(message)
    return {ok: false, payload: null, message, status: 'rejected'}
  }
  return callCore(id, payload, chainDepth, cancelled)
}

/**
 * Buffer windows. A window opens on the first call and closes after
 * `buffer.window` ms (or early at `buffer.maxSize` calls - see the buffer
 * branch in runGates). Closing takes the window's payload and callers OUT
 * of the shared stores before dispatching: with 'append' a call arriving
 * mid-dispatch used to be appended onto the batch already being delivered,
 * and the next window then delivered it a second time. A call that lands
 * during the dispatch belongs to the NEXT window, which is opened for it
 * once the dispatch finishes.
 */
const openBufferWindow = (channelId: string, fallback: ActionPayload | undefined): void => {
  const window = io.get(channelId)?.buffer?.window
  if (!window || window <= 0) return
  TimeKeeper.keep(window, () => closeBufferWindow(channelId, fallback), 1, `buffer-${channelId}`)
}

const closeBufferWindow = async (
  channelId: string,
  fallback: ActionPayload | undefined,
  // false for an early maxSize close: its window timer is already gone, so
  // calls arriving during the dispatch open the next window themselves
  reopen = true
): Promise<CyreResponse> => {
  const entry = pendingState.take(channelId)
  const hadEntry = bufferState.has(channelId)
  const finalPayload = hadEntry ? bufferState.get(channelId) : fallback
  bufferState.forget(channelId)

  // Whatever arrived during the dispatch needs a window of its own
  const reopenIfNeeded = (): void => {
    if (reopen && bufferState.has(channelId) && io.get(channelId)) openBufferWindow(channelId, fallback)
  }

  try {
    // Look the channel up now, by id - not the record this window was
    // opened with. forget() + re-register between open and fire used to
    // deliver the old buffered payload to the NEW channel's handlers under
    // the old config.
    const live = io.get(channelId)
    if (!live) {
      bufferState.forget(channelId)
      const gone: CyreResponse = {
        ok: false,
        payload: null,
        message: 'Buffered execution failed: channel no longer exists',
        status: 'cancelled'
      }
      entry?.resolve(gone)
      return gone
    }

    const result = await processCall(live, finalPayload)
    entry?.resolve(result)
    reopenIfNeeded()
    return result
  } catch (error) {
    const errorResult: CyreResponse = {
      ok: false,
      payload: null,
      message: `Buffer execution failed: ${error}`,
      error: String(error),
      status: 'failed'
    }
    entry?.resolve(errorResult)
    reopenIfNeeded()
    return errorResult
  }
}

/**
 * Throttle, debounce, buffer, then processCall (pipeline + schedule +
 * dispatch). Everything a non-fast-path call goes through.
 */
const runGates = async (
  action: IO,
  req: ActionPayload | undefined,
  chainDepth: number
): Promise<CyreResponse> => {

  // THROTTLE: reserves its slot SYNCHRONOUSLY, before any await - this
  // closes a real concurrency gap where a burst of concurrent,
  // un-awaited cyre.call()s on the same throttled channel could ALL
  // pass the gate. The old check-then-act here only ever read
  // `_lastExecTime`, which is written later, after the handler resolves
  // (see cyre-dispatch.ts's executeSingleHandler) - on the other side of
  // an await boundary. A tight loop of `cyre.call(id)` with no await
  // between calls runs each call synchronously up to ITS OWN first
  // internal await before yielding back to the loop, so every one of
  // them read the same stale `_lastExecTime` and all passed. Reserving
  // via `_throttleReservedAt` synchronously here means the very next
  // call() invocation in the same synchronous burst sees it immediately
  // (io.set() is a synchronous Map write), instead of racing on state
  // nothing has updated yet. The reservation is provisional: if this
  // call's execution ultimately fails, it's rolled back below so a
  // failed call doesn't cost the caller a legitimate retry - preserving
  // the pre-existing (and separately tested) behavior that only a
  // successful execution establishes a throttle window.
  if (action.throttle && action.throttle > 0) {
    // Every call routed through the throttle gate, allowed or rejected -
    // was previously invisible to getMetrics()/useMetrics(), which only
    // ever saw _executionCount (post-gate) and had no way to tell "this
    // channel is quiet" from "this channel is getting hammered and
    // throttle is absorbing it".
    io.touch(action.id, {_throttleCount: (action._throttleCount || 0) + 1})

    const currentTime = Date.now()
    const lastExecTime = action._lastExecTime || 0
    const reservedAt = action._throttleReservedAt || 0
    const effectiveLastTime = Math.max(lastExecTime, reservedAt)
    const elapsedSinceLastExec = currentTime - effectiveLastTime
    const remaining = Math.max(0, action.throttle - elapsedSinceLastExec)

    if (effectiveLastTime > 0 && elapsedSinceLastExec < action.throttle) {
      return {
        ok: false,
        payload: undefined,
        message: `Call throttled - retry available in ${remaining}ms`,
        status: 'throttled'
      }
    }

    io.touch(action.id, {_throttleReservedAt: currentTime})

    const result = await processCall(action, req, chainDepth)

    if (!result.ok) {
      // Roll back the reservation - this attempt didn't actually
      // execute successfully, so it shouldn't cost the next caller
      // their retry. Guarded by an identity check on the timestamp we
      // set, in case a later call has already reserved a newer slot by
      // the time this one's execution finishes.
      const current = io.get(action.id)
      if (current && current._throttleReservedAt === currentTime) {
        io.touch(action.id, {_throttleReservedAt: undefined})
      }
    }

    return result
  }

  // DEBOUNCE: shares ONE settle promise per window (pendingState) - every
  // call landing in the same window returns the SAME promise, resolved
  // with the REAL processCall() result once the deferred execution
  // actually runs, instead of each call getting its own immediate
  // "scheduled" ack that threw the real result away. See
  // src/context/pending-state.ts for the settle mechanism.
  if (action.debounce && action.debounce > 0) {
    // Same visibility gap as throttle above - one bump per call landing
    // in the debounce window, not just the one call that ends up
    // settling it.
    io.touch(action.id, {_debounceCount: (action._debounceCount || 0) + 1})

    const debounceId = `debounce-${action.id}`

    // Store in buffer state (temporary) - ultra-fast set
    bufferState.set(action.id, req)

    // The entry of the window that is still OPEN, if any. A window whose
    // callback has already started dispatching has detached its entry
    // (pendingState.take), so a call arriving during that dispatch gets
    // undefined here and opens a new window below.
    const existingPending = pendingState.get(action.id)

    // Re-arm: drop the running timer (if any) and start the wait again.
    // When that timer is mid-dispatch this only removes it from the
    // timeline - its callback finishes normally and resolves its own
    // (detached) callers.
    if (timeline.get(debounceId)) {
      TimeKeeper.forget(debounceId)
    }

    const debounceStart = action._debounceStart
    if (!debounceStart) {
      io.touch(action.id, {_debounceStart: Date.now()})
    } else if (action.maxWait && Date.now() - debounceStart >= action.maxWait) {
      // maxWait reached: flush now instead of waiting again.
      // bufferState.get() already returns the raw payload (not a
      // wrapper) - has() distinguishes "no entry" from "entry exists
      // and its payload happens to be falsy/undefined"
      const tempPayload = bufferState.has(action.id)
        ? bufferState.get(action.id)
        : req
      bufferState.forget(action.id)
      io.touch(action.id, {_debounceStart: undefined})
      // This window's other callers were waiting on the timer cancelled
      // above - detach their entry before dispatching and resolve it
      // with this flush's result
      const flushed = pendingState.take(action.id)

      const result = await processCall(action, tempPayload)
      flushed?.resolve(result)
      return result
    }

    const {promise} = existingPending ?? pendingState.create(action.id)

    TimeKeeper.keep(
      action.debounce,
      async () => {
        // The window closes here: detach its callers and payload before
        // the (possibly slow) dispatch, so anything that arrives while
        // it runs belongs to the next window
        const entry = pendingState.take(action.id)
        const latestPayload = bufferState.has(action.id)
          ? bufferState.get(action.id)
          : req
        bufferState.forget(action.id)

        try {
          const currentAction = io.get(action.id)
          if (!currentAction) {
            entry?.resolve({
              ok: false,
              payload: null,
              message: 'Debounced execution failed: channel no longer exists',
              status: 'cancelled'
            })
            return
          }

          io.touch(action.id, {_debounceStart: undefined})

          const result = await processCall(currentAction, latestPayload)
          entry?.resolve(result)
          return result
        } catch (error) {
          const errorResult: CyreResponse = {
            ok: false,
            payload: null,
            message: `Debounced execution failed: ${error}`,
            error: String(error),
            status: 'failed'
          }
          entry?.resolve(errorResult)
          return errorResult
        }
      },
      1,
      debounceId
    )

    return promise
  }

  // BUFFER: shares ONE settle promise per window, same mechanism as
  // debounce above. A call that lands while a window's callback is still
  // dispatching belongs to the NEXT window: that window's payload and
  // callers were detached when it closed, so the late call starts a new
  // buffer entry and a new pending promise, and the callback opens the
  // next window for it when its dispatch finishes.
  if (action.buffer && action.buffer.window > 0) {
    // Same shape as _throttleCount/_debounceCount above.
    io.touch(action.id, {_bufferCount: (action._bufferCount || 0) + 1})

    const bufferId = `buffer-${action.id}`
    const {strategy, maxSize} = action.buffer
    const channelId = action.id

    const existingPending = pendingState.get(channelId)

    if (strategy === 'append') bufferState.append(channelId, req)
    else if (strategy === 'ignore') bufferState.keepFirst(channelId, req)
    else bufferState.set(channelId, req) // default 'overwrite'

    if (!timeline.get(bufferId)) openBufferWindow(channelId, req)

    // Join this window's settle promise BEFORE a maxSize flush can take it
    const {promise} = existingPending ?? pendingState.create(channelId)

    // maxSize: the window closes when it has been open `window` ms or has
    // collected maxSize calls, whichever comes first. The full batch is
    // sealed right here, synchronously (closeBufferWindow detaches the
    // payload and callers before its first await), so a synchronous burst
    // cannot overfill it: call maxSize + 1 already starts the next window.
    if (maxSize !== undefined && maxSize > 0 && bufferState.count(channelId) >= maxSize) {
      TimeKeeper.forget(bufferId)
      void closeBufferWindow(channelId, req, false)
    }

    return promise
  }

  // Direct execution - payload will be saved in processCall -> dispatch
  return await processCall(action, req, chainDepth)
}

const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms))

/**
 * v5 channel extras. concurrency: take a slot (or wait in the queue, or
 * reject). retry: re-run a failed execution through processCall - not
 * through the gates again, so a throttle window does not block the
 * channel's own retry.
 */
const runWithExtras = async (
  action: IO,
  req: ActionPayload | undefined,
  chainDepth: number,
  cancelled?: () => boolean
): Promise<CyreResponse> => {
  if (!action.share) return runExtras(action, req, chainDepth, cancelled)

  // share: true - one execution at a time, and every call that arrives
  // while it runs joins it instead of running again. The entry lives in
  // pendingState (the same store debounce/buffer use to share one result
  // per window) under its own key, so it never collides with those.
  const key = `share:${action.id}`
  const inflight = pendingState.get(key)
  if (inflight) {
    const joined = await inflight.promise
    return {...joined, metadata: {...joined.metadata, shared: true}}
  }

  pendingState.create(key)
  let response: CyreResponse | undefined
  try {
    // no `cancelled` here: callers that joined depend on this execution
    // even if the caller who started it gives up
    response = await runExtras(action, req, chainDepth)
    return response
  } catch (error) {
    response = {
      ok: false,
      payload: null,
      message: `Shared execution failed: ${error instanceof Error ? error.message : String(error)}`,
      error: String(error),
      status: 'failed'
    }
    return response
  } finally {
    pendingState.take(key)?.resolve(response!)
  }
}

const runExtras = async (
  action: IO,
  req: ActionPayload | undefined,
  chainDepth: number,
  cancelled?: () => boolean
): Promise<CyreResponse> => {
  const concurrency = action.concurrency as {limit: number; queue: number} | undefined
  let queued = false

  if (concurrency) {
    const slot = controlState.acquire(action.id, concurrency.limit, concurrency.queue)
    if (slot === 'reject') {
      return {
        ok: false,
        payload: null,
        message: `Concurrency limit reached (${concurrency.limit} running, queue full)`,
        status: 'rejected'
      }
    }
    if (slot !== 'run') {
      queued = true
      await slot
      // the caller gave up (AbortSignal or call timeout) while this call
      // waited: hand the slot straight back instead of running the handler
      // for nobody
      if (cancelled?.()) {
        controlState.release(action.id)
        return {
          ok: false,
          payload: null,
          message: `Call cancelled while queued: ${action.id}`,
          status: 'cancelled'
        }
      }
      // the channel may have been forgotten while this call waited
      if (!io.get(action.id)) {
        controlState.release(action.id)
        return {
          ok: false,
          payload: null,
          message: `Channel ${action.id} was removed while the call was queued`,
          status: 'cancelled'
        }
      }
    }
  }

  try {
    let response = await runGates(action, req, chainDepth)
    const retry = action.retry
    if (retry) {
      // only execution failures are retried - a payload the pipe rejected
      // would be rejected again
      // nor is a failure further down a link() chain: retrying would re-run
      // this channel's handler (and its side effects) for another
      // channel's error
      const retryable = (r: CyreResponse): boolean =>
        r.status === 'failed' &&
        r.metadata?.validationPassed !== false &&
        r.metadata?.failedAt === undefined &&
        r.error !== 'max-chain-depth'
      for (let attempt = 1; attempt <= retry.attempts && retryable(response); attempt++) {
        const wait =
          typeof retry.backoff === 'function' ? retry.backoff(attempt) : retry.backoff || 0
        if (wait > 0) await sleep(wait)
        const live = io.get(action.id)
        if (!live) break
        response = await processCall(live, req, chainDepth)
        response = {
          ...response,
          metadata: {...response.metadata, attempts: attempt + 1} as any
        }
      }
    }
    if (queued) {
      response = {...response, metadata: {...response.metadata, queued: true} as any}
    }
    return response
  } finally {
    if (concurrency) controlState.release(action.id)
  }
}

/**
 * call() with an IntraLink hop depth. Internal: cyre-dispatch.ts's
 * followIntraLink uses it so a chain's depth survives each hop (see the
 * note there). Everything else goes through call().
 */
export const callChained = (
  id: string,
  payload: ActionPayload | undefined,
  chainDepth: number,
  cancelled?: () => boolean
): Promise<CyreResponse> =>
  // One boolean read on the hot path; interceptors are opt-in
  controlState.isIntercepting()
    ? callIntercepted(id, payload, chainDepth, cancelled)
    : callCore(id, payload, chainDepth, cancelled)

registerCallChained(callChained)

const callIntercepted = async (
  id: string,
  payload: ActionPayload | undefined,
  chainDepth: number,
  cancelled?: () => boolean
): Promise<CyreResponse> => {
  let stopped: CyreResponse | undefined
  try {
    stopped = controlState.runBefore(id, payload)
  } catch (error) {
    stopped = {
      ok: false,
      payload: null,
      message: `Interceptor failed: ${error instanceof Error ? error.message : String(error)}`,
      status: 'rejected'
    }
  }
  const response = stopped ?? (await callCore(id, payload, chainDepth, cancelled))
  controlState.runAfter(id, payload, response)
  return response
}

const callCore = async (
  id: string,
  payload: ActionPayload | undefined,
  chainDepth: number,
  // set by node.call({signal, timeout}): true once that caller has settled
  cancelled?: () => boolean
): Promise<CyreResponse> => {
  // Cheapest possible hot-path cost - a single module-level integer
  // increment (see context/state.ts's callTracker), counting every call
  // attempt (including ones about to be rejected below) so
  // metricsState.performance.callsPerSecond reflects real load pressure,
  // not just successful dispatches. Sampled + reset once a second by the
  // breathing tick - nothing here does a full state write per call.
  callTracker.increment()

  try {
    if (!id) {
      sensor.error(`${MSG.UNABLE_TO_COMPLY}: ${id}`)
      return {
        ok: false,
        payload: null,
        message: `${MSG.UNABLE_TO_COMPLY}: ${id}`,
        status: 'rejected'
      }
    }

    const action = io.get(id)
    if (!action) {
      // v5 held branch: the id is under a branch that registers its
      // channels on first need. Load it, then take the call.
      const held = controlState.branchLoaderFor(id)
      if (held) return await callHeld(id, payload, chainDepth, held, cancelled)
      sensor.error(`${MSG.CALL_INVALID_ID}: ${id}. Channel does not exist`)
      return {
        ok: false,
        payload: null,
        message: `${MSG.CALL_INVALID_ID}: ${id}`,
        status: 'rejected'
      }
    } else if (action._isBlocked) {
      // block: true is a deliberate kill switch, not an outage: say so
      // plainly, at warning level (it used to log a CRITICAL "Call timeout -
      // channel is not responding")
      const message = `${MSG.CALL_BLOCKED}: ${id}`
      sensor.warn(message)
      return {ok: false, payload: null, message, status: 'rejected', error: 'blocked'}
    }

    const {allowed, messages} = metricsState.canCall()
    if (!allowed) {
      if (action.priority?.level === 'critical') {
        // Allow critical actions even during recuperation
      } else {
        sensor.error(
          'app/call/system',
          messages.join(', '),
          action.id,
          'blocked'
        )
        return {
          ok: false,
          payload: undefined,
          message: messages.join(', '),
          status: 'rejected'
        }
      }
    }

    // Get request payload - use payload from call or action default. A
    // state channel called with no payload re-broadcasts its CURRENT value
    // (falling back to the default only before its first call) instead of
    // resetting itself to the registered default.
    const req =
      payload !== undefined
        ? payload
        : action._isState
          ? (payloadState.getReq(action.id) ?? action.payload)
          : action.payload

    // Fast path detection
    if (action._hasFastPath) {
      return await useDispatch(action, req, chainDepth)
    }

    // v5 retry / concurrency wrap the gated execution
    if (action._hasExtras) {
      return await runWithExtras(action, req, chainDepth, cancelled)
    }

    // No throttle/debounce/buffer: straight to processCall, without the
    // extra async hop through runGates (pipe-only and scheduled channels)
    if (!action.throttle && !action.debounce && !(action.buffer && action.buffer.window > 0)) {
      return await processCall(action, req, chainDepth)
    }

    return await runGates(action, req, chainDepth)
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    sensor.error(id, errorMessage, 'call-execution')
    return {
      ok: false,
      payload: null,
      message: `Call failed: ${errorMessage}`,
      error: errorMessage,
      status: 'failed'
    }
  }
}

/**
 * Forget action with group and orchestration cleanup
 */
const forget = (id: string): boolean => {
  if (!id || typeof id !== 'string') {
    return false
  }

  try {
    // Subsystems (a useCloud source feeding this channel, ...) let go of
    // it first, so nothing keeps emitting into a channel that's about to
    // disappear. They register themselves in context/control-state.ts.
    for (const subsystem of controlState.subsystems()) {
      subsystem.forgetChannel?.(id)
    }

    const actionRemoved = io.forget(id)
    const subscriberRemoved = subscribers.forget(id)
    // Route through TimeKeeper rather than clearing the timeline map
    // directly - that also cleans up QuartzEngine's own bookkeeping
    // (execution/precision groups, in-flight dispatch guard) for this id,
    // which a bare timeline.forget() leaves stale
    TimeKeeper.forget(id)
    // ...and the channel's protection timers, which are NOT named by the
    // bare id (see the debounce/buffer branches in call()). They used to
    // survive forget(): the window fired later anyway, and if the id had
    // been re-registered by then, the old buffered payload was delivered
    // to the new channel.
    TimeKeeper.forget(`debounce-${id}`)
    TimeKeeper.forget(`buffer-${id}`)
    suspension.release(id)
    bufferState.forget(id)
    // Keep the path engine's index in sync too - otherwise a forgotten
    // channel's id lingers in pathToChannels/the path tree and can still
    // surface from pathPlugin.find/on/bulkCall after it's gone
    pathEngine.remove(id)
    // A forgotten channel's in-flight debounce/buffer settle promise (if
    // any) would otherwise hang forever with no timer left to resolve it -
    // forget() RESOLVES it (not just deletes it) so any caller still
    // awaiting this channel's call() is released rather than left hanging
    pendingState.forget(id, {
      ok: false,
      payload: null,
      message: `Debounced/buffered call cancelled - channel ${id} was forgotten before its window settled`,
      status: 'cancelled'
    })
    // Calls waiting for a concurrency slot are released and settle
    controlState.forgetSlots(id)
    operatorState.forgetChannel(id)

    // Remove from groups
    //removeChannelFromGroups(id)

    if (actionRemoved || subscriberRemoved) {
      //sensor.info(id, 'Action removal successful')

      return true
    }

    sensor.info(`No channel found to remove for id: ${id}`, 'action-removal')
    return false
  } catch (error) {
    sensor.error(`Failed to forget ${id}: ${error}`)
    sensor.error(id, String(error), 'action-removal')
    return false
  }
}

/**
 * Clear a channel's stored payload (req/res/prevReq/history) back to a
 * clean slate WITHOUT removing the channel itself - forget()'s payload
 * cleanup is a side effect of removing the whole channel; this is the
 * narrower "just the payload" op, for a channel you want to keep
 * registered (subscribers, protections, path, everything) but stop
 * remembering old data for - e.g. after processing a large one-off
 * document, or to deliberately drop a stale getPrevious()/getHistory()
 * value.
 *
 * Reseeds req with the channel's configured default `payload`, same as a
 * freshly-registered channel - unless the channel is keepPayload: false,
 * in which case it stays unseeded (storing a default when the channel is
 * configured never to store payloads would defeat the point of that
 * flag). Does not touch in-flight debounce/buffer windows - see
 * payload-state.ts's reset() for that boundary.
 */
const resetPayload = (id: string): boolean => {
  if (!id || typeof id !== 'string') {
    return false
  }

  const action = io.get(id)
  if (!action) {
    sensor.info(`No channel found to reset payload for id: ${id}`, 'payload-reset')
    return false
  }

  const defaultPayload = action._keepPayload === false ? undefined : action.payload
  payloadState.reset(id, defaultPayload)
  return true
}

/**
 * Cancel a channel's open debounce/buffer window. Its waiting callers
 * resolve with status 'cancelled' - otherwise the window would settle
 * later and overwrite the reset with an old payload.
 */
const cancelWindows = (id: string, reason: string): void => {
  TimeKeeper.forget(`debounce-${id}`)
  TimeKeeper.forget(`buffer-${id}`)
  bufferState.forget(id)
  pendingState.forget(id, {ok: false, payload: null, message: reason, status: 'cancelled'})
}

/**
 * v5 control.clear(id?): every channel (or one) back to its default
 * payload - removed when it has none - with counters, throttle windows
 * and open debounce/buffer windows reset. Channels, handlers and
 * interval timers stay. Returns how many channels were cleared.
 */
const clearPayloads = (id?: string, options?: {keepWindows?: boolean}): number => {
  const targets = id ? [io.get(id)].filter(Boolean) as IO[] : io.getAll()
  for (const channel of targets) {
    // keepWindows: an open debounce/buffer window still settles later (v4
    // resetPayload behavior) - for "forget the old document" resets where
    // a pending call must not be dropped
    if (!options?.keepWindows) {
      cancelWindows(channel.id, `Call cancelled - channel ${channel.id} was cleared before its window settled`)
    }
    io.touch(channel.id, {
      _lastExecTime: undefined,
      _throttleReservedAt: undefined,
      _debounceStart: undefined
    })
    const defaultPayload = channel._keepPayload === false ? undefined : channel.payload
    payloadState.reset(channel.id, defaultPayload)
    operatorState.forgetChannel(channel.id)
  }
  return targets.length
}

// fields whose change invalidates an open debounce/buffer window
const WINDOW_FIELDS = ['debounce', 'maxWait', 'buffer', 'block']
// fields whose change invalidates operator memory (distinct(), detectChanges)
const OPERATOR_FIELDS = ['pipe', 'schema', 'condition', 'selector', 'transform', 'detectChanges']

// fields a live timer copies when it is armed
const SCHEDULE_FIELDS = ['interval', 'repeat', 'delay'] as const

/**
 * A running timer holds its own copy of interval/repeat/delay, so a change
 * to any of them replaces it. The new timer keeps the callback (and so the
 * payload) and the paused state, and counts repeats from zero. delay is
 * applied again only if it changed or the old timer had not fired yet.
 */
const rearmSchedule = (before: IO, after: IO): void => {
  const timer = timeline.get(after.id)
  if (!timer) return
  if (SCHEDULE_FIELDS.every(field => before[field] === after[field])) return

  if (!after._hasScheduling || after.repeat === 0) {
    TimeKeeper.forget(after.id)
    return
  }

  const delay =
    before.delay !== after.delay || !timer.hasExecutedOnce
      ? after.delay
      : undefined
  TimeKeeper.keep(
    after.interval || 0,
    async () => timer.callback(),
    after.repeat || 1,
    after.id,
    delay
  )
  if (timer.status === 'paused') TimeKeeper.pause(after.id)
}

/**
 * v5 control.update(id, patch): change a channel's talents in place. Not
 * gated by locks - a lock freezes the shape of the graph, not how an
 * existing channel behaves. Handlers, payload and counters stay; open
 * debounce/buffer windows are cancelled only when their own settings change.
 */
const updateChannel = (
  id: string,
  patch: Partial<IO>
): {ok: boolean; message: string; payload?: any} => {
  try {
    const before = io.get(id)
    const result = updateChannelConfig(id, patch)
    if (!result.ok) return {ok: false, message: result.message}
    if (before) rearmSchedule(before, io.get(id) as IO)

    const keys = Object.keys(patch)
    if (keys.some(key => WINDOW_FIELDS.includes(key))) {
      cancelWindows(id, `Call cancelled - channel ${id} was reconfigured before its window settled`)
      io.touch(id, {_debounceStart: undefined})
    }
    if (keys.includes('throttle')) io.touch(id, {_throttleReservedAt: undefined})
    if (keys.some(key => OPERATOR_FIELDS.includes(key))) operatorState.forgetChannel(id)

    return {ok: true, message: result.message, payload: io.get(id)}
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    sensor.error('system', `Channel update failed: ${errorMessage}`, 'app/update')
    return {ok: false, message: `Channel update failed: ${errorMessage}`}
  }
}

/**
 * Engine shutdown behind control.shutdown(): reset(), and exit the host
 * process (Node) only when asked with {exit: true}. A library should not end
 * its host unasked - a server still has to close its own resources, a test
 * runner must survive, and browsers have no process. Matches the public
 * control.shutdown() default (see CHANGELOG 5.0.0).
 */
const shutdown = (options?: {readonly exit?: boolean; readonly code?: number}): void => {
  try {
    sensor.sys('system', 'Initiating system shutdown')
    sensor.debug('system', 'critical', 'system-shutdown')

    // reset() already performs the hard metricsState.reset() below - no
    // need to call it again here. shutdown() only adds the opt-in
    // process-exit step on top of a plain reset().
    reset()
    sensor.debug('System offline!')
    if (options?.exit === true && typeof process !== 'undefined' && typeof process.exit === 'function') {
      process.exit(options?.code ?? 0)
    }
  } catch (error) {
    sensor.critical('shutdown', 'System-shutdown failed')
  }
}

/**
 * Domain-level cleanup shared by clear() and reset() - channels,
 * subscribers, timers/timeline, buffers, pending calls, path index,
 * payloads. Deliberately does NOT touch metricsState: clear() and
 * reset() differ only in how they handle metricsState (soft vs hard),
 * so that decision is made at each call site below, not in here.
 */
const clearDomainState = (): void => {
  // Domain-level cleanup first: schedule.reset()/orchestration.reset()
  // do proper per-task/per-orchestration teardown (forgetting each
  // trigger timer, unsubscribing orchestration channel triggers via
  // subscribers) - that needs io/subscribers/TimeKeeper's timeline
  // still intact to do its job, so this has to run before those raw
  // stores get wiped below. Skipping this left scheduleState/
  // orchestrationState holding stale entries that pointed at timers
  // TimeKeeper.reset() had already destroyed.
  // Every registered subsystem (schedule, orchestration, useCloud sources)
  // tears itself down while io/TimeKeeper are still intact
  for (const subsystem of controlState.subsystems()) {
    try {
      subsystem.reset()
    } catch (error) {
      sensor.error(`${subsystem.name} reset failed: ${error}`)
    }
  }

  io.clear()
  subscribers.clear()
  suspension.clear()
  // TimeKeeper.reset() rather than a bare timeline.clear() - it also
  // stops the quartz engine and clears its own internal bookkeeping
  // (execution/precision groups, in-flight dispatch guard, metrics),
  // so nothing is left running against a timeline that was just wiped
  // out from under it
  TimeKeeper.reset()
  // bufferState is a separate module-level store from timeline/io and
  // was never cleared here - a buffer/debounce payload accumulated in
  // one test (or one system generation) could leak into the next
  bufferState.clear()
  // Same reasoning as bufferState - any debounce/buffer settle promise
  // still in flight has no timer left to resolve it after
  // TimeKeeper.reset(); clear() RESOLVES every in-flight entry (not just
  // deletes it) so nothing is left hanging on a promise that will now
  // never settle
  pendingState.clear({
    ok: false,
    payload: null,
    message:
      'Debounced/buffered call cancelled - system was reset before its window settled',
    status: 'cancelled'
  })
  // Same reasoning as bufferState - pathEngine keeps its own foreign-key
  // indexes (path/segment/depth -> channel id, plus the tree) separate
  // from io, so clearing io alone left stale path entries behind
  pathEngine.clear()
  payloadState.clear()
  // v5 node locks belong to channels and branches that no longer exist;
  // the global lock (metricsState._isLocked) is handled by the caller
  controlState.clearLocks()
  controlState.clearSlots()
  controlState.clearLoaders()
  operatorState.clear()
  stores.branch.clear()
}

/**
 * cyre.clear() - soft: wipes all channel/subscriber/timer/payload state
 * but preserves system identity (_init/_isLocked/_shutdown) and the
 * user's cyre.init(userConfig) overrides via metricsState.clear(). A
 * subset of reset() - same domain cleanup, softer metrics handling.
 */
const clear = (): void => {
  try {
    sensor.debug('System clear initiated')
    clearDomainState()
    metricsState.clear()
    sensor.success('System cleared')
  } catch (error) {
    sensor.error(`Clear operation failed: ${error}`)
    sensor.critical('system', String(error), 'system-clear')
  }
}

/**
 * cyre.reset() - hard: everything clear() does, plus a full
 * metricsState.reset() back to defaults (identity flags AND config both
 * wiped). Still stops short of shutdown() - no process.exit here, so the
 * system stays callable afterward (cyre.init() again to re-enable it).
 */
const reset = (): void => {
  try {
    sensor.debug('System reset initiated')
    clearDomainState()
    metricsState.reset()
    sensor.success('System reset')
  } catch (error) {
    sensor.error(`Reset operation failed: ${error}`)
    sensor.critical('system', String(error), 'system-reset')
  }
}
/**
 * Pause one timer/task/source, or (no id) every user timer. A schedule
 * task's or orchestration's timers are named "<id>-trigger-N", not the
 * bare id, so the subsystem that owns the id is asked first. With no id
 * the breathing timer keeps running (TimeKeeper.pause() skips system
 * timers) and each subsystem pauses what is not a timer (live sockets).
 */
const pause = (id?: string): void => {
  if (id) {
    const owner = controlState.ownerOf(id)
    if (owner?.pause) owner.pause(id)
    else {
      // now the caller's pause: a branch waking up must not lift it
      suspension.release(id)
      TimeKeeper.pause(id)
    }
  } else {
    suspension.releaseAll()
    TimeKeeper.pause()
    for (const subsystem of controlState.subsystems()) subsystem.pause?.()
  }
  sensor.debug(id || 'system', 'info', 'system-pause')
}

const resume = (id?: string): void => {
  if (id) {
    const owner = controlState.ownerOf(id)
    if (owner?.resume) owner.resume(id)
    else if (suspension.isChannelSuspended(id)) {
      // stays paused until its branch wakes, which then resumes it
      if (timeline.get(id)?.status === 'paused') suspension.hold(id)
    } else TimeKeeper.resume(id)
  } else {
    TimeKeeper.resume()
    holdSuspendedTimers()
    for (const subsystem of controlState.subsystems()) subsystem.resume?.()
  }
  sensor.debug(id || 'system', 'info', 'system-resume')
}

/**
 * The engine's function set - see CyreCore above
 */
export const core: CyreCore = Object.freeze({
  init,
  initSync,
  action,
  on: subscribe,
  call,
  forget,
  resetPayload,
  clearPayloads,
  updateChannel,
  clear,
  reset,
  rearm,
  get: (id: string) => payloadState.get(id),
  hasChanged: (id: string, payload: ActionPayload) =>
    payloadState.hasChanged(id, payload),
  getPrevious: (id: string) => payloadState.getPrevious(id),
  getHistory: (id: string) => payloadState.getHistory(id),
  value: <T = ActionPayload>(id: string): T | undefined =>
    payloadState.getReq(id) as T | undefined,
  pause,
  resume,
  lock: () => {
    metricsState.lock()
    return {ok: true, message: 'System locked', payload: null}
  },
  unlock: () => {
    metricsState.unlock()
    return {ok: true, message: 'System unlocked', payload: null}
  },
  shutdown,
  getMetrics: (channelId?: string) => metricsState.getMetrics(channelId)
})

export default core
