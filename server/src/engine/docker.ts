// Reads from the Docker Engine API over the local socket: status, events, logs, exec.
// Everything that changes state goes through the CLI instead (see runner.ts).
import http from 'node:http'
import type { Duplex } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import type { Container, LocalImage, Mount, SwarmNode, SwarmService, SwarmTask } from './model.ts'
import type { BuildCacheDf, ImageDf, RawImage, RawNetwork, RawVolume, VolumeDf } from './objects.ts'

export type RawLine = { ts: string; text: string; err: boolean }
export type DockerClient = ReturnType<typeof createDocker>

/** Docker's log timestamp ("2026-11-13T14:02:09.123456789Z") as the "seconds.nanos" its API takes. */
export function toUnix(ts: string): string {
  const nanos = (/\.(\d+)/.exec(ts)?.[1] ?? '').padEnd(9, '0').slice(0, 9)
  return `${Math.floor(Date.parse(ts.replace(/\.\d+/, '')) / 1000)}.${nanos}`
}

/**
 * Splits Docker's log stream into lines. Without a TTY the stream is framed:
 * 8 header bytes (stream, 0, 0, 0, big-endian length), then the payload.
 */
export function demuxer(tty: boolean) {
  let buf: Buffer = Buffer.alloc(0)
  const streams = [1, 2].map(() => ({ decoder: new StringDecoder('utf8'), rest: '' }))
  const lines = (err: boolean, data: Buffer, out: RawLine[]) => {
    const s = streams[err ? 1 : 0]!
    const parts = (s.rest + s.decoder.write(data)).split('\n')
    s.rest = parts.pop()!
    for (const part of parts) {
      const line = part.replace(/\r$/, '')
      const space = line.indexOf(' ')
      out.push(space > 0 ? { ts: line.slice(0, space), text: line.slice(space + 1), err } : { ts: line, text: '', err })
    }
  }
  return (chunk: Buffer): RawLine[] => {
    const out: RawLine[] = []
    if (tty) {
      lines(false, chunk, out)
      return out
    }
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
    while (buf.length >= 8) {
      const size = buf.readUInt32BE(4)
      if (buf.length < 8 + size) break
      lines(buf[0] === 2, buf.subarray(8, 8 + size), out)
      buf = buf.subarray(8 + size)
    }
    return out
  }
}

async function text(res: http.IncomingMessage): Promise<string> {
  let body = ''
  for await (const chunk of res.setEncoding('utf8')) body += chunk
  return body
}

async function failure(res: http.IncomingMessage): Promise<Error> {
  const body = await text(res)
  let message = body.trim()
  try {
    message = JSON.parse(body).message ?? message
  } catch {}
  return Object.assign(new Error(message || `Docker answered ${res.statusCode}`), { status: res.statusCode })
}

/**
 * `timeoutMs` bounds every wait for the daemon to start answering, and the whole of every
 * non-streaming read. Without it one container the daemon is stuck on (an inspect that never
 * returns, as seen with a container looping in "Restarting") would hang its caller for good.
 */
