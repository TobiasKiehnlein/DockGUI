// Local admin password, signed-cookie sessions and the login rate limit.
import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

// ---- password hash: "scrypt.<salt>.<hash>" in base64url, so it holds no `$` and survives compose files ----

const derive = (password: string, salt: Buffer, length: number) =>
  new Promise<Buffer>((resolve, reject) => scrypt(password, salt, length, (e, key) => (e ? reject(e) : resolve(key))))

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  return `scrypt.${salt.toString('base64url')}.${(await derive(password, salt, 32)).toString('base64url')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, hash] = stored.split('.')
  const expected = Buffer.from(hash ?? '', 'base64url')
  if (scheme !== 'scrypt' || !salt || expected.length < 16) return false
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'base64url'), expected.length), expected)
}

/** The one local account. A hash in the settings wins; otherwise the first login sets the password. */
export function createAdmin(opts: { hash: string | null; dataDir: string }) {
  const file = path.join(opts.dataDir, 'admin-password-hash')
  const stored = async () => opts.hash ?? ((await fs.readFile(file, 'utf8').catch(() => '')).trim() || null)
  return {
    needsSetup: async () => !(await stored()),
    async login(password: string): Promise<boolean> {
      const hash = await stored()
      if (hash) return verifyPassword(password, hash)
      await fs.mkdir(opts.dataDir, { recursive: true })
      await fs.writeFile(file, await hashPassword(password), { mode: 0o600 })
      return true
    },
  }
}

// ---- signed tokens ----
// ponytail: sessions are signed cookies with no server-side list, so logout clears the browser's
// cookie but cannot revoke a copy of it. Add a session store in the data folder if that is needed.

export const SESSION_TTL = 30 * 86_400 // seconds; 30 days from last use

export async function loadSecret(dataDir: string): Promise<Buffer> {
  const file = path.join(dataDir, 'session-secret')
  await fs.mkdir(dataDir, { recursive: true })
  const existing = Buffer.from(await fs.readFile(file, 'utf8').catch(() => ''), 'hex')
  if (existing.length >= 32) return existing
  const secret = randomBytes(32)
  await fs.writeFile(file, secret.toString('hex'), { mode: 0o600 })
  return secret
}

export type Signer = ReturnType<typeof createSigner>

/** `purpose` keeps a token made for one job from being accepted for another. */
export function createSigner(secret: Buffer, now: () => number = Date.now) {
  const mac = (purpose: string, body: string) => createHmac('sha256', secret).update(`${purpose}.${body}`).digest()
  return {
    sign(purpose: string, payload: object, ttlSeconds: number): string {
      const body = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(now() / 1000) + ttlSeconds })).toString('base64url')
      return `${body}.${mac(purpose, body).toString('base64url')}`
    },
    verify<T>(purpose: string, token: string | undefined): (T & { exp: number }) | null {
      const [body, signature] = (token ?? '').split('.')
      if (!body || !signature) return null
      const given = Buffer.from(signature, 'base64url')
      const expected = mac(purpose, body)
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
      const payload = JSON.parse(Buffer.from(body, 'base64url').toString())
      return payload.exp > now() / 1000 ? payload : null
    },
  }
}

// ---- cookies ----

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [key, ...value] = part.trim().split('=')
    if (key === name) return value.join('=')
  }
}

export const cookie = (name: string, value: string, maxAgeSeconds: number, secure: boolean) =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`

// ---- rate limit ----
// ponytail: one counter for everyone rather than per address. It cannot be dodged with forged
// proxy headers, but someone hammering the form also locks the real admin out for the window.
// Go per-address once there is a "trusted proxy" setting to make addresses believable.

export function createLimiter(max = 5, windowMs = 60_000, now: () => number = Date.now) {
  let failures: number[] = []
  return {
    /** Milliseconds until the next attempt is allowed; 0 means go ahead. */
    wait(): number {
      failures = failures.filter((t) => t > now() - windowMs)
      return failures.length >= max ? failures[0]! + windowMs - now() : 0
    },
    fail: () => void failures.push(now()),
  }
}
