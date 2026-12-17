// Swarm mode against a one-node swarm on local Docker Desktop. If Docker Desktop is not a swarm
// yet, this suite turns it into one and leaves the swarm again when it is done.
// The Docker context is pinned to desktop-linux in vitest.config.ts and checked in test/setup.ts.
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import type http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createTRPCClient, httpBatchLink, TRPCClientError } from '@trpc/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AppRouter } from '../src/api.ts'
import { editSettings, loadConfig, writeSettingsText } from '../src/config.ts'
import { createEngine, type Engine } from '../src/engine/index.ts'
import { createApp } from '../src/http.ts'
import type { Command } from '../src/schema.ts'

const run = promisify(execFile)
const docker = (...args: string[]) => run('docker', args).then((r) => r.stdout.trim())

const id = Math.random().toString(36).slice(2, 8)
const root = path.resolve(import.meta.dirname, '../../.dev', `test-swarm-${id}`) // scratch, inside the repo, gitignored
const stacksDir = path.join(root, 'stacks')
const name = `dgs-${id}`
const external = `dgsx-${id}`
const SECRET = 'hunter2-do-not-leak'

// No `version:` key: the open question from the design is whether `docker stack deploy` takes this.
const FILE = `services:
  ticker:
    image: busybox:stable
    command: sh -c 'echo "hello \${GREETING}"; i=0; while true; do i=$$((i+1)); echo "tick $$i"; sleep 1; done'
    stop_grace_period: 1s
    environment:
      SECRET_VALUE: \${SECRET_VALUE}
    deploy:
      replicas: 1
`
const ENV = `GREETING=from-the-env-file\nSECRET_VALUE=${SECRET}\n`
const marker = () => fs.readFile(path.join(stacksDir, name, '.dockgui.yaml'), 'utf8').catch(() => null)

let engine: Engine
let initiatedSwarm = false

async function waitFor<T>(what: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 90_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await what()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await sleep(250)
  }
}
const stack = async (n = name) => (await engine.stacks()).find((s) => s.name === n)
const commands = (n: string | null = name) => engine.activity.list().filter((c) => c.stack === n)
const text = (c: Command) => c.argv.join(' ')
const finished = (part: string, after = 0, n = name) =>
  waitFor(() => commands(n).find((c) => c.id > after && text(c).includes(part) && c.endedAt !== null))
const lastId = () => engine.activity.list().at(-1)?.id ?? 0
const status = (wanted: string, n = name) => waitFor(async () => ((await stack(n))?.status === wanted ? stack(n) : null))
/** Swarm removes a stack's network a moment after its tasks; a new deploy under the same name must wait for that. */
const networkGone = (n = name) => waitFor(async () => (await docker('network', 'ls', '-q', '--filter', `name=^${n}_default$`)) === '', 30_000)

beforeAll(async () => {
  expect(process.env.DOCKER_CONTEXT).toBe('desktop-linux')
  expect(await docker('info', '--format', '{{.OperatingSystem}}')).toBe('Docker Desktop')
  if ((await docker('info', '--format', '{{.Swarm.LocalNodeState}}')) !== 'active') {
    await docker('swarm', 'init')
    initiatedSwarm = true
  }
  engine = await createEngine({ stacksDir })
})

afterAll(async () => {
  engine?.close()
  // Best effort, in case a test failed half way.
  for (const s of [name, external]) await docker('stack', 'rm', '--detach=false', s).catch(() => {})
  await docker('compose', '-p', name, 'down', '--timeout', '1').catch(() => {})
  await fs.rm(root, { recursive: true, force: true })
  if (initiatedSwarm) await docker('swarm', 'leave', '--force')
}, 120_000)

