# Changelog

## 5.2.1

### Added

- **Suspend a whole branch.** `branch.suspend()` / `resume({latest?})` / `isSuspended()`, and
  `control.suspend(path)` / `control.resume(path, {force?})`. Listeners in the branch and its sub-branches sleep,
  including ones added later, and timers pause. Calls resolve `skipped`; `state: true` channels store the value. Dispatch cost is unchanged.
  `control.resume()` now returns a boolean.
- **`useCloud().on()` takes `{name}`** and is typed to return the full listener handle, like `useCyre`.
- **Suspend and resume listeners.** `on()` now returns `suspend()`, `resume({latest?})` and `id` next to
  `unsubscribe()`, and takes `{name}`. A suspended listener keeps its registration and its place in `sequential` and
  `waterfall` channels, and can come back under a strict lock. `control.listeners(id?, name?)` finds listeners to
  suspend, resume or unsubscribe. A call whose listeners are all suspended resolves `skipped` without an error. Dispatch
  cost is unchanged. System metrics add `stores.suspendedHandlers`.
- **`share: true` channel option.** While an execution is running, further calls join it and resolve with its one
  result (`metadata.shared: true`) instead of running again. 10 concurrent cache misses now mean one handler run and 10
  served callers; before, the closest option was `throttle`, which served the first caller and rejected the other 9.
  Joining callers do not spend a throttle, failures are shared too, and it cannot be combined with `debounce` or
  `buffer`. Plain channels keep the fast path.

### Fixed

- **Types work under `moduleResolution: nodenext`.** The published `.d.ts` files imported each other without extensions, so consumers got unresolved imports and `any`. The build now adds them.
- **`Cyre.version` reports the published version.** It was still `5.0.0`; a test now compares it with `package.json`.
- **An old `unsubscribe()` no longer removes a later subscription of the same function.** It matched by function; it is
  now bound to its own registration.
- **`schedule.task()` validates triggers at registration.** An impossible cron (`61 25 * * *`), a wrong field count, a
  zero step, a reversed range, an invalid `time`/`date`/`days` or an unknown `timezone` used to be accepted and then
  silently never fire (or fail only when armed). They now return `ok: false` with the reason. Cron fields also accept
  day and month names (`MON-FRI`, `JAN,JUL`) and `7` for Sunday, as the trigger type's own documentation showed.
- **`hottest()` no longer ranks idle channels first.** It ranks by `rate`, which is 0 for every channel until the first
  metrics tick, so its order was arbitrary until then. Ties now fall back to the lifetime count (and the reverse for
  `by: 'count'`).
- **A channel whose handler ran and threw is no longer `neverExecuted`.** `count` counts successful executions only, so
  a crashing channel read as never having run.
- **The startup message is one line, `Cyre online`,** after the banner. SUCCESS and SYS lines now print with
  `console.log`; they used to go to `console.error` and show red in browser devtools.

- **A failed `link()` chain now fails the root call.** When any hop further down a chain resolves with
  `status: 'failed'` (a handler error, a timeout, a missing target), every caller above it resolves with `ok: false` and
  `status: 'failed'`. The innermost `message` and `error` travel up unchanged, and `metadata.failedAt` names the channel
  where the chain broke. Skipped, throttled and rejected hops are outcomes, not failures, and leave the root `ok`. A
  channel's own `retry` does not re-run its handler for a failure further down its chain.
- **The 10-hop cycle guard reports the cutoff.** A chain that hits it (usually an accidental `a -> b -> a` cycle) now
  resolves with `ok: false`, `error: 'max-chain-depth'` instead of `ok: true`.
- **A static `link` to a held branch loads the branch.** `link: 'emergency/isolate-sector'` used to fail with "not a
  registered channel" until something called into the held branch first. It now loads it on demand, like `call()` does.
- **Aborted or timed-out calls no longer run when they leave a `concurrency` queue.** A call whose `signal` aborted (or
  whose `timeout` expired) while it waited for a slot resolves `cancelled` and hands the slot straight back instead of
  running the handler for nobody. A handler that is already running is still not interrupted.
