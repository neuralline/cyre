# CYRE

> Neural Line - Reactive Event Manager
> C.Y.R.E ~/`SAYER`/
> Version 5.2.1 · [GitHub](https://github.com/neuralline/cyre) · [npm](https://www.npmjs.com/package/cyre) · upgrading from v4? See [MIGRATION.md](MIGRATION.md)

**Introducing control into chaos: a zero-dependency, channel-based reactive event and state manager for Node, Bun, and the browser.**

In a CYRE application, components and services never import each other directly or fire arbitrary events into the void. Every message must pass through an explicitly registered channel—giving your app a strict communication allowlist, built-in timing and protection guards, and complete runtime visibility with zero unauthorized or unexpected connections.

**Contents:** [Quick Start](#quick-start) · [Core Philosophy](#core-philosophy) · [TimeKeeper Heartbeat](#timekeeper-heartbeat) · [Protections & Pipeline](#protections--pipeline) · [Factory & Outpost Pattern](#factory--outpost-pattern) · [Suspend & Resume Listeners](#suspend--resume-listeners) · [Functional `useCyre` & Branches](#functional-usecyre--branches) · [Security Locks](#security-locks) · [Monitoring & Metrics](#monitoring--metrics) · [API Overview](#api-overview)

---

## Quick Start

```bash
npm install cyre
# or
pnpm add cyre
```

```typescript
import {Cyre} from 'cyre'

// 1. Initialize once at app entry
const {cyre, control} = Cyre.init()

// 2. Declare the channel contract (allowlist)
cyre.channel({id: 'order/submit', throttle: 500})

// 3. Attach a listener
cyre.on('order/submit', async order => {
  return {accepted: true, orderId: order.id}
})

// 4. Call the channel and await its response
const res = await cyre.call('order/submit', {id: 'ORD-42', total: 99})
// res -> { ok: true, status: 'executed', payload: { accepted: true, orderId: 'ORD-42' }, message: '...' }
```

Every other module imports the shared instance directly: `import {cyre} from 'cyre'`. CYRE runs identically across Node, Bun, and modern browsers with built-in TypeScript types and zero external dependencies.

## Core Philosophy

- **Explicit Allowlist (cyre.channel):** Channels must be registered before use. Typos, phantom events, and rogue modules cannot secretly wire new routes at runtime.
- **Preferred Registration Order:** Always register channels with cyre.channel() first, then attach listeners with cyre.on(). Calling a registered channel before any listener joins resolves `status: 'failed'` and logs an error; the call is not queued (a `state: true` channel stores the value instead, and a `load` option can register the listener on first call). Calling cyre.on() before cyre.channel() does not create a channel—it sits as an orphanedHandler until that channel is registered.
- **Request-Response Over await cyre.call():** .call() is the primary way to trigger work, deliver payloads, and await return values. Use cyre.get(id) primarily inside .on() handlers to inspect current or previous state ({ req, res, prevReq, metadata }) without re-triggering execution.
- **Never-Throw Contract:** cyre.call() always resolves to a predictable { ok, status, payload, message, metadata } object—treating throttled calls, validation failures, and handler errors as structured data rather than uncaught exceptions.
- **Two-Handle Separation (cyre vs. control):** Cyre.init() returns cyre (passed across your app to register, subscribe, and call) and control (kept strictly in your app shell for system-wide locking, resets, pauses, and shutdown).

## TimeKeeper Heartbeat

CYRE is built from the ground up to run repetitive, timed, and scheduled workloads. Rather than scattering raw setTimeout or setInterval timers across your codebase, TimeKeeper serves as CYRE's central heartbeat—driving every delay, interval, repeat, throttle, debounce, buffer, schedule, workflow, and system health check from one drift-compensated clock.

- **Channel Timing (delay, interval, repeat):** Configure recurring or delayed execution directly on any channel (cyre.channel({ id: 'heartbeat', delay: 500, interval: 5000, repeat: 10 })).
- **Calendar & Cron (cyre/schedule):** Schedule timezone-aware daily, weekly, one-off date, or cron triggers that stay locked to wall-clock time across DST changes.
- **Multi-Step Workflows (cyre/orchestration):** Chain multiple channels into sequential, parallel, condition, or loop steps triggered on demand, on a timer, by a condition poll, or when another channel fires.
- **Adaptive Breathing System:** On each heartbeat, CYRE samples system load and automatically paces internal polling rates—entering recuperation mode under extreme stress to prioritize critical channels while shedding non-critical load.

## Protections & Pipeline

Configure rate guards and ordered data operators directly on cyre.channel():

```typescript
import {cyre, required, schema, distinct, map} from 'cyre'

cyre.channel({
  id: 'search/query',
  debounce: 250,
  pipe: [required(), distinct(), map(term => term.trim().toLowerCase())]
})
```

- **Rate Protections:** Choose throttle (rate limit), debounce (collapse rapid bursts until silence), or buffer (collect calls over a fixed time window and flush together). Note that throttle, debounce, and buffer are mutually exclusive on a single channel.
- **Stampede Sharing (`share: true`):** Calls that arrive while an execution is running join it and all resolve with its one result, so 10 concurrent cache misses run the handler once and every caller gets the data.
- **Buffer Behavior:** `buffer: { window: 1000, strategy, maxSize }` collects calls and executes once when the window closes; every caller in the window gets that one result. `'overwrite'` (default) delivers the latest payload, `'ignore'` the first, and `'append'` all of them: 2+ calls arrive as an array while a single call arrives as a bare payload, so check `Array.isArray(batch)` in your handler. `maxSize: n` closes the window early once it has collected `n` calls.
- **Ordered Operator Pipe:** Operators run strictly in array order after protections settle: required(), schema(), when(), select(), map(), distinct(), and tap().
- **Multi-Handler Dispatch:** When multiple .on() handlers subscribe to one channel, choose parallel (default), sequential, race, or waterfall, paired with `errorStrategy: 'continue' | 'fail-fast'`. Set `collectResults: 'all'` to receive every successful handler output as an array in `res.payload`.
- **Explicit Chaining (link):** Wire channels together declaratively via link: 'next/id' on the channel config or dynamically by returning link('next/id', nextPayload) from a handler. If any hop fails, the root call resolves `ok: false` with `metadata.failedAt` naming the channel that broke; each hop's own response is in `metadata.chainResult`.

## Factory & Outpost Pattern

At the runtime level, both Factory and Outpost handlers are standard cyre.on() listeners—there is no separate API to learn. Separating them is simply a clean architectural convention:

- **Factory Handlers (1-to-1 Domain Owners):** Standard cyre.on() listeners kept outside the UI layer (e.g., src/handlers/). They own business logic, validation, and state transitions, returning a response or chaining via link() to a broadcast channel.
- **Outpost Handlers (1-to-Many Local Leaves):** Standard cyre.on() listeners inside UI components or local modules. They react to incoming broadcasts and deliver updates locally (DOM updates, re-renders, toasts, storage) without owning business rules.

## Suspend & Resume Listeners

A listener that is only quiet for a while (a closed panel, an off-screen chart, a muted logger) can be suspended instead of unsubscribed. It keeps its registration and its place in `sequential` and `waterfall` channels, and can come back even under a strict lock, where `on()` is refused.

```typescript
const panel = cyre.on('cart/updated', renderPanel, {name: 'panel'})

panel.suspend()                 // stop delivery, stay registered
panel.resume()                  // deliver again
panel.resume({latest: true})    // state: true channels: also run once with the current value
panel.unsubscribe()             // gone for good
```

The app shell manages any listener through `control`, by channel id, by name, or both:

```typescript
control.listeners('order/placed', 'chart').forEach(l => l.suspend())
control.listeners(undefined, 'chart').forEach(l => l.resume())   // every channel
```

- **Two independent flags.** A listener is active only when neither it nor control has it suspended. Control's `resume()` leaves a self-suspended listener asleep unless you pass `{force: true}`. A listener's own `resume()` clears its flag, but returns `false` and stays quiet while control holds it.
- **Nothing is replayed.** Calls made while suspended are not queued. With every listener suspended, an event channel resolves `status: 'skipped'` without logging an error.
- **Names** are optional and may repeat. Each registration also has a unique `id` (`order/placed#4`), which changes between runs.
- **Unsubscribe what will not return.** A suspended listener keeps its handler, and whatever it references, in memory.

### Suspend a whole branch

```ts
const dashboard = cyre.branch('dashboard')

dashboard.suspend()                 // listeners, timers and sub-branches sleep
dashboard.resume()                  // wake it
dashboard.resume({latest: true})    // and deliver current values of state channels

control.suspend('dashboard')        // only control can lift this one
control.resume('dashboard')         // {force: true} also lifts the branch's own
```

- Listeners and channels added while it is suspended start asleep too.
- Calls resolve `skipped` without an error. A `state: true` channel still stores the value and answers `executed`. The `pipe` still runs.
- Timers pause. A timer you paused yourself stays paused after the wake.
- Listeners keep their own suspend flags; a listener handle's `suspended` reports only those.
- `resume(id)` still resumes a single timer. Scheduled tasks and cloud sources are not paused; calls they make into the branch are skipped.

## Functional useCyre & Branches

- **Typed Functional Wrapper (useCyre):** useCyre(node, { id, ... }) wraps channel, on, and call into a single typed, framework-agnostic object that abstracts away the root cyre instance. Passing an existing channel id extends that channel with typed .call() and .on() methods without duplicating it.
- **Isolated Namespaces (useBranch / cyre.branch):** Create isolated channel trees (e.g., const editor = cyre.branch('editor')) so reusable widgets or domains share local IDs without collisions while remaining addressable globally (cyre.call('editor/save')).
- **Slashes Are Literal:** A `/` in a plain id (`'POST /api/v1/orders'`) is just part of the string, so ids work as an O(1) zero-router HTTP/RPC map and never create branches. Inside a branch, keep local ids slash-free (`'meter-ingest'`), because any call target containing `/` resolves as an absolute global path.

## Security Locks

Once startup registration completes, lock your channels to prevent unauthorized channels or listeners from being injected at runtime:

1. **Commission:** Register all channels (cyre.channel(...)) and attach handlers (cyre.on(...)).

2. **Freeze:** Call branch.lock() for per-branch protection, cyre.lock() (or cyre.lock({ strict: true })) for root protection, or control.lock() for a system-wide freeze.

3. **Controlled Unlock & Lazy Loading:** Only control.unlock() can reopen registration. For code-split features, declare held channels or branches with load: () => import(...) before locking—CYRE loads them safely on first call.

## Monitoring & Metrics

Because all traffic flows through registered channels, CYRE provides live introspection out of the box:

- **Push-Based Telemetry (cyre/metrics):** useMetrics(cyre) streams live breathing ticks, slow tasks, channel errors, and per-channel analytics (hottest, slowest, errorProne, mostGated, findUnused) with zero overhead when unsubscribed.
- **Log Stream & Interceptors:** Subscribe to internal logs via useLog(), attach global error hooks with control.onError(), or trace traffic with control.intercept({ before, after }).

## What CYRE Replaces (One Zero-Dependency Core)

Instead of stitching together half a dozen single-purpose packages with glue code and competing timers, CYRE handles the entire event, timing, and workflow lifecycle inside one 0-dependency engine (6.11 KB ESM entry file plus shared core chunks; see [llms.txt](llms.txt) for per-entry sizes):

| Capability                      | Typical Multi-Package Stack      | CYRE v5 Equivalent                                   |
| :------------------------------ | :------------------------------- | :--------------------------------------------------- |
| **Typed Event Bus**             | `EventEmitter3` / `mitt`         | `cyre.channel()` + `cyre.on()` + `cyre.call()`       |
| **Rate Limiting & Coalescing**  | `bottleneck` / `p-debounce`      | `throttle`, `debounce`, `buffer` per channel         |
| **Concurrency & Job Queues**    | `p-queue` / `fastq`              | `concurrency: { limit, queue }` + `AbortSignal`      |
| **Retries & Timeouts**          | `async-retry` / `p-timeout`      | `retry: { attempts, backoff }` + `timeout`           |
| **Cron & Timezone Scheduling**  | `node-cron` / `croner`           | `TimeKeeper` + `cyre/schedule` (IANA + DST)          |
| **Multi-Step Workflows**        | `XState` / custom state machines | `cyre/orchestration` + `link()` + `waterfall`/`race` |
| **Runtime Metrics & Telemetry** | `prom-client` / custom samplers  | `cyre/metrics` (`useMetrics`) + `useLog`             |

## API Overview

- **Entry (`cyre`):** `Cyre.init()`, `cyre`, `link()`, `isLink()`, `useCyre()`, `useBranch()`, `useLog()`, `log`, `LogLevel`, pipe operators (`required`, `schema`, `when`, `select`, `map`, `distinct`, `tap`, `SKIP`, `FAIL`)
- **Node methods (`cyre.*`):** `channel()`, `on()`, `call()`, `get()`, `has()`, `value()`, `history()`, `forget()`, `branch()`, `lock()`, `isLocked()`, `pause()`, `resume()`, `metrics()`; branches add `suspend()`, `isSuspended()`, `destroy()`
- **Shell control (`control.*`):** `lock()`, `unlock()`, `clear()`, `reset()`, `shutdown()`, `pause()`, `resume()`, `configure()`, `onError()`, `intercept()`, `listeners()`, `suspend()`, `metrics()`, `logLevel()`
- **Subpath modules:** `cyre/schedule`, `cyre/orchestration`, `cyre/metrics`, `cyre/schema`, `cyre/cloud`

Full method-by-method docs: [API Reference](https://github.com/neuralline/cyre/blob/HEAD/docs/cyre-api-reference.md) · [Usage Guide](https://github.com/neuralline/cyre/blob/HEAD/docs/CYRE-USAGE-GUIDE.md) · [Core Logic & Lifecycle](https://github.com/neuralline/cyre/blob/HEAD/docs/CYRE-LOGIC.md)

Runnable onboarding demos: [01 Hello Cyre](https://github.com/neuralline/cyre/blob/HEAD/demo/01-hello-cyre.ts) · [02 Protections & Pipe](https://github.com/neuralline/cyre/blob/HEAD/demo/02-protections-and-pipe.ts) · [03 Factory, Outpost & Branches](https://github.com/neuralline/cyre/blob/HEAD/demo/03-factory-outpost-branches.ts) · [04 TimeKeeper, Schedule & Orchestration](https://github.com/neuralline/cyre/blob/HEAD/demo/04-timekeeper-schedule-orchestration.ts) · [05 Live & Locked](https://github.com/neuralline/cyre/blob/HEAD/demo/05-lock-and-control.ts) · [06 Conditional Subscriptions](https://github.com/neuralline/cyre/blob/HEAD/demo/06-conditional-subscriptions.ts) · [07 Suspend & Resume](https://github.com/neuralline/cyre/blob/HEAD/demo/07-suspend-listeners.ts)

## License

MIT License — see LICENSE for details.
