// src/components/cyre-on.ts
// Pure handler registration system - order agnostic

import {controlState} from '../context/control-state'
import {MSG} from '../config/cyre-config'
import {payloadState} from '../context/payload-state'
import {subscribers, io, suspension} from '../context/state'
import type {
  EventHandler,
  ListenerHandle,
  ListenerOptions,
  ListenerRecord,
  ResumeOptions,
  SubscriptionResponse,
  IO,
  ExecutionOperator
} from '../types/core'
import {sensor} from './sensor'

/*

      C.Y.R.E - O.N

      Pure handler management system:
      1. Subscribe to ACTION IDs, not types
      2. Store handlers independently of action existence
      3. Optimize execution when actions are available
      4. Allow registration in any order
      5. Suspend / resume a listener without losing its registration

*/

interface SubscriptionError {
  code: string
  message: string
  details?: unknown
}

type SubscriptionResult = {
  ok: boolean
  message: string
  error?: SubscriptionError
  channelId?: string
}

// Fix for determineExecutionOperator in src/components/cyre-on.ts
// Replace the existing function with this corrected version

// Smart execution operator selection logic - FIXED
const determineExecutionOperator = (
  declaredDispatch: ExecutionOperator | undefined,
  handlerCount: number
): ExecutionOperator => {
  // SMART RULE: Always use single for one handler (override user declaration)
  if (handlerCount <= 1) {
    return 'single' // Maximum performance for single handler
  }

  // Multiple handlers - respect user preference or default to parallel
  switch (declaredDispatch) {
    case 'sequential':
      return 'sequential'
    case 'waterfall':
      return 'waterfall' // 🔧 FIXED: Return waterfall instead of sequential
    case 'race':
      return 'race'
    case 'single':
      return 'parallel' // Upgrade single to parallel for multiple handlers
    case 'parallel':
    default:
      return 'parallel' // Default for multiple handlers
  }
}

// Pre-analyze and assign execution configuration
const preAnalyzeExecution = (
  action: IO | null,
  handlerCount: number
): Partial<IO> => {
  const executionOperator = determineExecutionOperator(
    action?.dispatch,
    handlerCount
  )

  // Pre-compile execution configuration for hot path
  const executionConfig: Partial<IO> = {
    _executionOperator: executionOperator,
    _handlerCount: handlerCount,
    _errorStrategy: action?.errorStrategy || 'continue',
    _collectStrategy: action?.collectResults || 'last',
    _dispatchTimeout: action?.dispatchTimeout || 10000
  }

  // Performance optimizations based on execution operator
  if (executionOperator === 'single') {
    // Single handler - disable multi-handler specific settings
    executionConfig._errorStrategy = 'continue' // Not applicable
    executionConfig._collectStrategy = 'last' // Not applicable
    // No DEFAULT timeout for a single handler (it is awaited directly, with
    // no timer, on the fast path) - but a dispatchTimeout the channel
    // declares itself is honoured. It used to be dropped here, so a hung
    // handler hung cyre.call() forever even with dispatchTimeout set.
    executionConfig._dispatchTimeout = action?.dispatchTimeout || undefined
  }

  return executionConfig
}

/**
 * Validate subscriber configuration
 */
const validateSubscriber = (
  id: string,
  handler: EventHandler,
  name?: string
): SubscriptionResult => {
  if (!id || typeof id !== 'string') {
    return {
      ok: false,
      message: MSG.CHANNEL_INVALID_TYPE,
      error: {
        code: 'INVALID_ACTION_ID',
        message: `Action ID must be a non-empty string, received: ${id}`
      }
    }
  }

  if (typeof handler !== 'function') {
    return {
      ok: false,
      message: MSG.SUBSCRIPTION_INVALID_HANDLER,
      error: {
        code: 'INVALID_HANDLER',
        message: 'Event handler must be a function'
      }
    }
  }

  if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
    const message = 'Listener name must be a non-empty string'
    return {ok: false, message, error: {code: 'INVALID_LISTENER_NAME', message}}
  }

  return {
    ok: true,
    message: MSG.SUBSCRIPTION_SUCCESS_SINGLE,
    channelId: id.trim()
  }
}

type Suspender = 'selfSuspended' | 'controlSuspended'

