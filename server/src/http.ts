// The HTTP layer: tRPC, the OIDC redirects, the exec WebSocket and the built UI.
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { createHTTPHandler } from '@trpc/server/adapters/standalone'
import { WebSocketServer, type RawData, type WebSocket } from 'ws'
import { appRouter, type App } from './api.ts'
import { cookie, createAdmin, createLimiter, createSigner, loadSecret, readCookie, SESSION_TTL } from './auth.ts'
import type { Config } from './config.ts'
import type { Engine } from './engine/index.ts'
import { createOidc, OidcDenied, type Oidc } from './oidc.ts'
import { hostId, type User } from './schema.ts'

const WEB = path.resolve(import.meta.dirname, '../../web/dist')
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}
const SESSION = 'dockgui_session'
const OIDC = 'dockgui_oidc'

/** `reload` is called after the settings file was written here, so the change does not wait for the file watch. */
export async function createApp(config: Config, engine: Engine, hooks: { reload?: () => Promise<void> } = {}): Promise<http.Server & { configure(next: Config): void }> {
  const signer = createSigner(await loadSecret(config.dataDir))
  let oidc: Oidc | null = null
  let secure = false
  const app: App = { config, hosts: { local: engine }, admin: createAdmin({ hash: null, dataDir: config.dataDir }), limiter: createLimiter(), reload: hooks.reload }
  /** Take new settings while running. Sessions stay: they hang on the secret in the data folder, not on a setting. */
  function configure(next: Config) {
    config = app.config = next
    oidc = next.oidc ? createOidc(next.oidc) : null
    secure = next.publicUrl?.startsWith('https://') ?? false
    app.admin = createAdmin({ hash: next.adminPasswordHash, dataDir: next.dataDir })
  }
  configure(config)

  const sessionCookie = (user: User) => cookie(SESSION, signer.sign('session', user, SESSION_TTL), SESSION_TTL, secure)
  const sessionOf = (req: http.IncomingMessage) => signer.verify<User>('session', readCookie(req.headers.cookie, SESSION))

  const trpc = createHTTPHandler({
    router: appRouter,
    basePath: '/trpc/',
    createContext({ req, res }) {
      const session = sessionOf(req)
      const user = session ? { name: session.name, via: session.via } : null
      // 30 days from last use: hand out a fresh cookie once the current one is a day old.
      if (user && session!.exp - Date.now() / 1000 < SESSION_TTL - 86_400) res.appendHeader('Set-Cookie', sessionCookie(user))
      return {
        app,
        user,
        startSession: (u) => void res.appendHeader('Set-Cookie', sessionCookie(u)),
        endSession: () => void res.appendHeader('Set-Cookie', cookie(SESSION, '', 0, secure)),
      }
    },
  })

  const redirect = (res: http.ServerResponse, to: string, cookies: string[] = []) =>
    res.writeHead(302, { Location: to, 'Set-Cookie': cookies }).end()
  const loginError = (res: http.ServerResponse, message: string) =>
    redirect(res, `/login?error=${encodeURIComponent(message)}`, [cookie(OIDC, '', 0, secure)])

  async function oidcRoute(pathname: string, req: http.IncomingMessage, res: http.ServerResponse) {
    const provider = oidc // the settings may change while this request waits for the provider
    if (!provider) return loginError(res, 'Single sign-on is not configured.')
    if (pathname === '/auth/oidc/login') {
      try {
        const { url, ...remember } = await provider.start()
        return redirect(res, url, [cookie(OIDC, signer.sign('oidc', remember, 600), 600, secure)])
      } catch (e) {
        console.error('OIDC discovery failed:', e)
        return loginError(res, 'The identity provider could not be reached. Use the local admin account, or try again later.')
      }
    }
    const remembered = signer.verify<{ state: string; verifier: string }>('oidc', readCookie(req.headers.cookie, OIDC))
    if (!remembered) return loginError(res, 'That sign-in took too long or was started in another browser. Try again.')
    try {
      // The provider redirected to the public URL, so the code must be redeemed for that exact address.
      const name = await provider.finish(new URL(req.url!, config.publicUrl!), remembered)
      return redirect(res, '/', [sessionCookie({ name, via: 'oidc' }), cookie(OIDC, '', 0, secure)])
    } catch (e) {
      if (!(e instanceof OidcDenied)) console.error('OIDC sign-in failed:', e)
      return loginError(res, e instanceof OidcDenied ? e.message : 'The identity provider did not confirm the sign-in. Try again.')
    }
  }

  async function serveUi(pathname: string, res: http.ServerResponse) {
    let file = path.join(WEB, path.normalize(decodeURIComponent(pathname)))
    // Anything that is not a built file is a page of the single-page app.
    if (!file.startsWith(WEB + path.sep) || !(await fs.stat(file).catch(() => null))?.isFile()) file = path.join(WEB, 'index.html')
    if (!(await fs.stat(file).catch(() => null))) return res.writeHead(404).end('The UI is not built. Run `pnpm build`, or use the Vite dev server.')
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'Cache-Control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      // Inline styles are needed by the editor and the terminal; everything else must come from here.
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
    })
    createReadStream(file).pipe(res)
  }

  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url!, 'http://localhost')
    if (pathname.startsWith('/trpc/')) return trpc(req, res)
    const done = pathname.startsWith('/auth/oidc/') ? oidcRoute(pathname, req, res) : serveUi(pathname, res)
    done.catch((e) => {
      console.error(e)
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })

  // ---- exec terminal: binary frames are the terminal, text frames are {type:"resize",cols,rows} ----

  const sockets = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url!, 'http://localhost')
    // Browsers do not apply the same-origin policy to WebSockets, so check the origin here.
    const origin = URL.parse(req.headers.origin ?? '')
    const sameOrigin = !!origin && (origin.host === req.headers.host || origin.origin === URL.parse(config.publicUrl ?? '')?.origin)
    if (url.pathname !== '/exec' || !sameOrigin || !sessionOf(req) || !hostId.safeParse(url.searchParams.get('host')).success)
      return void socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    sockets.handleUpgrade(req, socket, head, (ws) => void terminal(ws, url.searchParams))
  })

  async function terminal(ws: WebSocket, params: URLSearchParams) {
    const dimension = (name: string, fallback: number) => Math.min(Math.max(Number(params.get(name)) || fallback, 2), 500)
    // Keep what arrives while the shell is still being attached, so early keystrokes are not lost.
    const early: [RawData, boolean][] = []
    const hold = (data: RawData, isBinary: boolean) => void early.push([data, isBinary])
    ws.on('message', hold)
    let session: Awaited<ReturnType<Engine['exec']>>
    try {
      session = await engine.exec(params.get('container') ?? '', { cols: dimension('cols', 80), rows: dimension('rows', 24) })
    } catch (e) {
      return ws.close(1011, String((e as Error).message).slice(0, 120))
    }
    const { stream, resize } = session
    const receive = (data: RawData, isBinary: boolean) => {
      if (isBinary) return void stream.write(data as Buffer)
      try {
        const message = JSON.parse(data.toString())
        if (message.type === 'resize') void resize(Math.trunc(message.cols) || 80, Math.trunc(message.rows) || 24)
      } catch {}
    }
    stream.on('data', (data) => ws.send(data))
    stream.on('close', () => ws.close(1000))
    stream.on('error', () => ws.close(1011))
    ws.on('close', () => stream.destroy())
    ws.off('message', hold).on('message', receive)
    for (const [data, isBinary] of early) receive(data, isBinary)
    if (ws.readyState !== ws.OPEN) stream.destroy() // the browser left while we were attaching
  }

  server.on('close', () => sockets.close())
  return Object.assign(server, { configure })
}
