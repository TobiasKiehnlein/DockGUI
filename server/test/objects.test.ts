// Images, volumes and networks on local Docker Desktop: reads what is there, and removes only what
// this file created itself. No cleanup (prune) command ever runs here, because Docker Desktop holds
// other projects' data. Those are proven against a throwaway daemon by `pnpm prune-check`.
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { TRPCError } from '@trpc/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { appRouter, type App } from '../src/api.ts'
import { createEngine, EngineError, type Engine } from '../src/engine/index.ts'
import type { User } from '../src/schema.ts'

const run = promisify(execFile)
const docker = (...args: string[]) => run('docker', args).then((r) => r.stdout.trim())

const id = Math.random().toString(36).slice(2, 8)
const p = `dgo-${id}` // everything this file creates starts with it
const root = path.resolve(import.meta.dirname, '../../.dev', `test-${id}`)
const mine = { images: [`${p}-img:1`, `${p}-other/img:2`, `${p}-held:1`], volumes: [`${p}-vol`, `${p}-held`, `${p}-q1`, `${p}-q2`], networks: [`${p}-net`, `${p}-heldnet`] }
const holder = { name: `${p}-holder`, stack: p, running: false, service: false }

let engine: Engine

async function waitFor<T>(what: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await what()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await sleep(100)
  }
}
const lastId = () => engine.activity.list().at(-1)?.id ?? 0
/** The command with these words that started after `after`, once it has ended. */
const finished = (words: string, after: number) => waitFor(() => engine.activity.list().find((c) => c.id > after && c.argv.join(' ') === words && c.endedAt !== null))
const refused = (code: EngineError['code']) => (e: unknown) => e instanceof EngineError && e.code === code

/** A tiny image of our own, so nothing has to be pulled and nobody else's image is touched. */
async function image(tag: string, content: string) {
  await fs.writeFile(path.join(root, 'f'), content)
  await run('tar', ['-cf', path.join(root, 'i.tar'), '-C', root, 'f'])
  await docker('import', path.join(root, 'i.tar'), tag)
}

beforeAll(async () => {
  expect(process.env.DOCKER_CONTEXT).toBe('desktop-linux')
  await fs.mkdir(root, { recursive: true })
  await image(`${p}-img:1`, 'one')
  await docker('tag', `${p}-img:1`, `${p}-other/img:2`) // a second name, in another repository
  await image(`${p}-held:1`, 'two')
  for (const v of mine.volumes) await docker('volume', 'create', v)
  for (const n of mine.networks) await docker('network', 'create', n)
  // A container that is never started, but holds an image, a volume and a network. The label makes it a stack of its own.
  await docker('create', '--name', holder.name, '--label', `com.docker.compose.project=${p}`, '-v', `${p}-held:/data`, '--network', `${p}-heldnet`, `${p}-held:1`, '/f')
  engine = await createEngine({ stacksDir: path.join(root, 'stacks') })
})

afterAll(async () => {
  engine?.close()
  // Best effort, by name, in case a test failed half way.
  await docker('rm', '-f', holder.name).catch(() => {})
  for (const i of mine.images) await docker('image', 'rm', i).catch(() => {})
  for (const v of mine.volumes) await docker('volume', 'rm', v).catch(() => {})
  for (const n of mine.networks) await docker('network', 'rm', n).catch(() => {})
  await fs.rm(root, { recursive: true, force: true })
})

