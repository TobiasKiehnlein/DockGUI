// The typed client. Only the *type* of the server's router is imported; nothing is declared twice.
import { createTRPCClient, httpBatchLink, httpSubscriptionLink, splitLink, type TRPCLink } from '@trpc/client'
import { observable } from '@trpc/server/observable'
import type { AppRouter } from 'dockgui-server'

export type { ActivityEvent, Command, Holder, Image, Instance, LogLine, Mode, Network, PruneKind, Service, Stack, Usage, User, Validation, Volume } from 'dockgui-server'

/** Only `local` exists today. */
export const HOST = 'local' as const

let onSignedOut = () => {}
export const whenSignedOut = (fn: () => void) => void (onSignedOut = fn)

/** A session can end at any time (expiry, restart with a new secret); send the user back to the login page. */
const watchSession: TRPCLink<AppRouter> =
  () =>
  ({ next, op }) =>
    observable((observer) =>
      next(op).subscribe({
        next: (value) => observer.next(value),
        complete: () => observer.complete(),
        error(e) {
          if (e.data?.code === 'UNAUTHORIZED' && op.path !== 'auth.login') onSignedOut()
          observer.error(e)
        },
      }),
    )

export const api = createTRPCClient<AppRouter>({
  links: [
    watchSession,
    splitLink({
      condition: (op) => op.type === 'subscription',
      true: httpSubscriptionLink({ url: '/trpc' }), // server-sent events
      false: httpBatchLink({ url: '/trpc' }),
    }),
  ],
})

export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))
