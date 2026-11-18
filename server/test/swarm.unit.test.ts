// Pure logic for swarm mode, and the Docker API time limit. Nothing here needs a Docker daemon.
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { exportedEnv, scaleStep, steps } from '../src/engine/commands.ts'
import { createDocker } from '../src/engine/docker.ts'
import { createEngine } from '../src/engine/index.ts'
import { buildStacks, declared, resolveMode, type Container, type StackDir, type Swarm, type SwarmService, type SwarmTask } from '../src/engine/model.ts'
import { createRunner } from '../src/engine/runner.ts'

describe('keys only one deploy mode understands', () => {
  const file = `
services:
  web:
    image: nginx
    build: .
    container_name: web
    depends_on: [db]
    restart: always
    network_mode: host
    devices: ["/dev/ttyUSB0:/dev/ttyUSB0"]
    deploy:
      replicas: 3
      mode: global
      placement:
        constraints: [node.role == manager]
  db:
    image: postgres
    deploy:
      replicas: 2
networks:
  backend:
    driver: overlay
  front:
    driver: bridge
secrets:
  db_password:
    external: true
  local_one:
    file: ./secret.txt
configs:
  app_config:
    external: true
`
  it('names every swarm-only and compose-only key by its path', () => {
    expect(declared(file).signals).toEqual({
      compose: ['services.web.build', 'services.web.container_name', 'services.web.depends_on', 'services.web.restart', 'services.web.network_mode', 'services.web.devices'],
      swarm: ['services.web.deploy.placement', 'services.web.deploy.mode: global', 'networks.backend.driver: overlay', 'secrets.db_password.external', 'configs.app_config.external'],
    })
  })
  it('does not count deploy.replicas, which plain Compose honours', () => {
    expect(declared('services:\n  db:\n    image: postgres\n    deploy:\n      replicas: 2\n').signals).toEqual({ compose: [], swarm: [] })
  })
  it('finds nothing in a file it cannot read', () => {
    expect(declared('services: [: nope').signals).toEqual({ compose: [], swarm: [] })
  })
})

describe('mode resolution', () => {
  const none = { swarm: [], compose: [] }
  const swarmKeys = { swarm: ['services.web.deploy.placement'], compose: [] }
  const composeKeys = { swarm: [], compose: ['services.web.restart'] }
  const resolve = (o: Partial<Parameters<typeof resolveMode>[0]>) => resolveMode({ manager: true, marker: null, deployedAs: null, signals: none, ...o })

  it('is always compose on a host that is not a swarm manager, whatever the marker says', () => {
    expect(resolve({ manager: false, marker: 'swarm', deployedAs: 'swarm', signals: swarmKeys })).toEqual({ mode: 'compose', source: 'host' })
  })
  it('1. takes the marker first', () => {
    expect(resolve({ marker: 'swarm', deployedAs: 'compose', signals: composeKeys })).toEqual({ mode: 'swarm', source: 'marker' })
    expect(resolve({ marker: 'compose', deployedAs: 'swarm', signals: swarmKeys })).toEqual({ mode: 'compose', source: 'marker' })
  })
  it('2. then what Docker already runs under that name', () => {
    expect(resolve({ deployedAs: 'swarm', signals: composeKeys })).toEqual({ mode: 'swarm', source: 'running' })
    expect(resolve({ deployedAs: 'compose', signals: swarmKeys })).toEqual({ mode: 'compose', source: 'running' })
  })
  it('3. then keys only one side understands', () => {
    expect(resolve({ signals: swarmKeys })).toEqual({ mode: 'swarm', source: 'keys' })
    expect(resolve({ signals: composeKeys })).toEqual({ mode: 'compose', source: 'keys' })
  })
  it('4. otherwise compose, also when the keys point both ways', () => {
    expect(resolve({})).toEqual({ mode: 'compose', source: 'default' })
    expect(resolve({ signals: { swarm: swarmKeys.swarm, compose: composeKeys.compose } })).toEqual({ mode: 'compose', source: 'default' })
  })
})

