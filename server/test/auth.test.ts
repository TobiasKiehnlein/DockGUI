import { readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { cookie, createAdmin, createLimiter, createSigner, hashPassword, loadSecret, readCookie, verifyPassword } from '../src/auth.ts'
import { buildConfig, createSettingsFile, editSettings, loadConfig, parseSettings } from '../src/config.ts'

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
    const admin = createAdmin({ hash: null, dataDir })
    expect(await admin.needsSetup()).toBe(true)
    expect(await admin.login('first-password')).toBe(true)
    expect(await admin.needsSetup()).toBe(false)
    expect(await admin.login('other-password')).toBe(false)
    expect(await admin.login('first-password')).toBe(true)
    const stored = await fs.readFile(path.join(dataDir, 'admin-password-hash'), 'utf8')
    expect(stored).toMatch(/^scrypt\./)
    expect(stored).not.toContain('first-password')
  })
  it('lets a hash from the settings win over the stored one', async () => {
    const dataDir = await tmp()
    await createAdmin({ hash: null, dataDir }).login('stored-password')
    const admin = createAdmin({ hash: await hashPassword('env-password'), dataDir })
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
  it('has defaults for everything', () => {
    expect(buildConfig({})).toMatchObject({ stacksDir: '/opt/stacks', dataDir: '/data', port: 5080, oidc: null, hideLocalLogin: false, adminPasswordHash: null })
  })
  it('builds the OIDC settings and the redirect address', () => {
    const config = buildConfig({ public_url: 'https://dockgui.example.com/', oidc_issuer: 'https://auth.example.com/application/o/dockgui/', oidc_client_id: 'id', hide_local_login: 'true' })
    expect(config.oidc).toMatchObject({ clientId: 'id', groupClaim: 'groups', redirectUri: 'https://dockgui.example.com/auth/oidc/callback' })
    expect(config.hideLocalLogin).toBe(true)
  })
  it('refuses settings that cannot work, and names them as the file does', () => {
    expect(() => buildConfig({ hide_local_login: 'true' })).toThrow(/nobody could sign in/)
    expect(() => buildConfig({ oidc_issuer: 'https://a.example', oidc_client_id: 'id' })).toThrow(/public_url is required/)
    expect(() => buildConfig({ oidc_issuer: 'https://a.example', public_url: 'https://b.example' })).toThrow(/oidc_client_id is required/)
    expect(() => buildConfig({ port: 'eighty' })).toThrow(/^port: /)
  })
})

describe('settings file', () => {
  // dockgui.yml in the data folder, next to the session secret.
  const withFile = async (yaml: string, variables: Record<string, string> = {}) => {
    const dataDir = await tmp()
    await fs.writeFile(path.join(dataDir, 'dockgui.yml'), yaml)
    return loadConfig({ ...variables, DOCKGUI_DATA_DIR: dataDir })
  }

  it('is where every setting comes from', async () => {
    const config = await withFile('port: 6000\nstacks_dir: /srv/stacks\nupdate_check_hours: 12\n')
    expect(config).toMatchObject({ port: 6000, stacksDir: '/srv/stacks', updateCheckHours: 12 })
    expect(config.settings).toEqual({ port: '6000', stacks_dir: '/srv/stacks', update_check_hours: '12' })
  })
  it('is found through the environment, which says nothing else but the version of the build', async () => {
    const dataDir = await tmp()
    expect(loadConfig({ DOCKGUI_DATA_DIR: dataDir, DOCKGUI_VERSION: '1.2.3', UNRELATED: 'x' })).toMatchObject({ dataDir, version: '1.2.3', port: 5080 }) // no file: the defaults
    expect(loadConfig({ DOCKGUI_DATA_DIR: '' }).dataDir).toBe('/data') // set to nothing in a compose file means not set
  })
  it('refuses to start while a setting is still given as a variable, and says where it goes', async () => {
    await expect(withFile('', { DOCKGUI_ADMIN_PASSWORD_HASH: 'scrypt.a.b', DOCKGUI_PORT: '7000' })).rejects.toThrow(
      /DOCKGUI_PORT, DOCKGUI_ADMIN_PASSWORD_HASH: settings are no longer read from environment variables\. Put "port", "admin_password_hash" into .*dockgui\.yml/,
    )
    expect((await withFile('', { DOCKGUI_PORT: '' })).port).toBe(5080) // a variable set to nothing is no setting
  })
  it('takes the default for a value set to null or to nothing', async () => {
    const config = await withFile('port: null\nupdate_check_hours: ~\nstacks_dir:\nmqtt_username: ""\n')
    expect(config).toMatchObject({ port: 5080, updateCheckHours: 6, stacksDir: '/opt/stacks', mqtt: null })
    expect(config.settings).toEqual({})
  })
  it('takes a value as it is written, not as the number YAML reads into it', async () => {
    const config = await withFile('mqtt_url: mqtt://broker:1883\nmqtt_username: 12345678901234567890\nmqtt_password: 0123\nmqtt_install: true\nupdate_check_hours: 0.5\n')
    expect(config.mqtt).toEqual({ url: 'mqtt://broker:1883', username: '12345678901234567890', password: '0123', install: true })
    expect(config.updateCheckHours).toBe(0.5)
  })
  it('refuses a name it does not know, a value that is not a single one, and broken YAML', async () => {
    await expect(withFile('prot: 6000\n')).rejects.toThrow(/dockgui\.yml: unknown setting "prot"/)
    await expect(withFile('port: [6000]\n')).rejects.toThrow(/dockgui\.yml: "port"/)
    await expect(withFile('- port\n')).rejects.toThrow(/dockgui\.yml/)
    await expect(withFile('port: [\n')).rejects.toThrow(/dockgui\.yml/)
  })
  it('refuses to move the data folder it is read from', async () => {
    await expect(withFile('data_dir: /elsewhere\n')).rejects.toThrow(/dockgui\.yml: "data_dir"/)
  })
  it('is created with nothing set when the data folder has none', async () => {
    const dataDir = path.join(await tmp(), 'data') // the folder itself may be missing at the first start
    createSettingsFile(dataDir)
    const file = path.join(dataDir, 'dockgui.yml')
    const created: Record<string, unknown> = parse(await fs.readFile(file, 'utf8'))
    expect(Object.keys(created)).toContain('oidc_issuer')
    expect(Object.values(created).filter((value) => value !== null)).toEqual([])
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600) // it will hold secrets, like its neighbours
    expect(loadConfig({ DOCKGUI_DATA_DIR: dataDir })).toMatchObject({ stacksDir: '/opt/stacks', port: 5080, oidc: null, mqtt: null, updateCheckHours: 6 })
  })
  it('is left alone when it is there', async () => {
    const dataDir = await tmp()
    await fs.writeFile(path.join(dataDir, 'dockgui.yml'), 'port: 6000\n')
    createSettingsFile(dataDir)
    expect(await fs.readFile(path.join(dataDir, 'dockgui.yml'), 'utf8')).toBe('port: 6000\n')
  })
})

