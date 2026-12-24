# Cyre knowledge pack (v5) — how to use Cyre in any project

One self-contained file. Drop it into another project's knowledge, `docs/`, or `CLAUDE.md` so people and AI assistants build on Cyre the way it is meant to be used. Verified against Cyre 5.0.2 (`docs/cyre-api-reference.md`, `docs/CYRE-LOGIC.md`, `llms.txt`, `demo/03-factory-outpost-branches.ts`).

Full references live in the Cyre repo: `docs/cyre-api-reference.md` (every method), `docs/CYRE-LOGIC.md` (call pipeline), `docs/CYRE-USAGE-GUIDE.md` (walkthrough), `MIGRATION.md` (v4 → v5).

---

## 1. What Cyre is, in five lines

- Zero-dependency, channel-based reactive event, scheduling and state engine for Node ≥ 20, Bun and browsers, written in functional TypeScript.
- Modules never import each other to coordinate. They talk through **channels** (ids), registered up front.
- Rate limits, validation, retries, timers and chaining are **channel config**, not hand-written `setTimeout` code.
- `cyre.call()` **never throws** for expected outcomes. It resolves `{ok, status, payload, message}`.
- Built for speed: channels with no protections, pipe or schedule take a pre-compiled fast path.

## 2. Three ways to make this knowledge available

| Route | How | Best for |
|---|---|---|
| Claude Project knowledge | Add this file (plus `llms.txt`) to each project that uses Cyre | Chat work across projects |
| Repo file | Copy to `docs/CYRE-KNOWLEDGE.md` in the consuming repo and paste the snippet in section 10 into its `CLAUDE.md` / `AGENTS.md` | Claude Code, Cursor, Copilot |
| npm package | Ship it in the package `files` list and link it from `llms.txt`; consumers read `node_modules/cyre/…` | Every consumer, always matching the installed version |

Keep one source of truth (the Cyre repo) and copy outward; bump the version line at the top when Cyre changes.

---

## 3. Schematics

### 3.1 Application layers

```
                 ┌────────────────────────── app shell (main.ts) ──────────────────────────┐
                 │  const {cyre, control} = Cyre.init()      control: lock/reset/shutdown   │
                 └──────────────┬───────────────────────────────────────────────────────────┘
                                │ cyre (public handle, import anywhere)
        ┌───────────────────────┼─────────────────────────────┐
        ▼                       ▼                             ▼
  FACTORY handlers        CHANNEL NETWORK               OUTPOST handlers
  src/handlers/*          (ids only, no imports)        inside UI components
  1 owner per channel  ─► cyre.call / link() ─────────► 1-to-many, render/deliver only
  compute, validate        │        ▲                    never compute, never return
  return link(next)        ▼        │                    values anyone depends on
                      branches: editor/…  cart/…  share/… (namespaces, lockable)
                                │
                  ┌─────────────┴─────────────┐
                  ▼                           ▼
           TimeKeeper (timers)         Breathing (stress → recuperation)
           schedule · orchestration    metrics · cloud
```

### 3.2 One call, step by step

```
call(id, payload, options?)
 1 interceptors.before ─► rejected
 2 resolve channel      ─► rejected (unknown id / not initialized)
 3 block / recuperation ─► rejected  (priority 'critical' bypasses recuperation)
 4 payload rule         explicit → channel default → undefined (state:true re-sends current value)
 5 FAST PATH?           yes → straight to dispatch
 6 concurrency / retry  slot, queue, or rejected
 7 throttle             ─► throttled
 8 debounce | buffer    window shared by every caller in it
 9 pipe                 ─► skipped | failed
   delay/interval       ─► scheduled (timer armed)
10 dispatch             0 handlers = failed · 1 = single · 2+ = parallel|sequential|race|waterfall
11 link()               next hop (max 10) · failure anywhere → root call ok:false, metadata.failedAt
12 interceptors.after
```

### 3.3 Channel config, in the order the engine applies it

