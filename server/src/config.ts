// Every setting is a line in dockgui.yml in the data folder. Only where that folder is, and which
// build this is, come from the environment: the file cannot say where it is itself.
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isMap, isScalar, parseDocument, stringify } from 'yaml'
import { z } from 'zod'
import { HOOK_EVENTS, type Hooks } from './engine/hooks.ts'

const hook = z.url({ protocol: /^https?$/ }).optional() // asked with a POST, and waited for
const flag = z.enum(['true', 'false', '1', '0']).default('false').transform((v) => v === 'true' || v === '1')

// The names are the ones written in the file.
const settings = z.object({
  stacks_dir: z.string().default('/opt/stacks'),
  port: z.coerce.number().int().min(1).max(65535).default(5080),
  public_url: z.url().optional(),
  oidc_issuer: z.url().optional(),
  oidc_client_id: z.string().optional(),
  oidc_client_secret: z.string().optional(),
  oidc_group: z.string().optional(),
  oidc_group_claim: z.string().default('groups'),
  admin_password_hash: z.string().optional(),
  hide_local_login: flag,
  // How often the registries are asked whether images have changed. 0: only when someone asks.
  // At most 596: a longer wait does not fit a Node timer, which would then fire at once, without a pause.
  update_check_hours: z.coerce.number().min(0).max(596).default(6),
  update_hide_stopped: flag, // show no update for a stack that is stopped, here and in Home Assistant
  // Setting the broker's address turns MQTT on: mqtt://host:1883, or mqtts:// for TLS.
  mqtt_url: z.url({ protocol: /^(mqtts?|wss?)$/ }).optional(),
  mqtt_username: z.string().optional(),
  mqtt_password: z.string().optional(),
  mqtt_install: flag, // let Home Assistant start an update
  // Webhooks before and after what is done to a stack. The names are HOOK_EVENTS with "hook_" in front.
  hook_pre_deploy: hook,
  hook_post_deploy: hook,
  hook_pre_update: hook,
  hook_post_update: hook,
  hook_pre_stop: hook,
  hook_post_stop: hook,
  hook_pre_delete: hook,
  hook_post_delete: hook,
  hook_timeout_seconds: z.coerce.number().min(1).max(3600).default(120), // how long an answer is waited for
})

const env = z.object({
  DOCKGUI_DATA_DIR: z.string().default('/data'),
  DOCKGUI_VERSION: z.string().default('dev'), // not a setting: the image build writes it (see the Dockerfile)
})

export type SettingName = keyof z.input<typeof settings>
export const SETTING_NAMES = Object.keys(settings.shape) as [SettingName, ...SettingName[]]
/** Never shown once they are set: only whether they are. */
export const SECRET_SETTINGS: SettingName[] = ['oidc_client_secret', 'admin_password_hash', 'mqtt_password']
/** Read once, when DockGUI starts: a change to these waits for a restart. */
export const STARTUP_SETTINGS: SettingName[] = ['stacks_dir', 'port']
/** A setting by name, as the text written in the file. One that is not set is left out. */
export type Settings = Partial<Record<SettingName, string>>

export type Config = ReturnType<typeof buildConfig>

const FILE = 'dockgui.yml'
// The file with nothing set: at the top of the repository, and beside the server in the image (see the Dockerfile).
const EMPTY_FILE = path.resolve(import.meta.dirname, '../..', FILE)
export const settingsPath = (dataDir: string) => path.join(dataDir, FILE)

