# Migrating from Cyre 4 to Cyre 5

> **Read this first: `cyre.lock()` changed meaning.** In v4 it froze everything. In v5 it freezes the root node only; branches that already exist keep registering until they lock themselves. To freeze everything, call `control.lock()`.

## Two ways to migrate

**Step by step:** change `import {cyre} from 'cyre'` to `import {cyre} from 'cyre/compat'`. The v4 object works unchanged on the v5 engine, including `cyre.lock()` freezing everything. Each v4 method logs a one-time deprecation warning (`CYRE_COMPAT_SILENT=1` turns them off). Then move files over to the v5 API one at a time.

**All at once:** run the helper, then work through its report:

```bash
pnpm migrate:v5 src            # report: every line that needs a change, with the v5 replacement
pnpm migrate:v5 src --write    # also renames cyre.action( → cyre.channel(
```

## 1. Init and ownership

```ts
// v4 - any file
await cyre.init({breathing: {...}})

// v5 - app entry, once
import {Cyre} from 'cyre'
const {cyre, control} = Cyre.init({breathing: {...}})

// v5 - every other file
import {cyre} from 'cyre'
```

- `Cyre.init()` is synchronous.
- Only the first call returns `control`. A later call returns `{ok: false, control: undefined}` and its settings are ignored, so a library cannot take over the app's instance.
- Before `Cyre.init()`, calls and registrations return `status: 'rejected'`, the same as v4 before `init()`.
- Keep `control` in the app shell. Pass `cyre` (or a branch) to everything else.

## 2. Method by method

| v4 | v5 |
|---|---|
| `cyre.action(cfg)` | `cyre.channel(cfg)` |
| `cyre.on`, `cyre.call`, `cyre.get`, `cyre.value` | unchanged; `call` also takes `{signal, timeout}` |
| `cyre.forget(id)` | unchanged, but only for the node's own channels, and blocked after that node is locked. `control.forget(id)` removes any channel. |
| `cyre.lock()` | `control.lock()` to freeze everything; `cyre.lock()` freezes root only |
| `cyre.unlock()` | `control.unlock()` |
| `cyre.clear()` (removed all channels) | `control.reset()` |
| `cyre.reset()` | `control.reset()`; `control.configure(settings)` to change settings |
| `cyre.resetPayload(id)` | `control.clear(id, {keepWindows: true})` - the exact v4 behavior; without the option an open debounce/buffer window is also cancelled |
| — | `control.clear()`: every payload back to its default |
| `cyre.shutdown()` (ended the process) | `control.shutdown()` does not end the process; `control.shutdown({exit: true})` does |
| `cyre.pause()` / `cyre.resume()` | `control.pause(id?)` / `control.resume(id?)` |
| `cyre.getMetrics(id?)` | `cyre.metrics(id?)` for a node's own channels; `control.metrics(id?)` for everything |
| `cyre.getPrevious(id)` | `cyre.get(id)?.prevReq` |
| `cyre.getHistory(id)` | `cyre.history(id)` |
| `cyre.hasChanged(id, p)` | `distinct()` in the pipe |
| `cyre.status()`, root `cyre.path()` | removed (`path()` exists on branches; root returns `''`) |
| `cyre.schedule` | `import {schedule} from 'cyre/schedule'` |
| `cyre.orchestration` | `import {orchestration} from 'cyre/orchestration'` |
| `useMetrics`, `hottest`, `slowest`, ... | `import ... from 'cyre/metrics'` |
| `useCloud`, `poll`, `supabaseLive` | `import ... from 'cyre/cloud'` |
| schema builder (`object`, `string`, ...) | `import ... from 'cyre/schema'` |
| `useCollective`, `useGroup` | `cyre/compat` only, deprecated |

## 3. Talents → `pipe`

v4 ran talents in the order you happened to write the fields. In v5 they are an explicit list:

```ts
// v4
cyre.action({
  id: 'sensor/ingest',
  required: true,
  schema: readingSchema,
  condition: r => r.value !== null,
  detectChanges: true,
  transform: r => ({...r, at: Date.now()})
})

// v5
import {required, schema, when, distinct, map} from 'cyre'
cyre.channel({
  id: 'sensor/ingest',
  pipe: [required(), schema(readingSchema), when(r => r.value !== null), distinct(), map(r => ({...r, at: Date.now()}))]
})
```

