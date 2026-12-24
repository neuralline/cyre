// src/entries/cloud.ts
// cyre/cloud: live and polled cloud data feeding channels

/*

      C.Y.R.E - E.N.T.R.Y - C.L.O.U.D

      import {useCloud, poll, supabaseLive} from 'cyre/cloud'
      Loading this module registers cloud sources with the control plane.

*/

export {useCloud} from '../hooks/use-cloud'
export {poll, supabaseLive} from '../components/cyre-cloud'
export type {
  UseCloudConfig,
  CloudHook,
  CloudSource,
  CloudContext,
  CloudStatus,
  CloudSnapshot,
  CloudMeta,
  CloudRoute,
  CloudResync
} from '../types/cloud'
// the listener types CloudHook.on() takes and returns
export type {ListenerOptions, ResumeOptions, SubscriptionResponse} from '../types/core'
export type {
  PollOptions,
  SupabaseLiveOptions,
  SupabaseTableWatch,
  SupabaseLikeClient,
  SupabaseLikeChannel,
  SupabaseClientInput,
  LiveValue
} from '../components/cyre-cloud'
