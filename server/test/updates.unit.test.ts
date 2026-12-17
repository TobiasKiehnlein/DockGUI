// Update checks without Docker or a real registry: the comparison rules, the registry client
// against a stand-in server, and the messages for Home Assistant.
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import type net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.ts'
import { autoUpdateDue, buildStacks, type Container, type LocalImage, type StackDir, type Swarm, type SwarmService, type UpdateInputs } from '../src/engine/model.ts'
import { createRegistry, loadCredentials, parseImage, RegistryError } from '../src/engine/registry.ts'
import { evaluate, trackingKey, versionText, type Candidate, type Remotes } from '../src/engine/updates.ts'
import { mqttMessages, topics } from '../src/mqtt.ts'
import type { Stack } from '../src/schema.ts'

const digest = (seed: string) => `sha256:${createHash('sha256').update(seed).digest('hex')}`
const OLD = digest('old')
const NEW = digest('new')
const ARM = digest('arm64 manifest')
const AMD = digest('amd64 manifest')

describe('image references', () => {
  it('reads them the way Docker does', () => {
    expect(parseImage('nginx')).toEqual({ registry: 'docker.io', repository: 'library/nginx', tag: 'latest', digest: null })
    expect(parseImage('nginx:1.27-alpine')).toMatchObject({ repository: 'library/nginx', tag: '1.27-alpine' })
    expect(parseImage('paperless/ngx:2.13')).toMatchObject({ registry: 'docker.io', repository: 'paperless/ngx', tag: '2.13' })
    expect(parseImage('docker.io/library/redis:7')).toMatchObject({ registry: 'docker.io', repository: 'library/redis', tag: '7' })
    expect(parseImage('index.docker.io/library/redis')).toMatchObject({ registry: 'docker.io', repository: 'library/redis', tag: 'latest' })
    expect(parseImage('ghcr.io/tobiaskiehnlein/dockgui:latest')).toEqual({ registry: 'ghcr.io', repository: 'tobiaskiehnlein/dockgui', tag: 'latest', digest: null })
    expect(parseImage('localhost:5000/team/app')).toMatchObject({ registry: 'localhost:5000', repository: 'team/app', tag: 'latest' })
    expect(parseImage('registry.example.com:8443/a/b/c:v1')).toMatchObject({ registry: 'registry.example.com:8443', repository: 'a/b/c', tag: 'v1' })
  })
  it('sees a pin to a digest, with or without a tag', () => {
    expect(parseImage(`nginx@${OLD}`)).toEqual({ registry: 'docker.io', repository: 'library/nginx', tag: null, digest: OLD })
    expect(parseImage(`ghcr.io/a/b:1.2@${OLD}`)).toEqual({ registry: 'ghcr.io', repository: 'a/b', tag: '1.2', digest: OLD })
  })
  it('refuses what is not a reference', () => {
    for (const bad of ['', OLD, OLD.slice(7), OLD.slice(7, 19), 'Upper/Case', 'nginx:', 'a b', 'nginx@sha256:short', 'nginx:tag with space']) expect(parseImage(bad)).toBe(null)
  })
  it('tracks a tag under one key however it is written, and nothing that is pinned', () => {
    expect(trackingKey('nginx')).toBe('docker.io/library/nginx:latest')
    expect(trackingKey('docker.io/library/nginx:latest')).toBe('docker.io/library/nginx:latest')
    expect(trackingKey('localhost:5000/app:stable')).toBe('localhost:5000/app:stable')
    expect(trackingKey(`nginx:1@${OLD}`)).toBe(null)
    expect(trackingKey(OLD)).toBe(null)
  })
})