- **Blocked channels say they are blocked.** Calling a `block: true` channel used to log a CRITICAL "Call timeout -
  channel is not responding". It now logs a warning, "Call rejected - channel is blocked (block: true)", and resolves
  with `status: 'rejected'`, `error: 'blocked'`. Registering one logs a single warning instead of two errors.
- **`buffer.maxSize` and `strategy: 'ignore'` now work.** Both were accepted at registration but ignored at runtime.
  `maxSize: n` closes a window as soon as it has collected `n` calls (the batch is sealed at once, so a synchronous burst
  cannot overfill it, and call `n + 1` starts the next window). `'ignore'` delivers the first payload of the window.
  An unknown `strategy` or a `maxSize` that is not a whole number of 1 or more is rejected at registration.
- **`buffer` with `'append'` no longer spreads array payloads.** `call(['a'])` then `call(['b'])` used to deliver
  `['a', ['b']]`; it now delivers `[['a'], ['b']]`. Appending is also O(1) per call instead of copying the batch.
- **`distinct()` compares circular and very deep payloads correctly.** Past 8 levels the comparison used to give up
  and report "changed", so two equal circular payloads both executed. It now continues with a cycle-aware, stack-safe
  walk. Ordinary payloads stay on the old path and allocate nothing.
- **The internal shutdown no longer exits by default.** `control.shutdown()` already exited only with
  `{exit: true}`; the engine function underneath now has the same default, so the two cannot disagree.
- **`pnpm benchmark` and `pnpm benchmark:speed` run again.** `demo/benchmark.ts` and `demo/speed-test-demo.ts` imported
  the removed `cyre/compat` and are ported to v5. The other demos that still used the v4 API were removed;
  they remain in git history.

## 5.0.0

Breaking release. See `MIGRATION.md`. Design: `docs/v5-rfc.md`.

### Breaking

- **Owned instance.** `const {cyre, control} = Cyre.init(settings)` creates the instance. Only the first `Cyre.init()`
  receives `control`; later calls get `{ok: false, control: undefined}` and their settings are ignored. `Cyre.init()` is
  synchronous.
- **Two handles.** The public `cyre` (and every branch) registers, subscribes, calls and locks itself. `control` alone
  unlocks, clears, resets, shuts down, pauses everything and changes settings. Both handles are frozen.
- **`cyre.action()` → `cyre.channel()`.** `components/cyre-actions.ts` is now `components/cyre-channel.ts`.
- **Talents → `pipe`.** `schema`, `required`, `condition`, `selector`, `transform` and `detectChanges` are replaced by an
  ordered `pipe: [schema(s), required(), when(fn), select(fn), map(fn), distinct(), tap(fn)]`. `cyre.channel()` rejects
  the old fields and names the replacement in its error.
- **Locks per node.** `cyre.lock()` freezes root only; each branch locks itself (`branch.lock({deep?, strict?})`);
  `control.lock()` freezes everything. Only `control` unlocks. A lock freezes channels, `forget()` and new branches;
  `on()` stays open (late outposts) unless the lock is strict. `control.lock()` is strict.
- **`link()` is the only chain signal** on v5 channels; a returned `{id, payload}` is plain data (`intraLink: true`
  restores the v4 behavior per channel).
- **`control.clear()`** resets payloads to defaults; **`control.reset()`** removes every channel; **`control.shutdown()`**
  no longer ends the process unless called with `{exit: true}`.
- **Subpath entries.** `cyre/schedule`, `cyre/orchestration`, `cyre/metrics`, `cyre/schema`, `cyre/cloud`.
  The core entry no longer contains them, keeping the core bundle lean with shared ESM chunks across all subpaths.
- Removed from the public object: `status()`, `getPrevious`/`hasChanged`
  (`cyre.get(id).prevReq`, `distinct()`), `getHistory` (`cyre.history(id)`), `dispatchTimeout` (`timeout`),
  `errorStrategy: 'retry'` (`retry`), `useCollective`, and `useGroup`. (`path()` exists on every node; root returns `''`.)

