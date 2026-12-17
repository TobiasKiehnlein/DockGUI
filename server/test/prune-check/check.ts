// Proves the cleanup buttons for real: `pnpm prune-check`.
//
// Not part of `pnpm test`, and never against Docker Desktop itself, which holds other projects'
// data. The cleanups run inside a Docker daemon of their own: a `docker:dind` container on local
// Docker Desktop, started for the run and removed afterwards. DockGUI's engine runs in this process
// and reaches that daemon, for its reads and for the CLI, through a socket that leads nowhere else.
//
//   pnpm prune-check                    Docker 27 (classic image store), then Docker 29 (containerd store)
//   pnpm prune-check 27-dind            one of them
//   pnpm prune-check 29-dind --serve    set the scene, then serve DockGUI on it at http://localhost:5082,
//                                       to click through the dialogs by hand (needs `pnpm build`); Ctrl-C ends it
import { execFile, execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { editSettings, loadConfig, parseSettings, writeSettingsText } from '../../src/config.ts'
import { createEngine, EngineError, type Engine } from '../../src/engine/index.ts'
import { createApp } from '../../src/http.ts'
import type { PruneKind } from '../../src/schema.ts'
import { isolateDockerConfig } from '../setup.ts'

const REPO = path.resolve(import.meta.dirname, '../../..')
const NAME = 'dockgui-prune-check'
const serve = process.argv.includes('--serve')
const tags = process.argv.slice(2).filter((a) => !a.startsWith('--'))

// ---- Docker Desktop: only to start the container, look into it and remove it ----

isolateDockerConfig(path.join(REPO, '.dev/docker-config')) // no registry logins, like the tests
const DESKTOP: NodeJS.ProcessEnv = { ...process.env, DOCKER_CONTEXT: 'desktop-linux' }
delete DESKTOP.DOCKER_HOST
const desktop = (args: string[], input?: string) =>
  execFileSync('docker', ['--context', 'desktop-linux', ...args], { env: DESKTOP, input, encoding: 'utf8', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] }).trim()
/** Run a shell script inside the throwaway daemon's container. */
const inside = (script: string) => desktop(['exec', '-i', NAME, 'sh', '-e'], script)
const removeContainer = () => {
  try {
    desktop(['rm', '-f', '-v', NAME]) // -v: the daemon keeps its images and volumes in an anonymous volume
  } catch {}
}

const desktopName = desktop(['info', '--format', '{{.OperatingSystem}}|{{.Name}}'])
if (!desktopName.startsWith('Docker Desktop|')) throw new Error(`This runs only on local Docker Desktop, but "desktop-linux" reports "${desktopName}".`)

// ---- the engine's side: a Docker config and a socket that lead to the throwaway daemon or nowhere ----

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dgpc-'))
const socket = path.join(dir, 'd.sock')
// Every connection is handed to `docker system dial-stdio` inside the container, which is how the
// docker CLI itself reaches a daemon over SSH. A unix socket in a container cannot be opened from macOS.
const proxy = net
  .createServer((client) => {
    const pipe = spawn('docker', ['--context', 'desktop-linux', 'exec', '-i', NAME, 'docker', 'system', 'dial-stdio'], { env: DESKTOP, stdio: ['pipe', 'pipe', 'ignore'] })
    client.pipe(pipe.stdin).on('error', () => {})
    pipe.stdout.pipe(client)
    client.on('error', () => {}).on('close', () => pipe.kill())
    pipe.on('exit', () => client.destroy())
  })
  .listen(socket)
// Fail closed: this config knows no context at all, so without DOCKER_HOST the CLI stops with
// "context not found" instead of falling back to the machine's own Docker.
fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ currentContext: 'dockgui-prune-check-only' }))
process.env.DOCKER_CONFIG = dir
process.env.DOCKER_HOST = `unix://${socket}`
delete process.env.DOCKER_CONTEXT

