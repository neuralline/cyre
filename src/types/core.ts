// src/types/core.ts
// IO: channel interface with additional

import {Schema} from '../schema/cyre-schema'
import type {TalentFunction} from '../schema/talent-definitions'

export type * from './timer'
export type * from './orchestration'
export type ChannelOperator =
  | 'block'
  | 'throttle'
  | 'debounce'
  | 'schema'
  | 'condition'
  | 'selector'
  | 'transform'
  | 'detectChanges'
  | 'required'
  | 'schedule'
  | 'auth'
  | 'buffer'

export type Priority = 'critical' | 'high' | 'medium' | 'low' | 'background'
export type ActionPayload = any
export type ActionId = string
export type StateKey = string

export interface PriorityConfig {
  level: Priority
  maxRetries?: number
  timeout?: number
  fallback?: () => Promise<void>
  baseDelay?: number
  maxDelay?: number
}

export interface TalentResult {
  ok: boolean
  error?: boolean
  message?: string
  payload?: any
  delay?: number
  schedule?: {
    interval?: number
    delay?: number
    repeat?: number | boolean
  }
}

/**
 * What actually happened to a call. `ok` alone cannot say: a call skipped
 * by `condition`, a throttled call and a handler that threw are all
 * ok: false, and a call that was only scheduled is ok: true.
 *
 * - executed:  handlers ran and at least one succeeded
 * - failed:    handlers ran and failed, validation failed, or no subscriber
 * - skipped:   deliberately not run (condition not met, no change detected,
 *              repeat: 0)
 * - throttled: rejected by the throttle window
 * - scheduled: armed on the timeline (delay/interval/repeat); runs later
 * - rejected:  refused before reaching the channel (unknown id, blocked
 *              channel, system recuperating/locked/not initialized)
 * - cancelled: its debounce/buffer window was dropped (forget/clear), or
 *              the call's AbortSignal fired
 * - queued:    (v5 status reported in metadata only) waited for a
 *              concurrency slot before running
 */
export type CallStatus =
  | 'executed'
  | 'failed'
  | 'skipped'
  | 'throttled'
  | 'scheduled'
  | 'rejected'
  | 'cancelled'
  | 'queued'

export interface CyreResponse<T = any> {
  ok: boolean
  payload: T
  message: string
  status?: CallStatus
  error?: boolean | string
  timestamp?: number
  metadata?: {
    executionTime?: number
    scheduled?: boolean
    delayed?: boolean
    duration?: number
    interval?: number
    delay?: number
    repeat?: number | boolean
    intraLink?: {
      id: string
      payload?: ActionPayload
    }
    chainResult?: CyreResponse
    /** the channel where a failed link() chain broke (set on every hop above it) */
    failedAt?: string
    /** this caller joined an execution already in flight (share: true) */
    shared?: boolean
    validationPassed?: boolean
    validationErrors?: string[]
    conditionMet?: boolean
    selectorApplied?: boolean
    transformApplied?: boolean
    // Dispatch-specific metadata
    executionOperator?: ExecutionOperator
    handlerCount?: number
    strategy?: ErrorStrategy
    executionStrategy?: 'parallel' | 'sequential'
    collectStrategy?: CollectStrategy
    hasTimeout?: boolean
    bufferWindow?: number
  }
}

export type EventHandler = (...args: any[]) => any
export type MiddlewareFunction = (...args: any[]) => any

/** One cyre.on() registration, as kept in the subscriber store */
export interface ListenerRecord {
  /** `<channel id>#<n>` - unique, never reused while the process runs */
  id: string
  /** optional role name; several listeners may share one */
  name?: string
  handler: EventHandler
  /** suspended through the handle on() returned */
  selfSuspended: boolean
  /** suspended through control.listeners() */
  controlSuspended: boolean
}

export interface ISubscriber {
  id: string
  /** every registration, suspended ones included, in on() order */
  listeners: ListenerRecord[]
  /** handlers of the active listeners only - derived by subscribers.set(),
   *  so dispatch never checks a suspended flag */
  handlers: EventHandler[]
}

