// src/components/cyre-dispatch.ts
// Updated dispatch with proper payload flow and fixed waterfall execution

import {io, dispatchCounter} from '../context/state'
import {metricsStream} from '../context/metrics-stream'
import {
  ActionPayload,
  CyreResponse,
  IO,
  MultiHandlerResult
} from '../types/core'
import {MSG} from '../config/cyre-config'
import {sensor} from '../components/sensor'
import payloadState from '../context/payload-state'
import {getHandlers, hasListeners} from './cyre-on'
import {controlState} from '../context/control-state'

/*
      C.Y.R.E - D.I.S.P.A.T.C.H

      Fixed dispatch with proper payload flow:
      1. Save request payload just before dispatch (execution certain)
      2. Execute handlers with correct strategy
      3. Save response payload after execution complete
      4. FIXED: Waterfall execution now properly chains data between handlers
*/

/**
 * Main dispatch function with proper payload flow
 */
const isIntraLinkSignal = (
  value: unknown
): value is {id: string; payload?: ActionPayload} => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const id = (value as any).id
  if (typeof id !== 'string') return false
  // Only {id} or {id, payload} - checked without allocating a keys array
  // (this runs on every object a handler returns)
  for (const key in value as object) {
    if (key !== 'id' && key !== 'payload') return false
  }
  return io.get(id) !== undefined // only chain to a real, registered channel
}

const MAX_CHAIN_DEPTH = 10

/** Marks a handler return value as an explicit chain signal (v5) */
export const LINK: unique symbol = Symbol('cyre.link')

export interface LinkSignal {
  readonly id: string
  readonly payload?: ActionPayload
  readonly [LINK]: true
}

/**
 * v5 chaining: `return link('next/id', payload)` from a handler calls the
 * next channel. On v5 channels (intraLink: 'explicit', the default for
 * cyre.channel()) this is the only chain signal - a plain {id, payload}
 * return value is just data.
 */
export const link = (id: string, payload?: ActionPayload): LinkSignal =>
  Object.freeze({id, payload, [LINK]: true as const})

/** Is this a link(id, payload) chain signal? (For tests: assert that a
 *  handler chains, without calling the next channel.) */
export const isLink = (value: unknown): value is LinkSignal =>
  !!value && typeof value === 'object' && (value as any)[LINK] === true

/** A link that could not be followed: the handler ran, the chain did not */
const linkFailed = (response: CyreResponse, from: string, message: string, error: string): CyreResponse => {
  sensor.error(message, from, 'link')
  return {...response, ok: false, status: 'failed', message, error}
}

/**
 * The channel's declared `link`, applied to the handler's result:
 *   link: 'next/id'                       always chain there
 *   link: result => 'next/id' | undefined route by the result (undefined: no chain)
 *   link: result => link(id, payload)     route and reshape in one
 *   link: {to: 'next/id' | fn, map: fn}   route, and send map(result)
 * Returns the hop to take, nothing (no chain), or an error message.
 */
const declaredHop = (
  declared: NonNullable<IO['link']>,
  result: ActionPayload
): {id: string; payload: ActionPayload} | undefined | {error: string} => {
  const to = typeof declared === 'object' ? declared.to : declared
  const target = typeof to === 'function' ? to(result) : to
  if (target === undefined || target === null || target === false) return undefined
  if (isLink(target)) return {id: target.id, payload: target.payload}
  if (typeof target !== 'string' || target.length === 0) {
    return {error: `link must resolve to a channel id, link(id, payload) or undefined - got ${typeof target}`}
  }
  const payload = typeof declared === 'object' && declared.map ? declared.map(result) : result
  return {id: target, payload}
}

// app.ts registers callChained once at module load. A lazy dynamic import
// was used to break the cycle, but vitest's resetModules() can load a
// second app copy whose io is empty while isLinkSignal still reads the
// first - so chaining must use the same module instance as registration.
let chainCall:
  | ((
      id: string,
      payload: ActionPayload | undefined,
      depth: number
    ) => Promise<CyreResponse>)
  | undefined

export const registerCallChained = (
  fn: (
    id: string,
    payload: ActionPayload | undefined,
    depth: number
  ) => Promise<CyreResponse>
): void => {
  chainCall = fn
}