### Added

- **Declared `link`.** `cyre.channel({id, link: 'next/id'})` sends the handler's result to the next channel after a
  successful run; `link: result => id | undefined` routes by the result; `link: {to, map}` reshapes it. A handler's own
  `link()` overrides it; a multi-handler channel links its collected result once. `isLink(value)` (tests) tells a chain
  signal from data.
- **A link to an unregistered channel fails** (`status: 'failed'`, `error: 'link-target-missing'`) instead of returning
  the link object as data; locking a node warns about static `link` targets that don't exist.
- **Held work.** `channel({id, load})`: the first call that finds no handler runs `load()` (e.g. import and create a panel)
  and is then dispatched to it. `branch(id, {load, lockAfterLoad?})`: the first call to an unregistered id under the
  branch loads it, locks it (soft) and takes the call; `branch.load()` prefetches. Loaders run once; a failure is
  retried on the next call.
- `node.pause(id)` / `node.resume(id)` for a node's own timers; `node.has(id)` - is a channel registered.
- `control.clear(id?, {keepWindows: true})` resets payloads but lets open debounce/buffer windows settle (v4
  `resetPayload` behavior).
- A v5 channel whose handler returns a v4-style `{id, payload}` aimed at a real channel logs a one-time warning
  pointing at `link()`.
- Per-call options: `cyre.call(id, payload, {signal, timeout})`.
- Channel `retry: {attempts, backoff}` and `concurrency: n | {limit, queue}`.
- `control.intercept({before, after})`, `control.onError(fn)`, `control.configure(settings)`, `control.logLevel(level)`.
- `SKIP`, `FAIL`, `skip(reason)`, `fail(reason)` for custom operators.
- `scripts/migrate-v5.ts` (`pnpm migrate:v5 <dir> [--write]`).
- `demo/v5-quick-start.ts`, `test/cyre-v5.test.ts`.

### Changed

- `distinct()` remembers the last value at its own position in the pipe (`context/operator-state.ts`), so a later
  `map()` that stamps a timestamp no longer defeats it, and it works with `keepPayload: false`.
- `branch.destroy()` is synchronous; `getStats()` returns real counts.
- Registration messages say "Channel registered/updated".
- Core no longer imports schedule, orchestration or cloud: they register with the control plane
  (`context/control-state.ts`) when loaded.

### Performance

- Concurrency queues hand slots over in O(1) (they used `Array.shift()`, O(n) per handover): 20,000 queued calls on a
  `concurrency` channel went from 57k to 179k calls/s.
- A channel `timeout` no longer arms a timer for a handler that returns synchronously, and a timer that is needed costs one
  promise instead of three: overhead on the fast path went from 32% to 13%.
- `demo/v5-speed-demo.ts` (`pnpm benchmark:v5`): speed, concurrency, retry, held work, locks and mixed load on the v5 API.

### Docs

- Rewritten for v5: `docs/cyre-api-reference.md`, `docs/CYRE-USAGE-GUIDE.md`, `docs/CYRE-LOGIC.md`,
  `docs/channel-architecture.md`, `docs/hotpath-performance-analysis.md` (measured v4 vs v5 numbers).
- `comprehensive-guide-to-cyre.md`, `cyre-dynamic-live-features.md` and `cyre-design-patterns-in-holo-carousel.md`
  are marked as written for v3/v4.

### Internals

- `context/control-state.ts`: init generation, lock tree, subsystem registry, interceptors, concurrency slots.
- `components/cyre-node.ts` (public handle for root and branches) and `components/cyre-control.ts` (`Cyre.init`,
  control handle).
- The timer engine no longer maintains `executionGroups`/`precisionGroups` on every keep/forget; `status()` computes them
  on demand.
- The console log threshold moved from a module-level `let` in `sensor.ts` into `context/sensor-state.ts`.
- `build.ts` builds every entry with shared ESM chunks (one engine state across subpaths) and one CJS bundle with
  per-entry re-export files.