describe('update comparison', () => {
  const running = (o: Partial<Candidate> = {}): Candidate => ({ image: 'nginx:alpine', digests: [OLD], local: false, optedOut: false, ...o })
  const KEY = 'docker.io/library/nginx:alpine'
  const said = (o: Partial<Remotes[string]> = {}): Remotes => ({ [KEY]: { digest: OLD, children: [], checkedAt: 1000, error: null, ...o } })

  it('is current when the registry still has the digest in use', () => {
    expect(evaluate([running()], said())).toEqual({ status: 'current', image: 'nginx:alpine', detail: '', installed: OLD, latest: OLD, checkedAt: 1000 })
  })
  it('is available when the tag points to another digest', () => {
    expect(evaluate([running()], said({ digest: NEW }))).toEqual({ status: 'available', image: 'nginx:alpine', detail: '', installed: OLD, latest: NEW, checkedAt: 1000 })
  })
  it('accepts any of the digests Docker knows the image by', () => {
    expect(evaluate([running({ digests: [digest('config'), NEW, OLD] })], said({ digest: NEW }))?.status).toBe('current')
  })
  it('compares like with like: a platform manifest is current if the index lists it', () => {
    const index = said({ digest: NEW, children: [AMD, ARM] })
    expect(evaluate([running({ digests: [ARM] })], index)).toMatchObject({ status: 'current', installed: NEW, latest: NEW })
    expect(evaluate([running({ digests: [digest('another platform manifest')] })], index)?.status).toBe('available')
  })
  it('never shows a failed check as an update', () => {
    const failed = evaluate([running()], said({ digest: null, error: 'registry-1.docker.io is limiting requests.' }))
    expect(failed).toMatchObject({ status: 'failed', detail: 'registry-1.docker.io is limiting requests.', latest: null })
    expect(evaluate([running()], said({ digest: null }))?.status).toBe('failed')
  })
  it('is unchecked until a registry has been asked', () => {
    expect(evaluate([running()], {})).toMatchObject({ status: 'unchecked', checkedAt: null })
  })
  it('skips what is pinned, built here, opted out or unnamed, and says why', () => {
    const why = (c: Partial<Candidate>) => {
      const u = evaluate([running(c)], said({ digest: NEW }))!
      return [u.status, u.detail]
    }
    expect(why({ image: `nginx@${OLD}` })).toEqual(['skipped', 'Pinned to a digest, so there is nothing newer to find'])
    expect(why({ image: `nginx:alpine@${OLD}` })[0]).toBe('skipped')
    expect(why({ local: true })).toEqual(['skipped', 'Built on this host, not pulled from a registry'])
    expect(why({ optedOut: true })).toEqual(['skipped', 'Opted out with the label dockgui.update-check=false'])
    expect(why({ image: OLD })[0]).toBe('skipped')
    expect(why({ digests: [] })[0]).toBe('skipped') // nothing to compare is not "an update"
  })
  it('takes the most pressing state when a service runs several images, and none when it runs nothing', () => {
    expect(evaluate([running({ digests: [NEW] }), running()], said({ digest: NEW }))?.status).toBe('available')
    expect(evaluate([running({ optedOut: true }), running()], said())?.status).toBe('current')
    expect(evaluate([], said())).toBe(null)
  })
  it('writes a digest so that a person can read it', () => {
    expect(versionText('nginx:alpine', OLD)).toBe(`alpine@${OLD.slice(7, 19)}`)
    expect(versionText('nginx', OLD)).toBe(`latest@${OLD.slice(7, 19)}`)
    expect(versionText('nginx:alpine', null)).toBe('alpine@unknown')
  })
})

