// Pure: is the image a service runs still what its tag points to in the registry?
import type { Service } from '../schema.ts'
import { parseImage, repoOf } from './registry.ts'

/** What a registry said about one tag, or why it could not be asked. Kept in the data folder. */
export type Remote = {
  digest: string | null
  children: string[] // if the digest is an index: the per-platform manifests it lists
  checkedAt: number
  error: string | null
}
/** By tracked reference, "registry/repository:tag". */
export type Remotes = Record<string, Remote>

/** One image a service runs. A service has several while its containers differ. */
export type Candidate = {
  image: string // the reference as it was written: "nginx:alpine"
  digests: string[] // what this host knows the running image by
  local: boolean // built here, not pulled
  optedOut: boolean // labelled dockgui.update-check=false
}

export type Update = NonNullable<Service['update']>

/** The key a reference is tracked under, or null if there is nothing to track (pinned, or not a reference). */
export function trackingKey(image: string): string | null {
  const ref = parseImage(image)
  return ref && ref.tag && !ref.digest ? `${repoOf(ref)}:${ref.tag}` : null
}

function one(c: Candidate, remotes: Remotes): Update {
  const base = { image: c.image, detail: '', installed: c.digests[0] ?? null, latest: null, checkedAt: null }
  const skipped = (detail: string): Update => ({ ...base, status: 'skipped', detail })
  if (c.optedOut) return skipped('Opted out with the label dockgui.update-check=false')
  const ref = parseImage(c.image)
  if (!ref) return skipped('The image has no name that could be looked up')
  if (ref.digest) return skipped('Pinned to a digest, so there is nothing newer to find')
  if (c.local) return skipped('Built on this host, not pulled from a registry')
  if (!c.digests.length) return skipped('Nothing on this host tells which image is running')

  const remote = remotes[trackingKey(c.image)!]
  if (!remote) return { ...base, status: 'unchecked' }
  // A check that failed says nothing about the image. It is never shown as an update.
  if (remote.error || !remote.digest) return { ...base, status: 'failed', detail: remote.error ?? 'The registry gave no digest', checkedAt: remote.checkedAt }
  // Compare like with like: Docker records the digest the tag resolved to, which for a multi-platform
  // image is the index. An image pulled by one platform's digest is still current if the index lists it.
  const current = c.digests.some((d) => d === remote.digest || remote.children.includes(d))
  return { ...base, status: current ? 'current' : 'available', installed: current ? remote.digest : base.installed, latest: remote.digest, checkedAt: remote.checkedAt }
}

const RANK: Update['status'][] = ['skipped', 'current', 'unchecked', 'failed', 'available']

/** A service's update state: the most pressing one among the images it runs. Null if it runs none. */
export function evaluate(candidates: Candidate[], remotes: Remotes): Update | null {
  return candidates.map((c) => one(c, remotes)).sort((a, b) => RANK.indexOf(b.status) - RANK.indexOf(a.status))[0] ?? null
}

/** A digest as a person reads it: the tag and the first twelve hex digits, "alpine@1a2b3c4d5e6f". */
export function versionText(image: string, digest: string | null): string {
  const tag = parseImage(image)?.tag ?? 'image'
  return digest ? `${tag}@${digest.replace(/^sha256:/, '').slice(0, 12)}` : `${tag}@unknown`
}
