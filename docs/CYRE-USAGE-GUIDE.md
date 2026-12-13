# Cyre Usage Guide (v5)

How to build an app on Cyre 5, from the first channel to lazy-loaded features. Method details are in [cyre-api-reference.md](cyre-api-reference.md); upgrading from v4 is in [MIGRATION.md](../MIGRATION.md).

## 1. Install and create the instance

```bash
npm install cyre        # or: pnpm add cyre
```

```typescript
// src/main.ts - the app entry, once
import {Cyre} from 'cyre'

const {ok, message, control} = Cyre.init()
if (!ok || !control) throw new Error(message)
```

```typescript
// any other file
import {cyre} from 'cyre'
```

`Cyre.init()` is synchronous and only the first call gets `control`. Keep `control` in the app shell (or in one small module that the shell owns). Every other module uses `cyre`, which can register, subscribe, call and lock its own node, but cannot shut down, clear, reset, unlock or pause everything.

## 2. Channels: declare, listen, call

```typescript
cyre.channel({id: 'greet'})
cyre.on('greet', (name: string) => `hello ${name}`)

const res = await cyre.call('greet', 'Ada')
res.ok       // true
res.status   // 'executed'
res.payload  // 'hello Ada'
```

- `cyre.call()` needs the channel registered with `cyre.channel()` first; `cyre.on()` alone does not register it.
- A call never throws for expected outcomes. Branch on `res.status`: `executed`, `skipped`, `throttled`, `scheduled`, `failed`, `rejected`, `cancelled`.
- A handler that throws is contained: the call resolves `failed`, the process keeps running.
- Calling a channel nobody listens to is logged as an error (unless it is a `state: true` channel).

### Events and standing state

| Kind | Example | Pattern |
|---|---|---|
| Event | `file/saved` | broadcast once; outposts react |
| Standing state | `entities/state` | `state: true`; the owner calls it on every change; readers use `cyre.value(id)` |

```typescript
cyre.channel({id: 'theme', state: true, payload: 'dark'})
await cyre.call('theme', 'light')
cyre.value<string>('theme') // 'light'
```

## 3. Protections

Protections are fields on the channel, not timers in your component.

```typescript
cyre.channel({id: 'search', debounce: 300})          // calls in a window share one result
cyre.channel({id: 'api', throttle: 1000})            // one execution per second; extra calls 'throttled'
cyre.channel({id: 'upload', buffer: {window: 1000, strategy: 'append'}})  // one batch per window
cyre.channel({id: 'jobs', concurrency: {limit: 4, queue: 50}})           // at most 4 running
cyre.channel({id: 'flaky', retry: {attempts: 3, backoff: n => n * 200}, timeout: 5000})
```

- `throttle` cannot be combined with `debounce`; `buffer` cannot be combined with either.
- A debounced or buffered call resolves when the window settles, with the real result.
- `retry` re-runs only execution failures, not a payload the pipe rejected.

## 4. The pipe: validate, filter, reshape, dedupe

```typescript
import {required, schema, when, distinct, map} from 'cyre'
import {object, string, number} from 'cyre/schema'

const reading = object({sensor: string(), value: number()})

cyre.channel({
  id: 'sensor/ingest',
  pipe: [
    required(),                       // fail on empty payloads
    schema(reading),                  // validate
    when(r => r.value >= 0),          // otherwise 'skipped'
    distinct(),                       // skip a repeat of the last value
    map(r => ({...r, at: Date.now()}))
  ]
})
```

Operators run in the order you list them, after the protections. `distinct()` remembers the value at its own position, so a later `map()` that adds a timestamp does not defeat it.

A custom operator is a plain function:

```typescript
import {skip, fail} from 'cyre'

const onlyBusinessHours = (p: unknown) => {
  const h = new Date().getHours()
  return h >= 9 && h < 18 ? p : skip('outside business hours')
}
const notTooLarge = (p: {size: number}) => (p.size <= 10_000_000 ? p : fail('file too large'))

cyre.channel({id: 'files/upload', pipe: [notTooLarge, onlyBusinessHours]})
```

## 5. Factory and outpost handlers

Split handlers by role:

| | Factory | Outpost |
|---|---|---|
| Job | business logic | delivery: DOM, toasts, storage |
| Channel relationship | one per channel | any number per channel |
| Lives in | `src/handlers/`, no UI code | the component it updates |
| Returns | a result, or `link()` to the next channel | nothing anyone relies on |

```typescript
// src/handlers/scene-handlers.ts - factory
import {cyre, link} from 'cyre'

cyre.channel([{id: 'scene/select'}, {id: 'scene/selected'}])
cyre.on('scene/select', ({heading, ordinal}) => link('scene/selected', {key: `${ordinal}:${heading}`, heading}))

// src/components/StatusBar.ts - outpost
cyre.on('scene/selected', ({heading}) => setStatus(heading))
```

Or declare the hop on the channel and keep the factory returning plain data:

```typescript
cyre.channel([{id: 'scene/select', link: 'scene/selected'}, {id: 'scene/selected'}])
cyre.on('scene/select', ({heading, ordinal}) => ({key: `${ordinal}:${heading}`, heading}))
```