describe('swarm command building', () => {
  const stack = { name: 'shop', dir: '/opt/stacks/shop', managed: true, mode: 'swarm' as const, composeFile: 'docker-compose.yml', services: ['web', 'db'] }
  const text = (action: Parameters<typeof steps>[0], t = stack) => steps(action, t).map((s) => s.argv.join(' '))

  it('deploys with docker stack deploy, exporting .env, in the stack folder', () => {
    expect(steps('deploy', stack)).toEqual([
      { argv: ['docker', 'stack', 'deploy', '-c', 'docker-compose.yml', '--with-registry-auth', '--prune', '--detach=true', 'shop'], cwd: '/opt/stacks/shop', exportEnv: true },
    ])
  })
  it('updates by deploying again with a fresh image lookup', () => {
    expect(text('update')).toEqual(['docker stack deploy -c docker-compose.yml --with-registry-auth --prune --detach=true --resolve-image always shop'])
    expect(steps('update', stack)[0]!.exportEnv).toBe(true)
  })
  it('stops and deletes with docker stack rm, waiting until the stack is gone', () => {
    expect(text('stop')).toEqual(['docker stack rm --detach=false shop'])
    expect(text('delete')).toEqual(['docker stack rm --detach=false shop'])
  })
  it('restarts each service with docker service update --force', () => {
    expect(text('restart')).toEqual(['docker service update --force --detach shop_web', 'docker service update --force --detach shop_db'])
  })
  it('validates with docker stack config, with .env exported and its output kept out of the record', () => {
    expect(steps('validate', stack)).toEqual([{ argv: ['docker', 'stack', 'config', '-c', 'docker-compose.yml'], cwd: '/opt/stacks/shop', exportEnv: true, quiet: true }])
  })
  it('never preprocesses the file through docker compose', () => {
    for (const action of ['validate', 'deploy', 'update', 'stop', 'restart', 'delete'] as const) expect(text(action).join(' ')).not.toContain('compose config')
  })
  it('has no start: a stopped swarm stack is gone', () => {
    expect(() => steps('start', stack)).toThrow(/Use Deploy/)
  })
  it('scales one service', () => {
    expect(scaleStep(stack, 'web', 3)).toEqual({ argv: ['docker', 'service', 'scale', '--detach', 'shop_web=3'], cwd: '/opt/stacks/shop' })
  })
  it('only restarts a swarm stack it does not manage, because removing it could not be undone', () => {
    const external = { name: 'shop', dir: null, managed: false, mode: 'swarm' as const, services: ['web'] }
    expect(steps('restart', external)).toEqual([{ argv: ['docker', 'service', 'update', '--force', '--detach', 'shop_web'], cwd: '/' }])
    for (const action of ['stop', 'start', 'deploy', 'update', 'delete', 'validate'] as const) expect(() => steps(action, external)).toThrow(/not available/)
  })
  it('keeps the compose commands for a compose stack on the same host', () => {
    expect(steps('deploy', { ...stack, mode: 'compose' })).toEqual([{ argv: ['docker', 'compose', 'up', '-d', '--remove-orphans'], cwd: '/opt/stacks/shop' }])
  })
})

describe('.env export for docker stack', () => {
  it('takes the values as written, without their quotes', () => {
    expect(exportedEnv('A=1\nexport B="two words"\nC=\'x\'\n# no\nEMPTY=\n')).toEqual({ A: '1', B: 'two words', C: 'x', EMPTY: '' })
  })
  it('never exports what would point the command at another daemon or binary', () => {
    expect(exportedEnv('DOCKER_HOST=ssh://elsewhere\nDOCKER_CONTEXT=prod\nDOCKER_CONFIG=/tmp/x\nPATH=/evil\nDOCKER_GID=999\nTAG=1.2')).toEqual({ DOCKER_GID: '999', TAG: '1.2' })
  })
})