## 4.8.3

Fixes from `claude/cyre-analysis-2026-11.md`. Regression tests are in `test/cyre-core-fixes.test.ts`.

### Behaviour changes to check in your app

- **Multi-handler `ok`** - a call where every handler fails is now `ok: false`. `errorStrategy: 'continue'` used to force
  `ok: true` (with a `null` payload). It now only means "keep running the remaining handlers".
- **`dispatch: 'race'`** resolves with the first handler to succeed, not the first to settle. A fast failure no longer
  beats a slower success.
- **A call with no payload** delivers the channel's default `payload`, else `undefined`, on every channel. Channels with
  a protection or talent used to re-send the last payload, while fast-path channels did not. Use `state: true` for a
  channel that should re-send its current value. An explicit `null` is delivered as `null`.
- **`selector` / `transform` returning `undefined`** now delivers `undefined`. The original payload used to pass through.
- **`detectChanges` and `cyre.hasChanged()`** compare plain objects, arrays and Dates by value (up to 8 levels deep)
  instead of one level by reference.
- **`buffer` with `throttle` or `debounce`** is rejected at registration. The buffer was silently ignored before.
- **`repeat: 0`** no longer executes once.
- **`cyre.pause()`** with no id leaves the breathing timer running.
- A timer callback that throws uses up one of a counted timer's repeats. A one-shot timer used to retry forever.

### Added

- `CyreResponse.status`: `'executed' | 'failed' | 'skipped' | 'throttled' | 'scheduled' | 'rejected' | 'cancelled'`.
- `detectChanges: (previous, next) => boolean` - your own comparator.
- `intraLink: false` on a channel - its handler's return value is never read as an IntraLink signal.

### Fixed

- A debounced call that landed while the previous window's handler was still running was lost and resolved with the
  previous window's result. Same for buffer, where `'append'` also redelivered the earlier batch.
- `cyre.forget(id)` or `TimeKeeper.pause(id)` from inside that timer's own callback was undone when the callback returned.
- An IntraLink cycle (`a -> b -> a`) never stopped: the 10-hop guard was always handed depth 0.
- `cyre.forget(id)` left the channel's debounce and buffer timers running; an old buffered payload could be delivered to
  a re-registered channel.
- Interval timers kept dispatching a channel's old configuration after it was re-registered.
- `cyre.clear()` followed by `cyre.init()` left breathing off.
- A synchronous throw in one parallel handler skipped the remaining handlers.
- `dispatchTimeout` was ignored on single-handler channels.
- Multi-handler failures were not counted in `_errorCount` or reported to `useMetrics`.
- `required: true` rejected `Date`, `Map`, `Set` and class instances as "empty object".
- A backward step of the system clock stalled every interval and debounce by the size of the step.
- Recuperation flapped on and off when stress hovered at the threshold; it now exits only below `stress.medium`.

### Performance

- Arming or removing a timer no longer scans the timeline or rewrites metrics state: ~4 us per debounced call at any
  timer count (was 25 us at 500 active timers, 175 us at 8,000).
- Per-channel `errors` is a bounded list of the last 10 instead of an ever-growing array copied on each failure.
- Stress calculation no longer goes through a `JSON.stringify`-keyed memoize; metrics state is frozen on write, not on
  every read.

## Unreleased (4.8.0)

### Added

- **State channels** - `cyre.action({id, state: true})` marks a channel that holds a value. Called with no subscribers it
  stores the payload and resolves `{ok: true, payload}`, with no "no subscriber" error. Called with no payload it
  re-broadcasts its current value. Subscribers still run as usual. Read it with the typed **`cyre.value<T>(id)`**, also
  available as `useCyre(...).value()`. This replaces the `cyre.on(id, p => p)` identity-handler workaround. It cannot be
  combined with `keepPayload: false`.