```
state/payload ─► protections (block · throttle · debounce · buffer · concurrency · share · priority)
              ─► pipe [schema, required, when, select, map, distinct, tap, …custom]
              ─► schedule (delay · interval · repeat)
              ─► dispatch (dispatch mode · errorStrategy · collectResults · timeout · retry)
              ─► link (declared chain) ─► storage (keepPayload · history)
```

Invalid combinations are refused at registration: `throttle`+`debounce`, `buffer`+either, `interval` without `repeat`, `maxWait` without `debounce`, `state`+`keepPayload:false`, `share`+`debounce`/`buffer`.

### 3.4 Suggested folder layout for a consumer app

```
src/
  main.ts                 Cyre.init(), register channels, import handlers, then lock
  channels/               channel definitions per domain (ids + config only)
  handlers/               FACTORIES — pure logic, zero UI imports, one file per domain
  components/             UI; outposts live inside the component they update
  context/                shared state/maps (or state:true channels) — no module-level Maps
```

---

## 4. Core rules (the part assistants most often get wrong)

1. **Order:** `cyre.channel()` first, then `cyre.on()`, then `cyre.call()`. `on()` does not create a channel; calling an unregistered id resolves `rejected`.
2. **Two handles:** `Cyre.init()` returns `{cyre, control}` once, to the first caller. Pass `cyre` around; keep `control` in the app shell.
3. **Never-throw contract:** always branch on `res.status` (`executed | skipped | throttled | scheduled | failed | rejected | cancelled`), not on try/catch.
4. **Protections are config.** Use `throttle`, `debounce`, `buffer`, `concurrency`, `retry`, `timeout` on the channel instead of `setTimeout`/`setInterval`.
5. **Throttle, debounce and buffer are mutually exclusive** on one channel.
6. **Factory vs outpost:** a channel has one factory (the logic owner) and any number of outposts (UI leaves). A second handler doing *different business logic* means the channel should be split.
7. **Chain with `link(id, payload)`** (or a declared `link:` field), not with a buried `cyre.call()`. A returned `{id, payload}` is plain data in v5.
8. **Branches:** `cyre.branch('editor')` → local ids stay slash-free (`'save'`), full id is `editor/save`. Any call target containing `/` is treated as absolute. A slash in a plain `id` does not create a branch.
9. **Locks:** `node.lock()` freezes channels/branches/`forget` but leaves `on()` open; `{strict: true}` also freezes `on()`; `control.lock()` freezes everything. Locks are checked at registration only; calls are never blocked. Lock after registration, before traffic.
10. **State:** no module-level maps. Standing state is a `state: true` channel; read it with `cyre.value(id)`. History is `cyre.history(id)` (newest first, excludes the latest).
11. **Interval channels start on first call.** `interval` requires `repeat` (`true` = forever, `0` = never).
12. **Pipe operators are synchronous.** Return `SKIP`/`FAIL` (or `skip(r)`/`fail(r)`) to stop; any other value, including `undefined`, is the next payload.
13. **Zero dependencies in Cyre itself.** Do not add packages to Cyre's `dependencies`; consumers import only from `cyre` and its subpaths.

---

## 5. API cheat sheet

```ts
import {Cyre, cyre, link, required, schema, when, select, map, tap, distinct, SKIP, FAIL, useCyre, useBranch} from 'cyre'
import {object, string, number} from 'cyre/schema'
import {schedule} from 'cyre/schedule'
import {orchestration} from 'cyre/orchestration'
import {useMetrics, hottest, slowest} from 'cyre/metrics'
import {useCloud, poll} from 'cyre/cloud'
```

