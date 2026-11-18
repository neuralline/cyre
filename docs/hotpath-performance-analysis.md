# Cyre Hot Path Performance (v5)

Measured 17 Nov 2026 on Node 22 (tsx, Linux container), Cyre 5.0.0 source. Absolute numbers vary by machine and runtime (Bun is usually faster); compare runs on the same machine. Re-run with `pnpm benchmark:speed` (`demo/speed-test-demo.ts`).

## Calls per second

Median of 6 alternating runs, 20,000 awaited calls each, same machine for v4 and v5:

| Path | v4.8.4 | v5.0.0 |
|---|---|---|
| Fast path (no protections, one handler) | 586k/s | 609k/s |
| Two-operator pipe (`when` + `map`; v4: `condition` + `transform`) | 523k/s | 509k/s |

The pipe difference is within run-to-run noise. From `demo/speed-test-demo.ts` (single runs, same session):

| Path | ops/s |
|---|---|
| Throttle guard (calls rejected inside the window) | ~0.8-1.3M |
| Full pipeline (sequential) | ~340-420k |
| Fast path, 20k calls fired then awaited together | ~180k |
| `race` / `waterfall`, 3 handlers | ~150-240k |
| `parallel` / `sequential`, 3 handlers | ~120-130k |
| `orchestration.call()`, one step | ~85-170k |

Debounce and buffer are not throughput numbers: an awaited call on a debounced channel resolves when its window settles, so the demo measures the window length.

## Registration

Registering 480 channels across 40 branches (some with a debounce or a two-operator pipe): **9-15 ms**. Adding 960 handlers: **~5 ms**. For a typical app, registration is not where boot time goes. Defer building UI instead (held channels, `load`).

## What the hot path does

```
call(id, payload)
  controlState.isIntercepting()   one boolean read
  io.get(id)                      one Map lookup
  canCall flags                   precomputed system flags (recuperation, init)
  _hasFastPath ?                  compiled at channel() time
    → useDispatch → handler       one handler: direct call, payload stored, response built
```

What keeps it cheap:

1. **Compile once.** `channel()` turns protections, pipe operators, scheduling, retry and concurrency into flags and a pre-bound pipeline. A plain channel skips every check.
2. **Locks off the hot path.** The lock tree is read only at registration. Interceptors cost one boolean read while none is registered.
3. **Options only when given.** `call(id, payload)` without options takes no extra promise or timer; `{signal, timeout}` wraps only that call.
4. **Built-in operators are pre-compiled.** `when`, `select`, `map` and `tap` carry their own compiled step, so a pipe is one loop over plain functions.
5. **Timers in one engine.** Arming or removing a timer is O(1) bookkeeping (~4 µs per debounced call at any timer count). The engine no longer rebuilds group indexes on every keep/forget.

## Bundle size

| Build | Minified |
|---|---|
| v4 single bundle | 135 KB |
| v5 core entry (`cyre`, standalone) | 101 KB |
| v5 subpaths (`cyre/schedule`, `/orchestration`, `/metrics`, `/schema`, `/cloud`, `/compat`) | loaded only when imported; share one engine chunk |

## Reading the numbers

- Every call is awaited and returns a full response object, so Cyre will always be well below a direct function call. What it buys: protections, validation, a status for every outcome, contained handler errors.
- Concurrent fire-then-await throughput is lower than sequential, because every call's promise is alive at once.
- Under stress the breathing system may slow timers and reject non-critical calls; `priority: {level: 'critical'}` channels keep running.