// `depth` is how many IntraLink hops led to the dispatch that produced
// `response`. It is threaded call -> dispatch -> followIntraLink -> call.
// It used to be passed as a literal 0 from every dispatch, so the "10
// hops" guard never fired: a cycle (a -> b -> a) recursed until the heap
// gave out.
const followIntraLink = async (
  action: IO,
  response: CyreResponse,
  depth: number
): Promise<CyreResponse> => {
  // `intraLink: false` on a channel turns the shape check off for it - for
  // a handler whose return value is domain data that happens to look like
  // {id} or {id, payload}
  if (!response.ok) return response
  // Hot path: a primitive result can only chain through a declared link
  const result = response.payload
  if (action.link === undefined && (result === null || typeof result !== 'object')) return response

  // Which hop, if any. A handler's own link() wins over the channel's
  // declared link; `intraLink: false` turns off return-value chaining but
  // not a declared link (that is configuration, not a shape guess).
  let hop: {id: string; payload: ActionPayload} | undefined
  let declared = false

  if (action.intraLink !== false && isLink(response.payload)) {
    hop = {id: response.payload.id, payload: response.payload.payload}
  } else if (action.intraLink !== false && action.intraLink !== 'explicit' && isIntraLinkSignal(response.payload)) {
    // v4 behavior (cyre/compat, or intraLink: true): {id, payload} chains
    hop = response.payload as {id: string; payload: ActionPayload}
  } else if (action.link !== undefined) {
    let resolved: ReturnType<typeof declaredHop>
    try {
      resolved = declaredHop(action.link, response.payload)
    } catch (error) {
      return linkFailed(
        response,
        action.id,
        `${action.id}: its link threw - ${error instanceof Error ? error.message : String(error)}`,
        'link-threw'
      )
    }
    if (resolved && 'error' in resolved) {
      return linkFailed(response, action.id, `${action.id}: ${resolved.error}`, 'link-invalid')
    }
    hop = resolved
    declared = true
  } else if (
    action.intraLink === 'explicit' &&
    isIntraLinkSignal(response.payload) &&
    controlState.firstTime(`link:${action.id}`)
  ) {
    // Migration aid: a v4-style {id, payload} return aimed at a real
    // channel is data on a v5 channel. Say so once per channel.
    sensor.warn(
      `${action.id} returned {id: '${(response.payload as any).id}', payload} - on v5 channels that is plain data. Return link(id, payload) to chain, declare link on the channel, or set intraLink: true.`
    )
  }

  if (!hop) return response

  // A link to a channel that does not exist is a wiring bug: fail loudly
  // instead of handing the link object back as if it were data. A target
  // under a held branch (branch.load) is not missing - chainCall goes
  // through call(), which loads the branch on first need.
  if (!io.get(hop.id) && !controlState.branchLoaderFor(hop.id)) {
    return linkFailed(
      response,
      action.id,
      `${action.id} links to "${hop.id}", which is not a registered channel`,
      'link-target-missing'
    )
  }

  // A chain this deep is almost always an accidental cycle (a -> b -> a).
  // Fail the hop so the cutoff reaches the root caller as ok: false
  // (error 'max-chain-depth') instead of resolving as a success.
  if (depth >= MAX_CHAIN_DEPTH) {
    return linkFailed(
      response,
      action.id,
      `IntraLink chain aborted after ${MAX_CHAIN_DEPTH} hops (possible cycle) at "${hop.id}"`,
      'max-chain-depth'
    )
  }

  const {id: nextId, payload: nextPayload} = hop

  if (!chainCall) {
    sensor.error(
      action.id,
      'IntraLink chain has no call entry - Cyre did not finish loading',
      'intra-link'
    )
    return response
  }

  const chainResult = await chainCall(nextId, nextPayload, depth + 1)

  const linked: CyreResponse = {
    ...response,
    metadata: {
      ...response.metadata,
      intraLink: {id: nextId, payload: nextPayload, ...(declared ? {declared: true} : {})},
      chainResult
    }
  }

  // A hop that FAILED fails the whole chain, so the root caller sees it
  // without digging through metadata.chainResult. The innermost message
  // and error code travel up unchanged (the hop already logged it), and
  // failedAt names the channel where it broke. Skipped, throttled and
  // rejected hops are outcomes, not failures, and leave the root ok.
  if (chainResult && chainResult.status === 'failed') {
    return {
      ...linked,
      ok: false,
      status: 'failed',
      message: chainResult.message,
      error: chainResult.error ?? 'link-chain-failed',
      metadata: {
        ...linked.metadata,
        failedAt: chainResult.metadata?.failedAt ?? nextId
      }
    }
  }
  return linked
}