| Task | Code |
|---|---|
| Init (once) | `const {ok, message, cyre, control} = Cyre.init()` |
| Register | `cyre.channel({id: 'cart/add'})` or an array of configs |
| Subscribe | `const {unsubscribe} = cyre.on('cart/add', item => …)` |
| Suspend a branch | `branch.suspend()` · `branch.resume({latest?})`; from control: `control.suspend(path)` · `control.resume(path, {force?})` |
| Suspend a listener | `const sub = cyre.on(id, fn, {name: 'badge'})` → `sub.suspend()` · `sub.resume({latest?})`; from control: `control.listeners(id, 'badge').forEach(l => l.suspend())` |
| Call | `const res = await cyre.call('cart/add', item, {timeout: 2000, signal})` |
| Read | `cyre.get(id)` · `cyre.value(id)` · `cyre.history(id)` · `cyre.has(id)` |
| Chain | handler `return link('cart/updated', next)` or `channel({id, link: 'next'})` |
| Branch | `const ed = cyre.branch('editor'); ed.channel({id: 'save'}); cyre.call('editor/save')` |
| Lazy channel | `channel({id, load: () => import('./panel').then(m => m.setup())})` |
| Lazy branch | `cyre.branch('share', {load: …})` registers on first call, then soft-locks |
| Typed wrapper | `useCyre<TPayload, TResponse>(cyre, {id})` → `.call .on .value .forget .get .getStats` |
| Lock | `cyre.lock()` · `cyre.lock({strict: true})` · `control.lock()` |
| Teardown | `control.clear()` keeps channels · `control.reset()` removes all · `control.shutdown()` stops engine |
| Observe | `control.onError(fn)` · `control.intercept({before, after})` · `useMetrics` |

Common channel configs:

```ts
cyre.channel({id: 'search', debounce: 300})
cyre.channel({id: 'api', throttle: 1000})
cyre.channel({id: 'upload', buffer: {window: 1000, strategy: 'append'}})
cyre.channel({id: 'jobs', concurrency: {limit: 4, queue: 50}})
cyre.channel({id: 'flaky', retry: {attempts: 3, backoff: n => n * 200}, timeout: 5000})
cyre.channel({id: 'token', share: true})                       // stampede-safe idempotent read
cyre.channel({id: 'theme', state: true, payload: 'dark'})      // standing state
cyre.channel({id: 'sensor/ingest', pipe: [schema(readingSchema), when(r => r.value !== null), distinct(), map(r => ({...r, at: Date.now()}))]})
cyre.channel({id: 'heartbeat', interval: 5000, repeat: true})  // starts on first call
```

---

## 6. Recipe: structuring a new feature

1. **Name the channels first.** Commands in imperative form (`scene/select`), broadcasts in past form (`scene/selected`). Decide event vs `state: true`.
2. **Write the factory with no UI code.** Test it with fake payloads.
3. **Write outposts inside the owning components**, subscribing to the broadcast channel.
4. **Never import a sibling component to call it.** Coordination is a channel.
5. **Register everything, then lock, then start traffic.**

```ts
// src/handlers/cart-handlers.ts — FACTORY (no DOM, no framework)
cyre.channel([{id: 'cart/add-item'}, {id: 'cart/updated', state: true}])
cyre.on('cart/add-item', (item: {sku: string; price: number}) => {
  const cart = cyre.value<{count: number; total: number}>('cart/updated') ?? {count: 0, total: 0}
  return link('cart/updated', {count: cart.count + 1, total: cart.total + item.price})
})

// src/components/HeaderBadge.ts — OUTPOST #1
cyre.on('cart/updated', ({count}) => setBadge(count))
// src/components/CheckoutBar.ts — OUTPOST #2, independent of #1
cyre.on('cart/updated', ({total}) => setSubtotal(total))

// src/main.ts
cyre.lock({strict: true})
await cyre.call('cart/add-item', {sku: 'KB-1', price: 149.99})
```

Request/response across components: use a channel pair (`panel/get-tab` → `panel/tab-response`) or a `state: true` channel. Never read another file's module variable.

---

## 7. Gotchas (v5-corrected)