| v4 field | v5 operator |
|---|---|
| `schema: s` | `schema(s)` |
| `required: true` | `required()` |
| `condition: fn` | `when(fn)` |
| `selector: fn` | `select(fn)` |
| `transform: fn` | `map(fn)` |
| `detectChanges: true` | `distinct()` |
| `detectChanges: (prev, next) => changed` | `distinct({equals: (prev, next) => same})`. **The meaning is inverted:** `equals` returns true when the payloads are the same. |
| `dispatchTimeout: ms` | `timeout: ms` |
| `errorStrategy: 'retry'` | `retry: {attempts, backoff}` |

`cyre.channel()` rejects the v4 fields and names the replacement in its error. A pipe cannot be mixed with v4 fields.

What changed in behavior:
- `distinct()` remembers the value at its own position in the pipe. `pipe: [distinct(), map(stamp)]` now dedupes. v4 `detectChanges` compared against the stored request, which is the payload after every talent, so a timestamping `transform` defeated it. `distinct()` also works with `keepPayload: false`.
- A custom operator is a plain function `(payload, channel) => next`. Return `SKIP` or `skip('reason')` to stop with `status: 'skipped'`, and `FAIL` or `fail('reason')` to stop with `status: 'failed'`. Any other value, `undefined` included, is the next payload. Operators must be synchronous.

## 4. Chaining: `link()`

```ts
// v4 - any handler return of {id, payload} chained
cyre.on('validate', p => ({id: 'process', payload: p}))

// v5
import {link} from 'cyre'
cyre.on('validate', p => link('process', p))
```

On v5 channels a plain `{id, payload}` return value is just data. To keep the v4 behavior for one channel, set `intraLink: true` on it.

## 5. Branches and locks

```ts
const editor = cyre.branch('editor')   // or useBranch(cyre, {id: 'editor'})
editor.channel({id: 'save'})           // registers editor/save
cyre.lock()                            // root frozen; editor keeps working
editor.lock()                          // editor frozen
control.lock()                         // everything frozen
control.unlock('editor')               // one node, or control.unlock() for all
```

- A lock freezes channels, `forget()` and new branches. `on()` stays allowed, so panels created after boot can subscribe; `lock({strict: true})` and `control.lock()` freeze `on()` too (v4 `cyre.lock()` behavior). Duplicate handlers are rejected either way.
- A branch is a registration on its parent. After `cyre.lock()`, no new top-level branches can be created; create lazy-loaded branches before locking root, or hold them: `cyre.branch('share', {load})` registers on the first call into it, and `cyre.channel({id, load})` creates its handler on the first call.
- `cyre.pause(id)` / `cyre.resume(id)` work on a node's own timers (root: any channel). Pausing everything is `control.pause()`.
- `node.lock({deep: true})` also locks every existing sub-branch.
- Calls are never blocked by a lock.
- `branch.channel()` replaces `branch.action()`. `branch.get(id)` returns the state record (`{req, res, prevReq, metadata}`), like `cyre.get()`. In v4 it returned the channel config: to ask whether a channel is registered use `branch.has(id)`; its protections show in `branch.metrics(id)` (`hasProtections`, `hasFastPath`, ...).
- `branch.destroy()` is synchronous. In v4, `isActive()` still returned true right after `destroy()`; now it returns false.
- `useCyre(branch, {id})` and `useCloud(branch, ...)` work on v5 nodes unchanged.

## 6. Messages and statuses

- Registration messages say "Channel registered" / "Channel updated" (v4: "Action ...").
- `CyreResponse.status` is the field to branch on: `executed`, `skipped`, `throttled`, `scheduled`, `failed`, `rejected`, `cancelled`. `control.clear()` and `control.reset()` resolve calls waiting in a debounce or buffer window with `cancelled`.

## 7. New in v5

- `call(id, payload, {signal, timeout})`. A timeout or abort settles the caller. A handler that is already running is not interrupted.
- `retry: {attempts, backoff}` and `concurrency: n | {limit, queue}` on a channel.
- `control.intercept({before, after})`, `control.onError(fn)`, `control.configure(settings)`, `control.logLevel(level)`.
- Subpath entries share one engine, so `control.reset()` also clears scheduled tasks loaded from `cyre/schedule`.