- **`useCloud`** - live and polled cloud data feeding channels: `poll()` and `supabaseLive()` sources, plus custom
  sources. The client can be a getter, channel names and filters can be getters, and `resync` can be a function. See
  `claude/use-cloud-guide.md`.

### Fixed

- The quartz engine no longer busy-loops while idle (it used ~34% CPU with zero channels).
- Multi-handler dispatch clears its timeout timer (it left one live timer per call).
- Memory stress reads real memory pressure instead of `heapUsed / heapTotal` (which pinned it at 1.0).
- Registering or re-registering a channel after its handlers no longer drops all but the first handler.
- A failed `cyre.init()` no longer exits the host process: it used to call `shutdown()`, which runs
  `process.exit(0)`, so a server whose Cyre failed to start stopped silently with a success code. It now resets and
  returns `{ok: false}`.
- `cyre.shutdown({exit: false})` stops Cyre without ending the process. Plain `cyre.shutdown()` still exits, as
  documented.

## 4.0.0 (2025-05-19)

### Breaking Changes

#### Logic realignment

- **Interval Execution**: First execution now waits for the interval instead of executing immediately

  - This aligns with JavaScript's `setInterval` behavior and creates a more predictable timing model
  - Example: `{interval: 1000, repeat: 3}` now waits 1000ms before first execution

  ```typescript
  // v4.0 behavior:
  // Would execute at 1s, then at 2s, then at 3s (3 total executions)
  cyre.action({id: 'refresh', interval: 1000, repeat: 3})
  cyre.call('refresh') // First execution happens after waiting 1000ms
  ```

- **Repeat Count Definition**: `repeat` now specifies the TOTAL number of executions

  - `repeat: 3` means execute exactly 3 times total (previously could result in 4 executions)
  - `repeat: 1` means execute exactly once after the interval
  - `repeat: 0` means do not execute (new behavior)

  ```typescript
  // v4.0 behavior:
  // Executes exactly 3 times total
  cyre.action({id: 'task', interval: 1000, repeat: 3})
  cyre.call('task')

  // v4.0 - zero repeat behavior:
  cyre.action({id: 'register-only', interval: 1000, repeat: 0})
  cyre.call('register-only') // Nothing happens, action is registered but not executed
  ```

- **Delay**: delay only affects the initial execution. overwrites interval (new behavior)

  - `{delay: 500}` = Wait 500ms, execute
  - `{delay: 0}` = Wait 0ms, execute after waiting 0ms (new behavior)

  ```typescript
  // v4.0 behavior:
  cyre.action({id: 'immediate', delay: 0})
  cyre.call('immediate') // Executes immediately (after 0ms)

  cyre.action({id: 'delayed', delay: 500})
  cyre.call('delayed') // Executes after 500ms
  ```

- **Combined Delay and Interval**: delay acts as initial wait, then intervals take over

  - `{delay: 500, interval: 1000, repeat: 3}` = Wait 500ms, execute, wait 1000ms, execute, wait 1000ms, execute
  - `{delay: 0, interval: 1000, repeat: 3}` = Wait 0ms, execute, wait 1000ms, execute, wait 1000ms, execute

  ```typescript
  // v4.0 - delay + interval combined:
  cyre.action({id: 'combined', delay: 500, interval: 1000, repeat: 3})
  cyre.call('combined')
  // Execution timeline:
  // 500ms: First execution
  // 1500ms: Second execution (+1000ms interval)
  // 2500ms: Third execution (+1000ms interval)
  ```

- **Channels with intervals**: Cyre does not run the same instance of channel with same id in parallel. it queues.

  ```typescript
  // If you call the same action multiple times:
  cyre.action({id: 'sequential', interval: 1000, repeat: 3})
  cyre.call('sequential', {value: 'A'}) // Queues 3 executions of A
  cyre.call('sequential', {value: 'B'}) // Queues 3 executions of B after A completes
  ```

