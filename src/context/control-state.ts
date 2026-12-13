// src/context/control-state.ts
// v5 ownership, lock tree, subsystem registry, interceptors and concurrency slots

import type {CyreResponse, ActionPayload, InterceptHooks} from '../types/core'
import {io, stores} from './state'
import {metricsState} from './metrics-state'

/*

      C.Y.R.E - C.O.N.T.R.O.L - S.T.A.T.E

      App-wide state behind the v5 control plane:
      - generation: bumped by every shutdown, so a control handle from an
        earlier instance is inert
      - lock tree: one entry per node path ('' is root). A lock freezes
        channels, forget() and new branches on that node only; on() stays
        open (late outposts, lazily created panels) unless the lock is
        strict. "Lock everything" is metricsState._isLocked - strict, and
        checked by every registration path
      - loaders: channel `load` and branch `load` functions, run once on
        first need (memoized per function; a failure can be retried)
      - subsystems: schedule, orchestration and cloud register their own
        reset/pause/resume/forget here, so core never imports them
      - interceptors and per-channel concurrency slots

*/

export interface Subsystem {
  name: string
  /** does this subsystem own the id (a task, an orchestration, a source)? */
  owns?: (id: string) => boolean
  pause?: (id?: string) => void
  resume?: (id?: string) => void
  /** a channel is being forgotten - drop anything tied to it */
  forgetChannel?: (id: string) => void
  /** full teardown, called by control.reset() and shutdown() */
  reset: () => void
}

type Before = NonNullable<InterceptHooks['before']>
type After = NonNullable<InterceptHooks['after']>

interface ControlStateShape {
  generation: number
  /** control handle handed out for the current generation */
  owned: boolean
  lockedNodes: Record<string, LockMode>
  /** running/finished loaders, keyed by the load function itself */
  loaders: Map<() => unknown, Promise<LoadResult>>
  /** branch path -> loader for ids under it that are not registered yet */
  branchLoaders: Record<string, BranchLoader>
  subsystems: Subsystem[]
  before: Before[]
  after: After[]
  /** true while any interceptor is registered - one read on the call path */
  intercepting: boolean
  active: Record<string, number>
  /** per channel: FIFO of waiters; `head` is the next to run, so taking
   *  one is O(1) (Array.shift() copies the array - O(n²) for a long queue) */
  waiting: Record<string, {items: Array<() => void>; head: number}>
  /** undo functions for control-owned subscriptions (onError, ...) */
  teardown: Array<() => void>
  /** keys already reported once (deprecation warnings) */
  seen: Record<string, true>
}

const state: ControlStateShape = {
  generation: 1,
  owned: false,
  lockedNodes: {},
  loaders: new Map(),
  branchLoaders: {},
  subsystems: [],
  before: [],
  after: [],
  intercepting: false,
  active: {},
  waiting: {},
  teardown: [],
  seen: {}
}

const nodeLabel = (path: string): string => (path ? path : 'root')

/** soft: channels, forget() and branches frozen; on() allowed. strict: on() frozen too */
export type LockMode = 'soft' | 'strict'

/** what a registration is: a channel-shaped change (channel, forget, branch) or a handler */
export type RegistrationKind = 'channel' | 'handler'

export interface LoadResult {
  ok: boolean
  error?: string
}

export interface BranchLoader {
  load: () => unknown
  /** lock the branch (soft) once its loader finished */
  lockAfterLoad: boolean
}

