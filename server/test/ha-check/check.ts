// Checks DockGUI's MQTT discovery against a real Home Assistant: `pnpm ha-check`.
// Not part of `pnpm test`: it pulls the Home Assistant image (about 2 GB) and takes a few minutes.
//
// Home Assistant and its broker run in containers on local Docker Desktop (compose.yaml next to
// this file), started fresh for every run and removed afterwards. DockGUI's engine and MQTT code
// run in this process. The Home Assistant account is made for the run, with a random password.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import mqtt from 'mqtt'
import { isolateDockerConfig } from '../setup.ts'

const REPO = path.resolve(import.meta.dirname, '../../..')
// Only ever local Docker Desktop, with a Docker config of its own (no registry logins), like the tests.
process.env.DOCKER_CONTEXT = 'desktop-linux'
isolateDockerConfig(path.join(REPO, '.dev/docker-config'))
const { createEngine } = await import('../../src/engine/index.ts')
const { startMqtt, topics } = await import('../../src/mqtt.ts')

const run = promisify(execFile)
const docker = (...args: string[]) => run('docker', ['--context', 'desktop-linux', ...args]).then((r) => r.stdout.trim())
const HA = 'http://localhost:8123'
const BROKER = 'mqtt://localhost:1885'
const REGISTRY = 'localhost:5980'
const name = 'ha-demo'
const IMAGE = `${REGISTRY}/${name}/app:stable`
const root = path.join(REPO, '.dev/ha-check')
const helpers = path.join(REPO, 'dev/compose.yaml')
const own = path.join(import.meta.dirname, 'compose.yaml')
const ACCEPT = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'

const results: [boolean, string][] = []
const check = (ok: unknown, what: string) => {
  results.push([!!ok, what])
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`)
}
async function waitFor<T>(what: () => Promise<T | null | undefined | false> | T | null | undefined | false, label: string, ms = 120_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await Promise.resolve(what()).catch(() => null)
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await sleep(1000)
  }
}

/** Put a new revision under the tag in the registry, the way a publisher would: the local copy of the tag stays. */
async function publish(revision: number) {
  const context = path.join(root, 'context')
  await fs.mkdir(context, { recursive: true })
  await fs.writeFile(path.join(context, 'Dockerfile'), `FROM busybox:stable\nLABEL revision=${revision}\n`)
  const staging = `${REGISTRY}/${name}/app:build-${revision}`
  await docker('build', '-q', '-t', staging, context)
  await docker('push', '-q', staging)
  await docker('image', 'rm', staging)
  const built = await fetch(`http://${REGISTRY}/v2/${name}/app/manifests/build-${revision}`, { headers: { Accept: ACCEPT } })
  await fetch(`http://${REGISTRY}/v2/${name}/app/manifests/stable`, { method: 'PUT', headers: { 'Content-Type': built.headers.get('content-type')! }, body: await built.arrayBuffer() })
}

/** Everything a run leaves on Docker Desktop and on disk. Also run first, in case the last run broke off. */
async function cleanUp() {
  await docker('compose', '-p', name, 'down', '--timeout', '1').catch(() => {})
  await docker('compose', '-f', own, 'down', '--volumes', '--timeout', '5')
  // An old local image would look like an update.
  const mine = (await docker('image', 'ls', '--format', '{{.Repository}}@{{.ID}}')).split('\n').filter((l) => l.startsWith(`${REGISTRY}/${name}/`))
  for (const l of mine) await docker('image', 'rm', '-f', l.split('@')[1]!).catch(() => {})
  await fs.rm(root, { recursive: true, force: true })
}

if ((await docker('info', '--format', '{{.OperatingSystem}}')) !== 'Docker Desktop') throw new Error('This check runs only against local Docker Desktop.')
const helpersWereRunning = (await docker('compose', '-f', helpers, 'ps', '-q', '--status', 'running')) !== ''
await docker('compose', '-f', helpers, 'up', '-d', '--wait') // the registry the test images go to
await cleanUp()
await docker('compose', '-f', own, 'up', '-d')

// ---- Home Assistant: first-run setup with an account for this run, then the MQTT integration ----

