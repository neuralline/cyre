// src/entries/schedule.ts
// cyre/schedule: calendar, cron and fixed-interval task scheduling

/*

      C.Y.R.E - E.N.T.R.Y - S.C.H.E.D.U.L.E

      import {schedule} from 'cyre/schedule'
      Loading this module registers schedule with the control plane, so
      control.reset()/pause()/resume() reach scheduled tasks.

*/

export {schedule} from '../components/cyre-schedule'
export type * from '../types/timeline'
