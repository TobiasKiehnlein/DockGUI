// Images, volumes and networks: who uses what, and what a removal or a cleanup would take.
// Pure: nothing here talks to Docker. The rules were read off real daemons (docs/design.md).
import { describe, expect, it } from 'vitest'
import type { Container, SwarmService } from '../src/engine/model.ts'
import { buildCacheUsage, CLEANUPS, imageUsage, listImages, listNetworks, listVolumes, volumeUsage, type RawImage, type RawNetwork, type RawVolume } from '../src/engine/objects.ts'
import { cleanUpInput, removeObjectInput } from '../src/schema.ts'

const sha = (c: string) => `sha256:${c.repeat(64)}`
const hex = (c: string) => c.repeat(64)
const container = (name: string, over: Partial<Container> = {}): Container => ({
  Id: hex('c') + name,
  Names: [`/${name}`],
  Image: 'x',
  ImageID: sha('0'),
  State: 'running',
  Status: 'Up',
  Labels: {},
  Ports: [],
  ...over,
})
const stackOf = (c: Container) => c.Labels?.['com.docker.compose.project'] ?? null
const byKey = <T extends { name?: string; id?: string }>(list: T[], key: string) => list.find((o) => o.name === key || o.id === key)!

describe('images', () => {
  const raw: RawImage[] = [
    { Id: sha('a'), RepoTags: ['nginx:alpine', `nginx:alpine@${sha('a')}`], RepoDigests: [`nginx@${sha('a')}`], Size: 300, Created: 1_700_000_000, dangling: false },
    { Id: sha('b'), RepoTags: ['alpine:latest', 'localhost:5555/x:latest'], RepoDigests: [], Size: 50, Created: 1_700_000_100, dangling: false },
    { Id: sha('d'), RepoTags: [], RepoDigests: [], Size: 900, Created: 1_700_000_200, dangling: true },
    { Id: sha('e'), RepoTags: ['<none>:<none>'], RepoDigests: [`redis@${sha('e')}`], Size: 10, Created: 1_700_000_300, dangling: true },
    // Pulled by digest, as the containerd image store lists it: a name without a tag, and not dangling.
    { Id: sha('f'), RepoTags: [`pinned@${sha('f')}`], RepoDigests: [`pinned@${sha('f')}`], Size: 20, Created: 1_700_000_400, dangling: false },
  ]
  const containers = [
    container('web', { ImageID: sha('a'), Labels: { 'com.docker.compose.project': 'shop' } }),
    container('old-task', { ImageID: sha('e'), State: 'exited' }),
  ]
  const images = listImages(raw, containers, stackOf)

  it('lists the largest first, with each tag once', () => {
    expect(images.map((i) => i.size)).toEqual([900, 300, 50, 20, 10])
    expect(byKey(images, sha('a')).tags).toEqual(['nginx:alpine'])
    expect(byKey(images, sha('a')).created).toBe(1_700_000_000_000)
    expect(byKey(images, sha('e'))).toMatchObject({ tags: [], repos: ['redis'] })
  })

  it('names the containers that use an image, stopped ones too, with their stack', () => {
    expect(byKey(images, sha('a')).usedBy).toEqual([{ name: 'web', stack: 'shop', running: true, service: false }])
    expect(byKey(images, sha('e')).usedBy).toEqual([{ name: 'old-task', stack: null, running: false, service: false }])
    expect(byKey(images, sha('b')).usedBy).toEqual([])
  })

  it('offers no removal for an image in use, and no cleanup takes it', () => {
    for (const id of [sha('a'), sha('e')]) expect(byKey(images, id)).toMatchObject({ remove: null, prunedBy: [] })
  })

  it('removes an unused image by every name it has, or by ID if it has none', () => {
    // Docker refuses an ID, without force, when the names are in more than one repository.
    expect(byKey(images, sha('b')).remove).toEqual(['docker', 'image', 'rm', 'alpine:latest', 'localhost:5555/x:latest'])
    expect(byKey(images, sha('d')).remove).toEqual(['docker', 'image', 'rm', sha('d')])
    expect(byKey(images, sha('f')).remove).toEqual(['docker', 'image', 'rm', `pinned@${sha('f')}`])
    const twice = listImages([{ ...raw[0]!, Id: sha('9') }], [], stackOf)[0]!
    expect(twice.remove).toEqual(['docker', 'image', 'rm', 'nginx:alpine', `nginx:alpine@${sha('a')}`])
  })

  it('says which cleanup would take an image: dangling is what Docker calls dangling, not "has no tag"', () => {
    expect(byKey(images, sha('d')).prunedBy).toEqual(['images-dangling', 'images-unused'])
    expect(byKey(images, sha('b')).prunedBy).toEqual(['images-unused'])
    // Pulled by digest: no tag, but the containerd image store does not call it dangling.
    expect(byKey(images, sha('f'))).toMatchObject({ tags: [], repos: ['pinned'], dangling: false, prunedBy: ['images-unused'] })
  })
})