// Race a handler-execution promise against a timeout, and ALWAYS clear the
// timeout once either side settles. FIX (v4.7.2): every multi-handler
// strategy below used a bare Promise.race([work, new Promise(setTimeout)])
// that never cleared its timer - so each parallel/sequential/waterfall/race
// dispatch left a live 10-15s timer behind it, even when the handlers
// finished in microseconds. Under load that was one pending timer per call
// (100k calls = 100k live timers), and it kept Node processes alive for up
// to dispatchTimeout after their last call. A timeout <= 0 means no limit.
const withTimeout = <T>(
  work: Promise<T>,
  timeout: number,
  label: string
): Promise<T> => {
  if (!(timeout > 0)) return work

  // one promise and one timer (Promise.race + finally allocated three
  // promises per call)
  return new Promise<T>((resolve, reject) => {
    const handle = setTimeout(
      () => reject(new Error(`${label} timeout after ${timeout}ms`)),
      timeout
    )
    work.then(
      value => {
        clearTimeout(handle)
        resolve(value)
      },
      error => {
        clearTimeout(handle)
        reject(error)
      }
    )
  })
}

// Run one handler so that a SYNCHRONOUS throw becomes a rejected promise.
// Without this, `handlers.map(h => h(payload))` threw out of the map
// itself the moment a non-async handler threw - the remaining handlers
// never ran and the whole dispatch reported a total failure.
const invoke = (handler: Function, payload: ActionPayload): Promise<any> => {
  try {
    return Promise.resolve(handler(payload))
  } catch (error) {
    return Promise.reject(error)
  }
}

// How many recent errors a channel keeps (see recordFailure below)
const MAX_CHANNEL_ERRORS = 10

// Success bookkeeping - reads the LIVE channel record. The dispatchers
// used to compute `(action._executionCount || 0) + 1` from the `action`
// object they were handed, which can be a stale copy (a timer callback
// armed before the channel was re-registered) - the count then stopped
// advancing.
const recordSuccess = (id: string, executionTime: number): void => {
  const live = io.get(id)
  if (!live) return
  io.touch(id, {
    _executionDuration: executionTime,
    _lastExecTime: Date.now(),
    _executionCount: (live._executionCount || 0) + 1
  })
  metricsStream.noteExecution(id, executionTime)
}

// Failure bookkeeping, shared by every dispatch strategy. `errors` is a
// bounded list of the most recent failures: it used to be copied and
// appended on every single failure with no limit (500 failures = 500
// entries and an O(n) copy each time). _errorCount carries the total.
// Multi-handler dispatch never recorded failures at all before - a channel
// whose parallel handlers all threw showed errorCount 0.
const recordFailure = (
  id: string,
  errorMessage: string,
  executionTime: number,
  failures = 1
): void => {
  const live = io.get(id)
  if (!live) return
  const errors = live.errors || []
  errors.push({timestamp: Date.now(), message: errorMessage})
  if (errors.length > MAX_CHANNEL_ERRORS) {
    errors.splice(0, errors.length - MAX_CHANNEL_ERRORS)
  }
  io.touch(id, {
    _executionDuration: executionTime,
    _errorCount: (live._errorCount || 0) + failures,
    errors
  })
  metricsStream.noteError(id, errorMessage, executionTime)
}

const reasonMessage = (reason: unknown): string =>
  reason instanceof Error ? reason.message : String(reason)