/** Options for on() */
export interface ListenerOptions {
  /** role name control.listeners(id, name) finds this listener by; does
   *  not have to be unique */
  name?: string
}

export interface ResumeOptions {
  /** state: true channels: run the listener once with the current value
   *  if this resume made it active again */
  latest?: boolean
}

export interface ControlResumeOptions extends ResumeOptions {
  /** also lift the listener's own suspend() */
  force?: boolean
}

/** One listener as control sees it. The fields are a snapshot, the
 *  methods act on the live registration */
export interface ListenerHandle {
  readonly id: string
  readonly channel: string
  readonly name?: string
  readonly suspended: boolean
  readonly suspendedBy?: 'self' | 'control' | 'both'
  /** stop delivery; the listener cannot lift this itself */
  suspend: () => boolean
  /** lift control's suspend; true when the listener is active again */
  resume: (options?: ControlResumeOptions) => boolean
  unsubscribe: () => boolean
}

export interface IMiddleware {
  id: string
  fn: any
}

export interface SubscriptionResponse {
  ok: boolean
  message: string
  /** the listener's id, `<channel id>#<n>` */
  id?: string
  unsubscribe?: () => boolean
  /** stop delivery but keep the registration and its place in the order.
   *  Works under any lock. false once unsubscribed */
  suspend?: () => boolean
  /** true when the listener is active again; false while control keeps it
   *  suspended, or once unsubscribed */
  resume?: (options?: ResumeOptions) => boolean
  metadata?: {
    handlerCount?: number
    executionOperator?: ExecutionOperator
    errorStrategy?: ErrorStrategy
    optimized?: boolean
    total?: number
    successful?: number
    failed?: number
    results?: SubscriptionResponse[]
  }
}

// State reactivity function types
export type ConditionFunction = (payload: ActionPayload) => boolean
export type SelectorFunction = (payload: ActionPayload) => any
export type TransformFunction = (payload: ActionPayload) => any

// Protection pipeline function type
export type ProtectionFn = (ctx: {
  action: IO
  payload: ActionPayload
  originalPayload: ActionPayload
  metrics: any
  timestamp: number
}) =>
  | {pass: true; payload?: ActionPayload}
  | {pass: false; reason: string; delayed?: boolean; duration?: number}

export interface StateActionMetrics {
  lastExecutionTime: number
  executionCount: number
  intervalId?: NodeJS.Timeout
  errors: Array<{
    timestamp: number
    message: string
  }>
}

export interface BranchStore {
  id: string // Clean branch ID
  path: string // Full hierarchical path
  parentPath?: string // Foreign key to parent branch
  depth: number // Hierarchy depth for optimization
  createdAt: number
  isActive: boolean

  // Metadata for optimization
  channelCount: number // Cache for quick stats
  childCount: number // Cache for quick stats
}
/**
 * IO interface - Enhanced action configuration with channel organization fields
 */
export interface IO {
  /** Unique channel identifier */
  id: string

  /** local channel identifier for this action */
  localId?: string

  /** Human-readable name for the channel */
  name?: string

  /** Channel category/classification (defaults to id if not specified) */
  type?: string

  /** Hierarchical path for organization (e.g., "sensors/temperature/room1") */
  path?: string

  /** Group membership for bulk operations */
  group?: string

  /** Tags for filtering and organization */
  tags?: string[]

  /** Description of what this channel does */
  description?: string

  /** Version for channel evolution tracking */
  version?: string

