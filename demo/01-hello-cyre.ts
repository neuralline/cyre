// demo/01-hello-cyre.ts
import {Cyre} from 'cyre'

async function main() {
  // 1. Initialize once at app entry
  const {cyre, control} = Cyre.init()

  // 2. Declare the channel allowlist first
  cyre.channel({id: 'greeting/say', payload: {name: 'world'}})

  // 3. Attach a listener
  cyre.on('greeting/say', ({name}: {name: string}) => {
    return {message: `Welcome to CYRE v5, ${name}!`, at: Date.now()}
  })

  // 4. Call the channel and await the structured CyreResponse
  const res = await cyre.call('greeting/say', {name: 'Ada'})
  console.log('Response:', res)

  // 5. Calling an unregistered channel never throws — it returns ok: false
  const missing = await cyre.call('unknown/channel')
  console.log('Unregistered channel:', {
    ok: missing.ok,
    status: missing.status,
    message: missing.message
  })

  await control.shutdown()
}

main()