describe('what a service runs, as the check sees it', () => {
  const dir = (compose: string): StackDir => ({ name: 'shop', dir: '/stacks/shop', composeFile: 'compose.yaml', version: 'v', compose, marker: null })
  const container = (service: string, o: Partial<Container> = {}): Container => ({
    Id: `c-${service}`,
    Names: [`/shop-${service}-1`],
    Image: 'ghcr.io/acme/web:1',
    ImageID: digest('image id'),
    State: 'running',
    Status: 'Up',
    Labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': service },
    Ports: [],
    ...o,
  })
  const FILE = 'services:\n  web:\n    image: ghcr.io/acme/web:1\n'
  const KEY = 'ghcr.io/acme/web:1'
  const inputs = (images: [string, LocalImage | null][] = [], remotes: Remotes = {}): UpdateInputs => ({ images: new Map(images), remotes, updating: new Set(), tracked: new Map() })
  const web = (stacks: Stack[]) => stacks[0]!.services.find((s) => s.name === 'web')!.update

  it('classic image store: uses the digests Docker recorded for this repository', () => {
    const image: LocalImage = { repoDigests: [`ghcr.io/acme/web@${OLD}`, `ghcr.io/other/copy@${digest('elsewhere')}`], labels: {} }
    const u = inputs([[digest('image id'), image]], { [KEY]: { digest: NEW, children: [], checkedAt: 5, error: null } })
    expect(web(buildStacks([dir(FILE)], [container('web')], null, null, u))).toMatchObject({ status: 'available', installed: OLD, latest: NEW })
    // the checker is told which tag to ask about and what is in use under it
    expect([...u.tracked!]).toEqual([[KEY, { image: 'ghcr.io/acme/web:1', digests: new Set([OLD, digest('image id')]) }]])
  })

  it('containerd image store: the image ID is the digest it was pulled as, even when Docker has forgotten the image', () => {
    const u = inputs([[NEW, null]], { [KEY]: { digest: NEW, children: [], checkedAt: 5, error: null } })
    expect(web(buildStacks([dir(FILE)], [container('web', { ImageID: NEW })], null, null, u))).toMatchObject({ status: 'current' })
    const stale = inputs([[OLD, null]], { [KEY]: { digest: NEW, children: [], checkedAt: 5, error: null } })
    expect(web(buildStacks([dir(FILE)], [container('web', { ImageID: OLD })], null, null, stale))).toMatchObject({ status: 'available' })
  })

  it('knows an image built here by the compose file, by having no digest, or by the labels Compose gives it', () => {
    const pulled: LocalImage = { repoDigests: [`ghcr.io/acme/web@${OLD}`], labels: {} }
    const status = (compose: string, image: LocalImage) => web(buildStacks([dir(compose)], [container('web')], null, null, inputs([[digest('image id'), image]])))
    expect(status(FILE, pulled)?.status).toBe('unchecked')
    expect(status('services:\n  web:\n    image: ghcr.io/acme/web:1\n    build: .\n', pulled)).toMatchObject({ status: 'skipped', detail: 'Built on this host, not pulled from a registry' })
    expect(status(FILE, { repoDigests: [], labels: {} })?.status).toBe('skipped')
    expect(status(FILE, { ...pulled, labels: { 'com.docker.compose.project': 'shop' } })?.status).toBe('skipped')
    expect(inputs().tracked!.size).toBe(0)
  })

  it('honours the opt-out label, and only the value false', () => {
    const labelled = (value: string) =>
      web(buildStacks([dir(FILE)], [container('web', { Labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'web', 'dockgui.update-check': value } })], null, null, inputs()))
    expect(labelled('false')).toMatchObject({ status: 'skipped', detail: 'Opted out with the label dockgui.update-check=false' })
    expect(labelled('FALSE')?.status).toBe('skipped')
    expect(labelled('true')?.status).toBe('unchecked')
  })

  it('falls back to the compose file when Docker shows an image ID in place of the name', () => {
    const u = inputs([], { [KEY]: { digest: NEW, children: [], checkedAt: 5, error: null } })
    expect(web(buildStacks([dir(FILE)], [container('web', { Image: OLD.slice(7, 19), ImageID: OLD })], null, null, u))).toMatchObject({ status: 'available', image: 'ghcr.io/acme/web:1' })
    // a name with a variable in it cannot be looked up
    expect(web(buildStacks([dir('services:\n  web:\n    image: ghcr.io/acme/web:${TAG}\n')], [container('web', { Image: OLD.slice(7, 19) })], null, null, inputs()))?.status).toBe('skipped')
  })

  it('has nothing to say about a service that runs nothing', () => {
    expect(web(buildStacks([dir(FILE)], [], null, null, inputs()))).toBe(null)
  })

  it('swarm: compares the digest the service is pinned to, wherever its tasks run', () => {
    const service = (image: string, labels: Record<string, string> = {}, containerLabels: Record<string, string> = {}): SwarmService => ({
      ID: 'svc',
      Spec: { Name: 'shop_web', Labels: { 'com.docker.stack.namespace': 'shop', ...labels }, Mode: { Replicated: { Replicas: 1 } }, TaskTemplate: { ContainerSpec: { Image: image, Labels: containerLabels } } },
    })
    const swarm = (s: SwarmService): Swarm => ({ nodeId: 'n', services: [s], tasks: [], nodes: [] })
    const remotes: Remotes = { [KEY]: { digest: NEW, children: [], checkedAt: 5, error: null } }
    const check = (s: SwarmService) => web(buildStacks([{ ...dir(FILE), marker: 'swarm' }], [], null, swarm(s), inputs([], remotes)))

    expect(check(service(`ghcr.io/acme/web:1@${NEW}`, { 'com.docker.stack.image': 'ghcr.io/acme/web:1' }))).toMatchObject({ status: 'current', image: 'ghcr.io/acme/web:1' })
    expect(check(service(`ghcr.io/acme/web:1@${OLD}`, { 'com.docker.stack.image': 'ghcr.io/acme/web:1' }))).toMatchObject({ status: 'available', installed: OLD, latest: NEW })
    // deployed without a compose file: the tag is what is left when the digest is taken off
    expect(check(service(`ghcr.io/acme/web:1@${OLD}`))?.status).toBe('available')
    // the compose file itself pins a digest
    expect(check(service(`ghcr.io/acme/web:1@${OLD}`, { 'com.docker.stack.image': `ghcr.io/acme/web:1@${OLD}` }))?.status).toBe('skipped')
    // the label on the service (deploy.labels) or on its containers (labels) opts out
    expect(check(service(`ghcr.io/acme/web:1@${OLD}`, { 'dockgui.update-check': 'false' }))?.status).toBe('skipped')
    expect(check(service(`ghcr.io/acme/web:1@${OLD}`, {}, { 'dockgui.update-check': 'false' }))?.status).toBe('skipped')
    // no digest in the service and no task on this node: nothing to compare, so no claim
    expect(check(service('ghcr.io/acme/web:1'))?.status).toBe('skipped')
  })

  it('marks a stack while its update is queued or running', () => {
    const u = { ...inputs(), updating: new Set(['shop']) }
    expect(buildStacks([dir(FILE)], [], null, null, u)[0]!.updating).toBe(true)
    expect(buildStacks([dir(FILE)], [], null, null, inputs())[0]!.updating).toBe(false)
  })

  it('hides the newer image of a stopped stack when asked to, and shows it again once the stack runs', () => {
    const stale = (hideStopped: boolean): UpdateInputs => ({ ...inputs([[OLD, null]], { [KEY]: { digest: NEW, children: [], checkedAt: 5, error: null } }), hideStopped })
    const stopped = container('web', { ImageID: OLD, State: 'exited', Status: 'Exited (0)' })
    expect(web(buildStacks([dir(FILE)], [stopped], null, null, stale(false)))).toMatchObject({ status: 'available' }) // not asked: shown like any other
    const asked = stale(true)
    expect(web(buildStacks([dir(FILE)], [stopped], null, null, asked))).toMatchObject({ status: 'hidden', installed: OLD, latest: NEW })
    expect([...asked.tracked!.keys()]).toEqual([KEY]) // the registry is still asked, so the answer is there when the stack starts
    expect(web(buildStacks([dir(FILE)], [container('web', { ImageID: OLD })], null, null, stale(true)))).toMatchObject({ status: 'available' })
  })
})

