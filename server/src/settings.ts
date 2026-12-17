// Keeps a running DockGUI in step with its settings file: read again whenever the file changes,
// whether the settings page wrote it or someone edited it on disk.
import fs from 'node:fs'
import { loadConfig, settingsPath, STARTUP_SETTINGS, type Config } from './config.ts'
import type { Engine } from './engine/index.ts'
import { startMqtt } from './mqtt.ts'

/**
 * Starts MQTT if it is set up, and from then on applies every change to the settings file without
 * a restart. `source` is the environment the file is found through; `intervalMs` is how often the file is looked at.
 */
export function followSettings(opts: { config: Config; engine: Engine; server: { configure(next: Config): void }; source?: Record<string, string | undefined>; intervalMs?: number }) {
  const { engine, server } = opts
  let config = opts.config
  let read = JSON.stringify(config.settings)
  const connect = () => (config.mqtt ? startMqtt(config.mqtt, engine, { version: config.version, publicUrl: config.publicUrl }) : null)
  let broker = connect()

  /**
   * Read the file again and go on with what it says now. A file that cannot be used changes
   * nothing: DockGUI keeps the settings it has, and the settings page says why.
   * One at a time, so that two changes in a row end with the later one.
   */
  let reloading: Promise<void> = Promise.resolve()
  const reload = () =>
    (reloading = reloading.then(async () => {
      let next: Config
      try {
        next = loadConfig(opts.source)
      } catch (e) {
        return console.error(`The settings file cannot be used, so the settings stay as they were. ${(e as Error).message}`)
      }
      if (JSON.stringify(next.settings) === read) return
      read = JSON.stringify(next.settings)
      const before = config
      // Where the stacks are and which port is listened on are fixed when DockGUI starts, so those two stay as they run.
      const startup = Object.fromEntries(STARTUP_SETTINGS.map((name) => [name, before.settings[name]]))
      config = { ...next, stacksDir: before.stacksDir, port: before.port, settings: { ...next.settings, ...startup } }
      await engine.configure(config)
      server.configure(config)
      if (JSON.stringify([config.mqtt, config.publicUrl]) !== JSON.stringify([before.mqtt, before.publicUrl])) {
        await broker?.close().catch(() => {})
        broker = connect()
      }
      const waiting = STARTUP_SETTINGS.filter((name) => next.settings[name] !== config.settings[name])
      console.log(`The settings file has changed, and DockGUI goes on with its settings.${waiting.length ? ` Not with ${waiting.join(' and ')}: restart DockGUI for that.` : ''}`)
    }))

  // ponytail: looked at every two seconds, like the stack folders. Unlike change events, that also
  // works on network and VM mounts, and when an editor replaces the file instead of writing into it.
  const file = settingsPath(config.dataDir)
  const changed = () => void reload()
  fs.watchFile(file, { interval: opts.intervalMs ?? 2000 }, changed)

  return {
    reload,
    async close() {
      fs.unwatchFile(file, changed)
      await reloading
      await broker?.close().catch(() => {}) // says "offline" to Home Assistant on the way out
    },
  }
}
