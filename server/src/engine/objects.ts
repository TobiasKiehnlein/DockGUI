// Pure: the images, volumes and networks Docker holds, who uses each, and what a removal or a
// cleanup would take. The rules are Docker's own, read off real daemons (docs/design.md).
import type { Holder, Image, Network, PruneKind, Usage, Volume } from '../schema.ts'
import { containerName, NAMESPACE, PROJECT, type Container, type SwarmService } from './model.ts'

// The fields of Docker's lists that DockGUI uses.
export type RawImage = { Id: string; RepoTags?: string[] | null; RepoDigests?: string[] | null; Size: number; Created: number; dangling: boolean }
export type RawVolume = { Name: string; Driver: string; CreatedAt?: string; Labels?: Record<string, string> | null }
export type RawNetwork = {
  Id: string
  Name: string
  Driver: string
  Scope: string
  Created?: string
  Ingress?: boolean
  Labels?: Record<string, string> | null
  IPAM?: { Config?: { Subnet?: string }[] | null } | null
}

/** The cleanup buttons, as the commands they run. Never forced, and none takes named volumes or containers. */
export const CLEANUPS: Record<PruneKind, string[]> = {
  'images-dangling': ['docker', 'image', 'prune', '-f'], // -f only skips the CLI's own "are you sure?"
  'images-unused': ['docker', 'image', 'prune', '-a', '-f'],
  'build-cache': ['docker', 'builder', 'prune', '-f'],
  volumes: ['docker', 'volume', 'prune', '-f'],
  networks: ['docker', 'network', 'prune', '-f'],
}

/** The stack a container belongs to, as the stack list names it. */
export type StackOf = (c: Container) => string | null

const ANONYMOUS = 'com.docker.volume.anonymous' // Docker's own mark, and what `docker volume prune` goes by
const OWN_NETWORKS = ['bridge', 'host', 'none', 'ingress', 'docker_gwbridge']
const RUNNING = ['running', 'paused', 'restarting'] // states in which a container is attached to its networks
// Docker lets a network be called "-x". Nothing that could be read as an option reaches the CLI.
const PLAIN = /^[a-zA-Z0-9][\w.:/@-]*$/
const rm = (kind: 'image' | 'volume' | 'network', names: string[]) => (names.length && names.every((n) => PLAIN.test(n)) ? ['docker', kind, 'rm', ...names] : null)

const labelled = (labels: Record<string, string> | null | undefined) => labels?.[PROJECT] ?? labels?.[NAMESPACE] ?? null
const when = (iso: string | undefined) => (iso && !Number.isNaN(Date.parse(iso)) ? Date.parse(iso) : null)
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name)
const holders = (containers: Container[], stackOf: StackOf): Holder[] =>
  containers.map((c) => ({ name: containerName(c), stack: stackOf(c), running: RUNNING.includes(c.State), service: false })).sort(byName)

/** Largest first. A stopped container uses its image as much as a running one: Docker removes neither. */
export function listImages(raw: RawImage[], containers: Container[], stackOf: StackOf): Image[] {
  return raw
    .map((i): Image => {
      const names = (i.RepoTags ?? []).filter((t) => t !== '<none>:<none>').sort() // Docker gives them in no particular order
      const usedBy = holders(containers.filter((c) => c.ImageID === i.Id), stackOf)
      return {
        id: i.Id,
        // The containerd image store also lists names with a digest: "nginx:alpine@sha256:…" beside
        // "nginx:alpine" for an image a swarm pulled, and "nginx@sha256:…" for one pulled by digest, which is no tag.
        tags: [...new Set(names.map((t) => t.replace(/@sha256:.*$/, '')).filter((t) => /:[^/]+$/.test(t)))],
        repos: [...new Set((i.RepoDigests ?? []).map((d) => d.replace(/@.*$/, '')))],
        dangling: i.dangling,
        size: i.Size,
        created: i.Created * 1000,
        usedBy,
        // By every name: Docker refuses an ID, without force, when the names are in more than one repository.
        remove: usedBy.length ? null : rm('image', names.length ? names : [i.Id]),
        prunedBy: usedBy.length ? [] : i.dangling ? ['images-dangling', 'images-unused'] : ['images-unused'],
      }
    })
    .sort((a, b) => b.size - a.size || a.id.localeCompare(b.id))
}

/** Named volumes first. Only anonymous ones are ever removed in bulk. */
export function listVolumes(raw: RawVolume[], containers: Container[], stackOf: StackOf): Volume[] {
  return raw
    .map((v): Volume => {
      const usedBy = holders(containers.filter((c) => c.Mounts?.some((m) => m.Type === 'volume' && m.Name === v.Name)), stackOf)
      const anonymous = ANONYMOUS in (v.Labels ?? {})
      return {
        name: v.Name,
        driver: v.Driver,
        created: when(v.CreatedAt),
        stack: labelled(v.Labels),
        anonymous,
        usedBy,
        remove: usedBy.length ? null : rm('volume', [v.Name]),
        prunedBy: anonymous && !usedBy.length ? ['volumes'] : [],
      }
    })
    .sort((a, b) => Number(a.anonymous) - Number(b.anonymous) || byName(a, b))
}

