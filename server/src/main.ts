// Entry point: `serve` (default) or `hash-password`.
import { hashPassword } from './auth.ts'
import { createSettingsFile, loadConfig } from './config.ts'
import { createEngine } from './engine/index.ts'
import { createApp } from './http.ts'
import { startMqtt } from './mqtt.ts'

/** Read a line from the terminal without showing it, or all of stdin when piped. */
async function readPassword(): Promise<string> {
  const { stdin, stderr } = process
  if (!stdin.isTTY) {
    let all = ''
    for await (const chunk of stdin.setEncoding('utf8')) all += chunk
    return all.replace(/\r?\n$/, '')
  }
  stderr.write('Password: ')
  stdin.setRawMode(true)
  let typed = ''
  for await (const chunk of stdin.setEncoding('utf8')) {
    for (const ch of chunk as string) {
      if (ch === '\r' || ch === '\n') {
        stdin.setRawMode(false)
        stdin.pause()
        stderr.write('\n')
        return typed
      }
      if (ch === '\u0003') process.exit(130) // Ctrl-C
      typed = ch === '\u007f' ? typed.slice(0, -1) : typed + ch
    }
  }
  return typed
}

const command = process.argv[2] ?? 'serve'

if (command === 'hash-password') {
  const password = await readPassword()
  if (password.length < 8) {
    console.error('Choose a password of at least 8 characters.')
    process.exit(1)
  }
  console.log(await hashPassword(password))
} else if (command === 'serve') {
  const config = loadConfig()
  try {
    createSettingsFile(config.dataDir)
  } catch (e) {
    console.warn(`Could not put an empty settings file into the data folder: ${(e as Error).message}`) // a convenience, so no reason not to start
  }
  const engine = await createEngine({ stacksDir: config.stacksDir, dataDir: config.dataDir, updateCheckHours: config.updateCheckHours, hideStoppedUpdates: config.hideStoppedUpdates })
  const server = await createApp(config, engine)
  const broker = config.mqtt ? startMqtt(config.mqtt, engine, { version: config.version, publicUrl: config.publicUrl }) : null
  server.listen(config.port, () => console.log(`DockGUI is listening on port ${config.port}. Stacks: ${config.stacksDir}`))
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, async () => {
      engine.close()
      server.close()
      server.closeAllConnections()
      await broker?.close().catch(() => {}) // says "offline" to Home Assistant on the way out
      process.exit(0)
    })
} else {
  console.error(`Unknown command "${command}". Use "serve" or "hash-password".`)
  process.exit(2)
}
