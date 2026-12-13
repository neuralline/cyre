// test/orchestration-engine.test.ts
// Vitest coverage for cyre.orchestration (src/orchestration/orchestration-engine.ts).
// Mirrors what demo/orchestration-scheduling-demo.ts and
// demo/orchestration-incident-response-demo.ts already exercise manually and
// turns it into real assertions vitest can run in CI, plus one case
// (lock() rejecting orchestration.keep()) that no demo has covered yet -
// see claude/cyre-codebase-analysis.md Update 9, which flagged that gate as
// implemented but never independently confirmed against a live run.
//
// Registration convention follows this project's own demo rule (Update 3 in
// the analysis doc): every cyre.action/cyre.on/orchestration.keep() call
// happens in beforeAll, before cyre.lock() - activate()/deactivate()/call()/
// forget() are unaffected by lock() and are what the individual tests use.
//
// The "step policy / concurrency" block at the end covers the engine upgrade
// that added: awaited async step conditions, {ok: false} channel responses
// failing their step, `??` payload fallback, step timeout/retries/
// retryDelay/fallback steps, `output` into context.variables, the
// per-orchestration `concurrency` gate ('drop' | 'queue' | 'parallel'), and
// metrics recorded for every run, not just manual call()s.
//
// cyre.shutdown() is never called here - it calls process.exit(0), which
// would kill the vitest worker. Teardown instead deactivates + forgets every
// orchestration this file registered.
import {describe, it, expect, beforeAll, afterAll} from 'vitest'
import {Cyre, cyre, type CyreControl} from '../src/index'
import {orchestration} from '../src/entries/orchestration'

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('orchestration', () => {
  let control: CyreControl
  let heartbeatCount = 0
  let opsCount = 0
  let flakyCalls = 0
  let capturedPayloads: any[] = []
  let fallbackCount = 0

  beforeAll(async () => {
    const init = await Cyre.init()
    control = init.control!

    // --- plain channels the orchestrations below target -------------------
    cyre.channel({id: 'log/event'})
    cyre.on('log/event', () => {
      heartbeatCount++
      return {ok: true}
    })

    cyre.channel({id: 'notify/ops'})
    cyre.on('notify/ops', () => {
      opsCount++
      return {ok: true}
    })

    cyre.channel({id: 'rollback/db', delay: 30})
    cyre.on('rollback/db', () => ({ok: true, done: 'db'}))

    cyre.channel({id: 'rollback/cache', delay: 30})
    cyre.on('rollback/cache', () => ({ok: true, done: 'cache'}))

    // --- orchestrations -----------------------------------------------------

    // 1) time trigger - real TimeKeeper-backed recurring schedule
    orchestration.keep({
      id: 'time-trigger-test',
      triggers: [{name: 'tick', type: 'time', interval: 100}],
      workflow: [{name: 'log', type: 'action', targets: 'log/event'}]
    })

    // 2) multi-step workflow: action -> parallel -> sequential -> loop
    // Note: 'parallel'/'sequential'/'loop' step types all read their
    // sub-work from `step.steps` (an array of WorkflowStep), NOT
    // `step.targets` - `targets` is only consulted for `type: 'action'`.
    // Confirmed directly against executeWorkflowSteps's switch in
    // orchestration-engine.ts rather than assumed.
    // `iterations` on the loop step below is now configurable (Update 13 -
    // previously hardcoded to 3 with no way to override it).
    orchestration.keep({
      id: 'workflow-test',
      triggers: [],
      workflow: [
        {
          name: 'notify-parallel',
          type: 'parallel',
          steps: [
            {name: 'notify-a', type: 'action', targets: 'notify/ops'},
            {name: 'notify-b', type: 'action', targets: 'notify/ops'}
          ]
        },
        {
          name: 'rollback-sequential',
          type: 'sequential',
          steps: [
            {name: 'rollback-db', type: 'action', targets: 'rollback/db'},
            {name: 'rollback-cache', type: 'action', targets: 'rollback/cache'}
          ]
        },
        {
          name: 'retry-loop',
          type: 'loop',
          iterations: 2,
          steps: [{name: 'log-in-loop', type: 'action', targets: 'log/event'}]
        }
      ]
    })

    // 2b) loop step with no `iterations` set at all - confirms the fix
    // stays backward compatible: omitting it still runs 3 times, the old
    // hardcoded default, rather than 0 or throwing.
    orchestration.keep({
      id: 'loop-default-test',
      triggers: [],
      workflow: [
        {
          name: 'default-loop',
          type: 'loop',
          steps: [{name: 'log-in-loop', type: 'action', targets: 'log/event'}]
        }
      ]
    })

    // 3) failing condition step with onError: 'abort'
    orchestration.keep({
      id: 'abort-test',
      triggers: [],
      workflow: [
        {
          name: 'always-false',
          type: 'condition',
          condition: () => false,
          onError: 'abort'
        },
        {name: 'never-runs', type: 'action', targets: 'log/event'}
      ]
    })

    // 4) actions-only execution path (config.actions, not config.workflow)
    orchestration.keep({
      id: 'actions-list-test',
      triggers: [],
      actions: [{action: 'broadcast', targets: ['notify/ops', 'log/event']}]
    })

    // 5) channel trigger - fires when the watched channel is called directly
    orchestration.keep({
      id: 'channel-trigger-test',
      triggers: [{name: 'on-ops', type: 'channel', channels: 'notify/ops'}],
      workflow: [{name: 'log', type: 'action', targets: 'log/event'}]
    })

    // 6) condition trigger - polls on its own via TimeKeeper
    orchestration.keep({
      id: 'condition-trigger-test',
      triggers: [
        {name: 'poll', type: 'condition', condition: () => true, interval: 100}
      ],
      workflow: [{name: 'log', type: 'action', targets: 'log/event'}]
    })

    // 7) registered here (pre-lock) so the forget() teardown test doesn't
    // need to call keep() itself - keep() is locked out once cyre.lock()
    // runs below, same as every other registration in this file.
    orchestration.keep({
      id: 'forget-me',
      triggers: [],
      workflow: [{name: 'noop', type: 'action', targets: 'log/event'}]
    })

    // --- step policy / concurrency (engine upgrade) -------------------------

    cyre.channel({id: 'capture/payload'})
    cyre.on('capture/payload', (payload: any) => {
      capturedPayloads.push(payload)
      return payload
    })

    // fails its first two calls of every round, then succeeds
    cyre.channel({id: 'flaky/service'})
    cyre.on('flaky/service', () => {
      flakyCalls++
      if (flakyCalls % 3 !== 0) throw new Error('flaky failure')
      return {recovered: true}
    })

    cyre.channel({id: 'user/lookup'})
    cyre.on('user/lookup', (payload: any) => ({
      id: payload?.userId,
      tier: 'gold'
    }))

    cyre.channel({id: 'fallback/handler'})
    cyre.on('fallback/handler', () => {
      fallbackCount++
      return {fallback: true}
    })

    cyre.channel({id: 'slow/target', delay: 120})
    cyre.on('slow/target', () => ({ok: true}))

    // async condition resolving false must actually be treated as false
    orchestration.keep({
      id: 'async-condition-test',
      triggers: [],
      workflow: [
        {
          name: 'async-false',
          type: 'condition',
          condition: async () => false,
          onError: 'abort'
        },
        {name: 'never-runs', type: 'action', targets: 'log/event'}
      ]
    })

    // a {ok: false} channel response fails the step -> abort applies
    orchestration.keep({
      id: 'failed-call-test',
      triggers: [],
      workflow: [
        {
          name: 'missing',
          type: 'action',
          targets: 'does/not-exist',
          onError: 'abort'
        },
        {name: 'never-runs', type: 'action', targets: 'log/event'}
      ]
    })

    // a deliberate falsy step payload is passed through, not replaced
    orchestration.keep({
      id: 'falsy-payload-test',
      triggers: [],
      workflow: [
        {name: 'zero', type: 'action', targets: 'capture/payload', payload: 0}
      ]
    })

    // retries recover a flaky step; output stores the handler payload
    orchestration.keep({
      id: 'retry-test',
      triggers: [],
      workflow: [
        {
          name: 'flaky',
          type: 'action',
          targets: 'flaky/service',
          retries: 2,
          retryDelay: 10,
          output: 'flakyResult',
          onError: 'abort'
        }
      ]
    })

    // step timeout fails the step (slow/target waits out a 120ms delay)
    orchestration.keep({
      id: 'timeout-test',
      triggers: [],
      workflow: [
        {
          name: 'too-slow',
          type: 'action',
          targets: 'slow/target',
          timeout: 30,
          onError: 'abort'
        }
      ]
    })

    // data flow: output -> ctx.variables -> payload fn + string condition,
    // and a false condition with fallback steps acts as an else branch
    orchestration.keep({
      id: 'data-flow-test',
      triggers: [],
      workflow: [
        {
          name: 'lookup',
          type: 'action',
          targets: 'user/lookup',
          output: 'user'
        },
        {name: 'has-user', type: 'condition', condition: 'user'},
        {
          name: 'forward-tier',
          type: 'action',
          targets: 'capture/payload',
          payload: (ctx: any) => ({tier: ctx.variables.user.tier})
        },
        {
          name: 'is-platinum',
          type: 'condition',
          condition: (ctx: any) => ctx.variables.user.tier === 'platinum',
          output: 'branch',
          onError: [
            {
              name: 'not-platinum',
              type: 'action',
              targets: 'fallback/handler',
              output: 'fallbackPayload'
            }
          ]
        }
      ]
    })

    // concurrency modes - each run holds the slot for ~60ms
    const slowWorkflow = [
      {name: 'hold', type: 'delay' as const, timeout: 60},
      {name: 'log', type: 'action' as const, targets: 'log/event'}
    ]
    orchestration.keep({
      id: 'concurrency-drop-test',
      triggers: [],
      workflow: slowWorkflow
    })
    orchestration.keep({
      id: 'concurrency-queue-test',
      triggers: [],
      concurrency: 'queue',
      workflow: slowWorkflow
    })
    orchestration.keep({
      id: 'concurrency-queue-limit-test',
      triggers: [],
      concurrency: 'queue',
      queueLimit: 1,
      workflow: slowWorkflow
    })
    orchestration.keep({
      id: 'concurrency-parallel-test',
      triggers: [],
      concurrency: 'parallel',
      workflow: slowWorkflow
    })
    orchestration.keep({
      id: 'queue-forget-test',
      triggers: [],
      concurrency: 'queue',
      workflow: slowWorkflow
    })

    control.lock()
  })

  afterAll(() => {
    ;[
      'time-trigger-test',
      'workflow-test',
      'loop-default-test',
      'abort-test',
      'actions-list-test',
      'channel-trigger-test',
      'condition-trigger-test',
      'forget-me',
      'async-condition-test',
      'failed-call-test',
      'falsy-payload-test',
      'retry-test',
      'timeout-test',
      'data-flow-test',
      'concurrency-drop-test',
      'concurrency-queue-test',
      'concurrency-queue-limit-test',
      'concurrency-parallel-test',
      'queue-forget-test'
    ].forEach(id => {
      orchestration.activate(id, false)
      orchestration.forget(id)
    })
    control.shutdown()
  })

  it('rejects orchestration.keep() once the system is locked', () => {
    // Confirms the Update 9 fix: keep() now calls metricsState.canRegister()
    // the same way cyre.channel()/cyre.on() do, so cyre.lock() actually
    // covers orchestration registration. This was implemented but never
    // independently verified against a live run until this test.
    const result = orchestration.keep({
      id: 'should-be-rejected',
      triggers: [],
      workflow: [{name: 'noop', type: 'action', targets: 'log/event'}]
    })
    expect(result.ok).toBe(false)
    expect(orchestration.get('should-be-rejected')).toBeUndefined()
  })

  it('a time trigger fires repeatedly while active and stops on deactivate', async () => {
    const before = heartbeatCount
    const activation = orchestration.activate('time-trigger-test', true)
    expect(activation.ok).toBe(true)

    await wait(350)
    const whileActive = heartbeatCount
    expect(whileActive).toBeGreaterThan(before)

    orchestration.activate('time-trigger-test', false)
    await wait(150)
    expect(heartbeatCount).toBe(whileActive)
  })

  it('runs a parallel -> sequential -> loop workflow to completion via call()', async () => {
    const opsBefore = opsCount
    const heartbeatBefore = heartbeatCount
    const result = await orchestration.call('workflow-test')
    expect(result.ok).toBe(true)

    // parallel step fanned out to both notify/ops sub-steps
    expect(opsCount).toBe(opsBefore + 2)

    // loop step's iteration count is now configurable (see analysis doc
    // Update 13) - this workflow's loop step sets `iterations: 2`, so only
    // the loop step touching log/event should add exactly 2, not the old
    // hardcoded 3.
    expect(heartbeatCount).toBe(heartbeatBefore + 2)

    const status = orchestration.getStatus('workflow-test')
    expect(status?.executionCount).toBeGreaterThan(0)
  })

  it('a loop step with no `iterations` set falls back to 3, the old hardcoded default', async () => {
    const heartbeatBefore = heartbeatCount
    const result = await orchestration.call('loop-default-test')
    expect(result.ok).toBe(true)
    expect(heartbeatCount).toBe(heartbeatBefore + 3)
  })

  it('runs sequential sub-steps in true completion order, not just call order', async () => {
    const start = Date.now()
    const result = await orchestration.call('workflow-test')
    const elapsed = Date.now() - start
    expect(result.ok).toBe(true)
    // rollback/db and rollback/cache each carry delay: 30 and run
    // sequentially - the Update 10 fix makes the workflow wait out each
    // target's own scheduled delay before moving on, so two genuine
    // back-to-back 30ms waits (plus the parallel/loop steps) should take
    // meaningfully longer than the ~1ms it took before that fix.
    expect(elapsed).toBeGreaterThanOrEqual(55)
  })

  it('aborts the workflow before a later step runs when a condition fails with onError: abort', async () => {
    const before = heartbeatCount
    const result = await orchestration.call('abort-test')
    expect(result.ok).toBe(false)
    // the 'never-runs' action step must not have executed
    expect(heartbeatCount).toBe(before)
  })

  it('fans a single actions-list entry out to multiple targets', async () => {
    const opsBefore = opsCount
    const heartbeatBefore = heartbeatCount
    const result = await orchestration.call('actions-list-test')
    expect(result.ok).toBe(true)
    expect(opsCount).toBe(opsBefore + 1)
    expect(heartbeatCount).toBe(heartbeatBefore + 1)
  })

  it('a channel trigger fires exactly once per direct call and stops after deactivate', async () => {
    orchestration.activate('channel-trigger-test', true)
    const status = orchestration.getStatus('channel-trigger-test')
    // channel triggers subscribe directly - no TimeKeeper timer involved
    expect(status?.timeKeeperInfo.timerCount).toBe(0)

    const before = heartbeatCount
    await cyre.call('notify/ops', {})
    await wait(50)
    expect(heartbeatCount).toBe(before + 1)

    orchestration.activate('channel-trigger-test', false)
    await cyre.call('notify/ops', {})
    await wait(50)
    expect(heartbeatCount).toBe(before + 1)
  })

  it('a condition trigger polls on its own and stops after deactivate', async () => {
    orchestration.activate('condition-trigger-test', true)
    const status = orchestration.getStatus('condition-trigger-test')
    expect(status?.timeKeeperInfo.timerCount).toBe(1)

    const before = heartbeatCount
    await wait(250)
    expect(heartbeatCount).toBeGreaterThan(before)

    orchestration.activate('condition-trigger-test', false)
    const afterDeactivate = heartbeatCount
    await wait(250)
    expect(heartbeatCount).toBe(afterDeactivate)
  })

  it('forget() tears an orchestration down completely', () => {
    // registered in beforeAll (pre-lock) - see comment there
    expect(orchestration.get('forget-me')).toBeDefined()

    const forgotten = orchestration.forget('forget-me')
    expect(forgotten).toBe(true)
    expect(orchestration.get('forget-me')).toBeUndefined()
    expect(
      orchestration
        .list()
        .find(
          (runtime: {config: {id: string}}) => runtime.config.id === 'forget-me'
        )
    ).toBeUndefined()

    // forgetting again reports false rather than throwing
    expect(orchestration.forget('forget-me')).toBe(false)
  })

  describe('step policy / concurrency', () => {
    it('awaits async step conditions - an async false really is false', async () => {
      const before = heartbeatCount
      const result = await orchestration.call('async-condition-test')
      expect(result.ok).toBe(false)
      expect(heartbeatCount).toBe(before)
    })

    it('a {ok: false} channel response fails the step, so onError: abort stops the workflow', async () => {
      const before = heartbeatCount
      const result = await orchestration.call('failed-call-test')
      expect(result.ok).toBe(false)
      expect(result.message).toContain('does/not-exist')
      expect(heartbeatCount).toBe(before)
    })

    it('passes a deliberate falsy step payload through instead of the trigger payload', async () => {
      capturedPayloads = []
      await orchestration.call('falsy-payload-test', {from: 'trigger'})
      expect(capturedPayloads).toEqual([0])
    })

    it('retries a failing step and stores the recovered payload via output', async () => {
      flakyCalls = 0
      const result = await orchestration.call('retry-test')
      expect(result.ok).toBe(true)
      expect(flakyCalls).toBe(3) // 1 attempt + 2 retries
      expect(result.variables?.flakyResult).toEqual({recovered: true})
    })

    it('fails a step that exceeds its timeout', async () => {
      const start = Date.now()
      const result = await orchestration.call('timeout-test')
      expect(result.ok).toBe(false)
      expect(result.message).toContain('timed out after 30ms')
      expect(Date.now() - start).toBeLessThan(110)
    })

    it('passes data between steps via output/variables and runs fallback steps as an else branch', async () => {
      capturedPayloads = []
      const fallbackBefore = fallbackCount
      const result = await orchestration.call('data-flow-test', {
        userId: 'u-1'
      })
      expect(result.ok).toBe(true)
      expect(result.variables?.user).toEqual({id: 'u-1', tier: 'gold'})
      expect(capturedPayloads).toEqual([{tier: 'gold'}])
      // tier isn't platinum -> condition false -> fallback ran
      expect(fallbackCount).toBe(fallbackBefore + 1)
      expect(result.variables?.fallbackPayload).toEqual({fallback: true})
      // the condition's own output gets the fallback result instead
      expect(Array.isArray(result.variables?.branch)).toBe(true)
    })

    it("concurrency 'drop' (default) skips a run while one is in flight", async () => {
      const metricsBefore = orchestration.get('concurrency-drop-test')!
        .metrics.totalExecutions
      const [first, second] = await Promise.all([
        orchestration.call('concurrency-drop-test'),
        orchestration.call('concurrency-drop-test')
      ])
      expect(first.ok).toBe(true)
      expect(second.ok).toBe(false)
      expect(second.dropped).toBe(true)
      // the dropped run never executed, so it isn't counted
      expect(
        orchestration.get('concurrency-drop-test')!.metrics.totalExecutions
      ).toBe(metricsBefore + 1)
    })

    it("concurrency 'queue' runs every call, one at a time", async () => {
      const start = Date.now()
      const pending = [1, 2, 3].map(() =>
        orchestration.call('concurrency-queue-test')
      )
      expect(orchestration.getStatus('concurrency-queue-test')?.queued).toBe(
        2
      )
      const results = await Promise.all(pending)
      expect(results.every(result => result.ok)).toBe(true)
      expect(Date.now() - start).toBeGreaterThanOrEqual(170) // 3 x ~60ms, serialized
      expect(orchestration.getStatus('concurrency-queue-test')?.queued).toBe(
        0
      )
    })

    it("concurrency 'queue' rejects runs beyond queueLimit", async () => {
      const results = await Promise.all([
        orchestration.call('concurrency-queue-limit-test'), // runs
        orchestration.call('concurrency-queue-limit-test'), // queued
        orchestration.call('concurrency-queue-limit-test') // over limit
      ])
      expect(results.map(result => result.ok)).toEqual([true, true, false])
      expect(results[2].message).toContain('queue full')
    })

    it("concurrency 'parallel' keeps the old overlapping behavior", async () => {
      const start = Date.now()
      const results = await Promise.all([
        orchestration.call('concurrency-parallel-test'),
        orchestration.call('concurrency-parallel-test')
      ])
      expect(results.every(result => result.ok)).toBe(true)
      expect(Date.now() - start).toBeLessThan(115) // overlapped, not 2 x 60ms
    })

    it('records metrics for trigger-started runs, not only manual call()', async () => {
      const before = orchestration.get('channel-trigger-test')!.metrics
        .totalExecutions
      orchestration.activate('channel-trigger-test', true)
      await cyre.call('notify/ops', {})
      await wait(50)
      orchestration.activate('channel-trigger-test', false)

      const metrics = orchestration.get('channel-trigger-test')!.metrics
      expect(metrics.totalExecutions).toBe(before + 1)
      expect(metrics.successfulExecutions).toBeGreaterThan(0)
      expect(metrics.longestExecution).toBeDefined()
    })

    it('forget() settles runs still waiting in the queue', async () => {
      const running = orchestration.call('queue-forget-test')
      const queued = orchestration.call('queue-forget-test')
      orchestration.forget('queue-forget-test')

      const queuedResult = await queued
      expect(queuedResult.ok).toBe(false)
      expect(queuedResult.dropped).toBe(true)
      await running
    })
  })
})