describe('changing the settings file', () => {
  const TEMPLATE = readFileSync(path.resolve(import.meta.dirname, '../../dockgui.yml'), 'utf8')

  it('changes only the values: every comment stays, and the one behind a line stays in its column', () => {
    const text = editSettings(TEMPLATE, { port: '6000', hide_local_login: 'true', update_check_hours: '0.5', mqtt_url: 'mqtt://broker:1883' })
    expect(text).toContain('port: 6000                  # 5080\n')
    expect(text).toContain('hide_local_login: true      # false\n')
    expect(text).toContain('update_check_hours: 0.5     # 6\n')
    expect(text).toContain('mqtt_url: mqtt://broker:1883 # mqtt://mosquitto:1883\n') // too long for the column
    const changed = text.split('\n').filter((line, i) => line !== TEMPLATE.split('\n')[i])
    expect(changed).toHaveLength(4)
    expect(parseSettings(text)).toEqual({ port: '6000', hide_local_login: 'true', update_check_hours: '0.5', mqtt_url: 'mqtt://broker:1883' })
  })
  it('writes a value so that it is read back as it was given', () => {
    const values = { mqtt_url: 'mqtt://b:1883', mqtt_password: '0123', mqtt_username: 'a: b # c', oidc_group: 'true', oidc_client_secret: '"quoted" \\ and \'more\'', oidc_client_id: ' padded ' }
    expect(parseSettings(editSettings(TEMPLATE, values))).toEqual(values)
  })
  it('takes a setting back to its default with null, or with nothing', () => {
    const set = editSettings(TEMPLATE, { port: '6000', oidc_group: 'admins' })
    expect(parseSettings(editSettings(set, { port: null, oidc_group: '' }))).toEqual({})
    expect(editSettings(set, { port: null, oidc_group: '' })).toBe(TEMPLATE)
  })
  it('copes with a file that was written by hand: lines missing, nothing behind a colon, no file at all', () => {
    expect(editSettings('', { port: '6000' })).toBe('port: 6000\n')
    expect(editSettings('# mine\nport: 5080', { stacks_dir: '/srv/stacks', mqtt_install: 'true' })).toBe('# mine\nport: 5080\nstacks_dir: /srv/stacks\nmqtt_install: true\n')
    expect(editSettings('port:\nstacks_dir:   # where\n', { port: '6000', stacks_dir: '/srv' })).toBe('port: 6000\nstacks_dir: /srv # where\n')
    expect(() => editSettings('port: [\n', { port: '1' })).toThrow(/dockgui\.yml/)
    expect(() => editSettings('port: [1]\n', { port: '1' })).toThrow(/"port" must be a single value/)
  })
})
