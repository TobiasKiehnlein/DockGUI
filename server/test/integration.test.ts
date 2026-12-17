// Deploys a tiny real stack on local Docker Desktop and drives it through the engine and over HTTP.
// The Docker context is pinned to desktop-linux in vitest.config.ts and checked in test/setup.ts.
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createTRPCClient, httpBatchLink, TRPCClientError } from '@trpc/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import type { AppRouter } from '../src/api.ts'
import { editSettings, loadConfig, parseSettings, settingsPath, writeSettingsText } from '../src/config.ts'
import { createEngine, EngineError, type Engine } from '../src/engine/index.ts'
import { createApp } from '../src/http.ts'
import { followSettings } from '../src/settings.ts'
import type { Command, LogLine } from '../src/schema.ts'

const run = promisify(execFile)
const docker = (...args: string[]) => run('docker', args).then((r) => r.stdout.trim())

const id = Math.random().toString(36).slice(2, 8)
const root = path.resolve(import.meta.dirname, '../../.dev', `test-${id}`) // scratch, inside the repo, gitignored
const stacksDir = path.join(root, 'stacks')
const name = `dgt-${id}`
const external = `dgx-${id}`
const SECRET = 'hunter2-do-not-leak'

const TICKER = `services:
  ticker:
    image: busybox:stable
    command: sh -c 'i=0; while true; do i=$$((i+1)); echo "tick $$i"; sleep 1; done'
    stop_grace_period: 1s
    environment:
      SECRET_VALUE: \${SECRET_VALUE}
`
const ENV = `SECRET_VALUE=${SECRET}\n`

let engine: Engine

async function waitFor<T>(what: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 90_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await what()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await sleep(200)
  }
}
const stack = async (n = name) => (await engine.stacks()).find((s) => s.name === n)
const commands = (n: string | null = name) => engine.activity.list().filter((c) => c.stack === n)
const text = (c: Command) => c.argv.join(' ')
/** Wait for the next command matching `part` that started after `after` to finish. */
const finished = (part: string, after = 0, n = name) =>
  waitFor(() => commands(n).find((c) => c.id > after && text(c).includes(part) && c.endedAt !== null))
const lastId = () => engine.activity.list().at(-1)?.id ?? 0

beforeAll(async () => {
  expect(process.env.DOCKER_CONTEXT).toBe('desktop-linux')
  engine = await createEngine({ stacksDir })
})

afterAll(async () => {
  engine?.close()
  // Best effort, in case a test failed half way.
  await docker('compose', '-p', name, 'down', '--timeout', '1').catch(() => {})
  await docker('compose', '-p', external, 'down', '--timeout', '1').catch(() => {})
  await fs.rm(root, { recursive: true, force: true })
})

