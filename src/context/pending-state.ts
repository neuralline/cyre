// src/context/pending-state.ts
// Shared "settle" promises for debounce/buffer channels

/*

      C.Y.R.E - P.E.N.D.I.N.G - S.T.A.T.E

      Debounce and buffer both defer real execution to a later
      TimeKeeper callback - without this store, cyre.call() had no way to
      hand a caller that later result, so it returned an immediate
      "scheduled" acknowledgment instead (see claude/id-path-collision-demo.ts's
      sibling investigation, claude/server/cyre-client.ts, for how that
      surfaced as silent empty responses over HTTP).

      One pending entry per in-flight window, keyed by channel id. The
      FIRST call into an empty window creates the entry; every other call
      that lands in the SAME window shares it via get(). Whoever's
      deferred TimeKeeper callback actually runs processCall() calls
      settle() with the real result, which resolves every caller sharing
      that promise at once and removes the entry. A maxWait-forced flush
      also calls settle() (with the forced result) since it cancels the
      timer the entry was originally waiting on - otherwise every OTHER
      caller sharing that promise would hang forever.

      forget()/clear() RESOLVE any in-flight entry (with a cancellation
      result) rather than just deleting it - the first version of this
      store didn't, which meant cyre.forget(id) or cyre.clear() mid-window
      left any caller still awaiting that channel's call() hanging forever
      with nothing left to ever settle their promise. Caught by
      test/protections/cyre-debounce.test.ts's "channel removal during
      debounce" and "clean up debounce timers properly" cases.

      A window's entry is DETACHED (take()) the moment its deferred
      callback starts dispatching, and resolved by that callback when the
      dispatch finishes. A call that lands while a slow handler is still
      running therefore finds no entry, opens the next window, and gets
      that window's result - it used to attach to the window that had
      already closed and resolve with a result its payload was never part
      of (and, for debounce, the payload was then lost - see
      stillCurrent() in components/cyre-timekeeper.ts).

*/

import type {CyreResponse} from '../types/core'

interface PendingEntry {
  promise: Promise<CyreResponse>
  resolve: (result: CyreResponse) => void
}

const pending = new Map<string, PendingEntry>()

/**
 * Get the existing shared promise for this channel's current window, if
 * one is already in flight.
 */
const get = (id: string): PendingEntry | undefined => pending.get(id)

/**
 * Create and register a new shared promise for this channel. Call this
 * exactly once per window - the first caller into an empty window.
 * Every other caller in the same window should use get() instead.
 */
const create = (id: string): PendingEntry => {
  let resolve!: (result: CyreResponse) => void
  const promise = new Promise<CyreResponse>(res => {
    resolve = res
  })
  const entry: PendingEntry = {promise, resolve}
  pending.set(id, entry)
  return entry
}

/**
 * Resolve and clear the pending entry for this channel, settling every
 * caller sharing it. Safe to call even if no entry exists (e.g. a
 * maxWait flush racing a timer callback that already settled it).
 */
const settle = (id: string, result: CyreResponse): void => {
  const entry = pending.get(id)
  if (!entry) return
  pending.delete(id)
  entry.resolve(result)
}

/**
 * Detach and return the pending entry for this channel WITHOUT resolving
 * it. The deferred callback calls this the moment its window closes,
 * before it starts dispatching, and resolves the returned entry itself
 * when the dispatch finishes.
 *
 * settle() alone left the entry registered for the whole (async) dispatch,
 * so a call that arrived while a slow handler was still running attached
 * to the window that had ALREADY closed and resolved with that window's
 * result - for a payload that was not part of it. With the entry detached,
 * such a call finds no pending entry and opens a new window of its own.
 */
const take = (id: string): PendingEntry | undefined => {
  const entry = pending.get(id)
  if (entry) pending.delete(id)
  return entry
}

/**
 * Cancel the pending entry for this channel. Unlike a bare Map delete,
 * this RESOLVES the promise (with the given cancellation result) before
 * removing it - a caller that's already `await`ing this channel's call
 * (e.g. cyre.forget() firing mid-window) needs to be released, not left
 * hanging on a promise nothing will ever settle again.
 */
const forget = (id: string, cancelResult?: CyreResponse): boolean => {
  const entry = pending.get(id)
  if (!entry) return false
  pending.delete(id)
  if (cancelResult) entry.resolve(cancelResult)
  return true
}

/**
 * Cancel every pending entry (system reset/clear). Same reasoning as
 * forget() above - resolves each in-flight promise with the given
 * cancellation result before dropping it, rather than abandoning them.
 */
const clear = (cancelResult?: CyreResponse): void => {
  if (cancelResult) {
    pending.forEach(entry => entry.resolve(cancelResult))
  }
  pending.clear()
}

export const pendingState = {
  get,
  create,
  take,
  settle,
  forget,
  clear
}

export default pendingState
