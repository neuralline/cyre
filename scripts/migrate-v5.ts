// scripts/migrate-v5.ts
// Zero-dependency v4 → v5 migration helper: safe renames plus a report of what needs a hand

import {readdirSync, readFileSync, statSync, writeFileSync} from 'fs'
import {extname, join, relative} from 'path'

/*

      C.Y.R.E - M.I.G.R.A.T.E - V.5

      pnpm migrate:v5 <dir>            report only
      pnpm migrate:v5 <dir> --write    also apply the safe renames

      Safe rename (applied with --write):
        cyre.action(  →  cyre.channel(
      Everything else is reported with file:line and the v5 replacement,
      because it changes meaning (see MIGRATION.md).

*/

const RENAMES: Array<[RegExp, string]> = [[/\bcyre\.action\(/g, 'cyre.channel(']]

const REPORTS: Array<[RegExp, string]> = [
  [/\bcyre\.init\(/, 'const {cyre, control} = Cyre.init(settings) at the app entry; drop other init() calls'],
  [/\bcyre\.lock\(/, 'cyre.lock() now locks root only - use control.lock() to lock everything'],
  [/\bcyre\.unlock\(/, 'control.unlock()'],
  [/\bcyre\.clear\(/, 'control.reset() (v4 clear removed every channel)'],
  [/\bcyre\.reset\(/, 'control.reset()'],
  [/\bcyre\.resetPayload\(/, 'control.clear(id, {keepWindows: true})'],
  [/\bcyre\.shutdown\(/, 'control.shutdown() - no process exit unless {exit: true}'],
  [/\bcyre\.(pause|resume)\(/, 'control.pause()/control.resume()'],
  [/\bcyre\.getMetrics\(/, 'cyre.metrics(id) or control.metrics()'],
  [/\bcyre\.(getPrevious|hasChanged)\(/, 'cyre.get(id).prevReq / distinct() in pipe'],
  [/\bcyre\.getHistory\(/, 'cyre.history(id)'],
  [/\bcyre\.(status|path)\(/, 'removed'],
  [/\bcyre\.schedule\b/, "import {schedule} from 'cyre/schedule'"],
  [/\bcyre\.orchestration\b/, "import {orchestration} from 'cyre/orchestration'"],
  [/\buse(Collective|Group)\b/, "only in 'cyre/compat' (deprecated)"],
  [/\b(useMetrics|findUnused|hottest|slowest|errorProne|mostGated)\b/, "import from 'cyre/metrics'"],
  [/\b(useCloud|supabaseLive)\b/, "import from 'cyre/cloud'"],
  [/^\s*(schema|required|condition|selector|transform|detectChanges)\s*:/, 'move into pipe: [schema(s), required(), when(fn), select(fn), map(fn), distinct()]'],
  [/^\s*dispatchTimeout\s*:/, 'timeout'],
  [/errorStrategy\s*:\s*['"]retry['"]/, 'retry: {attempts, backoff}'],
  [/return\s*\{\s*id\s*:/, "a returned {id, payload} no longer chains - return link(id, payload)"]
]

const EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage'])

const walk = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (EXTENSIONS.has(extname(name))) out.push(full)
  }
  return out
}

const main = (): void => {
  const root = process.argv[2]
  const write = process.argv.includes('--write')
  if (!root) {
    console.log('usage: migrate-v5 <dir> [--write]')
    process.exit(1)
  }

  let renamed = 0
  let flagged = 0

  for (const file of walk(root)) {
    const source = readFileSync(file, 'utf8')
    if (!/cyre/i.test(source)) continue

    let next = source
    for (const [pattern, replacement] of RENAMES) next = next.replace(pattern, replacement)
    if (next !== source) {
      const count = source.split('cyre.action(').length - 1
      renamed += count
      console.log(`${write ? 'renamed' : 'would rename'} ${count} x cyre.action( in ${relative(root, file)}`)
      if (write) writeFileSync(file, next)
    }

    source.split('\n').forEach((line, index) => {
      for (const [pattern, advice] of REPORTS) {
        if (pattern.test(line)) {
          flagged++
          console.log(`  ${relative(root, file)}:${index + 1}  ${line.trim().slice(0, 70)}\n      → ${advice}`)
          break
        }
      }
    })
  }

  console.log(`\n${renamed} rename(s) ${write ? 'applied' : 'found (run with --write to apply)'}, ${flagged} line(s) to review. See MIGRATION.md.`)
}

main()
