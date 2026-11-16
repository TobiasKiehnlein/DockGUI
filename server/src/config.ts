// Every setting is an environment variable. The names here are the fixed ones.
import path from 'node:path'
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
  // Setting the broker's address turns MQTT on: mqtt://host:1883, or mqtts:// for TLS.
  DOCKGUI_MQTT_URL: z.url({ protocol: /^(mqtts?|wss?)$/ }).optional(),
  DOCKGUI_MQTT_USERNAME: z.string().optional(),
  DOCKGUI_MQTT_PASSWORD: z.string().optional(),
  DOCKGUI_MQTT_INSTALL: flag, // let Home Assistant start an update
  DOCKGUI_VERSION: z.string().default('dev'), // not a setting: the image build writes it (see the Dockerfile)
})

export type Config = ReturnType<typeof loadConfig>

export function loadConfig(source: Record<string, string | undefined> = process.env) {
  // A variable set to nothing in a compose file means "not set".
  const set = Object.fromEntries(Object.entries(source).filter(([k, v]) => k.startsWith('DOCKGUI_') && v !== undefined && v !== ''))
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
    mqtt,
    version: e.DOCKGUI_VERSION,
  }
}
