// demo/04-timekeeper-schedule-orchestration.ts
import {Cyre} from 'cyre'
import {useMetrics} from 'cyre/metrics'
import {orchestration} from 'cyre/orchestration'
import {schedule} from 'cyre/schedule'

async function main() {
  const {cyre, control} = Cyre.init()
  const vitals = useMetrics(cyre, {slowMs: 50})

  // 1. Register channels for workflow steps & recurring tasks
  cyre.channel([
    {id: 'backup/snapshot'},
    {id: 'backup/upload', retry: {attempts: 2, backoff: 30}},
    {id: 'backup/notify'},
    {id: 'health/ping', interval: 200, repeat: 3} // Driven by TimeKeeper heartbeat
  ])

  let uploadTries = 0

  cyre.on('backup/snapshot', () => {
    console.log('📸 [STEP 1] Database snapshot created')
    return {snapshotId: 'snap-2026-01'}
  })

  cyre.on('backup/upload', () => {
    uploadTries++
    if (uploadTries === 1) throw new Error('Transient S3 timeout')
    console.log(`☁️  [STEP 2] Uploaded snapshot on attempt #${uploadTries}`)
    return {uploaded: true}
  })

  cyre.on('backup/notify', () => {
    console.log('📣 [STEP 3] Ops team notified of completed backup')
    return {notified: true}
  })

  cyre.on('health/ping', () => {
    console.log('💓 [TIMEKEEPER] Health check OK')
  })

  // 2. Define a Multi-Step Workflow (`cyre/orchestration`)
  orchestration.keep({
    id: 'nightly-backup-pipeline',
    triggers: [],
    workflow: [
      {
        name: 'run-backup',
        type: 'sequential',
        steps: [
          {name: 'snapshot', type: 'action', targets: 'backup/snapshot'},
          {name: 'upload', type: 'action', targets: 'backup/upload'},
          {name: 'notify', type: 'action', targets: 'backup/notify'}
        ]
      }
    ]
  })

  // 3. Schedule a One-Off Trigger (`cyre/schedule`)
  // Also supports `schedule.daily('09:00', { timezone: 'Europe/London', ... })`
  schedule.once(150, {
    id: 'delayed-backup-trigger',
    orchestration: 'nightly-backup-pipeline'
  })

  cyre.lock({strict: true})

  // Start the repeating health check channel
  await cyre.call('health/ping')

  // Wait for the scheduled orchestration & 3 health pings to finish
  await new Promise(r => setTimeout(r, 800))

  console.log(
    '\n📊 Metrics summary:',
    vitals
      .channels()
      .map(c => `${c.id} (${c.count} runs)`)
      .join(', ')
  )

  schedule.cancel('delayed-backup-trigger')
  orchestration.forget('nightly-backup-pipeline')
  vitals.stop()
  await control.shutdown()
}

main()
