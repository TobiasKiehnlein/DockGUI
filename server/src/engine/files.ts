// Stack folders on disk. The files are the only source of truth and are never reformatted.
import fs from 'node:fs/promises'
import path from 'node:path'
import { stackName, type StackFiles } from '../schema.ts'
import type { StackDir } from './model.ts'

// Compose's own order of preference.
const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml']

export const STARTER = `services:
  app:
    image: nginx:alpine
    restart: unless-stopped
    ports:
      - "8080:80"
`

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
      const env = await statOrNull(path.join(dir, '.env'))
      return { composeFile, version: `${stamp(s)}/${stamp(env)}` }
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
      if (hit && hit.version === at.version && hit.composeFile === at.composeFile) return hit
      const compose = await fs.readFile(path.join(dir, at.composeFile), 'utf8').catch(() => '')
      return { name, dir, ...at, compose }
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
  return { ...at, compose, env }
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

export async function create(stacksDir: string, name: string): Promise<void> {
  const dir = dirOf(stacksDir, name)
  await fs.mkdir(stacksDir, { recursive: true })
  await fs.mkdir(dir) // fails if the folder exists
  await fs.writeFile(path.join(dir, COMPOSE_FILES[0]!), STARTER)
}