A declared `link` can also be a route function (`r => r.valid ? 'data/process' : 'data/reject'`) or `{to, map}`. Only `link()` or a declared `link` chains; a returned `{id, payload}` object is plain data, and a link to a channel that doesn't exist fails the call. In tests, `isLink(result)` tells a chain signal from data.

## 6. Branches: namespaces per feature

```typescript
const editor = cyre.branch('editor')
editor.channel([{id: 'save'}, {id: 'saved'}])
editor.on('save', doc => link('editor/saved', doc))

await cyre.call('editor/save', doc)     // absolute id from anywhere
await editor.call('save', doc)          // local id from inside the branch
```

The same branch pattern can be instantiated many times (one per carousel, panel, device) - each gets its own path. A branch reaches other areas through absolute ids (`editor.call('project/save')`), not by importing another branch.

## 7. Boot order and locks

```
1. Cyre.init()                              ← app entry
2. cyre.channel([...]) / branch.channel()   ← commission channels (the allowlist)
3. cyre.on(...)                             ← factory handlers and boot-time outposts
4. mount UI
5. cyre.lock({deep: true})                  ← channel set fixed
6. cyre.call(...)                           ← runtime traffic
```

Every node locks itself:

| Lock | Freezes | `on()` |
|---|---|---|
| `node.lock()` | channels, `forget()`, child branches on that node | open |
| `node.lock({strict: true})` | the same | closed |
| `node.lock({deep: true})` | also every existing sub-branch | as above |
| `control.lock()` | everything, every node | closed |

Because `on()` stays open after a soft lock, a panel created after boot can still subscribe its outposts. Branches that exist keep registering until they lock themselves, so a feature loaded later can commission its own channels. Only `control.unlock()` undoes a lock. Calls are never blocked by a lock.

## 8. Loading features when they are needed

### A panel created on first open

Give the panel's opener channel a `load` function. The first call runs it (it imports and creates the panel, which subscribes its handler), then that same call is answered by the panel.

```typescript
cyre.channel({
  id: 'system/open',
  load: () => import('./SystemMonitorPanel').then(m => m.createSystemMonitorPanel())
})

// later, from a menu or a shortcut:
await cyre.call('system/open')  // first time: imports, creates, then opens
```

Use this for channels the loaded module is the only listener of. On a shared channel (several panels listening to `ui/panel/show-hide`), give each panel its own opener channel first.

### A whole feature on first use

```typescript
const share = cyre.branch('share', {
  load: async () => {
    const {setupShare} = await import('./features/share')
    setupShare(share)                 // share.channel([...]); share.on(...)
  }
})

cyre.lock({deep: true})               // the held branch is not affected until it loads
await cyre.call('share/create', req)  // loads the branch, locks it (soft), then takes the call
share.load()                          // or prefetch on idle / hover
```

Loaders run once; if one throws (a dropped chunk download), the call resolves `failed` and the next call tries again.

What deferring buys depends on the app: registering channels is cheap (around 10-15 ms for ~500 channels and ~1000 handlers), so the win comes from not building the UI and not parsing its code until it is used.

## 9. Scheduling

```typescript
cyre.channel({id: 'health-check', delay: 1000, interval: 5000, repeat: 10})
await cyre.call('health-check')        // 'scheduled'
cyre.pause('health-check')             // a node pauses its own timers
cyre.resume('health-check')
```

Calendar, cron and timezones live in `cyre/schedule`; multi-step workflows in `cyre/orchestration`:

```typescript
import {schedule} from 'cyre/schedule'
schedule.daily('09:00', {id: 'digest', channels: ['send-digest'], timezone: 'Europe/London'})
```

## 10. App-wide operations (control)

```typescript
control.clear()                          // every payload back to its default
control.clear('project/state', {keepWindows: true})  // one channel; let an open debounce settle
control.reset()                          // remove every channel, branch and timer
control.onError(event => report(event))  // every ERROR/CRITICAL
control.intercept({before: (id) => allowed(id)})
control.configure({breathing: {stress: {critical: 0.95}}})
await control.shutdown()                 // stop Cyre; the process keeps running
```

## 11. Typed channels

```typescript
import {cyre, useCyre} from 'cyre'

const profile = useCyre<{userId: string}, {name: string}>(cyre, {id: 'user/profile'})
profile.on(({userId}) => ({name: lookup(userId)}))
const res = await profile.call({userId: '42'})
res.payload?.name // string
```

Create the hook once (module scope), with a fixed `id`. Without an `id` it mints a new channel on every run.

## 12. Testing

```typescript
// tests/cyre-test.ts
import {Cyre, type CyreControl} from 'cyre'
let control: CyreControl | undefined
export const freshCyre = (): CyreControl => {
  if (control) {
    control.reset()
    return control
  }
  control = Cyre.init().control!
  return control
}

// in a test file
beforeEach(() => freshCyre())
```

Factory handlers are tested without mocks: call the channel, assert the response - or assert the `link()` a handler returns.

## 13. Monitoring

```typescript
import {useMetrics, hottest, slowest} from 'cyre/metrics'

const vitals = useMetrics(cyre, {slowMs: 50})
vitals.on('slow-task', e => console.warn(e.channelId, e.durationMs))
hottest(vitals.channels(), 5)
```

`cyre.metrics(id)` gives one channel's counters; `control.metrics()` the whole system (stress, breathing, stores).