describe('reading', () => {
  it('lists images with their names, and the containers that use them, stopped ones too', async () => {
    const images = await engine.objects.images()
    const free = images.find((i) => i.tags.includes(`${p}-img:1`))!
    expect(free).toMatchObject({ tags: [`${p}-img:1`, `${p}-other/img:2`], usedBy: [], prunedBy: ['images-unused'] })
    expect(free.remove).toEqual(['docker', 'image', 'rm', `${p}-img:1`, `${p}-other/img:2`])
    expect(free.id).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(free.created).toBeGreaterThan(Date.now() - 600_000)
    expect(images.find((i) => i.tags.includes(`${p}-held:1`))).toMatchObject({ usedBy: [holder], remove: null, prunedBy: [] })
    expect(images.map((i) => i.size)).toEqual(images.map((i) => i.size).sort((a, b) => b - a))
  })

  it('lists volumes with who uses them', async () => {
    const volumes = await engine.objects.volumes()
    expect(volumes.find((v) => v.name === `${p}-vol`)).toMatchObject({ driver: 'local', anonymous: false, usedBy: [], remove: ['docker', 'volume', 'rm', `${p}-vol`], prunedBy: [] })
    expect(volumes.find((v) => v.name === `${p}-held`)).toMatchObject({ usedBy: [holder], remove: null })
  })

  it('lists networks with who uses them, and marks Docker’s own', async () => {
    const networks = await engine.objects.networks()
    expect(networks.find((n) => n.name === `${p}-net`)).toMatchObject({ driver: 'bridge', scope: 'local', builtin: false, usedBy: [], remove: ['docker', 'network', 'rm', `${p}-net`] })
    expect(networks.find((n) => n.name === `${p}-net`)!.subnets[0]).toMatch(/^\d+\.\d+\.\d+\.\d+\/\d+$/)
    // Docker would let this one go, because its only container is stopped. DockGUI does not offer it.
    expect(networks.find((n) => n.name === `${p}-heldnet`)).toMatchObject({ usedBy: [holder], remove: null, prunedBy: ['networks'] })
    expect(networks.find((n) => n.name === 'bridge')).toMatchObject({ builtin: true, remove: null, prunedBy: [] })
  })

  it('reads Docker’s own sizes, apart from the lists', async () => {
    const { images } = await engine.objects.imageUsage()
    expect(images!.total).toBeGreaterThan(0)
    expect(images!.reclaimable).toBeLessThanOrEqual(images!.total)
    const volumes = await engine.objects.volumeUsage()
    expect(volumes.sizes[`${p}-held`]).toBeGreaterThanOrEqual(0)
    expect(volumes.total).toBeGreaterThanOrEqual(volumes.reclaimable)
  })
})

describe('removing', () => {
  it('refuses what is in use, what is Docker’s own and what is not there, without running anything', async () => {
    const before = lastId()
    const images = await engine.objects.images()
    const networks = await engine.objects.networks()
    const held = images.find((i) => i.tags.includes(`${p}-held:1`))!
    await expect(engine.objects.remove('image', held.id, '', 'tester')).rejects.toSatisfy(refused('CONFLICT'))
    await expect(engine.objects.remove('volume', `${p}-held`, `${p}-held`, 'tester')).rejects.toSatisfy(refused('CONFLICT'))
    await expect(engine.objects.remove('network', networks.find((n) => n.name === `${p}-heldnet`)!.id, '', 'tester')).rejects.toSatisfy(refused('CONFLICT'))
    await expect(engine.objects.remove('network', networks.find((n) => n.name === 'bridge')!.id, '', 'tester')).rejects.toSatisfy(refused('CONFLICT'))
    await expect(engine.objects.remove('volume', `${p}-nothing`, `${p}-nothing`, 'tester')).rejects.toSatisfy(refused('NOT_FOUND'))
    // A network is asked for by ID, an image by ID: a name does not find one.
    await expect(engine.objects.remove('network', `${p}-net`, '', 'tester')).rejects.toSatisfy(refused('NOT_FOUND'))
    await expect(engine.objects.remove('image', `${p}-img:1`, '', 'tester')).rejects.toSatisfy(refused('NOT_FOUND'))
    await expect(engine.objects.remove('image', held.id, '', 'tester')).rejects.toThrow(`${p}-holder`) // says who uses it
    expect(lastId()).toBe(before)
  })

  it('wants the name of a volume typed before it removes it', async () => {
    const before = lastId()
    await expect(engine.objects.remove('volume', `${p}-vol`, '', 'tester')).rejects.toSatisfy(refused('BAD_REQUEST'))
    await expect(engine.objects.remove('volume', `${p}-vol`, `${p}-vo`, 'tester')).rejects.toSatisfy(refused('BAD_REQUEST'))
    expect(lastId()).toBe(before)
    await engine.objects.remove('volume', `${p}-vol`, `${p}-vol`, 'tester')
    const command = await finished(`docker volume rm ${p}-vol`, before)
    expect(command).toMatchObject({ exitCode: 0, user: 'tester', stack: null })
    expect((await engine.objects.volumes()).some((v) => v.name === `${p}-vol`)).toBe(false)
  })

  it('does not want the 64 random characters of an anonymous volume typed', async () => {
    const anonymous = await docker('volume', 'create') // without a name, Docker makes one up and marks the volume
    mine.volumes.push(anonymous)
    expect((await engine.objects.volumes()).find((v) => v.name === anonymous)).toMatchObject({ anonymous: true, usedBy: [] })
    const before = lastId()
    await engine.objects.remove('volume', anonymous, '', 'tester')
    expect((await finished(`docker volume rm ${anonymous}`, before)).exitCode).toBe(0)
    expect((await engine.objects.volumes()).some((v) => v.name === anonymous)).toBe(false)
  })

  it('removes an unused image by all of its names, as one visible command', async () => {
    const before = lastId()
    const free = (await engine.objects.images()).find((i) => i.tags.includes(`${p}-img:1`))!
    await engine.objects.remove('image', free.id, '', 'tester')
    const command = await finished(`docker image rm ${p}-img:1 ${p}-other/img:2`, before)
    expect(command).toMatchObject({ exitCode: 0, user: 'tester', stack: null })
    expect((await engine.objects.images()).some((i) => i.id === free.id)).toBe(false)
  })

  it('removes an unused network', async () => {
    const before = lastId()
    const net = (await engine.objects.networks()).find((n) => n.name === `${p}-net`)!
    await engine.objects.remove('network', net.id, '', 'tester')
    expect(await finished(`docker network rm ${p}-net`, before)).toMatchObject({ exitCode: 0, user: 'tester', stack: null })
    expect((await engine.objects.networks()).some((n) => n.id === net.id)).toBe(false)
  })

  it('runs these commands one at a time for the host', async () => {
    const before = lastId()
    await Promise.all([engine.objects.remove('volume', `${p}-q1`, `${p}-q1`, 'tester'), engine.objects.remove('volume', `${p}-q2`, `${p}-q2`, 'tester')])
    const [a, b] = (await Promise.all([finished(`docker volume rm ${p}-q1`, before), finished(`docker volume rm ${p}-q2`, before)])).sort((x, y) => x.id - y.id)
    expect(b!.startedAt).toBeGreaterThanOrEqual(a!.endedAt!)
  })
})

