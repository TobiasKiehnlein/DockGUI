// Tells Home Assistant about updates over MQTT: one device per stack, one `update` entity per
// service, found by Home Assistant on its own (MQTT discovery). Off unless a broker is configured.
import mqtt from 'mqtt'
import type { Config } from './config.ts'
import type { Engine } from './engine/index.ts'
import { versionText } from './engine/updates.ts'
import type { Stack } from './schema.ts'

export type MqttOptions = {
  node: string // the Docker host's name: keeps two DockGUIs on one broker apart
  install: boolean // may Home Assistant start an update?
  version: string
  publicUrl: string | null
}

const DISCOVERY = 'homeassistant'
const INSTALL = 'install'
const safe = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, '_')

/** The topics of one DockGUI. Everything it owns sits under `dockgui/<node>/`. */
export function topics(node: string) {
  const base = `dockgui/${safe(node)}`
  const device = (stack: string) => `dockgui_${safe(node)}_${safe(stack)}`
  return {
    base,
    availability: `${base}/availability`,
    device,
    discovery: (stack: string) => `${DISCOVERY}/device/${device(stack)}/config`,
    state: (stack: string, service: string) => `${base}/${safe(stack)}/${safe(service)}/state`,
    command: (stack: string, service: string) => `${base}/${safe(stack)}/${safe(service)}/${INSTALL}`,
  }
}

/** DockGUI can update a stack it has the compose file of. On its own stack only as a Compose project. */
const canUpdate = (stack: Stack) => stack.managed && (!stack.self || stack.deployedAs === 'compose')

/**
 * Pure: every retained message that should be on the broker for these stacks, by topic.
 * A service that is not tracked (pinned, built locally, opted out, not running) gets no entity,
 * and a stack without entities no device.
 */
export function mqttMessages(stacks: Stack[], o: MqttOptions): Map<string, string> {
  const t = topics(o.node)
  const out = new Map<string, string>()
  for (const stack of stacks) {
    const tracked = stack.services.filter((s) => s.update && s.update.status !== 'skipped')
    if (!tracked.length) continue
    // Without a command topic Home Assistant offers no Install button.
    const installable = o.install && canUpdate(stack)
    const components = Object.fromEntries(
      tracked.map((service) => [
        safe(service.name),
        {
          p: 'update',
          unique_id: `${t.device(stack.name)}_${safe(service.name)}`,
          name: service.name,
          title: service.update!.image,
          state_topic: t.state(stack.name, service.name),
          ...(installable ? { command_topic: t.command(stack.name, service.name), payload_install: INSTALL } : {}),
        },
      ]),
    )
    out.set(
      t.discovery(stack.name),
      JSON.stringify({
        dev: {
          ids: t.device(stack.name),
          name: stack.name,
          mf: 'DockGUI',
          mdl: stack.deployedAs === 'swarm' ? 'Swarm stack' : 'Compose stack',
          ...(o.publicUrl ? { cu: `${o.publicUrl}/stack/${encodeURIComponent(stack.name)}` } : {}),
        },
        o: { name: 'DockGUI', sw: o.version, url: 'https://github.com/TobiasKiehnlein/DockGUI' },
        availability_topic: t.availability,
        cmps: components,
      }),
    )
    for (const service of tracked) {
      const update = service.update!
      const installed = versionText(update.image, update.installed)
      out.set(
        t.state(stack.name, service.name),
        JSON.stringify({
          installed_version: installed,
          // Home Assistant shows an update whenever the two differ. A check that failed, or has not
          // run yet, must not look like one.
          latest_version: update.status === 'available' ? versionText(update.image, update.latest) : installed,
          in_progress: stack.updating,
        }),
      )
    }
  }
  return out
}

/** Connect to the broker and keep it in step with the stack list. */
export function startMqtt(config: NonNullable<Config['mqtt']>, engine: Engine, options: { version: string; publicUrl: string | null; node?: string }) {
  const o: MqttOptions = { ...options, node: options.node ?? engine.node, install: config.install }
  const t = topics(o.node)
  const published = new Map<string, string>() // what we know to be on the broker
  let wanted = new Map<string, string>()

  const client = mqtt.connect(config.url, {
    username: config.username,
    password: config.password,
    reconnectPeriod: 5000,
    // The broker says "offline" for us if the connection drops.
    will: { topic: t.availability, payload: 'offline', retain: true, qos: 1 },
  })
  const send = (topic: string, payload: string) => client.publish(topic, payload, { retain: true, qos: 1 })

  /** Publish what changed, and take back what is no longer wanted. */
  function sync() {
    if (!client.connected) return
    if (!engine.snapshot().problem) wanted = mqttMessages(engine.snapshot().stacks, o) // an incomplete list changes nothing
    for (const [topic, payload] of wanted)
      if (published.get(topic) !== payload) {
        send(topic, payload)
        published.set(topic, payload)
      }
    for (const topic of published.keys())
      if (!wanted.has(topic)) {
        send(topic, '') // an empty retained message removes the device or the state
        published.delete(topic)
      }
  }

  let lastError = ''
  client.on('connect', () => {
    lastError = ''
    send(t.availability, 'online')
    published.clear() // the broker may have forgotten everything
    // Know what is wanted before the broker replays what it has kept, so that only leftovers are cleared.
    wanted = mqttMessages(engine.snapshot().stacks, o)
    // Our own topics, to clear what an earlier run left behind and to hear install commands;
    // Home Assistant's birth message; and device discovery, to find devices of stacks that are gone.
    client.subscribe([`${t.base}/#`, `${DISCOVERY}/status`, `${DISCOVERY}/device/+/config`], { qos: 1 }, sync)
  })
  // Said once per problem, not on every retry (one every five seconds while the broker is away).
  client.on('error', (e) => {
    if (e.message !== lastError) console.error(`MQTT: ${(lastError = e.message)}`)
  })

  client.on('message', (topic, payload, packet) => {
    const text = payload.toString()
    if (topic === `${DISCOVERY}/status`) {
      // Home Assistant has (re)started and may have missed what was sent before.
      if (text === 'online') {
        published.clear()
        sync()
      }
    } else if (topic.endsWith(`/${INSTALL}`) && topic.startsWith(`${t.base}/`)) {
      if (packet.retain) return void (text && send(topic, '')) // a command that was left lying around is not a command
      const stack = engine.snapshot().stacks.find((s) => s.services.some((v) => t.command(s.name, v.name) === topic))
      // Ignored unless installs are switched on, whoever publishes it.
      if (!o.install || text !== INSTALL || !stack || !canUpdate(stack) || stack.updating) return
      engine.act(stack.name, 'update', 'Home Assistant').catch((e) => console.error(`MQTT: could not update ${stack.name}: ${e.message}`))
    } else if (packet.retain && text && !wanted.has(topic) && (topic.startsWith(`${t.base}/`) ? topic !== t.availability : topic.startsWith(`${DISCOVERY}/device/${t.device('')}`))) {
      // Left behind by an earlier run: a stack or service that no longer exists. Not while Docker is
      // silent, though: then the stack list is incomplete, and nothing may be removed on its word.
      if (!engine.snapshot().problem) send(topic, '')
    }
  })

  const stopListening = engine.onChange(sync)
  return {
    async close() {
      stopListening()
      if (client.connected) await client.publishAsync(t.availability, 'offline', { retain: true, qos: 1 }).catch(() => {})
      await client.endAsync()
    },
  }
}
