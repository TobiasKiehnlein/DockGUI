// Pure: turn what is on disk and what Docker runs into the stack → service → instance model.
import { parse } from 'yaml'
import type { Instance, Service, Stack } from '../schema.ts'

/** The fields of Docker's container list that DockGUI uses. */
export type Container = {
  Id: string
  Names: string[]
  Image: string
  State: string
  Status: string
  Labels: Record<string, string> | null
  Ports: { PublicPort?: number }[] | null // null, not empty, for some stopped containers
}

export type StackDir = { name: string; dir: string; composeFile: string; version: string; compose: string }
export type Mount = { Source: string; Destination: string }

const PROJECT = 'com.docker.compose.project'
const SERVICE = 'com.docker.compose.service'
const WORKDIR = 'com.docker.compose.project.working_dir'

type Declared = { services: { name: string; image: string }[]; relativeBinds: string[] }

/** Read what the compose file declares. Display only; the file is never rewritten. */
export function declared(composeText: string): Declared {
  let doc: any
  try {
    doc = parse(composeText, { merge: true })
  } catch {
    return { services: [], relativeBinds: [] }
  }
  const out: Declared = { services: [], relativeBinds: [] }
  const services = doc && typeof doc.services === 'object' && doc.services ? doc.services : {}
  for (const [name, svc] of Object.entries<any>(services)) {
    out.services.push({ name, image: typeof svc?.image === 'string' ? svc.image : '' })
    for (const v of Array.isArray(svc?.volumes) ? svc.volumes : []) {
      // short syntax "./data:/data[:ro]", long syntax { type: bind, source: ./data }
      const source = typeof v === 'string' ? (v.includes(':') ? v.split(':')[0]! : '') : v?.type === 'bind' ? String(v.source ?? '') : ''
      if (/^\.\.?(\/|$)/.test(source)) out.relativeBinds.push(source)
    }
  }
  return out
}

/** Where a path inside DockGUI's container lives on the host, or null if no mount covers it. */
export function mapToHost(mounts: Mount[], dir: string): string | null {
  const covering = mounts
    .filter((m) => dir === m.Destination || dir.startsWith(m.Destination.replace(/\/?$/, '/')))
    .sort((a, b) => b.Destination.length - a.Destination.length)[0]
  return covering ? covering.Source + dir.slice(covering.Destination.replace(/\/$/, '').length) : null
}

export type Self = { id: string; stacksDir: string; hostStacksDir: string | null }

function toInstance(c: Container): Instance {
  const ports = [...new Set((c.Ports ?? []).map((p) => p.PublicPort).filter((p): p is number => !!p))].sort((a, b) => a - b)
  return { id: c.Id, name: (c.Names[0] ?? c.Id.slice(0, 12)).replace(/^\//, ''), state: c.State, status: c.Status, ports }
}

function summarise(services: Service[]): Pick<Stack, 'status' | 'running' | 'services'> {
  services.sort((a, b) => a.name.localeCompare(b.name))
  const running = services.filter((s) => s.instances.some((i) => i.state === 'running')).length
  const created = services.some((s) => s.instances.length)
  const status = !created ? 'down' : running === services.length ? 'running' : running ? 'partial' : 'stopped'
  return { status, running, services }
}

/** `self` is set only when DockGUI runs in a container. */
export function buildStacks(dirs: StackDir[], containers: Container[], self: Self | null): Stack[] {
  const pathDiffers = !!self && self.hostStacksDir !== self.stacksDir
  const hostDir = (d: StackDir) => (self?.hostStacksDir ? `${self.hostStacksDir}/${d.name}` : null)

  // Group containers by compose project. A project belongs to a folder if it has the folder's name
  // or was started from that folder (a compose file can set its own `name:`).
  const byStack = new Map<string, Container[]>()
  const external = new Map<string, Container[]>()
  for (const c of containers) {
    const project = c.Labels?.[PROJECT]
    if (!project) continue
    const workdir = c.Labels?.[WORKDIR]
    const owner = dirs.find((d) => d.name === project || (workdir && (workdir === d.dir || workdir === hostDir(d))))
    const group = owner ? byStack : external
    const key = owner?.name ?? project
    group.set(key, [...(group.get(key) ?? []), c])
  }

  const toServices = (cs: Container[], declaredServices: { name: string; image: string }[]): Service[] => {
    const services = new Map<string, Service>(declaredServices.map((s) => [s.name, { ...s, instances: [] }]))
    for (const c of cs) {
      const name = c.Labels?.[SERVICE] ?? toInstance(c).name
      const svc = services.get(name) ?? { name, image: c.Image, instances: [] }
      svc.image = c.Image
      svc.instances.push(toInstance(c))
      services.set(name, svc)
    }
    return [...services.values()]
  }
  const isSelf = (cs: Container[]) => !!self && cs.some((c) => c.Id.startsWith(self.id))

  const managed = dirs.map((d): Stack => {
    const cs = byStack.get(d.name) ?? []
    const decl = declared(d.compose)
    const warnings =
      pathDiffers && decl.relativeBinds.length
        ? [
            `This stack uses relative bind mounts (${[...new Set(decl.relativeBinds)].join(', ')}). ` +
              `DockGUI sees the stacks folder at ${self!.stacksDir}, but ` +
              (self!.hostStacksDir ? `on the host it is ${self!.hostStacksDir}` : 'it is not mounted from the host') +
              `, so Docker would resolve them to the wrong place. Mount the stacks folder at the same path on both sides, or use absolute paths.`,
          ]
        : []
    return {
      name: d.name,
      managed: true,
      self: isSelf(cs),
      dir: d.dir,
      composeFile: d.composeFile,
      version: d.version,
      warnings,
      ...summarise(toServices(cs, decl.services)),
    }
  })

  const externals = [...external].map(
    ([name, cs]): Stack => ({
      name,
      managed: false,
      self: isSelf(cs),
      dir: cs[0]?.Labels?.[WORKDIR] ?? null,
      composeFile: null,
      version: null,
      warnings: [],
      ...summarise(toServices(cs, [])),
    }),
  )

  const byName = (a: Stack, b: Stack) => a.name.localeCompare(b.name)
  return [...managed.sort(byName), ...externals.sort(byName)]
}
