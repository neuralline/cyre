// demo/exchange.ts
import {Cyre, link, useBranch, useCyre} from 'cyre'

type Order = {
  id: string
  trader: string
  side: 'BUY' | 'SELL'
  price: number
  qty: number
}
type Trade = {
  tradeId: string
  buyId: string
  sellId: string
  price: number
  qty: number
  fee: number
}

async function runOrderBookExchange() {
  console.log('📈 Booting CYRE Zero-Dependency Limit Order Book Exchange...\n')

  const {cyre, control} = Cyre.init()

  // Exchange State
  const bids: Order[] = [] // Highest price first
  const asks: Order[] = [] // Lowest price first
  let lastPrice = 100.0
  let circuitTripped = false
  let tradeSeq = 0

  // 1. Provision Isolated Exchange Subsystems via `useBranch`
  const engine = useBranch(cyre, {id: 'matching-engine'})
  const risk = useBranch(cyre, {id: 'risk-guard'})

  engine.channel([
    {
      id: 'submit-order',
      concurrency: {limit: 1, queue: 100} // Strict single-file matching serialization
    },
    {
      id: 'settle-trade',
      dispatch: 'waterfall' // 3-stage deterministic settlement: Validate -> Fee -> Commit
    }
  ])

  risk.channel([
    {id: 'volatility-check', history: 10}, // Rolling price tape for flash-crash detection
    {id: 'cooldown-timer', delay: 250} // TimeKeeper auto-resume after circuit breaker trips
  ])

  // 2. Matching Engine Factory Handler
  engine.on('submit-order', (order: Order) => {
    if (circuitTripped) {
      return {
        accepted: false,
        reason: 'CIRCUIT_BREAKER_ACTIVE',
        orderId: order.id
      }
    }

    let remaining = order.qty
    const matchedTrades: Array<{
      counterOrder: Order
      fillQty: number
      fillPrice: number
    }> = []

    if (order.side === 'BUY') {
      asks.sort((a, b) => a.price - b.price)
      while (remaining > 0 && asks.length > 0 && asks[0].price <= order.price) {
        const bestAsk = asks[0]
        const fillQty = Math.min(remaining, bestAsk.qty)
        matchedTrades.push({
          counterOrder: bestAsk,
          fillQty,
          fillPrice: bestAsk.price
        })
        remaining -= fillQty
        bestAsk.qty -= fillQty
        if (bestAsk.qty === 0) asks.shift()
      }
      if (remaining > 0) bids.push({...order, qty: remaining})
    } else {
      bids.sort((a, b) => b.price - a.price)
      while (remaining > 0 && bids.length > 0 && bids[0].price >= order.price) {
        const bestBid = bids[0]
        const fillQty = Math.min(remaining, bestBid.qty)
        matchedTrades.push({
          counterOrder: bestBid,
          fillQty,
          fillPrice: bestBid.price
        })
        remaining -= fillQty
        bestBid.qty -= fillQty
        if (bestBid.qty === 0) bids.shift()
      }
      if (remaining > 0) asks.push({...order, qty: remaining})
    }

    // Chain the latest fill into the 3-stage waterfall settlement pipeline
    if (matchedTrades.length > 0) {
      const latest = matchedTrades[matchedTrades.length - 1]
      return link('matching-engine/settle-trade', {
        incoming: order,
        counter: latest.counterOrder,
        price: latest.fillPrice,
        qty: latest.fillQty,
        totalFills: matchedTrades.length
      })
    }

    return {
      accepted: true,
      status: 'RESTING_ON_BOOK',
      orderId: order.id,
      remaining
    }
  })

  // 3. 3-Stage Waterfall Settlement Pipeline
  // Stage 1: Construct Trade Record
  engine.on('settle-trade', (fill: any) => {
    tradeSeq++
    return {
      tradeId: `TRD-${tradeSeq}`,
      buyId: fill.incoming.side === 'BUY' ? fill.incoming.id : fill.counter.id,
      sellId:
        fill.incoming.side === 'SELL' ? fill.incoming.id : fill.counter.id,
      price: fill.price,
      qty: fill.qty,
      fee: 0
    } satisfies Trade
  })

  // Stage 2: Calculate 0.1% Maker/Taker Exchange Fee
  engine.on('settle-trade', (trade: Trade) => ({
    ...trade,
    fee: Number((trade.price * trade.qty * 0.001).toFixed(4))
  }))

  // Stage 3: Update Ticker & Trigger Volatility Guard
  engine.on('settle-trade', (trade: Trade) => {
    const prevPrice = lastPrice
    lastPrice = trade.price
    console.log(
      `🤝 [MATCH] ${trade.tradeId}: ${trade.qty} units @ $${trade.price.toFixed(2)} (fee: $${trade.fee})`
    )
    // Fire volatility check asynchronously so settlement returns immediately
    risk.call('volatility-check', {prevPrice, newPrice: trade.price})
    return trade
  })

  // 4. Risk Guard Outposts (Flash-Crash Circuit Breaker + TimeKeeper Auto-Resume)
  risk.on(
    'volatility-check',
    ({prevPrice, newPrice}: {prevPrice: number; newPrice: number}) => {
      const movePct = Math.abs(newPrice - prevPrice) / prevPrice
      if (movePct >= 0.15 && !circuitTripped) {
        circuitTripped = true
        console.log(
          `🚨 [CIRCUIT BREAKER] Flash move ${(movePct * 100).toFixed(1)}% ($${prevPrice} -> $${newPrice})! Halting trading for 250ms...`
        )
        risk.call('cooldown-timer')
      }
      return {movePct, halted: circuitTripped}
    }
  )

  risk.on('cooldown-timer', () => {
    circuitTripped = false
    console.log('🟢 [CIRCUIT BREAKER] Cooldown complete — trading RESUMED!\n')
    return {resumed: true}
  })

  // Lock both branches and root
  engine.lock({strict: true})
  risk.lock({strict: true})
  cyre.lock({strict: true})
  console.log('🔒 Exchange matching engine & risk guard locked.\n')

  // 5. Typed Functional Trader Client via `useCyre` (extends existing commissioned channel!)
  const orderDesk = useCyre<Order, any>(cyre, {
    id: 'matching-engine/submit-order'
  })

  // --- LIVE TRADING SESSION ---
  console.log('--- PHASE 1: Seeding Limit Order Book & Normal Matching ---')
  await orderDesk.call({
    id: 'ORD-1',
    trader: 'Alice',
    side: 'SELL',
    price: 101,
    qty: 10
  })
  await orderDesk.call({
    id: 'ORD-2',
    trader: 'Bob',
    side: 'SELL',
    price: 102,
    qty: 15
  })
  const buy1 = await orderDesk.call({
    id: 'ORD-3',
    trader: 'Charlie',
    side: 'BUY',
    price: 101,
    qty: 6
  })
  console.log(
    '   Charlie fill chain result:',
    buy1.metadata?.chainResult?.payload,
    '\n'
  )

  console.log(
    '--- PHASE 2: Flash Crash Spike ($101 -> $80 = -20.8%) Trips Circuit Breaker ---'
  )
  await orderDesk.call({
    id: 'ORD-4',
    trader: 'PanicSeller',
    side: 'BUY',
    price: 80,
    qty: 20
  })
  await orderDesk.call({
    id: 'ORD-5',
    trader: 'CrashDump',
    side: 'SELL',
    price: 80,
    qty: 5
  })

  // Order arriving while halted is immediately rejected by circuit breaker
  const haltedOrder = await orderDesk.call({
    id: 'ORD-6',
    trader: 'Dave',
    side: 'BUY',
    price: 95,
    qty: 5
  })
  console.log('   Order during halt:', haltedOrder.payload, '\n')

  // Wait for TimeKeeper 250ms cooldown to auto-resume trading
  await new Promise(r => setTimeout(r, 300))

  console.log('--- PHASE 3: Trading Resumes After TimeKeeper Cooldown ---')
  const resumedOrder = await orderDesk.call({
    id: 'ORD-7',
    trader: 'Eve',
    side: 'SELL',
    price: 95,
    qty: 5
  })
  console.log('   Order after resume:', resumedOrder.payload)
  // value() is the latest price move; history() holds the earlier ones
  const tape = [
    cyre.value('risk-guard/volatility-check'),
    ...cyre.history('risk-guard/volatility-check')
  ].filter(entry => entry !== undefined)
  console.log('   Rolling risk price tape (newest first):', JSON.stringify(tape))

  await control.shutdown()
  console.log('\n✅ Exchange simulation complete.')
}

runOrderBookExchange()