export const controlState = Object.freeze({
  // ---- ownership ---------------------------------------------------------

  generation: (): number => state.generation,

  /** first caller of the generation gets true; everyone after gets false */
  claim: (): boolean => {
    if (state.owned) return false
    state.owned = true
    return true
  },

  isOwned: (): boolean => state.owned,

  /** shutdown: retire the current control handle */
  nextGeneration: (): void => {
    state.generation++
    state.owned = false
  },

  /** true the first time a key is seen - for once-only warnings */
  firstTime: (key: string): boolean => {
    if (state.seen[key]) return false
    state.seen[key] = true
    return true
  },

  /** remember an undo function to run at shutdown */
  onTeardown: (undo: () => void): void => {
    state.teardown.push(undo)
  },

  runTeardown: (): void => {
    const list = state.teardown
    state.teardown = []
    for (const undo of list) {
      try {
        undo()
      } catch {
        // teardown is best-effort
      }
    }
  },

  // ---- lock tree ---------------------------------------------------------

  /**
   * Node a channel id belongs to: its registered path, else the deepest
   * registered branch whose path prefixes the id, else root.
   */
  nodeOf: (id: string): string => {
    const channel = io.get(id)
    if (channel) return channel.path || ''
    let node = ''
    for (const branch of stores.branch.getAll()) {
      if (id.startsWith(`${branch.path}/`) && branch.path.length > node.length) {
        node = branch.path
      }
    }
    return node
  },

  isNodeLocked: (path: string): boolean =>
    metricsState.isLocked() || state.lockedNodes[path] !== undefined,

  /** the node's own lock, if any (the global lock is metricsState's) */
  lockModeOf: (path: string): LockMode | undefined => state.lockedNodes[path],

  /** lock a node (and, deep, its existing sub-branches). A strict lock
   *  never weakens to soft. Returns how many nodes changed. */
  lockNode: (path: string, deep = false, mode: LockMode = 'soft'): number => {
    let count = 0
    const apply = (node: string): void => {
      const current = state.lockedNodes[node]
      if (current === 'strict' || current === mode) return
      state.lockedNodes[node] = mode
      count++
    }
    apply(path)
    if (deep) {
      for (const branch of stores.branch.getAll()) {
        if (path === '' || branch.path.startsWith(`${path}/`)) apply(branch.path)
      }
    }
    return count
  },

  unlockNode: (path: string): boolean => {
    if (!state.lockedNodes[path]) return false
    delete state.lockedNodes[path]
    return true
  },

  clearLocks: (): void => {
    state.lockedNodes = {}
  },

  lockedNodes: (): string[] => Object.keys(state.lockedNodes),

  /**
   * Registration gate for one node. Shutdown, not-initialized and
   * "everything locked" come from metricsState; the node's own lock from
   * the tree. Runs only on registration - never on call().
   */
  canRegisterAt: (
    path: string,
    kind: RegistrationKind = 'channel'
  ): {allowed: boolean; messages: string[]} => {
    const base = metricsState.canRegister()
    if (!base.allowed) return base
    const mode = state.lockedNodes[path]
    if (mode === 'strict' || (mode === 'soft' && kind === 'channel')) {
      return {allowed: false, messages: [`Locked: ${nodeLabel(path)}${mode === 'strict' ? ' (strict)' : ''}`]}
    }
    return base
  },

  // ---- loaders -----------------------------------------------------------

  /**
   * Run a load function once. Concurrent callers share the same promise;
   * a failed load is forgotten so the next call can try again.
   */
  runLoader: (load: () => unknown): Promise<LoadResult> => {
    const running = state.loaders.get(load)
    if (running) return running
    const promise: Promise<LoadResult> = Promise.resolve()
      .then(() => load())
      .then(
        (): LoadResult => ({ok: true}),
        (error: unknown): LoadResult => {
          state.loaders.delete(load)
          return {ok: false, error: error instanceof Error ? error.message : String(error)}
        }
      )
    state.loaders.set(load, promise)
    return promise
  },

  /** true once the function's load finished without throwing */
  isLoaded: async (load: () => unknown): Promise<boolean> => {
    const running = state.loaders.get(load)
    return running ? (await running).ok : false
  },

  hasRun: (load: () => unknown): boolean => state.loaders.has(load),

  setBranchLoader: (path: string, loader: BranchLoader): void => {
    state.branchLoaders[path] = loader
  },

  /** the loader of the deepest branch that holds this id, if any */
  branchLoaderFor: (id: string): {path: string; loader: BranchLoader} | undefined => {
    let found: {path: string; loader: BranchLoader} | undefined
    for (const path of Object.keys(state.branchLoaders)) {
      if (id.startsWith(`${path}/`) && (!found || path.length > found.path.length)) {
        found = {path, loader: state.branchLoaders[path]}
      }
    }
    return found
  },

  forgetBranchLoader: (path: string): void => {
    delete state.branchLoaders[path]
  },

  hasBranchLoader: (path: string): boolean => state.branchLoaders[path] !== undefined,

  /**
   * Load a held branch: run its loader (once), lock it if asked, and
   * retire the loader so later misses under the path are real misses.
   * A branch without a loader is already loaded.
   */
  loadBranch: async (path: string): Promise<LoadResult> => {
    const held = state.branchLoaders[path]
    if (!held) return {ok: true}
    const result = await controlState.runLoader(held.load)
    if (result.ok && state.branchLoaders[path] === held) {
      if (held.lockAfterLoad) controlState.lockNode(path)
      delete state.branchLoaders[path]
    }
    return result
  },

  clearLoaders: (): void => {
    state.loaders = new Map()
    state.branchLoaders = {}
  },

  // ---- subsystems --------------------------------------------------------

  registerSubsystem: (subsystem: Subsystem): void => {
    const index = state.subsystems.findIndex(s => s.name === subsystem.name)
    if (index >= 0) state.subsystems[index] = subsystem
    else state.subsystems.push(subsystem)
  },

  subsystems: (): readonly Subsystem[] => state.subsystems,

  /** the subsystem that owns an id, if any */
  ownerOf: (id: string): Subsystem | undefined =>
    state.subsystems.find(s => s.owns?.(id)),

  // ---- interceptors ------------------------------------------------------

  isIntercepting: (): boolean => state.intercepting,

  addInterceptor: (hooks: InterceptHooks): (() => void) => {
    if (hooks.before) state.before.push(hooks.before)
    if (hooks.after) state.after.push(hooks.after)
    state.intercepting = state.before.length > 0 || state.after.length > 0
    return () => {
      if (hooks.before) state.before = state.before.filter(f => f !== hooks.before)
      if (hooks.after) state.after = state.after.filter(f => f !== hooks.after)
      state.intercepting = state.before.length > 0 || state.after.length > 0
    }
  },

  /** undefined: carry on. A response: stop the call with it */
  runBefore: (id: string, payload: ActionPayload): CyreResponse | undefined => {
    for (const hook of state.before) {
      const verdict = hook(id, payload)
      if (verdict === false) {
        return {
          ok: false,
          payload: null,
          message: `Rejected by interceptor: ${id}`,
          status: 'rejected'
        }
      }
      if (verdict && typeof verdict === 'object') return verdict
    }
    return undefined
  },

  runAfter: (id: string, payload: ActionPayload, response: CyreResponse): void => {
    for (const hook of state.after) {
      try {
        hook(id, payload, response)
      } catch {
        // an observer must never change the call's outcome
      }
    }
  },

  clearInterceptors: (): void => {
    state.before = []
    state.after = []
    state.intercepting = false
  },

  // ---- concurrency slots -------------------------------------------------

  /**
   * 'run': a slot is free and is now taken. A promise: wait for a slot
   * (it resolves once the slot is handed over). 'reject': limit reached
   * and the queue is full.
   */
  acquire: (id: string, limit: number, queue: number): 'run' | 'reject' | Promise<void> => {
    const active = state.active[id] || 0
    if (active < limit) {
      state.active[id] = active + 1
      return 'run'
    }
    const waiting = state.waiting[id] || (state.waiting[id] = {items: [], head: 0})
    if (waiting.items.length - waiting.head >= queue) return 'reject'
    return new Promise<void>(resolve => waiting.items.push(resolve))
  },

  /** hand the slot to the next waiter, or free it */
  release: (id: string): void => {
    const waiting = state.waiting[id]
    if (waiting && waiting.head < waiting.items.length) {
      const next = waiting.items[waiting.head]
      waiting.items[waiting.head++] = undefined as never // let the closure go
      if (waiting.head === waiting.items.length) delete state.waiting[id] // drained
      else if (waiting.head > 1024 && waiting.head * 2 > waiting.items.length) {
        // compact now and then so a long-lived queue does not keep growing
        waiting.items = waiting.items.slice(waiting.head)
        waiting.head = 0
      }
      next() // slot passes straight to the waiter; active count unchanged
      return
    }
    const active = (state.active[id] || 1) - 1
    if (active <= 0) delete state.active[id]
    else state.active[id] = active
  },

  /** waiters are released, not dropped: each re-checks its channel and
   *  settles (usually as 'rejected' - the channel is gone) */
  forgetSlots: (id: string): void => {
    const waiting = state.waiting[id]
    delete state.active[id]
    delete state.waiting[id]
    waiting?.items.slice(waiting.head).forEach(resume => resume())
  },

  clearSlots: (): void => {
    const all = Object.values(state.waiting)
    state.active = {}
    state.waiting = {}
    all.forEach(list => list.items.slice(list.head).forEach(resume => resume()))
  }
})

export default controlState