  //channel operators aka action talents
  /** Require payload to be provided - boolean for basic requirement */
  required?: boolean
  /** Milliseconds between executions for repeated actions */
  interval?: number
  /** Number of times to repeat execution, true for infinite repeats */
  repeat?: number | boolean
  /** Milliseconds to delay before first execution in other word wait on the first reputation*/
  delay?: number
  /** Minimum milliseconds between executions (rate limiting) */
  throttle?: number
  /** Collapse rapid calls within this window (milliseconds) */
  debounce?: number
  /** Maximum wait time for debounce */
  maxWait?: number
  /** Only execute if payload has changed from previous execution */
  /** true: skip the call when the payload deep-equals the previous one.
   *  A function `(previous, next) => boolean` decides it yourself - return
   *  true when the payload HAS changed and the call should run. */
  detectChanges?: boolean | ((previous: any, next: any) => boolean)
  /** false: never treat this channel's handler return value as an
   *  IntraLink `{id, payload}` chain signal - for handlers that return
   *  domain data of that shape. Default true. */
  intraLink?: boolean | 'explicit'
  /** v5 declared chain: after a successful execution, call the next
   *  channel with the result. A handler's own link() return overrides it.
   *   'next/id'                          always
   *   result => 'next/id' | undefined    routed by the result (undefined: no chain)
   *   result => link(id, payload)        routed and reshaped
   *   {to: 'next/id' | fn, map: fn}      routed, and sends map(result) */
  link?: LinkTarget | {to: LinkTarget; map?: (result: any) => any}
  /** v5: ordered data pipeline - operators run in the order written.
   *  See schema/talent-definitions.ts (schema, required, when, select,
   *  map, distinct, tap). */
  pipe?: Operator[]
  /** v5: re-run a failed execution (handler threw or timed out) */
  retry?: RetryConfig
  /** v5: at most `limit` executions of this channel at once; extra
   *  calls wait in a queue of up to `queue` (default 0 = reject) */
  concurrency?: number | ConcurrencyConfig
  /** v5: while an execution is in flight, further calls JOIN it and all
   *  resolve with its one result (their own payloads are not run). For
   *  idempotent reads under a stampede: 10 concurrent cache misses run the
   *  handler once and every caller gets the data. Not with debounce or
   *  buffer, which already share one result per window. */
  share?: boolean
  /** v5: per-execution time limit in ms (alias of dispatchTimeout) */
  timeout?: number
  /** v5 held channel: called once, on the first call that finds no
   *  handler; it registers the handlers (e.g. imports and creates a panel).
   *  The call that triggered it is dispatched to them afterwards. */
  load?: () => unknown
  /** compiled: channel has retry/concurrency handling */
  _hasExtras?: boolean
  /** Store req/res payload in payload-state so cyre.get()/getPrevious()/
   *  getHistory() can see it. Default true. Set false to pass the payload
   *  straight through to the handler without keeping a reference to it -
   *  for large one-off payloads (documents, buffers, big arrays) a
   *  channel's own state has no use for after dispatch. Cannot be
   *  combined with detectChanges, which needs the stored previous
   *  payload to compare against. */
  keepPayload?: boolean
  /** How many previous request payloads to retain for getPrevious()/
   *  getHistory() (default 1, matching the single "previous payload"
   *  slot Cyre has always kept). 0 disables it. Ignored when keepPayload
   *  is false - there is nothing being stored to keep a history of. */
  history?: number
  /** State channel: the channel's job is to HOLD a value. A call with no
   *  subscribers stores the payload and resolves {ok: true, payload}
   *  instead of logging "no subscriber"; subscribers, when there are any,
   *  still run as usual. Read the current value with cyre.value<T>(id).
   *  Replaces the "identity handler" workaround (cyre.on(id, p => p)) apps
   *  used to keep a channel callable just so it could be read back.
   *  Cannot be combined with keepPayload: false. */
  state?: boolean
  /** Enable logging for this action */
  log?: boolean
  /** Priority level for execution during system stress */
  priority?: PriorityConfig

  /** Schema validation for payload. only execute hen these conditions are error free*/
  schema?: Schema<any>
  /** Block this action from execution */
  block?: boolean

  // State reactivity options
  /** Only execute when this condition returns true */
  condition?: ConditionFunction
  /** Select specific part of payload to watch for changes */
  selector?: SelectorFunction
  /** Transform payload before execution */
  transform?: TransformFunction

