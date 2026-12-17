// Update checks against a real registry, and Home Assistant's side of it against a real broker.
// Both run in containers on local Docker Desktop (dev/compose.yaml, started by test/setup.ts):
// the registry on localhost:5980, the broker on localhost:1884. Nothing here uses a real
// registry login, broker or Home Assistant.
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import mqtt from 'mqtt'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createEngine, type Engine } from '../src/engine/index.ts'
import { startMqtt, topics } from '../src/mqtt.ts'
import type { Command, Snapshot } from '../src/schema.ts'

const run = promisify(execFile)
const docker = (...args: string[]) => run('docker', args).then((r) => r.stdout.trim())

const id = Math.random().toString(36).slice(2, 8)
const root = path.resolve(import.meta.dirname, '../../.dev', `test-updates-${id}`) // scratch, inside the repo, gitignored
const stacksDir = path.join(root, 'stacks')
const dataDir = path.join(root, 'data')
const name = `dgu-${id}`
const REGISTRY = 'localhost:5980'
const APP = `${REGISTRY}/${name}/app:stable`
const GHOST = `${REGISTRY}/${name}/ghost:stable`
const MINE = `dockgui.test=${name}` // a label on every image this run builds, to find them all again at the end
const ACCEPT = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'

/** What the registry has under a tag right now. */
const registryDigest = async (image: string) => {
  const [repo, tag] = image.slice(REGISTRY.length + 1).split(':')
  const res = await fetch(`http://${REGISTRY}/v2/${repo}/manifests/${tag}`, { method: 'HEAD', headers: { Accept: ACCEPT } })
  return res.headers.get('docker-content-digest')!
}

/**
 * Put a small image that differs by `revision` under `image` in the registry, the way a publisher
 * would: this host's own copy of the tag is not touched, so only a pull brings the new one here.
 */
async function push(image: string, revision: number, ...flags: string[]) {
  const context = path.join(root, 'context')
  await fs.mkdir(context, { recursive: true })
  await fs.writeFile(path.join(context, 'Dockerfile'), `FROM busybox:stable\nLABEL revision=${revision} ${MINE}\n`)
  // Build and push under a tag of its own, then point the real tag at it inside the registry.
  const [repo, tag] = image.slice(REGISTRY.length + 1).split(':')
  const staging = `${REGISTRY}/${repo}:build-${revision}`
  await docker('build', '-q', ...flags, '-t', staging, context)
  await docker('push', '-q', staging)
  await docker('image', 'rm', staging)
  const built = await fetch(`http://${REGISTRY}/v2/${repo}/manifests/build-${revision}`, { headers: { Accept: ACCEPT } })
  const moved = await fetch(`http://${REGISTRY}/v2/${repo}/manifests/${tag}`, { method: 'PUT', headers: { 'Content-Type': built.headers.get('content-type')! }, body: await built.arrayBuffer() })
  expect(moved.status).toBe(201)
  return registryDigest(image)
}

const service = (svc: string, image: string, extra = '') => `  ${svc}:\n    image: ${image}\n    command: sleep 3600\n    stop_grace_period: 1s\n${extra}`
const composeFile = (pinnedTo: string) =>
  'services:\n' +
  service('app', APP) +
  service('quiet', APP, '    labels:\n      dockgui.update-check: "false"\n') +
  service('pinned', `${REGISTRY}/${name}/app@${pinnedTo}`) +
  service('ghost', GHOST) +
  '  built:\n    build: ./built\n    command: sleep 3600\n    stop_grace_period: 1s\n'

let engine: Engine

async function waitFor<T>(what: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 90_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await what()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await sleep(250)
  }
}
const stack = async (e = engine) => (await e.stacks()).find((s) => s.name === name)
const updateOf = async (svc: string, e = engine) => (await stack(e))?.services.find((s) => s.name === svc)?.update
const statuses = async () => Object.fromEntries((await stack())!.services.map((s) => [s.name, s.update?.status]))
const text = (c: Command) => c.argv.join(' ')
const lastId = () => engine.activity.list().at(-1)?.id ?? 0
const finished = (part: string, after = 0) => waitFor(() => engine.activity.list().find((c) => c.stack === name && c.id > after && text(c).includes(part) && c.endedAt !== null))

