// src/entries/metrics.ts
// cyre/metrics: live push-based metrics and pure analyzers

/*

      C.Y.R.E - E.N.T.R.Y - M.E.T.R.I.C.S

      import {useMetrics, hottest, slowest} from 'cyre/metrics'

*/

export {
  useMetrics,
  findUnused,
  findNeverExecuted,
  hottest,
  slowest,
  errorProne,
  mostGated
} from '../hooks/use-metrics'
export type {UseMetricsConfig, MetricsHook, MetricsSnapshot} from '../hooks/use-metrics'
export type {
  MetricsSample,
  ChannelMetricsRow,
  MetricsEventMap,
  MetricsEventName,
  SlowTaskEvent,
  ChannelErrorEvent,
  RecuperationEvent,
  TickEvent
} from '../context/metrics-stream'
export type {
  ChannelMetricsResult,
  SystemMetricsResult,
  MetricsExportResult
} from '../types/system'
