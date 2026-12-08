// Every setting is an environment variable. The names here are the fixed ones.
// dockgui.yml in the data folder can set each of them too, and wins: `oidc_group` in it is DOCKGUI_OIDC_GROUP.
import fs from 'node:fs'
import path from 'node:path'
import { isMap, isScalar, parseDocument } from 'yaml'
import { z } from 'zod'

const flag = z.enum(['true', 'false', '1', '0']).default('false').transform((v) => v === 'true' || v === '1')

const env = z.object({
  DOCKGUI_STACKS_DIR: z.string().default('/opt/stacks'),
  DOCKGUI_DATA_DIR: z.string().default('/data'),
  DOCKGUI_PORT: z.coerce.number().int().min(1).max(65535).default(5080),
  DOCKGUI_PUBLIC_URL: z.url().optional(),
  DOCKGUI_OIDC_ISSUER: z.url().optional(),
  DOCKGUI_OIDC_CLIENT_ID: z.string().optional(),
  DOCKGUI_OIDC_CLIENT_SECRET: z.string().optional(),
  DOCKGUI_OIDC_GROUP: z.string().optional(),
  DOCKGUI_OIDC_GROUP_CLAIM: z.string().default('groups'),
  DOCKGUI_HIDE_LOCAL_LOGIN: flag,
  DOCKGUI_ADMIN_PASSWORD_HASH: z.string().optional(),
  // How often the registries are asked whether images have changed. 0: only when someone asks.
  // At most 596: a longer wait does not fit a Node timer, which would then fire at once, without a pause.
  DOCKGUI_UPDATE_CHECK_HOURS: z.coerce.number().min(0).max(596).default(6),
  DOCKGUI_UPDATE_HIDE_STOPPED: flag, // show no update for a stack that is stopped, here and in Home Assistant
  // Setting the broker's address turns MQTT on: mqtt://host:1883, or mqtts:// for TLS.
  DOCKGUI_MQTT_URL: z.url({ protocol: /^(mqtts?|wss?)$/ }).optional(),
  DOCKGUI_MQTT_USERNAME: z.string().optional(),
  DOCKGUI_MQTT_PASSWORD: z.string().optional(),
  DOCKGUI_MQTT_INSTALL: flag, // let Home Assistant start an update
  DOCKGUI_VERSION: z.string().default('dev'), // not a setting: the image build writes it (see the Dockerfile)
})

export type Config = ReturnType<typeof loadConfig>

const FILE = 'dockgui.yml'
// The file with nothing set: at the top of the repository, and beside the server in the image (see the Dockerfile).
const EMPTY_FILE = path.resolve(import.meta.dirname, '../..', FILE)

/** Puts the settings file with nothing set into the data folder, so there is one to edit. Never touches one that is there. */
export function createSettingsFile(dataDir: string) {
  fs.mkdirSync(dataDir, { recursive: true })
  try {
    fs.writeFileSync(path.join(dataDir, FILE), fs.readFileSync(EMPTY_FILE), { flag: 'wx', mode: 0o600 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
}

/**
 * The settings file as environment variables: `oidc_group: admins` gives DOCKGUI_OIDC_GROUP=admins.
 * A value set to null is left out, so the variable or the default applies. No file: no settings.
 */
function readSettingsFile(file: string): Record<string, string> {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw e
  }
  const fail = (message: string): never => {
    throw new Error(`${file}: ${message}`)
  }
  const doc = parseDocument(text)
  if (doc.errors[0]) fail(doc.errors[0].message)
  if (doc.contents === null) return {} // empty, or comments only
  if (!isMap(doc.contents)) return fail('expected lines of "name: value"')
  const settings: Record<string, string> = {}
  for (const { key, value } of doc.contents.items) {
    const name = `DOCKGUI_${String(key).toUpperCase()}`
    if (!Object.hasOwn(env.shape, name)) fail(`unknown setting "${key}"`)
    if (name === 'DOCKGUI_DATA_DIR') fail(`"${key}" cannot be set here, because this file is in the data folder`)
    if (!isScalar(value)) return fail(`"${key}" must be a single value`)
    // The text as written, not what YAML reads into it: the password 0123 must not become the number 123.
    if (value.value !== null) settings[name] = value.source ?? String(value.value)
  }
  return settings
}

export function loadConfig(source: Record<string, string | undefined> = process.env) {
  // The file is dockgui.yml in the data folder, which is therefore the one setting it cannot hold. It wins over the environment.
  const dataDir = env.shape.DOCKGUI_DATA_DIR.parse(source.DOCKGUI_DATA_DIR || undefined)
  const merged = { ...source, ...readSettingsFile(path.join(dataDir, FILE)) }
  // A variable set to nothing in a compose file means "not set", and so does "" in the settings file.
  const set = Object.fromEntries(Object.entries(merged).filter(([k, v]) => k.startsWith('DOCKGUI_') && v !== undefined && v !== ''))
  const e = env.parse(set)
  const fail = (message: string): never => {
    throw new Error(message)
  }
  const oidc = e.DOCKGUI_OIDC_ISSUER
    ? {
        issuer: e.DOCKGUI_OIDC_ISSUER,
        clientId: e.DOCKGUI_OIDC_CLIENT_ID ?? fail('DOCKGUI_OIDC_CLIENT_ID is required when DOCKGUI_OIDC_ISSUER is set'),
        clientSecret: e.DOCKGUI_OIDC_CLIENT_SECRET,
        group: e.DOCKGUI_OIDC_GROUP,
        groupClaim: e.DOCKGUI_OIDC_GROUP_CLAIM,
        redirectUri:
          (e.DOCKGUI_PUBLIC_URL ?? fail('DOCKGUI_PUBLIC_URL is required when DOCKGUI_OIDC_ISSUER is set')).replace(/\/$/, '') + '/auth/oidc/callback',
      }
    : null
  if (e.DOCKGUI_HIDE_LOCAL_LOGIN && !oidc) fail('DOCKGUI_HIDE_LOCAL_LOGIN needs OIDC to be configured, or nobody could sign in')
  const mqtt = e.DOCKGUI_MQTT_URL
    ? { url: e.DOCKGUI_MQTT_URL, username: e.DOCKGUI_MQTT_USERNAME, password: e.DOCKGUI_MQTT_PASSWORD, install: e.DOCKGUI_MQTT_INSTALL }
    : null
  if (!mqtt && (e.DOCKGUI_MQTT_INSTALL || e.DOCKGUI_MQTT_USERNAME || e.DOCKGUI_MQTT_PASSWORD)) fail('The DOCKGUI_MQTT_* settings need DOCKGUI_MQTT_URL, the address of the broker')
  return {
    stacksDir: path.resolve(e.DOCKGUI_STACKS_DIR),
    dataDir: path.resolve(e.DOCKGUI_DATA_DIR),
    port: e.DOCKGUI_PORT,
    publicUrl: e.DOCKGUI_PUBLIC_URL?.replace(/\/$/, '') ?? null,
    oidc,
    hideLocalLogin: e.DOCKGUI_HIDE_LOCAL_LOGIN,
    adminPasswordHash: e.DOCKGUI_ADMIN_PASSWORD_HASH ?? null,
    updateCheckHours: e.DOCKGUI_UPDATE_CHECK_HOURS,
    hideStoppedUpdates: e.DOCKGUI_UPDATE_HIDE_STOPPED,
    mqtt,
    version: e.DOCKGUI_VERSION,
  }
}