beforeAll(async () => {
  expect(process.env.DOCKER_CONTEXT).toBe('desktop-linux')
  expect(await docker('info', '--format', '{{.OperatingSystem}}')).toBe('Docker Desktop')
  engine = await createEngine({ stacksDir, dataDir, updateCheckHours: 0 })
})

afterAll(async () => {
  engine?.close()
  await docker('compose', '-p', name, 'down', '--timeout', '1').catch(() => {})
  // Only what this run made, found by its label rather than by name: when a pull moves a tag on,
  // Docker keeps the image the containers were running as a dangling one, which has no name left.
  const mine = (await docker('image', 'ls', '--all', '--quiet', '--no-trunc', '--filter', `label=${MINE}`)).split('\n').filter(Boolean)
  for (const image of new Set(mine)) await docker('image', 'rm', '-f', image).catch(() => {})
  await fs.rm(root, { recursive: true, force: true })
}, 120_000)

describe('update checks against a registry', () => {
  let v1 = ''
  let v2 = ''
  const snapshots: Snapshot[] = []

  it('deploys a stack whose images come from the registry', async () => {
    v1 = await push(APP, 1) // an index: Docker Desktop adds an attestation next to the image
    await push(GHOST, 1, '--provenance=false') // a single manifest
    await engine.create(name, 'compose')
    await fs.mkdir(path.join(stacksDir, name, 'built'))
    await fs.writeFile(path.join(stacksDir, name, 'built', 'Dockerfile'), `FROM busybox:stable\nLABEL ${MINE}\n`)
    engine.onChange((s) => snapshots.push(s))
    const before = lastId()
    expect((await engine.deploy(name, { compose: composeFile(v1), env: '' }, 'tester')).validation.ok).toBe(true)
    expect((await finished('compose up', before)).exitCode).toBe(0)
    await waitFor(async () => (await stack())?.status === 'running')
  }, 180_000)

  it('has checked nothing yet, and already knows what it will not check', async () => {
    expect(await statuses()).toEqual({ app: 'unchecked', built: 'skipped', ghost: 'unchecked', pinned: 'skipped', quiet: 'skipped' })
    expect((await updateOf('pinned'))!.detail).toBe('Pinned to a digest, so there is nothing newer to find')
    expect((await updateOf('quiet'))!.detail).toBe('Opted out with the label dockgui.update-check=false')
    expect((await updateOf('built'))!.detail).toBe('Built on this host, not pulled from a registry')
    expect(engine.snapshot().updates).toEqual({ checking: false, checkedAt: null, everyHours: 0 })
  })

  it('finds everything current after the first check', async () => {
    snapshots.length = 0
    const started = Date.now()
    await engine.checkUpdates()
    expect(await statuses()).toEqual({ app: 'current', built: 'skipped', ghost: 'current', pinned: 'skipped', quiet: 'skipped' })
    expect(await updateOf('app')).toMatchObject({ image: APP, installed: v1, latest: v1, detail: '' })
    expect((await updateOf('app'))!.checkedAt).toBeGreaterThanOrEqual(started)
    // watchers were told that a check was running, and when it was done
    expect(snapshots.some((s) => s.updates.checking)).toBe(true)
    expect(snapshots.at(-1)!.updates).toMatchObject({ checking: false, everyHours: 0 })
    expect(snapshots.at(-1)!.updates.checkedAt).toBeGreaterThanOrEqual(started)
  })

  it('remembers what the registries said in the data folder, and nothing else', async () => {
    const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'update-checks.json'), 'utf8'))
    // One entry per tracked tag; skipped services ask nobody. (Other stacks on this machine are checked
    // too, as they would be in real use; only this run's own are looked at here.)
    expect(Object.keys(saved.remotes).filter((key) => key.includes(name)).sort()).toEqual([APP, GHOST])
    expect(Object.keys(saved).sort()).toEqual(['checkedAt', 'remotes'])
    expect(Object.keys(saved.remotes[APP]).sort()).toEqual(['checkedAt', 'children', 'digest', 'error']) // no logins, no tokens
    expect(saved.remotes[APP]).toMatchObject({ digest: v1, error: null })
    expect(saved.checkedAt).toBe(engine.snapshot().updates.checkedAt)
  })

  it('shows an update once the tag points to a new image', async () => {
    v2 = await push(APP, 2)
    expect(v2).not.toBe(v1)
    expect((await updateOf('app'))!.status).toBe('current') // nothing changes until someone asks the registry
    await engine.checkUpdates()
    expect(await updateOf('app')).toMatchObject({ status: 'available', installed: v1, latest: v2 })
    expect(await statuses()).toEqual({ app: 'available', built: 'skipped', ghost: 'current', pinned: 'skipped', quiet: 'skipped' }) // "quiet" runs the same old image and stays quiet
  })

  it('still knows after a restart, without asking again', async () => {
    const restarted = await createEngine({ stacksDir, dataDir, updateCheckHours: 0 })
    try {
      expect(await updateOf('app', restarted)).toMatchObject({ status: 'available', installed: v1, latest: v2 })
      expect(restarted.snapshot().updates.checkedAt).toBe(engine.snapshot().updates.checkedAt)
    } finally {
      restarted.close()
    }
  })

  it('asked to hide them: a stopped stack shows no update, and shows it again once it runs', async () => {
    const hiding = await createEngine({ stacksDir, dataDir, updateCheckHours: 0, hideStoppedUpdates: true })
    try {
      expect((await updateOf('app', hiding))!.status).toBe('available') // it runs
      const before = lastId()
      await engine.act(name, 'stop', 'tester')
      try {
        expect((await finished('compose stop', before)).exitCode).toBe(0)
        await waitFor(async () => (await stack(hiding))?.status === 'stopped')
        expect(await updateOf('app', hiding)).toMatchObject({ status: 'hidden', installed: v1, latest: v2 })
        expect((await updateOf('app'))!.status).toBe('available') // the engine that was not asked shows it as before
      } finally {
        // Also when this test fails: the tests after it need the stack running.
        const stopped = lastId()
        await engine.act(name, 'start', 'tester')
        expect((await finished('compose start', stopped)).exitCode).toBe(0)
      }
      await waitFor(async () => (await updateOf('app', hiding))?.status === 'available')
    } finally {
      hiding.close()
    }
  }, 120_000)

  it('never installs by itself: the old image keeps running', async () => {
    const running = await docker('ps', '--filter', `label=com.docker.compose.project=${name}`, '--filter', 'label=com.docker.compose.service=app', '--format', '{{.Image}}')
    expect(running).toBe(APP)
    expect(engine.activity.list().some((c) => text(c).includes('pull'))).toBe(false)
  })

  it('updates on request, and then the update is gone without another check', async () => {
    const checkedAt = engine.snapshot().updates.checkedAt
    const before = lastId()
    await engine.act(name, 'update', 'tester')
    expect((await stack())!.updating).toBe(true)
    expect((await finished('compose pull', before)).exitCode).toBe(0)
    expect((await finished('compose up', before)).exitCode).toBe(0)
    await waitFor(async () => (await updateOf('app'))?.status === 'current')
    expect(await updateOf('app')).toMatchObject({ installed: v2, latest: v2 })
    await waitFor(async () => (await stack())?.updating === false)
    expect(engine.snapshot().updates.checkedAt).toBe(checkedAt)
    // "quiet" was updated along with the rest of the stack; it just never reported
    expect(await statuses()).toEqual({ app: 'current', built: 'skipped', ghost: 'current', pinned: 'skipped', quiet: 'skipped' })
  }, 120_000)

  it('set to update itself: the next check that finds a newer image installs it', async () => {
    const marker = () => fs.readFile(path.join(stacksDir, name, '.dockgui.yaml'), 'utf8').catch(() => '')
    const latest = await push(APP, 20)
    const before = lastId()
    await engine.setAutoUpdate(name, true)
    expect((await stack())!.autoUpdate).toBe(true)
    expect(await marker()).toContain('auto_update: true')
    expect(engine.activity.list().filter((c) => c.id > before)).toEqual([]) // switching it on runs nothing
    try {
      await engine.checkUpdates()
      expect(await finished('compose pull', before)).toMatchObject({ exitCode: 0, user: 'auto-update' })
      expect((await finished('compose up', before)).exitCode).toBe(0)
      await waitFor(async () => (await updateOf('app'))?.status === 'current')
      expect(await updateOf('app')).toMatchObject({ installed: latest, latest })
      await waitFor(async () => (await stack())?.updating === false)
      // Nothing newer: the next check touches nothing.
      const settled = lastId()
      await engine.checkUpdates()
      expect(engine.activity.list().filter((c) => c.id > settled)).toEqual([])
    } finally {
      // Also when this test fails: the tests after it count on updates waiting to be asked for.
      await engine.setAutoUpdate(name, false)
    }
    expect((await stack())!.autoUpdate).toBe(false)
    expect(await marker()).not.toContain('auto_update')
  }, 180_000)

  it('reports a tag it cannot look up as failed, never as an update, and still checks the rest', async () => {
    const res = await fetch(`http://${REGISTRY}/v2/${name}/ghost/manifests/${await registryDigest(GHOST)}`, { method: 'DELETE' })
    expect(res.status).toBe(202)
    await push(APP, 3)
    await engine.checkUpdates()
    const ghost = (await updateOf('ghost'))!
    expect(ghost.status).toBe('failed')
    expect(ghost.detail).toBe(`${name}/ghost:stable was not found on ${REGISTRY}`)
    expect(ghost.latest).toBe(null)
    expect((await updateOf('app'))!.status).toBe('available') // the other tag was checked all the same
    expect(JSON.parse(await fs.readFile(path.join(dataDir, 'update-checks.json'), 'utf8')).remotes[GHOST]).toMatchObject({ digest: null, error: ghost.detail })
  }, 60_000)
})

