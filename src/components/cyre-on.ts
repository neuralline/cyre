// src/components/cyre-on.ts
// Pure handler registration system - order agnostic

import {controlState} from '../context/control-state'
import {MSG} from '../config/cyre-config'
import {subscribers, io} from '../context/state'
import type {
  EventHandler,
  ISubscriber,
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
  subscriber?: ISubscriber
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
  handler: EventHandler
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

  return {
    ok: true,
    message: MSG.SUBSCRIPTION_SUCCESS_SINGLE,
    subscriber: {id: id.trim(), handlers: [handler]}
  }
}

/**
 * Add single subscriber - pure handler registration
 */
const addSingleSubscriber = (
  id: string,
  handler: EventHandler
): SubscriptionResponse => {
  try {
    const validation = validateSubscriber(id, handler)
    if (!validation.ok || !validation.subscriber) {
      sensor.error(validation.error || validation.message)
      return {
        ok: false,
        message: validation.message
      }
    }

    const {subscriber} = validation

    // Get or create handler array for this channel
    const existingHandlers = subscribers.get(subscriber.id)?.handlers || []
    const newHandlerCount = existingHandlers.length + 1

    // Check for duplicate handlers

    if (existingHandlers.includes(handler)) {
      sensor.warn(
        `DUPLICATE HANDLER DETECTED: identical handler already registered for channel "${subscriber.id}"`
      )
      return {ok: false, message: 'Duplicate handler registration prevented'}
    }

    subscribers.set({
      id: subscriber.id,
      handlers: [...existingHandlers, handler]
    })

    // OPTIMIZATION: Update action configuration if it exists
    const currentAction = io.get(subscriber.id)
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
      io.touch(subscriber.id, executionConfig)
    }

    // Update legacy subscribers map for backward compatibility
    if (newHandlerCount === 1) {
      subscribers.set(subscriber)
    }

    return {
      ok: true,
      message: MSG.SUBSCRIPTION_SUCCESS_SINGLE,
      // Previously always undefined - SubscriptionResponse has always had
      // this field in its type, but nothing ever populated it, so callers
      // had no supported way to remove a specific handler once cyre.on()
      // registered it (see removeHandler() below, which this now exposes
      // directly rather than requiring callers to reach into
      // ../components/cyre-on internals themselves). Bound to this exact
      // (id, handler) pair, so calling it only ever removes this one
      // subscription, not every handler on the channel.
      unsubscribe: () => removeHandler(subscriber.id, handler),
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
  subscriptions: Array<{id: string; handler: EventHandler}>
): SubscriptionResponse => {
  const results: SubscriptionResponse[] = []

  try {
    for (const subscription of subscriptions) {
      const result = addSingleSubscriber(subscription.id, subscription.handler)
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

/**
 * Get handlers for execution (used by dispatch)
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
  const existing = subscribers.get(actionId)
  if (!existing) return false
  const index = existing.handlers.indexOf(handler)
  if (index === -1) return false
  const updated = existing.handlers.filter((_, i) => i !== index)
  updated.length === 0
    ? subscribers.forget(actionId)
    : subscribers.set({id: actionId, handlers: updated})
  optimizeActionIfExists(actionId)
  return true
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
  idOrSubscriptions: string | Array<{id: string; handler: EventHandler}>,
  handler?: EventHandler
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
    return addSingleSubscriber(idOrSubscriptions, handler)
  } else {
    return {
      ok: false,
      message: 'Invalid subscription parameters'
    }
  }
}

export default subscribe