describe('engine on Docker Desktop', () => {
  it('reads from the same local daemon the CLI writes to', async () => {
    const first = engine.activity.list()[0]!
    expect(text(first)).toBe('docker context inspect --format {{.Endpoints.docker.Host}}')
    expect(first.output.trim()).toMatch(/^unix:\/\/.*docker\.sock$/)
    expect(await docker('info', '--format', '{{.OperatingSystem}}')).toBe('Docker Desktop')
  })

  it('refuses to start against a remote daemon', async () => {
    const saved = { ...process.env }
    try {
      delete process.env.DOCKER_CONTEXT
      process.env.DOCKER_HOST = 'ssh://nobody@remote.invalid'
      await expect(createEngine({ stacksDir })).rejects.toThrow(/points at ssh:\/\/nobody@remote\.invalid.*Refusing/)
    } finally {
      process.env = saved
    }
  })

  it('creates a stack as a folder with a starter compose file', async () => {
    await engine.create(name, 'compose') // said out loud, so this suite also passes on a swarm manager
    expect(await fs.readdir(path.join(stacksDir, name))).toContain('compose.yaml')
    expect(await stack()).toMatchObject({ managed: true, status: 'down', dir: path.join(stacksDir, name), composeFile: 'compose.yaml' })
    expect((await stack())!.services.map((s) => s.name)).toEqual(['app'])
    await expect(engine.create(name)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(engine.create('../escape')).rejects.toThrow()
    await expect(engine.files('nope')).rejects.toBeInstanceOf(EngineError)
  })

  it('saves files exactly as given, and validates with docker compose config', async () => {
    const broken = await engine.save(name, { compose: 'services:\n  web:\n   image: x\n  bad: : y\n', env: '' }, 'tester')
    expect(broken.validation).toMatchObject({ ok: false, line: 4 })
    expect(await fs.readFile(path.join(stacksDir, name, 'compose.yaml'), 'utf8')).toContain('bad: : y') // saved anyway

    const saved = await engine.save(name, { compose: TICKER, env: ENV }, 'tester')
    expect(saved.validation).toEqual({ ok: true, message: '' })
    expect(saved.files.version).not.toBe(broken.files.version)
    expect(await fs.readFile(path.join(stacksDir, name, 'compose.yaml'), 'utf8')).toBe(TICKER)
    expect(await fs.readFile(path.join(stacksDir, name, '.env'), 'utf8')).toBe(ENV)
    expect(await engine.files(name)).toMatchObject({ compose: TICKER, env: ENV, composeFile: 'compose.yaml' })

    // Saving the same content again does not touch the files.
    expect((await engine.save(name, { compose: TICKER, env: ENV }, 'tester')).files.version).toBe(saved.files.version)
  })

  it('does not deploy a file that fails validation', async () => {
    const before = lastId()
    const result = await engine.deploy(name, { compose: 'services:\n  web:\n    ports: nope\n', env: ENV }, 'tester')
    expect(result.validation.ok).toBe(false)
    expect(result.validation.message).toContain('services.web.ports')
    await sleep(300)
    expect(commands().filter((c) => c.id > before).map(text)).toEqual(['docker compose config --quiet'])
  })

  it('notices edits made outside DockGUI', async () => {
    const stop = new AbortController()
    const seen: (string | null | undefined)[] = []
    void (async () => {
      for await (const { stacks } of engine.watch(stop.signal)) seen.push(stacks.find((s) => s.name === name)?.version)
    })()
    await waitFor(() => seen.length >= 1)
    await fs.writeFile(path.join(stacksDir, name, 'compose.yaml'), TICKER + '# edited in vim\n')
    await waitFor(() => new Set(seen).size >= 2, 10_000)
    stop.abort()
    expect((await engine.files(name)).compose).toContain('# edited in vim')
    expect((await engine.files(name)).version).toBe(seen.at(-1))
  })

  it('deploys with docker compose up, in the stack folder', async () => {
    const before = lastId()
    const result = await engine.deploy(name, { compose: TICKER, env: ENV }, 'tester')
    expect(result.validation.ok).toBe(true)
    const up = await finished('up -d --remove-orphans', before)
    expect(up).toMatchObject({ exitCode: 0, cwd: path.join(stacksDir, name), user: 'tester', argv: ['docker', 'compose', 'up', '-d', '--remove-orphans'] })
    const s = await waitFor(async () => ((await stack())?.status === 'running' ? stack() : null))
    expect(s.running).toBe(1)
    expect(s.services[0]).toMatchObject({ name: 'ticker', image: 'busybox:stable' })
    expect(s.services[0]!.instances[0]).toMatchObject({ state: 'running', name: `${name}-ticker-1` })
  }, 180_000)

  it('shows .env variable names in the activity, never values', async () => {
    const mine = commands()
    expect(mine.length).toBeGreaterThan(0)
    expect(mine.at(-1)!.envNames).toEqual(['SECRET_VALUE'])
    expect(JSON.stringify(engine.activity.list())).not.toContain(SECRET)
  })

  let newest = ''
  it('returns log history in time order, and older lines on request', async () => {
    const { lines } = await waitFor(async () => {
      const h = await engine.logHistory(name, { limit: 1000 })
      return h.lines.length >= 4 ? h : null
    })
    expect(lines.every((l) => l.service === 'ticker' && l.instance === `${name}-ticker-1` && !l.err)).toBe(true)
    expect(lines.every((l) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{9}Z$/.test(l.ts))).toBe(true) // fixed width, so string order is time order
    expect(lines.map((l) => l.text).slice(0, 3)).toEqual(['tick 1', 'tick 2', 'tick 3'])
    expect([...lines].sort((a, b) => (a.ts < b.ts ? -1 : 1))).toEqual(lines)

    const cut = lines[3]!.ts
    const older = await engine.logHistory(name, { before: cut, loaded: lines.length - 3, limit: 2 })
    expect(older.lines.map((l) => l.text)).toEqual(['tick 2', 'tick 3'])
    expect(older.more).toBe(true)
    const oldest = await engine.logHistory(name, { before: lines[0]!.ts, loaded: lines.length, limit: 1000 })
    expect(oldest).toEqual({ lines: [], more: false })
    newest = lines.at(-1)!.ts
  })

  it('follows new log lines from where the history ended, without repeats', async () => {
    const stop = new AbortController()
    const got: LogLine[] = []
    void (async () => {
      for await (const batch of engine.followLogs(name, newest, stop.signal)) got.push(...batch)
    })()
    await waitFor(() => got.length >= 3, 15_000)
    stop.abort()
    expect(got.every((l) => l.ts > newest)).toBe(true)
    const numbers = got.map((l) => Number(l.text.replace('tick ', '')))
    expect(numbers).toEqual(numbers.map((_, i) => numbers[0]! + i)) // consecutive: nothing lost, nothing doubled
    const history = await engine.logHistory(name, { limit: 1000 })
    const last = history.lines.findIndex((l) => l.ts === newest)
    expect(history.lines[last + 1]!.text).toBe(got[0]!.text) // picks up at the very next line
  })

  it('opens an interactive shell in a container', async () => {
    const container = (await stack())!.services[0]!.instances[0]!.id
    const { stream, resize } = await engine.exec(container, { cols: 80, rows: 24 })
    let output = ''
    stream.on('data', (d: Buffer) => (output += d.toString()))
    stream.write('echo "got-$((6*7))"; stty size\n')
    await waitFor(() => /got-42\r?\n24 80/.test(output), 10_000)
    await resize(100, 30)
    stream.write('stty size\n')
    await waitFor(() => output.includes('30 100'), 10_000)
    const closed = new Promise((resolve) => stream.on('close', resolve))
    stream.write('exit\n')
    await closed
    await expect(engine.exec('0'.repeat(64), { cols: 80, rows: 24 })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('pages back through a burst of lines written in the same instant', async () => {
    // Regression: Docker applies `tail` before `until`, so asking for "1000 lines until T" loses lines.
    const container = (await stack())!.services[0]!.instances[0]!.id
    const { stream } = await engine.exec(container, { cols: 80, rows: 24 })
    stream.on('data', () => {})
    stream.write("seq 1 300 | sed 's/^/burst /' > /proc/1/fd/1; exit\n")
    await new Promise((resolve) => stream.on('close', resolve))

    const collected: LogLine[] = []
    let page = await engine.logHistory(name, { limit: 70 })
    for (let i = 0; i < 20; i++) {
      collected.unshift(...page.lines)
      if (!page.more || !page.lines.length) break
      page = await engine.logHistory(name, { before: collected[0]!.ts, loaded: collected.length, limit: 70 })
    }
    const burst = collected.filter((l) => l.text.startsWith('burst ')).map((l) => Number(l.text.slice(6)))
    expect(burst).toEqual(Array.from({ length: 300 }, (_, i) => i + 1)) // all of them, once, in order
    expect(collected[0]!.text).toBe('tick 1') // and everything before the burst
    expect(collected.map((l) => l.ts)).toEqual(collected.map((l) => l.ts).sort())
  })

  it('runs one command at a time per stack', async () => {
    const before = lastId()
    await engine.act(name, 'restart', 'first')
    await engine.act(name, 'stop', 'second')
    const restart = await finished('compose restart', before)
    const stop = await finished('compose stop', before)
    expect(restart).toMatchObject({ exitCode: 0, user: 'first' })
    expect(stop).toMatchObject({ exitCode: 0, user: 'second' })
    expect(stop.startedAt).toBeGreaterThanOrEqual(restart.endedAt!)
    const s = await waitFor(async () => ((await stack())?.status === 'stopped' ? stack() : null))
    expect(s.services[0]!.instances[0]!.state).toBe('exited')
  }, 60_000)

  it('lists a compose project without a folder as external: status, logs, start and stop only', async () => {
    const dir = path.join(root, 'elsewhere')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'compose.yaml'), 'services:\n  idle:\n    image: busybox:stable\n    command: sh -c "echo external-hello; sleep 3600"\n    stop_grace_period: 1s\n')
    await docker('compose', '-p', external, '-f', path.join(dir, 'compose.yaml'), 'up', '-d')

    const s = await waitFor(async () => ((await stack(external))?.status === 'running' ? stack(external) : null))
    expect(s).toMatchObject({ managed: false, self: false, composeFile: null, version: null, dir })
    expect((await engine.stacks()).map((x) => x.name).indexOf(external)).toBeGreaterThan((await engine.stacks()).map((x) => x.name).indexOf(name))
    expect((await engine.logHistory(external, { limit: 10 })).lines.map((l) => l.text)).toEqual(['external-hello'])

    await expect(engine.files(external)).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(engine.save(external, { compose: 'x', env: '' }, 't')).rejects.toThrow()
    await expect(engine.act(external, 'deploy', 't')).rejects.toThrow(/not available/)
    await expect(engine.remove(external, external, 't')).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    let before = lastId()
    await engine.act(external, 'stop', 'tester')
    expect(await finished('stop', before, external)).toMatchObject({ exitCode: 0, cwd: '/', argv: ['docker', 'compose', '-p', external, 'stop'] })
    await waitFor(async () => (await stack(external))?.status === 'stopped')
    before = lastId()
    await engine.act(external, 'start', 'tester')
    expect((await finished('start', before, external)).exitCode).toBe(0)
    await waitFor(async () => (await stack(external))?.status === 'running')
  }, 120_000)

  it('updates with pull, then up', async () => {
    const before = lastId()
    await engine.act(name, 'update', 'tester')
    expect((await finished('compose pull', before)).exitCode).toBe(0)
    expect((await finished('up -d --remove-orphans', before)).exitCode).toBe(0)
    await waitFor(async () => (await stack())?.status === 'running')
  }, 180_000)
})

describe('over HTTP', () => {
  let server: Awaited<ReturnType<typeof createApp>>
  let live: ReturnType<typeof followSettings>
  let base: string
  let port: number
  let cookie = ''
  const dataDir = path.join(root, 'data')
  const PASSWORD = 'integration-test-password'

  const client = (cookieHeader = cookie) =>
    createTRPCClient<AppRouter>({ links: [httpBatchLink({ url: `${base}/trpc`, headers: { cookie: cookieHeader } })] })
  const sessionFrom = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith('dockgui_session='))?.split(';')[0] ?? ''
  const code = (e: unknown) => (e instanceof TRPCClientError ? e.data?.code : e)

  beforeAll(async () => {
    port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, () => {
        const { port } = probe.address() as net.AddressInfo
        probe.close(() => resolve(port))
      })
    })
    base = `http://localhost:${port}`
    const TEMPLATE = await fs.readFile(path.resolve(import.meta.dirname, '../../dockgui.yml'), 'utf8')
    const settings = { stacks_dir: stacksDir, port: String(port), public_url: base, oidc_issuer: 'http://localhost:9980/default', oidc_client_id: 'dockgui', oidc_client_secret: 'test-secret', oidc_group: 'admins', update_check_hours: '0' }
    writeSettingsText(dataDir, editSettings(TEMPLATE, settings))
    const source = { DOCKGUI_DATA_DIR: dataDir, DOCKGUI_VERSION: '1.2.3' }
    const config = loadConfig(source)
    server = await createApp(config, engine, { reload: () => live.reload() })
    live = followSettings({ config, engine, server, source, intervalMs: 200 })
    await new Promise<void>((resolve) => server.listen(port, resolve))
  })
  afterAll(async () => {
    await live?.close()
    server?.closeAllConnections()
    server?.close()
  })

  it('lets nobody in without a session', async () => {
    expect(await client('').auth.state.query()).toEqual({ user: null, oidc: true, local: 'setup', version: null }) // the version is not for strangers
    await expect(client('').stacks.list.query({ host: 'local' })).rejects.toSatisfy((e) => code(e) === 'UNAUTHORIZED')
    await expect(client('dockgui_session=forged.token').stacks.list.query({ host: 'local' })).rejects.toSatisfy((e) => code(e) === 'UNAUTHORIZED')
  })

  it('sets the admin password at first login, then requires it', async () => {
    const login = (password: string) =>
      fetch(`${base}/trpc/auth.login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) })
    expect((await login('short')).status).toBe(400)
    const first = await login(PASSWORD)
    expect(first.status).toBe(200)
    cookie = sessionFrom(first)
    expect(cookie).toMatch(/^dockgui_session=.+\..+/)
    expect(first.headers.getSetCookie()[0]).toMatch(/HttpOnly; SameSite=Lax; Max-Age=2592000/) // 30 days

    const stored = await fs.readFile(path.join(dataDir, 'admin-password-hash'), 'utf8')
    expect(stored).not.toContain('$')
    expect(stored).not.toContain(PASSWORD)
    expect(await client().auth.state.query()).toEqual({ user: { name: 'admin', via: 'local' }, oidc: true, local: 'login', version: '1.2.3' })
    expect((await login('not the password')).status).toBe(401)
    expect((await login(PASSWORD)).status).toBe(200)
  })

  it('serves typed routes that carry a host ID', async () => {
    const stacks = await client().stacks.list.query({ host: 'local' })
    expect(stacks.find((s) => s.name === name)).toMatchObject({ managed: true, status: 'running' })
    expect(stacks.find((s) => s.name === external)).toMatchObject({ managed: false })
    expect((await client().stacks.files.query({ host: 'local', stack: name })).compose).toBe(TICKER)
    // @ts-expect-error only "local" exists
    await expect(client().stacks.list.query({ host: 'elsewhere' })).rejects.toSatisfy((e) => code(e) === 'BAD_REQUEST')
    await expect(client().stacks.files.query({ host: 'local', stack: 'missing' })).rejects.toSatisfy((e) => code(e) === 'NOT_FOUND')
    await expect(client().stacks.delete.mutate({ host: 'local', stack: name, confirm: 'wrong' })).rejects.toSatisfy((e) => code(e) === 'BAD_REQUEST')
  })

  /** Read server-sent events from a tRPC subscription until `enough` says stop. */
  async function events(procedure: string, input: object, enough: (data: any[]) => boolean) {
    const stop = new AbortController()
    const res = await fetch(`${base}/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`, {
      headers: { cookie, accept: 'text/event-stream' },
      signal: stop.signal,
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const data: any[] = []
    let buffer = ''
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      buffer += chunk
      const blocks = buffer.split('\n\n')
      buffer = blocks.pop()!
      for (const block of blocks) {
        const event = /^event: (.*)$/m.exec(block)?.[1]
        const payload = /^data: (.*)$/m.exec(block)?.[1]
        const eventId = /^id: (.*)$/m.exec(block)?.[1]
        if (payload && (!event || event === 'message')) data.push(eventId ? { id: eventId, data: JSON.parse(payload) } : JSON.parse(payload))
      }
      if (enough(data)) break
    }
    stop.abort()
    return data
  }

  it('streams stacks, activity and logs as server-sent events', async () => {
    const [snapshot0] = await events('stacks.watch', { host: 'local' }, (d) => d.length >= 1)
    expect(snapshot0.stacks.map((s: any) => s.name)).toContain(name)
    expect(snapshot0.problem).toBe(null)

    const [snapshot] = await events('activity.watch', { host: 'local' }, (d) => d.length >= 1)
    expect(snapshot.type).toBe('snapshot')
    expect(snapshot.commands.some((c: Command) => text(c) === 'docker compose up -d --remove-orphans' && c.stack === name)).toBe(true)

    const history = await client().logs.history.query({ host: 'local', stack: name, limit: 5 })
    const since = history.lines.at(-1)!.ts
    const [batch] = await events('logs.follow', { host: 'local', stack: name, lastEventId: since }, (d) => d.length >= 1)
    expect(batch.id > since).toBe(true) // the event ID is the newest timestamp, for resuming
    expect(batch.data[0]).toMatchObject({ service: 'ticker' })
    expect(batch.data[0].text).toMatch(/^tick \d+$/)
  }, 30_000)

  it('asks the registries on request and reports through the stack stream', async () => {
    await expect(client('').updates.check.mutate({ host: 'local' })).rejects.toSatisfy((e) => code(e) === 'UNAUTHORIZED')
    const started = Date.now()
    await client().updates.check.mutate({ host: 'local' }) // returns at once; the result comes with the stream
    const seen = await events('stacks.watch', { host: 'local' }, (d) => d.some((s) => s.updates.checkedAt >= started))
    const done = seen.at(-1)
    expect(done.updates).toMatchObject({ checking: false, everyHours: 0 })
    const ticker = done.stacks.find((s: any) => s.name === name).services[0]
    // busybox:stable comes from Docker Hub: current if it could be asked, failed if not, but never "available" by mistake
    expect(ticker.update).toMatchObject({ image: 'busybox:stable' })
    expect(['current', 'failed']).toContain(ticker.update.status)
  }, 60_000)

  it('shares live command output with every listener', async () => {
    const listen = () => events('activity.watch', { host: 'local' }, (d) => d.some((e) => e.type === 'end'))
    const [a, b] = await Promise.all([listen(), listen(), sleep(300).then(() => client().stacks.run.mutate({ host: 'local', stack: name, action: 'restart' }))])
    for (const seen of [a, b]) {
      const started = seen.find((e) => e.type === 'start')
      expect(started.command).toMatchObject({ stack: name, user: 'admin', argv: ['docker', 'compose', 'restart'] })
      expect(seen.filter((e) => e.type === 'output' && e.id === started.command.id).map((e) => e.data).join('')).toContain(`${name}-ticker-1`)
      expect(seen.find((e) => e.type === 'end')).toMatchObject({ id: started.command.id, exitCode: 0 })
    }
  }, 60_000)

  it('serves the exec terminal over a WebSocket, to signed-in same-origin pages only', async () => {
    const container = (await stack())!.services[0]!.instances[0]!.id
    const url = `${base.replace('http', 'ws')}/exec?host=local&container=${container}&cols=90&rows=20`
    const refused = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(url, { headers })
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode!))
        ws.on('open', () => reject(new Error('should not open')))
        ws.on('error', () => {})
      })
    expect(await refused({ origin: base })).toBe(403) // no session
    expect(await refused({ origin: 'http://evil.example', cookie })).toBe(403) // another site
    expect(await refused({ cookie })).toBe(403) // no origin at all

    const ws = new WebSocket(url, { headers: { origin: base, cookie } })
    let output = ''
    ws.on('message', (data) => (output += data.toString()))
    await new Promise((resolve) => ws.on('open', resolve))
    ws.send(Buffer.from('stty size; hostname\n'))
    await waitFor(() => output.includes('20 90') && output.includes(container.slice(0, 12)), 10_000)
    ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }))
    // The resize is applied by Docker a moment later, so ask until it shows.
    await waitFor(() => (ws.send(Buffer.from('stty size\n')), output.includes('40 120')), 10_000)
    const closed = new Promise((resolve) => ws.on('close', resolve))
    ws.send(Buffer.from('exit\n'))
    await closed
  }, 30_000)

  /** Walk the authorization-code flow against the mock provider the way a browser would. */
  async function oidcLogin(username: string, tamper = (callback: URL) => callback) {
    const start = await fetch(`${base}/auth/oidc/login`, { redirect: 'manual' })
    expect(start.status).toBe(302)
    const authorize = new URL(start.headers.get('location')!)
    expect(authorize.origin + authorize.pathname).toBe('http://localhost:9980/default/authorize')
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256')
    expect(authorize.searchParams.get('redirect_uri')).toBe(`${base}/auth/oidc/callback`)
    const remember = start.headers.getSetCookie().find((c) => c.startsWith('dockgui_oidc='))!.split(';')[0]!

    const form = await fetch(authorize, { method: 'POST', body: new URLSearchParams({ username }), redirect: 'manual' })
    expect(form.status).toBe(302)
    const callback = tamper(new URL(form.headers.get('location')!))
    expect(callback.origin + callback.pathname).toBe(`${base}/auth/oidc/callback`)
    return fetch(callback, { headers: { cookie: remember }, redirect: 'manual' })
  }

  it('signs in through OIDC with PKCE when the user is in the required group', async () => {
    const done = await oidcLogin('alice')
    expect(done.headers.get('location')).toBe('/')
    const session = sessionFrom(done)
    expect(await client(session).auth.state.query()).toMatchObject({ user: { name: 'alice', via: 'oidc' } })
    expect((await client(session).stacks.list.query({ host: 'local' })).length).toBeGreaterThan(0)
  })

  it('turns away a user outside the group, and a callback that was tampered with', async () => {
    const denied = await oidcLogin('bob')
    expect(decodeURIComponent(denied.headers.get('location')!)).toBe('/login?error=Your account is not in the "admins" group.')
    expect(sessionFrom(denied)).toBe('')

    const forged = await oidcLogin('alice', (callback) => (callback.searchParams.set('state', 'forged'), callback))
    expect(forged.headers.get('location')).toMatch(/^\/login\?error=/)
    expect(sessionFrom(forged)).toBe('')

    const noCookie = await fetch(`${base}/auth/oidc/callback?code=x&state=y`, { redirect: 'manual' })
    expect(noCookie.headers.get('location')).toMatch(/^\/login\?error=/)
  })

  describe('settings', () => {
    // The page edits dockgui.yml in the data folder and nothing else; DOCKGUI follows the file.
    const text = () => fs.readFile(settingsPath(dataDir), 'utf8')
    const save = (changes: Record<string, string | null>, adminPassword?: string) => client().settings.save.mutate({ changes, adminPassword })
    const everyHours = () => engine.snapshot().updates.everyHours

    it('shows the file as it is written, but none of its secrets', async () => {
      await expect(client('').settings.get.query()).rejects.toSatisfy((e) => code(e) === 'UNAUTHORIZED')
      await expect(client('').settings.save.mutate({ changes: { oidc_group: null } })).rejects.toSatisfy((e) => code(e) === 'UNAUTHORIZED')
      const shown = await client().settings.get.query()
      expect(shown).toMatchObject({ file: settingsPath(dataDir), problem: null, restartNeeded: [], secretsSet: ['oidc_client_secret'] })
      expect(shown.values).toMatchObject({ oidc_group: 'admins', oidc_client_id: 'dockgui', oidc_client_secret: null, mqtt_url: null, hide_local_login: null })
      expect(JSON.stringify(shown)).not.toContain('test-secret')
    })

    it('saves into the file, leaves the rest of it alone, and goes on with the change at once', async () => {
      const before = await text()
      const shown = await save({ update_check_hours: '12', update_hide_stopped: 'true' })
      expect(shown.values).toMatchObject({ update_check_hours: '12', update_hide_stopped: 'true' })
      expect(everyHours()).toBe(12) // no restart, and no wait for the file watch
      const after = await text()
      expect(after).toContain('update_check_hours: 12')
      expect(after.split('\n').filter((line) => line.startsWith('#'))).toEqual(before.split('\n').filter((line) => line.startsWith('#')))
      expect((await fs.stat(settingsPath(dataDir))).mode & 0o777).toBe(0o600)
      await save({ update_check_hours: '0', update_hide_stopped: null })
      expect(everyHours()).toBe(0)
      expect(await text()).toBe(before)
    })

    it('writes nothing when DockGUI could not run with the result', async () => {
      const before = await text()
      await expect(save({ hide_local_login: 'true', oidc_issuer: null })).rejects.toThrow(/nobody could sign in/)
      await expect(save({ oidc_client_id: null })).rejects.toThrow(/oidc_client_id is required/)
      await expect(save({ port: 'eighty' })).rejects.toThrow(/port/)
      await expect(save({ mqtt_install: 'true' })).rejects.toThrow(/need mqtt_url/)
      await expect(save({ prot: '1' })).rejects.toSatisfy((e) => code(e) === 'BAD_REQUEST') // no such setting
      await expect(save({ oidc_group: 'a\nport: 1' })).rejects.toSatisfy((e) => code(e) === 'BAD_REQUEST') // a setting is one line
      expect(await text()).toBe(before)
    })

    it('takes a new admin password and keeps only its hash', async () => {
      await expect(save({}, 'short')).rejects.toSatisfy((e) => code(e) === 'BAD_REQUEST')
      const shown = await save({}, 'a-password-from-the-settings-page')
      expect(shown.secretsSet).toContain('admin_password_hash')
      expect(shown.values.admin_password_hash).toBeNull()
      expect(parseSettings(await text()).admin_password_hash).toMatch(/^scrypt\./)
      expect(await text()).not.toContain('a-password-from-the-settings-page')
      expect(await client('').auth.login.mutate({ password: 'a-password-from-the-settings-page' })).toMatchObject({ name: 'admin' }) // applies without a restart
      await save({ admin_password_hash: null }) // back to the one set at the first login
      expect(await client('').auth.login.mutate({ password: PASSWORD })).toMatchObject({ name: 'admin' })
    })

    it('keeps the port and the stacks folder until the next start, and says so', async () => {
      expect((await save({ port: '6001', stacks_dir: '/srv/elsewhere' })).restartNeeded).toEqual(['stacks_dir', 'port'])
      expect(engine.stacksDir).toBe(stacksDir)
      expect((await client().settings.get.query()).restartNeeded).toEqual(['stacks_dir', 'port']) // still answering on the old port
      expect((await save({ port: String(port), stacks_dir: stacksDir })).restartNeeded).toEqual([])
    })

    it('follows the file when it is edited on disk, and keeps its settings while the file is broken', async () => {
      const before = await text()
      await fs.writeFile(settingsPath(dataDir), editSettings(before, { update_check_hours: '3' }))
      await waitFor(() => everyHours() === 3, 10_000)
      await fs.writeFile(settingsPath(dataDir), 'update_check_hours: [\n')
      await waitFor(async () => (await client().settings.get.query()).problem, 10_000)
      expect((await client().settings.get.query()).problem).toMatch(/dockgui\.yml/)
      await new Promise((resolve) => setTimeout(resolve, 600)) // three looks at the file
      expect(everyHours()).toBe(3)
      await expect(save({ update_check_hours: '5' })).rejects.toSatisfy((e) => code(e) === 'BAD_REQUEST') // not on top of a file that cannot be read
      await fs.writeFile(settingsPath(dataDir), before)
      await waitFor(() => everyHours() === 0, 10_000)
      expect((await client().settings.get.query()).problem).toBeNull()
    })
  })

  it('ends the session on logout', async () => {
    const res = await fetch(`${base}/trpc/auth.logout`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' } })
    expect(res.headers.getSetCookie()[0]).toMatch(/^dockgui_session=; .*Max-Age=0/)
  })

  it('rate-limits the local login', async () => {
    const attempt = (password: string) => client('').auth.login.mutate({ password }).then(() => 'OK', code)
    const results = []
    for (let i = 0; i < 4; i++) results.push(await attempt('wrong'))
    expect(results).toEqual(['UNAUTHORIZED', 'UNAUTHORIZED', 'UNAUTHORIZED', 'UNAUTHORIZED']) // one failure came from the earlier test
    expect(await attempt('wrong')).toBe('TOO_MANY_REQUESTS')
    expect(await attempt(PASSWORD)).toBe('TOO_MANY_REQUESTS') // even the right password has to wait
  })
})

describe('webhooks', () => {
  // A stand-in for the Node-RED flow: it keeps what it is sent, and answers as the test tells it to.
  const calls: { path: string; type: string | undefined; body: any }[] = []
  let answer = { status: 200, text: '', afterMs: 0 }
  let flow: http.Server
  let url: string
  const hooks = (urls: Record<string, string>, timeoutMs = 5000) => engine.configure({ updateCheckHours: 0, hideStoppedUpdates: false, hooks: { urls, timeoutMs } })
  const since = (id: number) => commands().filter((c) => c.id > id)

  beforeAll(async () => {
    flow = http.createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      calls.push({ path: req.url!, type: req.headers['content-type'], body: JSON.parse(body) })
      await sleep(answer.afterMs)
      res.writeHead(answer.status).end(answer.text)
    })
    await new Promise<void>((resolve) => flow.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(flow.address() as net.AddressInfo).port}`
  })
  afterAll(async () => {
    flow?.closeAllConnections()
    flow?.close()
    await hooks({})
  })

  it('asks before and tells after, says which stack and what it mounts, and waits for the answer', async () => {
    await hooks({ pre_stop: `${url}/pre`, post_stop: `${url}/post` })
    answer = { status: 200, text: 'snapshot taken', afterMs: 600 }
    const before = lastId()
    await engine.act(name, 'stop', 'tester')
    await finished('/post', before)
    const [pre, stop, post] = since(before)
    expect(pre).toMatchObject({ exitCode: 0, user: 'tester', output: 'HTTP 200\nsnapshot taken\n' })
    expect(pre!.argv).toEqual(['curl', '-fsS', '-m', '5', '-H', 'Content-Type: application/json', '-d', JSON.stringify(calls[0]!.body), `${url}/pre`]) // shown as the curl that does the same
    expect(stop).toMatchObject({ exitCode: 0, argv: ['docker', 'compose', 'stop'] })
    expect(stop!.startedAt - pre!.startedAt).toBeGreaterThanOrEqual(600) // the stack was left alone until the answer came
    expect(post!.startedAt).toBeGreaterThanOrEqual(stop!.endedAt!)

    expect(calls.map((c) => c.path)).toEqual(['/pre', '/post'])
    expect(calls[0]).toMatchObject({ type: 'application/json' })
    expect(calls[0]!.body).toMatchObject({
      event: 'pre_stop', action: 'stop', phase: 'pre', stack: name, dir: path.join(stacksDir, name), mode: 'compose', status: 'running', by: 'tester',
      services: [{ name: 'ticker', image: 'busybox:stable' }], volumes: [], binds: [],
    })
    expect(calls[0]!.body.host).toBeTruthy()
    expect(calls[0]!.body).not.toHaveProperty('ok')
    expect(calls[1]!.body).toMatchObject({ event: 'post_stop', phase: 'post', stack: name, ok: true, exit_code: 0 })
    expect(JSON.stringify(calls)).not.toContain(SECRET) // nothing from .env
    await waitFor(async () => (await stack())?.status === 'stopped')
  }, 60_000)

  it('leaves the stack alone when the hook before says no, does not answer in time, or cannot be reached', async () => {
    calls.length = 0
    await hooks({ pre_deploy: `${url}/pre`, post_deploy: `${url}/post` })
    answer = { status: 500, text: 'no snapshot today', afterMs: 0 }
    let before = lastId()
    await engine.act(name, 'deploy', 'tester')
    expect(await finished('/pre', before)).toMatchObject({ exitCode: 22, output: 'HTTP 500\nno snapshot today\n' })

    await hooks({ pre_deploy: `${url}/pre`, post_deploy: `${url}/post` }, 300)
    answer = { status: 200, text: '', afterMs: 1500 }
    before = lastId()
    await engine.act(name, 'deploy', 'tester')
    expect(await finished('/pre', before)).toMatchObject({ exitCode: 28, output: 'No answer within 0.3 seconds\n' })

    await hooks({ pre_deploy: 'http://127.0.0.1:9/pre' }) // nothing listens there
    before = lastId()
    await engine.act(name, 'deploy', 'tester')
    expect((await finished(':9/pre', before)).exitCode).toBe(7)

    await sleep(1500)
    expect(commands().filter((c) => c.argv[0] === 'docker' && c.id > before - 2)).toEqual([]) // no deploy
    expect(calls.map((c) => c.path)).toEqual(['/pre', '/pre']) // and nothing told afterwards
    expect((await stack())?.status).toBe('stopped')
  }, 60_000)

  it('goes on after a yes, and calls nothing for an action that has no hook set', async () => {
    calls.length = 0
    await hooks({ pre_deploy: `${url}/pre`, post_deploy: `${url}/post` })
    answer = { status: 204, text: '', afterMs: 0 }
    let before = lastId()
    await engine.act(name, 'deploy', 'tester')
    await finished('/post', before)
    expect(since(before).map((c) => c.argv.slice(0, 3).join(' '))).toEqual(['curl -fsS -m', 'docker compose up', 'curl -fsS -m'])
    expect(calls.map((c) => [c.body.event, c.body.status, c.body.ok])).toEqual([['pre_deploy', 'stopped', undefined], ['post_deploy', 'stopped', true]])
    await waitFor(async () => (await stack())?.status === 'running')

    before = lastId()
    await engine.act(name, 'restart', 'tester')
    await finished('compose restart', before)
    await engine.act(name, 'stop', 'tester')
    await finished('compose stop', before)
    await engine.act(name, 'start', 'tester')
    await finished('compose start', before)
    expect(since(before).map((c) => c.argv[0])).toEqual(['docker', 'docker', 'docker'])
    expect(calls).toHaveLength(2)
    await waitFor(async () => (await stack())?.status === 'running')
  }, 90_000)
})