describe('swarm mode on a one-node swarm', () => {
  it('sees that this host is a swarm manager', async () => {
    expect(await engine.host()).toEqual({ manager: true, problem: null })
  })

  it('creates a new stack as a swarm stack and writes the marker', async () => {
    await engine.create(name)
    expect(await marker()).toContain('mode: swarm')
    expect(await stack()).toMatchObject({ managed: true, mode: 'swarm', modeSource: 'marker', deployedAs: null, status: 'down', warnings: [] })
    const starter = await fs.readFile(path.join(stacksDir, name, 'compose.yaml'), 'utf8')
    expect(starter).toContain('deploy:')
    expect(starter).not.toContain('restart:') // a compose-only key has no place in a swarm starter
  })

  it('validates with docker stack config, and keeps the resolved file out of the activity', async () => {
    const broken = await engine.save(name, { compose: 'services:\n  ticker:\n    image: x\n    ports: nope\n', env: ENV }, 'tester')
    expect(broken.validation.ok).toBe(false)
    expect(broken.validation.message).toContain('services.ticker.ports')

    const before = lastId()
    const saved = await engine.save(name, { compose: FILE, env: ENV }, 'tester')
    expect(saved.validation).toEqual({ ok: true, message: '' })
    const check = commands().find((c) => c.id > before)!
    expect(check).toMatchObject({ argv: ['docker', 'stack', 'config', '-c', 'compose.yaml'], exitCode: 0, envNames: ['GREETING', 'SECRET_VALUE'], output: '' })
  })

  it('deploys a file without a version key with docker stack deploy, exporting .env', async () => {
    const before = lastId()
    const result = await engine.deploy(name, { compose: FILE, env: ENV }, 'tester')
    expect(result.validation.ok).toBe(true)
    const deploy = await finished('stack deploy', before)
    expect(deploy).toMatchObject({
      exitCode: 0,
      cwd: path.join(stacksDir, name),
      user: 'tester',
      argv: ['docker', 'stack', 'deploy', '-c', 'compose.yaml', '--with-registry-auth', '--prune', '--detach=true', name],
      envNames: ['GREETING', 'SECRET_VALUE'],
    })
    expect(commands().filter((c) => c.id > before).map((c) => c.argv.slice(0, 3).join(' '))).toEqual(['docker stack config', 'docker stack deploy']) // nothing went through docker compose

    const s = await status('running')
    expect(s).toMatchObject({ mode: 'swarm', deployedAs: 'swarm', running: 1 })
    expect(s.services[0]).toMatchObject({ name: 'ticker', image: 'busybox:stable', replicas: 1, ports: [] })
    const [task] = s.services[0]!.instances
    expect(task).toMatchObject({ name: 'ticker.1', state: 'running', node: await docker('info', '--format', '{{.Name}}') })
    expect(task!.container).toMatch(/^[0-9a-f]{64}$/) // it runs on this node, so logs and exec can reach it
    expect(await docker('service', 'ls', '--format', '{{.Name}} {{.Replicas}}', '--filter', `label=com.docker.stack.namespace=${name}`)).toBe(`${name}_ticker 1/1`)
  }, 120_000)

  it('shows .env names in the activity, never values, and the values reach the stack', async () => {
    expect(JSON.stringify(engine.activity.list())).not.toContain(SECRET)
    const { lines } = await waitFor(async () => {
      const h = await engine.logHistory(name, { limit: 100 })
      return h.lines.length >= 3 ? h : null
    })
    expect(lines[0]).toMatchObject({ text: 'hello from-the-env-file', service: 'ticker', instance: 'ticker.1' })
    expect(lines[1]!.text).toBe('tick 1')
    const container = (await stack())!.services[0]!.instances[0]!.container!
    expect(await docker('exec', container, 'sh', '-c', 'echo $SECRET_VALUE')).toBe(SECRET)
  })

  it('opens a shell in a task that runs on this node', async () => {
    const container = (await stack())!.services[0]!.instances[0]!.container!
    const { stream } = await engine.exec(container, { cols: 80, rows: 24 })
    let output = ''
    stream.on('data', (d: Buffer) => (output += d.toString()))
    stream.write('echo "got-$((6*7))"\n')
    await waitFor(() => output.includes('got-42'), 10_000)
    stream.destroy()
    // A task ID is not a container: a task on another node would have nothing to open a shell in.
    await expect(engine.exec((await stack())!.services[0]!.instances[0]!.id, { cols: 80, rows: 24 })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('changes the replica count of a service', async () => {
    let before = lastId()
    await engine.scale(name, 'ticker', 2, 'tester')
    expect(await finished('service scale', before)).toMatchObject({ exitCode: 0, argv: ['docker', 'service', 'scale', '--detach', `${name}_ticker=2`] })
    const two = await waitFor(async () => {
      const s = await stack()
      return s?.services[0]?.instances.filter((i) => i.state === 'running').length === 2 ? s : null
    })
    expect(two.services[0]).toMatchObject({ replicas: 2 })
    expect(two.services[0]!.instances.map((i) => i.name)).toEqual(['ticker.1', 'ticker.2'])

    before = lastId()
    await engine.scale(name, 'ticker', 1, 'tester')
    await finished('service scale', before)
    await waitFor(async () => (await stack())?.services[0]?.instances.length === 1)
    await expect(engine.scale(name, 'nope', 1, 'tester')).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  }, 120_000)

  it('restarts each service with docker service update --force, and keeps the earlier logs', async () => {
    const old = (await stack())!.services[0]!.instances[0]!.id
    const before = lastId()
    await engine.act(name, 'restart', 'tester')
    expect(await finished('service update', before)).toMatchObject({ exitCode: 0, argv: ['docker', 'service', 'update', '--force', '--detach', `${name}_ticker`] })
    await waitFor(async () => {
      const [task] = (await stack())?.services[0]?.instances ?? []
      return task && task.id !== old && task.state === 'running'
    })
    // The new task is a new container. The log still starts with the first one's lines.
    const history = await waitFor(async () => {
      const h = await engine.logHistory(name, { limit: 1000 })
      return h.lines.filter((l) => l.text === 'hello from-the-env-file').length >= 2 ? h : null
    })
    expect(history.lines.every((l) => l.service === 'ticker')).toBe(true)
  }, 120_000)

  it('updates by deploying again with a fresh image lookup', async () => {
    const before = lastId()
    await engine.act(name, 'update', 'tester')
    expect(await finished('stack deploy', before)).toMatchObject({
      exitCode: 0,
      argv: ['docker', 'stack', 'deploy', '-c', 'compose.yaml', '--with-registry-auth', '--prune', '--detach=true', '--resolve-image', 'always', name],
      envNames: ['GREETING', 'SECRET_VALUE'],
    })
    await status('running')
  }, 120_000)

  it('does not let the mode be changed while the stack runs', async () => {
    await expect(engine.setMode(name, 'compose', 'tester')).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await marker()).toContain('mode: swarm')
  })

  it('stops with docker stack rm and keeps the files', async () => {
    const before = lastId()
    await engine.act(name, 'stop', 'tester')
    expect(await finished('stack rm', before)).toMatchObject({ exitCode: 0, argv: ['docker', 'stack', 'rm', '--detach=false', name] })
    const s = await status('down')
    expect(s).toMatchObject({ deployedAs: null, mode: 'swarm' })
    expect(s.services.map((v) => [v.name, v.instances.length])).toEqual([['ticker', 0]]) // from the file again
    expect((await fs.readdir(path.join(stacksDir, name))).sort()).toEqual(['.dockgui.yaml', '.env', 'compose.yaml'])
    await expect(engine.act(name, 'start', 'tester')).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('Use Deploy') })
  }, 120_000)

  const WITH_PLACEMENT = FILE.replace('      replicas: 1\n', '      replicas: 1\n      placement:\n        constraints: [node.role == manager]\n')

  it('switches to compose while down, and warns about the keys that do not fit', async () => {
    await engine.save(name, { compose: WITH_PLACEMENT, env: ENV }, 'tester')
    expect((await stack())!.warnings).toEqual([]) // fine as a swarm stack

    await engine.setMode(name, 'compose', 'tester')
    expect(await marker()).toContain('mode: compose')
    const s = (await stack())!
    expect(s).toMatchObject({ mode: 'compose', modeSource: 'marker' })
    expect(s.warnings).toEqual(['This stack is set to compose, but its file uses keys meant for swarm: services.ticker.deploy.placement. Compose ignores or rejects them.'])
  })

  it('deploys the same stack with compose on the swarm manager', async () => {
    await networkGone()
    const before = lastId()
    const result = await engine.deploy(name, { compose: WITH_PLACEMENT, env: ENV }, 'tester')
    expect(result.validation.ok).toBe(true)
    expect(commands().find((c) => c.id > before)).toMatchObject({ argv: ['docker', 'compose', 'config', '--quiet'] })
    expect(await finished('compose up', before)).toMatchObject({ exitCode: 0, argv: ['docker', 'compose', 'up', '-d', '--remove-orphans'] })
    const s = await status('running')
    expect(s).toMatchObject({ mode: 'compose', deployedAs: 'compose' })
    expect(s.services[0]).toMatchObject({ replicas: null })
    expect(s.services[0]!.instances[0]).toMatchObject({ name: `${name}-ticker-1`, node: null, state: 'running' })
    expect(await docker('service', 'ls', '-q', '--filter', `label=com.docker.stack.namespace=${name}`)).toBe('')
  }, 120_000)

  it('removes the stopped compose containers when switching back to swarm', async () => {
    let before = lastId()
    await engine.act(name, 'stop', 'tester')
    await finished('compose stop', before)
    await status('stopped')

    before = lastId()
    await engine.setMode(name, 'swarm', 'tester')
    expect(commands().find((c) => c.id > before)).toMatchObject({ exitCode: 0, argv: ['docker', 'compose', 'down'] })
    expect(await marker()).toContain('mode: swarm')
    expect(await stack()).toMatchObject({ mode: 'swarm', modeSource: 'marker', status: 'down', deployedAs: null })
    expect(await docker('ps', '-aq', '--filter', `label=com.docker.compose.project=${name}`)).toBe('')
  }, 60_000)

  it('guesses the mode when there is no marker, and says where the guess comes from', async () => {
    const guess = async (compose: string) => {
      await fs.writeFile(path.join(stacksDir, name, 'compose.yaml'), compose)
      await fs.rm(path.join(stacksDir, name, '.dockgui.yaml'), { force: true })
      const s = (await stack())!
      return [s.mode, s.modeSource]
    }
    expect(await guess(WITH_PLACEMENT)).toEqual(['swarm', 'keys'])
    expect(await guess(FILE.replace('    deploy:\n      replicas: 1\n', '    restart: unless-stopped\n'))).toEqual(['compose', 'keys'])
    expect(await guess(FILE)).toEqual(['compose', 'default'])
    expect(await marker()).toBe(null) // guessing writes nothing

    // Confirming a guess is what writes the marker.
    await engine.setMode(name, 'compose', 'tester')
    expect(await marker()).toContain('mode: compose')
    expect(await stack()).toMatchObject({ mode: 'compose', modeSource: 'marker' })
  })

  it('recognises a stack someone deployed by hand, and settles the guess on deploy', async () => {
    await fs.rm(path.join(stacksDir, name, '.dockgui.yaml'))
    await docker('stack', 'deploy', '-c', path.join(stacksDir, name, 'compose.yaml'), '--detach=true', name).catch(async () => {
      // GREETING and SECRET_VALUE are not exported here, which is fine for this test.
    })
    const s = await waitFor(async () => ((await stack())?.deployedAs === 'swarm' ? stack() : null))
    expect(s).toMatchObject({ mode: 'swarm', modeSource: 'running' })
    expect(await marker()).toBe(null)

    const before = lastId()
    await engine.deploy(name, { compose: FILE, env: ENV }, 'tester')
    expect(await marker()).toContain('mode: swarm') // written because the user deployed
    expect((await finished('stack deploy', before)).exitCode).toBe(0)
    expect(await stack()).toMatchObject({ mode: 'swarm', modeSource: 'marker' })
    await status('running')
  }, 120_000)

  it('lists a swarm stack without a folder as external, with restart only', async () => {
    const dir = path.join(root, 'elsewhere')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'stack.yaml'), 'services:\n  idle:\n    image: busybox:stable\n    command: sh -c "echo external-hello; sleep 3600"\n    stop_grace_period: 1s\n')
    await docker('stack', 'deploy', '-c', path.join(dir, 'stack.yaml'), '--detach=true', external)

    const s = await status('running', external)
    expect(s).toMatchObject({ managed: false, mode: 'swarm', modeSource: 'running', deployedAs: 'swarm', composeFile: null })
    expect((await waitFor(async () => {
      const h = await engine.logHistory(external, { limit: 10 })
      return h.lines.length ? h : null
    })).lines[0]!.text).toBe('external-hello')

    await expect(engine.act(external, 'stop', 't')).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('not available') })
    await expect(engine.act(external, 'deploy', 't')).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(engine.setMode(external, 'compose', 't')).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(engine.scale(external, 'idle', 2, 't')).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    const before = lastId()
    await engine.act(external, 'restart', 'tester')
    expect(await finished('service update', before, external)).toMatchObject({ exitCode: 0, cwd: '/', argv: ['docker', 'service', 'update', '--force', '--detach', `${external}_idle`] })
    await docker('stack', 'rm', '--detach=false', external)
    await waitFor(async () => !(await stack(external)))
  }, 120_000)
})

