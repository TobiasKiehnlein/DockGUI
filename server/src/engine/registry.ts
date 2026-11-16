// Asks image registries which digest a tag points to right now. Reads only, over HTTP;
// everything that changes an image still goes through the docker CLI.
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export type ImageRef = { registry: string; repository: string; tag: string | null; digest: string | null }

const NAME = /^[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*$/
const HUB = ['docker.io', 'index.docker.io', 'registry-1.docker.io']

/** Split an image reference the way Docker does. Null if it is not one (an image ID, for instance). */
export function parseImage(image: string): ImageRef | null {
  if (/^(sha256:)?[0-9a-f]{12,64}$/.test(image)) return null // an image ID, not a name
  const at = image.indexOf('@')
  const digest = at < 0 ? null : image.slice(at + 1)
  let rest = at < 0 ? image : image.slice(0, at)
  // The part before the first slash is a registry only if it looks like a host.
  const first = rest.includes('/') ? rest.slice(0, rest.indexOf('/')) : ''
  let registry = 'docker.io'
  if (first.includes('.') || first.includes(':') || first === 'localhost') {
    registry = HUB.includes(first) ? 'docker.io' : first
    rest = rest.slice(first.length + 1)
  }
  const colon = rest.lastIndexOf(':')
  const tag = colon > rest.lastIndexOf('/') ? rest.slice(colon + 1) : null
  let repository = tag === null ? rest : rest.slice(0, colon)
  if (registry === 'docker.io' && !repository.includes('/')) repository = `library/${repository}`
  if (!NAME.test(repository) || (tag !== null && !/^\w[\w.-]{0,127}$/.test(tag)) || (digest !== null && !/^sha256:[0-9a-f]{64}$/.test(digest))) return null
  return { registry, repository, tag: tag ?? (digest ? null : 'latest'), digest }
}

/** `registry/repository`: what two references to the same repository have in common. */
export const repoOf = (ref: ImageRef) => `${ref.registry}/${ref.repository}`

// ---- credentials: the plain `auths` entries of Docker's own config file ----

export type Credentials = Map<string, string> // registry host → base64 of "user:password"

const hostOf = (key: string) => {
  const host = key.replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  return HUB.includes(host) ? 'docker.io' : host
}

/**
 * The registry logins in Docker's config: `$DOCKER_CONFIG/config.json`, or `~/.docker/config.json`.
 * Inside DockGUI's container that file is only there if it is mounted from the host.
 * Logins kept in a credential store (`credsStore`) cannot be read from here and are not used.
 */
export async function loadCredentials(dir = process.env.DOCKER_CONFIG || path.join(os.homedir(), '.docker')): Promise<Credentials> {
  const found: Credentials = new Map()
  try {
    const { auths } = JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8'))
    for (const [key, entry] of Object.entries<any>(auths ?? {})) {
      const auth = typeof entry?.auth === 'string' && entry.auth ? entry.auth : entry?.username && entry?.password ? Buffer.from(`${entry.username}:${entry.password}`).toString('base64') : null
      if (auth) found.set(hostOf(key), auth)
    }
  } catch {} // no file, or not one we can read: check without logins
  return found
}

// ---- the client ----

const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')
const INDEX = /image\.index|manifest\.list/

const isLocal = (registry: string) => /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/.test(registry)

/** A failure with a message fit for the UI. It never contains a login. */
export class RegistryError extends Error {}

export type Registry = ReturnType<typeof createRegistry>

/**
 * `insecure` names registries the Docker daemon itself talks to without TLS; `localhost` always
 * counts. Every request has a time limit. Tokens are kept for the life of this object, so make
 * one per check run.
 */
export function createRegistry(opts: { credentials?: Credentials; insecure?: Iterable<string>; timeoutMs?: number } = {}) {
  const timeoutMs = opts.timeoutMs ?? 10_000
  const insecure = new Set(opts.insecure ?? [])
  const tokens = new Map<string, string>() // "registry/repository" → Authorization header that worked
  const plain = new Set<string>() // registries that turned out to speak plain HTTP

  async function send(url: string, init: RequestInit, host: string): Promise<Response> {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
    } catch (e) {
      const cause = (e as { cause?: { code?: string } }).cause?.code
      throw new RegistryError((e as Error).name === 'TimeoutError' ? `No answer from ${host} within ${timeoutMs / 1000} s` : `Could not reach ${host}${cause ? ` (${cause})` : ''}`)
    }
  }

  /** One request to a repository's manifests, logging in first if the registry asks for it. */
  async function manifests(ref: ImageRef, method: 'HEAD' | 'GET', reference: string): Promise<Response> {
    const host = ref.registry === 'docker.io' ? 'registry-1.docker.io' : ref.registry
    const mayBePlain = isLocal(ref.registry) || insecure.has(ref.registry)
    const repo = repoOf(ref)
    const attempt = async (authorization?: string) => {
      const headers = { Accept: ACCEPT, ...(authorization ? { Authorization: authorization } : {}) }
      const to = (scheme: string) => `${scheme}://${host}/v2/${ref.repository}/manifests/${reference}`
      if (plain.has(host)) return send(to('http'), { method, headers }, host)
      try {
        return await send(to('https'), { method, headers }, host)
      } catch (e) {
        if (!mayBePlain) throw e
        const res = await send(to('http'), { method, headers }, host) // as the daemon does for these registries
        plain.add(host)
        return res
      }
    }

    let res = await attempt(tokens.get(repo))
    if (res.status === 401) {
      const authorization = await login(ref, res.headers.get('www-authenticate') ?? '', plain.has(host))
      if (authorization) {
        res = await attempt(authorization)
        if (res.ok) tokens.set(repo, authorization)
      }
    }
    if (res.ok) return res
    await res.body?.cancel()
    throw new RegistryError(
      res.status === 401 || res.status === 403
        ? `${host} refused access to ${ref.repository}. If the image is private, Docker's config needs a login for ${ref.registry} that DockGUI can read.`
        : res.status === 404
          ? `${ref.repository}:${reference} was not found on ${host}`
          : res.status === 429
            ? `${host} is limiting requests. The next check will try again.`
            : `${host} answered ${res.status}`,
    )
  }

  /** What to put in `Authorization`, following the registry's challenge. Null if there is nothing to offer. */
  async function login(ref: ImageRef, challenge: string, registryIsPlain: boolean): Promise<string | null> {
    const basic = opts.credentials?.get(ref.registry)
    if (/^basic/i.test(challenge)) return basic ? `Basic ${basic}` : null
    if (!/^bearer/i.test(challenge)) return null
    const param = (name: string) => new RegExp(`${name}="([^"]*)"`, 'i').exec(challenge)?.[1]
    const realm = URL.parse(param('realm') ?? '')
    if (!realm) return null
    const service = param('service')
    if (service) realm.searchParams.set('service', service)
    realm.searchParams.set('scope', param('scope') ?? `repository:${ref.repository}:pull`)
    // A login is only ever sent over TLS, unless the registry itself is a plain-HTTP one on this network.
    const sendLogin = basic && (realm.protocol === 'https:' || registryIsPlain)
    const res = await send(realm.href, { headers: sendLogin ? { Authorization: `Basic ${basic}` } : {} }, realm.host)
    if (!res.ok) {
      await res.body?.cancel()
      return null
    }
    const body = (await res.json().catch(() => ({}))) as { token?: string; access_token?: string }
    const token = body.token ?? body.access_token
    return token ? `Bearer ${token}` : null
  }

  return {
    /**
     * The digest the tag points to, and whether that is an index (one manifest per platform).
     * A HEAD request: Docker Hub does not count those against its pull limit.
     */
    async head(ref: ImageRef): Promise<{ digest: string; index: boolean }> {
      let res = await manifests(ref, 'HEAD', ref.tag!)
      let digest = res.headers.get('docker-content-digest')
      if (!digest) {
        // Some registries leave the header off. The digest is the hash of the manifest itself.
        res = await manifests(ref, 'GET', ref.tag!)
        digest = `sha256:${createHash('sha256').update(Buffer.from(await res.arrayBuffer())).digest('hex')}`
      }
      return { digest, index: INDEX.test(res.headers.get('content-type') ?? '') }
    },

    /** The manifests an index lists, one per platform. A GET, so ask only when the answer is needed. */
    async children(ref: ImageRef, digest: string): Promise<string[]> {
      const body = (await (await manifests(ref, 'GET', digest)).json()) as { manifests?: { digest?: string }[] }
      return (body.manifests ?? []).map((m) => m.digest).filter((d): d is string => !!d)
    },
  }
}