describe('deleting', () => {
  it('asks for the name, takes the stack down, removes the folder and keeps volumes', async () => {
    await expect(engine.remove(name, 'something else', 'tester')).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(await stack()).toBeDefined()

    const before = lastId()
    await engine.remove(name, name, 'tester')
    const down = await finished('compose down', before)
    expect(down).toMatchObject({ exitCode: 0, argv: ['docker', 'compose', 'down'] })
    const rm = await finished('rm -r', before)
    expect(rm).toMatchObject({ exitCode: 0, argv: ['rm', '-r', path.join(stacksDir, name)], cwd: stacksDir })
    expect(rm.startedAt).toBeGreaterThanOrEqual(down.endedAt!)

    await waitFor(async () => !(await stack()))
    await expect(fs.stat(path.join(stacksDir, name))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await docker('ps', '-aq', '--filter', `label=com.docker.compose.project=${name}`)).toBe('')
  }, 60_000)

  it('deletes a stack that was never deployed without calling docker', async () => {
    const draft = `dgd-${id}`
    await engine.create(draft)
    await engine.save(draft, { compose: 'not: [valid', env: '' }, 'tester') // a broken file must not block deleting
    const before = lastId()
    await engine.remove(draft, draft, 'tester')
    await finished('rm -r', before, draft)
    expect(commands(draft).filter((c) => c.id > before).map((c) => c.argv[0])).toEqual(['rm'])
    await waitFor(async () => !(await stack(draft)))
  })
})