export const useDispatch = async (
  action: IO,
  payload?: ActionPayload,
  // IntraLink hop depth of this dispatch - see followIntraLink
  chainDepth = 0
): Promise<CyreResponse> => {
  const startTime = performance.now()
  // A number, not a formatted string: the id-timestamp-suffix string this
  // used to build on every dispatch was never read anywhere. The sequence
  // alone identifies the dispatch within the process.
  const correlationId = String(dispatchCounter.next())

  try {
    // Get handlers using array-based storage
    let handlers = getHandlers(action.id)

    // v5 held channel: nobody is listening yet and the channel names a
    // loader (e.g. a panel created on first open). Run it once - it
    // registers the handlers - then dispatch THIS call to them. No second
    // call, so throttle/debounce/pipe are not applied twice. Suspended
    // listeners are still registered: they do not trigger the loader.
    if (
      handlers.length === 0 &&
      typeof action.load === 'function' &&
      !hasListeners(action.id)
    ) {
      const loaded = await controlState.runLoader(action.load)
      if (!loaded.ok) {
        const message = `Loading handlers for ${action.id} failed: ${loaded.error}`
        sensor.error(message, action.id)
        return {ok: false, payload: null, message, error: loaded.error, status: 'failed'}
      }
      handlers = getHandlers(action.id)
    }

    // State channel with nobody listening: holding the value IS the job -
    // store it (req, and res so existing cyre.get(id).res.payload readers
    // see it too) and answer with it, no "no subscriber" error
    if (handlers.length === 0 && action._isState) {
      const value = payload !== undefined ? payload : action.payload
      payloadState.setReq(action.id, value, correlationId, action._history)
      const stateResponse: CyreResponse = {
        ok: true,
        payload: value,
        message: MSG.OPERATION_SUCCESSFUL,
        status: 'executed'
      }
      payloadState.setRes(action.id, stateResponse, correlationId)
      return stateResponse
    }

    // Everyone on the channel is suspended: a deliberate state, not a
    // missing subscriber - no error is logged and retry leaves it alone
    if (handlers.length === 0 && hasListeners(action.id)) {
      return {
        ok: false,
        payload: null,
        message: `Skipped: every listener on ${action.id} is suspended`,
        status: 'skipped'
      }
    }

    if (handlers.length === 0) {
      const error = `${MSG.DISPATCH_NO_SUBSCRIBER} ${action.id}`
      sensor.error(error, action.id)

      const errorResponse: CyreResponse = {
        ok: false,
        payload: null,
        message: error,
        status: 'failed'
      }

      // Save error response to payload state
      // payloadState.setResponse(action.id, errorResponse, correlationId)
      return errorResponse
    }

    // STEP 1: Save request payload just before dispatch (execution is certain)
    const requestPayload = payload !== undefined ? payload : action.payload
    // keepPayload: false (compile-pipeline.ts's _keepPayload, default true)
    // skips holding a reference to the payload itself - touchReq() still
    // bumps requestCount/status so cyre.get() keeps reporting activity,
    // it just doesn't copy a (possibly huge, one-off) payload into
    // payload-state for a channel that has no use for it later.
    if (action._keepPayload === false) {
      payloadState.touchReq(action.id, 'call')
    } else {
      payloadState.setReq(action.id, requestPayload, 'call', action._history)
    }

    // STEP 2: Execute handlers based on strategy - FIXED ROUTING
    // handlers.length is the source of truth for whether a channel is
    // multi-handler. The cached _executionOperator (cyre-on.ts) can be
    // stale - e.g. a channel re-registered via cyre.action() after its
    // handlers were added - and a stale 'single' used to silently run only
    // handlers[0] and drop the rest. One comparison, so it stays on the hot
    // path as a safety net behind cyre-actions.ts's re-optimization.
    let executionOperator = action._executionOperator || 'single'
    if (executionOperator === 'single' && handlers.length > 1) {
      executionOperator =
        action.dispatch && action.dispatch !== 'single'
          ? action.dispatch
          : 'parallel'
    }
    let response: CyreResponse

    switch (executionOperator) {
      case 'single':
        response = await executeSingleHandler(
          action,
          handlers[0],
          requestPayload
        )
        break

      case 'parallel':
        const parallelResult = await executeParallelHandlers(
          action,
          handlers,
          requestPayload
        )
        response = convertMultiHandlerResult(parallelResult)
        break

      case 'sequential':
        const sequentialResult = await executeSequentialHandlers(
          action,
          handlers,
          requestPayload
        )
        response = convertMultiHandlerResult(sequentialResult)
        break

      case 'race':
        const raceResult = await executeRaceHandlers(
          action,
          handlers,
          requestPayload
        )
        response = convertMultiHandlerResult(raceResult)
        break

      case 'waterfall':
        const waterfallResult = await executeWaterfallHandlers(
          action,
          handlers,
          requestPayload
        )
        response = convertMultiHandlerResult(waterfallResult)
        break

      default:
        sensor.warn(
          `Unknown execution operator: ${executionOperator}, falling back to single`
        )
        response = await executeSingleHandler(
          action,
          handlers[0],
          requestPayload
        )
        break
    }

    // STEP 3: Save response payload after execution complete
    if (action._keepPayload === false) {
      payloadState.touchRes(action.id, response, correlationId)
    } else {
      payloadState.setRes(action.id, response, correlationId)
    }

    return await followIntraLink(action, response, chainDepth)
  } catch (dispatchError) {
    const errorMessage =
      dispatchError instanceof Error
        ? dispatchError.message
        : String(dispatchError)
    const totalTime = performance.now() - startTime

    sensor.error(action.id, errorMessage, 'dispatch-exception')

    const errorResponse: CyreResponse = {
      ok: false,
      payload: null,
      message: `Dispatch failed: ${errorMessage}`,
      error: true,
      status: 'failed',
      metadata: {
        executionOperator: action._executionOperator || 'unknown',
        handlerCount: 0,
        executionTime: totalTime,
        hasTimeout: false
      }
    }

    // Save error response to payload state
    if (action._keepPayload === false) {
      payloadState.touchRes(action.id, errorResponse, correlationId)
    } else {
      payloadState.setRes(action.id, errorResponse, correlationId)
    }
    return errorResponse
  }
}

