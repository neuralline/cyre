// src/components/cyre-node.ts
// v5 public handle: root cyre and every branch are nodes built by createNode()

import type {
  ActionPayload,
  BranchOptions,
  CallOptions,
  ChannelConfig,
  CyreBranch,
  CyrePublic,
  CyreResponse,
  EventHandler,
  IO,
  ListenerOptions,
  LockOptions,
  RegisterResult,
  ResumeOptions
} from '../types/core'
import {core} from '../app'
import {controlState} from '../context/control-state'
import {io, stores, suspension} from '../context/state'
import {resumeBranch, suspendBranch} from './cyre-suspend'
import {sensor} from './sensor'

/*

      C.Y.R.E - N.O.D.E

      One factory for the public handle at every level:
      - root:   createNode('')            → exported as `cyre`
      - branch: node.branch('editor')     → createNode('editor')
      Every node can register, subscribe, call and lock ITSELF. Nothing
      here can unlock, clear, reset or shut down - that is the control
      handle (components/cyre-control.ts).

      Lock rule, same at every level: a locked node accepts no new
      channels, forgets or child branches. on() stays open, so a panel
      created on first open can still subscribe; lock({strict: true}) and
      control.lock() close on() too. Existing children carry on until they
      lock themselves or control.lock() locks all.

      Held work, registered on first need:
      - channel {load}: the first call that finds no handler runs load()
        (which registers them), then dispatches to them
      - branch(id, {load}): the first call to an unregistered id under the
        branch runs load() (which registers the branch's channels), then
        locks the branch (soft) and takes the call

*/

/** v4 talent fields and their v5 replacement, for registration errors */
const MOVED_TO_PIPE: Record<string, string> = {
  schema: 'pipe: [schema(validator)]',
  required: 'pipe: [required()]',
  condition: 'pipe: [when(fn)]',
  selector: 'pipe: [select(fn)]',
  transform: 'pipe: [map(fn)]',
  detectChanges: 'pipe: [distinct()]',
  dispatchTimeout: 'timeout',
  path: 'a branch: cyre.branch(name).channel(...)'
}

const rejected = (message: string): RegisterResult => {
  sensor.error(message, 'cyre-node', 'registration')
  return {ok: false, message}
}

/** prefix a local id with the node's path; root and absolute ids pass */
const globalId = (path: string, id: string, allowAbsolute: boolean): string =>
  !path || (allowAbsolute && id.includes('/')) ? id : `${path}/${id}`

/**
 * call() with v5 per-call options. Without options this is the plain
 * engine call - no promise wrapper, no timer. A timeout or abort settles
 * the caller; a handler that is already running is not interrupted.
 */
export const callWithOptions = (
  id: string,
  payload?: ActionPayload,
  options?: CallOptions
): Promise<CyreResponse> => {
  if (!options || (!options.signal && !options.timeout)) {
    return core.call(id, payload)
  }
  const {signal, timeout} = options
  if (signal?.aborted) {
    return Promise.resolve({
      ok: false,
      payload: null,
      message: `Call aborted before it started: ${id}`,
      status: 'cancelled'
    })
  }
  return new Promise<CyreResponse>(resolve => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (response: CyreResponse): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(response)
    }
    const onAbort = (): void =>
      finish({ok: false, payload: null, message: `Call aborted: ${id}`, status: 'cancelled'})
    signal?.addEventListener('abort', onAbort, {once: true})
    if (timeout && timeout > 0) {
      timer = setTimeout(
        () =>
          finish({
            ok: false,
            payload: null,
            message: `Call timed out after ${timeout}ms: ${id}`,
            error: 'timeout',
            status: 'failed'
          }),
        timeout
      )
    }
    // () => settled lets a call still waiting in a concurrency queue see
    // that its caller aborted or timed out, and skip the handler
    core.call(id, payload, () => settled).then(finish, error =>
      finish({
        ok: false,
        payload: null,
        message: `Call failed: ${error instanceof Error ? error.message : String(error)}`,
        error: String(error),
        status: 'failed'
      })
    )
  })
}

