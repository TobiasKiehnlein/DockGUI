// Pure: which commands a button runs. Each one is something a person could type.
import { parseEnv } from 'node:util'
import type { Mode, Validation } from '../schema.ts'

export type Action = 'validate' | 'deploy' | 'start' | 'stop' | 'restart' | 'update' | 'delete'
export type Step = {
  argv: string[]
  cwd: string
  exportEnv?: true // run with the stack's `.env` values in the environment
  quiet?: true // do not record standard output (it would echo the resolved file, with `.env` values in it)
}
export type Target = {
  name: string
  dir: string | null
  managed: boolean
  mode: Mode
  composeFile?: string | null
  services?: string[] // the services Docker runs for it, for the per-service swarm commands
  self?: { id: string; image: string } // only for DockGUI's own stack: its container, and the image that runs in it
}

const compose = (...args: string[]) => ['docker', 'compose', ...args]

/** The commands for an action, in order. A later step runs only if the earlier ones succeeded. */
export function steps(action: Action, t: Target): Step[] {
  // Its own stack DockGUI can only update, and only where the helper container below can do it.
  if (t.self && !(action === 'update' && t.mode === 'compose' && t.managed && t.dir))
    throw new Error('DockGUI cannot do this to its own stack. Use the docker CLI on the host.')
  return t.mode === 'swarm' ? swarmSteps(action, t) : composeSteps(action, t)
}

function composeSteps(action: Action, t: Target): Step[] {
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
      return [here('pull'), t.self ? selfUpdate(t) : here('up', '-d', '--remove-orphans')]
    case 'delete':
      return [here('down')] // never -v: volumes stay. The folder is removed by the engine afterwards.
  }
}

/**
 * `up` on DockGUI's own stack stops the container the command runs in, which would kill it half
 * way and leave nothing running. So `up` runs in a helper container from the same image: the daemon
 * keeps that one alive while DockGUI is replaced. `--volumes-from` gives it the Docker socket and
 * the stack folder at the same paths. To see why an update did nothing, run it without `--detach --rm`.
 */
const selfUpdate = (t: Target): Step => ({
  argv: [
    'docker', 'run', '--rm', '--detach', '--name', `${t.name}-self-update`,
    '--volumes-from', t.self!.id.slice(0, 12), '--env', 'DOCKER_HOST', '--workdir', t.dir!,
    '--entrypoint', 'docker', t.self!.image, 'compose', 'up', '-d', '--remove-orphans',
  ],
  cwd: t.dir!,
})

function swarmSteps(action: Action, t: Target): Step[] {
  const cwd = t.dir ?? '/'
  // Every service is its own command; `--detach` returns at once instead of blocking the stack's
  // queue until a service that cannot start has converged.
  const restart = (): Step[] => (t.services ?? []).map((s) => ({ argv: ['docker', 'service', 'update', '--force', '--detach', `${t.name}_${s}`], cwd }))
  if (!t.managed || !t.dir) {
    // Without the file a removed swarm stack cannot be brought back, so only restart is offered.
    if (action !== 'restart') throw new Error(`"${action}" is not available for a swarm stack DockGUI does not manage`)
    return restart()
  }
  const file = t.composeFile ?? 'compose.yaml'
  // `docker stack` does not read `.env`; the values are exported into the command's environment instead.
  const deploy = (...extra: string[]): Step => ({
    argv: ['docker', 'stack', 'deploy', '-c', file, '--with-registry-auth', '--prune', '--detach=true', ...extra, t.name],
    cwd,
    exportEnv: true,
  })
  // `--detach=false` waits until the tasks are gone, so the stack really is down when the command ends.
  const remove: Step = { argv: ['docker', 'stack', 'rm', '--detach=false', t.name], cwd }
  switch (action) {
    case 'validate':
      return [{ argv: ['docker', 'stack', 'config', '-c', file], cwd, exportEnv: true, quiet: true }]
    case 'deploy':
      return [deploy()]
    case 'update':
      return [deploy('--resolve-image', 'always')] // look the images up again, so a moved tag is rolled out
    case 'start':
      throw new Error('A stopped swarm stack is removed from Docker. Use Deploy to start it again.')
    case 'stop':
    case 'delete':
      return [remove] // files stay; for delete the engine removes the folder afterwards
    case 'restart':
      return restart()
  }
}

/** Set how many replicas a swarm service runs. Runtime only: the next deploy applies the file again. */
export const scaleStep = (t: Target, service: string, replicas: number): Step => ({
  argv: ['docker', 'service', 'scale', '--detach', `${t.name}_${service}=${replicas}`],
  cwd: t.dir ?? '/',
})

/** Variable names in a `.env` file, sorted. Values never leave this function. */
export function envNames(text: string): string[] {
  return Object.keys(parseEnv(text)).sort()
}

// These choose which daemon or binary a command talks to. A stack's `.env` must not be able to
// point DockGUI's commands at another host.
const NEVER_EXPORTED = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'PATH']

// ponytail: values are taken as written, with quotes removed. Compose additionally expands
// ${OTHER} inside `.env`; add that if a stack ever relies on it in swarm mode.
/** The `.env` values to export for `docker stack`, which does not read the file itself. */
export function exportedEnv(text: string): Record<string, string> {
  return Object.fromEntries(Object.entries(parseEnv(text)).filter((kv): kv is [string, string] => !NEVER_EXPORTED.includes(kv[0]) && kv[1] !== undefined))
}

/** Turn the output of Docker's config check into something the editor can show. */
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