/** Puts the settings file with nothing set into the data folder, so there is one to edit. Never touches one that is there. */
export function createSettingsFile(dataDir: string) {
  fs.mkdirSync(dataDir, { recursive: true })
  try {
    fs.writeFileSync(settingsPath(dataDir), fs.readFileSync(EMPTY_FILE), { flag: 'wx', mode: 0o600 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
}

/** The text of the settings file, or of the one with nothing set if there is none. */
export function readSettingsText(dataDir: string): string {
  try {
    return fs.readFileSync(settingsPath(dataDir), 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fs.readFileSync(EMPTY_FILE, 'utf8')
    throw e
  }
}

/**
 * What the text of a settings file sets. A value of null, or an empty one, is left out, so the
 * default applies. `file` is only named in the errors.
 */
export function parseSettings(text: string, file = FILE): Settings {
  const fail = (message: string): never => {
    throw new Error(`${file}: ${message}`)
  }
  const doc = parseDocument(text)
  if (doc.errors[0]) fail(doc.errors[0].message)
  if (doc.contents === null) return {} // empty, or comments only
  if (!isMap(doc.contents)) return fail('expected lines of "name: value"')
  const out: Settings = {}
  for (const { key, value } of doc.contents.items) {
    const name = String(key) as SettingName
    if (name === ('data_dir' as string)) fail(`"${key}" cannot be set here, because this file is in the data folder`)
    if (!Object.hasOwn(settings.shape, name)) fail(`unknown setting "${key}"`)
    if (!isScalar(value)) return fail(`"${key}" must be a single value`)
    // The text as written, not what YAML reads into it: the password 0123 must not become the number 123.
    const written = value.value === null ? '' : (value.source ?? String(value.value))
    if (written !== '') out[name] = written
  }
  return out
}

const NUMBERS: SettingName[] = ['port', 'update_check_hours', 'hook_timeout_seconds']
const FLAGS: SettingName[] = ['hide_local_login', 'update_hide_stopped', 'mqtt_install']

/**
 * The text of a settings file with some settings changed. Only the values are touched: every other
 * character stays as it was written, and a comment behind a line stays in its column where it can.
 * null takes a setting back to its default.
 */
export function editSettings(text: string, changes: Partial<Record<SettingName, string | null>>): string {
  const doc = parseDocument(text)
  if (doc.errors[0]) throw new Error(`${FILE}: ${doc.errors[0].message}`)
  if (doc.contents !== null && !isMap(doc.contents)) throw new Error(`${FILE}: expected lines of "name: value"`)
  const edits: [from: number, to: number, written: string][] = []
  let added = ''
  for (const [name, wanted] of Object.entries(changes) as [SettingName, string | null][]) {
    const value = wanted === null || wanted === '' ? null : NUMBERS.includes(name) && Number.isFinite(Number(wanted)) ? Number(wanted) : FLAGS.includes(name) && /^(true|false)$/.test(wanted) ? wanted === 'true' : wanted
    const written = stringify(value, { lineWidth: 0 }).trimEnd() // quoted where YAML would read something else into it
    const node = doc.contents?.get(name, true)
    if (isScalar(node) && node.range) edits.push([node.range[0], node.range[1], written])
    else if (node === undefined) added += `${name}: ${written}\n`
    else throw new Error(`${FILE}: "${name}" must be a single value`)
  }
  // From the end, so that the places further up stay where the parser found them.
  for (let [from, to, written] of edits.sort((a, b) => b[0] - a[0])) {
    // "name:" with nothing behind it: the value goes right behind the colon, before any comment.
    if (from === to) while (text[from - 1] === ' ') to = --from
    const gap = /^ *(?=#)/.exec(text.slice(to))?.[0].length ?? 0 // the spaces before a comment on the same line
    const spaces = gap ? ' '.repeat(Math.max(1, gap - (written.length - (to - from)))) : ''
    text = text.slice(0, from) + (text[from - 1] === ':' ? ' ' : '') + written + spaces + text.slice(to + gap)
  }
  return added ? text + (text === '' || text.endsWith('\n') ? '' : '\n') + added : text
}

/** Replaces the settings file in one step, so that nobody reads half of it. It holds secrets, like its neighbours. */
export function writeSettingsText(dataDir: string, text: string) {
  fs.mkdirSync(dataDir, { recursive: true })
  const temporary = path.join(dataDir, `.${FILE}.${randomBytes(4).toString('hex')}`)
  fs.writeFileSync(temporary, text, { mode: 0o600 })
  fs.renameSync(temporary, settingsPath(dataDir))
}

/** Checks the settings and puts them into the shape the rest of DockGUI uses. Throws on what cannot work. */
export function buildConfig(values: Settings, at: { dataDir?: string; version?: string } = {}) {
  const fail = (message: string): never => {
    throw new Error(message)
  }
  const parsed = settings.safeParse(values)
  // One line per setting that is wrong, by the name it has in the file.
  const s = parsed.success ? parsed.data : fail(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('\n'))
  const oidc = s.oidc_issuer
    ? {
        issuer: s.oidc_issuer,
        clientId: s.oidc_client_id ?? fail('oidc_client_id is required when oidc_issuer is set'),
        clientSecret: s.oidc_client_secret,
        group: s.oidc_group,
        groupClaim: s.oidc_group_claim,
        redirectUri: (s.public_url ?? fail('public_url is required when oidc_issuer is set')).replace(/\/$/, '') + '/auth/oidc/callback',
      }
    : null
  if (s.hide_local_login && !oidc) fail('hide_local_login needs OIDC to be configured, or nobody could sign in')
  const mqtt = s.mqtt_url ? { url: s.mqtt_url, username: s.mqtt_username, password: s.mqtt_password, install: s.mqtt_install } : null
  if (!mqtt && (s.mqtt_install || s.mqtt_username || s.mqtt_password)) fail('The mqtt_* settings need mqtt_url, the address of the broker')
  return {
    stacksDir: path.resolve(s.stacks_dir),
    dataDir: path.resolve(at.dataDir ?? env.shape.DOCKGUI_DATA_DIR.parse(undefined)),
    port: s.port,
    publicUrl: s.public_url?.replace(/\/$/, '') ?? null,
    oidc,
    hideLocalLogin: s.hide_local_login,
    adminPasswordHash: s.admin_password_hash ?? null,
    updateCheckHours: s.update_check_hours,
    hideStoppedUpdates: s.update_hide_stopped,
    mqtt,
    hooks: { urls: Object.fromEntries(HOOK_EVENTS.flatMap((event) => (s[`hook_${event}`] ? [[event, s[`hook_${event}`]]] : []))), timeoutMs: s.hook_timeout_seconds * 1000 } as Hooks,
    version: at.version ?? env.shape.DOCKGUI_VERSION.parse(undefined),
    settings: values, // as they were read, to tell later whether the file has changed
  }
}

/** The settings of dockgui.yml in the data folder. No file: no settings, so the defaults apply. */
export function loadConfig(source: Record<string, string | undefined> = process.env) {
  // A variable set to nothing in a compose file means "not set".
  const e = env.parse(Object.fromEntries(Object.entries(source).filter(([k, v]) => k in env.shape && v !== undefined && v !== '')))
  const file = settingsPath(e.DOCKGUI_DATA_DIR)
  // Settings were variables once. One that is still set would be ignored without a word, and that
  // must not happen to a password hash or to "hide the local login": better not to start.
  const old = SETTING_NAMES.filter((name) => source[`DOCKGUI_${name.toUpperCase()}`])
  if (old.length)
    throw new Error(
      `${old.map((name) => `DOCKGUI_${name.toUpperCase()}`).join(', ')}: settings are no longer read from environment variables. ` +
        `Put ${old.map((name) => `"${name}"`).join(', ')} into ${file} and remove the variable${old.length > 1 ? 's' : ''}.`,
    )
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return buildConfig(parseSettings(text, file), { dataDir: e.DOCKGUI_DATA_DIR, version: e.DOCKGUI_VERSION })
}