/** v5 channel config → engine config for a node */
const toEngineConfig = (path: string, config: ChannelConfig): IO | string => {
  if (!config || typeof config !== 'object' || !config.id) {
    return 'Channel id is required'
  }
  for (const field of Object.keys(MOVED_TO_PIPE)) {
    if ((config as any)[field] !== undefined) {
      return `"${field}" is a v4 field - use ${MOVED_TO_PIPE[field]} (channel ${config.id})`
    }
  }
  const engine: IO = {
    ...(config as IO),
    // v5 default: only `return link(id, payload)` chains to another channel
    intraLink: config.intraLink ?? 'explicit'
  }
  if (!path) return engine
  return {
    ...engine,
    id: `${path}/${config.id}`,
    localId: config.id,
    path,
    tags: [...(config.tags || []), `branch-path:${path}`, `local-id:${config.id}`]
  }
}

/** channel ids that belong to exactly this node */
const channelsOf = (path: string): IO[] =>
  io.getAll().filter(channel => (channel.path || '') === path)

export const createNode = (path: string): CyrePublic & {path: () => string} => {
  const label = path || 'root'

  const channel = (config: ChannelConfig | ChannelConfig[]): RegisterResult => {
    const one = (entry: ChannelConfig): RegisterResult => {
      const engine = toEngineConfig(path, entry)
      if (typeof engine === 'string') return rejected(engine)
      return core.action(engine)
    }
    if (Array.isArray(config)) {
      const results = config.map(one)
      const successful = results.filter(r => r.ok).length
      return {
        ok: successful > 0,
        message: `Registered ${successful}/${results.length} channels`,
        payload: results
      }
    }
    return one(config)
  }

  const on = (id: string, handler: EventHandler, options?: ListenerOptions) => {
    if (!id) return {ok: false, message: 'Channel id is required'}
    return core.on(globalId(path, id, false), handler, options)
  }

  const forget = (id: string): boolean => {
    if (!id) return false
    const target = globalId(path, id, false)
    const owner = controlState.nodeOf(target)
    if (owner !== path) {
      sensor.error(
        `forget("${target}") refused: it belongs to ${owner || 'root'}, not ${label}. Forget it from that node, or use control.forget()`
      )
      return false
    }
    const gate = controlState.canRegisterAt(path)
    if (!gate.allowed) {
      sensor.error(`forget("${target}") refused - ${gate.messages.join(', ')}`)
      return false
    }
    return core.forget(target)
  }

  const branch = (id: string, options?: BranchOptions): CyreBranch | false =>
    createBranch(path, id, options)

  /** a declared link whose target is a fixed id that does not exist yet */
  const warnMissingLinkTargets = (): void => {
    for (const entry of channelsOf(path)) {
      const declared = entry.link
      const to = declared && typeof declared === 'object' ? declared.to : declared
      if (typeof to === 'string' && !io.get(to)) {
        sensor.warn(`${entry.id} links to "${to}", which is not registered (${label} is being locked)`)
      }
    }
  }

  const lock = (options?: LockOptions): RegisterResult => {
    warnMissingLinkTargets()
    const mode = options?.strict ? 'strict' : 'soft'
    const count = controlState.lockNode(path, options?.deep === true, mode)
    sensor.sys(`${label} locked (${mode}${options?.deep ? ', deep' : ''})`, 'cyre-node', 'lock')
    return {ok: true, message: `Locked ${label}${count > 1 ? ` and ${count - 1} sub-branches` : ''}`}
  }

  /** pause/resume one timer in this node's subtree - a whole-system pause is control's */
  const timer = (verb: 'pause' | 'resume') => (id: string): boolean => {
    if (!id) {
      sensor.error(`${label}.${verb}() needs an id - pausing everything is control.${verb}()`)
      return false
    }
    const target = globalId(path, id, true)
    if (path && !target.startsWith(`${path}/`)) {
      sensor.error(`${verb}("${target}") refused: outside ${label}`)
      return false
    }
    core[verb](target)
    return true
  }

  const metrics = (id?: string) => {
    if (id) return core.getMetrics(globalId(path, id, true))
    return {
      path,
      channels: channelsOf(path).map(entry => core.getMetrics(entry.id))
    }
  }

  return Object.freeze({
    path: () => path,
    channel,
    on,
    call: <T = any>(id: string, payload?: ActionPayload, options?: CallOptions) =>
      callWithOptions(globalId(path, id, true), payload, options) as Promise<CyreResponse<T>>,
    get: (id: string) => core.get(globalId(path, id, true)),
    has: (id: string) => io.get(globalId(path, id, true)) !== undefined,
    value: <T = ActionPayload>(id: string) => core.value<T>(globalId(path, id, true)),
    history: (id: string) => core.getHistory(globalId(path, id, true)),
    forget,
    branch,
    lock,
    isLocked: () => controlState.isNodeLocked(path),
    pause: timer('pause'),
    resume: timer('resume'),
    metrics
  })
}