describe('command runner with an exported environment', () => {
  const meta = { stack: 's', user: 't', envNames: ['SECRET'], env: { SECRET: 'hunter2' } }
  it('gives the values only to steps that ask, and records names but never values', async () => {
    const runner = createRunner()
    const exported = await runner.exec({ argv: ['sh', '-c', 'echo "len=${#SECRET}"'], cwd: '/', exportEnv: true }, meta)
    const plain = await runner.exec({ argv: ['sh', '-c', 'echo "len=${#SECRET}"'], cwd: '/' }, meta)
    expect(exported.output.trim()).toBe('len=7')
    expect(plain.output.trim()).toBe('len=0')
    expect(exported.envNames).toEqual(['SECRET'])
    expect(JSON.stringify(runner.list())).not.toContain('hunter2')
  })
  it('drops standard output of a quiet step but keeps errors', async () => {
    const done = await createRunner().exec({ argv: ['sh', '-c', 'echo resolved-file-with-secrets; echo problem >&2; exit 1'], cwd: '/', quiet: true }, meta)
    expect(done.output).toBe('problem\n')
    expect(done.exitCode).toBe(1)
  })
})

describe('stack model on a swarm manager', () => {
  const dir = (name: string, compose: string, marker: StackDir['marker'] = null): StackDir => ({ name, dir: `/stacks/${name}`, composeFile: 'compose.yaml', version: 'v1', compose, marker })
  const service = (stack: string, name: string, extra: Partial<SwarmService['Spec']> = {}, ports: number[] = []): SwarmService => ({
    ID: `${stack}-${name}-svc`,
    Spec: {
      Name: `${stack}_${name}`,
      Labels: { 'com.docker.stack.namespace': stack },
      Mode: { Replicated: { Replicas: 2 } },
      TaskTemplate: { ContainerSpec: { Image: 'nginx:alpine@sha256:abc123' } },
      ...extra,
    },
    Endpoint: { Ports: ports.map((PublishedPort) => ({ PublishedPort })) },
  })
  const task = (svc: SwarmService, slot: number, state: string, o: Partial<SwarmTask> & { node?: string; container?: string; err?: string } = {}): SwarmTask => ({
    ID: `${svc.ID}-task-${slot}-${o.CreatedAt ?? 'a'}`,
    ServiceID: svc.ID,
    Slot: slot,
    NodeID: o.node ?? 'node-local',
    CreatedAt: o.CreatedAt ?? '2026-11-13T10:00:00Z',
    Status: { State: state, Timestamp: '2026-11-13T10:00:05Z', Message: state === 'running' ? 'started' : state, Err: o.err ?? null, ContainerStatus: { ContainerID: o.container ?? '' } },
  })
  const swarmOf = (services: SwarmService[], tasks: SwarmTask[]): Swarm => ({
    nodeId: 'node-local',
    services,
    tasks,
    nodes: [
      { ID: 'node-local', Description: { Hostname: 'nas' } },
      { ID: 'node-far', Description: { Hostname: 'pi' } },
    ],
  })
  const SWARM_FILE = 'services:\n  web:\n    image: nginx:alpine\n    deploy:\n      replicas: 2\n'
  const empty = swarmOf([], [])

  it('lists a swarm stack as services with their tasks and the node each runs on', () => {
    const web = service('shop', 'web', {}, [8080, 8080])
    const tasks = [task(web, 1, 'running', { container: 'c1' }), task(web, 2, 'running', { node: 'node-far', container: 'c2' })]
    const [s] = buildStacks([dir('shop', SWARM_FILE, 'swarm')], [], null, swarmOf([web], tasks))
    expect(s).toMatchObject({ name: 'shop', mode: 'swarm', modeSource: 'marker', deployedAs: 'swarm', status: 'running', running: 1, warnings: [] })
    expect(s!.services).toHaveLength(1)
    expect(s!.services[0]).toMatchObject({ name: 'web', image: 'nginx:alpine', replicas: 2, ports: [8080] })
    expect(s!.services[0]!.instances).toEqual([
      { id: tasks[0]!.ID, container: 'c1', name: 'web.1', state: 'running', status: 'started', since: '2026-11-13T10:00:05Z', node: 'nas' },
      // a task on another node has no container this host can reach
      { id: tasks[1]!.ID, container: null, name: 'web.2', state: 'running', status: 'started', since: '2026-11-13T10:00:05Z', node: 'pi' },
    ])
  })

  it('shows the newest task of each slot, and no slot that was scaled away', () => {
    const web = service('shop', 'web')
    const tasks = [
      task(web, 1, 'failed', { CreatedAt: '2026-11-13T10:00:00Z', err: 'task: non-zero exit (1)' }),
      task(web, 1, 'running', { CreatedAt: '2026-11-13T10:01:00Z', container: 'new' }),
      task(web, 2, 'shutdown', { CreatedAt: '2026-11-13T10:00:00Z' }),
      task(web, 3, 'failed', { CreatedAt: '2026-11-13T10:02:00Z', err: 'No such image: nope:latest' }),
    ]
    const [s] = buildStacks([dir('shop', SWARM_FILE, 'swarm')], [], null, swarmOf([web], tasks))
    expect(s!.services[0]!.instances.map((i) => [i.name, i.state, i.status])).toEqual([
      ['web.1', 'running', 'started'],
      ['web.3', 'failed', 'No such image: nope:latest'],
    ])
  })

  it('calls a deployed swarm stack with nothing running partial, not stopped, and a removed one down', () => {
    const web = service('shop', 'web', { Mode: { Replicated: { Replicas: 0 } } })
    const deployed = buildStacks([dir('shop', SWARM_FILE, 'swarm')], [], null, swarmOf([web], []))[0]!
    expect(deployed).toMatchObject({ status: 'partial', running: 0, deployedAs: 'swarm' })
    expect(deployed.services[0]).toMatchObject({ replicas: 0, instances: [] })
    const removed = buildStacks([dir('shop', SWARM_FILE, 'swarm')], [], null, empty)[0]!
    expect(removed).toMatchObject({ status: 'down', deployedAs: null })
    expect(removed.services[0]).toMatchObject({ name: 'web', image: 'nginx:alpine', replicas: null, update: null, instances: [] }) // from the file
  })

  it('has no replica count for a global service', () => {
    const agent = service('shop', 'agent', { Mode: { Global: {} } })
    const [s] = buildStacks([dir('shop', 'services:\n  agent:\n    image: x\n', 'swarm')], [], null, swarmOf([agent], [{ ...task(agent, 0, 'running'), Slot: undefined }]))
    expect(s!.services[0]).toMatchObject({ replicas: null })
    expect(s!.services[0]!.instances[0]!.name).toBe('agent.nas') // one per node instead of numbered slots
  })

  it('guesses the mode without a marker and says where the guess comes from', () => {
    const guess = (compose: string, swarm = empty, containers: Container[] = []) => {
      const s = buildStacks([dir('shop', compose)], containers, null, swarm)[0]!
      return [s.mode, s.modeSource]
    }
    const web = service('shop', 'web')
    const composeContainer: Container = { Id: 'c', Names: ['/shop-web-1'], Image: 'nginx', ImageID: 'sha256:img', State: 'exited', Status: 'Exited (0)', Labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'web' }, Ports: [] }
    expect(guess('services:\n  web:\n    image: x\n    restart: always\n', swarmOf([web], []))).toEqual(['swarm', 'running'])
    expect(guess(SWARM_FILE.replace('replicas: 2', 'mode: global'), empty, [composeContainer])).toEqual(['compose', 'running'])
    expect(guess('services:\n  web:\n    image: x\n    deploy:\n      placement:\n        constraints: []\n')).toEqual(['swarm', 'keys'])
    expect(guess('services:\n  web:\n    image: x\n    restart: always\n')).toEqual(['compose', 'keys'])
    expect(guess(SWARM_FILE)).toEqual(['compose', 'default'])
  })

  it('warns, naming the keys, when the file does not fit the chosen mode', () => {
    const file = 'services:\n  web:\n    image: x\n    restart: always\n    build: .\n    deploy:\n      placement:\n        constraints: []\n'
    const asSwarm = buildStacks([dir('shop', file, 'swarm')], [], null, empty)[0]!
    expect(asSwarm.warnings).toEqual(['This stack is set to swarm, but its file uses keys that only Compose understands: services.web.build, services.web.restart. Swarm ignores them.'])
    const asCompose = buildStacks([dir('shop', file, 'compose')], [], null, empty)[0]!
    expect(asCompose.warnings).toEqual(['This stack is set to compose, but its file uses keys meant for swarm: services.web.deploy.placement. Compose ignores or rejects them.'])
    expect(buildStacks([dir('shop', SWARM_FILE, 'swarm')], [], null, empty)[0]!.warnings).toEqual([])
  })

  it('says so when Docker runs a stack the other way than it is set', () => {
    const [s] = buildStacks([dir('shop', SWARM_FILE, 'compose')], [], null, swarmOf([service('shop', 'web')], []))
    expect(s).toMatchObject({ mode: 'compose', modeSource: 'marker', deployedAs: 'swarm' })
    expect(s!.warnings.join(' ')).toContain('Docker is running it as a swarm stack')
  })

  it('treats a host that is not a manager as compose-only, and explains a swarm marker there', () => {
    const [s] = buildStacks([dir('shop', SWARM_FILE, 'swarm')], [], null, null)
    expect(s).toMatchObject({ mode: 'compose', modeSource: 'host' })
    expect(s!.warnings).toEqual(['This stack is marked as a swarm stack, but this host is not a swarm manager, so it is deployed with Compose here.'])
    // and without a marker there is nothing to say, even with swarm keys in the file
    expect(buildStacks([dir('shop', SWARM_FILE.replace('replicas: 2', 'mode: global'))], [], null, null)[0]!.warnings).toEqual([])
  })

  it('lists a swarm stack without a folder as external', () => {
    const web = service('elsewhere', 'web')
    const stacks = buildStacks([dir('shop', SWARM_FILE, 'swarm')], [], null, swarmOf([web], [task(web, 1, 'running', { container: 'c9' })]))
    expect(stacks.map((s) => [s.name, s.managed, s.mode, s.modeSource])).toEqual([
      ['shop', true, 'swarm', 'marker'],
      ['elsewhere', false, 'swarm', 'running'],
    ])
    expect(stacks[1]).toMatchObject({ status: 'running', composeFile: null, dir: null })
  })

  it('recognises its own swarm stack by the container it runs in', () => {
    const web = service('dockgui', 'app')
    const own: Container = { Id: 'me-full', Names: ['/dockgui_app.1.x'], Image: 'dockgui', ImageID: 'sha256:img', State: 'running', Status: 'Up', Labels: { 'com.docker.stack.namespace': 'dockgui' }, Ports: null }
    const stacks = buildStacks([], [own], { id: 'me', stacksDir: '/opt/stacks', hostStacksDir: '/opt/stacks' }, swarmOf([web], [task(web, 1, 'running', { container: 'me-full' })]))
    expect(stacks[0]).toMatchObject({ name: 'dockgui', self: true })
  })
})

