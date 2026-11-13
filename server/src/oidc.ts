// OIDC login: authorization-code flow with PKCE against any provider's discovery document.
import * as client from 'openid-client'
import type { Config } from './config.ts'

/** A refusal whose message is meant for the person signing in. */
export class OidcDenied extends Error {}

export type Oidc = ReturnType<typeof createOidc>

export function createOidc(cfg: NonNullable<Config['oidc']>) {
  // Discover on first use, not at startup: the provider may itself be a stack DockGUI has yet to start.
  let discovered: Promise<client.Configuration> | undefined
  const configuration = () =>
    (discovered ??= client
      .discovery(
        new URL(cfg.issuer),
        cfg.clientId,
        cfg.clientSecret,
        undefined,
        cfg.issuer.startsWith('http://') ? { execute: [client.allowInsecureRequests] } : undefined,
      )
      .catch((e) => {
        discovered = undefined
        throw e
      }))

  return {
    /** Where to send the browser, and what to remember until it comes back. */
    async start() {
      const config = await configuration()
      const verifier = client.randomPKCECodeVerifier()
      const state = client.randomState()
      const url = client.buildAuthorizationUrl(config, {
        redirect_uri: cfg.redirectUri,
        scope: 'openid profile email',
        code_challenge: await client.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
        state,
      })
      return { url: url.href, state, verifier }
    },

    /** Exchange the code for tokens, check the group, and return the user's name. */
    async finish(callback: URL, remembered: { state: string; verifier: string }): Promise<string> {
      const config = await configuration()
      const tokens = await client.authorizationCodeGrant(config, callback, {
        pkceCodeVerifier: remembered.verifier,
        expectedState: remembered.state,
      })
      let claims: Record<string, unknown> = tokens.claims() ?? {}
      if (cfg.group) {
        // Some providers put groups only in the userinfo response.
        if (!(cfg.groupClaim in claims)) claims = { ...claims, ...(await client.fetchUserInfo(config, tokens.access_token, String(claims.sub))) }
        const value = claims[cfg.groupClaim]
        const groups = Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
        if (!groups.includes(cfg.group)) throw new OidcDenied(`Your account is not in the "${cfg.group}" group.`)
      }
      return String(claims.preferred_username ?? claims.name ?? claims.email ?? claims.sub)
    },
  }
}
