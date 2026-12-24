# Cyre API Reference (v5)

Method-by-method reference for Cyre 5. For the reasoning behind the design see [v5-rfc.md](v5-rfc.md); for upgrading from v4 see [MIGRATION.md](../MIGRATION.md).

**Contents:** [Entry points](#entry-points) · [Cyre.init](#cyreinitsettings) · [Public handle](#public-handle-cyre-and-every-branch) · [Control handle](#control-handle) · [Channel configuration](#channel-configuration) · [Pipe operators](#pipe-operators) · [Responses](#responses) · [Chaining](#chaining-link) · [Hooks](#hooks) · [Subpath entries](#subpath-entries) · [Types](#types)

## Entry points

```typescript
import {Cyre, cyre, link, isLink, schema, required, when, select, map, tap, distinct, SKIP, FAIL, skip, fail} from 'cyre'
import {useCyre, useBranch, useLog, log, LogLevel} from 'cyre'
```

| Export | What it is |
|---|---|
| `Cyre` | `{init, version}` - creates the instance |
| `cyre` | public handle of the instance (root node) - import it anywhere |
| `link`, `isLink` | `link(id, payload)` - the chain signal a handler returns; `isLink(value)` tells it from data |
| `schema`, `required`, `when`, `select`, `map`, `tap`, `distinct` | built-in pipe operators |
| `SKIP`, `FAIL`, `skip(reason)`, `fail(reason)` | stop signals for custom operators |
| `useCyre`, `useBranch`, `useLog` | hooks (plain functions, not React-specific) |
| `log` (alias `sensor`), `LogLevel` | the library's logger |

## `Cyre.init(settings?)`

```typescript
const {ok, message, cyre, control} = Cyre.init({
  breathing: {rates: {...}, stress: {...}, limits: {...}},
  timing: {recuperation: 30000}
})
```

- Synchronous. Starts the timer engine and the breathing system.
- **The first call owns the instance** and receives `control`. Every later call returns `{ok: false, control: undefined}`, logs a warning and ignores its settings.
- After `control.shutdown()` the next `Cyre.init()` creates a fresh instance and a new `control`. The old control handle answers every call with `ok: false`.
- Before init, every call and registration returns `status: 'rejected'`.

`settings` is optional; everything merges over defaults and out-of-range values are clamped with a warning. See the README's *Tuning breathing behavior* section for the full shape.

## Public handle (`cyre` and every branch)

The root `cyre` and every branch are **nodes** with the same methods. On a branch, a local id resolves to `<branch path>/<id>`; in `call`, `get`, `value`, `history`, `has` and `metrics`, an id containing `/` is used as an absolute path.

### `channel(config | config[])`

Register (or update) one or more channels on this node.

```typescript
cyre.channel({id: 'user/login', throttle: 500, pipe: [required(), distinct()]})
cyre.channel([{id: 'project/load'}, {id: 'project/save', priority: {level: 'critical'}}])
```

Returns `{ok, message, payload}` (`payload` is the compiled channel, or the per-item results for an array). Refused when the node is locked, when the config uses a v4 field (`schema`, `required`, `condition`, `selector`, `transform`, `detectChanges`, `dispatchTimeout`, `path` - the message names the replacement), or when protections conflict (throttle + debounce, buffer + throttle, buffer + debounce).

### `on(id, handler, options?)`

Subscribe a handler. Returns `{ok, message, id, unsubscribe, suspend, resume}`; `unsubscribe()` removes only that handler and always works, even after a lock. The same function cannot be subscribed twice to one channel. Allowed on a soft-locked node; refused by a strict lock or `control.lock()`.

```typescript
const sub = cyre.on('cart/updated', render, {name: 'header-badge'})
sub.suspend()                // stop delivery, stay registered
sub.resume()                 // deliver again, same place in the order
sub.resume({latest: true})   // state: true channels: also run once with the current value
```

| | Use it when |
|---|---|
| `suspend()` / `resume()` | the listener is coming back (a hidden panel, a muted logger). Works under any lock |
| `unsubscribe()` | its owner is gone. A suspended listener keeps its handler in memory |

- `options.name` is a role `control.listeners(id, name)` finds the listener by. Names may repeat. `id` (`cart/updated#3`) is unique but changes between runs, so do not hard-code it.
- A suspend applies from the next dispatch; a run already started finishes. Missed calls are not replayed.
- With every listener suspended, a call resolves `ok: false`, `status: 'skipped'` and logs no error. A `state: true` channel still stores the value and answers `ok: true`.
- `resume()` returns `false` while control keeps the listener suspended.
- The execution strategy follows the **active** listeners, as with `unsubscribe()`: with one left, `collectResults: 'all'` resolves with that handler's bare result, not an array.

### `call(id, payload?, options?)`

Send to a channel. Always resolves with a [`CyreResponse`](#responses); never throws for expected outcomes.

| Option | Effect |
|---|---|
| `timeout: ms` | the caller resolves with `status: 'failed'`, `error: 'timeout'` after `ms` |
| `signal: AbortSignal` | aborting resolves the caller with `status: 'cancelled'` |

A timeout or abort settles the caller; a handler that is already running is not interrupted. Without options the call takes the plain engine path (no extra promise or timer).

### `get(id)` · `value(id)` · `history(id)` · `has(id)`

| Method | Returns |
|---|---|
| `get(id)` | the channel's state record `{req, res, prevReq, metadata}` |
| `value(id)` | the current value (`req`) - the typed read for a `state: true` channel |
| `history(id)` | previous request payloads, newest first (`history: n` on the channel keeps more than one) |
| `has(id)` | `true` when the channel is registered |

### `forget(id)`

Remove one of **this node's own** channels and every handler on it. Refused for a channel that belongs to another node, and once the node is locked. `control.forget(id)` removes any channel.

### `branch(id, options?)`

Create a child node. Refused once this node is locked (a branch is a registration on its parent). Returns the branch handle, or `false`.

```typescript
const editor = cyre.branch('editor')
editor.channel({id: 'save'})              // registers editor/save
await cyre.call('editor/save', doc)

// held branch: registered on the first call into it
const share = cyre.branch('share', {load: () => import('./share').then(m => m.setup(share))})
```

| Option | Default | Effect |
|---|---|---|
| `load: () => unknown` | - | runs once, on the first call to an unregistered id under the branch; it registers the branch's channels and handlers, then the call is taken |
| `lockAfterLoad: boolean` | `true` | soft-lock the branch once `load()` finished |

A branch also has:

| Method | Effect |
|---|---|
| `id`, `path()` | its local id and full path (root `path()` is `''`) |
| `load()` | run a held branch's loader now (prefetch); resolves `{ok, error?}` |
| `isLoaded()` | `true` for a held branch whose loader finished, or a branch without one |
| `destroy()` | remove the branch, its channels and its sub-branches (refused once the branch or its parent is locked) |

`useBranch(node, {id})` creates the same branch and adds `isActive()` and `getStats()` (channel, subscriber, timer and child counts).

### `lock(options?)` · `isLocked()`

Lock this node. One-way: a public handle cannot unlock.

| Option | Effect |
|---|---|
| none | **soft**: no new channels, `forget()` or child branches on this node; `on()` stays open |
| `strict: true` | also refuse new `on()` handlers |
| `deep: true` | also lock every existing sub-branch |

Existing children are not affected unless `deep` is set: they keep registering until they lock themselves or `control.lock()` locks everything. Calls are never blocked by a lock.

### `pause(id)` · `resume(id)`

Pause or resume one timer (an `interval`/`delay` channel) in this node's subtree. The root can pause any channel, a branch only its own. Pausing everything is `control.pause()`.

### `metrics(id?)`

With an id: that channel's metrics (`executionCount`, `errorCount`, `hasFastPath`, `hasProtections`, `available`, ...). Without: `{path, channels: [...]}` for every channel of this node.

### `suspend()` · `resume(options?)` · `isSuspended()` (branches)

Put a branch and its sub-branches to sleep. Listeners stop, including ones added later, and timers pause. Calls resolve `skipped` with no error; a `state: true` channel stores the value and answers `ok: true`. The pipe still runs. `resume()` returns `true` when the branch is awake (control or a parent may still hold it); `resume({latest: true})` delivers current values of state channels. `resume(id)` still resumes one timer. Works under any lock.

## Control handle

Returned once, by the first `Cyre.init()`. Keep it in the app shell.

| Method | Effect |
|---|---|
| `lock(path?, options?)` | no path: lock **everything**, strictly (no channels, branches, forgets or handlers). With a path: lock that node (`{deep?, strict?}`) |
| `unlock(path?)` | no path: unlock everything. With a path: that node |
| `clear(id?, {keepWindows?})` | every channel (or one) back to its default payload; counters, throttle windows and `distinct()` memory reset; open debounce/buffer windows cancelled (their callers resolve `cancelled`) unless `keepWindows: true`. Channels, handlers and interval timers stay |
| `reset()` | remove every channel, handler, branch, timer, lock and held loader; settings and the engine stay. Returns `{ok, removed}` |
| `shutdown({exit?, code?})` | stop Cyre: everything `reset()` does, plus breathing and the timer engine. Ends the Node process only with `exit: true`. Retires this control handle |
| `forget(id)` | remove any channel, ignoring locks |
| `listeners(id?, name?)` | the `on()` listeners of one channel (full id), or of all: `{id, channel, name, suspended, suspendedBy, suspend(), resume(), unsubscribe()}`. Ignores locks. `suspended`/`suspendedBy` are a snapshot. A listener cannot lift control's suspend; control's `resume()` leaves a listener that suspended itself asleep unless `{force: true}` |
| `suspend(path)` | suspend a branch; the branch cannot lift this. `resume(path)` lifts it, `{force: true}` lifts the branch's own too |
| `pause(id?)` / `resume(id?)` | a timer, schedule task, orchestration or cloud source by id - or, with no id, every user timer (the breathing timer keeps running) |
| `configure(settings)` | merge new breathing/timing settings at runtime |
| `onError(fn)` | receive every ERROR/CRITICAL event (handlers, timers, dispatch); returns an unsubscribe function |
| `intercept({before?, after?})` | `before(id, payload)` returning `false` (or a response) stops the call with `status: 'rejected'`; `after(id, payload, response)` observes. Returns a remove function. Costs one boolean read per call while none is registered |
| `metrics(id?)` | system metrics, or one channel's |
| `logLevel(level)` | console threshold (`LogLevel.DEBUG` ... `LogLevel.CRITICAL`, default ERROR) |

## Channel configuration

```typescript
interface ChannelConfig {
  id: string                    // local to the node
  payload?: any                 // default; control.clear() resets to it
  description?: string
  tags?: string[]
  state?: boolean               // holds a value; call(id) with no payload re-sends it; callable with no subscriber

  // protections (fixed order)
  block?: boolean
  throttle?: number             // ms between executions; excess calls resolve 'throttled'
  debounce?: number             // ms; calls in a window share one result
  maxWait?: number              // with debounce: flush after this long at most
  buffer?: {window: number; strategy?: 'overwrite' | 'append' | 'ignore'; maxSize?: number}
  concurrency?: number | {limit: number; queue?: number}  // queue 0 (default) rejects at the limit
  share?: boolean               // calls during an execution join it and get its result
  priority?: {level: 'critical' | 'high' | 'medium' | 'low' | 'background'}

  // data pipeline - runs in the order written
  pipe?: Operator[]

  // scheduling
  delay?: number
  interval?: number
  repeat?: number | true        // 0 never runs; true forever; interval requires repeat

  // execution
  dispatch?: 'parallel' | 'sequential' | 'race' | 'waterfall'  // 2+ handlers; default parallel
  errorStrategy?: 'fail-fast' | 'continue'
  collectResults?: 'first' | 'last' | 'all'
  timeout?: number              // per execution, single- and multi-handler
  retry?: {attempts: number; backoff?: number | ((attempt: number) => number)}
  link?: string | ((result) => string | LinkSignal | undefined) | {to: string | fn; map?: (result) => any}
                                // declared chain after a successful run (see Chaining)
  intraLink?: true              // v4 chaining: a returned {id, payload} chains (default: link() only)

  // held channel
  load?: () => unknown          // runs once, on the first call that finds no handler

  // storage
  keepPayload?: boolean         // false: pass the payload through without storing it
  history?: number              // previous payloads kept (default 1; 0 disables prevReq)

  log?: boolean
}
```

Notes:
- `retry` re-runs only execution failures (a handler threw or timed out), never a payload the pipe rejected. The response carries `metadata.attempts`.
- `concurrency` holds a slot from the start of the call until it settles; a queued call reports `metadata.queued: true`. A call still waiting when the channel is forgotten resolves `cancelled`, and so does one whose `signal` aborted or `timeout` expired while it waited (its handler never runs).
- `share: true` runs one execution at a time: calls that arrive while it runs join it, resolve with the same response (`metadata.shared: true`), and their own payloads are not run. Use it for idempotent reads under a stampede (cache misses, token refresh). Joining callers do not spend a throttle; failures are shared too. Not allowed with `debounce` or `buffer`, which already give every caller in a window one result.
- `buffer`: `'overwrite'` (default) delivers the latest payload, `'ignore'` the first, `'append'` all of them (a bare payload for one call, an array for two or more). `maxSize: n` closes the window early once it has `n` calls.
- `load`: Cyre runs a given function once (concurrent first calls share it). If it throws, the call resolves `failed` and the next call tries again. The call that triggered it is dispatched once, to the handlers that exist when `load()` finishes, so throttle, debounce and pipe are not applied twice. Use it for channels whose handler lives in a module loaded on first use (a panel).
- `state: true` cannot be combined with `keepPayload: false`.

## Pipe operators

An operator is a synchronous function `(payload, channel) => next`. Any return value, `undefined` included, is the next payload. Return `SKIP` / `skip(reason)` to stop with `status: 'skipped'`, `FAIL` / `fail(reason)` to stop with `status: 'failed'`. A thrown error becomes `failed`.

| Operator | Result |
|---|---|
| `schema(validator)` | validated data, or `failed`. The validator may return a boolean or `{ok, data?, errors?}` (any `cyre/schema` schema) |
| `required()` | the payload, or `failed` for `undefined`, `null`, `''`, `[]`, `{}` (Date, Map, Set and class instances pass) |
| `when(predicate)` | the payload, or `skipped` |
| `select(fn)` | `fn(payload)` |
| `map(fn)` | `fn(payload)` |
| `tap(fn)` | the payload unchanged; `fn` runs for its side effect |
| `distinct({deep?, equals?})` | the payload, or `skipped` when it equals the last value this operator let through on this channel. `deep` (default true) compares by value up to 8 levels; `deep: false` one level; `equals(prev, next)` returns true when the two are the same. Works with `keepPayload: false` |

The pipe is compiled once at `channel()` time. A channel with no pipe, protections, scheduling, retry or concurrency stays on the fast path.

## Responses

```typescript
interface CyreResponse<T = any> {
  ok: boolean            // status === 'executed'
  status: 'executed' | 'skipped' | 'throttled' | 'scheduled' | 'failed' | 'rejected' | 'cancelled'
  payload: T | null      // the handler's return value
  message: string
  error?: string | boolean
  metadata?: {executionTime?, intraLink?, chainResult?, attempts?, queued?, validationPassed?, ...}
}
```

| Status | Meaning |
|---|---|
| `executed` | handler(s) ran and at least one succeeded |
| `skipped` | `when` / `distinct` / a custom `SKIP` stopped it, or `repeat: 0` |
| `throttled` | inside the throttle window |
| `scheduled` | a `delay` / `interval` timer was armed |
| `failed` | a handler threw, timed out, every handler failed, the pipe failed, a loader failed, or a `link()` hop failed (`metadata.failedAt`; a cycle cut off at 10 hops has `error: 'max-chain-depth'`) |
| `rejected` | unknown channel, a `block: true` channel (`error: 'blocked'`), not initialized, recuperating (non-critical), interceptor, concurrency limit |
| `cancelled` | its debounce/buffer window was dropped (forget, clear, reset), or the call was aborted or timed out (including while queued) |

## Chaining: declared `link` and `link()`

```typescript
// declared on the channel
cyre.channel({id: 'order/place', link: 'order/placed'})
cyre.channel({id: 'order/check', link: r => (r.ok ? 'order/place' : 'order/rejected')})
cyre.channel({id: 'order/placed', link: {to: 'mail/send', map: r => ({to: r.email, template: 'receipt'})}})

// returned by the handler (overrides a declared link)
cyre.on('order/place', order => link('order/placed', order))

// tests
isLink(handlerResult)   // true for link(...) - not for a plain {id, payload}
```

| Form | Next channel receives |
|---|---|
| `link: 'id'` | the handler's result |
| `link: result => 'id' \| undefined` | the result; `undefined` (or `null`/`false`) means no chain |
| `link: result => link(id, payload)` | `payload` |
| `link: {to: 'id' \| fn, map}` | `map(result)` |
| handler returns `link(id, payload)` | `payload` |

Only a successful call chains; a multi-handler channel links its collected result once. The first response carries `metadata.intraLink` (`{id, payload, declared?}`) and `metadata.chainResult`. **A link to an unregistered channel resolves `failed`** (`error: 'link-target-missing'`); a route function that throws resolves `failed` (`error: 'link-threw'`). Chains stop after 10 hops. Locking a node warns about static `link` targets that don't exist. On v5 channels a returned `{id, payload}` object is plain data (a one-time warning when one looks like a v4 chain); `intraLink: true` restores v4 behavior for a channel, and `intraLink: false` turns off chaining by return value (a declared `link` still applies).

## Hooks

| Hook | Use |
|---|---|
| `useCyre<TPayload, TResponse>(node, config)` | typed wrapper for one channel: `.call()`, `.on()`, `.value()`, `.forget()`, `.get()` (the channel's config) and `.getStats()`. With an `id` that already exists it attaches to it; without an `id` it mints `hook-xxxx` (do not do that in a re-rendering path) |
| `useBranch(node, {id, maxDepth?})` | a branch with `getStats()` and `isActive()` |
| `useLog({level?, actionId?, eventType?})` | `.on(handler)` subscribes to the log stream (default ERROR and above) |

## Subpath entries

All entries share one engine and one set of context stores.

| Entry | Exports |
|---|---|
| `cyre/schedule` | `schedule` - `daily`, `weekly`, `onDate`, `interval`, `once`, `task`, `pause`, `resume`, `cancel`, `list`, `get` |
| `cyre/orchestration` | `orchestration` - `keep`, `activate`, `call`, `get`, `list`, `forget`, `pause`, `resume`, `getStatus` |
| `cyre/metrics` | `useMetrics`, `findUnused`, `findNeverExecuted`, `hottest`, `slowest`, `errorProne`, `mostGated` and their types |
| `cyre/schema` | the schema builder: `object`, `string`, `number`, `array`, `union`, `optional`, ... |
| `cyre/cloud` | `useCloud`, `poll`, `supabaseLive` and their types |

Loading `cyre/schedule`, `cyre/orchestration` or `cyre/cloud` registers that subsystem with the control plane, so `control.reset()`, `pause()` and `resume()` reach its tasks. Registration through them follows the root lock.

## Types

Exported from `cyre`: `ActionPayload`, `CallOptions`, `CallStatus`, `ChannelConfig`, `ConcurrencyConfig`, `BranchOptions`, `CyreBranch`, `CyreControl`, `CyrePublic`, `CyreResponse`, `EventHandler`, `InitResult`, `InterceptHooks`, `LinkTarget`, `LockOptions`, `Operator`, `RegisterResult`, `RetryConfig`, `ShutdownOptions`, `SubscriptionResponse`, `CyreUserConfig`, `DistinctOptions`, `StopSignal`, `LinkSignal`, `UseCyreConfig`, `CyreHook`, `HookInstance`, `UseBranchConfig`, `BranchHandle`, `BranchConfig`, `UseLogConfig`, `LogHook`, `SensorEvent`, `MetricEvent`, `SensorLogEvent`.