describe('registry client', () => {
  // A stand-in registry. Each test says how it should answer; every request is recorded.
  type Seen = { method: string; url: string; accept?: string; authorization?: string }
  let server: http.Server
  let host: string
  const seen: Seen[] = []
  let answer: (req: http.IncomingMessage, res: http.ServerResponse) => void = () => {}
  const MANIFEST = JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: [{ digest: AMD }, { digest: ARM }] })
  const ok = (res: http.ServerResponse, type = 'application/vnd.oci.image.index.v1+json', withDigest = true) =>
    res.writeHead(200, { 'Content-Type': type, ...(withDigest ? { 'Docker-Content-Digest': NEW } : {}) }).end(MANIFEST)
  const ref = () => parseImage(`${host}/team/app:stable`)!
  const SECRET = Buffer.from('robot:s3cret-token').toString('base64')

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push({ method: req.method!, url: req.url!, accept: req.headers.accept, authorization: req.headers.authorization })
      answer(req, res)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    host = `127.0.0.1:${(server.address() as net.AddressInfo).port}`
  })
  afterAll(() => {
    server.closeAllConnections()
    server.close()
  })
  const fresh = (o: Parameters<typeof createRegistry>[0] = {}) => {
    seen.length = 0
    return createRegistry({ timeoutMs: 2000, ...o })
  }

  it('asks with HEAD for the digest of a tag, and accepts an index', async () => {
    answer = (_req, res) => ok(res)
    expect(await fresh().head(ref())).toEqual({ digest: NEW, index: true })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ method: 'HEAD', url: '/v2/team/app/manifests/stable' }) // HEAD is free on Docker Hub; GET counts as a pull
    expect(seen[0]!.accept).toContain('application/vnd.oci.image.index.v1+json')
    expect(seen[0]!.accept).toContain('application/vnd.docker.distribution.manifest.list.v2+json')
    expect(seen[0]!.authorization).toBeUndefined()
  })

  it('tells a single manifest from an index', async () => {
    answer = (_req, res) => ok(res, 'application/vnd.docker.distribution.manifest.v2+json')
    expect(await fresh().head(ref())).toEqual({ digest: NEW, index: false })
  })

  it('works the digest out itself if the registry leaves the header off', async () => {
    answer = (_req, res) => ok(res, undefined, false)
    expect((await fresh().head(ref())).digest).toBe(digest(MANIFEST))
    expect(seen.map((s) => s.method)).toEqual(['HEAD', 'GET'])
  })

  it('lists the manifests of an index', async () => {
    answer = (_req, res) => ok(res)
    expect(await fresh().children(ref(), NEW)).toEqual([AMD, ARM])
    expect(seen[0]).toMatchObject({ method: 'GET', url: `/v2/team/app/manifests/${NEW}` })
  })

  it('logs in with a token when the registry asks, using the login for that registry only', async () => {
    answer = (req, res) => {
      if (req.url!.startsWith('/token')) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ token: 'issued-token' }))
      if (req.headers.authorization === 'Bearer issued-token') return ok(res)
      res.writeHead(401, { 'WWW-Authenticate': `Bearer realm="http://${host}/token",service="registry.test",scope="repository:team/app:pull"` }).end()
    }
    const registry = fresh({ credentials: new Map([[host, SECRET], ['ghcr.io', 'bm90LXRoaXMtb25l']]) })
    expect(await registry.head(ref())).toEqual({ digest: NEW, index: true })
    expect(seen.map((s) => `${s.method} ${s.url.split('?')[0]}`)).toEqual(['HEAD /v2/team/app/manifests/stable', 'GET /token', 'HEAD /v2/team/app/manifests/stable'])
    expect(seen[1]!.url).toBe('/token?service=registry.test&scope=repository%3Ateam%2Fapp%3Apull')
    expect(seen[1]!.authorization).toBe(`Basic ${SECRET}`)
    expect(seen[2]!.authorization).toBe('Bearer issued-token')

    // the token is kept for the rest of the run
    seen.length = 0
    await registry.head(ref())
    expect(seen.map((s) => s.method)).toEqual(['HEAD'])
  })

  it('gets an anonymous token for a public image when there is no login', async () => {
    answer = (req, res) => {
      if (req.url!.startsWith('/token')) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ access_token: 'anonymous' }))
      if (req.headers.authorization === 'Bearer anonymous') return ok(res)
      res.writeHead(401, { 'WWW-Authenticate': `Bearer realm="http://${host}/token",service="registry.test"` }).end()
    }
    expect((await fresh().head(ref())).digest).toBe(NEW)
    expect(seen[1]!.authorization).toBeUndefined()
    expect(seen[1]!.url).toContain('scope=repository%3Ateam%2Fapp%3Apull') // asked for even when the registry names none
  })

  it('logs in with a user name and password when the registry asks for that', async () => {
    answer = (req, res) => (req.headers.authorization === `Basic ${SECRET}` ? ok(res) : res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Registry"' }).end())
    expect((await fresh({ credentials: new Map([[host, SECRET]]) }).head(ref())).digest).toBe(NEW)
    await expect(fresh().head(ref())).rejects.toThrow(/refused access to team\/app/)
  })

  it('does not send a login over plain HTTP to a token server the registry points at, unless the registry is plain itself', async () => {
    // Our stand-in is plain HTTP on this machine, so here it is allowed. A registry reached over
    // TLS that points at http://… would be handled by the same check; see `login` in registry.ts.
    answer = (req, res) => {
      if (req.url!.startsWith('/token')) return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"token":"t"}')
      req.headers.authorization === 'Bearer t' ? ok(res) : res.writeHead(401, { 'WWW-Authenticate': `Bearer realm="http://${host}/token"` }).end()
    }
    await fresh({ credentials: new Map([[host, SECRET]]) }).head(ref())
    expect(seen[1]!.authorization).toBe(`Basic ${SECRET}`)
  })

  it('reports failures in words, and never with a login in them', async () => {
    const failing = async (status: number, headers: Record<string, string> = {}) => {
      answer = (_req, res) => res.writeHead(status, headers).end()
      const error = await fresh({ credentials: new Map([[host, SECRET]]) }).head(ref()).catch((e) => e)
      expect(error).toBeInstanceOf(RegistryError)
      expect(error.message).not.toContain(SECRET)
      expect(error.message).not.toContain('s3cret')
      return error.message as string
    }
    expect(await failing(404)).toBe(`team/app:stable was not found on ${host}`)
    expect(await failing(429)).toBe(`${host} is limiting requests. The next check will try again.`)
    expect(await failing(403)).toContain('refused access')
    expect(await failing(401, { 'WWW-Authenticate': 'Basic realm="x"' })).toContain(`needs a login for ${host}`)
    expect(await failing(500)).toBe(`${host} answered 500`)
  })

  it('gives up on a registry that does not answer', async () => {
    answer = () => {} // accepts the connection and says nothing
    const started = Date.now()
    await expect(fresh({ timeoutMs: 300 }).head(ref())).rejects.toThrow(`No answer from ${host} within 0.3 s`)
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it('says so when a registry cannot be reached, and does not fall back to plain HTTP for a registry on the internet', async () => {
    await expect(fresh().head(parseImage('127.0.0.1:1/team/app:stable')!)).rejects.toThrow(/Could not reach 127\.0\.0\.1:1/)
    // registry.invalid never resolves; the point is that only one scheme is tried for it
    const error = await fresh({ timeoutMs: 3000 }).head(parseImage('registry.invalid/team/app:stable')!).catch((e) => e)
    expect(error).toBeInstanceOf(RegistryError)
    expect(seen).toHaveLength(0)
  })
})

