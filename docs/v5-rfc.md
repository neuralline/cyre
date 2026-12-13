# Cyre v5 RFC

Status: accepted for 5.0.0-alpha. Source: `claude/cyre-v5-plan.md` (draft 2, 17 Nov 2026).

v5 makes Cyre owned and explicit. The app creates the instance and holds the only handle that can stop or rewire it. Every other piece of code gets a handle that can register, subscribe and call. The core stays a zero-dependency channel engine, and the fast path must not get slower.

## Decisions

| # | Decision |
|---|---|
| D1 | The package exports `Cyre`. `const {cyre, control} = Cyre.init(settings)` creates the instance. |
| D2 | One init per Cyre. The first `Cyre.init()` gets `control`. Later calls get `{ok: false, cyre, control: undefined}` and their settings are ignored. |
| D3 | Every node (root, each branch) locks itself. A lock freezes channels, `forget()` and new branches on that node; `on()` stays open unless `lock({strict: true})`. Branches that exist keep working until they lock or `control.lock()` locks everything (strict). Only `control` unlocks. |
| D11 | Held work: `channel({load})` creates its handler on the first call that finds none; `branch(id, {load})` registers the branch on the first call into it, then locks it (soft). Nodes pause/resume their own timers. |
| D12 | `node.has(id)` answers "is it registered?" (v4 code used `branch.get(id)`, which now returns state). `control.clear(id, {keepWindows: true})` keeps v4 `resetPayload` semantics for open windows. |
| D13 | Chaining can be declared on the channel (`link: 'id' \| fn \| {to, map}`); a handler's `link()` overrides it. A link to an unregistered channel fails the call. `isLink()` is exported for tests. |
| D4 | `control.clear(id?)` resets payloads to the channel default (removed when there is none). Channels and handlers stay. |
| D5 | `control.reset()` removes every channel, handler, branch, timer and lock. Settings and the engine stay. |
| D6 | `control.shutdown()` stays. It does not end the process unless called with `{exit: true}`. |
| D7 | `cyre.action()` becomes `cyre.channel()`. `components/cyre-actions.ts` becomes `components/cyre-channel.ts`. |
| D8 | Talents become an ordered `pipe` of operators. `schema/talent-definitions.ts` keeps its name and holds the operators. |
| D9 | Name of the privileged handle: `control`. |
| D10 | Schedule, orchestration, metrics, the schema builder and cloud move to subpath exports. |

## Breaking changes and migration

| v4 | v5 |
|---|---|
| `import {cyre} from 'cyre'`, `await cyre.init(cfg)` | `const {cyre, control} = Cyre.init(cfg)` at the app entry; other files `import {cyre} from 'cyre'`. Calls before init return `status: 'rejected'`. |
| `cyre.action(cfg)` | `cyre.channel(cfg)` |
| `schema`, `required`, `condition`, `selector`, `transform`, `detectChanges` fields | `pipe: [schema(s), required(), when(fn), select(fn), map(fn), distinct()]`, run in written order. The old fields are rejected with a message naming the replacement. |
| Any handler return of `{id, payload}` chains | Only `return link(id, payload)` chains. |
| `cyre.lock()` froze everything | `cyre.lock()` freezes root only; `control.lock()` freezes everything. |
| `cyre.unlock()` | `control.unlock(path?)` |
| `cyre.clear()` (remove all channels) | `control.reset()` |
| `cyre.reset()` (hard reset) | `control.reset()` plus `control.configure(defaults)` |
| `cyre.resetPayload(id)` | `control.clear(id, {keepWindows: true})` (without the option, open windows are cancelled too) |
| `cyre.shutdown()` (exits the process) | `control.shutdown()` (does not exit); `control.shutdown({exit: true})` exits |
| `cyre.pause()` / `cyre.resume()` with no id | `control.pause()` / `control.resume()`; with an id, still on `control` |
| `cyre.getMetrics()` | `cyre.metrics(id?)` (own channels) / `control.metrics()` |
| `cyre.getPrevious(id)`, `cyre.getHistory(id)`, `cyre.hasChanged(id, p)` | `cyre.get(id)` → `.prevReq`; `cyre.history(id)`; `distinct()` |
| `cyre.status()` | removed. `path()` exists on every node; root returns `''`. |
| `cyre.schedule`, `cyre.orchestration` | `import {schedule} from 'cyre/schedule'`, `import {orchestration} from 'cyre/orchestration'` |
| `useMetrics` and analyzers | `cyre/metrics` |
| schema builder (`object`, `number`, ...) | `cyre/schema` |
| `useCloud`, `poll`, `supabaseLive` | `cyre/cloud` |
| `useCollective`, `useGroup` | removed in v5 |
| `dispatchTimeout` | `timeout` (on the channel) or `call(id, p, {timeout})` |
| `errorStrategy: 'retry'` | `retry: {attempts, backoff}` |

Unchanged: `on`, `call`, `get`, `forget`, `value`, `useCyre`, `useBranch`, `useLog`, gates (`throttle`, `debounce`, `buffer`, `block`), schedule fields (`delay`, `interval`, `repeat`), dispatch strategies, `state: true`, `keepPayload`, `history`, `priority`, `CyreResponse.status`.

## Public handle (`cyre`, branches)

`channel`, `on`, `call(id, payload?, {signal, timeout})`, `get`, `value`, `history`, `forget` (own namespace, blocked after lock), `branch(id, {load?, lockAfterLoad?})`, `has(id)`, `lock({deep?, strict?})`, `isLocked()`, `pause(id)`, `resume(id)`, `metrics(id?)`, `path()` (root: `''`). Branches add `id` and `destroy()`.

## Control handle (`control`)

`lock(path?, {deep?, strict?})`, `unlock(path?)`, `clear(id?, {keepWindows?})`, `reset()`, `shutdown({exit?, code?})`, `forget(id)` (ignores locks), `pause(id?)`, `resume(id?)`, `configure(settings)`, `onError(fn)`, `intercept({before?, after?})`, `metrics()`, `logLevel(level)`. A `control` from before a shutdown is inert.

## Operators

`(payload, channel) => next | SKIP | FAIL`. Synchronous. Any returned value, `undefined` included, is the next payload. `SKIP` resolves the call with `status: 'skipped'`, `FAIL` with `status: 'failed'`. Built in: `schema`, `required`, `when`, `select`, `map`, `distinct({deep?, equals?})`, `tap`. Compiled once at `channel()`. A channel without `pipe` keeps the fast path. `distinct()` remembers the last value at its own position in the pipe (`context/operator-state.ts`), so it works with `keepPayload: false` and is not defeated by a later `map()`.

## Call order

resolve → interceptors.before → recuperation → block → throttle → debounce | buffer → pipe → concurrency → dispatch (timeout, retry) → link → interceptors.after. Unused steps are not compiled in.

## Out of scope for 5.0

Snapshot/hydrate, circuit breaker, pattern subscriptions, passing `signal` into handlers.
