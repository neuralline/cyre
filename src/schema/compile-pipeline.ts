// Enhanced compile-pipeline.ts with function reference pre-compilation

import type {IO, ChannelOperator} from '../types/core'
import {dataDefinitions} from './data-definitions'
import {
  talentOperators,
  STOP,
  isStop,
  type TalentFunction,
  type TalentResult
} from './talent-definitions' // Import the Map and type

const V4_TALENT_FIELDS = [
  'schema',
  'required',
  'condition',
  'selector',
  'transform',
  'detectChanges'
] as const

/**
 * Wrap one pipe operator as a TalentFunction. Done once per channel at
 * registration; the call path only runs the returned closure.
 */
const compileOperator = (op: any, index: number): TalentFunction => {
  // built-in operators carry their own compiled form
  if (typeof op.talent === 'function') return op.talent
  const label = op.opName ? `${op.opName} (pipe[${index}])` : `pipe[${index}]`
  return (action, payload): TalentResult => {
    try {
      const next = op(payload, action)
      if (isStop(next)) {
        return next[STOP] === 'skip'
          ? {ok: false, error: next.reason, blocking: true, skipped: true}
          : {ok: false, error: next.reason}
      }
      return {ok: true, data: next}
    } catch (error) {
      return {
        ok: false,
        error: `${label} threw: ${error instanceof Error ? error.message : String(error)}`
      }
    }
  }
}

export const compileAction = (
  action: Partial<IO>
): {
  compiledAction: IO
  errors: string[]
  warnings: string[]
  block: boolean
} => {
  const errors: string[] = []
  const warnings: string[] = []
  const compiledAction: Partial<IO> = {...action}
  const processingPipeline: ChannelOperator[] = []

  // Track talent categories with single-pass detection
  let hasProtections = false
  let hasScheduling = false
  let hasProcessing = false
  let isBlocked = false

  // Smart field processing - preserve user order, validate efficiently
  for (const [key, value] of Object.entries(action)) {
    const definition = dataDefinitions[key as keyof typeof dataDefinitions]

    if (!definition) {
      warnings.push(`Unknown field: ${key}`)
      compiledAction[key as keyof IO] = value
      continue
    }

    const result = definition(value)

    if (!result.ok) {
      if (result.blocking) {
        return {
          compiledAction: {
            ...action,
            _isBlocked: true,
            _blockReason: result.error!,
            _pipeline: undefined // No pipeline for blocked actions
          } as IO,
          errors: [result.error!],
          warnings,
          block: true
        }
      }
      errors.push(result.error || 'Validation failed')
      continue
    }

    compiledAction[key as keyof IO] = result.data

    // Smart categorization - single check per field
    if (result.operator) {
      switch (result.operator) {
        case 'schema':
        case 'condition':
        case 'selector':
        case 'transform':
        case 'detectChanges':
        case 'required':
          processingPipeline.push(result.operator)
          hasProcessing = true
          break

        case 'block':
        case 'throttle':
        case 'debounce':
        case 'buffer':
          hasProtections = true
          break

        case 'schedule':
          hasScheduling = true
          break
      }
    }

    if (['interval', 'delay', 'repeat'].includes(key)) {
      hasScheduling = true
    }
  }

  // Phase 2: Cross-validation rules
  const crossValidation = validateCrossRules(compiledAction)
  errors.push(...crossValidation.errors)
  warnings.push(...crossValidation.warnings)

  if (crossValidation.errors.length > 0) {
    isBlocked = true
  }

  // RUST-STYLE OPTIMIZATION: Pre-compile function references into _pipeline
  let compiledPipeline: TalentFunction[] | undefined

  // v5 pipe: an explicit, ordered operator list. It replaces the talent
  // fields - mixing the two would make the order ambiguous again.
  if (Array.isArray(compiledAction.pipe) && compiledAction.pipe.length > 0) {
    const mixed = V4_TALENT_FIELDS.filter(field => (action as any)[field] !== undefined)
    if (mixed.length > 0) {
      errors.push(
        `pipe cannot be combined with ${mixed.join(', ')} - move them into pipe (schema(s), required(), when(fn), select(fn), map(fn), distinct())`
      )
    }
    compiledPipeline = compiledAction.pipe.map(compileOperator)
    hasProcessing = true
  } else if (processingPipeline.length > 0) {
    // Pre-compile function references for maximum hot path performance
    compiledPipeline = processingPipeline.map(talentName => {
      const talentFn = talentOperators.get(talentName)
      if (!talentFn) {
        errors.push(`Unknown talent operator: ${talentName}`)
        return () => ({ok: false, error: 'Unknown talent'})
      }
      return talentFn
    })
  }

  // v5 extras: retry/concurrency wrap the execution, so they leave the
  // fast path. timeout is the v5 name of dispatchTimeout.
  const hasExtras = Boolean(
    compiledAction.retry || compiledAction.concurrency || compiledAction.share
  )
  if (compiledAction.timeout !== undefined && compiledAction.dispatchTimeout === undefined) {
    compiledAction.dispatchTimeout = compiledAction.timeout
  }

  const hasFastPath = !hasProtections && !hasProcessing && !hasScheduling && !hasExtras

  // keepPayload/history resolved once here, not read as action.keepPayload
  // on every dispatch - default true (unset or anything but literal
  // false), matching every other boolean talent's "absent means off/
  // default" convention (see detectChanges's own compile-time note).
  // history is meaningless once keepPayload is off - nothing is kept to
  // have a history of - so it resolves to 0 in that case regardless of
  // what the caller passed.
  const keepPayload = compiledAction.keepPayload !== false
  const historyLimit = keepPayload ? compiledAction.history ?? 1 : 0

  // Efficient final assembly
  Object.assign(compiledAction, {
    _hasFastPath: hasFastPath,
    _hasProtections: hasProtections,
    _hasProcessing: hasProcessing,
    _hasScheduling: hasScheduling,
    _keepPayload: keepPayload,
    _history: historyLimit,
    _isState: compiledAction.state === true,
    _hasExtras: hasExtras,
    _pipeline: compiledPipeline // Now contains function references, not strings
  })

  return {
    compiledAction: compiledAction as IO,
    errors,
    warnings,
    block: isBlocked
  }
}

