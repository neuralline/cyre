// src/compat/v4.ts
// cyre/compat: the v4 API on top of the v5 engine

import type {
  ActionPayload,
  CyreResponse,
  EventHandler,
  IO,
  SubscriptionResponse
} from '../types/core'
import type {CyreUserConfig} from '../types/system'
import type {ChannelPayload} from '../context/payload-state'
import {core} from '../app'
import {controlState} from '../context/control-state'
import {metricsState} from '../context/metrics-state'
import {io} from '../context/state'
import {schedule} from '../components/cyre-schedule'
import {orchestration} from '../orchestration/orchestration-engine'
import {useBranch as useBranchV5, type UseBranchConfig} from '../hooks/use-branch'
import {useCyre} from '../hooks/use-cyre'
import {useGroup} from '../hooks/use-group'
import {useCollective} from '../hooks/use-collective'
import {useLog} from '../hooks/use-log'
import {
  useMetrics,
  findUnused,
  findNeverExecuted,
  hottest,
  slowest,
  errorProne,
  mostGated
} from '../hooks/use-metrics'
import {useCloud} from '../hooks/use-cloud'
import {poll, supabaseLive} from '../components/cyre-cloud'
import {sensor, LogLevel} from '../components/sensor'

/*

      C.Y.R.E - C.O.M.P.A.T - V.4

      import {cyre} from 'cyre/compat'

      The v4 object, unchanged in shape and meaning, so a v4 app runs on
      v5 while it migrates:
      - cyre.action() with schema/condition/selector/transform/
        detectChanges/required fields, implicit {id, payload} IntraLink
      - cyre.lock() freezes EVERYTHING (v5 cyre.lock() is root only)
      - cyre.clear() removes all channels, cyre.reset() also resets
        metrics, cyre.resetPayload(id) resets one payload
      - cyre.shutdown() exits the process unless {exit: false}
      - cyre.schedule / cyre.orchestration, useGroup, useCollective

      Each v4 method warns once that it is deprecated. Set
      CYRE_COMPAT_SILENT=1 to keep the console quiet.

      Using cyre/compat does not claim ownership: a later Cyre.init() in
      the same app still receives the control handle.

*/

const silent = (): boolean =>
  typeof process !== 'undefined' && process.env?.CYRE_COMPAT_SILENT === '1'

const deprecate = (name: string, replacement: string): void => {
  if (silent() || !controlState.firstTime(`compat:${name}`)) return
  sensor.warn(`cyre/compat: cyre.${name}() is deprecated in v5 - use ${replacement}`)
}

export interface CyreInstance {
  init: (
    userConfig?: CyreUserConfig
  ) => Promise<{ok: boolean; payload: number | null; message: string}>
  action: (config: IO | IO[]) => {ok: boolean; message: string; payload?: any}
  on: (id: string, handler: EventHandler) => SubscriptionResponse
  call: (id: string, payload?: ActionPayload) => Promise<CyreResponse>
  forget: (id: string) => boolean
  resetPayload: (id: string) => boolean
  clear: () => void
  reset: () => void
  orchestration: typeof orchestration
  path: () => string
  schedule: typeof schedule
  get: (id: string) => ChannelPayload | undefined
  hasChanged: (id: string, payload: ActionPayload) => boolean
  getPrevious: (id: string) => ActionPayload | undefined
  getHistory: (id: string) => ActionPayload[]
  value: <T = ActionPayload>(id: string) => T | undefined
  pause: (id?: string) => void
  resume: (id?: string) => void
  lock: () => {ok: boolean; message: string; payload: null}
  unlock: () => {ok: boolean; message: string; payload: null}
  shutdown: (options?: {readonly exit?: boolean}) => void
  status: () => boolean
  getMetrics: typeof core.getMetrics
}

export const cyre: CyreInstance = Object.freeze({
  init: (userConfig?: CyreUserConfig) => {
    deprecate('init', 'const {cyre, control} = Cyre.init(settings)')
    return core.init(userConfig)
  },
  action: (config: IO | IO[]) => {
    deprecate('action', 'cyre.channel() with pipe: [...]')
    return core.action(config)
  },
  on: core.on,
  call: (id: string, payload?: ActionPayload) => core.call(id, payload),
  forget: core.forget,
  resetPayload: (id: string) => {
    deprecate('resetPayload', 'control.clear(id)')
    return core.resetPayload(id)
  },
  clear: () => {
    deprecate('clear', 'control.reset()')
    core.clear()
  },
  reset: () => {
    deprecate('reset', 'control.reset()')
    core.reset()
  },
  orchestration,
  path: () => '',
  schedule,
  get: core.get,
  hasChanged: core.hasChanged,
  getPrevious: core.getPrevious,
  getHistory: core.getHistory,
  value: core.value,
  pause: core.pause,
  resume: core.resume,
  lock: () => {
    deprecate('lock', 'control.lock() (everything) or cyre.lock() (root only)')
    return core.lock()
  },
  unlock: () => {
    deprecate('unlock', 'control.unlock()')
    controlState.clearLocks()
    return core.unlock()
  },
  shutdown: (options?: {readonly exit?: boolean}) => {
    deprecate('shutdown', 'control.shutdown() (no process exit by default)')
    core.shutdown(options)
  },
  status: () => metricsState.get().hibernating,
  getMetrics: core.getMetrics
})

/**
 * v4 Branch: action() takes v4 config, get() returns the channel config.
 * Built on the v5 branch, so the v5 lock rule applies as well.
 */
export const useBranch = (
  instance: {path?: () => string},
  config: UseBranchConfig = {}
) => {
  const branch = useBranchV5(instance, config)
  if (!branch) return false
  const path = branch.path()
  const toGlobal = (id: string): string => `${path}/${id}`

  return Object.freeze({
    id: branch.id,
    path: branch.path,
    action: (actionConfig: IO) => {
      if (!actionConfig?.id) return {ok: false, message: 'Channel ID is required'}
      return core.action({
        ...actionConfig,
        id: toGlobal(actionConfig.id),
        localId: actionConfig.id,
        path,
        tags: [
          ...(actionConfig.tags || []),
          `branch:${branch.id}`,
          `branch-path:${path}`,
          `local-id:${actionConfig.id}`
        ]
      })
    },
    on: branch.on,
    call: (target: string, payload?: ActionPayload) => branch.call(target, payload),
    get: (id: string) => io.get(toGlobal(id)),
    forget: branch.forget,
    destroy: branch.destroy,
    isActive: branch.isActive,
    getStats: branch.getStats
  })
}

export {
  useCyre,
  useGroup,
  useCollective,
  useLog,
  useMetrics,
  findUnused,
  findNeverExecuted,
  hottest,
  slowest,
  errorProne,
  mostGated,
  useCloud,
  poll,
  supabaseLive,
  schedule,
  orchestration,
  sensor,
  sensor as log,
  LogLevel
}

export const version = '5.0.0-compat'

export default cyre

export type {UseCyreConfig, CyreHook} from '../hooks/use-cyre'
export type {Branch, BranchConfig} from '../types/hooks'
export type {UseMetricsConfig, MetricsHook} from '../hooks/use-metrics'