/**
 * Ultra-fast single handler execution
 */
const executeSingleHandler = async (
  action: IO,
  handler: Function,
  payload: ActionPayload
): Promise<CyreResponse> => {
  const startTime = performance.now()
  // Only set when the channel declares `dispatchTimeout` itself (see
  // preAnalyzeExecution in cyre-on.ts) - no default, so an ordinary
  // single-handler channel still awaits its handler directly with no
  // timer. It used to be ignored here altogether: a hung handler hung
  // cyre.call() forever even with dispatchTimeout configured.
  const timeout = action._dispatchTimeout

  try {
    // A timeout can only fire on a handler that returns a promise: a
    // synchronous result (or throw, caught below) needs no timer at all.
    const returned = handler(payload)
    const result =
      timeout && returned && typeof returned.then === 'function'
        ? await withTimeout(Promise.resolve(returned), timeout, 'Handler execution')
        : await returned
    const executionTime = performance.now() - startTime

    recordSuccess(action.id, executionTime)

    return {
      ok: true,
      payload: result,
      message: MSG.OPERATION_SUCCESSFUL,
      status: 'executed',
      metadata: {
        executionOperator: 'single',
        handlerCount: 1,
        executionTime,
        hasTimeout: !!timeout
      }
    }
  } catch (error) {
    const executionTime = performance.now() - startTime
    const errorMessage = error instanceof Error ? error.message : String(error)

    recordFailure(action.id, errorMessage, executionTime)
    sensor.error(action.id, errorMessage, 'single-handler-execution')

    return {
      ok: false,
      payload: null,
      message: `Handler execution failed: ${errorMessage}`,
      error: true,
      status: 'failed',
      metadata: {
        executionOperator: 'single',
        handlerCount: 1,
        executionTime,
        hasTimeout: !!timeout
      }
    }
  }
}

/**
 * Convert MultiHandlerResult to CyreResponse
 */
const convertMultiHandlerResult = (
  result: MultiHandlerResult
): CyreResponse => {
  return {
    ok: result.ok,
    payload: result.payload,
    message: result.message,
    error: !result.ok,
    status: result.ok ? 'executed' : 'failed',
    metadata: result.metadata
  }
}

