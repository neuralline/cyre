// src/components/cyre-call.ts - Fixed infinite repeats handling

import {useDispatch} from './cyre-dispatch'
import {holdIfSuspended} from './cyre-suspend'
import {TimeKeeper} from './cyre-timekeeper'
import {sensor} from '../components/sensor'
import type {IO, ActionPayload, CyreResponse} from '../types/core'
import {executePipeline} from '../schema/compile-pipeline'
import {io} from '../context/state'

/*

      C.Y.R.E - C.A.L.L - P.R.O.C.E.S.S.I.N.G

      Fixed infinite repeats handling:
      - Proper repeat: true logic for TimeKeeper
      - Fixed callback execution pattern
      - Better scheduling path integration

*/

/**
 * Main optimized process call function
 */
export async function processCall(
  action: IO,
  payload: ActionPayload | undefined,
  // IntraLink hop depth - see followIntraLink in cyre-dispatch.ts
  chainDepth = 0
): Promise<CyreResponse> {
  try {
    // The payload is exactly what call() resolved (explicit payload, else
    // the channel's default, else - for a state channel - its current
    // value). This used to add `?? payloadState.getReq(action.id)`, which
    // made a no-payload call re-send the LAST payload on any channel with
    // a protection or talent, while the same call on a fast-path channel
    // delivered undefined - adding `throttle` to a channel changed what
    // its handler received. It also replaced an explicit null with the
    // last payload. Re-sending the current value is what `state: true` is
    // for, and call() already does that.
    let finalPayload = payload

    // EXECUTE TALENT PIPELINE (this was missing!)
    if (action._pipeline?.length) {
      const pipelineResult = executePipeline(action, finalPayload)

      if (!pipelineResult.ok) {
        return {
          ok: false,
          payload: pipelineResult.data,
          message: pipelineResult.error || 'Pipeline execution failed',
          status: pipelineResult.skipped ? 'skipped' : 'failed',
          // marks a pipe/talent rejection: retry must not re-run it
          metadata: {validationPassed: false}
        }
      }

      // The pipeline's output IS the payload - including undefined (see
      // executePipeline's note on selector/transform)
      finalPayload = pipelineResult.data
    }

    // SCHEDULING LOGIC
    if (action._hasScheduling) {
      // repeat: 0 registers the channel but never executes it (documented
      // since 4.0). `action.repeat || 1` below turned 0 into 1.
      if (action.repeat === 0) {
        return {
          ok: true,
          payload: undefined,
          message: 'Not executed: repeat is 0',
          status: 'skipped'
        }
      }

      const scheduleDetails = [
        `interval:${action.interval || 0}ms`,
        action.delay !== undefined ? `delay:${action.delay}ms` : undefined,
        `repeat:${action.repeat ?? 1}`
      ]
        .filter(Boolean)
        .join(' ')
      // Per-call scheduling detail, not a system lifecycle event - sensor.sys()
      // is force-printed regardless of minLogLevel (see sensor.ts), which meant
      // every single scheduled cyre.call() (e.g. one per auto-animating carousel
      // instance in holo-carousel) flooded the console even at the default
      // ERROR-only threshold. sensor.debug() still reaches useLog() subscribers
      // via sensorState.emit (that fan-out is independent of the console gate),
      // it just no longer force-prints.
      sensor.debug(action.id, 'scheduled execution', scheduleDetails)

      const channelId = action.id

      const result = TimeKeeper.keep(
        action.interval || 0,
        async () => {
          // Look the channel up when the timer FIRES, by id. The callback
          // used to close over the `action` record it was armed with, so
          // an interval kept dispatching a channel's old configuration
          // after it was re-registered - or kept firing "no subscriber"
          // errors forever after it was forgotten.
          const live = io.get(channelId)
          if (!live || !live._hasScheduling || live._isBlocked) {
            TimeKeeper.forget(channelId)
            return undefined
          }
          return await useDispatch(live, finalPayload)
        },
        action.repeat || 1,
        channelId,
        action.delay
      )

      if (result.ok === 'error') {
        return {
          ok: false,
          payload: undefined,
          message: `Scheduling failed: ${result.error.message}`,
          status: 'failed'
        }
      }

      // armed inside a suspended branch: paused until it wakes
      holdIfSuspended(channelId)

      return {
        ok: true,
        payload: undefined,
        message: 'Scheduled execution',
        status: 'scheduled'
      }
    }

    // DIRECT DISPATCH
    return await useDispatch(action, finalPayload, chainDepth)
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    sensor.error(action.id, errorMessage, 'process-call-exception')
    return {
      ok: false,
      payload: undefined,
      message: `Process call failed: ${errorMessage}`,
      status: 'failed'
    }
  }
}
