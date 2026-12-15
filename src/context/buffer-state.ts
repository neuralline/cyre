// src/context/buffer-state.ts
// Ultra-fast buffer state for temporary storage

interface BufferEntry {
  payload: any
  // 'append' collects into its own array (pushed in place, O(1) per call)
  // instead of re-spreading the whole batch on every call
  items?: any[]
  // calls collected in the current window, whatever the strategy - buffer
  // maxSize closes the window early when this reaches it
  count: number
  timestamp: number
}

// Ultra-fast Map-based storage - no strategy complexity
const bufferStore = new Map<string, BufferEntry>()

export const bufferState = {
  // Default set - ultra-fast overwrite: the latest call wins
  set: (channelId: string, payload: any): void => {
    const count = (bufferStore.get(channelId)?.count ?? 0) + 1
    bufferStore.set(channelId, {payload, count, timestamp: Date.now()})
  },

  // strategy 'ignore': the FIRST call in a window wins, later calls in the
  // same window are counted but their payloads dropped
  keepFirst: (channelId: string, payload: any): void => {
    const existing = bufferStore.get(channelId)
    if (existing) {
      existing.count++
      existing.timestamp = Date.now()
      return
    }
    bufferStore.set(channelId, {payload, count: 1, timestamp: Date.now()})
  },

  // strategy 'append': every call's payload, in order. One call delivers
  // the bare payload; two or more deliver an array. A payload that is
  // itself an array stays one item - it used to be spread into the batch
  // (call(['a']) then call(['b']) delivered ['a', ['b']]).
  append: (channelId: string, payload: any): void => {
    const existing = bufferStore.get(channelId)
    if (existing?.items) {
      existing.items.push(payload)
      existing.count++
      existing.payload = existing.items
      existing.timestamp = Date.now()
      return
    }
    const items = [payload]
    bufferStore.set(channelId, {payload, items, count: 1, timestamp: Date.now()})
  },

  // calls collected in the current window (0 when none is open)
  count: (channelId: string): number => bufferStore.get(channelId)?.count ?? 0,

  // Ultra-fast get - direct payload access. Returns the stored PAYLOAD
  // itself, not the {payload, timestamp} entry - the return type used to
  // say BufferEntry, which was misleading (that's what caused a real bug
  // upstream: callers reaching for .payload on what get() already unwraps).
  // Use getTimestamp() below if you need the entry's write time - e.g. to
  // detect whether a new call landed since you last read it.
  get: (channelId: string): any => {
    return bufferStore.get(channelId)?.payload
  },

  // Timestamp of the current entry, if any. Lets a caller detect whether
  // the entry has been overwritten since it last read it, without having
  // to compare payload values (which may legitimately repeat).
  getTimestamp: (channelId: string): number | undefined => {
    return bufferStore.get(channelId)?.timestamp
  },

  // API aligned with cyre naming convention
  forget: (channelId: string): boolean => {
    return bufferStore.delete(channelId)
  },

  // Clear all buffers
  clear: (): void => {
    bufferStore.clear()
  },

  // Check if buffer exists
  has: (channelId: string): boolean => {
    return bufferStore.has(channelId)
  }
}