  // NEW: Execution Operators
  /** Execution strategy for multiple handlers */
  dispatch?: 'single' | 'parallel' | 'sequential' | 'race' | 'waterfall'

  /** Error handling strategy for multiple handlers */
  errorStrategy?: ErrorStrategy

  /** How to collect and return results from multiple handlers */
  collectResults?: CollectStrategy

  /** Timeout for multi-handler execution (milliseconds) */
  dispatchTimeout?: number

  //authentication: experimental
  auth?: {
    mode: 'token' | 'context' | 'group' | 'disabled'
    token?: string
    allowedCallers?: string[]
    groupPolicy?: string
    sessionTimeout?: number
  }

  // Internal optimization fields
  /** Pre-computed blocking state for instant use */
  _isBlocked?: boolean
  /** Reason for blocking if _isBlocked is true */
  _blockReason?: string
  /** True if action has no protections and can use fast path */
  _hasFastPath?: boolean
  /** save Pre-compiled channel operators list here */
  _pipeline?: TalentFunction[]
  /** Active debounce timer ID */
  _debounceTimer?: string

  /** Flag to indicate if this channel has schedule elements */
  _isScheduled?: boolean

  /** Branch ID if this channel belongs to a branch */
  _branchId?: string

  // Compiled pipelines (internal)

  _hasProtections?: boolean
  _hasProcessing?: boolean
  _hasScheduling?: boolean
  _processingTalents?: string[]
  _hasChangeDetection?: boolean
  /** Resolved keepPayload default (compile-pipeline.ts: keepPayload !== false) */
  _keepPayload?: boolean
  /** Resolved history length (compile-pipeline.ts: 0 when _keepPayload is
   *  false, otherwise action.history ?? 1) */
  _history?: number
  /** Resolved state flag (compile-pipeline.ts: state === true) */
  _isState?: boolean

  // system fields
  _timestamp?: number //latest call to channel timestamp
  _timeOfCreation?: number //time of channel creation timestamp
  _lastExecTime?: number // last successful execution time timestamp
  /** Synchronous throttle-slot reservation timestamp, set the instant a
   *  throttled call passes its gate check (before any await) and rolled
   *  back if that call's execution ultimately fails. Exists alongside
   *  _lastExecTime specifically to close a concurrency race: a burst of
   *  un-awaited cyre.call()s on the same channel would otherwise all read
   *  the same stale _lastExecTime (only written after a handler resolves)
   *  and all pass the throttle gate. See app.ts's call() throttle branch. */
  _throttleReservedAt?: number
  _executionDuration?: number //how long last execution took
  _executionCount?: number //how many times it has been successfully executed
  _errorCount?: number //error execution count
  /** Calls routed through the throttle gate, allowed and rejected alike -
   *  incremented once per call() in app.ts's throttle branch, before the
   *  gate check runs. */
  _throttleCount?: number
  /** Calls routed through the debounce window - incremented once per
   *  call() in app.ts's debounce branch, whether or not that call is the
   *  one that ends up settling the window. */
  _debounceCount?: number
  /** Calls routed through the buffer window - incremented once per
   *  call() in app.ts's buffer branch, same shape as _debounceCount. */
  _bufferCount?: number

  /** Allow indexing with string keys for additional properties */
  [key: string]: any
}

//dispatch
export type ExecutionOperator =
  | 'single'
  | 'parallel'
  | 'sequential'
  | 'race'
  | 'waterfall'
export type ErrorStrategy = 'fail-fast' | 'continue' | 'retry'
export type CollectStrategy = 'first' | 'last' | 'all' | boolean
export interface ExecutionMetadata {
  executionOperator: ExecutionOperator
  handlerCount: number
  strategy: ErrorStrategy
  collectStrategy: CollectStrategy
  executionTime: number
  hasTimeout: boolean
}

