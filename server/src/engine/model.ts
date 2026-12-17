// Pure: turn what is on disk and what Docker runs into the stack → service → instance model.
import { parse } from 'yaml'
import type { Instance, Mode, Service, Stack } from '../schema.ts'
import { parseImage, repoOf } from './registry.ts'
import { evaluate, trackingKey, type Candidate, type Remotes } from './updates.ts'

/** The fields of Docker's container list that DockGUI uses. */
export type Container = {
  Id: string
  Names: string[]
  Image: string // the name it was created from, or an image ID if that name has moved on
  ImageID: string
  State: string
  Status: string
  Labels: Record<string, string> | null
  Ports: { PublicPort?: number }[] | null // null, not empty, for some stopped containers
  Mounts?: { Type?: string; Name?: string; Source?: string }[] | null
  NetworkSettings?: { Networks?: Record<string, { NetworkID?: string } | null> | null } | null
}

// The fields of the swarm API that DockGUI uses.
export type SwarmService = {
  ID: string
  Spec: {
    Name: string
    Labels?: Record<string, string> | null
    Mode?: { Replicated?: { Replicas?: number }; Global?: object }
    TaskTemplate?: { ContainerSpec?: { Image?: string; Labels?: Record<string, string> | null }; Networks?: { Target?: string }[] | null }
    Networks?: { Target?: string }[] | null // where older versions of Docker kept them
  }
  Endpoint?: { Ports?: { PublishedPort?: number }[] | null; VirtualIPs?: { NetworkID?: string }[] | null }
}
export type SwarmTask = {
  ID: string
  ServiceID: string
  NodeID?: string
  Slot?: number
  CreatedAt: string
  Status: { State: string; Timestamp?: string; Message?: string; Err?: string | null; ContainerStatus?: { ContainerID?: string } }
}
export type SwarmNode = { ID: string; Description?: { Hostname?: string } }
/** What a swarm manager knows. `nodeId` is the node DockGUI runs on. */
export type Swarm = { nodeId: string; services: SwarmService[]; tasks: SwarmTask[]; nodes: SwarmNode[] }

export type StackDir = {
  name: string
  dir: string
  composeFile: string
  version: string // of the compose file and `.env`
  compose: string
  marker: Mode | null // the mode `.dockgui.yaml` names, if it is there
  autoUpdate?: boolean // `.dockgui.yaml` says to install updates unasked
  markerStamp?: string
}
export type Mount = { Source: string; Destination: string }

/** What Docker knows about a local image, as far as update checks need it. */
export type LocalImage = { repoDigests: string[]; labels: Record<string, string> }
/** Everything update checks add to the picture. `tracked` is filled in: reference → digests in use. */
export type UpdateInputs = {
  images: Map<string, LocalImage | null> // by image ID; null if Docker no longer has it
  remotes: Remotes
  updating: Set<string> // stacks with an update queued or running
  hideStopped?: boolean // show no update for a stack that is stopped
  tracked?: Map<string, { image: string; digests: Set<string> }>
}

export const PROJECT = 'com.docker.compose.project'
const SERVICE = 'com.docker.compose.service'
const WORKDIR = 'com.docker.compose.project.working_dir'
export const NAMESPACE = 'com.docker.stack.namespace' // on swarm services and their containers
const STACK_IMAGE = 'com.docker.stack.image' // on swarm services: the image as the compose file names it
const OPT_OUT = 'dockgui.update-check'
const optedOut = (labels: Record<string, string> | null | undefined) => labels?.[OPT_OUT]?.trim().toLowerCase() === 'false'

/** Keys in a compose file that only one of the two deploy modes understands, as paths a person can find. */
export type Signals = { swarm: string[]; compose: string[] }
const COMPOSE_ONLY = ['build', 'container_name', 'depends_on', 'restart', 'network_mode', 'devices']

type DeclaredService = { name: string; image: string; build: boolean }
type Declared = { services: DeclaredService[]; relativeBinds: string[]; signals: Signals }

const entries = (value: unknown): [string, any][] => (value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [])