const run = promisify(execFile)
let engine = undefined as unknown as Engine // set by `against`, before anything uses it
let daemonName = ''
/** Before anything is removed: the CLI and the engine's reads must both be talking to the throwaway daemon. */
async function onlyThrowaway() {
  const viaCli = (await run('docker', ['info', '--format', '{{.Name}}'])).stdout.trim()
  if (!daemonName || daemonName === desktopName.split('|')[1] || viaCli !== daemonName || engine?.node !== daemonName)
    throw new Error(`Refusing to go on: expected the throwaway daemon "${daemonName}", but the CLI reaches "${viaCli}" and the engine "${engine?.node}".`)
}

// ---- checks ----

const results: [boolean, string][] = []
let label = ''
const check = (ok: unknown, what: string) => {
  results.push([!!ok, `[${label}] ${what}`])
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${label}] ${what}`)
}
async function waitFor<T>(what: () => Promise<T | null | undefined | false> | T | null | undefined | false, name: string, ms = 120_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await Promise.resolve().then(what).catch(() => null)
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${name}`)
    await sleep(200)
  }
}
const lastId = () => engine.activity.list().at(-1)?.id ?? 0
const finished = (words: string, after: number) => waitFor(() => engine.activity.list().find((c) => c.id > after && c.argv.join(' ') === words && c.endedAt !== null), `"${words}" to end`)
const refused = (promise: Promise<unknown>, code: EngineError['code']) => promise.then(() => false, (e) => e instanceof EngineError && e.code === code)
const same = (a: string[], b: string[]) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i])

const lists = {
  images: async () => (await engine.objects.images()).map((i) => ({ ...i, key: i.id, name: i.tags.join(' ') || `untagged ${i.id.slice(7, 19)}` })),
  volumes: async () => (await engine.objects.volumes()).map((v) => ({ ...v, key: v.name, name: v.anonymous ? `anonymous ${v.name.slice(0, 12)}` : v.name })),
  networks: async () => (await engine.objects.networks()).map((n) => ({ ...n, key: n.id })),
}

/** Run one cleanup through the engine and compare what Docker removed with what DockGUI would have shown. */
async function cleanUp(kind: PruneKind, list: () => Promise<{ key: string; name: string; prunedBy: PruneKind[] }[]>, words: string, expected?: string[]) {
  const before = await list()
  const preview = before.filter((o) => o.prunedBy.includes(kind))
  await onlyThrowaway()
  const after = lastId()
  await engine.objects.cleanUp(kind, 'prune-check')
  const command = await finished(words, after)
  const left = new Set((await list()).map((o) => o.key))
  const gone = before.filter((o) => !left.has(o.key))
  const names = (list: { name: string }[]) => list.map((o) => o.name).sort().join(', ') || 'nothing'
  check(command.exitCode === 0 && command.user === 'prune-check' && command.stack === null, `"${words}" ran as one visible command, exit ${command.exitCode}`)
  check(preview.length > 0 && same(gone.map((o) => o.key), preview.map((o) => o.key)), `it removed exactly what the dialog would have listed: ${names(preview)}${same(gone.map((o) => o.key), preview.map((o) => o.key)) ? '' : ` (Docker removed: ${names(gone)})`}`)
  if (expected) check(same(gone.map((o) => o.name), expected), `which is what this scene was built to lose: ${expected.join(', ')}`)
  return left
}

const SCENE = `
mk() { mkdir -p /tmp/i && echo "$1" > /tmp/i/f && tar -C /tmp/i -c f | docker import - "$2" >/dev/null; }
docker pull -q busybox:stable >/dev/null

# images: unused, used by a container that never ran, untagged but in use, untagged and unused
mk a pc-unused:1
mk b pc-single:1 && docker tag pc-single:1 pc-other/single:2
mk c pc-used:1 && docker tag pc-used:1 pc-used:2
docker create --name pc-stopped pc-used:1 /f >/dev/null
mk d pc-moved:1 && docker create --name pc-old pc-moved:1 /f >/dev/null
mk e pc-moved:1 && docker image rm pc-moved:1 >/dev/null
mk f pc-dangle:1 && mk g pc-dangle:1

# volumes: named and unused, named and in use, anonymous and unused, anonymous and in use
docker volume create pc-named >/dev/null
docker volume create pc-single-vol >/dev/null
docker volume create >/dev/null
docker create --name pc-vols -v /data -v pc-held:/held busybox:stable true >/dev/null
docker run --rm -v pc-named:/d busybox:stable dd if=/dev/zero of=/d/blob bs=1k count=300 2>/dev/null

# networks: unused, with a running container, with only a stopped one, and one whose name looks like an option
for n in pc-unused-net pc-single-net pc-running-net pc-stopped-net; do docker network create $n >/dev/null; done
docker network create -- -odd >/dev/null
docker run -d --name pc-runner --network pc-running-net busybox:stable sleep 1d >/dev/null
docker create --name pc-parked --network pc-stopped-net busybox:stable true >/dev/null

# something for the build cache
mkdir -p /tmp/b && printf 'FROM busybox:stable\\nRUN dd if=/dev/zero of=/blob bs=1k count=500\\n' > /tmp/b/Dockerfile
docker build -q -t pc-built:1 /tmp/b >/dev/null 2>&1
`

