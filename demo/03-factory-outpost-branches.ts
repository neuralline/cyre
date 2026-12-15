// demo/03-factory-outpost-branches.ts
import {Cyre, link, useBranch, useCyre} from 'cyre'

async function main() {
  const {cyre, control} = Cyre.init()

  // =========================================================================
  // 1. FACTORY LAYER (src/handlers/cart-handlers.ts)
  // Framework-agnostic business logic: owns command channels & broadcasts state
  // =========================================================================
  cyre.channel([
    {id: 'cart/add-item'},
    {id: 'cart/updated'} // Broadcast channel for UI outposts
  ])

  // Factory `.on()` handler: computes new state and chains via `link()`.
  // No local store: the cart's current state IS the broadcast channel's
  // latest payload, read back with cyre.value().
  cyre.on('cart/add-item', (item: {sku: string; price: number}) => {
    const cart = cyre.value<{count: number; total: number}>('cart/updated') ?? {
      count: 0,
      total: 0
    }
    return link('cart/updated', {count: cart.count + 1, total: cart.total + item.price})
  })

  // =========================================================================
  // 2. OUTPOST LAYER (UI Components — standard `.on()` or typed `useCyre`)
  // 1-to-many local leaves: update badge, toast, or local storage only
  // =========================================================================
  const cartStream = useCyre<{count: number; total: number}>(cyre, {
    id: 'cart/updated'
  })

  // Outpost #1: Header badge
  cartStream.on(({count}) => {
    console.log(`🛒 [OUTPOST - HEADER BADGE] Items in cart: ${count}`)
  })

  // Outpost #2: Checkout summary bar
  cartStream.on(({total}) => {
    console.log(`💳 [OUTPOST - CHECKOUT BAR] Subtotal: $${total.toFixed(2)}`)
  })

  // =========================================================================
  // 3. ISOLATED BRANCHES (`useBranch`) — Reusable Widgets Without ID Collisions
  // Keep local branch IDs slash-free (`'open'`, `'close'`) so `path + id` resolves cleanly
  // =========================================================================
  function createModalBranch(modalName: string) {
    const branch = useBranch(cyre, {id: modalName})
    branch.channel([{id: 'open'}, {id: 'close'}])

    branch.on('open', () => {
      console.log(`🪟 [BRANCH ${modalName}] Modal OPENED`)
      return {modal: modalName, open: true}
    })
    branch.on('close', () => {
      console.log(`🪟 [BRANCH ${modalName}] Modal CLOSED`)
      return {modal: modalName, open: false}
    })

    branch.lock({strict: true})
    return branch
  }

  const loginModal = createModalBranch('login-modal')
  const promoModal = createModalBranch('promo-modal')

  // =========================================================================
  // 4. LOCK CONTROL PLANE — Freeze registration before runtime traffic starts
  // =========================================================================
  cyre.lock({strict: true})
  console.log('🔒 App control plane locked.\n')

  // Runtime calls pass strictly through registered channels
  await cyre.call('cart/add-item', {sku: 'KEYBOARD-PRO', price: 149.99})
  await cyre.call('cart/add-item', {sku: 'WRIST-REST', price: 24.5})
  await loginModal.call('open')
  await cyre.call('promo-modal/open') // Can also call branches by full `path/id` from root

  await control.shutdown()
}

main()