/**
 * Waterfall execution with proper payload chaining.
 *
 * FIX: previously, the per-handler catch block only did anything when
 * errorStrategy === 'fail-fast' (it threw); for every other strategy the
 * error was silently dropped - not logged, not counted in failedHandlers,
 * and the final response still reported ok: true and "completed through N
 * handlers" even though a handler threw partway through. Sequential and
 * parallel dispatch both correctly track per-handler failures; waterfall
 * now does too, via the same successfulHandlers/failedHandlers accounting
 * they use, and the same `ok: successful > 0 || errorStrategy === 'continue'`
 * rule parallel/sequential already apply.
 */
const executeWaterfallHandlers = async (
  action: IO,
  handlers: Function[],
  payload: ActionPayload
): Promise<MultiHandlerResult> => {
  const startTime = performance.now()
  const timeout = action._dispatchTimeout || 15000
  const errorStrategy = action._errorStrategy || 'fail-fast'

  try {
    const executeWaterfall = async () => {
      let currentPayload = payload
      let successfulHandlers = 0
      const handlerErrors: string[] = []

      for (let i = 0; i < handlers.length; i++) {
        try {
          // 🔍 CRITICAL: Execute handler with current payload
          const handlerResult = await handlers[i](currentPayload)

          currentPayload = handlerResult
          successfulHandlers++
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : String(error)

          if (errorStrategy === 'fail-fast') {
            throw new Error(
              `Waterfall execution failed at handler ${i + 1}: ${errorMessage}`
            )
          }

          // Non-fail-fast: don't let this failure vanish silently. Log it
          // and count it - currentPayload deliberately stays at its last
          // successful value, so the next handler in the chain still gets
          // sensible input instead of this handler's thrown error.
          handlerErrors.push(`handler ${i + 1}: ${errorMessage}`)
          sensor.error(action.id, errorMessage, `waterfall-handler-${i + 1}`)
        }
      }

      return {currentPayload, successfulHandlers, handlerErrors}
    }

    const waterfallOutcome = await withTimeout(
      executeWaterfall(),
      timeout,
      'Waterfall execution'
    )

    const {currentPayload, successfulHandlers, handlerErrors} = waterfallOutcome
    const executionTime = performance.now() - startTime

    // ok needs at least one handler to have succeeded. 'continue' only
    // means "keep running the remaining handlers after a failure" - it
    // used to also force ok: true, so a dispatch where EVERY handler threw
    // came back as a success with a null payload.
    const isSuccess = successfulHandlers > 0

    if (isSuccess) recordSuccess(action.id, executionTime)
    if (handlerErrors.length > 0) {
      recordFailure(
        action.id,
        handlerErrors[handlerErrors.length - 1],
        executionTime,
        handlerErrors.length
      )
    }

    return {
      ok: isSuccess,
      payload: isSuccess ? currentPayload : null,
      message:
        handlerErrors.length === 0
          ? `Waterfall execution completed through ${handlers.length} handlers`
          : `${successfulHandlers}/${handlers.length} handlers succeeded`,
      metadata: {
        executionOperator: 'waterfall',
        handlerCount: handlers.length,
        strategy: errorStrategy,
        collectStrategy: 'last',
        executionTime,
        hasTimeout: timeout > 0
      },
      successfulHandlers,
      failedHandlers: handlerErrors.length
    }
  } catch (error) {
    const executionTime = performance.now() - startTime
    const errorMessage = error instanceof Error ? error.message : String(error)

    recordFailure(action.id, errorMessage, executionTime)
    sensor.error(action.id, errorMessage, 'waterfall-execution')

    return {
      ok: false,
      payload: null,
      message: `Waterfall execution failed: ${errorMessage}`,
      metadata: {
        executionOperator: 'waterfall',
        handlerCount: handlers.length,
        strategy: errorStrategy,
        collectStrategy: 'last',
        executionTime,
        hasTimeout: timeout > 0
      },
      successfulHandlers: 0,
      failedHandlers: handlers.length
    }
  }
}

/**
 * Parallel execution for multiple handlers
 */
