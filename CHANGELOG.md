# Changelog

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