const findListener = (
  channelId: string,
  listenerId: string
): ListenerRecord | undefined =>
  subscribers
    .get(channelId)
    ?.listeners.find(listener => listener.id === listenerId)

const isSuspended = (listener: ListenerRecord): boolean =>
  listener.selfSuspended || listener.controlSuspended

/** Store a channel's listeners and re-optimize its execution strategy */
const storeListeners = (
  channelId: string,
  listeners: ListenerRecord[]
): void => {
  listeners.length === 0
    ? subscribers.forget(channelId)
    : subscribers.set({id: channelId, listeners})
  optimizeActionIfExists(channelId)
}

const patchListener = (
  channelId: string,
  listenerId: string,
  patch: Partial<Record<Suspender, boolean>>
): ListenerRecord | undefined => {
  const current = findListener(channelId, listenerId)
  if (!current) return undefined
  const next = {...current, ...patch}
  if (
    next.selfSuspended === current.selfSuspended &&
    next.controlSuspended === current.controlSuspended
  ) {
    return current
  }
  storeListeners(
    channelId,
    subscribers
      .get(channelId)!
      .listeners.map(listener => (listener === current ? next : listener))
  )
  return next
}

/** resume({latest: true}): run one listener with a state channel's value */
const deliverLatest = (channelId: string, listener: ListenerRecord): void => {
  if (!io.get(channelId)?._isState) {
    sensor.warn(
      `resume({latest: true}) on ${listener.id} ignored: only a state: true channel holds a current value`
    )
    return
  }
  const value = payloadState.getReq(channelId)
  if (value === undefined) return
  const failed = (error: unknown): void => {
    sensor.error(
      channelId,
      `Listener ${listener.id} failed on resume: ${
        error instanceof Error ? error.message : String(error)
      }`,
      'cyre-on'
    )
  }
  try {
    Promise.resolve(listener.handler(value)).catch(failed)
  } catch (error) {
    failed(error)
  }
}

const suspendListener = (
  channelId: string,
  listenerId: string,
  by: Suspender
): boolean => patchListener(channelId, listenerId, {[by]: true}) !== undefined

/** true when the listener is active afterwards */
const resumeListener = (
  channelId: string,
  listenerId: string,
  patch: Partial<Record<Suspender, boolean>>,
  options?: ResumeOptions
): boolean => {
  const before = findListener(channelId, listenerId)
  const after = patchListener(channelId, listenerId, patch)
  // a suspended branch keeps the listener asleep whatever its own flags say
  if (!before || !after || isSuspended(after)) return false
  if (suspension.isChannelSuspended(channelId)) return false
  if (options?.latest && isSuspended(before)) deliverLatest(channelId, after)
  return true
}

const removeListener = (channelId: string, listenerId: string): boolean => {
  if (!findListener(channelId, listenerId)) return false
  storeListeners(
    channelId,
    subscribers
      .get(channelId)!
      .listeners.filter(listener => listener.id !== listenerId)
  )
  return true
}

/** a branch suspend or resume changed which channels have active handlers */
export const refreshListeners = (): void => {
  for (const {id, listeners, handlers} of subscribers.getAll()) {
    const expected = suspension.isChannelSuspended(id)
      ? 0
      : listeners.filter(listener => !isSuspended(listener)).length
    if (handlers.length !== expected) storeListeners(id, listeners)
  }
}

/** branch resume({latest: true}): current value to a state channel's listeners */
export const deliverCurrent = (channelId: string): void => {
  if (!io.get(channelId)?._isState) return
  for (const listener of subscribers.get(channelId)?.listeners || []) {
    if (!isSuspended(listener)) deliverLatest(channelId, listener)
  }
}

const suspendedBy = (
  listener: ListenerRecord
): ListenerHandle['suspendedBy'] =>
  listener.selfSuspended && listener.controlSuspended
    ? 'both'
    : listener.controlSuspended
      ? 'control'
      : listener.selfSuspended
        ? 'self'
        : undefined

/**
 * control.listeners(id?, name?): the listeners of one channel, or of all.
 * control and the listener each hold their own suspend flag, so control
 * lifting its suspend does not wake a listener that suspended itself.
 * @param live - false once the control handle that asked has been retired
 */
