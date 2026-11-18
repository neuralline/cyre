// src/schema/talent-definitions.ts
// O(1) talent execution with hot path optimization

import type {IO} from '../types/core'
import payloadState, {fastEquals} from '../context/payload-state'
import {operatorState} from '../context/operator-state'

/*

      C.Y.R.E - T.A.L.E.N.T - D.E.F.I.N.I.T.I.O.N.S
      
      Hot path optimized talent operators:
      - O(1) talent lookup via Map for maximum performance
      - Operators perform actual tasks and return results
      - Same return interface as data-definitions for consistency
      - Fast pipeline execution with early termination

*/

// Same interface as data-definitions for consistency
export interface TalentResult {
  ok: boolean
  data?: any
  error?: string
  blocking?: boolean
  // The call was deliberately not run (condition not met, nothing changed)
  // as opposed to failing validation - surfaces as status: 'skipped'
  skipped?: boolean
  suggestions?: string[]
}

export type TalentFunction = (action: IO, payload: any) => TalentResult

// O(1) talent operator Map - hot path optimization
export const talentOperators = new Map<string, TalentFunction>([
  [
    'schema',
    (action: IO, payload: any): TalentResult => {
      // OPERATOR: Validate payload against schema and transform if needed
      try {
        const result = action.schema!(payload)

        // Handle boolean results
        if (typeof result === 'boolean') {
          return result
            ? {ok: true, data: payload}
            : {ok: false, error: 'Schema validation failed'}
        }

        // Handle object results with ok property
        if (result && typeof result === 'object' && 'ok' in result) {
          return {
            ok: result.ok,
            data: result.ok
              ? result.data !== undefined
                ? result.data
                : payload
              : undefined,
            error: result.ok
              ? undefined
              : `Schema failed: ${result.errors?.join(', ') || 'Invalid data'}`
          }
        }

        // Fallback for unclear results
        return {ok: true, data: payload}
      } catch (error) {
        return {
          ok: false,
          error: `Schema execution failed: ${
            error instanceof Error ? error.message : String(error)
          }`
        }
      }
    }
  ],

  [
    'required',
    (action: IO, payload: any): TalentResult => {
      // OPERATOR: Check if payload meets requirement and block if not
      const effectiveRequired =
        action.required !== undefined ? action.required : Boolean(action.schema)

      if (!effectiveRequired) {
        return {ok: true, data: payload}
      }

      // Comprehensive required check: undefined, null, empty string, empty array, empty object
      if (payload === undefined || payload === null) {
        return {
          ok: false,
          error: 'Payload is required but received undefined/null',
          blocking: true
        }
      }

      if (typeof payload === 'string' && payload.length === 0) {
        return {
          ok: false,
          error: 'Payload is required but received empty string',
          blocking: true
        }
      }

      if (Array.isArray(payload) && payload.length === 0) {
        return {
          ok: false,
          error: 'Payload is required but received empty array',
          blocking: true
        }
      }

      // Only a PLAIN object can be "empty". Object.keys() is also [] for a
      // Date, Map, Set or class instance, which made a perfectly good
      // `new Date()` payload fail with "received empty object".
      const proto =
        typeof payload === 'object' ? Object.getPrototypeOf(payload) : undefined
      if (
        (proto === Object.prototype || proto === null) &&
        Object.keys(payload).length === 0
      ) {
        return {
          ok: false,
          error: 'Payload is required but received empty object',
          blocking: true
        }
      }

      return {ok: true, data: payload}
    }
  ],

  [
    'selector',
    (action: IO, payload: any): TalentResult => {
      // OPERATOR: Extract specific data from payload
      try {
        const selected = action.selector!(payload)
        return {ok: true, data: selected}
      } catch (error) {
        return {
          ok: false,
          error: `Selector execution failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          suggestions: [
            'Check selector function logic',
            'Ensure payload has expected structure'
          ]
        }
      }
    }
  ],

  [
    'condition',
    (action: IO, payload: any): TalentResult => {
      // OPERATOR: Test condition and block execution if not met
      try {
        const conditionMet = action.condition!(payload)

        if (!conditionMet) {
          return {
            ok: false,
            error: 'Condition not met - execution blocked',
            blocking: true,
            skipped: true
          }
        }

        return {ok: true, data: payload}
      } catch (error) {
        return {
          ok: false,
          error: `Condition execution failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          suggestions: [
            'Check condition function logic',
            'Ensure payload has expected structure'
          ]
        }
      }
    }
  ],

  [
    'transform',
    (action: IO, payload: any): TalentResult => {
      // OPERATOR: Transform payload data
      try {
        const transformed = action.transform!(payload)
        return {ok: true, data: transformed}
      } catch (error) {
        return {
          ok: false,
          error: `Transform execution failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          suggestions: [
            'Check transform function logic',
            'Ensure transform returns valid data'
          ]
        }
      }
    }
  ],

  // In talent-definitions.ts, update the detectChanges operator:

  [
    'detectChanges',
    (action: IO, payload: any): TalentResult => {
      // compile-pipeline.ts pushes 'detectChanges' onto the processing
      // pipeline whenever the field is present at all (Object.entries
      // sees `detectChanges: false` the same as `detectChanges: true` -
      // only an OMITTED field skips the pipeline entry). Without this
      // guard, `cyre.action({id, detectChanges: false})` - a perfectly
      // reasonable way to toggle the talent off via config - silently
      // behaved identically to `true` and blocked unchanged payloads
      // anyway. `required` (above) already guards itself the same way
      // via `effectiveRequired`; this mirrors that.
      if (!action.detectChanges) {
        return {ok: true, data: payload}
      }

      try {
        // A comparator function decides for itself; `true` uses
        // payload-state's deep comparison against the previous request
        const hasChanges =
          typeof action.detectChanges === 'function'
            ? Boolean(
                action.detectChanges(payloadState.getReq(action.id), payload)
              )
            : payloadState.hasChanged(action.id, payload)

        if (!hasChanges) {
          return {
            ok: false,
            error: 'No changes detected - execution blocked',
            blocking: true,
            skipped: true
          }
        }

        return {ok: true, data: payload}
      } catch (error) {
        // Fail safe - allow execution if change detection fails
        return {ok: true, data: payload}
      }
    }
  ]
])

/*

      C.Y.R.E - P.I.P.E - O.P.E.R.A.T.O.R.S  (v5)

      Talents as an ordered list: `pipe: [schema(s), when(fn), distinct()]`.
      An operator is a plain synchronous function
        (payload, channel) => next | SKIP | FAIL | skip(reason) | fail(reason)
      Any other return value - undefined included - is the next payload.
      compile-pipeline.ts turns each operator into a TalentFunction once,
      at channel() time, so the call path stays a flat loop.

*/

/** Marks an operator result that stops the call */
export const STOP: unique symbol = Symbol('cyre.stop')

export interface StopSignal {
  readonly [STOP]: 'skip' | 'fail'
  readonly reason: string
}

/** Stop the call with status 'skipped' */
export const SKIP: StopSignal = Object.freeze({[STOP]: 'skip', reason: 'Skipped by operator'} as const)
/** Stop the call with status 'failed' */
export const FAIL: StopSignal = Object.freeze({[STOP]: 'fail', reason: 'Failed by operator'} as const)

/** SKIP with your own message */
export const skip = (reason: string): StopSignal =>
  Object.freeze({[STOP]: 'skip', reason} as const)
/** FAIL with your own message */
export const fail = (reason: string): StopSignal =>
  Object.freeze({[STOP]: 'fail', reason} as const)

export const isStop = (value: any): value is StopSignal =>
  value !== null && typeof value === 'object' && value[STOP] !== undefined

type Op = ((payload: any, channel: IO) => any) & {
  /** compile flag: operator reads the stored previous payload */
  readonly needsPrev?: boolean
  /** operator name, for registration messages */
  readonly opName?: string
  /** pre-compiled TalentFunction: compile-pipeline uses it directly and
   *  skips the generic adapter (one call fewer per operator per call) */
  readonly talent?: TalentFunction
}

const named = <T extends (payload: any, channel: IO) => any>(
  opName: string,
  fn: T,
  extra: Record<string, unknown> = {}
): Op => Object.assign(fn, {opName, ...extra}) as Op

/**
 * Validate with a cyre/schema validator, a boolean predicate, or any
 * function returning {ok, data?, errors?}. Passes the validated data on.
 */
export const schema = (validator: (payload: any) => any): Op =>
  named('schema', (payload: any) => {
    const result = validator(payload)
    if (typeof result === 'boolean') {
      return result ? payload : fail('Schema validation failed')
    }
    if (result && typeof result === 'object' && 'ok' in result) {
      if (!result.ok) {
        return fail(`Schema failed: ${result.errors?.join(', ') || 'Invalid data'}`)
      }
      return result.data !== undefined ? result.data : payload
    }
    return payload
  })

/** Fail on undefined, null, '', [] and {} (Date, Map, Set pass) */
export const required = (): Op =>
  named('required', (payload: any) => {
    if (payload === undefined || payload === null) {
      return fail('Payload is required but received undefined/null')
    }
    if (typeof payload === 'string' && payload.length === 0) {
      return fail('Payload is required but received empty string')
    }
    if (Array.isArray(payload) && payload.length === 0) {
      return fail('Payload is required but received empty array')
    }
    if (typeof payload === 'object') {
      const proto = Object.getPrototypeOf(payload)
      if ((proto === Object.prototype || proto === null) && Object.keys(payload).length === 0) {
        return fail('Payload is required but received empty object')
      }
    }
    return payload
  })

/** Continue only when the predicate is true; otherwise 'skipped' */
const WHEN_SKIPPED: TalentResult = Object.freeze({
  ok: false,
  error: 'Condition not met - execution skipped',
  blocking: true,
  skipped: true
})

const threw = (name: string, error: unknown): TalentResult => ({
  ok: false,
  error: `${name} threw: ${error instanceof Error ? error.message : String(error)}`
})

export const when = (predicate: (payload: any) => boolean): Op =>
  named(
    'when',
    (payload: any) => (predicate(payload) ? payload : skip('Condition not met - execution skipped')),
    {
      talent: (_action: IO, payload: any): TalentResult => {
        try {
          return predicate(payload) ? {ok: true, data: payload} : WHEN_SKIPPED
        } catch (error) {
          return threw('when', error)
        }
      }
    }
  )

/** Narrow the payload. Whatever the selector returns is passed on */
export const select = (selector: (payload: any) => any): Op => {
  const talent: TalentFunction = (_action, payload) => {
    try {
      return {ok: true, data: selector(payload)}
    } catch (error) {
      return threw('select', error)
    }
  }
  return named('select', (payload: any) => selector(payload), {talent})
}

/** Reshape the payload. Whatever the mapper returns is passed on */
export const map = (mapper: (payload: any) => any): Op => {
  const talent: TalentFunction = (_action, payload) => {
    try {
      return {ok: true, data: mapper(payload)}
    } catch (error) {
      return threw('map', error)
    }
  }
  return named('map', (payload: any) => mapper(payload), {talent})
}

/** Side effect only; the payload passes on unchanged */
export const tap = (effect: (payload: any) => void): Op => {
  const talent: TalentFunction = (_action, payload) => {
    try {
      effect(payload)
      return {ok: true, data: payload}
    } catch (error) {
      return threw('tap', error)
    }
  }
  return named(
    'tap',
    (payload: any) => {
      effect(payload)
      return payload
    },
    {talent}
  )
}

const shallowEqual = (a: any, b: any): boolean => {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  const keysA = Object.keys(a)
  if (keysA.length !== Object.keys(b).length) return false
  for (const key of keysA) {
    if (!Object.is(a[key], b[key])) return false
  }
  return true
}

export interface DistinctOptions {
  /** compare by value up to 8 levels (default true); false: one level */
  deep?: boolean
  /** your own comparison: return true when the two payloads are the same */
  equals?: (previous: any, next: any) => boolean
}

/**
 * Skip the call when the payload equals the last value this operator let
 * through on this channel. It remembers the value at its own position in
 * the pipe (context/operator-state.ts), so operators after it - a map()
 * that adds a timestamp - do not defeat it, and keepPayload: false is fine.
 */
export const distinct = (options: DistinctOptions = {}): Op => {
  const key = operatorState.newKey()
  const same = options.equals
    ? options.equals
    : options.deep === false
      ? shallowEqual
      : (a: any, b: any) => fastEquals(a, b)
  return named('distinct', (payload: any, channel: IO) => {
    const last = operatorState.get(channel.id, key)
    if (last && same(last.value, payload)) {
      return skip('No changes detected - execution skipped')
    }
    operatorState.set(channel.id, key, payload)
    return payload
  })
}