describe('registry logins from Docker’s config', () => {
  const write = async (config: object) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dockgui-docker-config-'))
    await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify(config))
    return dir
  }
  it('reads plain auths entries, by registry', async () => {
    const dir = await write({
      auths: {
        'ghcr.io': { auth: 'Z2hjcjp0b2tlbg==' },
        'https://index.docker.io/v1/': { auth: 'aHViOnBhc3M=' },
        'registry.example.com:8443': { username: 'me', password: 'pw' },
        'empty.example.com': {},
      },
    })
    expect([...(await loadCredentials(dir))]).toEqual([
      ['ghcr.io', 'Z2hjcjp0b2tlbg=='],
      ['docker.io', 'aHViOnBhc3M='],
      ['registry.example.com:8443', Buffer.from('me:pw').toString('base64')],
    ])
  })
  it('has none when the logins are in a credential store, or there is no file', async () => {
    expect((await loadCredentials(await write({ credsStore: 'desktop', auths: { 'ghcr.io': {} } }))).size).toBe(0)
    expect((await loadCredentials(path.join(os.tmpdir(), 'dockgui-no-such-folder'))).size).toBe(0)
  })
})

describe('settings for updates and MQTT', () => {
  it('checks every six hours and leaves MQTT off by default', () => {
    expect(loadConfig({})).toMatchObject({ updateCheckHours: 6, mqtt: null })
    expect(loadConfig({ DOCKGUI_UPDATE_CHECK_HOURS: '0' }).updateCheckHours).toBe(0)
    expect(() => loadConfig({ DOCKGUI_UPDATE_CHECK_HOURS: '-1' })).toThrow()
    // Node cannot wait longer than about 24.8 days on one timer: it fires at once instead, and
    // the check would then run without a pause.
    expect(loadConfig({ DOCKGUI_UPDATE_CHECK_HOURS: '596' }).updateCheckHours).toBe(596)
    expect(() => loadConfig({ DOCKGUI_UPDATE_CHECK_HOURS: '720' })).toThrow()
  })
  it('shows the updates of stopped stacks unless told to hide them', () => {
    expect(loadConfig({}).hideStoppedUpdates).toBe(false)
    expect(loadConfig({ DOCKGUI_UPDATE_HIDE_STOPPED: 'true' }).hideStoppedUpdates).toBe(true) // without MQTT too: it is about DockGUI's own pages as well
  })
  it('turns MQTT on with the broker address, and installs only when asked', () => {
    expect(loadConfig({ DOCKGUI_MQTT_URL: 'mqtt://broker:1883' }).mqtt).toEqual({ url: 'mqtt://broker:1883', username: undefined, password: undefined, install: false })
    expect(loadConfig({ DOCKGUI_MQTT_URL: 'mqtts://broker:8883', DOCKGUI_MQTT_USERNAME: 'u', DOCKGUI_MQTT_PASSWORD: 'p', DOCKGUI_MQTT_INSTALL: 'true' }).mqtt).toMatchObject({ username: 'u', password: 'p', install: true })
    expect(() => loadConfig({ DOCKGUI_MQTT_URL: 'http://broker' })).toThrow()
    expect(() => loadConfig({ DOCKGUI_MQTT_INSTALL: 'true' })).toThrow(/DOCKGUI_MQTT_URL/)
  })
})

