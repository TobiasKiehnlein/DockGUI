// Tells Home Assistant about updates over MQTT: one device per stack with one `update` entity for
// the whole stack and, where installs are allowed, a `switch` for its auto-update. Home Assistant
// finds them on its own (MQTT discovery). Off unless a broker is configured.
import mqtt from 'mqtt'
import type { Config } from './config.ts'
import type { Engine } from './engine/index.ts'
import { versionText } from './engine/updates.ts'
import type { Stack } from './schema.ts'

export type MqttOptions = {
  node: string // the Docker host's name: keeps two DockGUIs on one broker apart
  install: boolean // may Home Assistant start an update, and switch auto-update on and off?
  version: string
  publicUrl: string | null
}

const DISCOVERY = 'homeassistant'
// Where DockGUI's discovery messages are: `update` and `switch` today. Version 0.1.1 announced a `device`
// with an entity per service; those are still found, so that they are cleared as leftovers after an upgrade.
const KINDS = ['update', 'switch', 'device']
const INSTALL = 'install'
const AUTO = 'auto_update'
const ON = 'ON' // what Home Assistant sends and expects for a switch unless told otherwise
const OFF = 'OFF'
const safe = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, '_')

/** The topics of one DockGUI. Everything it owns sits under `dockgui/<node>/`. */
export function topics(node: string) {
  const base = `dockgui/${safe(node)}`
  const device = (stack: string) => `dockgui_${safe(node)}_${safe(stack)}`
  return {
    base,
    availability: `${base}/availability`,
    device,
    discovery: (stack: string) => `${DISCOVERY}/update/${device(stack)}/config`,
    state: (stack: string) => `${base}/${safe(stack)}/state`,
    command: (stack: string) => `${base}/${safe(stack)}/${INSTALL}`,
    // The auto-update switch of a stack: its discovery, ON or OFF, and where Home Assistant sends the wish.
    autoDiscovery: (stack: string) => `${DISCOVERY}/switch/${device(stack)}/config`,
    autoState: (stack: string) => `${base}/${safe(stack)}/${AUTO}`,
    autoCommand: (stack: string) => `${base}/${safe(stack)}/${AUTO}/set`,
  }
}

/** DockGUI can update a stack it has the compose file of. On its own stack only as a Compose project. */
const canUpdate = (stack: Stack) => stack.managed && (!stack.self || stack.deployedAs === 'compose')

/**
 * Pure: every retained message that should be on the broker for these stacks, by topic.
 * A stack is one `update` entity that speaks for its tracked services; a service that is not
 * tracked (pinned, built locally, opted out, not running) is left out, and a stack without a
 * tracked service gets no entity and no device. With installs allowed, a stack DockGUI can update
 * also gets a switch for its auto-update: whoever may install may also have it done unasked.
 */
export function mqttMessages(stacks: Stack[], o: MqttOptions): Map<string, string> {
  const t = topics(o.node)
  const out = new Map<string, string>()
  for (const stack of stacks) {
    const tracked = stack.services.flatMap((s) => (s.update && s.update.status !== 'skipped' ? [{ name: s.name, ...s.update }] : []))
    if (!tracked.length) continue
    const mayInstall = o.install && canUpdate(stack)
    // Both entities name the same device, in full: Home Assistant may hear of either one first.
    const dev = {
      ids: t.device(stack.name),
      name: stack.name,
      mf: 'DockGUI',
      mdl: stack.deployedAs === 'swarm' ? 'Swarm stack' : 'Compose stack',
      ...(o.publicUrl ? { cu: `${o.publicUrl}/stack/${encodeURIComponent(stack.name)}` } : {}),
    }
    const origin = { name: 'DockGUI', sw: o.version, url: 'https://github.com/TobiasKiehnlein/DockGUI' }
    out.set(
      t.discovery(stack.name),
      JSON.stringify({
        name: null, // the entity is all the device has, so it goes by the device's name: the stack's
        unique_id: t.device(stack.name),
        state_topic: t.state(stack.name),
        // Without a command topic Home Assistant offers no Install button.
        ...(mayInstall ? { command_topic: t.command(stack.name), payload_install: INSTALL } : {}),
        availability_topic: t.availability,
        dev,
        o: origin,
      }),
    )
    if (mayInstall) {
      out.set(
        t.autoDiscovery(stack.name),
        JSON.stringify({
          name: 'Auto-update',
          unique_id: `${t.device(stack.name)}_${AUTO}`,
          state_topic: t.autoState(stack.name),
          command_topic: t.autoCommand(stack.name),
          availability_topic: t.availability,
          icon: 'mdi:autorenew',
          entity_category: 'config', // a setting of the device, not something it does
          dev,
          o: origin,
        }),
      )
      out.set(t.autoState(stack.name), stack.autoUpdate ? ON : OFF)
    }
    // The stack's version is the versions of its services, one after the other. Home Assistant shows
    // an update whenever installed and latest differ. A check that failed, or has not run yet, must
    // not look like one, and neither must the hidden update of a stopped stack, so such a service is
    // listed with what it runs on both sides.
    const versions = (latest: boolean) => tracked.map((u) => versionText(u.image, latest && u.status === 'available' ? u.latest : u.installed)).join(', ')
    const newer = tracked.filter((u) => u.status === 'available').map((u) => `${u.name} (${u.image})`)
    out.set(
      t.state(stack.name),
      JSON.stringify({
        installed_version: versions(false),
        latest_version: versions(true),
        // Which services the update is for. Always sent, or the last one would stay. Home Assistant takes 255 characters.
        release_summary: newer.length ? `Newer image for ${newer.join(', ')}`.slice(0, 255) : '',
        in_progress: stack.updating,
      }),
    )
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
    // Home Assistant's birth message; and discovery, to find what was announced for stacks that are gone.
    client.subscribe([`${t.base}/#`, `${DISCOVERY}/status`, ...KINDS.map((kind) => `${DISCOVERY}/${kind}/+/config`)], { qos: 1 }, sync)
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
      const stack = engine.snapshot().stacks.find((s) => t.command(s.name) === topic)
      // Ignored unless installs are switched on, whoever publishes it.
      if (!o.install || text !== INSTALL || !stack || !canUpdate(stack) || stack.updating) return
      engine.act(stack.name, 'update', 'Home Assistant').catch((e) => console.error(`MQTT: could not update ${stack.name}: ${e.message}`))
    } else if (topic.endsWith(`/${AUTO}/set`) && topic.startsWith(`${t.base}/`)) {
      if (packet.retain) return void (text && send(topic, '')) // as for an install
      const stack = engine.snapshot().stacks.find((s) => t.autoCommand(s.name) === topic)
      // Allowed with installs, and ignored without, whoever publishes it. The new state goes out with the stack list.
      if (!o.install || (text !== ON && text !== OFF) || !stack || !canUpdate(stack)) return
      engine.setAutoUpdate(stack.name, text === ON).catch((e) => console.error(`MQTT: could not switch auto-update of ${stack.name}: ${e.message}`))
    } else if (packet.retain && text && !wanted.has(topic) && (topic.startsWith(`${t.base}/`) ? topic !== t.availability : KINDS.some((kind) => topic.startsWith(`${DISCOVERY}/${kind}/${t.device('')}`)))) {
      // Left behind by an earlier run: a stack that no longer exists, or the entities per service of
      // version 0.1.1. Not while Docker is silent, though: then the stack list is incomplete, and
      // nothing may be removed on its word.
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