/** Read what the compose file declares. Display only; the file is never rewritten. */
export function declared(composeText: string): Declared {
  const out: Declared = { services: [], relativeBinds: [], signals: { swarm: [], compose: [] } }
  let doc: any
  try {
    doc = parse(composeText, { merge: true })
  } catch {
    return out
  }
  for (const [name, svc] of entries(doc?.services)) {
    out.services.push({ name, image: typeof svc?.image === 'string' ? svc.image : '', build: svc?.build !== undefined })
    for (const v of Array.isArray(svc?.volumes) ? svc.volumes : []) {
      // short syntax "./data:/data[:ro]", long syntax { type: bind, source: ./data }
      const source = typeof v === 'string' ? (v.includes(':') ? v.split(':')[0]! : '') : v?.type === 'bind' ? String(v.source ?? '') : ''
      if (/^\.\.?(\/|$)/.test(source)) out.relativeBinds.push(source)
    }
    for (const key of COMPOSE_ONLY) if (svc?.[key] !== undefined) out.signals.compose.push(`services.${name}.${key}`)
    if (svc?.deploy?.placement !== undefined) out.signals.swarm.push(`services.${name}.deploy.placement`)
    if (svc?.deploy?.mode === 'global') out.signals.swarm.push(`services.${name}.deploy.mode: global`)
    // deploy.replicas is not a signal: plain Compose honours it.
  }
  for (const [name, net] of entries(doc?.networks)) if (net?.driver === 'overlay') out.signals.swarm.push(`networks.${name}.driver: overlay`)
  for (const kind of ['secrets', 'configs'])
    for (const [name, item] of entries(doc?.[kind])) if (item?.external) out.signals.swarm.push(`${kind}.${name}.external`)
  return out
}

export type ModeSource = Stack['modeSource']

/**
 * How a stack is deployed, and why we think so. The order is the design's:
 * the marker file, then what Docker already runs, then keys only one side understands, then compose.
 */
export function resolveMode(input: { manager: boolean; marker: Mode | null; deployedAs: Mode | null; signals: Signals }): {
  mode: Mode
  source: ModeSource
} {
  if (!input.manager) return { mode: 'compose', source: 'host' } // not a swarm manager: there is no choice
  if (input.marker) return { mode: input.marker, source: 'marker' }
  if (input.deployedAs) return { mode: input.deployedAs, source: 'running' }
  const { swarm, compose } = input.signals
  if (swarm.length && !compose.length) return { mode: 'swarm', source: 'keys' }
  if (compose.length && !swarm.length) return { mode: 'compose', source: 'keys' }
  return { mode: 'compose', source: 'default' }
}

/** Where a path inside DockGUI's container lives on the host, or null if no mount covers it. */
export function mapToHost(mounts: Mount[], dir: string): string | null {
  const covering = mounts
    .filter((m) => dir === m.Destination || dir.startsWith(m.Destination.replace(/\/?$/, '/')))
    .sort((a, b) => b.Destination.length - a.Destination.length)[0]
  return covering ? covering.Source + dir.slice(covering.Destination.replace(/\/$/, '').length) : null
}

export type Self = { id: string; stacksDir: string; hostStacksDir: string | null }

/**
 * Whether a check is followed by an update of this stack: it was asked for, a newer image is waiting,
 * and no update is on its way. Not while the stack is stopped: updating would start it.
 */
export const autoUpdateDue = (s: Stack): boolean =>
  s.autoUpdate && !s.updating && (s.status === 'running' || s.status === 'partial') && s.services.some((v) => v.update?.status === 'available')

