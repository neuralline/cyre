// src/components/cyre-suspend.ts
// Suspend / resume a whole branch: its listeners, timers and sub-branches

import type {ResumeOptions} from '../types/core'
import {
  io,
  stores,
  subscribers,
  suspension,
  timeline,
  type SuspendOwner
} from '../context/state'
import {deliverCurrent, refreshListeners} from './cyre-on'
import {sensor} from './sensor'
import {TimeKeeper} from './cyre-timekeeper'

/*

      C.Y.R.E - S.U.S.P.E.N.D

      branch.suspend() / control.suspend(path)

      - One flag on the branch, so listeners and channels added while it is
        suspended start asleep too. Sub-branches sleep with their parent.
      - Channels still take calls: the pipe runs and the response is
        'skipped' with no error. state: true channels store the value and
        still succeed.
      - Timers are paused. Only the ones paused here are resumed on wake, so
        a timer you paused yourself stays paused.
      - Listeners keep their own suspend flags.
      - Dispatch cost is unchanged: active handlers are rebuilt here.

*/

/** pause a channel's timer if its branch is asleep */
export const holdIfSuspended = (id: string): void => {
  if (!suspension.isChannelSuspended(id)) return
  const timer = timeline.get(id)
  if (!timer || timer.status === 'paused') return
  TimeKeeper.pause(id)
  suspension.hold(id)
}

/** every channel timer in a sleeping branch (debounce windows run on, so
 *  their callers still settle) */
export const holdSuspendedTimers = (): void => {
  for (const timer of timeline.getAll()) {
    if (io.get(timer.id)) holdIfSuspended(timer.id)
  }
}

const wakeTimers = (): void => {
  for (const id of suspension.held()) {
    if (suspension.isChannelSuspended(id)) continue
    suspension.release(id)
    TimeKeeper.resume(id)
  }
}

export const suspendBranch = (path: string, owner: SuspendOwner): boolean => {
  if (!stores.branch.get(path)) {
    sensor.warn(`suspend("${path}"): no such branch`)
    return false
  }
  if (suspension.set(path, owner, true)) {
    refreshListeners()
    holdSuspendedTimers()
  }
  return true
}

/**
 * Lift one owner's suspend, or both with force.
 * @returns true when the branch is awake afterwards
 */
export const resumeBranch = (
  path: string,
  owner: SuspendOwner,
  options?: ResumeOptions & {force?: boolean}
): boolean => {
  if (!stores.branch.get(path)) {
    sensor.warn(`resume("${path}"): no such branch`)
    return false
  }
  const asleep = options?.latest
    ? subscribers
        .getAll()
        .map(entry => entry.id)
        .filter(suspension.isChannelSuspended)
    : []
  const lifted = suspension.set(path, owner, false)
  const forced = options?.force === true && suspension.set(path, 'self', false)
  if (lifted || forced) {
    refreshListeners()
    wakeTimers()
    for (const id of asleep) {
      if (!suspension.isChannelSuspended(id)) deliverCurrent(id)
    }
  }
  return !suspension.isNodeSuspended(path)
}
