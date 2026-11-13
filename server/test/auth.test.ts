import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { cookie, createAdmin, createLimiter, createSigner, hashPassword, loadSecret, readCookie, verifyPassword } from '../src/auth.ts'
import { loadConfig } from '../src/config.ts'

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'dockgui-test-'))

describe('password hash', () => {
  it('verifies the right password only, and holds no $', async () => {
    const hash = await hashPassword('correct horse battery staple')
    expect(hash).toMatch(/^scrypt\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    expect(await verifyPassword('correct horse battery staple', hash)).toBe(true)
    expect(await verifyPassword('correct horse battery stapl', hash)).toBe(false)
    expect(await hashPassword('correct horse battery staple')).not.toBe(hash) // salted
  })
  it('rejects anything that is not one of its hashes', async () => {
    for (const bad of ['', 'plain', 'scrypt..', 'scrypt.abc.', 'bcrypt.abc.def', 'scrypt.abc.def']) expect(await verifyPassword('x', bad)).toBe(false)
  })
})

describe('local admin', () => {
  it('sets the password at first login and stores only a hash in the data folder', async () => {
    const dataDir = await tmp()
    const admin = createAdmin({ envHash: null, dataDir })
    expect(await admin.needsSetup()).toBe(true)
    expect(await admin.login('first-password')).toBe(true)
    expect(await admin.needsSetup()).toBe(false)
    expect(await admin.login('other-password')).toBe(false)
    expect(await admin.login('first-password')).toBe(true)
    const stored = await fs.readFile(path.join(dataDir, 'admin-password-hash'), 'utf8')
    expect(stored).toMatch(/^scrypt\./)
    expect(stored).not.toContain('first-password')
  })
  it('lets a hash from the environment win over the stored one', async () => {
    const dataDir = await tmp()
    await createAdmin({ envHash: null, dataDir }).login('stored-password')
    const admin = createAdmin({ envHash: await hashPassword('env-password'), dataDir })
    expect(await admin.needsSetup()).toBe(false)
    expect(await admin.login('stored-password')).toBe(false)
    expect(await admin.login('env-password')).toBe(true)
  })
})

describe('signed tokens', () => {
  const secret = Buffer.alloc(32, 7)
  it('round-trips a payload and refuses tampering, other purposes and other secrets', () => {
    const signer = createSigner(secret)
    const token = signer.sign('session', { name: 'admin', via: 'local' }, 60)
    expect(signer.verify('session', token)).toMatchObject({ name: 'admin', via: 'local' })
    expect(signer.verify('oidc', token)).toBe(null)
    expect(createSigner(Buffer.alloc(32, 8)).verify('session', token)).toBe(null)
    const [body, signature] = token.split('.')
    const forged = Buffer.from(JSON.stringify({ name: 'root', via: 'local', exp: 9e12 })).toString('base64url')
    expect(signer.verify('session', `${forged}.${signature}`)).toBe(null)
    expect(signer.verify('session', `${body}.`)).toBe(null)
    expect(signer.verify('session', undefined)).toBe(null)
    expect(signer.verify('session', 'garbage')).toBe(null)
  })
  it('expires', () => {
    let now = 1_000_000
    const signer = createSigner(secret, () => now)
    const token = signer.sign('session', {}, 30 * 86_400)
    now += 29 * 86_400_000
    expect(signer.verify('session', token)).not.toBe(null)
    now += 2 * 86_400_000
    expect(signer.verify('session', token)).toBe(null)
  })
  it('keeps the secret across restarts', async () => {
    const dataDir = await tmp()
    const first = await loadSecret(dataDir)
    expect(first).toHaveLength(32)
    expect((await loadSecret(dataDir)).equals(first)).toBe(true)
  })
})

describe('cookies', () => {
  it('reads one cookie out of the header', () => {
    expect(readCookie('a=1; dockgui_session=abc.def=; b=2', 'dockgui_session')).toBe('abc.def=')
    expect(readCookie('a=1', 'dockgui_session')).toBe(undefined)
    expect(readCookie(undefined, 'x')).toBe(undefined)
  })
  it('is HttpOnly and SameSite, and Secure only behind https', () => {
    expect(cookie('n', 'v', 60, false)).toBe('n=v; Path=/; HttpOnly; SameSite=Lax; Max-Age=60')
    expect(cookie('n', 'v', 60, true)).toMatch(/; Secure$/)
  })
})

describe('login rate limit', () => {
  it('blocks after five failures and lets go when the window has passed', () => {
    let now = 0
    const limiter = createLimiter(5, 60_000, () => now)
    for (let i = 0; i < 5; i++) {
      expect(limiter.wait()).toBe(0)
      limiter.fail()
      now += 1000
    }
    expect(limiter.wait()).toBe(55_000) // the first failure falls out of the window in 55 s
    now += 55_000
    expect(limiter.wait()).toBe(0)
  })
})

describe('configuration', () => {
  it('has defaults and treats an empty variable as unset', () => {
    const config = loadConfig({ DOCKGUI_PUBLIC_URL: '', DOCKGUI_OIDC_ISSUER: '', UNRELATED: 'x' })
    expect(config).toMatchObject({ stacksDir: '/opt/stacks', dataDir: '/data', port: 5080, oidc: null, hideLocalLogin: false, adminPasswordHash: null })
  })
  it('builds the OIDC settings and the redirect address', () => {
    const config = loadConfig({
      DOCKGUI_PUBLIC_URL: 'https://dockgui.example.com/',
      DOCKGUI_OIDC_ISSUER: 'https://auth.example.com/application/o/dockgui/',
      DOCKGUI_OIDC_CLIENT_ID: 'id',
      DOCKGUI_HIDE_LOCAL_LOGIN: 'true',
    })
    expect(config.oidc).toMatchObject({ clientId: 'id', groupClaim: 'groups', redirectUri: 'https://dockgui.example.com/auth/oidc/callback' })
    expect(config.hideLocalLogin).toBe(true)
  })
  it('refuses settings that cannot work', () => {
    expect(() => loadConfig({ DOCKGUI_HIDE_LOCAL_LOGIN: 'true' })).toThrow(/nobody could sign in/)
    expect(() => loadConfig({ DOCKGUI_OIDC_ISSUER: 'https://a.example', DOCKGUI_OIDC_CLIENT_ID: 'id' })).toThrow(/DOCKGUI_PUBLIC_URL/)
    expect(() => loadConfig({ DOCKGUI_OIDC_ISSUER: 'https://a.example', DOCKGUI_PUBLIC_URL: 'https://b.example' })).toThrow(/CLIENT_ID/)
    expect(() => loadConfig({ DOCKGUI_PORT: 'eighty' })).toThrow()
  })
})
