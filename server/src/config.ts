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
  return {
    stacksDir: path.resolve(e.DOCKGUI_STACKS_DIR),
    dataDir: path.resolve(e.DOCKGUI_DATA_DIR),
    port: e.DOCKGUI_PORT,
    publicUrl: e.DOCKGUI_PUBLIC_URL?.replace(/\/$/, '') ?? null,
    oidc,
    hideLocalLogin: e.DOCKGUI_HIDE_LOCAL_LOGIN,
    adminPasswordHash: e.DOCKGUI_ADMIN_PASSWORD_HASH ?? null,
    version: e.DOCKGUI_VERSION,
  }
}
