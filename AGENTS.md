# Cyre v5 Architecture & Working Guide

Cyre (`cyre` v5.0.0) is a zero-dependency reactive event, channel, and state management engine written in functional TypeScript. Its primary design goal is minimal call-to-execution overhead on the hot path by pre-compiling channel behavior at registration time.

---

## 1. Ownership & Control Plane

- **Bootstrap**: `const {cyre, control} = Cyre.init(settings)` (`src/components/cyre-control.ts`).
  - Only the first `Cyre.init()` owns the instance and receives `control`. Subsequent calls return `{ok: false, cyre, control: undefined}` and ignore `settings` (libraries cannot hijack the app's instance).
  - Other modules simply `import {cyre} from 'cyre'`.
- **Public Handle (`cyre` and branches)** (`src/components/cyre-node.ts`):
  - Both root `cyre` (`createNode('')`) and every `branch` (`createNode(path)`) share the same node interface: `channel`, `on`, `call(id, payload?, {signal, timeout})`, `get`, `has`, `value`, `history`, `forget`, `branch`, `lock({deep?, strict?})`, `isLocked`, `pause(id)`, `resume(id)`, `metrics(id?)`, `path()`. Branches also expose `id`, `destroy()`, `load()`, `isLoaded()`.
  - Every node can lock itself (soft lock freezes `channel`, `forget`, and child `branch`; `on` stays open unless `{strict: true}`). Public handles can never unlock, reset, clear, or shut down.
- **Control Handle (`control`)** (`src/components/cyre-control.ts`):
  - Privileged operations: `lock(path?, opts)`, `unlock(path?)`, `clear(id?, {keepWindows?})`, `reset()`, `shutdown({exit?, code?})`, `forget(id)`, `pause(id?)`, `resume(id?)`, `configure(settings)`, `onError(fn)`, `intercept({before?, after?})`, `metrics(id?)`, `logLevel(level)`.
  - Guarded by a generation counter (`controlState.generation()`): after `control.shutdown()`, previous control handles become inert (`ok: false`). `shutdown()` does not exit the process unless `{exit: true}` is passed.

---

## 2. Call Lifecycle & Hot Path

Full call order (`src/app.ts` -> `src/components/cyre-call.ts` -> `src/components/cyre-dispatch.ts`):

1. **Resolve & Intercept**: `callWithOptions()` (optional `AbortSignal`/call `timeout`) -> `callChained()` (checks `controlState.isIntercepting()` with one boolean read; runs `before` interceptors if any).
2. **Lookup & Guards** (`callCore()`):
   - Increments `callTracker` (sampled every 1s by the breathing loop).
   - Looks up channel in `io.get(id)`. If missing, checks `controlState.branchLoaderFor(id)` for a held branch (`branch(id, {load})`), runs the loader once, soft-locks the branch, and retries.
   - Rejects if `_isBlocked` or if `metricsState.canCall()` denies during recuperation (unless `priority.level === 'critical'`).
   - Resolves request payload: explicit `payload`, else for `state: true` channels current stored value (`payloadState.getReq(id) ?? action.payload`), else `action.payload`.
3. **Fast Path**: If `action._hasFastPath` is true (no protections, pipe, scheduling, concurrency, or retry), calls `useDispatch()` directly with zero extra hops.
4. **Extras & Gates**:
   - `concurrency: {limit, queue}` acquires a FIFO slot in `controlState` (or rejects/queues).
   - `throttle`: synchronously reserves `_throttleReservedAt` before awaiting (prevents concurrent-burst races); rolls back reservation if execution fails.
   - `debounce` (with optional `maxWait`) and `buffer` (`overwrite` | `append`): defer via `TimeKeeper` and share a single settle promise per window in `pendingState` so every caller awaiting `call()` resolves with the real `processCall()` result.
5. **Pipeline & Scheduling** (`processCall()`):
   - Runs pre-compiled `_pipeline` via `executePipeline()` (unrolled fast paths for 1 and 2 operators).
   - If `_hasScheduling` (`interval`, `delay`, `repeat`), schedules via `TimeKeeper.keep()` (re-fetching live `io.get(id)` when the timer fires). `repeat: 0` skips execution.
   - Otherwise calls `useDispatch()`.
   - `retry: {attempts, backoff}` retries only execution failures (`status === 'failed'` and `metadata.validationPassed !== false`) directly through `processCall()` (bypassing gates).
6. **Dispatch & Chaining** (`useDispatch()`):
   - If no handlers and `action.load` is set, runs `action.load()` once to lazily register handlers, then dispatches.
   - If no handlers and `state: true`, stores value in `payloadState` and returns `{ok: true, payload: value, status: 'executed'}`.
   - Saves request payload to `payloadState` (unless `keepPayload: false`, which only bumps counters via `touchReq`), executes handlers (`single`, `parallel` [default for >1 handlers], `sequential`, `race`, `waterfall`), records metrics via `io.touch()` (in-place mutation to avoid cloning `IO`), and saves response.
   - `followIntraLink()`: chains if handler returned `link(id, payload)` (v5 default `intraLink: 'explicit'`) or if channel declared `link: 'id' | fn | {to, map}`. Max chain depth is 10; missing targets fail loudly.
7. **After Interceptors**: `controlState.runAfter()` runs if intercepting.

---

## 3. Registration-Time Compilation & Pipe Operators

- `cyre.channel(config)` -> `CyreChannel()` (`src/components/cyre-channel.ts`) -> `compileAction()` (`src/schema/compile-pipeline.ts`).
- `compileAction()` validates fields via `dataDefinitions`, rejects v4 talent fields (`schema`, `required`, `condition`, `selector`, `transform`, `detectChanges`, `dispatchTimeout`, `path`) with migration hints, compiles `pipe` operators into direct closures (`_pipeline`), and pre-computes flags (`_hasFastPath`, `_hasProtections`, `_hasProcessing`, `_hasScheduling`, `_hasExtras`, `_keepPayload`, `_history`, `_isState`).
- **Pipe Operators** (`src/schema/talent-definitions.ts`): synchronous `(payload, channel) => next | SKIP | FAIL`.
  - Built-in: `schema(validator)`, `required()`, `when(fn)`, `select(fn)`, `map(fn)`, `tap(fn)`, `distinct({deep?, equals?})`.
  - `SKIP` / `skip(reason)` resolves with `status: 'skipped'`; `FAIL` / `fail(reason)` resolves with `status: 'failed'`.
  - `distinct()` tracks its own per-slot last value in `src/context/operator-state.ts`, independent of `keepPayload` or later `map()` operators.

---

## 4. Internal State & Module Map

- `src/app.ts` — Core engine (`core: CyreCore`), `callChained`/`callCore`, gates, retry/concurrency, `forget`, `clear`, `reset`, `shutdown`, breathing timer (`system-breathing`).
- `src/components/` — `cyre-control.ts` (`Cyre.init`, `control`), `cyre-node.ts` (`cyre`, branches, `callWithOptions`), `cyre-channel.ts`, `cyre-on.ts` (handler storage & strategy pre-analysis), `cyre-call.ts`, `cyre-dispatch.ts` (`useDispatch`, `link`/`isLink`), `cyre-timekeeper.ts` (timer engine), `sensor.ts` (logging/event hub).
- `src/context/` — Separated stores:
  - `state.ts`: `io` (channel configs), `subscribers`, `timeline`, `branchStore`, `callTracker`, `dispatchCounter`.
  - `payload-state.ts`: `{req, prevReq, res, history}` per channel.
  - `control-state.ts`: ownership generation, lock tree, lazy loaders, interceptors, concurrency queues, subsystem registry.
  - `metrics-state.ts` & `metrics-stream.ts`: adaptive breathing, stress/recuperation, live metrics events.
  - `buffer-state.ts`, `pending-state.ts`, `operator-state.ts`, `sensor-state.ts`.
- `src/schema/` — `compile-pipeline.ts`, `talent-definitions.ts`, `data-definitions.ts`, `cyre-schema.ts`, `path-engine.ts`.
- `src/hooks/` — `use-cyre.ts`, `use-branch.ts`, `use-log.ts` (core); `use-metrics.ts`, `use-cloud.ts` (subpaths).
- `src/types/` — All TypeScript interfaces and types (`core.ts`, `system.ts`, `hooks.ts`, `orchestration.ts`, `cloud.ts`, `timeline.ts`, `timer.ts`, `stream.ts`, `state-machine.ts`).

---

## 5. Subpath Exports (`src/entries/`)

Core (`cyre`) never imports optional subsystems; importing a subpath self-registers it with `controlState` so `control.reset()`, `pause()`, `resume()`, and `forget()` reach it cleanly:
- `cyre` — `Cyre`, `cyre`, `link`, `isLink`, pipe operators, `useCyre`, `useBranch`, `useLog`, `sensor`/`log`, `LogLevel`.
- `cyre/schedule` — `schedule` (calendar, cron, fixed-interval tasks).
- `cyre/orchestration` — `orchestration` (multi-channel workflows).
- `cyre/metrics` — `useMetrics`, pure analyzers (`findUnused`, `findNeverExecuted`, `hottest`, `slowest`, `errorProne`, `mostGated`).
- `cyre/schema` — zero-dependency schema builder (`object`, `string`, `number`, etc.).
- `cyre/cloud` — `useCloud`, `poll`, `supabaseLive`.

---

## 6. Coding Conventions & Commands

- **Functional TypeScript only**: no classes or OOP; strict TypeScript; SOLID separation of concerns.
- **Pre-compute at registration**: keep hot-path call/dispatch free of unnecessary allocations, spreads, or lookups (use `io.touch()` for counter updates).
- **File structure**: start every file with its path comment (`// src/...`), preserve top-of-file banner/logic comments after imports, keep interfaces/types in `src/types/`.
- **Naming/comments**: do not use `fixed`, `enhanced`, `optimized` prefixes/suffixes or emojis in file names or comments.
- **Scripts**:
  - Test: `pnpm test` (`vitest run`)
  - Typecheck: `pnpm run typecheck` (`tsc --noEmit`)
  - Build: `pnpm run build` (`bun run build.ts`)