describe('Docker API time limit', () => {
  // A stand-in daemon that behaves like one stuck on a container: it accepts every connection,
  // and for some paths never answers, or never finishes its answer.
  const socket = path.join(os.tmpdir(), `dockgui-fake-${process.pid}.sock`)
  let hang = true
  const server = http.createServer((req, res) => {
    const url = req.url ?? ''
    if (url.startsWith('/events')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.flushHeaders()
      setTimeout(() => res.write('{"status":"start"}\n'), 400)
    } else if (url.startsWith('/services')) res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"message":"This node is not a swarm manager."}')
    else if (url.startsWith('/containers/json')) {
      if (!hang) res.writeHead(200, { 'Content-Type': 'application/json' }).end('[]')
    } else if (url.startsWith('/containers/half')) res.writeHead(200, { 'Content-Type': 'application/json' }).write('{"Id":')
    else if (url.startsWith('/system/df')) setTimeout(() => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"Volumes":[]}'), 400) // slow, as measuring volumes is
    // every other path: say nothing, like an inspect of a container the daemon is stuck on
  })
  beforeAll(async () => {
    await fs.rm(socket, { force: true })
    await new Promise<void>((resolve) => server.listen(socket, resolve))
  })
  afterAll(() => {
    server.closeAllConnections()
    server.close()
  })

  it('gives up on a read the daemon never answers, instead of waiting forever', async () => {
    const docker = createDocker(socket, 200)
    const started = Date.now()
    await expect(docker.inspect('stuck')).rejects.toThrow('Docker did not answer GET /containers/stuck/json within 0.2 s')
    await expect(docker.containers()).rejects.toThrow(/did not answer GET \/containers\/json/)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('gives up on an answer that starts and never ends', async () => {
    await expect(createDocker(socket, 200).inspect('half')).rejects.toThrow(/did not answer GET \/containers\/half\/json/)
  })

  it('gives up on logs of a container whose inspect hangs', async () => {
    const lines = createDocker(socket, 200).logs('stuck', { tail: 10 })
    await expect(lines.next()).rejects.toThrow(/did not answer/)
  })

  it('waits six times as long for sizes, which Docker measures by walking through the volumes', async () => {
    expect(await createDocker(socket, 200).usage('volume')).toEqual({ Volumes: [] }) // answered after 400 ms, twice the limit of other reads
    await expect(createDocker(socket, 50).usage('volume')).rejects.toThrow('Docker did not answer GET /system/df within 0.3 s')
  })

  it('leaves a stream open for longer than the limit once it has started', async () => {
    const stop = new AbortController()
    let events = 0
    const done = createDocker(socket, 200).events(() => events++, stop.signal).catch(() => {})
    await sleep(700)
    expect(events).toBe(1) // arrived after 400 ms, twice the limit
    stop.abort()
    await done
  })

  it('keeps listing stacks from disk when Docker stops answering, and says so', async () => {
    const stacksDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dockgui-stacks-'))
    await fs.mkdir(path.join(stacksDir, 'blog'))
    await fs.writeFile(path.join(stacksDir, 'blog', 'compose.yaml'), 'services:\n  web:\n    image: nginx\n')
    const saved = { ...process.env }
    delete process.env.DOCKER_CONTEXT
    process.env.DOCKER_HOST = `unix://${socket}` // the engine reads from whatever socket the CLI points at
    hang = true
    try {
      const started = Date.now()
      const engine = await createEngine({ stacksDir, dockerTimeoutMs: 200 })
      try {
        expect((await engine.stacks()).map((s) => [s.name, s.status])).toEqual([['blog', 'down']])
        expect((await engine.host()).problem).toMatch(/Docker is not answering.*did not answer GET \/containers\/json/)
        expect(Date.now() - started).toBeLessThan(5000) // three bounded waits, not a hang

        hang = false // the daemon recovers
        expect(await engine.host()).toEqual({ manager: false, problem: null })
      } finally {
        engine.close()
      }
    } finally {
      process.env = saved
      await fs.rm(stacksDir, { recursive: true, force: true })
    }
  })
})
