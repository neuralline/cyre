// demo/http-server.ts
import http from 'node:http'
import {Cyre, map, required, when} from 'cyre'

async function startCyreHttpServer() {
  const {cyre, control} = Cyre.init()

  // 1. Register HTTP Routes directly as Channel IDs (Route Allowlist!)
  cyre.channel([
    {
      id: 'GET /health',
      priority: {level: 'critical'}
    },
    {
      id: 'POST /api/v1/orders',
      throttle: 100, // Built-in per-route rate limiter (replaces express-rate-limit)
      timeout: 500, // Built-in route timeout
      pipe: [
        required(),
        when((body: any) => typeof body?.item === 'string' && body?.qty > 0),
        map((body: any) => ({item: body.item.trim(), qty: Number(body.qty)}))
      ]
    }
  ])

  // 2. Pure Route Handlers (zero `req`/`res` coupling — 100% unit-testable via `cyre.call`)
  cyre.on('GET /health', () => ({status: 'ok', uptime: process.uptime()}))

  cyre.on('POST /api/v1/orders', ({item, qty}: {item: string; qty: number}) => {
    return {orderId: `ORD-${Date.now()}`, item, qty, total: qty * 25}
  })

  // Lock the API surface — unknown routes cannot exist!
  cyre.lock({strict: true})

  // 3. Thin 15-line HTTP Adapter (maps HTTP status codes straight from CyreResponse!)
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`)
    const routeId = `${req.method} ${url.pathname}`

    let body: unknown = undefined
    if (req.method === 'POST' || req.method === 'PUT') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const raw = Buffer.concat(chunks).toString()
      body = raw ? JSON.parse(raw) : undefined
    }

    const result = await cyre.call(routeId, body)

    // Map CyreResponse status -> HTTP status automatically
    const httpStatus = result.ok
      ? 200
      : !cyre.has(routeId)
        ? 404
        : result.status === 'throttled'
          ? 429
          : result.status === 'skipped' || result.status === 'failed'
            ? 400
            : 500

    res.writeHead(httpStatus, {'Content-Type': 'application/json'})
    res.end(
      JSON.stringify({
        ok: result.ok,
        status: result.status,
        data: result.payload,
        message: result.message
      })
    )
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as {port: number}).port
  const baseUrl = `http://127.0.0.1:${port}`
  console.log(`🚀 Zero-Router CYRE HTTP Server listening on ${baseUrl}\n`)

  // --- TEST REAL HTTP REQUESTS ---
  const r1 = await fetch(`${baseUrl}/health`).then(r => r.json())
  console.log('1️⃣  GET /health ->', r1)

  const r2 = await fetch(`${baseUrl}/api/v1/orders`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({item: '  Mechanical Keyboard  ', qty: 2})
  }).then(r => r.json())
  console.log('2️⃣  POST /api/v1/orders ->', r2)

  // Rapid burst hits built-in `throttle: 100` -> 429 Too Many Requests!
  const r3 = await fetch(`${baseUrl}/api/v1/orders`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({item: 'Mouse', qty: 1})
  })
  console.log(
    `3️⃣  Rate-limited burst HTTP status -> ${r3.status} (${(await r3.json()).message})`
  )

  // Unknown route -> 404 Not Found automatically!
  const r4 = await fetch(`${baseUrl}/api/v1/secret-admin`)
  console.log(`4️⃣  Unknown route HTTP status -> ${r4.status}`)

  server.close()
  await control.shutdown()
  console.log('\n✅ Zero-Router HTTP demo complete.')
}

startCyreHttpServer()
