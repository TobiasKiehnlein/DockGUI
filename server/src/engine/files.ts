// Stack folders on disk. The files are the only source of truth and are never reformatted.
import fs from 'node:fs/promises'
import path from 'node:path'
import { parse } from 'yaml'
import { mode as modeSchema, stackName, type Mode, type StackFiles } from '../schema.ts'
import type { StackDir } from './model.ts'

// Compose's own order of preference.
const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml']

// A marker only records choices someone made: how the stack is deployed, and whether it updates itself.
// Without a mode in it, the mode is worked out (see model.ts).
const MARKER = '.dockgui.yaml'

/** The first compose file of a new stack. Each mode gets keys it understands. */
export const STARTER: Record<Mode, string> = {
  compose: `services:
  app:
    image: nginx:alpine
    restart: unless-stopped
    ports:
      - "8080:80"
`,
  swarm: `services:
  app:
    image: nginx:alpine
    ports:
      - "8080:80"
    deploy:
      replicas: 1
`,
}

/** The one place a stack name becomes a path. Rejects anything that could leave the stacks folder. */
export function dirOf(stacksDir: string, name: string): string {
  return path.join(stacksDir, stackName.parse(name))
}

const stamp = (s: { mtimeMs: number; size: number } | null) => (s ? `${s.mtimeMs}:${s.size}` : '-')
const statOrNull = (p: string) => fs.stat(p).catch(() => null)

async function locate(dir: string) {
  for (const composeFile of COMPOSE_FILES) {
    const s = await statOrNull(path.join(dir, composeFile))
    if (s?.isFile()) {
      const [env, marker] = await Promise.all([statOrNull(path.join(dir, '.env')), statOrNull(path.join(dir, MARKER))])
      // The marker is not part of `version`: that one tells the editor its two files changed.
      return { composeFile, version: `${stamp(s)}/${stamp(env)}`, markerStamp: stamp(marker) }
    }
  }
  return null
}

/** Every folder with a valid name and a compose file. `cache` avoids re-reading unchanged files. */
export async function scan(stacksDir: string, cache = new Map<string, StackDir>()): Promise<StackDir[]> {
  const names = (await fs.readdir(stacksDir).catch(() => [])).filter((n) => stackName.safeParse(n).success)
  const found = await Promise.all(
    names.map(async (name): Promise<StackDir | null> => {
      const dir = path.join(stacksDir, name)
      const at = await locate(dir)
      if (!at) return null
      const hit = cache.get(name)
      if (hit && hit.version === at.version && hit.composeFile === at.composeFile && hit.markerStamp === at.markerStamp) return hit
      const compose = await fs.readFile(path.join(dir, at.composeFile), 'utf8').catch(() => '')
      const marker = await readMarker(dir)
      return { name, dir, ...at, compose, marker: marker.mode, autoUpdate: marker.autoUpdate }
    }),
  )
  const dirs = found.filter((d): d is StackDir => !!d)
  cache.clear()
  for (const d of dirs) cache.set(d.name, d)
  return dirs
}

export async function read(stacksDir: string, name: string): Promise<StackFiles> {
  const dir = dirOf(stacksDir, name)
  const at = await locate(dir)
  if (!at) throw new Error(`No compose file in ${dir}`)
  const [compose, env] = await Promise.all([
    fs.readFile(path.join(dir, at.composeFile), 'utf8'),
    fs.readFile(path.join(dir, '.env'), 'utf8').catch(() => ''),
  ])
  return { composeFile: at.composeFile, version: at.version, compose, env }
}

type Marker = { mode: Mode | null; autoUpdate: boolean }

async function readMarker(dir: string): Promise<Marker> {
  let doc: { mode?: unknown; auto_update?: unknown } | null = null
  try {
    doc = parse(await fs.readFile(path.join(dir, MARKER), 'utf8'))
  } catch {} // no marker, or one that is not YAML
  // A line that says nothing we understand counts as not there.
  return { mode: modeSchema.safeParse(doc?.mode).data ?? null, autoUpdate: doc?.auto_update === true }
}

/**
 * Record a choice: how the stack is deployed (written only when someone deploys or confirms), or
 * whether it updates itself. What the marker says about the other is kept.
 */
export async function writeMarker(stacksDir: string, name: string, change: Partial<Marker>): Promise<void> {
  const dir = dirOf(stacksDir, name)
  const { mode, autoUpdate } = { ...(await readMarker(dir)), ...change }
  const text =
    (mode ? `# How DockGUI deploys this stack: compose or swarm.\nmode: ${mode}\n` : '') +
    (autoUpdate ? `# DockGUI installs updates for this stack by itself, after each update check.\nauto_update: true\n` : '')
  // With nothing left to say there is no marker, as before anyone chose.
  if (text) await fs.writeFile(path.join(dir, MARKER), text)
  else await fs.rm(path.join(dir, MARKER), { force: true })
}

/** Writes only what changed, so an untouched file keeps its timestamp. An empty `.env` is no `.env`. */
export async function write(stacksDir: string, name: string, next: { compose: string; env: string }): Promise<StackFiles> {
  const dir = dirOf(stacksDir, name)
  const now = await read(stacksDir, name)
  if (next.compose !== now.compose) await fs.writeFile(path.join(dir, now.composeFile), next.compose)
  if (next.env !== now.env) {
    if (next.env === '') await fs.rm(path.join(dir, '.env'), { force: true })
    else await fs.writeFile(path.join(dir, '.env'), next.env)
  }
  return read(stacksDir, name)
}

/** `mode` is given on a swarm manager, where creating a stack is also choosing how to deploy it. */
export async function create(stacksDir: string, name: string, mode: Mode | null): Promise<void> {
  const dir = dirOf(stacksDir, name)
  await fs.mkdir(stacksDir, { recursive: true })
  await fs.mkdir(dir) // fails if the folder exists
  await fs.writeFile(path.join(dir, COMPOSE_FILES[0]!), STARTER[mode ?? 'compose'])
  if (mode) await writeMarker(stacksDir, name, { mode })
}