const executeParallelHandlers = async (
  action: IO,
  handlers: Function[],
  payload: ActionPayload
): Promise<MultiHandlerResult> => {
  const startTime = performance.now()
  const timeout = action._dispatchTimeout || 10000
  const errorStrategy = action._errorStrategy || 'continue'
  const collectStrategy = action._collectStrategy || 'last'

  try {
    const results = await withTimeout(
      Promise.allSettled(handlers.map(h => invoke(h, payload))),
      timeout,
      'Parallel execution'
    )
    const executionTime = performance.now() - startTime

    const successful = results.filter(r => r.status === 'fulfilled')
    const failed = results.filter(r => r.status === 'rejected')

    if (failed.length > 0 && errorStrategy === 'fail-fast') {
      const firstError = failed[0] as PromiseRejectedResult
      throw new Error(reasonMessage(firstError.reason))
    }

    let finalPayload: any
    switch (collectStrategy) {
      case 'first':
        finalPayload =
          successful.length > 0
            ? (successful[0] as PromiseFulfilledResult<any>).value
            : null
        break
      case 'last':
        finalPayload =
          successful.length > 0
            ? (successful[successful.length - 1] as PromiseFulfilledResult<any>)
                .value
            : null
        break
      case 'all':
        finalPayload = successful.map(
          r => (r as PromiseFulfilledResult<any>).value
        )
        break
      default:
        finalPayload =
          successful.length > 0
            ? (successful[successful.length - 1] as PromiseFulfilledResult<any>)
                .value
            : null
    }

    // See the note in executeWaterfallHandlers: ok means at least one
    // handler succeeded, whatever the error strategy
    const isSuccess = successful.length > 0

    if (isSuccess) recordSuccess(action.id, executionTime)
    if (failed.length > 0) {
      recordFailure(
        action.id,
        reasonMessage((failed[failed.length - 1] as PromiseRejectedResult).reason),
        executionTime,
        failed.length
      )
    }

    return {
      ok: isSuccess,
      payload: finalPayload,
      message:
        failed.length === 0
          ? MSG.EXECUTION_SUCCESSFUL
          : `${successful.length}/${handlers.length} handlers succeeded`,
      metadata: {
        executionOperator: 'parallel',
        handlerCount: handlers.length,
        strategy: errorStrategy,
        collectStrategy,
        executionTime,
        hasTimeout: timeout > 0
      },
      individualResults: collectStrategy === 'all' ? results : undefined,
      successfulHandlers: successful.length,
      failedHandlers: failed.length
    }
  } catch (error) {
    const executionTime = performance.now() - startTime
    const errorMessage = error instanceof Error ? error.message : String(error)

    // Timeout or fail-fast (per-handler failures under 'continue' were
    // already recorded above and never reach this catch)
    recordFailure(action.id, errorMessage, executionTime)
    sensor.error(action.id, errorMessage, 'parallel-execution')

    return {
      ok: false,
      payload: null,
      message: `Parallel execution failed: ${errorMessage}`,
      metadata: {
        executionOperator: 'parallel',
        handlerCount: handlers.length,
        strategy: errorStrategy,
        collectStrategy,
        executionTime,
        hasTimeout: timeout > 0
      },
      successfulHandlers: 0,
      failedHandlers: handlers.length
    }
  }
}

/**
 * Sequential execution for multiple handlers
 */
