# AGENTS.md — Contributor & AI Agent Guide for CYRE (`cyre`)

This repository contains **CYRE v5.2.1**, a zero-dependency, channel-based reactive event, scheduling, and state management engine for Node.js (>= 20), Bun (>= 1.0), and modern browsers.

## Build, Test & Verification Commands

Always use `pnpm` in this repository:

- `pnpm install` — Install workspace dev dependencies
- `pnpm test` — Run the full Vitest test suite (`test/`)
- `pnpm typecheck` — Run strict TypeScript type checking (`tsc --noEmit`)
- `pnpm build` — Build minified ESM entries, shared chunks, CJS bundle, and `.d.ts` types (`dist/`)
- `pnpm run benchmark` — Run resilience & crash-containment benchmark (`demo/benchmark.ts`)
- `pnpm run benchmark:speed` — Run fast-path, pipeline, and dispatch throughput benchmark (`demo/speed-test-demo.ts`)
- `pnpm run benchmark:v5` — Run end-to-end v5 surface benchmark (`demo/v5-speed-demo.ts`)
- `pnpm tsx <path-to-demo.ts>` — Execute any TypeScript demo directly from source

Before finishing any code change, always run `pnpm typecheck`, `pnpm test`, and `pnpm build`.

## Hard Architectural Rules

1. **Zero Runtime Dependencies:** Never add any package to `"dependencies"` in `package.json`. Every scheduler, schema builder, metric analyzer, and orchestration engine must remain 100% self-contained.
2. **v5 API Only (No v4 Regressions):**
   - Use `cyre.channel()`, `cyre.on()`, `cyre.call()`, and `link(id, payload)`.
   - Never reintroduce removed v4 APIs (`cyre.action()`, `useGroup`, `useCollective`, `createStream`) or flat v4 channel fields (`schema`, `required`, `condition`, `selector`, `transform`, `detectChanges`, `dispatchTimeout`, `path`) outside of explicit v4-rejection validation checks.
3. **Never-Throw Execution Contract:** `cyre.call()` must never throw for expected rejections (throttled, debounced, locked, validation failure, missing channel, or handler throws). Always resolve with `{ ok, status, payload, message, metadata }`.
4. **Two-Handle Separation (`cyre` vs. `control`):** Only the first `Cyre.init()` call receives `control`. Never expose privileged system controls (`unlock`, `reset`, `shutdown`, `configure`) on public `cyre` or branch handles.
5. **Fast-Path Preservation:** Channels without rate guards, pipelines, or scheduling must remain on the pre-compiled `_hasFastPath` dispatch lane without adding per-call overhead.
6. **Branch & Path Semantics:** Slashes (`/`) in a channel `id` are literal characters unless `useBranch()` or `cyre.branch()` is used. Any `.call()` target containing `/` resolves as an absolute global path.

## Repository Layout

- `src/` — Core engine (`index.ts`), `TimeKeeper`, `Breathing` system, and subpath modules (`schedule`, `orchestration`, `metrics`, `schema`, `cloud`)
- `test/` — Vitest unit and integration test suites
- `demo/` — Runnable v5 examples and adversarial stress benchmarks
- `docs/` — Architecture guides, API reference, and v5 design RFCs
- `build.ts` — Custom bundler generating ESM entry points, shared chunks, CJS output, and `.d.ts` declarations
