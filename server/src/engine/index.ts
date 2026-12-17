// The one module behind which all Docker and file access sits. It knows nothing about HTTP,
// so the same engine can later run as an agent on another host.
import { EventEmitter, on } from 'node:events'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { LogLine, Mode, PruneKind, Snapshot, Stack, StackFiles, Validation } from '../schema.ts'
import { envNames, exportedEnv, parseValidation, scaleStep, steps, type Action, type Step, type Target } from './commands.ts'
import { createDocker } from './docker.ts'
import * as files from './files.ts'
import { callHook, hookBody, isHookAction, type HookBody, type Hooks } from './hooks.ts'
import { autoUpdateDue, buildStacks, mapToHost, NAMESPACE, PROJECT, type Container, type LocalImage, type Self, type StackDir, type Swarm, type UpdateInputs } from './model.ts'
import { buildCacheUsage, CLEANUPS, imageUsage, listImages, listNetworks, listVolumes, volumeUsage, type StackOf } from './objects.ts'
import { createRegistry, loadCredentials, parseImage } from './registry.ts'
import { createRunner, type Meta } from './runner.ts'
import type { Remotes } from './updates.ts'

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
const AUTO_UPDATE = 'auto-update' // who the activity list names for an update nobody pressed a button for
const byTime = (a: LogLine, b: LogLine) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0)

/**
 * `dockerTimeoutMs` is how long one Docker API read may take before it is given up on.
 * `dataDir` is where update checks are remembered; without it they are kept in memory only.
 * `updateCheckHours` is how often the registries are asked on their own; 0 means only when asked.
 * `hideStoppedUpdates` shows no update for a stack that is stopped.
 */