const executeSequentialHandlers = async (
  action: IO,
  handlers: Function[],
  payload: ActionPayload
): Promise<MultiHandlerResult> => {
  const startTime = performance.now()
  const timeout = action._dispatchTimeout || 15000
  const errorStrategy = action._errorStrategy || 'continue'
  const collectStrategy = action._collectStrategy || 'last'

  const results: any[] = []
  const errors: string[] = []
  let successfulHandlers = 0

  try {
    const executeSequentialWithTimeout = async () => {
      for (let i = 0; i < handlers.length; i++) {
        try {
          const result = await handlers[i](payload)
          results.push(result)
          successfulHandlers++
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : String(error)
          errors.push(errorMessage)

          if (errorStrategy === 'fail-fast') {
            throw new Error(
              `Sequential execution failed at handler ${i + 1}: ${errorMessage}`
            )
          }
        }
      }
      return results
    }

    await withTimeout(
      executeSequentialWithTimeout(),
      timeout,
      'Sequential execution'
    )

    const executionTime = performance.now() - startTime

    // Collect results based on strategy
    let finalPayload: any
    switch (collectStrategy) {
      case 'first':
        finalPayload = results.length > 0 ? results[0] : null
        break
      case 'last':
        finalPayload = results.length > 0 ? results[results.length - 1] : null
        break
      case 'all':
        finalPayload = results
        break
      default:
        finalPayload = results.length > 0 ? results[results.length - 1] : null
    }

    const isSuccess = successfulHandlers > 0

    if (isSuccess) recordSuccess(action.id, executionTime)
    if (errors.length > 0) {
      recordFailure(
        action.id,
        errors[errors.length - 1],
        executionTime,
        errors.length
      )
    }

    return {
      ok: isSuccess,
      payload: finalPayload,
      message:
        errors.length === 0
          ? MSG.EXECUTION_SUCCESSFUL
          : `${successfulHandlers}/${handlers.length} handlers succeeded`,
      metadata: {
        executionOperator: 'sequential',
        handlerCount: handlers.length,
        strategy: errorStrategy,
        collectStrategy,
        executionTime,
        hasTimeout: timeout > 0
      },
      individualResults: collectStrategy === 'all' ? results : undefined,
      successfulHandlers,
      failedHandlers: errors.length
    }
  } catch (error) {
    const executionTime = performance.now() - startTime
    const errorMessage = error instanceof Error ? error.message : String(error)

    recordFailure(action.id, errorMessage, executionTime)
    sensor.error(action.id, errorMessage, 'sequential-execution')

    return {
      ok: false,
      payload: null,
      message: `Sequential execution failed: ${errorMessage}`,
      metadata: {
        executionOperator: 'sequential',
        handlerCount: handlers.length,
        strategy: errorStrategy,
        collectStrategy,
        executionTime,
        hasTimeout: timeout > 0
      },
      successfulHandlers,
      failedHandlers: handlers.length - successfulHandlers
    }
  }
}

/**
 * Race execution - first SUCCESSFUL result wins.
 *
 * This used Promise.race, which settles with whichever handler settles
 * first - including a rejection. A handler that failed fast beat a handler
 * that would have succeeded a moment later, and the call came back as a
 * failure. It now resolves with the first handler to fulfil, and fails
 * only when every handler has failed (or the timeout hits).
 */
const firstFulfilled = (promises: Promise<any>[]): Promise<any> =>
  new Promise((resolve, reject) => {
    const reasons: string[] = []
    let pending = promises.length
    if (pending === 0) reject(new Error('No handlers to race'))
    promises.forEach((promise, index) => {
      promise.then(resolve, reason => {
        reasons[index] = reasonMessage(reason)
        if (--pending === 0) {
          reject(new Error(`all handlers failed (${reasons.join('; ')})`))
        }
      })
    })
  })

const executeRaceHandlers = async (
  action: IO,
  handlers: Function[],
  payload: ActionPayload
): Promise<MultiHandlerResult> => {
  const startTime = performance.now()
  const timeout = action._dispatchTimeout || 5000 // Shorter default for race

  try {
    const result = await withTimeout(
      firstFulfilled(handlers.map(h => invoke(h, payload))),
      timeout,
      'Race execution'
    )

    const executionTime = performance.now() - startTime

    recordSuccess(action.id, executionTime)

    return {
      ok: true,
      payload: result,
      message: `Race execution completed - first handler won`,
      metadata: {
        executionOperator: 'race',
        handlerCount: handlers.length,
        strategy: 'continue',
        collectStrategy: 'first',
        executionTime,
        hasTimeout: timeout > 0
      },
      successfulHandlers: 1,
      failedHandlers: 0
    }
  } catch (error) {
    const executionTime = performance.now() - startTime
    const errorMessage = error instanceof Error ? error.message : String(error)

    recordFailure(action.id, errorMessage, executionTime)
    sensor.error(action.id, errorMessage, 'race-execution')

    return {
      ok: false,
      payload: null,
      message: `Race execution failed: ${errorMessage}`,
      metadata: {
        executionOperator: 'race',
        handlerCount: handlers.length,
        strategy: 'continue',
        collectStrategy: 'first',
        executionTime,
        hasTimeout: timeout > 0
      },
      successfulHandlers: 0,
      failedHandlers: handlers.length
    }
  }
}
