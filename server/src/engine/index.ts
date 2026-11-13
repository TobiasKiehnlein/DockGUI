// The one module behind which all Docker and file access sits. It knows nothing about HTTP,
// so the same engine can later run as an agent on another host.
import { EventEmitter, on } from 'node:events'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { LogLine, Stack, StackFiles, Validation } from '../schema.ts'
import { envNames, parseValidation, steps, type Action } from './commands.ts'
import { createDocker } from './docker.ts'
import * as files from './files.ts'
import { buildStacks, mapToHost, type Container, type Self, type StackDir } from './model.ts'
import { createRunner } from './runner.ts'

export class EngineError extends Error {
  code: 'NOT_FOUND' | 'BAD_REQUEST' | 'CONFLICT'
  constructor(code: EngineError['code'], message: string) {
    super(message)
    this.code = code
  }
}

export type Engine = Awaited<ReturnType<typeof createEngine>>

// bash where the image has it, sh otherwise
const SHELL = ['/bin/sh', '-c', 'command -v bash >/dev/null 2>&1 && exec bash; exec sh']
const byTime = (a: LogLine, b: LogLine) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0)

export async function createEngine(opts: { stacksDir: string }) {
  const stacksDir = path.resolve(opts.stacksDir)
  await fs.mkdir(stacksDir, { recursive: true })
  const runner = createRunner()

  // Read from the same daemon the CLI writes to, and refuse anything that is not this machine.
  const context = await runner.exec(
    { argv: ['docker', 'context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], cwd: stacksDir },
    { stack: null, user: 'dockgui' },
  )
  const endpoint = context.output.trim()
  if (context.exitCode !== 0) throw new Error(`Could not ask the docker CLI for its endpoint: ${endpoint}`)
  if (!endpoint.startsWith('unix://'))
    throw new Error(`DockGUI manages the host it runs on, but the docker CLI points at ${endpoint}. Refusing to start.`)
  const docker = createDocker(endpoint.slice('unix://'.length))

  const self = await detectSelf()
  async function detectSelf(): Promise<Self | null> {
    if (!existsSync('/.dockerenv')) return null
    const mountinfo = await fs.readFile('/proc/self/mountinfo', 'utf8').catch(() => '')
    const id = /\/containers\/([0-9a-f]{64})\//.exec(mountinfo)?.[1] ?? os.hostname()
    const info = await docker.inspect(id).catch(() => null)
    return info ? { id: info.Id, stacksDir, hostStacksDir: mapToHost(info.Mounts ?? [], stacksDir) } : null
  }

  // ---- live state ----

  const emitter = new EventEmitter<{ stacks: [Stack[]] }>()
  emitter.setMaxListeners(0)
  const cache = new Map<string, StackDir>()
  let containers: Container[] = []
  let snapshot: Stack[] = []
  let snapshotJson = ''
  let refreshing: Promise<unknown> = Promise.resolve()

  /** Re-read the disk (and Docker) and tell watchers if anything changed. Runs one at a time. */
  function refresh(askDocker = true): Promise<Stack[]> {
    const next = refreshing.then(async () => {
      if (askDocker) containers = await docker.containers()
      const stacks = buildStacks(await files.scan(stacksDir, cache), containers, self)
      const json = JSON.stringify(stacks)
      if (json !== snapshotJson) {
        snapshot = stacks
        snapshotJson = json
        emitter.emit('stacks', stacks)
      }
      return snapshot
    })
    refreshing = next.catch(() => {})
    return next
  }

  const closing = new AbortController()
  let soon: NodeJS.Timeout | undefined
  const refreshSoon = () => {
    soon ??= setTimeout(() => {
      soon = undefined
      refresh().catch(() => {})
    }, 150)
  }
  // Docker events drive container status. If the daemon goes away, keep trying.
  void (async () => {
    while (!closing.signal.aborted) {
      await docker.events(refreshSoon, closing.signal).catch(() => {})
      await sleep(2000, undefined, { signal: closing.signal }).catch(() => {})
      refreshSoon()
    }
  })()

  // ponytail: while a browser is watching, poll the stack folders every 2 s (a few stat calls per
  // stack) and re-list containers every 10 s to keep "Up 5 minutes" fresh. Switch to fs.watch if
  // the stat load ever matters; polling was chosen because it also works on network and VM mounts.
  let watchers = 0
  let poll: NodeJS.Timeout | undefined
  let tick = 0
  async function* watch(signal: AbortSignal): AsyncGenerator<Stack[]> {
    if (watchers++ === 0) poll = setInterval(() => refresh(++tick % 5 === 0).catch(() => {}), 2000)
    try {
      const changes = on(emitter, 'stacks', { signal })
      yield await refresh()
      for await (const [stacks] of changes) yield stacks
    } catch (e) {
      if (!signal.aborted) throw e
    } finally {
      if (--watchers === 0) clearInterval(poll)
    }
  }

  async function find(name: string): Promise<Stack> {
    const stack = (await refresh()).find((s) => s.name === name)
    if (!stack) throw new EngineError('NOT_FOUND', `There is no stack called "${name}"`)
    return stack
  }
  async function findManaged(name: string): Promise<Stack & { dir: string }> {
    const stack = await find(name)
    if (!stack.managed || !stack.dir) throw new EngineError('BAD_REQUEST', `"${name}" is not managed by DockGUI, so it cannot be edited`)
    return stack as Stack & { dir: string }
  }
  const metaFor = async (stack: Stack, user: string) => ({
    stack: stack.name,
    user,
    envNames: stack.managed ? envNames((await files.read(stacksDir, stack.name)).env) : [],
  })
  const instancesOf = (stack: Stack) => stack.services.flatMap((s) => s.instances.map((i) => ({ ...i, service: s.name })))

  // ---- files ----

  async function create(name: string): Promise<void> {
    await files.create(stacksDir, name).catch((e) => {
      throw e.code === 'EEXIST' ? new EngineError('CONFLICT', `A folder called "${name}" already exists`) : e
    })
    await refresh(false)
  }

  async function validate(name: string, user: string): Promise<Validation> {
    const stack = await findManaged(name)
    // Read-only, so it does not wait in the stack's queue.
    const result = await runner.exec(steps('validate', stack)[0]!, await metaFor(stack, user))
    return parseValidation(result.exitCode!, result.output)
  }

  async function save(name: string, next: { compose: string; env: string }, user: string) {
    await findManaged(name)
    const written: StackFiles = await files.write(stacksDir, name, next)
    await refresh(false)
    return { files: written, validation: await validate(name, user) }
  }

  // ---- actions ----

  /** Queue an action and return at once; progress is in the activity stream. */
  async function act(name: string, action: Exclude<Action, 'validate'>, user: string): Promise<void> {
    const stack = await find(name)
    if (stack.self) throw new EngineError('BAD_REQUEST', 'DockGUI cannot do this to its own stack. Use the docker CLI on the host.')
    let plan = steps(action, stack)
    if (action === 'delete') {
      // Nothing deployed means nothing to take down, and a broken compose file must not block deleting.
      if (stack.status === 'down') plan = []
      plan.push({ argv: ['rm', '-r', stack.dir!], cwd: stacksDir })
    }
    const meta = await metaFor(stack, user)
    void runner
      .enqueue(name, () => runner.execAll(plan, meta))
      .catch(() => {})
      .then(() => refresh().catch(() => {}))
  }

  /** Save, validate, and deploy only if the file is valid. */
  async function deploy(name: string, next: { compose: string; env: string }, user: string) {
    const saved = await save(name, next, user)
    if (saved.validation.ok) await act(name, 'deploy', user)
    return saved
  }

  async function remove(name: string, confirm: string, user: string): Promise<void> {
    if (confirm !== name) throw new EngineError('BAD_REQUEST', 'Type the stack name to confirm')
    await findManaged(name)
    await act(name, 'delete', user)
  }

  // ---- logs ----

  /**
   * The newest `limit` lines across the stack's containers, older than `before` if given.
   * `loaded` is how many lines the caller already holds from `before` on.
   */
  // ponytail: Docker can only read backwards from the end of a log, so each older page re-reads
  // the lines already loaded (at most 50,000, the browser's cap). Fine on a local socket; a log
  // index would be needed to page through much more than that.
  async function logHistory(name: string, opts: { before?: string; loaded?: number; limit: number }) {
    const { before, limit } = opts
    const stack = await find(name)
    const tail = (before ? (opts.loaded ?? 0) : 0) + limit + 1
    let more = false
    const perContainer = await Promise.all(
      instancesOf(stack).map(async (i) => {
        const lines: LogLine[] = []
        let received = 0
        try {
          for await (const l of docker.logs(i.id, { tail })) {
            received++
            if (!before || l.ts < before) lines.push({ ...l, service: i.service, instance: i.name })
          }
        } catch {} // the container went away; show what the others have
        if (received >= tail) more = true // the window was full, so there may be older lines
        return lines
      }),
    )
    const all = perContainer.flat().sort(byTime)
    return { lines: all.slice(-limit), more: more || all.length > limit }
  }

  /** Lines newer than `since`, in small batches, for as long as `signal` allows. Follows restarts. */
  async function* followLogs(name: string, since: string | null, signal: AbortSignal): AsyncGenerator<LogLine[]> {
    const pending: LogLine[] = []
    const newest = new Map<string, string>() // container id → last timestamp seen
    const reading = new Set<string>()
    const seen = new Set<string>()

    const attach = () => {
      const stack = snapshot.find((s) => s.name === name)
      for (const i of stack ? instancesOf(stack) : []) {
        // A stopped container is read once (for lines written just before it stopped), then left alone.
        if (reading.has(i.id) || (seen.has(i.id) && i.state !== 'running')) continue
        reading.add(i.id)
        seen.add(i.id)
        void (async () => {
          const from = newest.get(i.id) ?? since
          try {
            for await (const l of docker.logs(i.id, { follow: true, since: from ?? undefined, signal })) {
              if (from && l.ts <= from) continue
              newest.set(i.id, l.ts)
              pending.push({ ...l, service: i.service, instance: i.name })
            }
          } catch {}
          // The stream ends when the container stops. Look again shortly, in case it restarted.
          await sleep(1000, undefined, { signal }).catch(() => {})
          reading.delete(i.id)
          if (!signal.aborted) attach()
        })()
      }
    }

    emitter.on('stacks', attach)
    try {
      await refresh()
      attach()
      while (!signal.aborted) {
        await sleep(100, undefined, { signal })
        if (pending.length) yield pending.splice(0).sort(byTime)
      }
    } catch (e) {
      if (!signal.aborted) throw e
    } finally {
      emitter.off('stacks', attach)
    }
  }

  // ---- exec ----

  async function exec(containerId: string, size: { cols: number; rows: number }) {
    const known = (await refresh()).some((s) => instancesOf(s).some((i) => i.id === containerId))
    if (!known) throw new EngineError('NOT_FOUND', 'That container does not belong to a stack')
    return docker.exec(containerId, SHELL, size)
  }

  await refresh()

  return {
    stacksDir,
    stacks: () => refresh(),
    watch,
    files: async (name: string) => (await findManaged(name), files.read(stacksDir, name)),
    create,
    save,
    validate,
    deploy,
    act,
    remove,
    logHistory,
    followLogs,
    exec,
    activity: runner,
    close: () => {
      closing.abort()
      clearTimeout(soon)
      clearInterval(poll)
    },
  }
}
