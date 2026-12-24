// src/hooks/use-branch.ts
// Branch system: isolated channel namespaces on the v5 node model

import type {BranchConfig} from '../types/hooks'
import type {CyreBranch} from '../types/core'
import {sensor} from '../components/sensor'
import {createBranch} from '../components/cyre-node'
import {io, stores, subscribers, timeline} from '../context/state'

/*

      C.Y.R.E - U.S.E - B.R.A.N.C.H

      useBranch(instance, {id}) hangs a child node off any node (the root
      `cyre` or another branch). The branch is a full public handle -
      channel/on/call/get/forget/branch/lock - whose local ids resolve to
      `<parent path>/<id>/<local id>`.

      v5 lock rule: a branch is a registration on its parent, so creating
      one fails once the parent is locked. A branch locks itself with
      branch.lock(); control.lock() locks every node.

*/

export interface UseBranchConfig extends BranchConfig {
  id?: string
  /** Branch name for debugging/display only - never used for paths */
  name?: string
}

export interface BranchHandle extends CyreBranch {
  isActive: () => boolean
  getStats: () => {
    id: string
    path: string
    channelCount: number
    subscriberCount: number
    timerCount: number
    childCount: number
    depth: number
    createdAt: number
    isActive: boolean
  }
}

/** anything with a path(): the root cyre, a branch, or a v4 compat instance */
interface PathOwner {
  path?: () => string
}

export function useBranch(
  instance: PathOwner,
  config: UseBranchConfig = {}
): BranchHandle | false {
  if (!instance || typeof instance !== 'object') {
    sensor.error(
      'useBranch requires a valid instance parameter',
      'use-branch',
      'validation',
      'error'
    )
    return false
  }

  const parentPath = typeof instance.path === 'function' ? instance.path() || '' : ''
  const branchId = config.id || `branch-${crypto.randomUUID().slice(0, 8)}`
  const path = parentPath ? `${parentPath}/${branchId}` : branchId

  if (config.maxDepth !== undefined) {
    const depth = path.split('/').filter(Boolean).length
    if (depth > config.maxDepth) {
      sensor.error(
        `Branch depth ${depth} exceeds maximum ${config.maxDepth}`,
        'use-branch',
        branchId,
        'error'
      )
      return false
    }
  }

  const branch = createBranch(parentPath, branchId)
  if (!branch) return false

  const inside = (p: string | undefined): boolean => p === path

  const getStats = () => {
    const channels = io.getAll().filter(channel => inside(channel.path))
    const entry = stores.branch.get(path)
    return {
      id: branchId,
      path,
      channelCount: channels.length,
      subscriberCount: channels.reduce(
        (sum, channel) => sum + (subscribers.get(channel.id)?.listeners.length || 0),
        0
      ),
      timerCount: channels.filter(channel => timeline.get(channel.id)).length,
      childCount: stores.branch.getAll().filter(child => child.parentPath === path).length,
      depth: entry?.depth || path.split('/').length,
      createdAt: entry?.createdAt || Date.now(),
      isActive: stores.branch.get(path) !== undefined
    }
  }

  return Object.freeze({
    ...branch,
    isActive: () => stores.branch.get(path) !== undefined,
    getStats
  })
}

export default useBranch
