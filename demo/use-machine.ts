// demo/use-machine.ts
import {Cyre, fail, link, type CyreBranch} from 'cyre'

type TransitionMap<TState extends string, TEvent extends string> = {
  [S in TState]?: {
    [E in TEvent]?: TState
  }
}

function useMachine<
  TState extends string,
  TEvent extends string,
  TContext extends Record<string, unknown> = Record<string, unknown>
>(
  branch: CyreBranch,
  id: string,
  config: {
    initial: TState
    context: TContext
    transitions: TransitionMap<TState, TEvent>
    reduce?: (
      ctx: TContext,
      event: TEvent,
      payload: any,
      nextState: TState
    ) => TContext
  }
) {
  let currentState: TState = config.initial
  let currentContext: TContext = structuredClone(config.context)

  const commandId = id
  const broadcastId = `${id}-changed`
  const fullBroadcastPath = branch.path()
    ? `${branch.path()}/${broadcastId}`
    : broadcastId

  // 1. Register Command Channel (1-to-1 Factory) + Broadcast Channel (1-to-many Outposts)
  branch.channel([
    {
      id: commandId,
      history: 15,
      pipe: [
        (input: {event: TEvent; payload?: any}) => {
          const nextState = config.transitions[currentState]?.[input.event]
          if (!nextState) {
            return fail(
              `Invalid transition: cannot "${input.event}" while in "${currentState}"`
            )
          }
          return {...input, prevState: currentState, nextState}
        }
      ]
    },
    {
      id: broadcastId
    }
  ])

  // 2. Factory Handler: commits state transition and chains via `link()` to Broadcast Channel
  branch.on(
    commandId,
    ({
      event,
      payload,
      prevState,
      nextState
    }: {
      event: TEvent
      payload?: any
      prevState: TState
      nextState: TState
    }) => {
      currentState = nextState
      if (config.reduce) {
        currentContext = config.reduce(
          currentContext,
          event,
          payload,
          nextState
        )
      }
      return link(fullBroadcastPath, {
        from: prevState,
        state: currentState,
        event,
        context: structuredClone(currentContext)
      })
    }
  )

  return {
    send: (event: TEvent, payload?: any) =>
      branch.call(commandId, {event, payload}),
    snapshot: () => ({
      state: currentState,
      context: structuredClone(currentContext)
    }),
    onTransition: (
      listener: (snap: {
        from: TState
        state: TState
        event: TEvent
        context: TContext
      }) => void
    ) => branch.on(broadcastId, listener),
    history: () => branch.history(commandId)
  }
}

async function runUseMachineDemo() {
  const {cyre, control} = Cyre.init()
  const checkoutBranch = cyre.branch('checkout')
  if (!checkoutBranch) throw new Error('Could not create the checkout branch')

  const checkoutMachine = useMachine<
    'IDLE' | 'VALIDATING' | 'CHARGING' | 'CONFIRMED' | 'FAILED',
    'START' | 'VALID' | 'INVALID' | 'PAID' | 'DECLINED' | 'RETRY',
    {orderId: string; attempts: number; error?: string}
  >(checkoutBranch, 'flow', {
    initial: 'IDLE',
    context: {orderId: 'ORD-77', attempts: 0},
    transitions: {
      IDLE: {START: 'VALIDATING'},
      VALIDATING: {VALID: 'CHARGING', INVALID: 'FAILED'},
      CHARGING: {PAID: 'CONFIRMED', DECLINED: 'FAILED'},
      FAILED: {RETRY: 'VALIDATING'}
    },
    reduce: (ctx, event, payload) => {
      if (event === 'START' || event === 'RETRY')
        return {...ctx, attempts: ctx.attempts + 1, error: undefined}
      if (event === 'DECLINED' || event === 'INVALID')
        return {...ctx, error: payload?.reason ?? 'Error'}
      return ctx
    }
  })

  // Soft-lock branch & root: channel surface is frozen, while Outpost `.onTransition()` stays open
  checkoutBranch.lock()
  cyre.lock()

  // Outpost UI listener subscribes to `flow-changed` AFTER soft-lock
  const sub = checkoutMachine.onTransition(({from, state, event, context}) => {
    console.log(
      `🔄 [FSM] ${from} --(${event})--> ${state} | Context:`,
      JSON.stringify(context)
    )
    return {observed: true}
  })

  await checkoutMachine.send('START')

  // Invalid transition while in VALIDATING -> cleanly rejected by pipe `fail()`
  const invalid = await checkoutMachine.send('PAID')
  console.log(
    `🚫 Invalid transition blocked? ${!invalid.ok} (${invalid.message})`
  )

  await checkoutMachine.send('VALID')
  await checkoutMachine.send('DECLINED', {reason: 'Insufficient funds'})
  await checkoutMachine.send('RETRY')
  await checkoutMachine.send('VALID')
  await checkoutMachine.send('PAID')

  console.log('\n✅ Final FSM snapshot:', checkoutMachine.snapshot())
  console.log('📜 Transition history count:', checkoutMachine.history().length)

  sub.unsubscribe?.()
  await control.shutdown()
}

runUseMachineDemo()
