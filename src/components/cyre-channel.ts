// src/components/cyre-channel.ts
// Streamlined action registration with compile-pipeline integration

import {sensor} from '../components/sensor'
import type {IO} from '../types/core'
import payloadState from '../context/payload-state'
import {io, stores} from '../context/state'
import {isValidPath} from '../libs/utils'
import {compileAction} from '../schema/compile-pipeline'
import {pathEngine} from '../schema/path-engine'
import {optimizeActionIfExists} from './cyre-on'

/*

      C.Y.R.E - C.H.A.N.N.E.L

      Streamlined registration with compile-pipeline:
      1. Validate ID and compile action
      2. Handle blocking conditions immediately
      3. Store action and index paths
      4. Report results with metrics

*/

interface RegistrationResult {
  ok: boolean
  message: string
  payload?: IO
  errors?: string[]
  warnings?: string[]
  compilationTime?: number
  hasFastPath?: boolean
}

export const CyreChannel = (action: IO): RegistrationResult => {
  const startTime = performance.now()

  try {
    // 1. VALIDATE ID AND COMPILE ACTION
    if (!action.id) {
      sensor.error('unknown', 'Channel ID is required', 'cyre-action')
      return {
        ok: false,
        message: 'Channel creation failed: Channel ID is required',
        errors: ['Channel ID is required'],
        compilationTime: performance.now() - startTime
      }
    }

    // 1.5. VALIDATE PATH BEFORE COMPILATION
    if (action.path && !isValidPath(action.path)) {
      const errorMessage = `Invalid path format: ${action.path}. Path must be a valid hierarchical path (e.g., "app/users/profile")`
      sensor.error(action.id, errorMessage, 'invalid-path')
      return {
        ok: false,
        message: `Channel creation failed: Invalid path format: ${action.path}. Path must be a valid hierarchical path (e.g., "app/users/profile")`,
        errors: [errorMessage],
        compilationTime: performance.now() - startTime
      }
    }

    // Checked BEFORE the new record is stored - checking afterwards (as the
    // success message used to) always found the channel and reported
    // "Action updated" for a brand-new one
    const existed = !!io.get(action.id)

    const compilation = compileAction(action)
    const compilationTime = performance.now() - startTime

    // 2. HANDLE BLOCKING CONDITIONS IMMEDIATELY
    if (compilation.block || compilation.errors.length > 0) {
      const errorMessage = compilation.errors.join(', ')

      // block: true alone is a deliberate kill switch: one warning. Real
      // compile errors stay errors. (Each used to be logged twice - once
      // with the id, once as the bare errors array.)
      const killSwitchOnly =
        compilation.compiledAction?._isBlocked === true && action.block === true &&
        compilation.errors.every(e => /blocked/i.test(e))
      if (killSwitchOnly) {
        sensor.warn(`${action.id} registered blocked (block: true) - calls will be rejected`)
      } else {
        sensor.error(action.id, errorMessage, 'compilation-blocked')
      }
      if (compilation.warnings?.length) sensor.warn(compilation.warnings)

      // Store blocked action for reference
      if (compilation.compiledAction._isBlocked) {
        io.set(compilation.compiledAction)
      }

      return {
        ok: false,
        message: `Channel creation failed: ${errorMessage}`,
        payload: compilation.compiledAction,
        errors: compilation.errors,
        warnings: compilation.warnings,
        compilationTime
      }
    }

    const finalAction = compilation.compiledAction

    // 3. STORE ACTION AND INDEX PATHS
    try {
      // Store compiled action
      io.set(finalAction)

      // compileAction() rebuilds the channel from the user's fields only, so
      // the multi-handler execution config cyre-on.ts caches on the IO record
      // (_executionOperator/_handlerCount/_errorStrategy/...) is lost here.
      // FIX (v4.7.2): without re-deriving it, `cyre.on(a); cyre.on(b);
      // cyre.action({id})` - or re-registering a channel that already has
      // several handlers - left the channel on 'single' and silently ran
      // only the first handler. No-op when the channel has no handlers yet.
      optimizeActionIfExists(finalAction.id)

      // Keep the path engine's foreign-key index in sync with this
      // channel's current path. Always deindex first (a cheap no-op for a
      // brand-new channel, and correct for a re-registration that changes
      // or drops its path) so a stale entry never lingers under an old
      // path once the channel moves. This is what pathPlugin.find/on/
      // bulkCall search against - without it, wildcard/pattern discovery
      // silently returns zero matches even though channels.path is set.
      pathEngine.remove(finalAction.id)

      // Validate and index path if provided
      if (finalAction.path && isValidPath(finalAction.path)) {
        pathEngine.add(finalAction.id, finalAction.path)

        // Check if this path corresponds to a branch and update branch metadata
        const branchEntry = stores.branch.get(finalAction.path)
        if (branchEntry) {
          // Update branch channel count
          stores.branch.set(finalAction.path, {
            ...branchEntry,
            channelCount: branchEntry.channelCount + 1
          })
        }
      }

      // Initialize payload state if provided
      if ('payload' in action && action.payload !== undefined) {
        if (finalAction._keepPayload === false) {
          payloadState.touchReq(finalAction.id, 'initial')
        } else {
          payloadState.setReq(
            finalAction.id,
            action.payload,
            'initial',
            finalAction._history
          )
        }
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error)

      sensor.error(
        finalAction.id,
        `Channel creation failed for ${finalAction.id}: ${errorMessage}`,
        'channel-creation-failed'
      )

      return {
        ok: false,
        message: `Channel creation failed for ${finalAction.id}: ${errorMessage}`,
        errors: [errorMessage],
        compilationTime
      }
    }

    // 4. REPORT SUCCESS WITH METRICS
    const actionMessage = existed ? 'Channel updated' : 'Channel registered'

    // Build status message
    let statusMsg: string
    if (finalAction._hasFastPath) {
      statusMsg = 'Fast path (optimized)'
    } else {
      const features: string[] = []
      if (finalAction._hasProtections) features.push('protections')
      if (finalAction._hasProcessing) {
        // FIX: this used to read finalAction._processingTalents?.length,
        // a field compile-pipeline.ts never actually sets (it only ever
        // populates _pipeline) - so this count was always 0 regardless of
        // how many processing talents (schema/condition/selector/
        // transform/detectChanges/required) the channel actually had.
        // _pipeline is the real compiled array of processing talent
        // functions, in the same order they run in - see
        // claude/cyre-compile-flags.test.ts's "documents a real mismatch"
        // test, which pinned this down before this fix.
        const talentCount = finalAction._pipeline?.length || 0
        features.push(`${talentCount} processing talents`)
      }
      if (finalAction._hasScheduling) features.push('scheduling')
      statusMsg = features.join(', ')
    }

    // Add path info if available
    if (finalAction.path) {
      statusMsg += ` (path: ${finalAction.path})`
    }

    // Add compilation time for slow compilations
    if (compilationTime > 5) {
      statusMsg += ` [${compilationTime.toFixed(1)}ms compilation]`
    }

    return {
      ok: true,
      message: `${actionMessage}: ${statusMsg}`,
      payload: finalAction,
      warnings: compilation.warnings,
      compilationTime,
      hasFastPath: finalAction._hasFastPath
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    const totalTime = performance.now() - startTime

    // log.error(
    //   `Channel creation failed for ${action?.id || 'unknown'}: ${errorMessage}`
    // )
    sensor.error(
      action?.id || 'unknown',
      `Channel creation failed for ${action?.id || 'unknown'}: ${errorMessage}`,
      'registration-exception'
    )

    return {
      ok: false,
      message: `Channel creation failed: ${errorMessage}`,
      errors: [errorMessage],
      compilationTime: totalTime
    }
  }
}

/*

      C.H.A.N.N.E.L - U.P.D.A.T.E

      control.update(id, patch): change a channel's talents in place.
      - merges the patch over the channel's own config (undefined removes a
        field) and recompiles; handlers, payload and counters stay
      - id and path are not patchable: moving a channel rewires the graph
      - not gated by locks (control only) - a lock freezes the shape of the
        graph, not how an existing channel behaves
      - a rejected patch leaves the channel exactly as it was

*/

const IMMUTABLE_FIELDS = ['id', 'path'] as const

// runtime figures the compiled record carries - they survive a recompile
const CARRIED_RUNTIME_FIELDS = [
  '_timeOfCreation',
  '_timestamp',
  '_lastExecTime',
  '_executionDuration',
  '_executionCount',
  '_errorCount',
  '_throttleCount',
  '_debounceCount',
  '_bufferCount',
  '_branchId'
] as const

export const updateChannelConfig = (
  id: string,
  patch: Partial<IO>
): RegistrationResult => {
  const startTime = performance.now()
  const existing = io.get(id)

  if (!existing) {
    return {ok: false, message: `Channel update failed: no channel "${id}"`}
  }
  if (!patch || typeof patch !== 'object') {
    return {ok: false, message: 'Channel update failed: patch must be an object'}
  }

  const locked = IMMUTABLE_FIELDS.filter(
    key => key in patch && (patch as any)[key] !== (existing as any)[key]
  )
  if (locked.length > 0) {
    return {
      ok: false,
      message: `Channel update failed: ${locked.join(', ')} cannot be changed - forget the channel and register it again`
    }
  }

  // the channel's own config: the stored record without compiled/runtime fields
  const merged: Record<string, any> = {}
  for (const [key, value] of Object.entries(existing)) {
    if (key[0] !== '_') merged[key] = value
  }
  // compile mirrors timeout into dispatchTimeout; drop the mirror so a new
  // (or removed) timeout takes effect
  if (merged.timeout !== undefined && merged.dispatchTimeout === merged.timeout) {
    delete merged.dispatchTimeout
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete merged[key]
    else merged[key] = value
  }

  const compilation = compileAction(merged as IO)
  const killSwitchOnly =
    compilation.compiledAction?._isBlocked === true &&
    merged.block === true &&
    compilation.errors.every(e => /blocked/i.test(e))

  if ((compilation.block || compilation.errors.length > 0) && !killSwitchOnly) {
    const errorMessage = compilation.errors.join(', ')
    sensor.error(id, errorMessage, 'channel-update-rejected')
    return {
      ok: false,
      message: `Channel update failed: ${errorMessage}`,
      errors: compilation.errors,
      warnings: compilation.warnings,
      compilationTime: performance.now() - startTime
    }
  }

  const carried: Partial<IO> = {}
  for (const key of CARRIED_RUNTIME_FIELDS) {
    if ((existing as any)[key] !== undefined) (carried as any)[key] = (existing as any)[key]
  }

  const updated = {...compilation.compiledAction, ...carried} as IO
  io.set(updated)
  // the handlers' execution strategy is derived data on the record
  optimizeActionIfExists(id)

  if (killSwitchOnly) {
    sensor.warn(`${id} updated to blocked (block: true) - calls will be rejected`)
  }

  return {
    ok: true,
    message: killSwitchOnly
      ? 'Channel updated (blocked)'
      : updated._hasFastPath
        ? 'Channel updated - fast path (optimized)'
        : 'Channel updated',
    payload: updated,
    warnings: compilation.warnings,
    compilationTime: performance.now() - startTime,
    hasFastPath: updated._hasFastPath
  }
}