export interface MultiHandlerResult {
  ok: boolean
  payload: any
  message: string
  metadata: ExecutionMetadata
  individualResults?: any[]
  failedHandlers?: number
  successfulHandlers?: number
}

//payload

export type FusionFn = (payload: any, context: FusionContext) => any
export type PatternFn = (payload: any, history: any[]) => PatternResult

export interface FusionContext {
  spatialData: Array<{id: string; value: any; distance: number}>
  temporalData: Array<{id: string; values: any[]}>
}

export interface PatternResult {
  detected: boolean
  patterns: Array<{name: string; confidence: number}>
}

export type ActionPipelineFunction = (...args: any[]) => any

export type Result<T, E = Error> =
  | {kind: 'ok'; value: T}
  | {kind: 'error'; error: E}

export type On = (...args: any[]) => any

// Protection system types
export type ProtectionType =
  | 'system-recuperation'
  | 'required-payload'
  | 'zero-repeat-block'
  | 'throttle'
  | 'debounce'
  | 'change-detection'
  | 'schema-validation'
  | 'condition-check'
  | 'payload-selection'
  | 'payload-transform'

export interface BaseProtectionConfig {
  readonly type: ProtectionType
  readonly enabled: boolean
}

export interface ConditionConfig extends BaseProtectionConfig {
  readonly type: 'condition-check'
  readonly conditionFunction: ConditionFunction
}

export interface SelectorConfig extends BaseProtectionConfig {
  readonly type: 'payload-selection'
  readonly selectorFunction: SelectorFunction
}

export interface TransformConfig extends BaseProtectionConfig {
  readonly type: 'payload-transform'
  readonly transformFunction: TransformFunction
}

export interface ProtectionResult<T = unknown> {
  readonly success: boolean
  readonly proceed: boolean
  readonly data: T
  readonly scheduled: boolean
  readonly blocked: boolean
  readonly reason?: string
  readonly metadata: Readonly<Record<string, unknown>>
}

export interface ProtectionPipelineResult<T = unknown> {
  readonly ok: boolean
  readonly message: string
  readonly payload: T
  readonly blocked?: boolean
  readonly scheduled?: boolean
  readonly duration?: number
  readonly metadata?: Readonly<Record<string, unknown>>
}

export type ProtectionFunction<
  TConfig extends BaseProtectionConfig = BaseProtectionConfig
> = (config: TConfig, payload?: unknown) => Promise<ProtectionResult>

export interface ProtectionRegistry {
  readonly [key: string]: ProtectionFunction
}

export interface TimerManager {
  readonly create: (
    id: string,
    duration: number,
    callback: () => void
  ) => Promise<{success: boolean; error?: string}>
  readonly clear: (id: string) => boolean
  readonly exists: (id: string) => boolean
}

export interface ProtectionContext {
  readonly actionId: string
  readonly currentTime: number
  readonly systemState: {
    readonly isRecuperating: boolean
    readonly stress: number
  }
  readonly actionState: {
    readonly lastExecutionTime: number
    readonly previousPayload?: unknown
    readonly debounceTimerId?: string
  }
  readonly timerManager: TimerManager
}

/**
 * Group configuration following IO interface patterns
 */
export interface GroupConfig {
  /** Channel patterns to match (supports wildcards like 'sensor-*', 'floor-2-*') */
  channels: string[]
  /** Shared configuration applied to all matching channels */
  shared: Partial<IO> & {
    /** Group-specific middleware chain */
    middleware?: GroupMiddleware[]
    /** Alert configurations */
    alerts?: Record<string, AlertConfig>
  }
}

/**
 * Group middleware function type
 */
export type GroupMiddleware = (
  payload: ActionPayload,
  next: (payload?: ActionPayload) => Promise<any>
) => Promise<any>

/**
 * Alert configuration
 */
export interface AlertConfig {
  /** Threshold value for triggering alert */
  threshold: number
  /** Alert action identifier */
  action: string
  /** Alert condition type */
  condition?: 'offline' | 'anomaly' | 'error' | 'custom'
  /** Custom alert handler function */
  handler?: (channelId: string, alertType: string, data: any) => void
}