describe('update checks for a swarm stack', () => {
  const REGISTRY = 'localhost:5980'
  const repo = `dgs-${id}/app`
  const image = `${REGISTRY}/${repo}:stable`
  const stackName = `dgsu-${id}`
  const ACCEPT = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'
  /** Put a new revision under the tag in the registry, without touching this host's copy of it. */
  async function publish(revision: number) {
    const context = path.join(root, 'context')
    await fs.mkdir(context, { recursive: true })
    await fs.writeFile(path.join(context, 'Dockerfile'), `FROM busybox:stable\nLABEL revision=${revision}\n`)
    const staging = `${REGISTRY}/${repo}:build-${revision}`
    await docker('build', '-q', '-t', staging, context)
    await docker('push', '-q', staging)
    await docker('image', 'rm', staging)
    const built = await fetch(`http://${REGISTRY}/v2/${repo}/manifests/build-${revision}`, { headers: { Accept: ACCEPT } })
    const moved = await fetch(`http://${REGISTRY}/v2/${repo}/manifests/stable`, { method: 'PUT', headers: { 'Content-Type': built.headers.get('content-type')! }, body: await built.arrayBuffer() })
    return moved.headers.get('docker-content-digest')!
  }
  const update = async () => (await stack(stackName))?.services[0]?.update

  afterAll(async () => {
    await docker('stack', 'rm', '--detach=false', stackName).catch(() => {})
    const mine = (await docker('image', 'ls', '--format', '{{.Repository}}@{{.ID}}')).split('\n').filter((line) => line.startsWith(`${REGISTRY}/${repo}@`))
    for (const line of mine) await docker('image', 'rm', '-f', line.split('@')[1]!).catch(() => {})
  }, 60_000)

  it('compares the digest swarm pinned the service to, and Update rolls the new one out', async () => {
    const v1 = await publish(1)
    await engine.create(stackName)
    let before = lastId()
    const file = `services:\n  app:\n    image: ${image}\n    command: sleep 3600\n    stop_grace_period: 1s\n`
    expect((await engine.deploy(stackName, { compose: file, env: '' }, 'tester')).validation.ok).toBe(true)
    expect((await finished('stack deploy', before, stackName)).exitCode).toBe(0)
    await status('running', stackName)

    expect((await update())!.status).toBe('unchecked')
    await engine.checkUpdates()
    expect(await update()).toMatchObject({ status: 'current', image, installed: v1, latest: v1 })

    const v2 = await publish(2)
    await engine.checkUpdates()
    expect(await update()).toMatchObject({ status: 'available', installed: v1, latest: v2 })

    before = lastId()
    await engine.act(stackName, 'update', 'tester')
    expect((await stack(stackName))!.updating).toBe(true)
    expect((await finished('--resolve-image always', before, stackName)).exitCode).toBe(0)
    await waitFor(async () => (await update())?.status === 'current')
    expect(await update()).toMatchObject({ installed: v2, latest: v2 })

    before = lastId()
    await engine.remove(stackName, stackName, 'tester')
    await finished('rm -r', before, stackName)
  }, 180_000)
})