export async function createEngine(opts: { stacksDir: string; dataDir?: string; updateCheckHours?: number; hideStoppedUpdates?: boolean; hooks?: Hooks; dockerTimeoutMs?: number }) {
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
  const docker = createDocker(endpoint.slice('unix://'.length), opts.dockerTimeoutMs)
  /** The name of the machine Docker runs on. Unlike DockGUI's own host name, it survives a new container. */
  const node = (await docker.info().catch(() => ({ name: '' }))).name || os.hostname()

  const self = await detectSelf()
  async function detectSelf(): Promise<(Self & { image: string }) | null> {
    if (!existsSync('/.dockerenv')) return null
    const mountinfo = await fs.readFile('/proc/self/mountinfo', 'utf8').catch(() => '')
    const id = /\/containers\/([0-9a-f]{64})\//.exec(mountinfo)?.[1] ?? os.hostname()
    const info = await docker.inspect(id).catch(() => null)
    return info ? { id: info.Id, image: info.Config.Image, stacksDir, hostStacksDir: mapToHost(info.Mounts ?? [], stacksDir) } : null
  }

  // ---- live state ----

  const emitter = new EventEmitter<{ stacks: [Snapshot] }>()
  emitter.setMaxListeners(0)
  const cache = new Map<string, StackDir>()
  let containers: Container[] = []
  let swarm: Swarm | null = null // set while this host is a swarm manager
  let nodeId = ''
  let problem: string | null = null
  // Update checks: what Docker knows the images in use by, and what the registries said about their tags.
  let everyHours = opts.updateCheckHours ?? 0
  let hideStopped = !!opts.hideStoppedUpdates
  let hooks: Hooks = opts.hooks ?? { urls: {}, timeoutMs: 120_000 }
  const images = new Map<string, LocalImage | null>()
  const updating = new Set<string>()
  let tracked: NonNullable<UpdateInputs['tracked']> = new Map()
  let remotes: Remotes = {}
  let checkedAt: number | null = null
  let checking: Promise<void> | null = null
  let snapshot: Snapshot = { manager: false, problem: null, updates: { checking: false, checkedAt: null, everyHours }, stacks: [] }
  let snapshotJson = ''
  let refreshing: Promise<unknown> = Promise.resolve()

  /** What the swarm runs, or null if this host is not a manager (a worker counts as a plain host). */
  async function readSwarm(): Promise<Swarm | null> {
    let services
    try {
      services = await docker.services()
    } catch (e) {
      if ((e as { status?: number }).status !== 503) throw e
      nodeId = ''
      return null
    }
    nodeId ||= (await docker.info()).nodeId
    const [tasks, nodes] = await Promise.all([docker.tasks(), docker.nodes()])
    return { nodeId, services, tasks, nodes }
  }

  /** Re-read the disk (and Docker) and tell watchers if anything changed. Runs one at a time. */
  function refresh(askDocker = true): Promise<Snapshot> {
    const next = refreshing.then(async () => {
      if (askDocker) {
        try {
          ;[containers, swarm] = await Promise.all([docker.containers(), readSwarm()])
          // Look up images that are new to us; forget the ones nothing runs any more.
          const inUse = new Set(containers.map((c) => c.ImageID))
          for (const id of images.keys()) if (!inUse.has(id)) images.delete(id)
          // One image the daemon will not describe is asked about again next time, and holds nothing up.
          await Promise.all([...inUse].filter((id) => !images.has(id)).map((id) => docker.image(id).then((info) => void images.set(id, info), () => {})))
          problem = null
        } catch (e) {
          // Keep listing the stacks with what was last known, rather than freezing with the daemon.
          problem = `Docker is not answering, so the status shown may be out of date. (${(e as Error).message})`
        }
      }
      const seen: typeof tracked = new Map()
      const stacks = buildStacks(await files.scan(stacksDir, cache), containers, self, swarm, { images, remotes, updating, tracked: seen, hideStopped })
      tracked = seen
      const fresh: Snapshot = { manager: !!swarm, problem, updates: { checking: !!checking, checkedAt, everyHours }, stacks }
      const json = JSON.stringify(fresh)
      if (json !== snapshotJson) {
        snapshot = fresh
        snapshotJson = json
        emitter.emit('stacks', fresh)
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
  // stack) and re-list Docker every 10 s to keep "Up 5 minutes" fresh and to see swarm tasks change
  // on other nodes, which send no events here. Switch to fs.watch if the stat load ever matters;
  // polling was chosen because it also works on network and VM mounts.
  let watchers = 0
  let poll: NodeJS.Timeout | undefined
  let tick = 0
  async function* watch(signal: AbortSignal): AsyncGenerator<Snapshot> {
    if (watchers++ === 0) poll = setInterval(() => refresh(++tick % 5 === 0).catch(() => {}), 2000)
    try {
      const changes = on(emitter, 'stacks', { signal })
      yield await refresh()
      for await (const [next] of changes) yield next
    } catch (e) {
      if (!signal.aborted) throw e
    } finally {
      if (--watchers === 0) clearInterval(poll)
    }
  }

  async function find(name: string): Promise<Stack> {
    const stack = (await refresh()).stacks.find((s) => s.name === name)
    if (!stack) throw new EngineError('NOT_FOUND', `There is no stack called "${name}"`)
    return stack
  }
  async function findManaged(name: string): Promise<Stack & { dir: string }> {
    const stack = await find(name)
    if (!stack.managed || !stack.dir) throw new EngineError('BAD_REQUEST', `"${name}" is not managed by DockGUI, so it cannot be edited`)
    return stack as Stack & { dir: string }
  }
  /** Who runs a command, and the stack's `.env`: names for the record, values only for steps that export them. */
  async function metaFor(stack: Stack, user: string): Promise<Meta> {
    const env = stack.managed ? (await files.read(stacksDir, stack.name)).env : ''
    return { stack: stack.name, user, envNames: envNames(env), env: exportedEnv(env) }
  }
  const targetOf = (stack: Stack, mode: Mode = stack.mode): Target => ({
    name: stack.name,
    dir: stack.dir,
    managed: stack.managed,
    mode,
    composeFile: stack.composeFile,
    services: stack.services.filter((s) => s.instances.some((i) => i.node) || s.replicas !== null).map((s) => s.name),
  })
  /**
   * Queue commands behind whatever the stack is doing, and refresh when they are through.
   * With hooks around them: the commands wait for the first one's answer and do not run without
   * its yes. The second one is told how the commands ended; it is not called if they never ran.
   */
  const queue = (stack: string, plan: Step[], meta: Meta, around?: { pre?: HookBody; post?: HookBody }) =>
    runner
      .enqueue(stack, async () => {
        const { urls, timeoutMs } = hooks // as set when the commands' turn comes
        const pre = around?.pre && urls[around.pre.event]
        if (pre && (await callHook(runner, pre, around.pre!, timeoutMs, meta)).exitCode !== 0) return
        const exitCode = (await runner.execAll(plan, meta))?.exitCode ?? 0
        const post = around?.post && urls[around.post.event]
        if (post) await callHook(runner, post, { ...around.post!, ok: exitCode === 0, exit_code: exitCode, time: new Date().toISOString() }, timeoutMs, meta)
      })
      .catch(() => {})
      .then(() => {
        images.clear() // a pull can give an image we already know a new digest
        return refresh().catch(() => {})
      })

  // ---- files ----

  /** On a swarm manager a new stack is a swarm stack unless told otherwise. */
  async function create(name: string, mode?: Mode): Promise<void> {
    const { manager } = await refresh()
    if (mode === 'swarm' && !manager) throw new EngineError('BAD_REQUEST', 'This host is not a swarm manager, so every stack is deployed with Compose')
    await files.create(stacksDir, name, manager ? (mode ?? 'swarm') : null).catch((e) => {
      throw e.code === 'EEXIST' ? new EngineError('CONFLICT', `A folder called "${name}" already exists`) : e
    })
    await refresh(false)
  }

  async function validate(name: string, user: string): Promise<Validation> {
    const stack = await findManaged(name)
    // Read-only, so it does not wait in the stack's queue.
    const result = await runner.exec(steps('validate', targetOf(stack))[0]!, await metaFor(stack, user))
    return parseValidation(result.exitCode!, result.output)
  }

  async function save(name: string, next: { compose: string; env: string }, user: string) {
    await findManaged(name)
    const written: StackFiles = await files.write(stacksDir, name, next)
    await refresh(false)
    return { files: written, validation: await validate(name, user) }
  }

  // ---- deploy mode ----

  /**
   * Choose how a stack is deployed, or confirm a guess. Only on a swarm manager, and only while
   * nothing of the stack is running.
   */
  async function setMode(name: string, mode: Mode, user: string): Promise<void> {
    const stack = await findManaged(name)
    if (!snapshot.manager) throw new EngineError('BAD_REQUEST', 'This host is not a swarm manager, so every stack is deployed with Compose')
    if (stack.self) throw new EngineError('BAD_REQUEST', 'DockGUI cannot do this to its own stack. Use the docker CLI on the host.')
    if (mode !== stack.mode || (stack.deployedAs && stack.deployedAs !== mode)) {
      if (stack.status === 'running' || stack.status === 'partial')
        throw new EngineError('CONFLICT', 'Stop the stack before changing how it is deployed')
      if (stack.deployedAs === 'compose') {
        // Stopped Compose containers are still there. Remove them, as a person switching by hand would.
        const down = steps('delete', targetOf(stack, 'compose'))
        const result = await runner.enqueue(name, async () => runner.execAll(down, await metaFor(stack, user)))
        if (result?.exitCode !== 0) throw new EngineError('CONFLICT', 'The stopped containers could not be removed. The command is in the activity list.')
      }
    }
    await files.writeMarker(stacksDir, name, { mode })
    await refresh()
  }

  /** Choose whether every update check is followed by an update of this stack. */
  async function setAutoUpdate(name: string, enabled: boolean): Promise<void> {
    await findManaged(name)
    await files.writeMarker(stacksDir, name, { autoUpdate: enabled })
    await refresh(false)
  }

  // ---- actions ----

  /** Queue an action and return at once; progress is in the activity stream. */
  async function act(name: string, action: Exclude<Action, 'validate'>, user: string): Promise<void> {
    const stack = await find(name)
    const deploying = action === 'deploy' || action === 'update'
    if (deploying && stack.deployedAs && stack.deployedAs !== stack.mode)
      throw new EngineError('CONFLICT', `Docker is running this as a ${stack.deployedAs} stack. Stop it before deploying it as ${stack.mode}.`)
    // Deploys use the chosen mode. Everything else acts on what is actually running.
    let plan: Step[]
    try {
      // On its own stack `steps` refuses everything but an update, which it hands to a helper container.
      plan = steps(action, { ...targetOf(stack, deploying ? stack.mode : (stack.deployedAs ?? stack.mode)), ...(stack.self && self ? { self } : {}) })
    } catch (e) {
      throw new EngineError('BAD_REQUEST', (e as Error).message)
    }
    if (action === 'delete') {
      // Nothing deployed means nothing to take down, and a broken compose file must not block deleting.
      if (stack.status === 'down') plan = []
      plan.push({ argv: ['rm', '-r', stack.dir!], cwd: stacksDir })
    }
    // What the hooks are told is the stack as it is now, before anything is done to it.
    const told = (phase: 'pre' | 'post') => (isHookAction(action) ? hookBody(`${phase}_${action}`, stack, containers.filter((c) => stackOf()(c) === name), user, node) : undefined)
    // DockGUI does not live to see the end of its own update, so nothing is told after that one.
    const done = queue(name, plan, await metaFor(stack, user), { pre: told('pre'), post: stack.self ? undefined : told('post') })
    if (action === 'update') {
      // Shown in the UI and to Home Assistant for as long as the update is queued or running.
      updating.add(name)
      void refresh(false).catch(() => {})
      void done.then(() => {
        updating.delete(name)
        return refresh(false).catch(() => {})
      })
    }
  }

  /** Save, validate, and deploy only if the file is valid. */
  async function deploy(name: string, next: { compose: string; env: string }, user: string) {
    const saved = await save(name, next, user)
    if (!saved.validation.ok) return saved
    // Deploying settles a guessed mode: from here on it is the user's choice.
    const stack = await find(name)
    if (snapshot.manager && stack.modeSource !== 'marker') {
      await files.writeMarker(stacksDir, name, { mode: stack.mode })
      await refresh(false)
    }
    await act(name, 'deploy', user)
    return saved
  }

  async function remove(name: string, confirm: string, user: string): Promise<void> {
    if (confirm !== name) throw new EngineError('BAD_REQUEST', 'Type the stack name to confirm')
    await findManaged(name)
    await act(name, 'delete', user)
  }

  /** Change how many replicas a swarm service runs. The next deploy applies the compose file again. */
  async function scale(name: string, service: string, replicas: number, user: string): Promise<void> {
    const stack = await findManaged(name) // an external stack is read-only apart from restart
    if (stack.self) throw new EngineError('BAD_REQUEST', 'DockGUI cannot do this to its own stack. Use the docker CLI on the host.')
    if (stack.services.find((s) => s.name === service)?.replicas == null)
      throw new EngineError('BAD_REQUEST', `"${service}" is not a replicated swarm service that is running, so it cannot be scaled`)
    void queue(name, [scaleStep(targetOf(stack, 'swarm'), service, replicas)], await metaFor(stack, user))
  }

  // ---- images, volumes and networks ----

  // These commands belong to no stack. They run one at a time for the host, under a name no stack can have.
  // ponytail: they do not wait for stack commands, so a cleanup in the middle of a deploy can take a
  // network the deploy has just created, as it can on the command line. Queue them behind every
  // stack's commands if that ever bites.
  const HOST = '/host'
  const hostCommand = (argv: string[], user: string) => void queue(HOST, [{ argv, cwd: '/' }], { stack: null, user })

  /** The stack a container belongs to: as the stack list has it, or else as its labels say. */
  const stackOf = (): StackOf => {
    const listed = new Map(snapshot.stacks.flatMap((s) => s.services.flatMap((v) => v.instances.flatMap((i) => (i.container ? [[i.container, s.name] as const] : [])))))
    return (c) => listed.get(c.Id) ?? c.Labels?.[NAMESPACE] ?? c.Labels?.[PROJECT] ?? null
  }

  // Read afresh on every call, straight from Docker: what may be removed is decided on these lists.
  const objects = {
    images: async () => listImages(...(await Promise.all([docker.images(), docker.containers()])), stackOf()),
    volumes: async () => listVolumes(...(await Promise.all([docker.volumes(), docker.containers()])), stackOf()),
    async networks() {
      // Only a manager can say which services use a swarm's networks; anywhere else Docker replies 503.
      const services = docker.services().catch((e) => ((e as { status?: number }).status === 503 ? null : Promise.reject(e)))
      const [networks, all, swarmServices, { inSwarm }] = await Promise.all([docker.networks(), docker.containers(), services, docker.info()])
      return listNetworks(networks, all, swarmServices, inSwarm, stackOf())
    },
    /** Docker's own totals. Asked for apart from the lists, and each on its own: one that fails leaves the other standing. */
    async imageUsage() {
      const [images, buildCache] = await Promise.all([docker.usage('image').then(imageUsage, () => null), docker.usage('build-cache').then(buildCacheUsage, () => null)])
      return { images, buildCache }
    },
    /** The size of every volume. Slow on a big host, which is why no list waits for it. */
    volumeUsage: async () => volumeUsage(await docker.usage('volume')),

    /**
     * Queue the removal of one image (by ID), volume (by name) or network (by ID) and return at once.
     * Decided on a fresh list: nothing that is in use, nothing of Docker's own, and never with force.
     */
    async remove(kind: 'image' | 'volume' | 'network', id: string, confirm: string, user: string): Promise<void> {
      const found =
        kind === 'image' ? (await objects.images()).find((i) => i.id === id) : kind === 'volume' ? (await objects.volumes()).find((v) => v.name === id) : (await objects.networks()).find((n) => n.id === id)
      if (!found) throw new EngineError('NOT_FOUND', `This host has no ${kind} "${id}"`)
      const name = 'name' in found ? found.name : (found.tags[0] ?? id.slice(7, 19))
      if (!found.remove)
        throw new EngineError('CONFLICT', found.usedBy.length ? `${name} is in use by ${found.usedBy.map((u) => u.name).join(', ')}` : `DockGUI does not remove "${name}". Use the docker CLI on the host.`)
      // Removing a volume destroys data, so its name has to be typed, as for deleting a stack. Not for an
      // anonymous one: its name is 64 random characters, and the cleanup takes such volumes unasked as well.
      if ('anonymous' in found && !found.anonymous && confirm !== id) throw new EngineError('BAD_REQUEST', 'Type the volume name to confirm')
      hostCommand(found.remove, user)
    },
    /** Queue one of Docker's own cleanups. What it takes is Docker's decision when it runs. */
    cleanUp: async (kind: PruneKind, user: string): Promise<void> => hostCommand(CLEANUPS[kind], user),
  }

  // ---- update checks ----

  const cacheFile = opts.dataDir ? path.join(opts.dataDir, 'update-checks.json') : null
  if (cacheFile)
    try {
      const saved = JSON.parse(await fs.readFile(cacheFile, 'utf8'))
      if (saved?.remotes && typeof saved.remotes === 'object') remotes = saved.remotes
      checkedAt = typeof saved?.checkedAt === 'number' ? saved.checkedAt : null
    } catch {} // no cache yet, or one we cannot read: start over

  /**
   * Ask the registries what every tag in use points to now. Pulls and deploys nothing, except for
   * the stacks that are set to update themselves: those are updated if a newer image was found.
   * One image that cannot be checked is recorded as failed and does not stop the others.
   */
  function checkUpdates(): Promise<void> {
    checking ??= (async () => {
      try {
        images.clear()
        await refresh() // also tells watchers that a check has started
        const { insecureRegistries } = await docker.info().catch(() => ({ insecureRegistries: [] as string[] }))
        const registry = createRegistry({ credentials: await loadCredentials(), insecure: insecureRegistries })
        const next: Remotes = {}
        const todo = [...tracked]
        // ponytail: four requests at a time, each with its own time limit. Raise it if a host
        // with hundreds of images ever takes too long; registries limit by request count, not speed.
        await Promise.all(
          Array.from({ length: 4 }, async () => {
            for (let job = todo.pop(); job; job = todo.pop()) {
              const [key, { image, digests }] = job
              const before = remotes[key]
              try {
                const ref = parseImage(image)!
                const head = await registry.head(ref)
                // An index is fetched once per digest, and only if the plain comparison says "update":
                // it settles whether an image pulled by a platform's digest is the current one after all.
                let children = before?.digest === head.digest ? before.children : []
                if (head.index && !digests.has(head.digest) && !children.length) children = await registry.children(ref, head.digest).catch(() => [])
                next[key] = { digest: head.digest, children, checkedAt: Date.now(), error: null }
              } catch (e) {
                next[key] = { digest: null, children: [], checkedAt: Date.now(), error: (e as Error).message }
              }
            }
          }),
        )
        remotes = next
        checkedAt = Date.now()
        if (cacheFile) await fs.mkdir(path.dirname(cacheFile), { recursive: true }).then(() => fs.writeFile(cacheFile, JSON.stringify({ checkedAt, remotes })))
      } finally {
        checking = null
        await refresh(false).catch(() => {})
      }
      // Only after a check that went through, and once watchers have been told it is over.
      // Queued like a press on Update, so nothing here waits for the update itself.
      // ponytail: an update that leaves the newer image waiting (the pull fails, say) is tried again
      // at every check. Give up after a few tries if that ever fills the activity list.
      for (const s of (await refresh(false)).stacks)
        if (autoUpdateDue(s)) await act(s.name, 'update', AUTO_UPDATE).catch((e) => console.error(`Could not update ${s.name} after the update check: ${(e as Error).message}`))
    })()
    return checking
  }

  // On its own schedule, whether or not a browser is open. A fresh start waits a little, so that
  // restarts in a row do not each ask every registry.
  let nextCheck: NodeJS.Timeout | undefined
  const scheduleCheck = (inMs: number) => {
    if (!everyHours || closing.signal.aborted) return
    nextCheck = setTimeout(() => void checkUpdates().catch(() => {}).finally(() => scheduleCheck(everyHours * 3_600_000)), inMs)
    nextCheck.unref()
  }
  const firstCheck = () => scheduleCheck(Math.max(Math.min(30_000, everyHours * 1_800_000), (checkedAt ?? 0) + everyHours * 3_600_000 - Date.now()))
  firstCheck()

  /** Take new settings while running: how often to check, whether stopped stacks keep quiet about updates, and the hooks. */
  async function configure(next: { updateCheckHours: number; hideStoppedUpdates: boolean; hooks: Hooks }): Promise<void> {
    hideStopped = next.hideStoppedUpdates
    hooks = next.hooks
    if (next.updateCheckHours !== everyHours) {
      everyHours = next.updateCheckHours
      clearTimeout(nextCheck)
      firstCheck()
    }
    await refresh(false)
  }

  // ---- logs ----

  /**
   * The containers on this host whose logs belong to a stack: those of its current instances, plus
   * the ones swarm keeps from earlier tasks, so the history does not end at the last restart.
   */
  // ponytail: tasks on other swarm nodes have no container here, so their logs are not shown.
  // That needs the agent (or the service-logs API), like the terminal does.
  function logSources(stack: Stack) {
    const current = stack.services.flatMap((s) => s.instances.filter((i) => i.container).map((i) => ({ id: i.container!, name: i.name, service: s.name, state: i.state })))
    const known = new Set(current.map((c) => c.id))
    const earlier = containers
      .filter((c) => c.Labels?.[NAMESPACE] === stack.name && !known.has(c.Id))
      .map((c) => {
        // "stack_web.1.<task id>" → service "web", name "web.1"
        const task = (c.Labels?.['com.docker.swarm.task.name'] ?? '').replace(`${stack.name}_`, '').replace(/\.[^.]+$/, '')
        return { id: c.Id, name: task, service: task.replace(/\.[^.]+$/, ''), state: c.State }
      })
    return [...current, ...earlier]
  }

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
      logSources(stack).map(async (c) => {
        const lines: LogLine[] = []
        let received = 0
        try {
          for await (const l of docker.logs(c.id, { tail })) {
            received++
            if (!before || l.ts < before) lines.push({ ...l, service: c.service, instance: c.name })
          }
        } catch {} // the container went away or Docker gave no answer; show what the others have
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
      const stack = snapshot.stacks.find((s) => s.name === name)
      for (const c of stack ? logSources(stack) : []) {
        // A stopped container is read once (for lines written just before it stopped), then left alone.
        if (reading.has(c.id) || (seen.has(c.id) && c.state !== 'running')) continue
        reading.add(c.id)
        seen.add(c.id)
        void (async () => {
          const from = newest.get(c.id) ?? since
          try {
            for await (const l of docker.logs(c.id, { follow: true, since: from ?? undefined, signal })) {
              if (from && l.ts <= from) continue
              newest.set(c.id, l.ts)
              pending.push({ ...l, service: c.service, instance: c.name })
            }
          } catch {}
          // The stream ends when the container stops. Look again shortly, in case it restarted.
          await sleep(1000, undefined, { signal }).catch(() => {})
          reading.delete(c.id)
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

  /** A shell in a container of a stack. Only containers on this host: a task on another node has none here. */
  async function exec(containerId: string, size: { cols: number; rows: number }) {
    const known = (await refresh()).stacks.some((s) => s.services.some((v) => v.instances.some((i) => i.container === containerId)))
    if (!known) throw new EngineError('NOT_FOUND', 'That container does not belong to a stack on this host')
    return docker.exec(containerId, SHELL, size)
  }

  await refresh()

  return {
    stacksDir,
    stacks: async () => (await refresh()).stacks,
    /** Whether this host is a swarm manager, and whether Docker is answering. */
    host: async () => {
      const { manager, problem } = await refresh()
      return { manager, problem }
    },
    node,
    /** The latest snapshot, and a call on every later one. Unlike `watch`, this starts no polling. */
    snapshot: () => snapshot,
    onChange(listener: (snapshot: Snapshot) => void) {
      emitter.on('stacks', listener)
      return () => void emitter.off('stacks', listener)
    },
    checkUpdates,
    configure,
    watch,
    files: async (name: string) => (await findManaged(name), files.read(stacksDir, name)),
    create,
    save,
    validate,
    setMode,
    setAutoUpdate,
    deploy,
    act,
    remove,
    scale,
    objects,
    logHistory,
    followLogs,
    exec,
    activity: runner,
    close: () => {
      closing.abort()
      clearTimeout(soon)
      clearTimeout(nextCheck)
      clearInterval(poll)
    },
  }
}