/**
 * Internal group state
 */
export interface GroupState {
  /** Group identifier */
  id: string
  /** Group configuration */
  config: GroupConfig
  /** Set of matched channel IDs */
  matchedChannels: Set<string>
  /** Array of middleware IDs applied to this group */
  middlewareIds: string[]
  /** Alert states tracking */
  alertStates: Map<string, AlertState>
  /** Whether group is active */
  isActive: boolean
  /** Creation timestamp */
  createdAt: number
}

/**
 * Alert state tracking
 */
export interface AlertState {
  /** Last time this alert was triggered */
  lastTriggered: number
  /** Number of times this alert has been triggered */
  triggerCount: number
  /** Whether alert is currently active */
  isActive: boolean
}

/**
 * Group operations result
 */
export interface GroupResult<T = any> {
  /** Operation success status */
  ok: boolean
  /** Result message */
  message: string
  /** Optional payload data */
  payload?: T
}

/**
 * Group statistics
 */
export interface GroupStats {
  /** Group identifier */
  id: string
  /** Number of matched channels */
  channelCount: number
  /** Number of active alerts */
  activeAlerts: number
  /** Total alert triggers */
  totalAlertTriggers: number
  /** Group uptime in milliseconds */
  uptime: number
  /** Middleware execution count */
  middlewareExecutions: number
}

/**
 * Group metrics
 */
export interface GroupMetrics {
  /** Group statistics */
  stats: GroupStats
  /** Per-channel metrics */
  channels: Record<
    string,
    {
      executionCount: number
      lastExecution: number
      errors: number
    }
  >
  /** Alert history */
  alertHistory: Array<{
    alertType: string
    channelId: string
    timestamp: number
    data: any
  }>
}

/**
 * Group operations interface
 */
export interface GroupOperations {
  /** Create a new group */
  create: (groupId: string, config: GroupConfig) => GroupResult<GroupState>
  /** Get group by ID */
  get: (groupId: string) => GroupState | undefined
  /** Update group configuration */
  update: (groupId: string, updates: Partial<GroupConfig>) => GroupResult
  /** Remove group */
  remove: (groupId: string) => boolean
  /** Get all groups */
  getAll: () => GroupState[]
  /** Get groups for a specific channel */
  getChannelGroups: (channelId: string) => GroupState[]
  /** Add channel to matching groups */
  addChannelToGroups: (channelId: string) => void
  /** Remove channel from groups */
  removeChannelFromGroups: (channelId: string) => void
}

export interface GroupAlert {
  id: string
  type: 'offline' | 'anomaly' | 'error' | 'custom'
  channelId: string
  timestamp: number
  data: any
  resolved: boolean
  resolvedAt?: number
}

export interface GroupPerformance {
  middlewareChainTime: number
  channelDistribution: Record<string, number>
  patternMatchEfficiency: number
  alertResponseTime: number
}

// Payload state specific types
export interface PayloadStateMetrics {
  totalChannels: number
  totalUpdates: number
  frozenChannels: number
  activeSubscriptions: number
  totalSnapshots: number
  historySize: number
  memoryUsage: {
    payloads: number
    history: number
    subscriptions: number
    snapshots: number
  }
}

export type PayloadUpdateSource = 'initial' | 'call' | 'pipeline' | 'external'

export interface PayloadValidationResult {
  valid: boolean
  errors?: string[]
  data?: ActionPayload
}

export interface PayloadComparison {
  equal: boolean
  differences: string[]
  similarity: number
}

export interface PayloadSubscriptionOptions {
  filter?: (payload: ActionPayload) => boolean
  immediate?: boolean
  once?: boolean
}

