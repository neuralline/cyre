// demo/demo.ts
import {Cyre, distinct, type CyreBranch} from 'cyre'

// ============================================================================
// 1. HOST / FEATURE MODULE: Create & export a scoped branch instance
// ============================================================================
const {cyre, control} = Cyre.init()
const featureBranch = cyre.branch('user-feature')
// branch() returns false if the id is invalid or already taken
if (!featureBranch) throw new Error('Could not create the user-feature branch')
export const userFeatureBranch: CyreBranch = featureBranch

// ============================================================================
// 2. CUSTOM HOOK #1: `useStateChannel(branch, id, initial)`
// Turns any channel on a branch into a reactive state primitive (get / set / watch)
// ============================================================================
function useStateChannel<T>(branch: CyreBranch, id: string, initialValue: T) {
  branch.channel({
    id,
    payload: initialValue,
    pipe: [distinct()] // Only notify subscribers when value actually changes
  })

  // Seed initial handler so `.call()` updates and returns the new state
  branch.on(id, (nextValue: T) => nextValue)

  return {
    get: (): T => (branch.get(id)?.req ?? initialValue) as T,
    set: (nextValue: T) => branch.call(id, nextValue),
    watch: (listener: (value: T) => void) => branch.on(id, listener)
  }
}

// ============================================================================
// 3. CUSTOM HOOK #2: `useResource(branch, id, fetcher, opts)`
// A zero-dependency SWR / TanStack Query hook with throttle, retry & cache!
// ============================================================================
function useResource<TParams, TData>(
  branch: CyreBranch,
  id: string,
  fetcher: (params: TParams) => Promise<TData>,
  options: {staleMs?: number; retries?: number} = {}
) {
  branch.channel({
    id,
    throttle: options.staleMs ?? 1000, // Deduplicate & cache within stale window
    retry: {attempts: options.retries ?? 2, backoff: 50}
  })

  branch.on(id, async (params: TParams) => {
    return await fetcher(params)
  })

  return {
    fetch: (params: TParams) => branch.call(id, params),
    cached: (): TData | undefined =>
      branch.get(id)?.res?.payload as TData | undefined,
    onUpdate: (cb: (data: TData) => void) => branch.on(id, cb)
  }
}

// ============================================================================
// 4. USAGE IN YOUR APP / EXTENSION
// ============================================================================
async function runCustomHooksDemo() {
  // Attach custom hooks directly onto the exported branch instance
  const themeState = useStateChannel(userFeatureBranch, 'theme', 'light')
  const profileQuery = useResource(
    userFeatureBranch,
    'profile',
    async ({userId}: {userId: string}) => {
      console.log(`🌐 [FETCHER] Loading profile for ${userId}...`)
      return {userId, name: 'Ada Lovelace', role: 'Architect'}
    },
    {staleMs: 500, retries: 2}
  )

  // Watch state changes. watch() attaches a cyre.on() listener, so it must
  // run BEFORE a strict lock - a strict lock refuses new listeners too.
  themeState.watch(mode =>
    console.log(`🎨 [THEME WATCHER] Switched to: ${mode}`)
  )

  // Freeze the branch + root once hooks and watchers have registered
  userFeatureBranch.lock({strict: true})
  cyre.lock({strict: true})
  await themeState.set('dark')
  await themeState.set('dark') // Skipped by `distinct()`!
  console.log('Current theme:', themeState.get())

  // Fetch resource (1st call fetches; 2nd rapid call uses cached/throttled result)
  const res1 = await profileQuery.fetch({userId: 'usr-42'})
  console.log('Profile #1:', res1.payload)

  const res2 = await profileQuery.fetch({userId: 'usr-42'})
  console.log(
    `Profile #2 status: "${res2.status}" | Cached data:`,
    profileQuery.cached()
  )

  await control.shutdown()
}

runCustomHooksDemo()