describe('the schedule', () => {
  it('checks on its own, again and again, with no browser and nobody asking', async () => {
    const quietly = await createEngine({ stacksDir, dataDir: path.join(root, 'data-scheduled'), updateCheckHours: 1.5 / 3600 }) // every 1.5 s
    try {
      expect(quietly.snapshot().updates).toMatchObject({ checkedAt: null, everyHours: 1.5 / 3600 })
      const first = await waitFor(() => quietly.snapshot().updates.checkedAt, 20_000)
      const second = await waitFor(() => (quietly.snapshot().updates.checkedAt! > first ? quietly.snapshot().updates.checkedAt : null), 20_000)
      expect(second).toBeGreaterThan(first)
      expect((await updateOf('app', quietly))!.status).toBe('available') // revision 3 is waiting
      expect(quietly.activity.list().some((c) => /pull|up -d|stack deploy/.test(text(c)))).toBe(false) // it looked, it did not touch
    } finally {
      quietly.close()
    }
  }, 60_000)

  it('does not check on its own when the interval is 0', async () => {
    const never = await createEngine({ stacksDir, dataDir: path.join(root, 'data-never'), updateCheckHours: 0 })
    try {
      await sleep(2500)
      expect(never.snapshot().updates).toEqual({ checking: false, checkedAt: null, everyHours: 0 })
    } finally {
      never.close()
    }
  })
})