export const listListeners = (
  channelId?: string,
  name?: string,
  live: () => boolean = () => true
): ListenerHandle[] => {
  const entries =
    channelId === undefined
      ? subscribers.getAll()
      : [subscribers.get(channelId)]
  return entries.flatMap(entry =>
    !entry
      ? []
      : entry.listeners
          .filter(listener => name === undefined || listener.name === name)
          .map(listener =>
            Object.freeze({
              id: listener.id,
              channel: entry.id,
              name: listener.name,
              suspended: isSuspended(listener),
              suspendedBy: suspendedBy(listener),
              suspend: () =>
                live() &&
                suspendListener(entry.id, listener.id, 'controlSuspended'),
              resume: options =>
                live() &&
                resumeListener(
                  entry.id,
                  listener.id,
                  options?.force
                    ? {controlSuspended: false, selfSuspended: false}
                    : {controlSuspended: false},
                  options
                ),
              unsubscribe: () => live() && removeListener(entry.id, listener.id)
            } satisfies ListenerHandle)
          )
  )
}

/**
 * Add single subscriber - pure handler registration
 */
const addSingleSubscriber = (
  id: string,
  handler: EventHandler,
  options?: ListenerOptions
): SubscriptionResponse => {
  try {
    const validation = validateSubscriber(id, handler, options?.name)
    if (!validation.ok || !validation.channelId) {
      sensor.error(validation.error || validation.message)
      return {
        ok: false,
        message: validation.message
      }
    }

    const {channelId} = validation

    const existing = subscribers.get(channelId)?.listeners || []

    // Check for duplicate handlers - a suspended one is still registered
    const duplicate = existing.find(listener => listener.handler === handler)
    if (duplicate) {
      sensor.warn(
        `DUPLICATE HANDLER DETECTED: identical handler already registered for channel "${channelId}"${
          isSuspended(duplicate) ? ' (suspended - resume it instead)' : ''
        }`
      )
      return {ok: false, message: 'Duplicate handler registration prevented'}
    }

    const listenerId = subscribers.nextListenerId(channelId)
    subscribers.set({
      id: channelId,
      listeners: [
        ...existing,
        {
          id: listenerId,
          name: options?.name,
          handler,
          selfSuspended: false,
          controlSuspended: false
        }
      ]
    })
    // the active handlers: what the execution strategy depends on
    const newHandlerCount = getHandlers(channelId).length

    // OPTIMIZATION: Update action configuration if it exists
    const currentAction = io.get(channelId)
    if (currentAction) {
      // PRE-ANALYZE: Determine optimal execution configuration
      const executionConfig = preAnalyzeExecution(
        currentAction,
        newHandlerCount
      )

      // Patch the execution configuration onto the stored record IN PLACE.
      // This used to store a fresh copy (io.set({...currentAction})), which
      // left every reference to the previous record - a timer callback, a
      // call() already past its io.get() - reading a stale object.
      io.touch(channelId, executionConfig)
    }

    return {
      ok: true,
      message: MSG.SUBSCRIPTION_SUCCESS_SINGLE,
      // All bound to this one registration by its listener id, not by the
      // function: an old handle cannot touch a later on() of the same
      // handler.
      id: listenerId,
      unsubscribe: () => removeListener(channelId, listenerId),
      suspend: () => suspendListener(channelId, listenerId, 'selfSuspended'),
      resume: resumeOptions =>
        resumeListener(
          channelId,
          listenerId,
          {selfSuspended: false},
          resumeOptions
        ),
      metadata: {
        handlerCount: newHandlerCount,
        executionOperator: currentAction
          ? preAnalyzeExecution(currentAction, newHandlerCount)
              ._executionOperator
          : 'single',
        optimized: !!currentAction
      }
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    sensor.error(`Subscription failed: ${errorMessage}`)
    sensor.error('subscription-error', errorMessage, 'cyre-on')

    return {
      ok: false,
      message: `Subscription failed: ${errorMessage}`
    }
  }
}

/**
 * Add multiple subscribers with batch processing
 */
const addMultipleSubscribers = (
  subscriptions: Array<{id: string; handler: EventHandler; name?: string}>
): SubscriptionResponse => {
  const results: SubscriptionResponse[] = []

  try {
    for (const subscription of subscriptions) {
      const result = addSingleSubscriber(
        subscription.id,
        subscription.handler,
        subscription
      )
      results.push(result)
    }

    const successful = results.filter(r => r.ok).length
    const failed = results.length - successful

    return {
      ok: failed === 0,
      message:
        failed === 0
          ? MSG.SUBSCRIPTION_SUCCESS_MULTIPLE
          : `${successful}/${results.length} subscriptions successful`,
      metadata: {
        total: results.length,
        successful,
        failed,
        results
      }
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    sensor.error(`Batch subscription failed: ${errorMessage}`)

    return {
      ok: false,
      message: `Batch subscription failed: ${errorMessage}`
    }
  }
}

/**
 * Optimize existing action when handlers change
 */
export const optimizeActionIfExists = (actionId: string): void => {
  const handlers = subscribers.get(actionId)?.handlers
  const action = io.get(actionId)
  if (action) {
    // handlers may be gone entirely (last one just unsubscribed) - the
    // record still has to drop back to 'single'/0
    io.touch(actionId, preAnalyzeExecution(action, handlers?.length || 0))
  }
}

/** Is anyone registered on this channel, suspended or not? */
export const hasListeners = (actionId: string): boolean =>
  subscribers.get(actionId) !== undefined

/**
 * Get active handlers for execution (used by dispatch)
 */
export const getHandlers = (actionId: string): EventHandler[] =>
  subscribers.get(actionId)?.handlers || []

/**
 * Remove handler and re-optimize execution strategy
 */
export const removeHandler = (
  actionId: string,
  handler: EventHandler
): boolean => {
  const listener = subscribers
    .get(actionId)
    ?.listeners.find(entry => entry.handler === handler)
  return listener ? removeListener(actionId, listener.id) : false
}

/**
 * Get handler statistics for debugging
 */
export const getHandlerStats = (actionId?: string) => {
  if (actionId) {
    const handlers = subscribers.get(actionId)?.handlers ?? []
    const action = io.get(actionId)
    return {
      actionId,
      handlerCount: handlers.length,
      executionOperator: action?._executionOperator,
      errorStrategy: action?._errorStrategy,
      collectStrategy: action?._collectStrategy,
      actionExists: !!action
    }
  }

  // Return stats for all actions
  const stats = subscribers.getAll().map(subscriber => {
    const action = io.get(subscriber.id)
    return {
      actionId: subscriber.id,
      handlerCount: subscriber.handlers.length,
      executionOperator: action?._executionOperator,
      errorStrategy: action?._errorStrategy,
      collectStrategy: action?._collectStrategy,
      actionExists: !!action
    }
  })

  return {
    totalChannels: stats.length,
    totalHandlers: stats.reduce((sum, s) => sum + s.handlerCount, 0),
    channelsWithActions: stats.filter(s => s.actionExists).length,
    orphanedHandlers: stats.filter(s => !s.actionExists).length,
    channels: stats
  }
}

/**
 * Main subscription function with intelligent routing
 */
export const subscribe = (
  idOrSubscriptions:
    | string
    | Array<{id: string; handler: EventHandler; name?: string}>,
  handler?: EventHandler,
  options?: ListenerOptions
): SubscriptionResponse => {
  // Registration gate: system state plus the lock of the node each
  // channel belongs to (v5 lock tree, context/control-state.ts)
  const ids = Array.isArray(idOrSubscriptions)
    ? idOrSubscriptions.map(entry => entry?.id)
    : [idOrSubscriptions]
  for (const channelId of ids) {
    // 'handler': a soft lock keeps on() open (late outposts); strict and
    // global locks close it
    const {allowed, messages} = controlState.canRegisterAt(
      typeof channelId === 'string' ? controlState.nodeOf(channelId) : '',
      'handler'
    )
    if (!allowed) {
      sensor.error(messages.join(', '))
      return {
        ok: false,
        message: messages.join(', ')
      }
    }
  }

  // Route to appropriate handler based on input type
  if (Array.isArray(idOrSubscriptions)) {
    return addMultipleSubscribers(idOrSubscriptions)
  } else if (typeof idOrSubscriptions === 'string' && handler) {
    return addSingleSubscriber(idOrSubscriptions, handler, options)
  } else {
    return {
      ok: false,
      message: 'Invalid subscription parameters'
    }
  }
}

export default subscribe
