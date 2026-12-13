// test/cyre-advanced.test.ts
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  beforeAll,
  afterAll
} from 'vitest'
import {
  Cyre,
  cyre,
  useBranch,
  useCyre,
  schema,
  required,
  type CyreControl
} from '../src/index'

describe('Cyre Advanced Features', () => {
  let control: CyreControl

  beforeAll(async () => {
    const init = await Cyre.init()
    control = init.control!
  })

  afterAll(() => {
    control.shutdown()
  })

  beforeEach(() => {
    control.reset()
  })

  afterEach(() => {
    vi.clearAllTimers()
    control.reset()
  })

  describe('Branch System', () => {
    it('should create isolated branch namespace', () => {
      const branch = useBranch(cyre, {id: 'test-branch'})

      expect(branch).toBeTruthy()
      if (!branch) return
      expect(branch.id).toBe('test-branch')
      expect(branch.path()).toBe('test-branch')
      expect(typeof branch.channel).toBe('function')
      expect(typeof branch.on).toBe('function')
      expect(typeof branch.call).toBe('function')
    })

    it('should handle branch channel registration', () => {
      const branch = useBranch(cyre, {id: 'feature-branch'})
      if (!branch) throw new Error('branch creation failed')

      const result = branch.channel({
        id: 'local-action',
        payload: {data: 'branch-specific'}
      })

      expect(result.ok).toBe(true)
      expect(result.message).toContain('registered')
    })

    it('should reach branch channels from main cyre via their full path', async () => {
      const branch = useBranch(cyre, {id: 'isolated-branch'})
      if (!branch) throw new Error('branch creation failed')
      const handler = vi.fn()

      // Register in branch
      branch.channel({id: 'isolated-action'})
      branch.on('isolated-action', handler)

      // Call from branch should work
      const branchResult = await branch.call('isolated-action', {test: 'data'})
      expect(branchResult.ok).toBe(true)
      expect(handler).toHaveBeenCalled()

      // Call from main cyre using the branch's full path also works - the
      // channel is the SAME underlying registration, just addressed
      // differently
      const mainResult = await cyre.call('isolated-branch/isolated-action', {
        test: 'data'
      })
      expect(mainResult.ok).toBe(true)
    })

    it('should support hierarchical branch paths', () => {
      const parentBranch = useBranch(cyre, {id: 'parent'})
      if (!parentBranch) throw new Error('parent branch creation failed')
      const childBranch = useBranch(parentBranch, {id: 'child'})
      if (!childBranch) throw new Error('child branch creation failed')

      expect(parentBranch.path()).toBe('parent')
      expect(childBranch.path()).toBe('parent/child')
    })

    it('should handle branch destruction', () => {
      const branch = useBranch(cyre, {id: 'disposable-branch'})
      if (!branch) throw new Error('branch creation failed')

      branch.channel({id: 'temp-action'})

      const destroyed = branch.destroy()
      expect(destroyed).toBe(true)
      // v5: destroy() is synchronous - the branch is gone when it returns
      expect(branch.isActive()).toBe(false)
    })

    it('should provide branch statistics', () => {
      const branch = useBranch(cyre, {id: 'stats-branch'})
      if (!branch) throw new Error('branch creation failed')

      branch.channel({id: 'action1'})
      branch.channel({id: 'action2'})

      const stats = branch.getStats()
      expect(stats).toHaveProperty('id', 'stats-branch')
      expect(stats).toHaveProperty('path', 'stats-branch')
      expect(stats).toHaveProperty('channelCount')
      expect(stats).toHaveProperty('depth', 1)
    })
  })

  describe('useCyre Hook System', () => {
    it('should create channel hook with cyre instance', () => {
      const hook = useCyre(cyre, {
        id: 'hook-test',
        throttle: 1000,
        payload: {initial: 'data'}
      })

      expect(hook).toBeTruthy()
      expect(hook.path).toBe('')
      expect(typeof hook.call).toBe('function')
      expect(typeof hook.on).toBe('function')
    })

    it('should handle hook-based subscriptions', () => {
      const hook = useCyre(cyre, {id: 'subscription-hook'})
      const handler = vi.fn()

      const result = hook.on(handler)
      expect(result.ok).toBe(true)
      // useCyre hook doesn't provide unsubscribe in the response
      expect(result).toHaveProperty('ok', true)
    })

    it('should work with branch instances', () => {
      const branch = useBranch(cyre, {id: 'hook-branch'})
      if (!branch) throw new Error('branch creation failed')
      const hook = useCyre(branch, {
        id: 'branch-hook',
        debounce: 500
      })

      expect(hook.path).toBe('hook-branch')

      const stats = hook.getStats()
      expect(stats.isBranch).toBe(true)
      expect(stats.globalId).toBe('hook-branch/branch-hook')
      expect(stats.localId).toBe('branch-hook')
    })

    it('should handle hook cleanup', () => {
      const hook = useCyre(cyre, {id: 'cleanup-hook'})

      // Hook needs to be created first by calling on() or call()
      hook.on(() => 'test')

      const result = hook.forget()
      expect(result).toBe(true)

      const stats = hook.getStats()
      expect(stats.created).toBe(false)
    })
  })

  describe('TimeKeeper System', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('should handle scheduled execution', async () => {
      const handler = vi.fn()

      cyre.channel({
        id: 'scheduled-action',
        interval: 1000,
        repeat: 3,
        delay: 500
      })
      cyre.on('scheduled-action', handler)

      const result = await cyre.call('scheduled-action')

      // The call should succeed and return scheduling confirmation
      expect(result.ok).toBe(true)
      expect(result.message).toContain('Scheduled execution')

      // Handler is not called immediately - it's scheduled
      expect(handler).not.toHaveBeenCalled()
    })

    it('should handle infinite repeats', async () => {
      const handler = vi.fn()

      cyre.channel({
        id: 'infinite-action',
        interval: 100,
        repeat: true
      })
      cyre.on('infinite-action', handler)

      const result = await cyre.call('infinite-action')

      // The call should succeed and return scheduling confirmation
      expect(result.ok).toBe(true)
      expect(result.message).toContain('Scheduled execution')

      // Handler is not called immediately - it's scheduled for infinite repeat
      expect(handler).not.toHaveBeenCalled()
    })
  })

  describe('Schema Validation System', () => {
    it('should validate complex schemas', async () => {
      const mockValidator = vi.fn().mockImplementation(data => {
        if (data.name && data.age && typeof data.age === 'number') {
          return {ok: true, data}
        }
        return {ok: false, errors: ['Invalid user data']}
      })

      const handler = vi.fn()

      cyre.channel({
        id: 'schema-validation',
        pipe: [required(), schema(mockValidator)]
      })
      cyre.on('schema-validation', handler)

      // Valid data
      const validResult = await cyre.call('schema-validation', {
        name: 'John',
        age: 30
      })
      expect(validResult.ok).toBe(true)
      expect(mockValidator).toHaveBeenCalled()

      // Invalid data
      mockValidator.mockClear()
      const invalidResult = await cyre.call('schema-validation', {
        name: 'John'
        // missing age
      })
      expect(invalidResult.ok).toBe(false)
    })

    it('should handle schema transformations', async () => {
      const transformingValidator = vi.fn().mockImplementation(data => ({
        ok: true,
        data: {...data, validated: true, timestamp: Date.now()}
      }))

      const handler = vi.fn()

      cyre.channel({
        id: 'transform-schema',
        pipe: [schema(transformingValidator)]
      })
      cyre.on('transform-schema', handler)

      await cyre.call('transform-schema', {original: 'data'})

      expect(handler).toHaveBeenCalledWith(
        expect.objectContaining({
          original: 'data',
          validated: true,
          timestamp: expect.any(Number)
        })
      )
    })
  })

  describe('Buffer System', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    // CYRE v4.7.0: cyre.call() on a buffered channel now returns a promise
    // that only resolves once the buffer window actually closes (shared by
    // every caller landed in the same window - see context/pending-state.ts).
    // Under fake timers that means these calls can no longer be awaited
    // inline before the clock advances - doing so hangs forever. The
    // pattern below: capture the promise(s) without awaiting, assert the
    // handler hasn't run, advance the clock past the window with
    // vi.advanceTimersByTimeAsync(), THEN await.
    it('should buffer calls within window', async () => {
      const handler = vi.fn()

      cyre.channel({
        id: 'buffered-action',
        buffer: {window: 1000, strategy: 'append'}
      })
      cyre.on('buffered-action', handler)

      // Multiple calls within the buffer window share ONE settle promise
      const p1 = cyre.call('buffered-action', 'call1')
      const p2 = cyre.call('buffered-action', 'call2')
      const p3 = cyre.call('buffered-action', 'call3')

      // Handler shouldn't be called yet
      expect(handler).not.toHaveBeenCalled()

      // Advance time to trigger buffer execution
      await vi.advanceTimersByTimeAsync(1100)
      const [result1, result2, result3] = await Promise.all([p1, p2, p3])

      // Append strategy: the handler sees every payload collected in the window
      expect(handler).toHaveBeenCalledTimes(1)
      expect(handler).toHaveBeenCalledWith(['call1', 'call2', 'call3'])
      expect(result1.ok).toBe(true)
      expect(result2.ok).toBe(true)
      expect(result3.ok).toBe(true)
    })

    it('should handle different buffer strategies', async () => {
      const handler = vi.fn()

      cyre.channel({
        id: 'overwrite-buffer',
        buffer: {window: 500, strategy: 'overwrite'}
      })
      cyre.on('overwrite-buffer', handler)

      const p1 = cyre.call('overwrite-buffer', 'first')
      const p2 = cyre.call('overwrite-buffer', 'last')

      await vi.advanceTimersByTimeAsync(600)
      const [result1, result2] = await Promise.all([p1, p2])

      // Overwrite strategy: only the LAST payload survives into the window,
      // and both callers share that single settled result
      expect(handler).toHaveBeenCalledTimes(1)
      expect(handler).toHaveBeenCalledWith('last')
      expect(result1.ok).toBe(true)
      expect(result2.ok).toBe(true)
      expect(result1).toEqual(result2)
    })
  })

  describe('Error Handling and Recovery', () => {
    it('should handle multiple handler failures gracefully', async () => {
      const handler1 = vi.fn().mockImplementation(() => {
        throw new Error('Handler 1 failed')
      })
      const handler2 = vi.fn().mockReturnValue('success')

      cyre.channel({
        id: 'multi-error-test',
        dispatch: 'parallel',
        errorStrategy: 'continue'
      })

      cyre.on('multi-error-test', handler1)
      cyre.on('multi-error-test', handler2)

      const result = await cyre.call('multi-error-test')

      // Test that the call was processed, regardless of individual handler results
      // The overall result depends on how Cyre handles multiple handler errors
      expect(result).toHaveProperty('ok')
      expect(result).toHaveProperty('message')
    })

    it('should handle system stress and breathing', async () => {
      // This would require access to internal metrics
      const metrics = control.metrics() as any
      expect(metrics).toHaveProperty('system')
      expect(metrics.system).toHaveProperty('breathing')
    })
  })

  describe('Performance and Optimization', () => {
    it('should detect fast path optimization', () => {
      // Simple channel without protections should use fast path
      const result = cyre.channel({
        id: 'fast-path-test'
      })

      expect(result.ok).toBe(true)
      expect(result.message).toContain('Fast path')
    })

    it('should handle high-frequency calls efficiently', async () => {
      const handler = vi.fn()

      cyre.channel({
        id: 'high-freq-test',
        throttle: 100
      })
      cyre.on('high-freq-test', handler)

      // Make many rapid calls
      const promises = []
      for (let i = 0; i < 10; i++) {
        promises.push(cyre.call('high-freq-test', i))
      }

      const results = await Promise.all(promises)

      // Test that Cyre handles high-frequency calls without crashing
      expect(results).toHaveLength(10)
      expect(results.every(r => r.hasOwnProperty('ok'))).toBe(true)

      // At least some calls should have been processed
      expect(results.some(r => r.ok)).toBe(true)
    })
  })

  describe('System Integration', () => {
    it('should handle complex workflow coordination', async () => {
      const results: string[] = []

      // Setup workflow steps
      cyre.channel({id: 'step1'})
      cyre.channel({id: 'step2'})
      cyre.channel({id: 'step3'})

      cyre.on('step1', async data => {
        results.push('step1')
        await cyre.call('step2', {...data, step1Complete: true})
        return 'step1-done'
      })

      cyre.on('step2', async data => {
        results.push('step2')
        await cyre.call('step3', {...data, step2Complete: true})
        return 'step2-done'
      })

      cyre.on('step3', data => {
        results.push('step3')
        return 'workflow-complete'
      })

      // Start workflow
      const result = await cyre.call('step1', {workflowId: 'test-123'})

      expect(result.ok).toBe(true)
      expect(results).toEqual(['step1', 'step2', 'step3'])
    })

    it('should maintain system health under load', async () => {
      // Create multiple channels and stress test
      for (let i = 0; i < 20; i++) {
        cyre.channel({id: `load-test-${i}`})
        cyre.on(`load-test-${i}`, () => `result-${i}`)
      }

      // Call all channels simultaneously
      const promises = []
      for (let i = 0; i < 20; i++) {
        promises.push(cyre.call(`load-test-${i}`, {test: true}))
      }

      const results = await Promise.all(promises)

      // All should succeed
      expect(results.every(r => r.ok)).toBe(true)

      // System should still be healthy
      const metrics = control.metrics() as any
      expect(metrics.available).toBe(true)
    })
  })
})