async function against(tag: string) {
  label = tag
  removeContainer()
  console.log(`\nStarting a throwaway Docker daemon (docker:${tag}) in a container on Docker Desktop…`)
  desktop(['run', '-d', '--privileged', '--name', NAME, `docker:${tag}`])
  await waitFor(() => desktop(['exec', NAME, 'docker', 'info', '--format', '{{.ServerVersion}}']), 'the throwaway daemon')
  daemonName = desktop(['exec', NAME, 'hostname'])
  label = `Docker ${desktop(['exec', NAME, 'docker', 'info', '--format', '{{.ServerVersion}}, {{.Driver}}'])}`
  inside(SCENE)
  engine = await createEngine({ stacksDir: path.join(dir, 'stacks'), updateCheckHours: 0 })
  await onlyThrowaway()

  if (serve) {
    const dev = parseSettings(fs.readFileSync(path.join(REPO, 'dev/dockgui.yml'), 'utf8'))
    writeSettingsText(path.join(dir, 'data'), editSettings('', { stacks_dir: path.join(dir, 'stacks'), port: '5082', update_check_hours: '0', admin_password_hash: dev.admin_password_hash! }))
    const config = loadConfig({ DOCKGUI_DATA_DIR: path.join(dir, 'data') })
    const server = await createApp(config, engine)
    await new Promise<void>((resolve) => server.listen(config.port, resolve))
    console.log(`\nDockGUI on the throwaway daemon (${label}): http://localhost:${config.port}\nSign in as the local admin from dev/dockgui.yml. Ctrl-C stops it and removes the daemon.`)
    await new Promise((resolve) => (['SIGINT', 'SIGTERM'] as const).forEach((s) => process.once(s, resolve)))
    server.close()
    server.closeAllConnections()
    return
  }

  // ---- reading ----
  let images = await lists.images()
  const image = (tag: string) => images.find((i) => i.tags.includes(tag))
  const heldUntagged = images.find((i) => i.usedBy.some((u) => u.name === 'pc-old'))
  check(same(image('pc-single:1')?.tags ?? [], ['pc-other/single:2', 'pc-single:1']) && image('pc-single:1')?.usedBy.length === 0, 'an unused image is listed with all its names')
  check(image('pc-used:1')?.usedBy[0]?.name === 'pc-stopped' && image('pc-used:1')?.usedBy[0]?.running === false && image('pc-used:1')?.remove === null, 'a container that is not running counts as a user of its image')
  check(heldUntagged && !heldUntagged.tags.length && heldUntagged.remove === null && !heldUntagged.prunedBy.length, 'an image without a tag that a container still uses is listed, and nothing would take it')
  check(images.filter((i) => i.dangling && !i.usedBy.length).length === 1, 'exactly one image is dangling and unused')
  const usage = await engine.objects.imageUsage()
  check(usage.images && usage.images.total > 0 && usage.images.reclaimable >= 0 && usage.images.reclaimable <= usage.images.total, `Docker's image totals are read: ${usage.images?.total} bytes, ${usage.images?.reclaimable} reclaimable`)

  let volumes = await lists.volumes()
  const volume = (name: string) => volumes.find((v) => v.name === name)
  check(volumes.filter((v) => v.anonymous).length === 2 && volumes.filter((v) => v.anonymous && v.usedBy.length).length === 1, 'anonymous volumes are told apart, in use or not')
  check(volume('pc-held')?.usedBy[0]?.name === 'pc-vols' && volume('pc-held')?.remove === null && volume('pc-named')?.remove?.join(' ') === 'docker volume rm pc-named', 'a volume is removable only when no container uses it')
  const sizes = await engine.objects.volumeUsage()
  check((sizes.sizes['pc-named'] ?? 0) >= 300_000 && sizes.total >= 300_000, `volume sizes are read: pc-named holds ${sizes.sizes['pc-named']} bytes`)

  let networks = await lists.networks()
  const network = (name: string) => networks.find((n) => n.name === name)
  check(['bridge', 'host', 'none'].every((n) => network(n)?.builtin && network(n)?.remove === null && !network(n)?.prunedBy.length), "Docker's own networks are marked and never offered")
  check(network('pc-running-net')?.usedBy[0]?.running === true && network('pc-running-net')?.remove === null && !network('pc-running-net')?.prunedBy.length, 'a network with a running container is in use')
  check(network('pc-stopped-net')?.usedBy[0]?.name === 'pc-parked' && network('pc-stopped-net')?.remove === null && network('pc-stopped-net')?.prunedBy.includes('networks'), 'a network that only a stopped container names is not offered one by one, and is listed for the cleanup')

  // ---- one by one ----
  const none = lastId()
  check(
    (await refused(engine.objects.remove('image', image('pc-used:1')!.id, '', 'prune-check'), 'CONFLICT')) &&
      (await refused(engine.objects.remove('volume', 'pc-held', 'pc-held', 'prune-check'), 'CONFLICT')) &&
      (await refused(engine.objects.remove('network', network('pc-running-net')!.id, '', 'prune-check'), 'CONFLICT')) &&
      (await refused(engine.objects.remove('network', network('pc-stopped-net')!.id, '', 'prune-check'), 'CONFLICT')) &&
      (await refused(engine.objects.remove('network', network('bridge')!.id, '', 'prune-check'), 'CONFLICT')) &&
      lastId() === none,
    "removing what is in use, or one of Docker's own networks, is refused without running anything",
  )
  await onlyThrowaway()
  let after = lastId()
  await engine.objects.remove('image', image('pc-single:1')!.id, '', 'prune-check')
  check((await finished('docker image rm pc-other/single:2 pc-single:1', after)).exitCode === 0 && !(await lists.images()).some((i) => i.key === image('pc-single:1')!.id), 'an image with names in two repositories is removed by its names')
  after = lastId()
  await engine.objects.remove('volume', 'pc-single-vol', 'pc-single-vol', 'prune-check')
  check((await finished('docker volume rm pc-single-vol', after)).exitCode === 0 && !(await lists.volumes()).some((v) => v.key === 'pc-single-vol'), 'a volume is removed once its name is given')
  after = lastId()
  await engine.objects.remove('network', network('pc-single-net')!.id, '', 'prune-check')
  check((await finished('docker network rm pc-single-net', after)).exitCode === 0, 'a network is removed by name')
  after = lastId()
  await engine.objects.remove('network', network('-odd')!.id, '', 'prune-check')
  check((await finished(`docker network rm ${network('-odd')!.id}`, after)).exitCode === 0 && !(await lists.networks()).some((n) => n.name === '-odd'), 'a network called "-odd" is removed by its ID, never by a name that reads as an option')

  // ---- the cleanups: what Docker removes against what the dialog would list ----
  const untagged = images.find((i) => i.dangling && !i.usedBy.length)!.name
  await cleanUp('images-dangling', lists.images, 'docker image prune -f', [untagged])
  const used = image('pc-used:1')!.id
  const left = await cleanUp('images-unused', lists.images, 'docker image prune -a -f', ['pc-built:1', 'pc-dangle:1', 'pc-unused:1'])
  images = await lists.images()
  check(left.has(used) && left.has(heldUntagged!.key) && images.some((i) => i.tags.includes('busybox:stable')), 'every image a container uses is still there, the untagged one too')
  check(images.find((i) => i.key === used)!.tags.length === 1, `known limit: the image in use lost a spare tag (it had pc-used:1 and pc-used:2, it has ${images.find((i) => i.key === used)!.tags.join(' ')}); the dialog says so`)

  await cleanUp('volumes', lists.volumes, 'docker volume prune -f')
  volumes = await lists.volumes()
  check(volume('pc-named') && volume('pc-held') && volumes.filter((v) => v.anonymous).length === 1, 'the named volumes and the anonymous volume in use are still there')

  await cleanUp('networks', lists.networks, 'docker network prune -f', ['pc-stopped-net', 'pc-unused-net'])
  check((await lists.networks()).some((n) => n.name === 'pc-running-net'), 'the network with a running container is still there')

  // A swarm of one node: a service with no task here still holds its network.
  inside(`
docker swarm init --advertise-addr 127.0.0.1 >/dev/null
docker network create -d overlay pc-ov-unused >/dev/null
docker network create -d overlay pc-ov-service >/dev/null
docker service create --detach --no-resolve-image --name pc-svc --replicas 0 --network pc-ov-service busybox:stable sleep 1d >/dev/null
`)
  // docker_gwbridge appears a moment after the swarm is there.
  networks = await waitFor(async () => {
    const now = await lists.networks()
    return ['pc-ov-service', 'ingress', 'docker_gwbridge'].every((name) => now.some((n) => n.name === name)) && now
  }, 'the swarm networks')
  const held = network('pc-ov-service')
  check(held?.usedBy[0]?.service === true && held.usedBy[0].name === 'pc-svc' && held.remove === null && (await refused(engine.objects.remove('network', held.id, '', 'prune-check'), 'CONFLICT')), 'a swarm network used only by a service without a task here is in use')
  check(['ingress', 'docker_gwbridge'].every((n) => network(n)?.builtin && network(n)?.remove === null && !network(n)?.prunedBy.length), 'ingress and docker_gwbridge are never offered while the host is in a swarm')
  await cleanUp('networks', lists.networks, 'docker network prune -f', ['pc-ov-unused'])
  inside('docker service rm pc-svc >/dev/null; docker swarm leave --force >/dev/null')
  await waitFor(async () => !(await lists.networks()).some((n) => n.scope === 'swarm'), 'the swarm networks to go')
  await sleep(2000) // the swarm lets go of docker_gwbridge a moment after the node has left
  check(!(await lists.networks()).find((n) => n.name === 'docker_gwbridge')?.remove, 'docker_gwbridge is not offered one by one after the swarm either')
  await cleanUp('networks', lists.networks, 'docker network prune -f', ['docker_gwbridge'])

  // The build cache has no list, only a size.
  const cache = (await engine.objects.imageUsage()).buildCache
  await onlyThrowaway()
  after = lastId()
  await engine.objects.cleanUp('build-cache', 'prune-check')
  const cleared = await finished('docker builder prune -f', after)
  const cacheAfter = (await engine.objects.imageUsage()).buildCache
  check(cleared.exitCode === 0 && cache && cacheAfter && cache.total > 0 && cacheAfter.total < cache.total, `"docker builder prune -f" shrank the build cache from ${cache?.total} to ${cacheAfter?.total} bytes (${cache?.reclaimable} were shown as reclaimable)`)
}

const end = () => {
  engine?.close()
  proxy.close()
  removeContainer()
  fs.rmSync(dir, { recursive: true, force: true })
}
// Ctrl-C in the middle of a run must not leave the daemon behind. (With --serve it ends the serving instead.)
if (!serve) for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => (end(), process.exit(130)))
let failed = false
try {
  for (const tag of tags.length ? tags : serve ? ['29-dind'] : ['27-dind', '29-dind']) {
    await against(tag)
    engine.close()
  }
} catch (e) {
  failed = true
  console.error(`\n${(e as Error).stack ?? e}`)
} finally {
  end()
}
const passed = results.filter(([ok]) => ok).length
if (!serve) console.log(`\n${passed} of ${results.length} checks passed${failed ? ', and the run stopped early' : ''}. The throwaway daemon is removed.`)
process.exit(failed || passed < results.length ? 1 : 0)
