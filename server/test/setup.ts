// Runs once before the tests: give them their own Docker config, refuse anything but local
// Docker Desktop, and make sure the helpers from dev/compose.yaml are up: the mock identity
// provider, the image registry and the MQTT broker.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * A Docker config without a credential store, in `.dev/` (see vitest.config.ts, which points the
 * tests at it). The tests pull only public images, so they must neither depend on the developer's
 * registry logins nor hand them to a swarm with `--with-registry-auth`. The contexts and the
 * CLI plugins (compose) are the developer's own.
 */
export function isolateDockerConfig(dir: string) {
  const real = process.env.DOCKER_CONFIG && process.env.DOCKER_CONFIG !== dir ? process.env.DOCKER_CONFIG : path.join(os.homedir(), '.docker')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ cliPluginsExtraDirs: [path.join(real, 'cli-plugins')] }, null, 2))
  fs.rmSync(path.join(dir, 'contexts'), { force: true })
  if (fs.existsSync(path.join(real, 'contexts'))) fs.symlinkSync(path.join(real, 'contexts'), path.join(dir, 'contexts'))
  process.env.DOCKER_CONFIG = dir
}

export default async function setup() {
  isolateDockerConfig(path.resolve(import.meta.dirname, '../../.dev/docker-config'))
  const docker = (...args: string[]) =>
    execFileSync('docker', ['--context', 'desktop-linux', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

  let system: string
  try {
    system = docker('info', '--format', '{{.OperatingSystem}}')
  } catch (e) {
    throw new Error(`Docker Desktop is not running (context "desktop-linux"). Start it and run the tests again.\n${(e as Error).message}`)
  }
  if (system !== 'Docker Desktop') throw new Error(`Tests run only against local Docker Desktop, but "desktop-linux" reports "${system}".`)

  const file = path.resolve(import.meta.dirname, '../../dev/compose.yaml')
  const wasRunning = docker('compose', '-f', file, 'ps', '-q', '--status', 'running') !== ''
  docker('compose', '-f', file, 'up', '-d', '--wait') // starts what is missing, leaves the rest alone
  const up = (url: string) => fetch(url).then((r) => r.ok, () => false)
  for (let i = 0; ; i++) {
    if ((await up('http://localhost:9980/isalive')) && (await up('http://localhost:5980/v2/'))) break
    if (i > 60) throw new Error('The helpers from dev/compose.yaml did not come up (identity provider on 9980, registry on 5980)')
    await sleep(500)
  }

  // Leave them running if they were already there (the dev server uses them too).
  return () => {
    if (!wasRunning) docker('compose', '-f', file, 'down', '--volumes') // the registry and the broker each leave an anonymous volume otherwise
  }
}
