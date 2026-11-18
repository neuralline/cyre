# Cyre Channel Architecture (v5)

## Understanding CYRE's Channel-Based Model

CYRE uses a **channel-based communication architecture** rather than the traditional event-type model used by most other event systems. This is a fundamental design choice that enables CYRE's advanced protection features and horizontal scalability.

```
┌──────────────────────────────────────────────────────────────────────────────┐
│                               CYRE CHANNEL                                    │
│                                                                              │
│  ┌──────────┐       ┌───────────────────────┐        ┌───────────────────┐   │
│  │          │       │  Protection Layers    │        │                   │   │
│  │ .channel │───────►  • Throttle / Debounce├────────► .on Handler       │   │
│  │          │       │  • Buffer, concurrency│        │                   │   │
│  └──────────┘       │  • Pipe (schema, when,│        └─────────┬─────────┘   │
│       ▲             │    distinct, map ...) │                  │             │
│       │             └───────────────────────┘                  │             │
│       │                                                        │             │
│       │             ┌───────────────────────┐                  │             │
│       └─────────────┤        .call          │◄─────────────────┘             │
│                     └───────────────────────┘                                │
└──────────────────────────────────────────────────────────────────────────────┘
```

## How Cyre channels work

The **channel id** connects everything:

1. **Create** the channel with `cyre.channel({id, ...})` - its protections, pipe, schedule and execution settings are compiled once, here.
2. **Send** to it with `cyre.call(id, payload)`.
3. **Receive** from it with `cyre.on(id, handler)`.

Each channel has its own protections, its own pipe, its own state record (`cyre.get(id)`) and its own metrics. One noisy channel throttles itself; it does not slow the others.

## Difference from traditional event systems

| Event emitter / pub-sub | Cyre |
|---|---|
| subscribe to an event **type** | subscribe to a channel **id** |
| fire and forget | every call resolves with a response (`ok`, `status`, `payload`) |
| rate limiting by hand | `throttle`, `debounce`, `buffer`, `concurrency` per channel |
| validation by hand | `pipe: [required(), schema(s), when(fn)]` |
| a throwing listener can crash the emit | a throwing handler is contained (`status: 'failed'`) |
| any code can add events at any time | channels are commissioned, then the node is locked |

## Creating and using a channel

```typescript
import {cyre, distinct} from 'cyre'

// 1. create - the id is the key
cyre.channel({
  id: 'user/profile-update',
  payload: {initial: true}, // default payload
  throttle: 500,            // at most one execution per 500 ms
  pipe: [distinct()]        // skip a payload equal to the last one
})

// 2. receive
cyre.on('user/profile-update', profile => {
  saveProfile(profile)
  return {success: true}
})

// 3. send
const res = await cyre.call('user/profile-update', {userId: 123, name: 'Alex Chen'})
res.status // 'executed' | 'throttled' | 'skipped' | ...
```

## Common mistakes

**Calling before creating.** `cyre.on()` does not create a channel; `cyre.call()` on an id that was never passed to `cyre.channel()` resolves `rejected` ("Channel does not exist").

**Grouping by a field instead of by path.** There is no event type to subscribe to. Group related channels by id prefix or, better, a branch:

```typescript
const user = cyre.branch('user')
user.channel([{id: 'create'}, {id: 'update'}, {id: 'delete'}])  // user/create, user/update, user/delete
```

**Two stateful handlers on one channel.** With 2+ handlers the default dispatch is parallel, so two outposts that each toggle the same thing cancel out. Keep one owner per channel, or pick a `dispatch` strategy deliberately.

## Advanced channel concepts

### One factory, many outposts

A channel usually has one **factory** handler (the business logic) and any number of **outposts** (UI delivery). Outposts can subscribe after boot: a soft lock keeps `on()` open.

```typescript
cyre.on('scene/selected', renderNotes)   // outpost 1
cyre.on('scene/selected', setStatus)     // outpost 2 - knows nothing about outpost 1
```

### Chaining

A handler hands off to the next channel by returning `link()`:

```typescript
import {link} from 'cyre'

cyre.on('user/validate', user =>
  link(isValid(user) ? 'user/process' : 'user/reject', {...user, validated: true})
)
```

A returned plain object - even one shaped `{id, payload}` - is just data.

### Namespaces: branches

A branch gives a feature its own path, so the same local ids can exist many times without colliding:

```typescript
const hero = cyre.branch('hero')
const gallery = cyre.branch('gallery')
hero.channel({id: 'next'})
gallery.channel({id: 'next'})
await cyre.call('gallery/next')
```

### The channel set is fixed at runtime

Commission every channel at boot, then lock. A lock is per node and freezes the channel set (new channels, forgets and branches); outposts can still subscribe. Features that load later get their own branch, registered when first needed (`cyre.branch('share', {load})`), and a panel's opener channel can create the panel on its first call (`cyre.channel({id, load})`).

## Why channels

1. **Isolation** - each channel's protections and state are its own; a flood on one does not starve the others.
2. **Protection close to the data** - throttle, debounce, validation and dedupe are declared on the channel, not scattered through components.
3. **Answers, not just events** - every call resolves with what happened and why.
4. **Decoupling** - components never import each other; they share channel ids.
5. **An allowlist** - only commissioned channels are callable, and locks keep the set fixed.
6. **Speed** - a channel with no protections compiles to a direct dispatch.

## Best practices

1. **Name ids `domain/verb` and `domain/event`**: `scene/select` (command), `scene/selected` (broadcast).
2. **One factory per channel**; as many outposts as you need.
3. **Put protections on the channel**, not in the component.
4. **Use branches for features**, absolute ids (`cyre.call('project/save')`) to cross between them.
5. **Commission at boot, lock, then only call**; load optional features through held branches or held channels.

## Summary

The id is the channel. Create it with `channel()`, listen with `on(id)`, send with `call(id)` - and branch on the response's `status`.