describe('through the API', () => {
  const caller = (user: User | null) =>
    appRouter.createCaller({ app: { hosts: { local: engine } } as App, user, startSession() {}, endSession() {} })
  const code = (wanted: TRPCError['code']) => (e: unknown) => e instanceof TRPCError && e.code === wanted
  const admin = () => caller({ name: 'admin', via: 'local' })

  it('is for signed-in users only', async () => {
    await expect(caller(null).objects.images({ host: 'local' })).rejects.toSatisfy(code('UNAUTHORIZED'))
    await expect(caller(null).objects.remove({ host: 'local', kind: 'volume', id: `${p}-held` })).rejects.toSatisfy(code('UNAUTHORIZED'))
    await expect(caller(null).objects.cleanUp({ host: 'local', kind: 'networks' })).rejects.toSatisfy(code('UNAUTHORIZED'))
  })

  it('serves the lists, the sizes and the cleanup commands', async () => {
    expect((await admin().objects.images({ host: 'local' })).some((i) => i.tags.includes(`${p}-held:1`))).toBe(true)
    expect((await admin().objects.volumes({ host: 'local' })).some((v) => v.name === `${p}-held`)).toBe(true)
    expect((await admin().objects.networks({ host: 'local' })).some((n) => n.name === `${p}-heldnet`)).toBe(true)
    expect((await admin().objects.imageUsage({ host: 'local' })).images!.total).toBeGreaterThan(0)
    expect((await admin().objects.volumeUsage({ host: 'local' })).sizes).toHaveProperty(`${p}-held`)
    expect((await admin().objects.cleanups({ host: 'local' })).volumes).toEqual(['docker', 'volume', 'prune', '-f'])
  })

  it('turns away a name that could be read as an option, and passes the engine’s refusals on', async () => {
    const before = lastId()
    for (const id of ['-f', '--force', 'a b', '$(id)', '../etc'])
      for (const kind of ['image', 'volume', 'network'] as const) await expect(admin().objects.remove({ host: 'local', kind, id, confirm: id })).rejects.toSatisfy(code('BAD_REQUEST'))
    await expect(admin().objects.cleanUp({ host: 'local', kind: 'system' as 'networks' })).rejects.toSatisfy(code('BAD_REQUEST'))
    await expect(admin().objects.remove({ host: 'local', kind: 'volume', id: `${p}-held`, confirm: `${p}-held` })).rejects.toSatisfy(code('CONFLICT'))
    await expect(admin().objects.remove({ host: 'local', kind: 'volume', id: `${p}-nothing`, confirm: `${p}-nothing` })).rejects.toSatisfy(code('NOT_FOUND'))
    expect(lastId()).toBe(before)
  })
})
