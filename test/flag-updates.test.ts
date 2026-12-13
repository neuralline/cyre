// test/flag-updates.test.ts
// Test that flags are properly updated when system state changes
//
// NOTE ON SCOPE: this file covers metricsState's SYSTEM-LEVEL flags
// (initialized / locked / operational / shutdown) - i.e. what
// cyre.init()/lock()/unlock()/shutdown()/reset() do to whether the system
// as a whole will accept calls or registrations. It does NOT cover the
// compiled PER-ACTION flags (_hasFastPath/_hasProtections/_hasProcessing/
// _hasScheduling from schema/compile-pipeline.ts) despite the similar
// name - those have their own dedicated coverage in
// claude/cyre-compile-flags.test.ts.

import {describe, it, expect, beforeEach, afterEach} from 'vitest'
import {Cyre} from '../src/index'
import type {CyreControl} from '../src/index'
import {metricsState} from '../src/context/metrics-state'

describe('Flag Updates - System State Changes', () => {
  let control: CyreControl | undefined

  beforeEach(async () => {
    if (control) {
      await control.shutdown()
      control = undefined
    }
    metricsState.reset()
  })

  afterEach(async () => {
    if (control) {
      await control.shutdown()
      control = undefined
    }
    metricsState.reset()
  })

  describe('Cyre.init() updates flags', () => {
    it('should update flags when Cyre.init() is called', () => {
      // Initially not initialized
      expect(metricsState.canCall().allowed).toBe(false)
      expect(metricsState.canRegister().allowed).toBe(false)
      expect(metricsState.isOperational().operational).toBe(false)

      // Initialize system
      control = Cyre.init().control

      // Should now be operational
      expect(metricsState.canCall().allowed).toBe(true)
      expect(metricsState.canRegister().allowed).toBe(true)
      expect(metricsState.isOperational().operational).toBe(true)
    })
  })

  describe('control.lock() updates flags', () => {
    it('should update flags when control.lock() is called', () => {
      control = Cyre.init().control

      // Initially unlocked
      expect(metricsState.canRegister().allowed).toBe(true)
      expect(metricsState.isOperational().operational).toBe(true)

      // Lock system
      control!.lock()

      // Should now be locked
      expect(metricsState.canRegister().allowed).toBe(false)
      expect(metricsState.canRegister().messages).toContain('System is locked')
      expect(metricsState.isOperational().operational).toBe(false)
      expect(metricsState.isOperational().messages).toContain(
        'System is locked'
      )

      // Call should still work (not affected by lock)
      expect(metricsState.canCall().allowed).toBe(true)
    })
  })

  describe('control.unlock() updates flags', () => {
    it('should update flags when control.unlock() is called', () => {
      control = Cyre.init().control
      control!.lock()

      // Initially locked
      expect(metricsState.canRegister().allowed).toBe(false)
      expect(metricsState.isOperational().operational).toBe(false)

      // Unlock system
      control!.unlock()

      // Should now be unlocked
      expect(metricsState.canRegister().allowed).toBe(true)
      expect(metricsState.isOperational().operational).toBe(true)
    })
  })

  describe('control.shutdown() updates flags', () => {
    it('should update flags when control.shutdown() is called', async () => {
      control = Cyre.init().control

      // Initially operational
      expect(metricsState.canCall().allowed).toBe(true)
      expect(metricsState.canRegister().allowed).toBe(true)
      expect(metricsState.isOperational().operational).toBe(true)

      // Shutdown system - this resets the system back to default state
      await control!.shutdown({exit: false})
      control = undefined

      // After shutdown (which calls reset), should be back to default state
      expect(metricsState.canCall().allowed).toBe(false)
      expect(metricsState.canCall().messages).toContain(
        'System not initialized'
      )
      expect(metricsState.canRegister().allowed).toBe(false)
      expect(metricsState.canRegister().messages).toContain(
        'System not initialized'
      )
      expect(metricsState.isOperational().operational).toBe(false)
      expect(metricsState.isOperational().messages).toContain(
        'System not initialized'
      )
    })

    it('should set shutdown flag before resetting', () => {
      control = Cyre.init().control

      // Test direct shutdown without reset
      metricsState.shutdown()

      // Should now be shutdown
      expect(metricsState.canCall().allowed).toBe(false)
      expect(metricsState.canCall().messages).toContain('System is shutdown')
      expect(metricsState.canRegister().allowed).toBe(false)
      expect(metricsState.canRegister().messages).toContain(
        'System is shutdown'
      )
      expect(metricsState.isOperational().operational).toBe(false)
      expect(metricsState.isOperational().messages).toContain(
        'System is shutdown'
      )
    })
  })

  describe('control.reset() updates flags', () => {
    it('should unlock and keep system operational when control.reset() is called', () => {
      control = Cyre.init().control
      control!.lock()

      // Initially locked
      expect(metricsState.canRegister().allowed).toBe(false)

      // Reset system (clears channels, unlocks, and keeps the instance live)
      control!.reset()

      expect(metricsState.canCall().allowed).toBe(true)
      expect(metricsState.canRegister().allowed).toBe(true)
      expect(metricsState.isOperational().operational).toBe(true)
    })
  })

  describe('metricsState methods update flags', () => {
    it('should update flags when metricsState methods are called directly', async () => {
      // Test direct metricsState calls
      expect(metricsState.canCall().allowed).toBe(false)

      // Direct init
      metricsState.init()
      expect(metricsState.canCall().allowed).toBe(true)

      // Direct lock
      metricsState.lock()
      expect(metricsState.canRegister().allowed).toBe(false)
      expect(metricsState.canRegister().messages).toContain('System is locked')

      // Direct unlock
      metricsState.unlock()
      expect(metricsState.canRegister().allowed).toBe(true)

      // Direct shutdown
      metricsState.shutdown()
      expect(metricsState.canCall().allowed).toBe(false)
      expect(metricsState.canCall().messages).toContain('System is shutdown')
    })
  })

  describe('Flag precedence and combinations', () => {
    it('should handle multiple conditions correctly', () => {
      control = Cyre.init().control
      control!.lock()

      // Locked but initialized
      expect(metricsState.canRegister().allowed).toBe(false)
      expect(metricsState.canRegister().messages).toContain('System is locked')
      expect(metricsState.canRegister().messages).not.toContain(
        'System not initialized'
      )

      // Test direct shutdown (not control.shutdown which calls reset)
      metricsState.shutdown()

      // Shutdown takes precedence over locked
      expect(metricsState.canRegister().allowed).toBe(false)
      expect(metricsState.canRegister().messages).toContain(
        'System is shutdown'
      )
      expect(metricsState.canRegister().messages).not.toContain(
        'System is locked'
      )
    })
  })
})
