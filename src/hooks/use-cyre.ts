// src/hooks/use-cyre.ts
// useCyre: one channel bound to a node (root cyre, a branch, or a v4 compat instance)

import type {
  IO,
  ActionPayload,
  CallOptions,
  CyreResponse,
  EventHandler,
  ListenerOptions,
  SubscriptionResponse
} from '../types/core'
import {core as cyre} from '../app'
import {callWithOptions} from '../components/cyre-node'
import {io, subscribers} from '../context/state'
import {sensor} from '../components/sensor'

/*

      C.Y.R.E - U.S.E - C.Y.R.E

      useCyre(instance, config) gives one channel on one node:
      call/on/value/config/forget.

      v5 rules the hook follows:
      - the channel registers when the hook is created, so a node that
        locks later (branch.lock(), lockAfterLoad) keeps a working hook;
        if that registration fails, the first call()/on() retries it
      - forget() goes through the node, so locks and ownership apply
      - created/subscribed are read from the io and subscriber stores;
        the hook keeps no state of its own

*/

/**
 * Any node useCyre can attach to: the v5 root `cyre`, a branch, or a v4
 * compat instance. v5 nodes register with channel(), v4 ones with action().
 */
export interface HookInstance {
  path: () => string
  channel?: (config: any) => {ok: boolean; message: string}
  action?: (config: any) => {ok: boolean; message: string}
  forget?: (id: string) => boolean
}

/**
 * Configuration for useCyre hook
 *
 * The channel config the hook registers on its node (id, throttle,
 * debounce, pipe, payload default, ...). On a v5 node it goes through
 * node.channel(), on a v4 compat instance through action().
 */
export type UseCyreConfig = IO

/**
 * Return type for useCyre hook
 *
 * TPayload - what `.call()` sends and what `.on()`'s handler receives.
 * TResponse - what `.call()` resolves with (as `CyreResponse<TResponse>.payload`)
 * and what `.on()`'s handler must return. Both default to `ActionPayload`
 * (i.e. `any`) so untyped call sites keep compiling unchanged.
 */
export interface CyreHook<TPayload = ActionPayload, TResponse = TPayload> {
  /** Branch path (empty string for root) */
  path: string
  /** Full channel id (`<path>/<local id>`, or the local id on root) */
  id: string
  /** Call the channel; options: {signal, timeout} as on node.call() */
  call: (
    payload?: TPayload,
    options?: CallOptions
  ) => Promise<CyreResponse<TResponse>>
  /** Set up handler for the channel */
  on: (
    handler: (payload: TPayload) => TResponse | Promise<TResponse>,
    options?: ListenerOptions
  ) => SubscriptionResponse

  /** The channel's registered config (io store) */
  config: () => IO | undefined
  /** @deprecated use config(); kept for v4 call sites */
  get: () => IO | undefined
  /** The channel's current value (latest request payload) - see cyre.value() */
  value: () => TPayload | undefined
  /** Remove the channel (refused while the node is locked) */
  forget: () => boolean

  /** Get channel statistics */
  getStats: () => {
    globalId: string
    localId: string
    path: string
    isBranch: boolean
    depth: number
    created: boolean
    subscribed: boolean
  }
}

const failed = <T>(message: string, error: string): CyreResponse<T> =>
  ({ok: false, payload: null, message, error, status: 'failed'}) as CyreResponse<T>

/**
 * Bind one channel to a node.
 *
 * @example
 * const profile = useCyre<{userId: string}, {name: string}>(cyre, {id: 'user-profile'})
 * profile.on(({userId}) => ({name: 'Jane'}))
 * const res = await profile.call({userId: '123'}, {timeout: 2000})
 */