describe('swarm over HTTP', () => {
  let server: http.Server
  let base: string
  let cookie = ''
  const extra = `dgsh-${id}`
  const client = () => createTRPCClient<AppRouter>({ links: [httpBatchLink({ url: `${base}/trpc`, headers: { cookie } })] })
  const code = (e: unknown) => (e instanceof TRPCClientError ? e.data?.code : e)

  beforeAll(async () => {
    const port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, () => {
        const { port } = probe.address() as net.AddressInfo
        probe.close(() => resolve(port))
      })
    })
    base = `http://localhost:${port}`
    writeSettingsText(path.join(root, 'data'), editSettings('', { stacks_dir: stacksDir, port: String(port) }))
    server = await createApp(loadConfig({ DOCKGUI_DATA_DIR: path.join(root, 'data') }), engine)
    await new Promise<void>((resolve) => server.listen(port, resolve))
    const login = await fetch(`${base}/trpc/auth.login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'swarm-test-password' }) })
    cookie = login.headers.getSetCookie()[0]!.split(';')[0]!
  })
  afterAll(() => {
    server?.closeAllConnections()
    server?.close()
  })

  it('tells the browser that the host is a manager, and how each stack is deployed', async () => {
    const stop = new AbortController()
    const res = await fetch(`${base}/trpc/stacks.watch?input=${encodeURIComponent(JSON.stringify({ host: 'local' }))}`, { headers: { cookie, accept: 'text/event-stream' }, signal: stop.signal })
    let buffer = ''
    let snapshot: any
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      buffer += chunk
      // The first event without a name is the first value of the stream; named ones are tRPC's own.
      const block = buffer.split('\n\n').slice(0, -1).find((b) => !/^event: /m.test(b) && /^data: /m.test(b))
      if (block) {
        snapshot = JSON.parse(/^data: (.*)$/m.exec(block)![1]!)
        break
      }
    }
    stop.abort()
    expect(snapshot).toMatchObject({ manager: true, problem: null })
    expect(snapshot.stacks.find((s: any) => s.name === name)).toMatchObject({ mode: 'swarm', modeSource: 'marker', deployedAs: 'swarm' })
  })

  it('creates, switches and scales through typed routes', async () => {
    await client().stacks.create.mutate({ host: 'local', name: extra })
    const created = (await client().stacks.list.query({ host: 'local' })).find((s) => s.name === extra)
    expect(created).toMatchObject({ mode: 'swarm', modeSource: 'marker' }) // the default on a manager

    await client().stacks.setMode.mutate({ host: 'local', stack: extra, mode: 'compose' })
    expect((await client().stacks.list.query({ host: 'local' })).find((s) => s.name === extra)).toMatchObject({ mode: 'compose', modeSource: 'marker' })
    // @ts-expect-error there are only two modes
    await expect(client().stacks.setMode.mutate({ host: 'local', stack: extra, mode: 'kubernetes' })).rejects.toSatisfy((e) => code(e) === 'BAD_REQUEST')

    await expect(client().stacks.scale.mutate({ host: 'local', stack: name, service: 'ticker', replicas: -1 })).rejects.toSatisfy((e) => code(e) === 'BAD_REQUEST')
    await expect(client().stacks.scale.mutate({ host: 'local', stack: extra, service: 'app', replicas: 2 })).rejects.toSatisfy((e) => code(e) === 'BAD_REQUEST') // not deployed
    await expect(client().stacks.setMode.mutate({ host: 'local', stack: name, mode: 'compose' })).rejects.toSatisfy((e) => code(e) === 'CONFLICT') // running

    await client().stacks.delete.mutate({ host: 'local', stack: extra, confirm: extra })
    await finished('rm -r', 0, extra)
  }, 60_000)
})

describe('deleting a swarm stack', () => {
  it('removes the stack from the swarm, then the folder', async () => {
    const before = lastId()
    await engine.remove(name, name, 'tester')
    const rm = await finished('stack rm', before)
    expect(rm).toMatchObject({ exitCode: 0, argv: ['docker', 'stack', 'rm', '--detach=false', name] })
    const folder = await finished('rm -r', before)
    expect(folder).toMatchObject({ exitCode: 0, argv: ['rm', '-r', path.join(stacksDir, name)] })
    expect(folder.startedAt).toBeGreaterThanOrEqual(rm.endedAt!)
    await waitFor(async () => !(await stack()))
    await expect(fs.stat(path.join(stacksDir, name))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await docker('service', 'ls', '-q', '--filter', `label=com.docker.stack.namespace=${name}`)).toBe('')
  }, 120_000)
})