/**
 * New child node under `parentPath`. A branch is a registration on its
 * parent, so it is refused once the parent is locked.
 */
export const createBranch = (
  parentPath: string,
  id: string,
  options: BranchOptions = {}
): CyreBranch | false => {
  if (!id || typeof id !== 'string' || id.includes('/') || id.includes('\\')) {
    sensor.error(
      `Branch id "${id}" must be a non-empty name without "/" - e.g. "editor"`,
      'cyre-node',
      'branch'
    )
    return false
  }
  const gate = controlState.canRegisterAt(parentPath)
  if (!gate.allowed) {
    sensor.error(`Branch "${id}" refused - ${gate.messages.join(', ')}`, 'cyre-node', 'branch')
    return false
  }

  const path = parentPath ? `${parentPath}/${id}` : id
  if (!stores.branch.get(path)) {
    stores.branch.set(path, {
      id,
      path,
      parentPath: parentPath || undefined,
      depth: path.split('/').length,
      createdAt: Date.now(),
      isActive: true,
      channelCount: 0,
      childCount: 0
    })
  }

  if (options.load !== undefined) {
    if (typeof options.load !== 'function') {
      sensor.error(`Branch "${path}": load must be a function`, 'cyre-node', 'branch')
      return false
    }
    controlState.setBranchLoader(path, {
      load: options.load,
      lockAfterLoad: options.lockAfterLoad !== false
    })
  }

  const node = createNode(path)

  const destroy = (): boolean => {
    const gateSelf = controlState.canRegisterAt(path)
    const gateParent = controlState.canRegisterAt(parentPath)
    if (!gateSelf.allowed || !gateParent.allowed) {
      sensor.error(
        `Branch "${path}" cannot be destroyed - ${[...gateSelf.messages, ...gateParent.messages].join(', ')}`
      )
      return false
    }
    const inside = (p: string | undefined): boolean =>
      p === path || (p || '').startsWith(`${path}/`)
    io.getAll()
      .filter(entry => inside(entry.path))
      .forEach(entry => core.forget(entry.id))
    stores.branch
      .getAll()
      .filter(entry => inside(entry.path))
      .forEach(entry => {
        stores.branch.forget(entry.path)
        controlState.unlockNode(entry.path)
        controlState.forgetBranchLoader(entry.path)
      })
    suspension.forgetNode(path)
    return true
  }

  // resume(id) still resumes one timer; without an id it wakes the branch
  const resume = (target?: string | ResumeOptions): boolean =>
    typeof target === 'string'
      ? node.resume(target)
      : resumeBranch(path, 'self', {latest: target?.latest})

  return Object.freeze({
    ...node,
    id,
    suspend: () => suspendBranch(path, 'self'),
    resume,
    isSuspended: () => suspension.isNodeSuspended(path),
    destroy,
    load: () => controlState.loadBranch(path),
    isLoaded: () => !controlState.hasBranchLoader(path)
  })
}

/** The root public handle - exported from the package as `cyre` */
export const cyre = createNode('')

export default cyre