const service = (name: string, update: Stack['services'][number]['update']): Stack['services'][number] => ({ name, image: 'x', ports: [], replicas: null, update, instances: [] })
const stack = (o: Partial<Stack> = {}): Stack => ({
  name: 'paperless',
  managed: true,
  self: false,
  dir: '/opt/stacks/paperless',
  composeFile: 'compose.yaml',
  version: 'v',
  mode: 'compose',
  modeSource: 'host',
  deployedAs: 'compose',
  status: 'running',
  running: 2,
  updating: false,
  autoUpdate: false,
  warnings: [],
  services: [
    service('webserver', { status: 'available', image: 'ghcr.io/paperless-ngx/paperless-ngx:2.13', detail: '', installed: OLD, latest: NEW, checkedAt: 1 }),
    service('db', { status: 'current', image: 'postgres:16', detail: '', installed: OLD, latest: OLD, checkedAt: 1 }),
    service('broker', { status: 'skipped', image: `redis@${OLD}`, detail: 'Pinned to a digest', installed: OLD, latest: null, checkedAt: null }),
    service('idle', null),
  ],
  ...o,
})

describe('auto-update', () => {
  it('follows a check only where it was asked for and a newer image is waiting', () => {
    expect(autoUpdateDue(stack({ autoUpdate: true }))).toBe(true)
    expect(autoUpdateDue(stack({ autoUpdate: true, status: 'partial' }))).toBe(true)
    expect(autoUpdateDue(stack())).toBe(false) // not asked for
    expect(autoUpdateDue(stack({ autoUpdate: true, services: [service('db', { status: 'current', image: 'postgres:16', detail: '', installed: OLD, latest: OLD, checkedAt: 1 })] }))).toBe(false)
    // A check that failed is not an update, and neither is one hidden because the stack is stopped.
    expect(autoUpdateDue(stack({ autoUpdate: true, services: [service('db', { status: 'failed', image: 'postgres:16', detail: 'no', installed: OLD, latest: null, checkedAt: 1 })] }))).toBe(false)
    expect(autoUpdateDue(stack({ autoUpdate: true, services: [service('db', { status: 'hidden', image: 'postgres:16', detail: '', installed: OLD, latest: NEW, checkedAt: 1 })] }))).toBe(false)
  })
  it('leaves a stack alone that is stopped, because updating would start it, and one that is being updated', () => {
    expect(autoUpdateDue(stack({ autoUpdate: true, status: 'stopped', running: 0 }))).toBe(false)
    expect(autoUpdateDue(stack({ autoUpdate: true, updating: true }))).toBe(false)
  })
})

