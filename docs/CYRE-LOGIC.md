# Cyre logic and behavior (v5)

The rules the engine follows, in the order a call meets them. Use this when a result surprises you.

## The model

- A **channel** is an id plus its compiled config. Communication is by id only: subscribe to an id, call an id.
- Channels live on **nodes**: the root `cyre` and its branches. A channel's node is its branch path (root for none). The node decides who may register on it and when.
- `channel()` registers, `on()` subscribes, `call()` sends. `on()` does not register a channel; calling an unregistered id is `rejected`.
- Each channel is compiled once at registration: protections, pipe, scheduling and extras become flags plus a pre-built pipeline. A channel with none of them takes the **fast path** straight to dispatch.

## One call, step by step

```
call(id, payload, options?)
 0. options (signal / timeout): wrap the call - only when given
 1. interceptors.before          → rejected        (only while an interceptor is registered)
 2. resolve the channel          → rejected: unknown id / not initialized
    · unknown id under a held branch: run the branch loader once, then continue
 3. blocked channel              → rejected
 4. recuperation                 → rejected        (except priority 'critical')
 5. payload rule                 explicit payload → channel default → undefined;
                                 state: true re-sends the current value; null stays null
 6. fast path?                   → dispatch (step 11)
 7. retry / concurrency          concurrency: take a slot, wait in the queue, or rejected
 8. throttle                     → throttled       (slot reserved synchronously; a failed run gives it back)
 9. debounce | buffer            collect; every call in the window shares the settled result
10. pipe                         → skipped / failed
    scheduled channel            → scheduled       (delay / interval / repeat arm a timer)
11. dispatch                     held channel with no handler: run its loader once, then dispatch
                                 0 handlers: failed (state channels store the value instead)
                                 1 handler: single; 2+: parallel / sequential / race / waterfall
                                 timeout per execution; retry re-runs execution failures
12. link()                       returned link(id, payload) calls the next channel (10 hops max)
13. interceptors.after
```

Steps a channel does not use are not compiled in.

## Protections

| Protection | Behavior |
|---|---|
| `throttle: ms` | first call runs; later calls within `ms` of the last execution resolve `throttled` with the remaining time. Concurrent un-awaited calls cannot all pass: the slot is reserved before any await |
| `debounce: ms` | each call restarts the window; when it closes the latest payload runs once and every caller gets that result. `maxWait` forces a flush. A call that arrives while the window's handler is still running opens the next window |
| `buffer: {window, strategy}` | `overwrite` delivers the last payload, `append` an array of all of them; one execution per window |
| `block: true` | the channel is registered but refuses every call |
| `concurrency` | at most `limit` executions in flight; `queue` calls wait, the rest are `rejected` |

Invalid combinations are refused at registration: throttle + debounce, buffer + throttle, buffer + debounce, `interval` without `repeat`, `maxWait` without `debounce`, `state` with `keepPayload: false`, a pipe mixed with v4 talent fields.

## The pipe

- Runs after the protections, on the payload that survived them (for debounce/buffer: once per window).
- Operators run in written order. Each returns the next payload (any value, `undefined` included), or a stop signal: `SKIP`/`skip()` → `skipped`, `FAIL`/`fail()` → `failed`. A thrown error → `failed`.
- `distinct()` remembers the last value **it** let through on that channel, so its position in the pipe matters, but operators after it cannot defeat it. `control.clear()` and `forget()` reset that memory.
- On a scheduled channel the pipe runs once, when the timer is armed.

## Scheduling

| Fields | Behavior |
|---|---|
| `delay: ms` | wait, then run once |
| `interval: ms, repeat: n` | run every `ms`, `n` times; `repeat: true` forever; `repeat: 0` never |
| `delay` + `interval` | first run after `delay`, then every `interval` |

- One timer engine (TimeKeeper) runs every timer: below ~1 s on a tight loop, above with bounded sleeps. Relative timers survive a backward clock step.
- A timer callback that is still running is not started again by the next tick.
- Under stress a channel's interval is stretched slightly (`1 + stress × 0.1`).
- `node.pause(id)` / `resume(id)` keep the schedule; `control.pause()` pauses every user timer and leaves the breathing timer running.

## Multiple handlers

