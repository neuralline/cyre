// test/cyre-schedule.test.ts
// cyre/schedule: trigger validation at registration and calendar next-fire times

import {describe, it, expect, beforeEach} from 'vitest'
import {Cyre, cyre} from '../src/index'
import type {CyreControl} from '../src/index'
import {schedule} from '../src/entries/schedule'
import {computeNextOccurrence, validateRecurrence} from '../src/components/cyre-calendar'

/*

      C.Y.R.E - S.C.H.E.D.U.L.E - T.E.S.T.S

*/

let control: CyreControl

describe('cyre/schedule', () => {
  beforeEach(async () => {
    if (control) await control.shutdown()
    control = Cyre.init().control!
    cyre.channel({id: 'job/run'})
    cyre.on('job/run', () => 'ran')
  })

  describe('validateRecurrence', () => {
    it.each([
      ['0 9 * * 1-5'],
      ['0 9 * * MON-FRI'],
      ['0 9 * * 7'], // 7 is Sunday too
      ['*/15 * * * *'],
      ['5/10 * * * *'],
      ['0 0 1 JAN,JUL *']
    ])('accepts cron %s', cron => {
      expect(validateRecurrence({cron})).toBeUndefined()
    })

    it.each([
      ['61 25 * * *', '"61"'],
      ['0 9 * *', 'expected 5 fields'],
      ['*/0 * * * *', '"*/0"'],
      ['0 9 * * 5-1', '"5-1"'],
      ['0 9 * * 8', '"8"'],
      ['0 9 * * MOX', '"MOX"'],
      ['1-2-3 * * * *', '"1-2-3"']
    ])('rejects cron %s', (cron, mentions) => {
      expect(validateRecurrence({cron})).toContain(mentions)
    })

    it('checks time, date, days and timezone', () => {
      expect(validateRecurrence({time: '24:00'})).toContain('HH:MM')
      expect(validateRecurrence({time: '9:05'})).toBeUndefined()
      expect(validateRecurrence({date: '2027-02-30'})).toContain('real')
      expect(validateRecurrence({date: '2028-02-29', time: '10:00'})).toBeUndefined()
      expect(validateRecurrence({time: '09:00', days: [7]})).toContain('0 (Sunday)')
      expect(validateRecurrence({cron: '0 9 * * *', timezone: 'Mars/Olympus'})).toContain('timezone')
      expect(validateRecurrence({time: '09:00', timezone: 'Asia/Tokyo'})).toBeUndefined()
    })
  })

  describe('schedule.task() rejects bad triggers at registration', () => {
    it('an impossible cron', () => {
      const res = schedule.task({id: 'bad-cron', triggers: [{cron: '61 25 * * *', channels: ['job/run']}]})
      expect(res.ok).toBe(false)
      expect(res.message).toContain('"61"')
      expect(schedule.get('bad-cron')).toBeUndefined()
    })

    it('an unknown timezone', () => {
      const res = schedule.daily('09:00', {id: 'bad-tz', channels: ['job/run'], timezone: 'Mars/Olympus'})
      expect(res.ok).toBe(false)
    })

    it('still accepts a valid one', () => {
      const res = schedule.task({
        id: 'weekday-9am',
        triggers: [{cron: '0 9 * * MON-FRI', timezone: 'Europe/London', channels: ['job/run']}]
      })
      expect(res.ok).toBe(true)
      schedule.cancel('weekday-9am')
    })
  })

  describe('computeNextOccurrence', () => {
    const monday12utc = Date.UTC(2026, 11, 14, 12, 0) // Mon 14 Dec 2026, 12:00 UTC
    const next = (trigger: Parameters<typeof computeNextOccurrence>[0]) =>
      new Date(computeNextOccurrence(trigger, monday12utc)!).toISOString()

    it('weekday names, in a timezone', () => {
      expect(next({cron: '0 9 * * MON-FRI', timezone: 'Europe/London'})).toBe('2026-12-15T09:00:00.000Z')
      expect(next({cron: '0 9 * * MON-FRI', timezone: 'Asia/Tokyo'})).toBe('2026-12-15T00:00:00.000Z')
    })

    it('7 means Sunday', () => {
      expect(next({cron: '0 9 * * 7'})).toBe('2026-12-20T09:00:00.000Z')
    })

    it('steps', () => {
      expect(next({cron: '*/15 * * * *'})).toBe('2026-12-14T12:15:00.000Z')
    })
  })
})