export const containerName = (c: Container) => (c.Names[0] ?? c.Id.slice(0, 12)).replace(/^\//, '')
const publishedPorts = (ports: { PublicPort?: number; PublishedPort?: number }[] | null | undefined) =>
  [...new Set((ports ?? []).map((p) => p.PublicPort ?? p.PublishedPort).filter((p): p is number => !!p))].sort((a, b) => a - b)

const fromContainer = (c: Container): Instance => ({
  id: c.Id,
  container: c.Id,
  name: containerName(c),
  state: c.State,
  status: c.Status,
  since: null,
  node: null,
})

/** The newest task of every slot: what swarm is running, or trying to run, right now. */
function currentTasks(tasks: SwarmTask[]): SwarmTask[] {
  const newest = new Map<string, SwarmTask>()
  for (const t of tasks) {
    const slot = `${t.ServiceID}/${t.Slot ?? t.NodeID}` // global services have a task per node instead of slots
    const seen = newest.get(slot)
    if (!seen || t.CreatedAt > seen.CreatedAt) newest.set(slot, t)
  }
  // A slot whose newest task was shut down on purpose (scaled down) is no longer there.
  return [...newest.values()].filter((t) => !(t.Status.State === 'shutdown' || t.Status.State === 'remove' || t.Status.State === 'orphaned'))
}

/** `self` is set only when DockGUI runs in a container, `swarm` only on a swarm manager. */
export function buildStacks(
  dirs: StackDir[],
  containers: Container[],
  self: Self | null,
  swarm: Swarm | null = null,
  updates: UpdateInputs = { images: new Map(), remotes: {}, updating: new Set() },
): Stack[] {
  const pathDiffers = !!self && self.hostStacksDir !== self.stacksDir
  const hostDir = (d: StackDir) => (self?.hostStacksDir ? `${self.hostStacksDir}/${d.name}` : null)

  // Group containers by compose project. A project belongs to a folder if it has the folder's name
  // or was started from that folder (a compose file can set its own `name:`).
  const composeOf = new Map<string, Container[]>()
  const externalCompose = new Map<string, Container[]>()
  for (const c of containers) {
    const project = c.Labels?.[PROJECT]
    if (!project) continue
    const workdir = c.Labels?.[WORKDIR]
    const owner = dirs.find((d) => d.name === project || (workdir && (workdir === d.dir || workdir === hostDir(d))))
    const group = owner ? composeOf : externalCompose
    const key = owner?.name ?? project
    group.set(key, [...(group.get(key) ?? []), c])
  }

  // Group swarm services by the stack they were deployed as.
  const swarmOf = new Map<string, SwarmService[]>()
  for (const s of swarm?.services ?? []) {
    const stack = s.Spec.Labels?.[NAMESPACE]
    if (stack) swarmOf.set(stack, [...(swarmOf.get(stack) ?? []), s])
  }
  const tasks = currentTasks(swarm?.tasks ?? [])
  const hostname = (nodeId?: string) => swarm?.nodes.find((n) => n.ID === nodeId)?.Description?.Hostname ?? nodeId ?? null

  const fromTask = (t: SwarmTask, serviceName: string): Instance => ({
    id: t.ID,
    // Only a container on this node can be reached for logs and exec.
    container: (t.NodeID === swarm!.nodeId && t.Status.ContainerStatus?.ContainerID) || null,
    name: `${serviceName}.${t.Slot ?? hostname(t.NodeID)}`,
    state: t.Status.State,
    status: t.Status.Err || t.Status.Message || '',
    since: t.Status.Timestamp ?? null,
    node: hostname(t.NodeID),
  })

  /** The image a Compose container runs, as an update check sees it. */
  const composeCandidate = (c: Container, written?: DeclaredService): Candidate => {
    // Docker shows an image ID in place of the name once the tag points elsewhere; the compose file still has the name.
    const image = parseImage(c.Image) || !written?.image || written.image.includes('$') ? c.Image : written.image
    const ref = parseImage(image)
    const info = updates.images.get(c.ImageID)
    // An image can carry digests from several repositories; only this one's say anything about this tag.
    const repoDigests = (info?.repoDigests ?? []).flatMap((d) => {
      const other = parseImage(d)
      return ref && other?.digest && repoOf(other) === repoOf(ref) ? [other.digest] : []
    })
    return {
      image,
      // The classic image store keeps the digest an image was pulled as in RepoDigests. The containerd
      // store names the image by that digest, and forgets the image once its tag has moved on.
      digests: [...new Set([...repoDigests, c.ImageID])],
      // The classic store has no digest for an image built here. The containerd store has, so the
      // compose file's `build:` and the labels Compose puts on what it builds have to tell.
      local: !!written?.build || (!!info && (repoDigests.length === 0 || PROJECT in info.labels)),
      optedOut: optedOut(c.Labels),
    }
  }
  /** The image a swarm service runs. Swarm pins the tag to the digest it resolved when the service was deployed. */
  const swarmCandidate = (s: SwarmService): Candidate => {
    const spec = s.Spec.TaskTemplate?.ContainerSpec
    const pinned = parseImage(spec?.Image ?? '')?.digest
    const here = containers.filter((c) => c.Labels?.['com.docker.swarm.service.id'] === s.ID).map((c) => c.ImageID)
    return {
      image: s.Spec.Labels?.[STACK_IMAGE] ?? (spec?.Image ?? '').replace(/@sha256:.*$/, ''),
      digests: pinned ? [pinned] : [...new Set(here)],
      local: false,
      optedOut: optedOut(s.Spec.Labels) || optedOut(spec?.Labels),
    }
  }

  /** Declared services first, then filled with what runs: compose containers and swarm tasks. */
  const toServices = (stack: string, declaredServices: DeclaredService[]): Service[] => {
    const blank = (name: string, image: string): Service => ({ name, image, ports: [], replicas: null, update: null, instances: [] })
    const services = new Map<string, Service>(declaredServices.map((s) => [s.name, blank(s.name, s.image)]))
    const candidates = new Map<string, Candidate[]>()
    const get = (name: string, image: string, candidate: Candidate) => {
      const svc = services.get(name) ?? blank(name, image)
      services.set(name, svc)
      candidates.set(name, [...(candidates.get(name) ?? []), candidate])
      return svc
    }
    for (const c of composeOf.get(stack) ?? externalCompose.get(stack) ?? []) {
      const name = c.Labels?.[SERVICE] ?? containerName(c)
      const svc = get(name, c.Image, composeCandidate(c, declaredServices.find((d) => d.name === name)))
      svc.image = c.Image
      svc.ports = publishedPorts([...svc.ports.map((PublicPort) => ({ PublicPort })), ...(c.Ports ?? [])])
      svc.instances.push(fromContainer(c))
    }
    for (const s of swarmOf.get(stack) ?? []) {
      const name = s.Spec.Name.startsWith(`${stack}_`) ? s.Spec.Name.slice(stack.length + 1) : s.Spec.Name
      const image = (s.Spec.TaskTemplate?.ContainerSpec?.Image ?? '').replace(/@sha256:.*$/, '') // the tag, without the pinned digest
      const svc = get(name, image, swarmCandidate(s))
      svc.image = image
      svc.ports = publishedPorts(s.Endpoint?.Ports)
      svc.replicas = s.Spec.Mode?.Replicated ? (s.Spec.Mode.Replicated.Replicas ?? 1) : null
      svc.instances.push(...tasks.filter((t) => t.ServiceID === s.ID).map((t) => fromTask(t, name)))
    }
    for (const svc of services.values()) {
      svc.instances.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
      const running = candidates.get(svc.name) ?? []
      svc.update = evaluate(running, updates.remotes)
      // Tell the checker which tags to ask the registries about, and what is in use under each.
      for (const c of running) {
        const key = !c.optedOut && !c.local ? trackingKey(c.image) : null
        if (!key || !updates.tracked) continue
        const entry = updates.tracked.get(key) ?? { image: c.image, digests: new Set<string>() }
        for (const d of c.digests) entry.digests.add(d)
        updates.tracked.set(key, entry)
      }
    }
    return [...services.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  const deployedAs = (stack: string): Mode | null => (swarmOf.has(stack) ? 'swarm' : composeOf.has(stack) || externalCompose.has(stack) ? 'compose' : null)

  function summarise(stack: string, services: Service[]): Pick<Stack, 'status' | 'running' | 'services' | 'deployedAs'> {
    const running = services.filter((s) => s.instances.some((i) => i.state === 'running')).length
    const as = deployedAs(stack)
    // A swarm stack with nothing running is still deployed (failing, pending or scaled to zero), not stopped.
    const status = !as ? 'down' : running === services.length ? 'running' : running || as === 'swarm' ? 'partial' : 'stopped'
    // Told to keep quiet about stopped stacks. The newer image stays known and its tag is still asked about,
    // so the update shows again the moment the stack runs.
    // ponytail: a stack that is stopped only for a moment (a restart, a reboot) hides its update and shows it again,
    // which Home Assistant takes for a new update. Hide only after a minute if automations fire on that.
    if (updates.hideStopped && status === 'stopped') for (const s of services) if (s.update?.status === 'available') s.update.status = 'hidden'
    return { status, running, services, deployedAs: as }
  }
  const isSelf = (stack: string) =>
    !!self && [...(composeOf.get(stack) ?? externalCompose.get(stack) ?? []), ...containers.filter((c) => c.Labels?.[NAMESPACE] === stack)].some((c) => c.Id.startsWith(self.id))

  const managed = dirs.map((d): Stack => {
    const decl = declared(d.compose)
    const { mode, source } = resolveMode({ manager: !!swarm, marker: d.marker, deployedAs: deployedAs(d.name), signals: decl.signals })
    const summary = summarise(d.name, toServices(d.name, decl.services))
    const warnings: string[] = []
    if (pathDiffers && decl.relativeBinds.length)
      warnings.push(
        `This stack uses relative bind mounts (${[...new Set(decl.relativeBinds)].join(', ')}). ` +
          `DockGUI sees the stacks folder at ${self!.stacksDir}, but ` +
          (self!.hostStacksDir ? `on the host it is ${self!.hostStacksDir}` : 'it is not mounted from the host') +
          `, so Docker would resolve them to the wrong place. Mount the stacks folder at the same path on both sides, or use absolute paths.`,
      )
    if (!swarm && d.marker === 'swarm') warnings.push('This stack is marked as a swarm stack, but this host is not a swarm manager, so it is deployed with Compose here.')
    if (swarm && mode === 'swarm' && decl.signals.compose.length)
      warnings.push(`This stack is set to swarm, but its file uses keys that only Compose understands: ${decl.signals.compose.join(', ')}. Swarm ignores them.`)
    if (swarm && mode === 'compose' && decl.signals.swarm.length)
      warnings.push(`This stack is set to compose, but its file uses keys meant for swarm: ${decl.signals.swarm.join(', ')}. Compose ignores or rejects them.`)
    if (summary.deployedAs && summary.deployedAs !== mode)
      warnings.push(`This stack is set to ${mode}, but Docker is running it as a ${summary.deployedAs === 'swarm' ? 'swarm stack' : 'Compose project'}. Stop it before deploying it the other way.`)
    return { name: d.name, managed: true, self: isSelf(d.name), dir: d.dir, composeFile: d.composeFile, version: d.version, mode, modeSource: source, warnings, updating: updates.updating.has(d.name), autoUpdate: !!d.autoUpdate, ...summary }
  })

  const folders = new Set(dirs.map((d) => d.name))
  const externalNames = [...new Set([...externalCompose.keys(), ...swarmOf.keys()])].filter((name) => !folders.has(name))
  const externals = externalNames.map((name): Stack => {
    const summary = summarise(name, toServices(name, []))
    return {
      name,
      managed: false,
      self: isSelf(name),
      dir: externalCompose.get(name)?.[0]?.Labels?.[WORKDIR] ?? null,
      composeFile: null,
      version: null,
      mode: summary.deployedAs!,
      modeSource: 'running',
      warnings: [],
      updating: false,
      autoUpdate: false,
      ...summary,
    }
  })

  const byName = (a: Stack, b: Stack) => a.name.localeCompare(b.name)
  return [...managed.sort(byName), ...externals.sort(byName)]
}
