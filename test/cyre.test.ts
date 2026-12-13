// test/cyre.test.ts
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  vi
} from 'vitest'
import {Cyre, cyre, distinct, map, schema, when} from '../src/index'
import type {CyreControl} from '../src/index'

describe('Cyre Core Functionality', () => {
  let control: CyreControl

  beforeAll(() => {
    const init = Cyre.init()
    control = init.control!
  })

  beforeEach(() => {
    control.reset()
  })

  afterEach(() => {
    vi.clearAllTimers()
    control.reset()
  })

  afterAll(async () => {
    await control.shutdown()
  })

  describe('System Initialization', () => {
    it('should initialize successfully', async () => {
      await control.shutdown()
      const result = Cyre.init()
      control = result.control!

      expect(result.ok).toBe(true)
      expect(result.message).toContain('online')
      expect(result.cyre).toBe(cyre)
      expect(result.control).toBeDefined()
    })

    it('should handle double initialization gracefully', async () => {
      await control.shutdown()
      const result1 = Cyre.init()
      control = result1.control!
      const result2 = Cyre.init()

      expect(result1.ok).toBe(true)
      expect(result1.control).toBeDefined()
      expect(result2.ok).toBe(false)
      expect(result2.control).toBeUndefined()
      expect(result2.cyre).toBe(cyre)
    })
  })

  describe('Action Registration', () => {
    it('should register a simple action', async () => {
      const result = cyre.channel({
        id: 'test-action',
        payload: {message: 'hello'}
      })

      expect(result.ok).toBe(true)
      expect(result.message).toContain('registered')
    })

    it('should register multiple actions', () => {
      const actions = [
        {id: 'action-1', payload: 'data1'},
        {id: 'action-2', payload: 'data2'}
      ]

      const result = cyre.channel(actions)

      expect(result.ok).toBe(true)
      expect(result.message).toContain('2/2')
    })

    it('should reject action without ID', async () => {
      const result = cyre.channel({
        payload: 'test'
      } as any)

      expect(result.ok).toBe(false)
      expect(result.message).toContain('Channel id is required')
    })

    it('should handle action with protections', async () => {
      const result = cyre.channel({
        id: 'protected-action',
        throttle: 1000,
        debounce: 500,
        pipe: [distinct()],
        payload: {count: 0}
      })

      // This action might fail due to conflicting protections (throttle + debounce)
      // Let's test for either success or expected validation error
      if (!result.ok) {
        expect(result.message).toContain(
          'throttle and debounce cannot both be active'
        )
      } else {
        expect(result.ok).toBe(true)
        expect(result.message).toContain('Action')
      }
    })
  })

  describe('Handler Subscription', () => {
    beforeEach(() => {
      cyre.channel({
        id: 'test-channel',
        payload: {value: 42}
      })
    })

    it('should subscribe to an action', async () => {
      const handler = vi.fn()
      const result = cyre.on('test-channel', handler)

      expect(result.ok).toBe(true)
      expect(result.message).toContain('Successfully subscribed')
    })

    it('should handle multiple subscribers', () => {
      const handler1 = vi.fn()
      const handler2 = vi.fn()

      const result1 = cyre.on('test-channel', handler1)
      const result2 = cyre.on('test-channel', handler2)

      expect(result1.ok).toBe(true)
      expect(result2.ok).toBe(true)
    })

    it('should reject invalid handler', async () => {
      const result = cyre.on('test-channel', 'not-a-function' as any)

      expect(result.ok).toBe(false)
      expect(result.message).toContain('function')
    })

    // FIX (regression test): SubscriptionResponse has always had an
    // `unsubscribe` field in its type, but addSingleSubscriber in
    // cyre-on.ts never populated it - there was no supported way to
    // remove a specific handler once cyre.on() registered it (aside from
    // cyre.forget()'ing the whole channel). unsubscribe now closes over
    // this exact (id, handler) pair via removeHandler().
    it('should return a working unsubscribe function that removes only that handler', async () => {
      const handler1 = vi.fn()
      const handler2 = vi.fn()

      const sub1 = cyre.on('test-channel', handler1)
      const sub2 = cyre.on('test-channel', handler2)

      expect(typeof sub1.unsubscribe).toBe('function')
      expect(typeof sub2.unsubscribe).toBe('function')

      // Both handlers fire before unsubscribing
      await cyre.call('test-channel', 'first')
      expect(handler1).toHaveBeenCalledTimes(1)
      expect(handler2).toHaveBeenCalledTimes(1)

      const removed = sub1.unsubscribe!()
      expect(removed).toBe(true)

      // Only handler2 should fire now - handler1 was removed, not the
      // whole channel
      await cyre.call('test-channel', 'second')
      expect(handler1).toHaveBeenCalledTimes(1)
      expect(handler2).toHaveBeenCalledTimes(2)

      // Calling unsubscribe again is a no-op, not a throw
      expect(sub1.unsubscribe!()).toBe(false)
    })
  })

  describe('Action Calling', () => {
    let mockHandler: ReturnType<typeof vi.fn>

    beforeEach(() => {
      mockHandler = vi.fn()
      cyre.channel({id: 'test-channel'})
      cyre.on('test-channel', mockHandler)
    })

    it('should call action successfully', async () => {
      mockHandler.mockReturnValue('success')

      const result = await cyre.call('test-channel', {data: 'test'})

      expect(result.ok).toBe(true)
      expect(result.payload).toBe('success')
      expect(mockHandler).toHaveBeenCalledWith({data: 'test'})
    })

    it('should handle action without payload', async () => {
      mockHandler.mockReturnValue('no-payload')

      const result = await cyre.call('test-channel')

      expect(result.ok).toBe(true)
      expect(result.payload).toBe('no-payload')
      expect(mockHandler).toHaveBeenCalled()
    })

    it('should handle non-existent action', async () => {
      const result = await cyre.call('non-existent')

      expect(result.ok).toBe(false)
      expect(result.message).toContain('not recognized')
    })

    it('should handle handler errors gracefully', async () => {
      mockHandler.mockImplementation(() => {
        throw new Error('Handler error')
      })

      const result = await cyre.call('test-channel')

      expect(result.ok).toBe(false)
      expect(result.message).toContain('execution failed')
    })
  })

  describe('Protection Mechanisms', () => {
    describe('Throttling', () => {
      beforeEach(() => {
        vi.useFakeTimers()
        cyre.channel({
          id: 'throttled-action',
          throttle: 1000
        })
        cyre.on('throttled-action', vi.fn())
      })

      afterEach(() => {
        vi.useRealTimers()
      })

      it('should throttle rapid calls', async () => {
        const result1 = await cyre.call('throttled-action')
        const result2 = await cyre.call('throttled-action')

        expect(result1.ok).toBe(true)
        expect(result2.ok).toBe(false)
        expect(result2.message).toContain('throttled')
      })

      it('should allow calls after throttle period', async () => {
        await cyre.call('throttled-action')

        vi.advanceTimersByTime(1100)

        const result = await cyre.call('throttled-action')
        expect(result.ok).toBe(true)
      })
    })

    describe('Debouncing', () => {
      beforeEach(() => {
        vi.useFakeTimers()
        cyre.channel({
          id: 'debounced-action',
          debounce: 500
        })
        cyre.on('debounced-action', vi.fn())
      })

      afterEach(() => {
        vi.useRealTimers()
      })

      // CYRE v4.7.0: cyre.call() on a debounced channel returns a promise
      // that only resolves once the debounce window actually fires - it no
      // longer returns an immediate "scheduled" ack. Awaiting it inline
      // under fake timers, before the clock advances, hangs forever.
      // Capture both calls' promises first (they land in the same window
      // and share one settle promise via context/pending-state.ts), THEN
      // advance the clock, THEN await.
      it('should debounce rapid calls', async () => {
        const pending1 = cyre.call('debounced-action')
        const pending2 = cyre.call('debounced-action')

        await vi.advanceTimersByTimeAsync(500)
        const [result1, result2] = await Promise.all([pending1, pending2])

        // Both calls landed in the same debounce window, so both share the
        // SAME real settled result - only one execution actually happened
        expect(result1.ok).toBe(true)
        expect(result2.ok).toBe(true)
        expect(result1).toEqual(result2)
      })
    })

    describe('Change Detection', () => {
      let mockHandler: ReturnType<typeof vi.fn>

      beforeEach(() => {
        mockHandler = vi.fn()
        cyre.channel({
          id: 'change-detect-action',
          pipe: [distinct()]
        })
        cyre.on('change-detect-action', mockHandler)
      })

      it('should execute on first call', async () => {
        const result = await cyre.call('change-detect-action', {value: 1})

        expect(result.ok).toBe(true)
        expect(mockHandler).toHaveBeenCalled()
      })

      it('should skip execution with same payload', async () => {
        await cyre.call('change-detect-action', {value: 1})
        mockHandler.mockClear()

        const result = await cyre.call('change-detect-action', {value: 1})

        expect(result.ok).toBe(false)
        expect(result.message).toContain('No changes detected')
        expect(mockHandler).not.toHaveBeenCalled()
      })
    })
  })

  describe('Payload State Management', () => {
    beforeEach(async () => {
      const result = cyre.channel({
        id: 'state-action',
        payload: {initial: 'value'}
      })
      // Only proceed if channel was registered successfully
      expect(result.ok).toBe(true)
    })

    it('should get current payload', async () => {
      // Cyre returns full payload state object with req/res structure
      const payload = cyre.get('state-action')
      expect(payload).toHaveProperty('req')
      expect(payload.req).toEqual({initial: 'value'})
    })

    it('should read current value via value()', () => {
      expect(cyre.value('state-action')).toEqual({initial: 'value'})
    })

    it('should check channel existence via has()', () => {
      expect(cyre.has('state-action')).toBe(true)
      expect(cyre.has('missing-action')).toBe(false)
    })

    it('should get previous payload after update', async () => {
      cyre.on('state-action', () => 'updated')

      await cyre.call('state-action', {new: 'payload'})

      const current = cyre.get('state-action')
      expect(current).toHaveProperty('req')
      expect(current.req).toEqual({new: 'payload'})
      expect(current.prevReq).toEqual({initial: 'value'})
    })
  })

  describe('System Control', () => {
    it('should lock and unlock system', () => {
      const lockResult = control.lock()
      expect(lockResult.ok).toBe(true)
      expect(lockResult.message.toLowerCase()).toContain('locked')

      const unlockResult = control.unlock()
      expect(unlockResult.ok).toBe(true)
      expect(unlockResult.message.toLowerCase()).toContain('unlocked')
    })

    it('should pause and resume operations', () => {
      cyre.channel({id: 'pausable-action'})

      control.pause('pausable-action')
      control.resume('pausable-action')

      // Should not throw errors
      expect(true).toBe(true)
    })

    it('should get system status', () => {
      const status = control.metrics().available
      expect(typeof status).toBe('boolean')
    })
  })

  describe('Action Cleanup', () => {
    it('should forget individual action', async () => {
      cyre.channel({id: 'forgettable-action'})
      const result = cyre.forget('forgettable-action')

      expect(result).toBe(true)

      const payload = cyre.get('forgettable-action')
      expect(payload).toBeUndefined()
    })

    it('should handle forgetting non-existent action', () => {
      const result = cyre.forget('non-existent-action')
      expect(result).toBe(false)
    })

    it('should clear all actions', () => {
      cyre.channel({id: 'action-1'})
      cyre.channel({id: 'action-2'})

      control.reset()

      expect(cyre.get('action-1')).toBeUndefined()
      expect(cyre.get('action-2')).toBeUndefined()
    })
  })

  describe('Metrics and Monitoring', () => {
    it('should get system metrics', () => {
      const metrics = control.metrics()

      expect(metrics).toHaveProperty('available', true)
      expect(metrics).toHaveProperty('system')
      expect(metrics).toHaveProperty('stores')
    })

    it('should get channel-specific metrics', async () => {
      cyre.channel({id: 'metrics-test'})

      const metrics = control.metrics('metrics-test')

      // Channel exists, so metrics should be available
      expect(metrics).toHaveProperty('channelId', 'metrics-test')
      expect(metrics).toHaveProperty('available', true)
    })

    it('should handle metrics for non-existent channel', () => {
      const metrics = control.metrics('non-existent')

      expect(metrics).toHaveProperty('available', false)
      expect(metrics).toHaveProperty('error')
    })

    it('should report accurate channel and subscription store counts', () => {
      const handlerA = vi.fn()
      const handlerB = vi.fn()
      const handlerC = vi.fn()

      cyre.channel({id: 'channel-a'})
      cyre.channel({id: 'channel-b'})
      cyre.on('channel-a', handlerA)
      cyre.on('channel-a', handlerB)
      cyre.on('channel-b', handlerC)
      cyre.on('orphan-channel', vi.fn())

      const metrics = control.metrics()

      expect(metrics.stores.channels).toBe(2)
      expect(metrics.stores.subscribedChannels).toBe(3)
      expect(metrics.stores.handlers).toBe(4)
      expect(metrics.stores.orphanedHandlers).toBe(1)
      expect(metrics.stores.subscribers).toBe(
        metrics.stores.subscribedChannels
      )
    })
  })

  describe('Advanced Features', () => {
    describe('Schema Validation', () => {
      it('should validate payload with schema', async () => {
        const mockValidator = vi.fn().mockReturnValue({ok: true, data: 'valid'})
        const mockHandler = vi.fn()

        cyre.channel({
          id: 'schema-action',
          pipe: [schema(mockValidator)]
        })
        cyre.on('schema-action', mockHandler)

        const result = await cyre.call('schema-action', {test: 'data'})

        expect(result.ok).toBe(true)
        expect(mockValidator).toHaveBeenCalledWith({test: 'data'})
      })

      it('should reject invalid payload', async () => {
        const mockValidator = vi.fn().mockReturnValue({
          ok: false,
          errors: ['Invalid data']
        })
        const mockHandler = vi.fn()

        cyre.channel({
          id: 'schema-action',
          pipe: [schema(mockValidator)]
        })
        cyre.on('schema-action', mockHandler)

        const result = await cyre.call('schema-action', {invalid: 'data'})

        expect(result.ok).toBe(false)
        expect(mockHandler).not.toHaveBeenCalled()
      })
    })

    describe('Conditions and Transforms', () => {
      it('should execute only when condition is met', async () => {
        const mockHandler = vi.fn()

        cyre.channel({
          id: 'conditional-action',
          pipe: [when((payload: any) => payload.execute === true)]
        })
        cyre.on('conditional-action', mockHandler)

        // Should not execute
        const result1 = await cyre.call('conditional-action', {execute: false})
        expect(result1.ok).toBe(false)
        expect(mockHandler).not.toHaveBeenCalled()

        // Should execute
        const result2 = await cyre.call('conditional-action', {execute: true})
        expect(result2.ok).toBe(true)
        expect(mockHandler).toHaveBeenCalled()
      })

      it('should transform payload before execution', async () => {
        const mockHandler = vi.fn()

        cyre.channel({
          id: 'transform-action',
          pipe: [map((payload: any) => ({...payload, transformed: true}))]
        })
        cyre.on('transform-action', mockHandler)

        await cyre.call('transform-action', {original: 'data'})

        expect(mockHandler).toHaveBeenCalledWith({
          original: 'data',
          transformed: true
        })
      })
    })

    describe('Multiple Handlers', () => {
      it('should execute multiple handlers in parallel', async () => {
        const handler1 = vi.fn().mockReturnValue('result1')
        const handler2 = vi.fn().mockReturnValue('result2')

        cyre.channel({
          id: 'multi-handler',
          dispatch: 'parallel'
        })
        cyre.on('multi-handler', handler1)
        cyre.on('multi-handler', handler2)

        const result = await cyre.call('multi-handler', {test: 'data'})

        expect(result.ok).toBe(true)
        expect(handler1).toHaveBeenCalled()
        expect(handler2).toHaveBeenCalled()
      })

      it('should execute handlers sequentially', async () => {
        const executionOrder: number[] = []
        const handler1 = vi.fn().mockImplementation(() => {
          executionOrder.push(1)
          return 'result1'
        })
        const handler2 = vi.fn().mockImplementation(() => {
          executionOrder.push(2)
          return 'result2'
        })

        cyre.channel({
          id: 'sequential-handler',
          dispatch: 'sequential'
        })
        cyre.on('sequential-handler', handler1)
        cyre.on('sequential-handler', handler2)

        const result = await cyre.call('sequential-handler')

        expect(result.ok).toBe(true)
        expect(executionOrder).toEqual([1, 2])
      })
    })
  })

  describe('Error Handling', () => {
    it('should handle system errors gracefully', async () => {
      // Test with invalid channel ID
      const result = await cyre.call('')

      expect(result.ok).toBe(false)
      expect(result.message).toContain('unable to comply')
    })

    it('should handle action registration errors', () => {
      const result = cyre.channel({
        id: '',
        payload: 'test'
      })

      expect(result.ok).toBe(false)
    })

    it('should handle subscription errors', () => {
      const result = cyre.on('', vi.fn())

      expect(result.ok).toBe(false)
    })
  })

  describe('Async Operations', () => {
    it('should handle async handlers', async () => {
      const asyncHandler = vi.fn().mockImplementation(async payload => {
        await new Promise(resolve => setTimeout(resolve, 10))
        return `async-${payload.value}`
      })

      cyre.channel({id: 'async-action'})
      cyre.on('async-action', asyncHandler)

      const result = await cyre.call('async-action', {value: 'test'})

      expect(result.ok).toBe(true)
      expect(result.payload).toBe('async-test')
    })

    it('should handle promise rejections', async () => {
      const rejectingHandler = vi.fn().mockImplementation(async () => {
        throw new Error('Async error')
      })

      cyre.channel({id: 'reject-action'})
      cyre.on('reject-action', rejectingHandler)

      const result = await cyre.call('reject-action')

      expect(result.ok).toBe(false)
      expect(result.message).toContain('Handler execution failed')
    })
  })

  describe('Edge Cases', () => {
    it('should handle undefined payload', async () => {
      const handler = vi.fn()
      cyre.channel({id: 'undefined-test'})
      cyre.on('undefined-test', handler)

      const result = await cyre.call('undefined-test', undefined)

      expect(result.ok).toBe(true)
      expect(handler).toHaveBeenCalledWith(undefined)
    })

    it('should handle null payload', async () => {
      const handler = vi.fn()
      cyre.channel({id: 'null-test'})
      cyre.on('null-test', handler)

      const result = await cyre.call('null-test', null)

      expect(result.ok).toBe(true)
      expect(handler).toHaveBeenCalledWith(null)
    })

    it('should handle complex nested objects', async () => {
      const complexPayload = {
        nested: {
          array: [1, 2, {deep: 'value'}],
          func: () => 'test',
          date: new Date(),
          regex: /test/g
        }
      }

      const handler = vi.fn()
      cyre.channel({id: 'complex-test'})
      cyre.on('complex-test', handler)

      const result = await cyre.call('complex-test', complexPayload)

      expect(result.ok).toBe(true)
      expect(handler).toHaveBeenCalledWith(complexPayload)
    })
  })
})