describe('volumes', () => {
  const anonymous = hex('7')
  const raw: RawVolume[] = [
    { Name: 'shop_db', Driver: 'local', CreatedAt: '2026-09-28T09:55:03Z', Labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.volume': 'db' } },
    { Name: anonymous, Driver: 'local', CreatedAt: '2026-10-01T00:00:00Z', Labels: { 'com.docker.volume.anonymous': '' } },
    { Name: hex('8'), Driver: 'local', Labels: { 'com.docker.volume.anonymous': '' } },
    { Name: 'loose', Driver: 'local', Labels: null },
    { Name: 'blog_data', Driver: 'local', Labels: { 'com.docker.stack.namespace': 'blog' } },
  ]
  const containers = [
    container('shop-db-1', { State: 'exited', Labels: { 'com.docker.compose.project': 'shop' }, Mounts: [{ Type: 'volume', Name: 'shop_db' }, { Type: 'volume', Name: hex('8') }, { Type: 'bind', Name: 'loose' }] }),
  ]
  const volumes = listVolumes(raw, containers, stackOf)

  it('lists named volumes first, and knows the stack from the labels even when nothing uses the volume', () => {
    expect(volumes.map((v) => v.name)).toEqual(['blog_data', 'loose', 'shop_db', anonymous, hex('8')])
    expect(byKey(volumes, 'blog_data')).toMatchObject({ stack: 'blog', usedBy: [], anonymous: false })
    expect(byKey(volumes, 'shop_db')).toMatchObject({ stack: 'shop', created: Date.parse('2026-09-28T09:55:03Z') })
    expect(byKey(volumes, hex('8')).created).toBeNull()
  })

  it('counts a stopped container as a user, and a bind mount as none', () => {
    expect(byKey(volumes, 'shop_db').usedBy).toEqual([{ name: 'shop-db-1', stack: 'shop', running: false, service: false }])
    expect(byKey(volumes, 'shop_db').remove).toBeNull()
    expect(byKey(volumes, 'loose')).toMatchObject({ usedBy: [], remove: ['docker', 'volume', 'rm', 'loose'] })
  })

  it('lets the cleanup take only anonymous volumes that nothing uses', () => {
    expect(volumes.filter((v) => v.prunedBy.length).map((v) => v.name)).toEqual([anonymous])
    expect(byKey(volumes, anonymous).prunedBy).toEqual(['volumes'])
    expect(byKey(volumes, 'loose').prunedBy).toEqual([]) // named: only ever removed one by one
    expect(byKey(volumes, hex('8')).prunedBy).toEqual([]) // anonymous, but in use
  })
})

describe('networks', () => {
  const net = (Name: string, id: string, over: Partial<RawNetwork> = {}): RawNetwork => ({ Id: hex(id), Name, Driver: 'bridge', Scope: 'local', Created: '2026-11-13T18:15:28.7Z', IPAM: { Config: [{ Subnet: '172.18.0.0/16' }] }, Labels: {}, ...over })
  const raw = [
    net('bridge', '1'),
    net('host', '2', { Driver: 'host', IPAM: { Config: [] } }),
    net('none', '3', { Driver: 'null', IPAM: null }),
    net('docker_gwbridge', '4'),
    net('ingress', '5', { Driver: 'overlay', Scope: 'swarm', Ingress: true }),
    net('shop_default', '6', { Labels: { 'com.docker.compose.project': 'shop' } }),
    net('stopped_only', '7'),
    net('unused', '8'),
    net('blog_web', '9', { Driver: 'overlay', Scope: 'swarm', Labels: { 'com.docker.stack.namespace': 'blog' } }),
    net('ov_unused', 'a', { Driver: 'overlay', Scope: 'swarm' }),
    net('-x', 'b'),
  ]
  const on = (name: string, id: string) => ({ Networks: { [name]: { NetworkID: hex(id) } } })
  const containers = [
    container('shop-web-1', { Labels: { 'com.docker.compose.project': 'shop' }, NetworkSettings: on('shop_default', '6') }),
    container('parked', { State: 'exited', NetworkSettings: on('stopped_only', '7') }),
    container('plain', { NetworkSettings: on('bridge', '1') }),
  ]
  // All tasks of this service run on other nodes: no container here uses its network.
  const services: SwarmService[] = [{ ID: 's1', Spec: { Name: 'blog_web', Labels: { 'com.docker.stack.namespace': 'blog' }, TaskTemplate: { Networks: [{ Target: hex('9') }] } } }]
  const manager = listNetworks(raw, containers, services, true, stackOf)
  const standalone = listNetworks(raw, containers, null, false, stackOf)

  it('lists them by name with driver, scope, subnets and the stack from the labels', () => {
    expect(manager.map((n) => n.name)).toEqual([...raw.map((n) => n.Name)].sort((a, b) => a.localeCompare(b)))
    expect(byKey(manager, 'shop_default')).toMatchObject({ id: hex('6'), driver: 'bridge', scope: 'local', subnets: ['172.18.0.0/16'], stack: 'shop', builtin: false })
    expect(byKey(manager, 'none').subnets).toEqual([])
    expect(byKey(manager, 'blog_web').stack).toBe('blog')
  })

  it('never offers to remove one of Docker’s own networks', () => {
    for (const name of ['bridge', 'host', 'none', 'ingress', 'docker_gwbridge']) {
      expect(byKey(manager, name)).toMatchObject({ builtin: true, remove: null })
      expect(byKey(standalone, name)).toMatchObject({ builtin: true, remove: null })
    }
  })

  it('offers a single removal only when no container refers to the network, running or stopped', () => {
    expect(byKey(manager, 'unused').remove).toEqual(['docker', 'network', 'rm', 'unused'])
    expect(byKey(manager, 'shop_default').remove).toBeNull()
    expect(byKey(manager, 'stopped_only')).toMatchObject({ remove: null, usedBy: [{ name: 'parked', stack: null, running: false, service: false }] })
  })

  it('previews the cleanup by Docker’s rule, which counts only running containers', () => {
    const pruned = (list: typeof manager) => list.filter((n) => n.prunedBy.includes('networks')).map((n) => n.name)
    expect(pruned(manager)).toEqual(['-x', 'ov_unused', 'stopped_only', 'unused'])
    // Once the host has left the swarm nothing holds docker_gwbridge any more. Swarm networks are a manager's to remove.
    expect(pruned(standalone)).toEqual(['-x', 'docker_gwbridge', 'stopped_only', 'unused'])
  })

  it('counts a service as a user of a swarm network, even with no task on this node', () => {
    expect(byKey(manager, 'blog_web')).toMatchObject({ usedBy: [{ name: 'blog_web', stack: 'blog', running: true, service: true }], remove: null, prunedBy: [] })
    expect(byKey(manager, 'ov_unused').remove).toEqual(['docker', 'network', 'rm', 'ov_unused'])
  })

  it('leaves swarm networks alone where it cannot see the services (a worker, or no swarm)', () => {
    expect(byKey(standalone, 'ov_unused')).toMatchObject({ remove: null, prunedBy: [] })
    expect(byKey(standalone, 'blog_web')).toMatchObject({ remove: null, prunedBy: [] })
  })

  it('removes a network by ID when its name could be read as an option, or is not unique', () => {
    expect(byKey(manager, '-x').remove).toEqual(['docker', 'network', 'rm', hex('b')])
    const twins = listNetworks([net('same', 'e'), net('same', 'f')], [], null, false, stackOf)
    expect(twins.map((n) => n.remove?.at(-1))).toEqual([hex('e'), hex('f')])
  })

  it('counts a container that names the network without an ID (created, never started)', () => {
    const created = container('fresh', { State: 'created', NetworkSettings: { Networks: { unused: { NetworkID: '' } } } })
    expect(byKey(listNetworks(raw, [created], null, false, stackOf), 'unused')).toMatchObject({ remove: null, prunedBy: ['networks'] })
  })
})

describe('commands', () => {
  it('runs exactly these for the cleanup buttons', () => {
    expect(CLEANUPS).toEqual({
      'images-dangling': ['docker', 'image', 'prune', '-f'],
      'images-unused': ['docker', 'image', 'prune', '-a', '-f'],
      'build-cache': ['docker', 'builder', 'prune', '-f'],
      volumes: ['docker', 'volume', 'prune', '-f'],
      networks: ['docker', 'network', 'prune', '-f'],
    })
    // What was left out on purpose: nothing forced, nothing that takes named volumes or containers.
    const all = Object.values(CLEANUPS).map((argv) => argv.join(' '))
    expect(all.some((c) => /system|container|--all|--force|--volumes/.test(c))).toBe(false)
    expect(all.filter((c) => c.includes(' -a')).length).toBe(1)
  })

  it('never builds a removal with force, or with a name that could be read as an option', () => {
    const odd: RawImage = { Id: sha('a'), RepoTags: ['--force:latest'], RepoDigests: [], Size: 1, Created: 1, dangling: false }
    expect(listImages([odd], [], stackOf)[0]!.remove).toBeNull()
    expect(listVolumes([{ Name: '-f', Driver: 'weird' }, { Name: 'a b', Driver: 'weird' }], [], stackOf).map((v) => v.remove)).toEqual([null, null])
  })
})

describe('inputs', () => {
  const remove = (kind: string, id: string) => removeObjectInput.safeParse({ host: 'local', kind, id }).success
  it('accepts an image ID, a volume name and a network ID', () => {
    expect(remove('image', sha('a'))).toBe(true)
    expect(remove('volume', 'shop_db.data-1')).toBe(true)
    expect(remove('network', hex('6'))).toBe(true)
  })
  it('refuses anything that could be read as an option, a path or a command', () => {
    for (const bad of ['', '-f', '--force', 'a b', 'a;b', '$(id)', '../x', 'a/b', `x\n-f`, 'x'.repeat(300)]) for (const kind of ['image', 'volume', 'network']) expect(remove(kind, bad)).toBe(false)
    expect(remove('container', 'web')).toBe(false)
    expect(removeObjectInput.safeParse({ host: 'elsewhere', kind: 'volume', id: 'x' }).success).toBe(false)
  })
  it('knows the five cleanups and no other', () => {
    for (const kind of Object.keys(CLEANUPS)) expect(cleanUpInput.safeParse({ host: 'local', kind }).success).toBe(true)
    for (const kind of ['system', 'containers', 'volumes-all', '-a']) expect(cleanUpInput.safeParse({ host: 'local', kind }).success).toBe(false)
  })
})

describe('sizes', () => {
  it('takes Docker’s own totals where it gives them (Docker 29)', () => {
    expect(imageUsage({ LayersSize: 1, ImageUsage: { TotalSize: 1000, Reclaimable: 400 } })).toEqual({ total: 1000, reclaimable: 400 })
    expect(buildCacheUsage({ BuildCacheUsage: { TotalSize: 70, Reclaimable: 60 } })).toEqual({ total: 70, reclaimable: 60 })
    expect(volumeUsage({ VolumeUsage: { TotalSize: 30, Reclaimable: 10 }, Volumes: [{ Name: 'a', UsageData: { Size: 10, RefCount: 0 } }, { Name: 'b', UsageData: { Size: 20, RefCount: 1 } }] })).toEqual({ total: 30, reclaimable: 10, sizes: { a: 10, b: 20 } })
  })

  it('works them out as the docker CLI does where it gives only the parts (Docker 27)', () => {
    // Layers shared between images count once; an image in use keeps its own layers.
    const df = { LayersSize: 1000, Images: [{ Size: 600, SharedSize: 100, Containers: 1 }, { Size: 500, SharedSize: 100, Containers: 0 }] }
    expect(imageUsage(df)).toEqual({ total: 1000, reclaimable: 500 })
    const cache = [{ Size: 50, InUse: false, Shared: false }, { Size: 20, InUse: true, Shared: false }, { Size: 999, InUse: false, Shared: true }]
    expect(buildCacheUsage({ BuildCache: cache })).toEqual({ total: 70, reclaimable: 50 })
    // -1 is Docker's "could not measure": such a volume has no size, and the totals leave it out.
    const volumes = [{ Name: 'a', UsageData: { Size: 10, RefCount: 0 } }, { Name: 'b', UsageData: { Size: 20, RefCount: 2 } }, { Name: 'nfs', UsageData: { Size: -1, RefCount: 0 } }, { Name: 'none' }]
    expect(volumeUsage({ Volumes: volumes })).toEqual({ total: 30, reclaimable: 10, sizes: { a: 10, b: 20 } })
  })

  it('reports nothing rather than zero when Docker sent nothing', () => {
    expect(imageUsage({})).toBeNull()
    expect(buildCacheUsage({})).toBeNull()
    expect(volumeUsage({})).toEqual({ total: 0, reclaimable: 0, sizes: {} })
  })
})