// NEW: Dual payload system types
export interface ChannelPayloads {
  /** Request payload (input to channel) */
  request: ActionPayload
  /** Response payload (output from channel execution) */
  response?: CyreResponse
  /** Metadata for tracking request/response lifecycle */
  metadata: {
    lastRequestTime: number
    lastResponseTime?: number
    requestCount: number
    responseCount: number
    averageResponseTime?: number
    lastError?: string
    status: 'idle' | 'pending' | 'completed' | 'failed'
  }
}

export interface PayloadDirection {
  direction: 'request' | 'response'
  timestamp: number
  correlationId?: string
}

export interface RequestResponsePair {
  request: {
    payload: ActionPayload
    timestamp: number
    source: PayloadUpdateSource
  }
  response?: {
    payload: CyreResponse
    timestamp: number
    executionTime: number
  }
  status: 'pending' | 'completed' | 'failed' | 'timeout'
  correlationId: string
}
// io buffer
export interface BufferOptions {
  /** how long a window stays open (ms), from its first call */
  window: number
  /** what the window delivers: the latest payload ('overwrite', default),
   *  every payload ('append': bare for 1 call, an array for 2+), or the
   *  first payload ('ignore') */
  strategy?: 'overwrite' | 'append' | 'ignore'
  /** close the window early once it has collected this many calls */
  maxSize?: number
}


/*

      C.Y.R.E - V.5 - T.Y.P.E.S

      Public handle, control handle, operators and init result.
      See docs/v5-rfc.md.

*/

/** Where a declared link goes: a channel id, or a function of the result */
export type LinkTarget =
  | string
  | ((result: any) => string | import('../components/cyre-dispatch').LinkSignal | undefined | null | false)

/** Returned by an operator to stop the call with status 'skipped' */
export type SkipSignal = typeof import('../schema/talent-definitions').SKIP
/** Returned by an operator to stop the call with status 'failed' */
export type FailSignal = typeof import('../schema/talent-definitions').FAIL

/**
 * A pipe operator: synchronous, returns the next payload (any value,
 * undefined included), SKIP or FAIL. The channel record is passed for
 * operators that need channel state (distinct reads the previous payload).
 */
export type Operator = (payload: any, channel: IO) => any

export interface RetryConfig {
  attempts: number
  /** ms between attempts, or a function of the attempt number (1-based) */
  backoff?: number | ((attempt: number) => number)
}

export interface ConcurrencyConfig {
  limit: number
  /** how many calls may wait for a slot; 0 rejects at the limit */
  queue?: number
}

export interface CallOptions {
  /** abort a pending call; resolves with status 'cancelled' */
  signal?: AbortSignal
  /** resolve with status 'failed' if the call takes longer (ms) */
  timeout?: number
}

/** v5 channel config: IO without the v4 talent fields */
export type ChannelConfig<P = any> = Omit<
  IO,
  | 'schema'
  | 'required'
  | 'condition'
  | 'selector'
  | 'transform'
  | 'detectChanges'
  | 'dispatchTimeout'
  | 'payload'
> & {payload?: P}

export interface RegisterResult {
  ok: boolean
  message: string
  payload?: any
}

export interface LockOptions {
  /** also lock every existing sub-branch */
  deep?: boolean
  /** also refuse new on() handlers (default: on() stays open) */
  strict?: boolean
}

export interface BranchOptions {
  /** held branch: called once, on the first call to an id under the
   *  branch that is not registered yet. It registers the branch's
   *  channels and handlers; the call is then taken. */
  load?: () => unknown
  /** lock the branch (soft) once load() finished. Default true */
  lockAfterLoad?: boolean
}

