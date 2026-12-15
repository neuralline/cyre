// demo/02-protections-and-pipe.ts
import {Cyre, distinct, map, required, when} from 'cyre'

async function main() {
  const {cyre, control} = Cyre.init()

  // A. Debounce + Ordered Pipe (Search-as-you-type)
  cyre.channel({
    id: 'search/input',
    debounce: 80,
    pipe: [
      required(),
      map((raw: string) => raw.trim().toLowerCase()),
      when(q => q.length >= 2),
      distinct()
    ]
  })

  cyre.on('search/input', (query: string) => {
    console.log(`🔍 [SEARCH EXECUTED] Querying backend for: "${query}"`)
    return [`result-for-${query}`]
  })

  // Rapid keystrokes collapse into one execution after 80ms silence
  cyre.call('search/input', '  CY ')
  cyre.call('search/input', '  CYR ')
  const searchRes = await cyre.call('search/input', '  CYRE  ')
  console.log('Debounced search result:', searchRes.payload)

  // Duplicate query is skipped by `distinct()`
  const dupRes = await cyre.call('search/input', 'cyre')
  console.log('Duplicate search status:', dupRes.status)

  // B. Buffer Batching (Analytics / Telemetry Window)
  cyre.channel({
    id: 'analytics/track',
    buffer: {window: 100, strategy: 'append'}
  })

  cyre.on('analytics/track', batch => {
    // Always normalize with Array.isArray() when using strategy: 'append'
    const events = Array.isArray(batch) ? batch : [batch]
    console.log(`📦 [BUFFER FLUSHED] Sent ${events.length} event(s):`, events)
    return {flushed: events.length}
  })

  cyre.call('analytics/track', {event: 'page_view'})
  cyre.call('analytics/track', {event: 'button_click'})
  await new Promise(r => setTimeout(r, 140))

  await control.shutdown()
}

main()