describe('messages for Home Assistant', () => {
  const o = { node: 'nas', install: false, version: '0.1.7', publicUrl: 'https://dockgui.example.com' }
  const json = (m: Map<string, string>, topic: string) => JSON.parse(m.get(topic)!)
  const old = OLD.slice(7, 19)
  const neu = NEW.slice(7, 19)

  const CONFIG = 'homeassistant/update/dockgui_nas_paperless/config'
  const STATE = 'dockgui/nas/paperless/state'

  it('announces one device per stack with one update entity for the whole stack', () => {
    const m = mqttMessages([stack()], o)
    expect([...m.keys()]).toEqual([CONFIG, STATE])
    expect(json(m, CONFIG)).toEqual({
      name: null, // the entity carries the name of the device, which is the stack
      unique_id: 'dockgui_nas_paperless',
      state_topic: STATE,
      availability_topic: 'dockgui/nas/availability',
      dev: { ids: 'dockgui_nas_paperless', name: 'paperless', mf: 'DockGUI', mdl: 'Compose stack', cu: 'https://dockgui.example.com/stack/paperless' },
      o: { name: 'DockGUI', sw: '0.1.7', url: 'https://github.com/TobiasKiehnlein/DockGUI' },
    })
  })

  it('states the versions of every tracked service as tag and short digest, and names the services with a newer image', () => {
    expect(json(mqttMessages([stack()], o), STATE)).toEqual({
      installed_version: `2.13@${old}, 16@${old}`,
      latest_version: `2.13@${neu}, 16@${old}`,
      release_summary: 'Newer image for webserver (ghcr.io/paperless-ngx/paperless-ngx:2.13)',
      in_progress: false,
    })
    const both = stack().services.slice(0, 2).map((s) => ({ ...s, update: { ...s.update!, status: 'available' as const, latest: NEW } }))
    expect(json(mqttMessages([stack({ services: both })], o), STATE)).toMatchObject({
      latest_version: `2.13@${neu}, 16@${neu}`,
      release_summary: 'Newer image for webserver (ghcr.io/paperless-ngx/paperless-ngx:2.13), db (postgres:16)',
    })
  })

  it('reads like a single version for a stack with one tracked service', () => {
    expect(json(mqttMessages([stack({ services: stack().services.slice(0, 1) })], o), STATE)).toMatchObject({ installed_version: `2.13@${old}`, latest_version: `2.13@${neu}` })
  })

  it('keeps the summary within what Home Assistant takes', () => {
    const many = Array.from({ length: 30 }, (_, i) => service(`service-number-${i}`, { status: 'available', image: 'nginx:alpine', detail: '', installed: OLD, latest: NEW, checkedAt: 1 }))
    expect(json(mqttMessages([stack({ services: many })], o), STATE).release_summary.length).toBeLessThanOrEqual(255)
  })

  it('shows no update for a check that failed or has not run', () => {
    const failed = service('web', { status: 'failed', image: 'nginx:alpine', detail: 'No answer', installed: OLD, latest: null, checkedAt: 1 })
    const unchecked = service('api', { status: 'unchecked', image: 'nginx:alpine', detail: '', installed: OLD, latest: null, checkedAt: null })
    const m = mqttMessages([stack({ services: [failed, unchecked] })], o)
    expect(json(m, STATE)).toEqual({ installed_version: `alpine@${old}, alpine@${old}`, latest_version: `alpine@${old}, alpine@${old}`, release_summary: '', in_progress: false })
  })

  it('keeps the entity of a stopped stack whose update is hidden, and shows no update on it', () => {
    const hidden = service('web', { status: 'hidden', image: 'nginx:alpine', detail: '', installed: OLD, latest: NEW, checkedAt: 1 })
    const m = mqttMessages([stack({ status: 'stopped', running: 0, services: [hidden] })], o)
    expect([...m.keys()]).toEqual([CONFIG, STATE])
    expect(json(m, STATE)).toEqual({ installed_version: `alpine@${old}`, latest_version: `alpine@${old}`, release_summary: '', in_progress: false })
  })

  it('offers no way to install unless that is switched on', () => {
    expect(JSON.stringify(json(mqttMessages([stack()], o), CONFIG))).not.toContain('command_topic')
    expect(json(mqttMessages([stack()], { ...o, install: true }), CONFIG)).toMatchObject({ command_topic: 'dockgui/nas/paperless/install', payload_install: 'install' })
  })

  it('with installs switched on, adds a switch for auto-update to the same device, and says how it is set', () => {
    const SWITCH = 'homeassistant/switch/dockgui_nas_paperless/config'
    const AUTO = 'dockgui/nas/paperless/auto_update'
    const m = mqttMessages([stack()], { ...o, install: true })
    expect([...m.keys()]).toEqual([CONFIG, SWITCH, AUTO, STATE])
    expect(json(m, SWITCH)).toEqual({
      name: 'Auto-update',
      unique_id: 'dockgui_nas_paperless_auto_update',
      state_topic: AUTO,
      command_topic: 'dockgui/nas/paperless/auto_update/set',
      availability_topic: 'dockgui/nas/availability',
      icon: 'mdi:autorenew',
      entity_category: 'config',
      dev: json(m, CONFIG).dev,
      o: json(m, CONFIG).o,
    })
    expect(m.get(AUTO)).toBe('OFF')
    expect(mqttMessages([stack({ autoUpdate: true })], { ...o, install: true }).get(AUTO)).toBe('ON')
    // Not where DockGUI cannot update, and not without installs: switching it on is as good as pressing Install.
    for (const [s, options] of [[stack({ autoUpdate: true }), o], [stack({ managed: false }), { ...o, install: true }], [stack({ self: true, deployedAs: 'swarm' }), { ...o, install: true }]] as const)
      expect([...mqttMessages([s], options).keys()]).toEqual([CONFIG, STATE])
  })

  it('never offers install for a stack DockGUI cannot update', () => {
    const config = (s: Stack) => JSON.stringify(json(mqttMessages([s], { ...o, install: true }), CONFIG))
    expect(config(stack({ managed: false }))).not.toContain('command_topic') // external: no compose file
    expect(config(stack({ self: true, deployedAs: 'swarm' }))).not.toContain('command_topic')
    expect(config(stack({ self: true }))).toContain('command_topic') // its own stack as a Compose project can update itself
  })

  it('says when an update is running, and names swarm stacks as such', () => {
    const m = mqttMessages([stack({ updating: true, deployedAs: 'swarm' })], { ...o, publicUrl: null })
    expect(json(m, STATE).in_progress).toBe(true)
    expect(json(m, CONFIG).dev).toEqual({ ids: 'dockgui_nas_paperless', name: 'paperless', mf: 'DockGUI', mdl: 'Swarm stack' })
  })

  it('announces nothing for a stack without a tracked service', () => {
    expect(mqttMessages([stack({ services: [service('broker', { status: 'skipped', image: 'x', detail: '', installed: null, latest: null, checkedAt: null }), service('idle', null)] })], o).size).toBe(0)
    expect(mqttMessages([], o).size).toBe(0)
  })

  it('keeps names safe for topics and IDs, and keeps hosts apart', () => {
    const t = topics('my nas.local')
    expect(t.base).toBe('dockgui/my_nas_local')
    expect(t.discovery('home-assistant')).toBe('homeassistant/update/dockgui_my_nas_local_home-assistant/config')
    expect(t.state('web.v2')).toBe('dockgui/my_nas_local/web_v2/state')
    expect(t.command('web.v2')).toBe('dockgui/my_nas_local/web_v2/install')
    expect(topics('other').state('a')).not.toBe(topics('nas').state('a'))
  })
})
