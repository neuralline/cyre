// src/components/cyre-control.ts
// v5 bootstrap (Cyre.init) and the control handle

import type {
  ControlResumeOptions,
  CyreControl,
  IO,
  InitResult,
  InterceptHooks,
  ListenerHandle,
  LockOptions,
  RegisterResult,
  ShutdownOptions
} from '../types/core'
import type {CyreUserConfig} from '../types/system'
import {core} from '../app'
import {controlState} from '../context/control-state'
import {metricsState} from '../context/metrics-state'
import {sensorState} from '../context/sensor-state'
import {io, suspension} from '../context/state'
import {resumeBranch, suspendBranch} from './cyre-suspend'
import {cyre} from './cyre-node'
import {listListeners} from './cyre-on'
import {LogLevel, sensor, setLogLevel} from './sensor'

/*

      C.Y.R.E - C.O.N.T.R.O.L

      const {cyre, control} = Cyre.init(settings)

      - The first Cyre.init() owns the instance and receives `control`.
        Every later Cyre.init() gets the public handle only; its settings
        are ignored (a library cannot take over the app's Cyre).
      - `control` is the only handle that can unlock, clear, reset, shut
        down, pause everything or change settings.
      - listeners() finds any on() listener to suspend, resume or
        unsubscribe it; a listener cannot lift control's suspend.
      - suspend(path) puts a whole branch to sleep; only control.resume(path)
        lifts it.
      - shutdown() retires the handle: control from an earlier generation
        answers every call with ok: false.

*/

export const VERSION = '5.2.1'

const inert = (method: string): RegisterResult => ({
  ok: false,
  message: `control.${method}(): this control handle belongs to a Cyre instance that was shut down`
})

const createControl = (generation: number): CyreControl => {
  const live = (): boolean => controlState.generation() === generation

  const lock = (path?: string, options?: LockOptions): RegisterResult => {
    if (!live()) return inert('lock')
    if (path === undefined) {
      // everything, strict: no channels, branches, forgets or handlers
      core.lock()
      return {ok: true, message: 'Locked everything'}
    }
    controlState.lockNode(path, options?.deep === true, options?.strict ? 'strict' : 'soft')
    return {ok: true, message: `Locked ${path || 'root'}`}
  }

  const unlock = (path?: string): RegisterResult => {
    if (!live()) return inert('unlock')
    if (path === undefined) {
      core.unlock()
      controlState.clearLocks()
      return {ok: true, message: 'Unlocked everything'}
    }
    const was = controlState.unlockNode(path)
    return {ok: true, message: was ? `Unlocked ${path || 'root'}` : `${path || 'root'} was not locked`}
  }

  const clear = (id?: string, options?: {keepWindows?: boolean}) => {
    if (!live()) return {ok: false, cleared: 0}
    if (id !== undefined && !io.get(id)) {
      sensor.warn(`control.clear("${id}"): no such channel`)
      return {ok: false, cleared: 0}
    }
    return {ok: true, cleared: core.clearPayloads(id, options)}
  }

  const update = (id: string, patch: Partial<IO>): RegisterResult => {
    if (!live()) return inert('update')
    return core.updateChannel(id, patch)
  }

  const listeners = (id?: string, name?: string): ListenerHandle[] =>
    live() ? listListeners(id, name, live) : []

  const reset = () => {
    if (!live()) return {ok: false, removed: 0}
    const removed = io.getAll().length
    core.clear()
    core.unlock()
    // clear() wiped the timeline, breathing included - the instance stays live
    core.rearm()
    return {ok: true, removed}
  }

  const shutdown = async (options: ShutdownOptions = {}): Promise<{ok: boolean}> => {
    if (!live()) return {ok: false}
    controlState.runTeardown()
    controlState.clearInterceptors()
    controlState.nextGeneration()
    core.shutdown({exit: options.exit === true, code: options.code})
    return {ok: true}
  }

  const onError = (handler: (event: any) => void): (() => void) => {
    if (!live() || typeof handler !== 'function') return () => {}
    const stop = sensorState.subscribe(event => {
      if (event.logLevel === LogLevel.ERROR || event.logLevel === LogLevel.CRITICAL) {
        handler(event)
      }
    })
    controlState.onTeardown(stop)
    return stop
  }

  const intercept = (hooks: InterceptHooks): (() => void) => {
    if (!live()) return () => {}
    return controlState.addInterceptor(hooks)
  }

  return Object.freeze({
    lock,
    unlock,
    clear,
    update,
    listeners,
    reset,
    shutdown,
    forget: (id: string) => (live() ? core.forget(id) : false),
    pause: (id?: string) => {
      if (live()) core.pause(id)
    },
    suspend: (path: string) => live() && suspendBranch(path, 'control'),
    resume: (id?: string, options?: ControlResumeOptions) => {
      if (!live()) return false
      // a suspended branch's path wakes the branch; anything else is a timer
      if (id && suspension.flags(id)) return resumeBranch(id, 'control', options)
      core.resume(id)
      return true
    },
    configure: (settings: Record<string, any>) => {
      if (!live()) return inert('configure')
      metricsState.init(settings as CyreUserConfig)
      return {ok: true, message: 'Settings applied'}
    },
    onError,
    intercept,
    metrics: (id?: string) => core.getMetrics(id),
    logLevel: (level: number) => {
      if (live()) setLogLevel(level as LogLevel)
    }
  })
}

const init = (settings?: CyreUserConfig): InitResult => {
  if (controlState.isOwned() && metricsState.isInit()) {
    const ignored = settings ? Object.keys(settings) : []
    sensor.warn(
      `Cyre.init() called again - Cyre is already initialized and owned${
        ignored.length ? `; ignored settings: ${ignored.join(', ')}` : ''
      }. Import {cyre} instead.`
    )
    return {ok: false, message: 'Cyre is already initialized', cyre, control: undefined}
  }

  const wasInit = metricsState.isInit()
  // Owned but no longer initialized: something tore the instance down
  // without control.shutdown() (a v4 compat reset). The old handle's
  // lifetime is over - retire it before handing out a new one.
  if (!wasInit && controlState.isOwned()) controlState.nextGeneration()
  const result = core.initSync(settings)
  if (!result.ok) {
    return {ok: false, message: result.message, cyre, control: undefined}
  }
  // already initialized (e.g. through cyre/compat) but never claimed:
  // the first Cyre.init() still takes ownership and applies its settings
  if (wasInit && settings) metricsState.init(settings)

  controlState.claim()
  return {
    ok: true,
    message: result.message,
    cyre,
    control: createControl(controlState.generation())
  }
}

/** The package's entry object: `Cyre.init(settings)` */
export const Cyre = Object.freeze({
  init,
  version: VERSION
})

export default Cyre
