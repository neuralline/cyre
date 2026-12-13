// src/context/operator-state.ts
// Per-channel memory for pipe operators that need it (distinct)

/*

      C.Y.R.E - O.P.E.R.A.T.O.R - S.T.A.T.E

      distinct() remembers the last value it let through AT ITS OWN
      POSITION in the pipe - not the channel's stored request, which is
      the payload after the whole pipe. So `pipe: [distinct(), map(stamp)]`
      dedupes even though map() changes every payload, and distinct()
      works on keepPayload: false channels.

      memory[channelId][operatorKey] = last value seen
      Cleared per channel by forget() and control.clear(), and fully by
      reset()/clear().

*/

interface OperatorMemory {
  nextKey: number
  memory: Record<string, Record<string, {value: unknown}>>
}

const state: OperatorMemory = {nextKey: 0, memory: {}}

export const operatorState = Object.freeze({
  /** a key for one operator instance (one distinct() call) */
  newKey: (): string => `op${++state.nextKey}`,

  get: (channelId: string, key: string): {value: unknown} | undefined =>
    state.memory[channelId]?.[key],

  set: (channelId: string, key: string, value: unknown): void => {
    const slots = state.memory[channelId] || (state.memory[channelId] = {})
    slots[key] = {value}
  },

  forgetChannel: (channelId: string): void => {
    delete state.memory[channelId]
  },

  clear: (): void => {
    state.memory = {}
  }
})

export default operatorState