export const useCyre = <TPayload = ActionPayload, TResponse = TPayload>(
  instance: HookInstance,
  config?: UseCyreConfig
): CyreHook<TPayload, TResponse> => {
  if (!instance) {
    sensor.error(
      'useCyre requires a valid instance parameter',
      'use-cyre',
      'validation',
      'error'
    )
    throw new Error('useCyre requires a valid instance parameter')
  }

  if (
    typeof instance.path !== 'function' ||
    (typeof instance.channel !== 'function' &&
      typeof instance.action !== 'function')
  ) {
    sensor.error(
      'Invalid instance - missing required methods (path, channel)',
      'use-cyre',
      'validation',
      'error'
    )
    throw new Error('Invalid instance - missing required methods')
  }

  const path = instance.path() || ''
  const localId = config?.id || `hook-${crypto.randomUUID().slice(0, 8)}`
  const channelId = path ? `${path}/${localId}` : localId
  const isBranch = path !== ''
  const isV5 = typeof instance.channel === 'function'

  // v5 node adds path/localId itself and rejects a manual path. The
  // payload default is passed through as given (0, false and '' are real
  // defaults - control.clear() resets to them).
  const channelConfig: IO = isV5
    ? {...config, id: localId}
    : {...config, id: localId, localId, path}

  const isCreated = (): boolean => io.get(channelId) !== undefined

  const createChannel = (): boolean => {
    if (isCreated()) return true
    try {
      const result = isV5
        ? instance.channel!(channelConfig)
        : instance.action!(channelConfig)

      if (result.ok) {
        sensor.debug(
          `useCyre channel created: ${channelId}`,
          'use-cyre',
          localId,
          'success',
          {localId, channelId, path, isBranch}
        )
        return true
      }
      sensor.error(
        `useCyre channel creation failed: ${result.message}`,
        'use-cyre',
        localId,
        'error'
      )
      return false
    } catch (error) {
      sensor.error(
        `useCyre channel creation error: ${error}`,
        'use-cyre',
        localId,
        'error'
      )
      return false
    }
  }

  // Register now, while the node is still open (see header)
  createChannel()

  const getConfig = (): IO | undefined => {
    try {
      // channel CONFIG lives in the io store; cyre.get() returns the
      // request/response record instead
      return io.get(channelId)
    } catch (error) {
      sensor.error(`useCyre get failed: ${error}`, 'use-cyre', localId, 'error')
      return undefined
    }
  }

  return {
    path,
    id: channelId,

    call: async (payload?: TPayload, options?: CallOptions) => {
      if (!createChannel()) {
        return failed<TResponse>('Channel not created', 'Failed to create channel')
      }
      try {
        return (await callWithOptions(
          channelId,
          payload,
          options
        )) as CyreResponse<TResponse>
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error)
        sensor.error(
          `useCyre call failed: ${errorMessage}`,
          'use-cyre',
          localId,
          'error'
        )
        return failed<TResponse>(`Call failed: ${errorMessage}`, errorMessage)
      }
    },

    on: (
      handler: (payload: TPayload) => TResponse | Promise<TResponse>,
      options?: ListenerOptions
    ) => {
      if (!createChannel()) {
        return {ok: false, message: 'Cannot subscribe - channel not created'}
      }
      try {
        // the engine applies the node's lock (soft lock keeps on() open)
        const result = cyre.on(channelId, handler as EventHandler, options)
        if (result.ok) {
          sensor.debug(
            `useCyre subscription created: ${channelId}`,
            'use-cyre',
            localId,
            'success'
          )
        }
        return result
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error)
        sensor.error(
          `useCyre subscription failed: ${errorMessage}`,
          'use-cyre',
          localId,
          'error'
        )
        return {ok: false, message: `Subscription failed: ${errorMessage}`}
      }
    },

    config: getConfig,
    get: getConfig,

    value: () => cyre.value<TPayload>(channelId),

    forget: () => {
      try {
        // v5: the node checks ownership and its lock; v4 compat has no
        // node-level forget, so it goes to the engine as before
        const success =
          isV5 && typeof instance.forget === 'function'
            ? instance.forget(localId)
            : cyre.forget(channelId)

        if (success) {
          sensor.debug(
            `useCyre channel forgotten: ${channelId}`,
            'use-cyre',
            localId,
            'success'
          )
        }
        return success
      } catch (error) {
        sensor.error(
          `useCyre forget failed: ${error}`,
          'use-cyre',
          localId,
          'error'
        )
        return false
      }
    },

    getStats: () => ({
      globalId: channelId,
      localId,
      path,
      isBranch,
      depth: path ? path.split('/').filter(Boolean).length : 0,
      created: isCreated(),
      subscribed: subscribers.get(channelId) !== undefined
    })
  }
}

export default useCyre