- **Two handlers on one channel run in parallel.** Two stateful togglers on the same channel cancel each other out. One owning handler per stateful channel; extra handlers must be independent leaves.
- **`forget(id)` removes every handler on the channel**, including other components'. To remove only yours, call the `unsubscribe()` that `on()` returned.
- **Calling a channel with no subscriber fails** (logged as an error) unless it is a `state: true` channel. If every listener is only suspended, the call is `skipped` instead, with no error.
- **Suspend listeners that come back, unsubscribe those that don't.** Under a strict lock `on()` is refused, so `unsubscribe()` is final; `suspend()`/`resume()` still work.
- **Register channels before anything calls them.** Registration order matters even though subscription order does not.
- **`link()` to an unregistered channel fails** with `error: 'link-target-missing'`; chains stop at 10 hops (`max-chain-depth`).
- **`cyre.call()` resolving is not the same as success** inside orchestration. An `action` step succeeds even if the call returned `ok:false`; follow it with a `condition` step using `onError: 'abort'`.
- **Debounce/buffer callers all get the one settled result**; a buffer with `strategy: 'append'` delivers a bare payload for one call and an array for two or more — check `Array.isArray`.
- **Timeout/abort settles the caller, not the handler.** A running handler is not interrupted.
- **Prefer channel config over timers:** `debounce`/`throttle`/`distinct()` replace hand-rolled `setTimeout` pairs; `interval`+`repeat` or `cyre/orchestration` replace `setInterval` polling.
- **Under load Cyre rejects non-critical calls** (recuperation). Mark essentials `priority: {level: 'critical'}`.

## 8. v4 → v5 translation (when old snippets show up)

| v4 | v5 |
|---|---|
| `cyre.action({…})` | `cyre.channel({…})` |
| flat `schema`/`required`/`condition`/`selector`/`transform`/`detectChanges` | `pipe: [schema(), required(), when(), select(), map(), distinct()]` |
| `return {id, payload}` (IntraLink) | `return link(id, payload)` |
| `dispatchTimeout` | `timeout` |
| `path` on a channel | `cyre.branch(id)` |
| `cyre.lock()` global | `control.lock()`; `cyre.lock()` now locks only that node |
| `resetPayload(id)` | `control.clear(id)` |
| `useGroup`, `useCollective`, `createStream` | removed |

---

## 9. Choosing the right piece

| Need | Use |
|---|---|
| Fire an event, many listeners | channel + several `on()` outposts |
| Shared current value | `state: true` channel, `cyre.value()` |
| Rate limit / coalesce | `throttle` / `debounce` / `buffer` |
| Cap parallel work | `concurrency: {limit, queue}` |
| Retry flaky work | `retry` + `timeout` |
| Multi-step next action | `link()` / declared `link` |
| Cron, daily, timezone-aware | `cyre/schedule` |
| Multi-step workflow with conditions/loops | `cyre/orchestration` |
| Live telemetry, find hot/unused channels | `cyre/metrics` |
| Poll or subscribe to an external source | `cyre/cloud` |
| Reusable widget, no id collisions | `cyre.branch(id)` |
| Code-split a feature | `load` on a channel or branch |

---

## 10. Snippet for the consuming project's `CLAUDE.md` / `AGENTS.md`

```md
## Cyre (event/state/scheduling engine, v5)
- Read docs/CYRE-KNOWLEDGE.md before touching anything that talks between modules.
- Modules never import each other to coordinate; they call Cyre channels. Register with `cyre.channel()` before `cyre.on()` / `cyre.call()`.
- `cyre.call()` never throws; branch on `res.status`.
- Use channel config (`throttle`, `debounce`, `buffer`, `concurrency`, `retry`, `timeout`, `interval`) instead of setTimeout/setInterval.
- Business logic lives in factory handlers (src/handlers), UI reactions in outposts inside components. Chain with `link()`.
- No module-level Maps for shared state: use `state: true` channels and `cyre.value(id)`.
- Keep `control` (lock/reset/shutdown) in the app shell; pass only `cyre` elsewhere.
- v5 API only: no `cyre.action`, no `useGroup`/`useCollective`/`createStream`.
```