// Enhanced executePipeline with function reference optimization
export const executePipeline = (action: IO, payload: any): TalentResult => {
  // Ultra-fast path: No processing needed
  if (!action._pipeline?.length) {
    return {ok: true, data: payload}
  }

  const functions = action._pipeline // Now contains function references
  const functionCount = functions.length

  // Specialized fast paths for common cases
  if (functionCount === 1) {
    // Single talent - direct call
    return functions[0](action, payload)
  }

  if (functionCount === 2) {
    // Dual talent - unrolled loop. A talent's output is passed on as it
    // is, including undefined: a selector/transform that returns undefined
    // used to be read as "no change" and the ORIGINAL payload went through
    // instead - the handler got the whole object it was supposed to have
    // been narrowed away from.
    const result1 = functions[0](action, payload)
    if (!result1.ok) return result1
    return functions[1](action, result1.data)
  }

  // General case - optimized loop with function references
  let currentData = payload

  for (let i = 0; i < functionCount; i++) {
    const result = functions[i](action, currentData)

    if (!result.ok) {
      return {
        ok: false,
        error: result.error || `Talent failed at position ${i}`,
        blocking: result.blocking,
        skipped: result.skipped
      }
    }

    currentData = result.data
  }

  return {ok: true, data: currentData}
}

// Cross-validation remains the same
const validateCrossRules = (
  action: Partial<IO>
): {
  errors: string[]
  warnings: string[]
} => {
  const errors: string[] = []
  const warnings: string[] = []

  if (action.interval !== undefined && action.repeat === undefined) {
    errors.push(
      'interval requires repeat to be specified (add repeat: true for infinite)'
    )
  }

  if (action.maxWait !== undefined && action.debounce === undefined) {
    errors.push('maxWait requires debounce to be specified')
  }

  if (
    action.throttle &&
    action.debounce &&
    action.throttle > 0 &&
    action.debounce > 0
  ) {
    errors.push(
      'throttle and debounce cannot both be active (choose one based on use case)'
    )
  }

  // buffer is collected by its own branch in call(), which is only reached
  // when neither throttle nor debounce is set - combined with either one
  // it registered fine and then never buffered anything
  const hasBuffer =
    action.buffer !== undefined &&
    (typeof action.buffer === 'number'
      ? action.buffer > 0
      : (action.buffer as any)?.window > 0)

  if (hasBuffer && action.throttle && action.throttle > 0) {
    errors.push(
      'buffer and throttle cannot both be active (the throttle gate runs first and buffer would never collect)'
    )
  }

  if (hasBuffer && action.debounce && action.debounce > 0) {
    errors.push(
      'buffer and debounce cannot both be active (debounce runs first and buffer would never collect)'
    )
  }

  if (action.share && ((action.debounce ?? 0) > 0 || hasBuffer)) {
    errors.push(
      'share cannot be combined with debounce or buffer (every caller in their window already gets the one result)'
    )
  }

  if (action.maxWait && action.debounce && action.maxWait <= action.debounce) {
    errors.push(
      'maxWait must be greater than debounce (set maxWait to at least 2x debounce)'
    )
  }

  if (action.throttle && action.throttle < 16) {
    warnings.push('throttle below 16ms may cause performance issues')
  }

  if (action.debounce && action.debounce < 100) {
    warnings.push(
      'very short debounce may be ineffective - consider 100ms or higher'
    )
  }

  if (action.interval && action.interval < 1000) {
    warnings.push(
      'frequent intervals may impact performance - monitor system load'
    )
  }

  if (action.schema && !action.required) {
    warnings.push(
      'schema validation without required may allow undefined payloads'
    )
  }

  if (action.condition && action.selector) {
    warnings.push(
      'using both condition and selector - ensure selector runs before condition'
    )
  }

  if (action.transform && !action.detectChanges) {
    warnings.push(
      'transform without detectChanges may cause unnecessary executions'
    )
  }

  if (action.keepPayload === false && action.detectChanges) {
    errors.push(
      'keepPayload: false cannot be combined with detectChanges - detectChanges compares the incoming payload against the previous one stored in payload-state, and keepPayload: false turns that storage off. Drop detectChanges, or leave keepPayload on for this channel.'
    )
  }

  if (action.state === true && action.keepPayload === false) {
    errors.push(
      'state: true cannot be combined with keepPayload: false - a state channel exists to hold its value, and keepPayload: false turns that storage off'
    )
  }

  if (
    action.keepPayload === false &&
    action.history !== undefined &&
    action.history > 0
  ) {
    warnings.push(
      'history is ignored when keepPayload is false - there is nothing stored to keep a history of'
    )
  }

  if (action.history !== undefined && action.history > 20) {
    warnings.push(
      `history: ${action.history} keeps that many previous payloads in memory for this channel - confirm that is intended, especially for large payloads`
    )
  }

  return {errors, warnings}
}