console.log('Waiting for Home Assistant to start…')
await waitFor(() => fetch(`${HA}/api/onboarding`).then((r) => r.ok), 'Home Assistant', 300_000)
const client_id = `${HA}/`
const user = await fetch(`${HA}/api/onboarding/users`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ client_id, name: 'DockGUI check', username: 'dockgui-check', password: randomBytes(18).toString('base64url'), language: 'en' }),
}).then((r) => r.json())
const token: string = (await fetch(`${HA}/auth/token`, { method: 'POST', body: new URLSearchParams({ client_id, grant_type: 'authorization_code', code: user.auth_code }) }).then((r) => r.json())).access_token
const api = (p: string, body?: object) =>
  fetch(`${HA}${p}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
for (const [step, body] of [['core_config', {}], ['analytics', {}], ['integration', { client_id, redirect_uri: `${HA}/?auth_callback=1` }]] as const) await api(`/api/onboarding/${step}`, body)

/** One request over Home Assistant's WebSocket API, which is where the device registry is. */
async function ws<T>(message: object): Promise<T> {
  const socket = new WebSocket(`${HA.replace('http', 'ws')}/api/websocket`)
  try {
    return await new Promise<T>((resolve, reject) => {
      socket.onerror = () => reject(new Error('WebSocket error'))
      socket.onmessage = (e) => {
        const m = JSON.parse(String(e.data))
        if (m.type === 'auth_required') socket.send(JSON.stringify({ type: 'auth', access_token: token }))
        else if (m.type === 'auth_ok') socket.send(JSON.stringify({ id: 1, ...message }))
        else if (m.type === 'result') (m.success ? resolve(m.result) : reject(new Error(JSON.stringify(m.error))))
        else if (m.type === 'auth_invalid') reject(new Error('auth invalid'))
      }
    })
  } finally {
    socket.close()
  }
}

const flow = await api('/api/config/config_entries/flow', { handler: 'mqtt', show_advanced_options: false }).then((r) => r.json())
const done = await api(`/api/config/config_entries/flow/${flow.flow_id}`, { broker: 'mqtt', port: 1883, protocol: '5', other_settings: { set_client_cert: false, set_ca_cert: 'off', transport: 'tcp' } }).then((r) => r.json())
if (done.type !== 'create_entry') throw new Error(`Could not set up MQTT in Home Assistant: ${JSON.stringify(done).slice(0, 400)}`)
const version: string = (await api('/api/config').then((r) => r.json())).version
console.log(`Home Assistant ${version} is set up with the MQTT integration.\n`)

// ---- DockGUI: a stack from the test registry, and the MQTT code ----

await publish(1)
const engine = await createEngine({ stacksDir: path.join(root, 'stacks'), dataDir: path.join(root, 'data'), updateCheckHours: 0 })
const node = 'ha-check'
const t = topics(node)
await engine.create(name, 'compose')
const svc = (n: string, extra = '') => `  ${n}:\n    image: ${IMAGE}\n    command: sleep 3600\n    stop_grace_period: 1s\n${extra}`
await engine.deploy(name, { compose: 'services:\n' + svc('app') + svc('worker') + svc('quiet', '    labels:\n      dockgui.update-check: "false"\n'), env: '' }, 'check')
await waitFor(async () => (await engine.stacks()).find((s) => s.name === name)?.status === 'running', 'the stack to run')
await engine.checkUpdates()

const start = (install: boolean) => startMqtt({ url: BROKER, username: undefined, password: undefined, install }, engine, { version: 'check', publicUrl: 'http://localhost:5173', node })

type State = { entity_id: string; state: string; attributes: Record<string, any> }
type Device = { name: string; manufacturer: string; model: string; configuration_url: string; identifiers: unknown }
/** The update entities of a stack: the one named like the stack, and any named "<stack> <service>" as version 0.1.1 made them. */
const updates = async (stack: string): Promise<State[]> =>
  (await api('/api/states').then((r) => r.json())).filter((s: State) => s.entity_id.startsWith('update.') && (s.attributes.friendly_name === stack || String(s.attributes.friendly_name).startsWith(`${stack} `)))
const entity = async () => (await updates(name)).find((s) => s.attributes.friendly_name === name)
const devices = async () => (await ws<Device[]>({ type: 'config/device_registry/list' })).filter((d) => JSON.stringify(d.identifiers).includes(`"${t.device(name)}"`))
const install = (entity_id: string) => api('/api/services/update/install', { entity_id })
/** The auto-update switch of the stack, which Home Assistant names after the device and the entity. */
const autoSwitch = async (): Promise<State | undefined> => (await api('/api/states').then((r) => r.json())).find((s: State) => s.entity_id.startsWith('switch.') && s.attributes.friendly_name === `${name} Auto-update`)
const autoUpdate = async () => (await engine.stacks()).find((s) => s.name === name)?.autoUpdate
const INSTALL = 1 // UpdateEntityFeature.INSTALL
const hand = await mqtt.connectAsync(BROKER)

// 0. what version 0.1.1 left in Home Assistant: the stack as a device with an update entity per service
const legacyState = (service: string) => `${t.base}/${name}/${service}/state`
await hand.publishAsync(t.availability, 'online', { retain: true, qos: 1 })
for (const service of ['app', 'worker']) await hand.publishAsync(legacyState(service), JSON.stringify({ installed_version: 'stable@000000000000', latest_version: 'stable@000000000000', in_progress: false }), { retain: true, qos: 1 })
await hand.publishAsync(
  `homeassistant/device/${t.device(name)}/config`,
  JSON.stringify({
    dev: { ids: t.device(name), name, mf: 'DockGUI', mdl: 'Compose stack' },
    o: { name: 'DockGUI', sw: '0.1.1', url: 'https://github.com/TobiasKiehnlein/DockGUI' },
    availability_topic: t.availability,
    cmps: Object.fromEntries(['app', 'worker'].map((service) => [service, { p: 'update', unique_id: `${t.device(name)}_${service}`, name: service, title: IMAGE, state_topic: legacyState(service) }])),
  }),
  { retain: true, qos: 1 },
)
await waitFor(async () => (await updates(name)).length === 2, 'the entities per service of version 0.1.1 to appear in Home Assistant')
const legacy = (await updates(name)).map((s) => s.attributes.friendly_name).sort().join(', ')

// 1. discovery
let adapter = start(false)
await waitFor(async () => (await entity()) && (await updates(name)).length === 1, 'the stack to be one update entity in Home Assistant')
check(true, `an upgrade from version 0.1.1 leaves nothing behind: Home Assistant had "${legacy}" and now has only "${(await updates(name)).map((s) => s.attributes.friendly_name).join(', ')}"`)
const found = await devices()
check(found.length === 1 && found[0]!.name === name, `one device per stack: Home Assistant has device "${found[0]?.name}" (manufacturer ${found[0]?.manufacturer}, model ${found[0]?.model})`)
check(found[0]?.manufacturer === 'DockGUI' && found[0]?.model === 'Compose stack' && found[0]?.configuration_url === `http://localhost:5173/stack/${name}`, 'the device carries DockGUI as manufacturer, the stack kind as model, and a link back to DockGUI')
const app = (await entity())!
check(app.entity_id === `update.${name.replace(/-/g, '_')}`, `one update entity for the whole stack, named like the stack: ${app.entity_id} ("${app.attributes.friendly_name}"), although two services are checked`)
check(app.state === 'off' && app.attributes.installed_version === app.attributes.latest_version, `no update yet: state "${app.state}", installed ${app.attributes.installed_version}, latest ${app.attributes.latest_version}`)
check(/^stable@[0-9a-f]{12}, stable@[0-9a-f]{12}$/.test(app.attributes.installed_version), `the version lists the two checked services as tag and short digest, and not the opted-out one: "${app.attributes.installed_version}"`)
check((app.attributes.supported_features & INSTALL) === 0, `with installs switched off, Home Assistant offers no Install (supported_features = ${app.attributes.supported_features})`)
check(!(await autoSwitch()), 'with installs switched off, Home Assistant has no switch for auto-update')

// 2. an update appears
await publish(2)
await engine.checkUpdates()
const pending = await waitFor(async () => {
  const s = await entity()
  return s?.state === 'on' ? s : null
}, 'the update to show in Home Assistant')
check(pending.attributes.latest_version !== pending.attributes.installed_version, `the state changes when an update appears: state "${pending.state}", installed ${pending.attributes.installed_version}, latest ${pending.attributes.latest_version}`)
check(pending.attributes.release_summary === `Newer image for app (${IMAGE}), worker (${IMAGE})`, `Home Assistant says which services the update is for: "${pending.attributes.release_summary}"`)

// 3. installs switched off: Home Assistant cannot install, and a hand-published command is ignored
const refused = await install(app.entity_id)
check(!refused.ok, `with installs switched off, Home Assistant refuses update.install (HTTP ${refused.status})`)
const commandsBefore = engine.activity.list().length
await hand.publishAsync(t.command(name), 'install')
await sleep(3000)
check(engine.activity.list().length === commandsBefore, 'with installs switched off, DockGUI ignores an install command published straight to the broker')

// 4. installs switched on
await adapter.close()
adapter = start(true)
const offered = await waitFor(async () => {
  const s = await entity()
  return s && (s.attributes.supported_features & INSTALL) === INSTALL ? s : null
}, 'Home Assistant to offer Install')
check(true, `with installs switched on, Home Assistant offers Install (supported_features = ${offered.attributes.supported_features})`)
const others = await updates('dockgui-dev')
check(others.length > 0 && others.every((s) => (s.attributes.supported_features & INSTALL) === 0), `a stack DockGUI does not manage (dockgui-dev, the helpers) has an entity too, but no Install even with installs switched on: ${others.map((s) => `${s.entity_id}=${s.attributes.supported_features}`).join(', ')}`)
const birthSeen: string[] = []
await hand.subscribeAsync('homeassistant/status')
hand.on('message', (topic, payload) => void (topic === 'homeassistant/status' && birthSeen.push(payload.toString())))
const pressed = await install(app.entity_id)
check(pressed.ok, `pressing Install in Home Assistant is accepted (HTTP ${pressed.status})`)
let sawProgress = false
const installed = await waitFor(async () => {
  const s = await entity()
  if (s?.attributes.in_progress) sawProgress = true
  return s?.state === 'off' && s.attributes.installed_version === pending.attributes.latest_version ? s : null
}, 'the update to be installed')
const ranBy = engine.activity.list().filter((c) => c.stack === name && c.user === 'Home Assistant').map((c) => c.argv.slice(1, 4).join(' '))
check(installed.state === 'off', `the Install button works: DockGUI ran [${ranBy.join('] [')}] and Home Assistant now shows installed ${installed.attributes.installed_version}, state "${installed.state}"`)
check(sawProgress, 'Home Assistant showed the update as in progress while it ran')
check(installed.attributes.release_summary === null || installed.attributes.release_summary === '', `after the install the note about newer images is gone (release_summary = ${JSON.stringify(installed.attributes.release_summary)})`)

// 4b. the auto-update switch, which comes with installs
const toggle = await waitFor(autoSwitch, 'the auto-update switch to appear in Home Assistant')
check(toggle.state === 'off' && (await devices()).length === 1, `with installs switched on, the stack's device has a switch for auto-update as well: ${toggle.entity_id} ("${toggle.attributes.friendly_name}"), state "${toggle.state}"`)
const turnedOn = await api('/api/services/switch/turn_on', { entity_id: toggle.entity_id })
await waitFor(async () => (await autoUpdate()) === true && (await autoSwitch())?.state === 'on', 'auto-update to be switched on from Home Assistant')
check(turnedOn.ok, 'switching it on in Home Assistant switches auto-update on in DockGUI, and Home Assistant shows it as on')
await engine.setAutoUpdate(name, false)
await waitFor(async () => (await autoSwitch())?.state === 'off', 'Home Assistant to hear that auto-update was switched off in DockGUI')
check(true, 'switching it off in DockGUI shows in Home Assistant')
await api('/api/services/switch/turn_on', { entity_id: toggle.entity_id })
await waitFor(async () => (await autoUpdate()) === true, 'auto-update to be switched on again')
await api('/api/services/switch/turn_off', { entity_id: toggle.entity_id })
await waitFor(async () => (await autoUpdate()) === false && (await autoSwitch())?.state === 'off', 'auto-update to be switched off from Home Assistant')
check(true, 'switching it off in Home Assistant switches auto-update off in DockGUI')

// 5. Home Assistant restarts: it announces itself and has the entities again afterwards
await docker('compose', '-f', own, 'restart', 'homeassistant')
await waitFor(() => birthSeen.includes('online'), 'Home Assistant to announce itself on homeassistant/status', 300_000)
check(true, `Home Assistant announces itself with "online" on homeassistant/status after a restart (seen: ${birthSeen.join(', ')})`)
await waitFor(async () => (await entity())?.state === 'off', 'the entity to be back after the restart', 300_000)
check((await updates(name)).length === 1, 'after the restart the entity is there again with its state, and still the only one')

// 6. the stack goes away
await engine.remove(name, name, 'check')
await waitFor(async () => (await devices()).length === 0, 'the device to disappear from Home Assistant')
check((await updates(name)).length === 0 && !(await autoSwitch()), 'deleting the stack removes its device and its entities from Home Assistant')

await hand.endAsync()
await adapter.close()
engine.close()
await cleanUp()
if (!helpersWereRunning) await docker('compose', '-f', helpers, 'down')

console.log(`\n${results.filter(([ok]) => ok).length} of ${results.length} checks passed against Home Assistant ${version}.`)
process.exit(results.every(([ok]) => ok) ? 0 : 1)
