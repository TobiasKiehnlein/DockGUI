// Pure: which commands a button runs. Each one is something a person could type.
import { parseEnv } from 'node:util'
import type { Validation } from '../schema.ts'

export type Action = 'validate' | 'deploy' | 'start' | 'stop' | 'restart' | 'update' | 'delete'
export type Step = { argv: string[]; cwd: string }
export type Target = { name: string; dir: string | null; managed: boolean }

const compose = (...args: string[]) => ['docker', 'compose', ...args]

/** The commands for an action, in order. A later step runs only if the earlier ones succeeded. */
export function steps(action: Action, t: Target): Step[] {
  if (!t.managed || !t.dir) {
    // External stack: no folder, so address the project by name. `/` has no compose file to pick up.
    if (action !== 'start' && action !== 'stop' && action !== 'restart')
      throw new Error(`"${action}" is not available for a stack DockGUI does not manage`)
    return [{ argv: compose('-p', t.name, action), cwd: '/' }]
  }
  const here = (...args: string[]): Step => ({ argv: compose(...args), cwd: t.dir! })
  switch (action) {
    case 'validate':
      return [here('config', '--quiet')] // --quiet: never prints the resolved file, which holds .env values
    case 'deploy':
      return [here('up', '-d', '--remove-orphans')]
    case 'start':
      return [here('start')]
    case 'stop':
      return [here('stop')]
    case 'restart':
      return [here('restart')]
    case 'update':
      return [here('pull'), here('up', '-d', '--remove-orphans')]
    case 'delete':
      return [here('down')] // never -v: volumes stay. The folder is removed by the engine afterwards.
  }
}

/** Variable names in a `.env` file, sorted. Values never leave this function. */
export function envNames(text: string): string[] {
  return Object.keys(parseEnv(text)).sort()
}

/** Turn the output of `docker compose config --quiet` into something the editor can show. */
export function parseValidation(exitCode: number, output: string): Validation {
  const message = output
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    // compose logs warnings as: time="…" level=warning msg="The \"X\" variable is not set. …"
    .map((l) => /^time=.* level=(\w+) msg="(.*)"$/.exec(l)?.slice(1).join(': ').replaceAll('\\"', '"') ?? l)
    .map((l) => l.replace(/^validating \S+: /, ''))
    .join('\n')
  const line = /\bline (\d+)/.exec(message)?.[1]
  return { ok: exitCode === 0, message, ...(line && exitCode !== 0 ? { line: Number(line) } : {}) }
}