describe('Home Assistant over MQTT', () => {
  const node = `test-${id}` // keeps this run's topics apart from anything else on the broker
  const t = topics(node)
  const discovery = t.discovery(name)
  const autoSwitch = t.autoDiscovery(name)
  // What version 0.1.1 announced for a stack: a device with an entity and a state per service.
  const legacyDevice = `homeassistant/device/${t.device(name)}/config`
  const legacyState = `${t.base}/${name}/app/state`
  const BROKER = 'mqtt://localhost:1884'
  let watcher: mqtt.MqttClient
  const latest = new Map<string, string>() // newest payload per topic
  const log: { topic: string; payload: string }[] = []
  const json = (topic: string) => JSON.parse(latest.get(topic) || 'null')
  const publish = (topic: string, payload: string, retain = false) => watcher.publishAsync(topic, payload, { retain, qos: 1 })
  let adapter: ReturnType<typeof startMqtt> | undefined
  const start = (install: boolean) => (adapter = startMqtt({ url: BROKER, username: undefined, password: undefined, install }, engine, { version: 'test', publicUrl: null, node }))

  beforeAll(async () => {
    watcher = await mqtt.connectAsync(BROKER)
    watcher.on('message', (topic, payload) => {
      latest.set(topic, payload.toString())
      log.push({ topic, payload: payload.toString() })
    })
    // Leftovers of an earlier run: an entity and a state of a stack that is gone, a stale command,
    // and this stack as version 0.1.1 announced it.
    await publish(t.discovery('gone'), JSON.stringify({ unique_id: t.device('gone') }), true)
    await publish(t.state('gone'), '{"installed_version":"x"}', true)
    await publish(t.command(name), 'install', true)
    await publish(legacyDevice, JSON.stringify({ dev: { ids: t.device(name) }, cmps: { app: { p: 'update', unique_id: `${t.device(name)}_app`, state_topic: legacyState } } }), true)
    await publish(legacyState, '{"installed_version":"x"}', true)
    await watcher.subscribeAsync([`${t.base}/#`, 'homeassistant/update/+/config', 'homeassistant/switch/+/config', 'homeassistant/device/+/config'], { qos: 1 })
  })
  afterAll(async () => {
    await adapter?.close().catch(() => {})
    // Leave nothing retained on the broker.
    for (const topic of latest.keys()) if (topic.startsWith(t.base) || topic.includes(t.device(''))) await publish(topic, '', true)
    await watcher?.endAsync()
  })

  it('announces the stack as a device with one update entity', async () => {
    start(false)
    await waitFor(() => latest.get(t.availability) === 'online' && latest.get(discovery), 15_000)
    expect(json(discovery)).toEqual({
      name: null,
      unique_id: t.device(name),
      state_topic: t.state(name),
      availability_topic: t.availability,
      dev: { ids: t.device(name), name, mf: 'DockGUI', mdl: 'Compose stack' },
      o: { name: 'DockGUI', sw: 'test', url: 'https://github.com/TobiasKiehnlein/DockGUI' },
    })
  })

  it('states the versions of the tracked services: an update for the tag that moved, none for the check that failed', async () => {
    const state = await waitFor(() => json(t.state(name)), 15_000)
    // app and ghost, not the pinned, opted-out or locally built ones
    const [app, ghost, ...more] = state.installed_version.split(', ')
    const [appLatest, ghostLatest] = state.latest_version.split(', ')
    expect(more).toEqual([])
    expect(app).toMatch(/^stable@[0-9a-f]{12}$/)
    expect(appLatest).toMatch(/^stable@[0-9a-f]{12}$/)
    expect(appLatest).not.toBe(app) // revision 3 is in the registry
    expect(ghostLatest).toBe(ghost)
    expect(state.release_summary).toBe(`Newer image for app (${APP})`)
    expect(state.in_progress).toBe(false)
  })

  it('clears what an earlier run left on the broker, and the entities per service of version 0.1.1', async () => {
    await waitFor(() => [t.discovery('gone'), t.state('gone'), t.command(name), legacyDevice, legacyState].every((topic) => latest.get(topic) === ''), 15_000)
  })

  it('offers no install, and ignores install commands, while that is switched off', async () => {
    expect(JSON.stringify(json(discovery))).not.toContain('command_topic')
    const before = lastId()
    await publish(t.command(name), 'install')
    await publish(t.autoCommand(name), 'ON') // and no auto-update either: that would install just the same
    await sleep(2500)
    expect(engine.activity.list().filter((c) => c.id > before)).toEqual([])
    expect((await stack())!.updating).toBe(false)
    expect((await stack())!.autoUpdate).toBe(false)
    expect(latest.get(autoSwitch)).toBeUndefined()
    expect(latest.get(t.autoState(name))).toBeUndefined()
  })

  it('sends discovery again when Home Assistant announces itself', async () => {
    const count = () => log.filter((m) => m.topic === discovery && m.payload).length
    const before = count()
    await publish('homeassistant/status', 'online')
    await waitFor(() => count() > before, 15_000)
    expect(json(discovery).unique_id).toBe(t.device(name))
  })

  it('says offline when DockGUI stops', async () => {
    await adapter!.close()
    adapter = undefined
    await waitFor(() => latest.get(t.availability) === 'offline', 15_000)
  })

  it('with installs switched on: offers install, and an install command updates the stack', async () => {
    start(true)
    await waitFor(() => json(discovery)?.command_topic, 15_000)
    expect(json(discovery)).toMatchObject({ command_topic: t.command(name), payload_install: 'install' })

    let before = lastId()
    await publish(t.command(name), 'reboot') // not the install payload
    await sleep(1500)
    expect(engine.activity.list().filter((c) => c.id > before)).toEqual([])

    await push(GHOST, 2, '--provenance=false') // the tag that went missing is back, so the whole stack can be pulled
    before = lastId()
    log.length = 0
    await publish(t.command(name), 'install')
    const pull = await finished('compose pull', before)
    expect(pull).toMatchObject({ exitCode: 0, user: 'Home Assistant' })
    expect((await finished('compose up', before)).exitCode).toBe(0)
    const after = await waitFor(() => {
      const state = json(t.state(name))
      return state && state.latest_version === state.installed_version && state.in_progress === false && state
    }, 30_000)
    expect(after.release_summary).toBe('')
    // Home Assistant saw the update running
    expect(log.some((m) => m.topic === t.state(name) && m.payload.includes('"in_progress":true'))).toBe(true)
    expect((await updateOf('app'))!.status).toBe('current')
  }, 120_000)

  it('with installs switched on: offers a switch for auto-update, and follows it both ways', async () => {
    await waitFor(() => json(autoSwitch), 15_000)
    expect(json(autoSwitch)).toMatchObject({ name: 'Auto-update', state_topic: t.autoState(name), command_topic: t.autoCommand(name), dev: json(discovery).dev })
    expect(latest.get(t.autoState(name))).toBe('OFF')
    const before = lastId()
    try {
      await publish(t.autoCommand(name), 'yes') // not what a switch sends
      await sleep(1500)
      expect((await stack())!.autoUpdate).toBe(false)
      await publish(t.autoCommand(name), 'ON')
      await waitFor(async () => (await stack())?.autoUpdate && latest.get(t.autoState(name)) === 'ON', 15_000)
      expect(await fs.readFile(path.join(stacksDir, name, '.dockgui.yaml'), 'utf8')).toContain('auto_update: true')
      // Switched on in DockGUI, or by hand in the file, Home Assistant hears of it too.
      await engine.setAutoUpdate(name, false)
      await waitFor(() => latest.get(t.autoState(name)) === 'OFF', 15_000)
      await engine.setAutoUpdate(name, true)
      await waitFor(() => latest.get(t.autoState(name)) === 'ON', 15_000)
    } finally {
      await publish(t.autoCommand(name), 'OFF')
    }
    await waitFor(async () => (await stack())?.autoUpdate === false && latest.get(t.autoState(name)) === 'OFF', 15_000)
    expect(engine.activity.list().filter((c) => c.id > before)).toEqual([]) // the switch alone runs nothing
  }, 60_000)

  it('takes the device away when the stack is deleted', async () => {
    const before = lastId()
    await engine.remove(name, name, 'tester')
    await finished('rm -r', before)
    await waitFor(() => [discovery, t.state(name), autoSwitch, t.autoState(name)].every((topic) => latest.get(topic) === ''), 30_000)
  }, 90_000)
})