| `dispatch` | Behavior |
|---|---|
| `parallel` (default for 2+) | all at once; `collectResults` picks first / last / all |
| `sequential` | one after another, each with the same payload |
| `race` | the first handler to **succeed** wins; failed only if all fail |
| `waterfall` | each handler's result is the next one's input |

`errorStrategy: 'continue'` keeps running the remaining handlers after one fails; `'fail-fast'` stops. `ok` is true only when at least one handler succeeded. A synchronous throw in one parallel handler does not skip the others.

## Chaining

After a **successful** execution, the next hop is decided in this order:

1. the handler returned `link(id, payload)` → that hop
2. the channel has `intraLink: true` and the handler returned `{id, payload}` with a registered id → that hop (opt-in legacy behavior)
3. the channel declares `link` → `'id'`, a route function of the result (`undefined` = no chain; it may also return `link(id, payload)`), or `{to, map}` (sends `map(result)`)
4. otherwise no chain. A v5 handler returning a v4-style `{id, payload}` gets a one-time warning

Then:
- The target must be registered; otherwise the call resolves `failed` with `error: 'link-target-missing'`. A route function that throws or returns something that is not an id resolves `failed` too.
- A chain stops after 10 hops (cycle guard).
- A multi-handler channel links its collected result once.
- The first response carries `metadata.intraLink` (`{id, payload, declared?}`) and `metadata.chainResult`.
- Locking a node warns about any static `link` target on it that is not registered.
- A primitive result on a channel with no declared `link` skips all of this (hot path).

## Locks

| Lock | Channels / forget / branches on the node | `on()` |
|---|---|---|
| none | allowed | allowed |
| `node.lock()` (soft) | refused | allowed |
| `node.lock({strict: true})` | refused | refused |
| `control.lock()` (all nodes, strict) | refused | refused |

- A lock applies to one node; `deep: true` extends it to the node's existing sub-branches. A child created before its parent locked keeps its own state.
- Creating a branch is a registration on its parent; destroying one needs both the branch and its parent unlocked.
- Locks are checked only at registration; `call()` never reads them.
- `unsubscribe()`, `suspend()` and `resume()` always work. The same function cannot be subscribed twice to one channel, suspended or not.
- A listener has two suspend flags, its own and control's, and is active when neither is set. `subscribers.set()` derives the active handlers, so dispatch reads no flag.
- Only `control.unlock()` undoes a lock. `control.reset()` clears every lock.

## Branch suspend

`branch.suspend()` and `control.suspend(path)` set one of two flags on the node in `context/state.ts`. A channel under a flagged node gets no active handlers from `subscribers.set()`, so dispatch needs no extra check, and its timer is paused. Wake resumes only the timers the suspend paused.

## Held work

| Held | Trigger | Then |
|---|---|---|
| `channel({id, load})` | a call finds no handler | `load()` once; dispatch that call to the handlers it registered |
| `branch(id, {load})` | a call to an unregistered id under the branch | `load()` once; soft-lock the branch (unless `lockAfterLoad: false`); take the call |

Concurrent first calls share one load. A load that throws resolves the call `failed` and is tried again on the next call. `branch.load()` runs it early.

## State per channel

- Every channel keeps `{req, res, prevReq, metadata}` (`cyre.get(id)`), unless `keepPayload: false` (then counters only).
- `history: n` keeps the last `n` request payloads (`cyre.history(id)`).
- `control.clear(id?)` resets payloads to the channel default, plus counters, throttle windows and `distinct()` memory; open debounce/buffer windows are cancelled (callers get `cancelled`) unless `keepWindows: true`.
- `forget(id)` removes the channel, its handlers, its timers and windows (waiting callers get `cancelled`).

## Breathing and recuperation

- Once a second the engine samples CPU, memory, event-loop lag and call rate into one stress score (0-1).
- Above `stress.critical` the system recuperates: non-critical calls are `rejected` until stress drops below `stress.medium` (hysteresis, so it does not flap).
- `priority: {level: 'critical'}` channels are never refused for stress.
- `control.configure()` changes the thresholds at runtime.

## Lifecycle

| Operation | Channels | Engine | Control handle |
|---|---|---|---|
| `control.clear()` | kept (payloads reset) | running | live |
| `control.reset()` | removed | running | live |
| `control.shutdown()` | removed | stopped | retired; `Cyre.init()` may run again |