/**
 * `services` is what the swarm runs, or null where this host cannot see that (not a manager).
 * `inSwarm` is whether the host is part of a swarm at all.
 */
export function listNetworks(raw: RawNetwork[], containers: Container[], services: SwarmService[] | null, inSwarm: boolean, stackOf: StackOf): Network[] {
  const uses = (s: SwarmService, n: RawNetwork) =>
    [...(s.Spec.TaskTemplate?.Networks ?? []), ...(s.Spec.Networks ?? [])].some((t) => t.Target === n.Id || t.Target === n.Name) ||
    !!s.Endpoint?.VirtualIPs?.some((v) => v.NetworkID === n.Id)
  return raw
    .map((n): Network => {
      // By name as well: a container that was created but never started has no network ID yet.
      const attached = containers.filter((c) => Object.entries(c.NetworkSettings?.Networks ?? {}).some(([name, at]) => name === n.Name || (!!at?.NetworkID && at.NetworkID === n.Id)))
      const swarm = n.Scope === 'swarm'
      // A service whose tasks all run on other nodes has no container here, but still needs its network.
      const usedBy = [
        ...(swarm ? (services ?? []).filter((s) => uses(s, n)) : []).map((s) => ({ name: s.Spec.Name, stack: s.Spec.Labels?.[NAMESPACE] ?? null, running: true, service: true })).sort(byName),
        ...holders(attached, stackOf),
      ]
      const builtin = OWN_NETWORKS.includes(n.Name) || !!n.Ingress
      const ours = !swarm || services !== null // a swarm's network is a manager's to judge and to remove
      // `docker network prune` counts only what is attached right now: running containers and services.
      // docker_gwbridge has neither, but is in use for as long as the host is part of a swarm.
      const idle = !usedBy.some((u) => u.running) && (n.Name === 'docker_gwbridge' ? !inSwarm : !['bridge', 'host', 'none'].includes(n.Name) && !n.Ingress)
      return {
        id: n.Id,
        name: n.Name,
        driver: n.Driver,
        scope: n.Scope,
        subnets: (n.IPAM?.Config ?? []).flatMap((c) => (c.Subnet ? [c.Subnet] : [])),
        created: when(n.Created),
        stack: labelled(n.Labels),
        builtin,
        usedBy,
        // DockGUI is stricter than Docker here: a stopped container counts too, because it could not start without its network.
        remove: builtin || !ours || usedBy.length ? null : rm('network', [PLAIN.test(n.Name) && raw.filter((o) => o.Name === n.Name).length === 1 ? n.Name : n.Id]),
        prunedBy: ours && idle ? ['networks'] : [],
      }
    })
    .sort(byName)
}

// ---- sizes, from GET /system/df ----

type Totals = { TotalSize?: number; Reclaimable?: number } // Docker 29 adds these up itself
const totals = (t: Totals): Usage => ({ total: t.TotalSize ?? 0, reclaimable: t.Reclaimable ?? 0 })
const sum = (numbers: number[]) => numbers.reduce((a, b) => a + b, 0)

export type ImageDf = { LayersSize?: number; Images?: { Size: number; SharedSize: number; Containers: number }[] | null; ImageUsage?: Totals }
/** Older versions give the parts; they are added up the way `docker system df` does. Null if Docker said nothing. */
export function imageUsage(df: ImageDf): Usage | null {
  if (df.ImageUsage) return totals(df.ImageUsage)
  if (df.LayersSize === undefined) return null
  // What an image in use needs for itself stays; layers it shares are counted once, in the total.
  const kept = sum((df.Images ?? []).filter((i) => i.Containers !== 0 && i.Size >= 0 && i.SharedSize >= 0).map((i) => i.Size - i.SharedSize))
  return { total: df.LayersSize, reclaimable: df.LayersSize - kept }
}

export type BuildCacheDf = { BuildCache?: { Size: number; InUse: boolean; Shared: boolean }[] | null; BuildCacheUsage?: Totals }
export function buildCacheUsage(df: BuildCacheDf): Usage | null {
  if (df.BuildCacheUsage) return totals(df.BuildCacheUsage)
  if (!df.BuildCache) return null
  const own = df.BuildCache.filter((b) => !b.Shared) // shared entries are layers of images, counted there
  const total = sum(own.map((b) => b.Size))
  return { total, reclaimable: total - sum(own.filter((b) => b.InUse).map((b) => b.Size)) }
}

export type VolumeDf = { Volumes?: { Name: string; UsageData?: { Size: number; RefCount: number } | null }[] | null; VolumeUsage?: Totals }
/** The size of every volume Docker could measure. One it could not (-1, or none at all) is left out. */
export function volumeUsage(df: VolumeDf): Usage & { sizes: Record<string, number> } {
  const measured = (df.Volumes ?? []).flatMap((v) => (v.UsageData && v.UsageData.Size >= 0 ? [{ name: v.Name, ...v.UsageData }] : []))
  const sizes = Object.fromEntries(measured.map((v) => [v.name, v.Size]))
  if (df.VolumeUsage) return { ...totals(df.VolumeUsage), sizes }
  return { total: sum(measured.map((v) => v.Size)), reclaimable: sum(measured.filter((v) => v.RefCount === 0).map((v) => v.Size)), sizes }
}