- **Edge case scenarios**: Cyre handles priority between timing options

  ```typescript
  // Priority order for timing options:
  // 1. Delay (if specified)
  // 2. Interval
  // 3. Default immediate execution

  cyre.action({
    id: 'priority-test',
    delay: 500, // Takes precedence for initial execution
    interval: 1000, // Used for subsequent executions
    repeat: 3
  })

  // Result: Wait 500ms → Execute → Wait 1000ms → Execute → Wait 1000ms → Execute
  ```

### Execution Flow Comparison

```
v3.x: cyre.action({id: 'task', interval: 1000, repeat: 3})
┌─────────┐     ┌─────────┐     ┌─────────┐     ┌─────────┐
│ Execute │ 1s  │ Execute │ 1s  │ Execute │ 1s  │ Execute │
│ (now)   │━━━━▶│ (1s)    │━━━━▶│ (2s)    │━━━━▶│ (3s)    │
└─────────┘     └─────────┘     └─────────┘     └─────────┘
   Call           Repeat          Repeat          Repeat

v4.0: cyre.action({id: 'task', interval: 1000, repeat: 3})
          ┌─────────┐     ┌─────────┐     ┌─────────┐
     1s   │ Execute │ 1s  │ Execute │ 1s  │ Execute │
Call ━━━━▶│ (1s)    │━━━━▶│ (2s)    │━━━━▶│ (3s)    │
          └─────────┘     └─────────┘     └─────────┘
            First          Second          Third
           execution      execution       execution

v4.0: cyre.action({id: 'task', delay: 0, interval: 1000, repeat: 3})
┌─────────┐     ┌─────────┐     ┌─────────┐
│ Execute │ 1s  │ Execute │ 1s  │ Execute │
│ (now)   │━━━━▶│ (1s)    │━━━━▶│ (2s)    │
└─────────┘     └─────────┘     └─────────┘
  Immediate       Second          Third
   (delay:0)     execution      execution
```

### New Features

- **useCyre**: New Cyre hook for creating channels with out ID

  - Simplified middleware registration
  - Automatic history tracking
  - Easy subscription management with unsubscribe capability

- **cyreCompose**: New `cyreCompose` function for creating composed channels

  - Chain multiple channels together
  - Coordinate complex workflows
  - Manage related channels as a single unit
  - Simplified error handling across channel chains

- **Middleware Support**: every Cyre channel has built in middleware as .action() options on top of that you can have custom middleware architecture for transforming actions and payloads

  - Register middleware with `cyre.middleware(id)` or using useCyre hook `channel.middleware()`
  - Chain multiple middleware functions
  - Full support for async middleware
  - Payload validation and transformation
  - Ability to reject actions based on conditions

- **Circuit Breaker Pattern**: Built-in support for the circuit breaker resilience pattern

  - Automatic detection of failing services
  - Configurable thresholds for error rates and response times
  - Self-healing capabilities
  - Prevents cascading failures

### Improvements

#### Breathing System

- **Enhanced Stress Detection**: More responsive system stress detection
- **Dynamic Interval Adjustment**: Intervals now automatically adjust based on system stress
- **Recuperation Logic**: Improved recuperation logic for high-stress scenarios
- **Priority-based Execution**: Critical actions continue to execute even during high stress

#### Protection Features

- **Layered Protection**: Multiple protection mechanisms can be combined

  - Debounce, throttle, and change detection work together intelligently
  - Protection layers prevent cascade failures

- **Surge Protection**: Advanced surge protection with exponential backoff
  - Automatic backoff calculation based on system load
  - Configurable thresholds and recovery strategies

#### Developer Experience

- **Enhanced TypeScript Types**: Comprehensive type definitions for all APIs
- **Extended Documentation**: Detailed API reference and usage examples
- **Improved Logging**: Better error messages and debugging information
- **Testing Utilities**: Built-in support for testing async actions

### Bug Fixes

- Fixed inconsistent timing behavior for interval actions
- Resolved issues with repeat counting and execution tracking
- Fixed edge cases with combined timing properties (delay, interval, repeat)
- Corrected action chain behavior when middleware rejects actions
- Fixed memory leaks related to uncleared timers
- Resolved potential race conditions in action queue management
- Fixed debounce behavior with change detection
- Corrected middleware application sequence on existing actions

