import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { envNames, parseValidation, steps } from '../src/engine/commands.ts'
import { demuxer, toUnix } from '../src/engine/docker.ts'
import { create, dirOf, scan, writeMarker } from '../src/engine/files.ts'
import { HOOK_EVENTS, hookBody } from '../src/engine/hooks.ts'
import { buildStacks, declared, mapToHost, type Container, type StackDir } from '../src/engine/model.ts'
import { createRunner } from '../src/engine/runner.ts'
import { buildConfig } from '../src/config.ts'
import { stackName, type Stack } from '../src/schema.ts'

describe('.env parsing', () => {
  it('returns names for every compose-style line and never needs the values', () => {
    const text = ['# comment', 'PLAIN=1', 'export EXPORTED=two', 'QUOTED="a b # not a comment"', "SINGLE='x'", 'EMPTY=', '', 'SPACED = y # trailing'].join('\n')
    expect(envNames(text)).toEqual(['EMPTY', 'EXPORTED', 'PLAIN', 'QUOTED', 'SINGLE', 'SPACED'])
    expect(envNames('')).toEqual([])
  })
})

describe('command building', () => {
  const managed = { name: 'paperless', dir: '/opt/stacks/paperless', managed: true, mode: 'compose' as const }
  const external = { name: 'uptime-kuma', dir: '/srv/kuma', managed: false, mode: 'compose' as const }
  const argv = (action: Parameters<typeof steps>[0], t = managed) => steps(action, t).map((s) => s.argv.join(' '))

  it('maps each button to the documented compose commands, run in the stack folder', () => {
    expect(argv('deploy')).toEqual(['docker compose up -d --remove-orphans'])
    expect(argv('stop')).toEqual(['docker compose stop'])
    expect(argv('restart')).toEqual(['docker compose restart'])
    expect(argv('update')).toEqual(['docker compose pull', 'docker compose up -d --remove-orphans'])
    expect(argv('delete')).toEqual(['docker compose down'])
    expect(argv('validate')).toEqual(['docker compose config --quiet'])
    expect(steps('update', managed).every((s) => s.cwd === managed.dir)).toBe(true)
  })

  it('never removes volumes', () => {
    expect(argv('delete').join(' ')).not.toMatch(/-v|--volumes/)
  })

  it('addresses an external stack by project name and offers only start, stop and restart', () => {
    expect(steps('stop', external)).toEqual([{ argv: ['docker', 'compose', '-p', 'uptime-kuma', 'stop'], cwd: '/' }])
    expect(argv('start', external)).toEqual(['docker compose -p uptime-kuma start'])
    for (const a of ['deploy', 'update', 'delete', 'validate'] as const) expect(() => steps(a, external)).toThrow()
  })

  describe("DockGUI's own stack", () => {
    const self = { id: '0123456789abcdef'.repeat(4), image: 'ghcr.io/example/dockgui:latest' }
    const own = { ...managed, name: 'dockgui', dir: '/opt/stacks/dockgui', self }

    it('updates from a helper container, because `up` would stop the container the command runs in', () => {
      expect(argv('update', own)).toEqual([
        'docker compose pull',
        'docker run --rm --detach --name dockgui-self-update --volumes-from 0123456789ab --env DOCKER_HOST --workdir /opt/stacks/dockgui --entrypoint docker ghcr.io/example/dockgui:latest compose up -d --remove-orphans',
      ])
    })

    it('offers nothing else, and no update without its compose file or as a swarm stack', () => {
      for (const a of ['deploy', 'start', 'stop', 'restart', 'delete'] as const) expect(() => steps(a, own)).toThrow(/its own stack/)
      expect(() => steps('update', { ...own, managed: false })).toThrow(/its own stack/)
      expect(() => steps('update', { ...own, mode: 'swarm' })).toThrow(/its own stack/)
    })
  })
})

describe('validation output', () => {
  it('finds the line of a YAML syntax error', () => {
    expect(parseValidation(1, 'yaml: line 4, column 8: mapping values are not allowed in this context\n')).toEqual({
      ok: false,
      message: 'yaml: line 4, column 8: mapping values are not allowed in this context',
      line: 4,
    })
  })
  it('drops the file path and unwraps warnings', () => {
    const out =
      'time="2026-11-13T15:18:47+01:00" level=warning msg="The \\"DBIMG\\" variable is not set. Defaulting to a blank string."\n' +
      'validating /opt/stacks/x/compose.yaml: services.web.ports must be a array\n'
    expect(parseValidation(1, out)).toEqual({
      ok: false,
      message: 'warning: The "DBIMG" variable is not set. Defaulting to a blank string.\nservices.web.ports must be a array',
    })
  })
  it('passes a clean file', () => {
    expect(parseValidation(0, '')).toEqual({ ok: true, message: '' })
  })
})

