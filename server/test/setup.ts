// Runs once before the tests: refuse anything but local Docker Desktop, and make sure the
// mock identity provider from dev/compose.yaml is up.
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export default async function setup() {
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
  if (!wasRunning) docker('compose', '-f', file, 'up', '-d', '--wait')
  for (let i = 0; ; i++) {
    if (await fetch('http://localhost:9980/isalive').then((r) => r.ok, () => false)) break
    if (i > 60) throw new Error('The mock identity provider did not come up on http://localhost:9980')
    await sleep(500)
  }

  // Leave it running if it was already there (the dev server uses it too).
  return () => {
    if (!wasRunning) docker('compose', '-f', file, 'down')
  }
}