### Performance Improvements

- **Overall Efficiency**: 35% reduction in CPU usage during high-load scenarios
- **Memory Footprint**: 42% smaller memory footprint for long-running applications
- **Execution Speed**: 28% faster action dispatch in benchmark tests
- **Stress Recovery**: 3x faster system recovery from high-stress situations
- **Batching Efficiency**: 65% improvement in action batching performance

## Migration Guide

### Updating from v3.x to v4.0

The primary breaking change is in how interval actions are executed. If your code depends on interval actions executing immediately, you'll need to adjust your approach:

**New approach (v4.0):**

use delay for immediate execution:

```typescript
// Immediate + interval pattern
cyre.action({
  id: 'interval-action',
  delay: 0, // Execute immediately
  interval: 5000, // Then every 5 seconds
  repeat: true
})
```

## New Cyre Hook Usage

The new `useCyre` hook makes it easy to work with Cyre in React applications:

```typescript
import {useCyre} from 'cyre'

function UserComponent() {
  const userChannel = useCyre({
    name: 'user',
    protection: {
      debounce: 300,
      detectChanges: true
    }
  })

  // Subscribe to channel events
  React.useEffect(() => {
    const subscription = userChannel.on(userData => {
      console.log('User updated:', userData)
    })

    // Cleanup when component unmounts
    return () => subscription.unsubscribe()
  }, [])

  // Call the channel
  const handleUserUpdate = userData => {
    userChannel.call(userData)
  }

  return (
    <button onClick={() => handleUserUpdate({id: 123, name: 'John'})}>
      Update User
    </button>
  )
}
```

## Project Evolution

- 1.0.0: Initial release

  - `Quantum inception` of Cyre
  - Core event management `action-on-call`
  - Timing control `TimeKeeper`
  - Recuperation
  - OOP architecture (discontinued)

- 2.0.0: SOLID

  - Functional SOLID architecture (refactor)
  - Enhanced TimeKeeper integration
  - Performance optimizations
  - Cross-platform support

- 3.0.0: Interface

  - Typescript update (refactor)
  - Enhanced type safety
  - Improved performance
  - Better developer experience

- 3.0.1: TimeKeeper

  - Robust timeKeeper
  - better integration with core
  - precision timing
  - adapted TimeKeepers terminology like Keep and Forget

- 3.0.2: Surge

  - Surge protection
  - insures Cyre's capability to run 24/7
  - Improved performance

- 3.1.0: Breath

  - Natural rate limiting through Breathing Rate
  - System-wide stress management
  - Self-healing recuperation
  - Adaptive timing controls
  - Priority-based execution

- 3.1.6: Cyre lock

  - Added `cyre.lock()` to prevent runtime modification
  - Enhanced queue management for interval actions
  - Expanded test coverage for edge cases
  - Improved documentation and examples
  - Fixed detectChanges behavior with debounce

- 4.0.0: Cyre hooks

  - Introducing `useCyre`
  - Delay
  - Middleware
  - cyre-compose (batch channel processing)
  - Update Cyre logics

- 4.1.0: Schema

  - build in data/payload validation
  - -

- 4.2.0: Stream [depreciated]

  - cyre/stream functional process chaining for live events
  - experimental
  - -

- 4.3.0: SateMachine [depreciated]

  - experimental
  - -

- 4.4.0: ReactiveState

  - experimental
  - use payload as state
  - in progress. cyre now supports {req, res}

- 4.4.0: useCollective

  - Introduced collective intelligence system for multi-participant coordination, shared state, and distributed decision making in Cyre.

- 4.5.0: .on one to many

  - Added support for one-to-many event subscriptions, allowing a single channel to notify multiple listeners efficiently.

- 4.6.0: buffer
  - Introduced buffer protection for ultra-fast event batching and windowed execution, reducing redundant calls and improving throughput.

For more detailed examples and API reference, see the [documentation](/docs).