describe('stack names', () => {
  it('accepts what compose accepts as a project name', () => {
    for (const ok of ['a', 'paperless', 'home-assistant', 'my_stack2', '2fa']) expect(stackName.safeParse(ok).success).toBe(true)
    for (const bad of ['', 'Upper', '-lead', '_lead', 'a b', 'a/b', '..', '.', 'ü', 'a.b']) expect(stackName.safeParse(bad).success).toBe(false)
  })
  it('cannot be used to leave the stacks folder', () => {
    expect(dirOf('/opt/stacks', 'ok')).toBe('/opt/stacks/ok')
    for (const bad of ['..', '../etc', 'a/../../b', '/etc']) expect(() => dirOf('/opt/stacks', bad)).toThrow()
  })
})

describe('the marker file', () => {
  it('holds the mode and auto-update side by side, and is gone when it has nothing left to say', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dockgui-marker-'))
    const file = () => fs.readFile(path.join(root, 'a', '.dockgui.yaml'), 'utf8').catch(() => null)
    const read = async () => (await scan(root))[0]
    try {
      await create(root, 'a', null)
      expect(await read()).toMatchObject({ marker: null, autoUpdate: false })
      await writeMarker(root, 'a', { autoUpdate: true })
      expect(await read()).toMatchObject({ marker: null, autoUpdate: true }) // choosing auto-update settles no mode
      await writeMarker(root, 'a', { mode: 'swarm' })
      expect(await read()).toMatchObject({ marker: 'swarm', autoUpdate: true })
      expect(await file()).toContain('mode: swarm\n')
      expect(await file()).toContain('auto_update: true\n')
      await writeMarker(root, 'a', { mode: 'compose' })
      expect(await read()).toMatchObject({ marker: 'compose', autoUpdate: true })
      await writeMarker(root, 'a', { autoUpdate: false })
      expect(await read()).toMatchObject({ marker: 'compose', autoUpdate: false })
      expect(await file()).not.toContain('auto_update')
      // Only `true` switches it on: anything else a person might have typed leaves it off.
      await fs.writeFile(path.join(root, 'a', '.dockgui.yaml'), 'auto_update: "yes"\n')
      expect(await read()).toMatchObject({ marker: null, autoUpdate: false })
      await writeMarker(root, 'a', { autoUpdate: false })
      expect(await file()).toBe(null)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

describe('compose file reading', () => {
  it('lists declared services and relative bind mounts', () => {
    const d = declared(`
services:
  web:
    image: nginx:alpine
    volumes:
      - ./html:/usr/share/nginx/html:ro
      - /srv/abs:/abs
      - named:/data
      - \${DATA}/x:/x
      - type: bind
        source: ../shared
        target: /shared
      - type: volume
        source: named
        target: /v
  built:
    build: .
`)
    expect(d.services).toEqual([{ name: 'web', image: 'nginx:alpine', build: false }, { name: 'built', image: '', build: true }])
    expect(d.relativeBinds).toEqual(['./html', '../shared'])
  })
  it('survives a file that is not valid YAML or not a compose file', () => {
    const nothing = { services: [], relativeBinds: [], signals: { swarm: [], compose: [] } }
    expect(declared('services: [: nope')).toEqual(nothing)
    expect(declared('just a string')).toEqual(nothing)
    expect(declared('')).toEqual(nothing)
  })
})

describe('host path mapping', () => {
  const mounts = [
    { Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' },
    { Source: '/srv/docker', Destination: '/opt' },
    { Source: '/home/me/stacks', Destination: '/opt/stacks' },
  ]
  it('uses the most specific mount', () => {
    expect(mapToHost(mounts, '/opt/stacks')).toBe('/home/me/stacks')
    expect(mapToHost(mounts, '/opt/stacks/a')).toBe('/home/me/stacks/a')
    expect(mapToHost(mounts, '/opt/other')).toBe('/srv/docker/other')
  })
  it('does not match a sibling with the same prefix, and reports no mount', () => {
    expect(mapToHost([{ Source: '/x', Destination: '/opt/stacks' }], '/opt/stacks2')).toBe(null)
    expect(mapToHost([], '/opt/stacks')).toBe(null)
  })
})

describe('stack model', () => {
  const dir = (name: string, compose = 'services:\n  web:\n    image: nginx\n'): StackDir => ({ name, dir: `/stacks/${name}`, composeFile: 'compose.yaml', version: 'v1', compose, marker: null })
  const container = (project: string, service: string, state = 'running', extra: Partial<Container> = {}): Container => ({
    Id: `${project}-${service}-id`,
    Names: [`/${project}-${service}-1`],
    Image: 'nginx',
    ImageID: 'sha256:img',
    State: state,
    Status: state === 'running' ? 'Up 2 minutes' : 'Exited (0) 1 minute ago',
    Labels: { 'com.docker.compose.project': project, 'com.docker.compose.service': service },
    Ports: [],
    ...extra,
  })

  it('reports a folder with no containers as down, with its declared services', () => {
    const [s] = buildStacks([dir('a')], [], null)
    expect(s).toMatchObject({ name: 'a', managed: true, status: 'down', running: 0, dir: '/stacks/a' })
    expect(s).toMatchObject({ mode: 'compose', modeSource: 'host', deployedAs: null })
    expect(s!.services).toEqual([{ name: 'web', image: 'nginx', ports: [], replicas: null, update: null, instances: [] }])
  })

  it('derives running, partial and stopped from the services', () => {
    const two = dir('a', 'services:\n  web:\n    image: nginx\n  db:\n    image: postgres\n')
    const status = (...cs: Container[]) => buildStacks([two], cs, null)[0]!.status
    expect(status(container('a', 'web'), container('a', 'db'))).toBe('running')
    expect(status(container('a', 'web'), container('a', 'db', 'exited'))).toBe('partial')
    expect(status(container('a', 'web'))).toBe('partial') // db declared but never created
    expect(status(container('a', 'web', 'exited'), container('a', 'db', 'exited'))).toBe('stopped')
  })

  it('keeps several instances under one service and dedupes published ports', () => {
    const cs = [
      container('a', 'web', 'running', { Id: '1', Names: ['/a-web-1'], Ports: [{ PublicPort: 8080 }, { PublicPort: 8080 }, {}] }),
      container('a', 'web', 'running', { Id: '2', Names: ['/a-web-2'] }),
    ]
    const [s] = buildStacks([dir('a')], cs, null)
    expect(s!.services).toHaveLength(1)
    expect(s!.services[0]!.instances.map((i) => i.name)).toEqual(['a-web-1', 'a-web-2'])
    expect(s!.services[0]!.ports).toEqual([8080])
    expect(s!.services[0]!.instances[0]).toMatchObject({ id: '1', container: '1', node: null, since: null })
  })

  it('lists projects without a folder as external, after the managed ones', () => {
    const stacks = buildStacks([dir('zeta')], [container('alpha', 'app'), container('zeta', 'web')], null)
    expect(stacks.map((s) => [s.name, s.managed])).toEqual([['zeta', true], ['alpha', false]])
    expect(stacks[1]).toMatchObject({ composeFile: null, version: null, status: 'running' })
  })

  it('assigns a project with its own name to the folder it was started from', () => {
    const c = container('custom-name', 'web', 'running', {
      Labels: { 'com.docker.compose.project': 'custom-name', 'com.docker.compose.service': 'web', 'com.docker.compose.project.working_dir': '/stacks/a' },
    })
    const stacks = buildStacks([dir('a')], [c], null)
    expect(stacks).toHaveLength(1)
    expect(stacks[0]).toMatchObject({ name: 'a', status: 'running' })
  })

  it('ignores containers that are not part of a compose project', () => {
    expect(buildStacks([], [{ ...container('x', 'y'), Labels: {} }, { ...container('x', 'y'), Labels: null }], null)).toEqual([])
  })

  it('accepts the nulls Docker sends instead of empty lists', () => {
    const [s] = buildStacks([dir('a')], [container('a', 'web', 'exited', { Ports: null })], null)
    expect(s!.services[0]!.ports).toEqual([])
  })

  it('marks its own stack, and matches host-side folders when the path differs', () => {
    const self = { id: 'me', stacksDir: '/stacks', hostStacksDir: '/opt/stacks' }
    const own = container('dockgui', 'dockgui', 'running', { Id: 'me-full-id' })
    const fromHost = container('renamed', 'web', 'running', {
      Labels: { 'com.docker.compose.project': 'renamed', 'com.docker.compose.service': 'web', 'com.docker.compose.project.working_dir': '/opt/stacks/a' },
    })
    const stacks = buildStacks([dir('a')], [own, fromHost], self)
    expect(stacks.find((s) => s.name === 'dockgui')).toMatchObject({ self: true, managed: false })
    expect(stacks.find((s) => s.name === 'a')).toMatchObject({ self: false, status: 'running' })
  })

  it('warns about relative bind mounts only when the stacks folder path differs', () => {
    const relative = dir('a', 'services:\n  web:\n    image: nginx\n    volumes:\n      - ./data:/data\n')
    const warn = (self: Parameters<typeof buildStacks>[2], d = relative) => buildStacks([d], [], self)[0]!.warnings
    expect(warn(null)).toEqual([])
    expect(warn({ id: 'me', stacksDir: '/opt/stacks', hostStacksDir: '/opt/stacks' })).toEqual([])
    expect(warn({ id: 'me', stacksDir: '/stacks', hostStacksDir: '/opt/stacks' }, dir('a'))).toEqual([])
    const differs = warn({ id: 'me', stacksDir: '/stacks', hostStacksDir: '/opt/stacks' })
    expect(differs).toHaveLength(1)
    expect(differs[0]).toContain('./data')
    expect(differs[0]).toContain('/opt/stacks')
    expect(warn({ id: 'me', stacksDir: '/stacks', hostStacksDir: null })[0]).toContain('not mounted from the host')
  })
})

describe('docker log stream', () => {
  const frame = (stream: number, text: string) => {
    const payload = Buffer.from(text)
    const header = Buffer.alloc(8)
    header[0] = stream
    header.writeUInt32BE(payload.length, 4)
    return Buffer.concat([header, payload])
  }

  it('splits frames into lines with their timestamp and stream', () => {
    const push = demuxer(false)
    const out = push(Buffer.concat([frame(1, '2026-01-01T00:00:00.000000001Z hello\n'), frame(2, '2026-01-01T00:00:00.000000002Z oops\n')]))
    expect(out).toEqual([
      { ts: '2026-01-01T00:00:00.000000001Z', text: 'hello', err: false },
      { ts: '2026-01-01T00:00:00.000000002Z', text: 'oops', err: true },
    ])
  })

  it('copes with frames and characters cut across chunks', () => {
    const push = demuxer(false)
    const data = frame(1, '2026-01-01T00:00:00.000000001Z grüße\n2026-01-01T00:00:00.000000002Z ')
    const rest = frame(1, 'second half\n')
    const all = Buffer.concat([data, rest])
    const out = []
    for (let i = 0; i < all.length; i += 5) out.push(...push(all.subarray(i, i + 5)))
    expect(out.map((l) => l.text)).toEqual(['grüße', 'second half'])
  })

  it('reads an unframed TTY stream and strips carriage returns', () => {
    expect(demuxer(true)(Buffer.from('2026-01-01T00:00:00.000000001Z one\r\n2026-01-01T00:00:00.000000002Z \r\n'))).toEqual([
      { ts: '2026-01-01T00:00:00.000000001Z', text: 'one', err: false },
      { ts: '2026-01-01T00:00:00.000000002Z', text: '', err: false },
    ])
  })

  it('converts a log timestamp without losing nanoseconds', () => {
    expect(toUnix('2026-11-13T14:02:09.123456789Z')).toBe(`${Date.UTC(2026, 10, 13, 14, 2, 9) / 1000}.123456789`)
    expect(toUnix('2026-11-13T14:02:09Z')).toBe(`${Date.UTC(2026, 10, 13, 14, 2, 9) / 1000}.000000000`)
  })
})

describe('command runner', () => {
  const sh = (script: string) => ({ argv: ['sh', '-c', script], cwd: '/' })
  const meta = { stack: 's', user: 'tester', envNames: ['SECRET'] }

  it('records output, exit code and who ran it, and announces every step', async () => {
    const runner = createRunner()
    const events: string[] = []
    runner.events.on('activity', (e) => events.push(e.type))
    const done = await runner.exec(sh('echo out; echo err >&2; exit 3'), meta)
    expect(done).toMatchObject({ stack: 's', user: 'tester', exitCode: 3, envNames: ['SECRET'], cwd: '/' })
    expect(done.output).toContain('out')
    expect(done.output).toContain('err')
    expect(done.endedAt).toBeGreaterThanOrEqual(done.startedAt)
    expect(events[0]).toBe('start')
    expect(events.at(-1)).toBe('end')
    expect(runner.list()).toHaveLength(1)
  })

  it('reports a command that cannot be started instead of throwing', async () => {
    const done = await createRunner().exec({ argv: ['definitely-not-a-command-xyz'], cwd: '/' }, meta)
    expect(done.exitCode).not.toBe(0)
    expect(done.output).toMatch(/ENOENT/)
  })

  it('stops a sequence at the first failure', async () => {
    const runner = createRunner()
    const last = await runner.execAll([sh('exit 0'), sh('exit 2'), sh('echo never')], meta)
    expect(last!.exitCode).toBe(2)
    expect(runner.list()).toHaveLength(2)
  })

  it('runs one job at a time per stack, in order, and lets other stacks through', async () => {
    const runner = createRunner()
    const order: string[] = []
    const job = (name: string, ms: number) => async () => {
      order.push(`${name}+`)
      await new Promise((r) => setTimeout(r, ms))
      order.push(`${name}-`)
    }
    await Promise.all([runner.enqueue('a', job('a1', 40)), runner.enqueue('a', job('a2', 5)), runner.enqueue('b', job('b1', 5))])
    expect(order.filter((o) => o.startsWith('a'))).toEqual(['a1+', 'a1-', 'a2+', 'a2-'])
    expect(order.indexOf('b1-')).toBeLessThan(order.indexOf('a1-'))
  })

  it('keeps going after a job fails', async () => {
    const runner = createRunner()
    await expect(runner.enqueue('a', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    await expect(runner.enqueue('a', async () => 'fine')).resolves.toBe('fine')
  })

  it('remembers only the most recent commands', async () => {
    const runner = createRunner(3)
    for (let i = 0; i < 5; i++) await runner.exec(sh('true'), meta)
    expect(runner.list().map((c) => c.id)).toEqual([3, 4, 5])
  })
})

describe('webhooks', () => {
  const stack = {
    name: 'cloud', dir: '/opt/stacks/cloud', mode: 'compose', status: 'running',
    services: [{ name: 'app', image: 'nextcloud:30', update: { status: 'available' } }, { name: 'db', image: 'postgres:17', update: null }],
  } as unknown as Stack

  it('tells a hook the stack, who asked, and what its containers mount, each once', () => {
    const containers: Container[] = [
      { Mounts: [{ Type: 'volume', Name: 'cloud_data', Source: '/var/lib/docker/volumes/cloud_data/_data' }, { Type: 'bind', Source: '/mnt/tank/cloud/config' }] },
      { Mounts: [{ Type: 'volume', Name: 'cloud_db' }, { Type: 'volume', Name: 'cloud_data' }, { Type: 'bind', Source: '/mnt/tank/cloud/config' }, { Type: 'tmpfs' }] },
      { Mounts: null },
    ] as Container[]
    const body = hookBody('pre_update', stack, containers, 'auto-update', 'truenas')
    expect(body).toMatchObject({
      event: 'pre_update', action: 'update', phase: 'pre', stack: 'cloud', dir: '/opt/stacks/cloud', mode: 'compose', status: 'running', by: 'auto-update', host: 'truenas',
      services: [{ name: 'app', image: 'nextcloud:30', update: 'available' }, { name: 'db', image: 'postgres:17', update: null }],
      volumes: ['cloud_data', 'cloud_db'],
      binds: ['/mnt/tank/cloud/config'],
    })
    expect(Date.parse(body.time)).toBeGreaterThan(0)
    expect(hookBody('post_delete', stack, [], 'admin', 'truenas')).toMatchObject({ event: 'post_delete', action: 'delete', phase: 'post', volumes: [], binds: [] })
  })

  it('has one setting per event, and waits two minutes unless told otherwise', () => {
    expect(HOOK_EVENTS).toEqual(['pre_deploy', 'post_deploy', 'pre_update', 'post_update', 'pre_stop', 'post_stop', 'pre_delete', 'post_delete'])
    expect(buildConfig({}).hooks).toEqual({ urls: {}, timeoutMs: 120_000 })
    const all = Object.fromEntries(HOOK_EVENTS.map((event) => [`hook_${event}`, `http://nodered:1880/dockgui/${event}`]))
    expect(buildConfig({ ...all, hook_timeout_seconds: '30' }).hooks).toEqual({ urls: Object.fromEntries(HOOK_EVENTS.map((event) => [event, `http://nodered:1880/dockgui/${event}`])), timeoutMs: 30_000 })
    expect(() => buildConfig({ hook_pre_update: 'nodered:1880/x' })).toThrow(/^hook_pre_update: /)
    expect(() => buildConfig({ hook_pre_update: 'ftp://nodered/x' })).toThrow(/^hook_pre_update: /)
    expect(() => buildConfig({ hook_timeout_seconds: '0' })).toThrow(/^hook_timeout_seconds: /)
  })
})