export function createDocker(socketPath: string, timeoutMs = 10_000) {
  const late = (method: string, path: string, limit = timeoutMs) => new Error(`Docker did not answer ${method} ${path.split('?')[0]} within ${limit / 1000} s`)

  /** Resolves when the response starts. Streams (events, logs) are then left open for as long as they run. */
  function request(method: string, path: string, opts: { body?: unknown; signal?: AbortSignal; limit?: number } = {}) {
    return new Promise<http.IncomingMessage>((resolve, reject) => {
      const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body)
      const headers = payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}
      const req = http.request({ socketPath, method, path, headers, signal: opts.signal })
      const silence = setTimeout(() => req.destroy(late(method, path, opts.limit)), opts.limit ?? timeoutMs)
      req.on('response', (res) => {
        clearTimeout(silence)
        if (res.statusCode! < 400) resolve(res)
        else failure(res).then(reject, reject)
      })
      req.on('error', (e) => {
        clearTimeout(silence)
        reject(e)
      })
      req.end(payload)
    })
  }

  /** A whole answer, headers and body, inside the time limit. */
  async function json<T>(method: string, path: string, body?: unknown, limit = timeoutMs): Promise<T> {
    const deadline = AbortSignal.timeout(limit)
    try {
      const out = await text(await request(method, path, { body, signal: deadline, limit }))
      return (out ? JSON.parse(out) : undefined) as T
    } catch (e) {
      throw deadline.aborted ? late(method, path, limit) : e
    }
  }
  const filtered = (filters: object) => `filters=${encodeURIComponent(JSON.stringify(filters))}`

  const inspect = (id: string) =>
    json<{ Id: string; Config: { Tty: boolean; Image: string }; Mounts?: Mount[] }>('GET', `/containers/${encodeURIComponent(id)}/json`)

  return {
    containers: () => json<Container[]>('GET', '/containers/json?all=true'),
    inspect,

    /** About the daemon: its host's name, its place in a swarm, and the registries it talks to without TLS. */
    async info() {
      const info = await json<{ Name?: string; Swarm?: { NodeID?: string; LocalNodeState?: string }; RegistryConfig?: { IndexConfigs?: Record<string, { Secure?: boolean }> } }>('GET', '/info')
      const insecure = Object.entries(info.RegistryConfig?.IndexConfigs ?? {}).filter(([, c]) => c.Secure === false).map(([host]) => host)
      // "inactive" is the only state in which the host is certainly in no swarm; a version that does not say counts as none.
      return { name: info.Name ?? '', nodeId: info.Swarm?.NodeID ?? '', inSwarm: (info.Swarm?.LocalNodeState ?? 'inactive') !== 'inactive', insecureRegistries: insecure }
    },

    /** Every image, with whether Docker calls it dangling. Its two image stores do not agree on what that is, so Docker is asked. */
    async images(): Promise<RawImage[]> {
      const [all, dangling] = await Promise.all([json<Omit<RawImage, 'dangling'>[]>('GET', '/images/json'), json<{ Id: string }[]>('GET', `/images/json?${filtered({ dangling: ['true'] })}`)])
      const ids = new Set(dangling.map((i) => i.Id))
      return all.map((i) => ({ ...i, dangling: ids.has(i.Id) }))
    },
    volumes: async () => (await json<{ Volumes?: RawVolume[] | null }>('GET', '/volumes')).Volumes ?? [],
    networks: () => json<RawNetwork[]>('GET', '/networks'),
    /**
     * What Docker says its images, volumes or build cache take up. Docker measures volumes by walking
     * through them, so this gets six times the usual limit: a minute, unless set otherwise.
     */
    usage: <T = ImageDf & VolumeDf & BuildCacheDf>(type: 'image' | 'volume' | 'build-cache') => json<T>('GET', `/system/df?type=${type}`, undefined, 6 * timeoutMs),
    /** What the daemon knows an image by. Null if it no longer has it. */
    async image(id: string): Promise<LocalImage | null> {
      try {
        const image = await json<{ RepoDigests?: string[] | null; Config?: { Labels?: Record<string, string> | null } }>('GET', `/images/${encodeURIComponent(id)}/json`)
        return { repoDigests: image.RepoDigests ?? [], labels: image.Config?.Labels ?? {} }
      } catch (e) {
        if ((e as { status?: number }).status === 404) return null
        throw e
      }
    },
    // These three answer only on a swarm manager; anywhere else Docker replies 503.
    services: () => json<SwarmService[]>('GET', '/services'),
    tasks: () => json<SwarmTask[]>('GET', '/tasks'),
    nodes: () => json<SwarmNode[]>('GET', '/nodes'),

    /** Calls `onChange` whenever a container, service or node changes. Resolves when the daemon closes the stream. */
    async events(onChange: () => void, signal: AbortSignal): Promise<void> {
      const filters = JSON.stringify({
        type: ['container', 'service', 'node'],
        event: ['create', 'start', 'die', 'stop', 'kill', 'restart', 'pause', 'unpause', 'destroy', 'rename', 'health_status', 'oom', 'update', 'remove'],
      })
      const res = await request('GET', `/events?filters=${encodeURIComponent(filters)}`, { signal })
      for await (const _ of res) onChange()
    },

    /**
     * `since` is a log timestamp. With `follow` this ends when the container stops.
     * There is no `until`: Docker cuts to `tail` lines first and applies `until` afterwards,
     * so the two cannot be combined to page backwards.
     */
    async *logs(id: string, o: { tail?: number; since?: string; follow?: boolean; signal?: AbortSignal }): AsyncGenerator<RawLine> {
      const { Config } = await inspect(id)
      const query = new URLSearchParams({ stdout: '1', stderr: '1', timestamps: '1', tail: String(o.tail ?? 'all') })
      if (o.follow) query.set('follow', '1')
      if (o.since) query.set('since', toUnix(o.since))
      const res = await request('GET', `/containers/${id}/logs?${query}`, { signal: o.signal })
      const push = demuxer(Config.Tty)
      for await (const chunk of res) yield* push(chunk)
    },

    /** An interactive process in a container. The stream is the raw terminal in both directions. */
    async exec(id: string, cmd: string[], size: { cols: number; rows: number }) {
      const { Id } = await json<{ Id: string }>('POST', `/containers/${encodeURIComponent(id)}/exec`, {
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: true,
        Cmd: cmd,
        Env: ['TERM=xterm-256color'],
      })
      const stream = await new Promise<Duplex>((resolve, reject) => {
        const payload = JSON.stringify({ Detach: false, Tty: true, ConsoleSize: [size.rows, size.cols] })
        const req = http.request({
          socketPath,
          method: 'POST',
          path: `/exec/${Id}/start`,
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), Connection: 'Upgrade', Upgrade: 'tcp' },
        })
        const silence = setTimeout(() => req.destroy(late('POST', '/exec/start')), timeoutMs)
        req.on('upgrade', (_res, socket, head) => {
          clearTimeout(silence)
          if (head.length) socket.unshift(head)
          resolve(socket)
        })
        req.on('response', (res) => {
          clearTimeout(silence)
          failure(res).then(reject, reject)
        })
        req.on('error', (e) => {
          clearTimeout(silence)
          reject(e)
        })
        req.end(payload)
      })
      const resize = (cols: number, rows: number) => json('POST', `/exec/${Id}/resize?h=${rows}&w=${cols}`).catch(() => {})
      return { stream, resize }
    },
  }
}