export interface CyrePublic {
  /** register (or update) one or more channels on this node */
  channel: (config: ChannelConfig | ChannelConfig[]) => RegisterResult
  on: (
    id: string,
    handler: EventHandler,
    options?: ListenerOptions
  ) => SubscriptionResponse
  call: <T = any>(
    id: string,
    payload?: ActionPayload,
    options?: CallOptions
  ) => Promise<CyreResponse<T>>
  get: (id: string) => any
  /** is the channel registered? (local id, or an absolute path) */
  has: (id: string) => boolean
  value: <T = ActionPayload>(id: string) => T | undefined
  history: (id: string) => ActionPayload[]
  /** remove a channel on this node; blocked once the node is locked */
  forget: (id: string) => boolean
  /** create a child branch of this node (held, with options.load) */
  branch: (id: string, options?: BranchOptions) => CyreBranch | false
  /** lock this node: no new channels, forgets or branches; on() stays
   *  open unless {strict: true} */
  lock: (options?: LockOptions) => RegisterResult
  /** pause / resume a timer of this node or one of its sub-branches */
  pause: (id: string) => boolean
  resume: (id: string) => boolean
  isLocked: () => boolean
  metrics: (id?: string) => any
}

export interface CyreBranch extends CyrePublic {
  id: string
  /** put this branch and its sub-branches to sleep: listeners stop, timers
   *  pause, calls resolve 'skipped' (state channels store and still succeed) */
  suspend: () => boolean
  /** with an id: resume one timer. Without: wake the branch - true when it
   *  is awake afterwards (control or a parent may still hold it) */
  resume: {
    (id: string): boolean
    (options?: ResumeOptions): boolean
  }
  /** this branch, or one above it, is suspended */
  isSuspended: () => boolean
  path: () => string
  /** remove this branch, its channels and its sub-branches */
  destroy: () => boolean
  /** run a held branch's loader now (prefetch); resolves when done */
  load: () => Promise<{ok: boolean; error?: string}>
  /** a held branch whose loader has finished, or a branch without one */
  isLoaded: () => boolean
}

export interface ShutdownOptions {
  /** end the host process after teardown (Node only). Default false */
  exit?: boolean
  code?: number
}

export interface CyreControl {
  /** no path: lock everything (strict). With a path: lock that node */
  lock: (path?: string, options?: LockOptions) => RegisterResult
  unlock: (path?: string) => RegisterResult
  /** reset payloads to their defaults (one channel, or all). Open
   *  debounce/buffer windows are cancelled unless {keepWindows: true} */
  clear: (id?: string, options?: {keepWindows?: boolean}) => {ok: boolean; cleared: number}
  /** change a channel's talents in place (add, adjust, or remove with
   *  undefined). Ignores locks; id and path cannot change. Open
   *  debounce/buffer windows are cancelled when their settings change, and
   *  a running timer restarts when interval, repeat or delay change */
  update: (id: string, patch: Partial<IO>) => RegisterResult
  /** the on() listeners of one channel (full id), optionally by name, or
   *  of every channel: suspend, resume or unsubscribe them. Ignores locks */
  listeners: (id?: string, name?: string) => ListenerHandle[]
  /** remove every channel, handler, branch, timer and lock */
  reset: () => {ok: boolean; removed: number}
  shutdown: (options?: ShutdownOptions) => Promise<{ok: boolean}>
  /** remove any channel, ignoring locks */
  forget: (id: string) => boolean
  pause: (id?: string) => void
  /** put a branch to sleep; the branch cannot lift this itself */
  suspend: (path: string) => boolean
  /** a suspended branch's path: lift control's suspend ({force: true} lifts
   *  the branch's own too). Otherwise resume one timer, or all */
  resume: (id?: string, options?: ControlResumeOptions) => boolean
  configure: (settings: Record<string, any>) => {ok: boolean; message: string}
  onError: (handler: (event: any) => void) => () => void
  intercept: (hooks: InterceptHooks) => () => void
  metrics: (id?: string) => any
  logLevel: (level: number) => void
}

export interface InterceptHooks {
  /** return false (or a CyreResponse) to stop the call */
  before?: (id: string, payload: ActionPayload) => boolean | CyreResponse | void
  after?: (id: string, payload: ActionPayload, response: CyreResponse) => void
}

export interface InitResult {
  ok: boolean
  message: string
  cyre: CyrePublic
  control?: CyreControl
}
