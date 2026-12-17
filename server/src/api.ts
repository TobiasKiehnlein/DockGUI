// The tRPC router. `web` imports only its type. Every stack route carries a host ID.
import { on } from 'node:events'
import { initTRPC, tracked, TRPCError } from '@trpc/server'
import { hashPassword, type createAdmin, type createLimiter } from './auth.ts'
import { buildConfig, editSettings, parseSettings, readSettingsText, SECRET_SETTINGS, SETTING_NAMES, settingsPath, STARTUP_SETTINGS, writeSettingsText, type Config, type SettingName } from './config.ts'
import { EngineError, type Engine } from './engine/index.ts'
import { CLEANUPS } from './engine/objects.ts'
import * as s from './schema.ts'
import type { ActivityEvent, Snapshot, User } from './schema.ts'

export type * from './schema.ts'

export type App = {
  config: Config
  hosts: { local: Engine }
  admin: ReturnType<typeof createAdmin>
  limiter: ReturnType<typeof createLimiter>
  reload?: () => Promise<void> // read the settings file again, now
}

/** What the settings page shows: the file as it is on disk, without its secrets, and how it differs from what runs. */
function settingsView(app: App) {
  const file = settingsPath(app.config.dataDir)
  let onDisk: ReturnType<typeof parseSettings> = {}
  let problem: string | null = null
  try {
    onDisk = parseSettings(readSettingsText(app.config.dataDir), file)
    buildConfig(onDisk)
  } catch (e) {
    problem = (e as Error).message // edited by hand into something that cannot be used; DockGUI runs on with what it had
  }
  const running = app.config.settings
  return {
    file,
    values: Object.fromEntries(SETTING_NAMES.map((name) => [name, SECRET_SETTINGS.includes(name) ? null : (onDisk[name] ?? null)])) as Record<SettingName, string | null>,
    secretsSet: SECRET_SETTINGS.filter((name) => onDisk[name] !== undefined),
    problem,
    // Written, but not what runs: these are read only when DockGUI starts.
    restartNeeded: problem ? [] : STARTUP_SETTINGS.filter((name) => onDisk[name] !== running[name]),
  }
}

export type Context = {
  app: App
  user: User | null
  startSession: (user: User) => void
  endSession: () => void
}

const t = initTRPC.context<Context>().create({
  // Proxies drop idle connections; a ping every 5 s keeps the streams open. A browser that hears
  // nothing for 15 s reconnects, so an open page recovers soon after DockGUI itself restarts.
  sse: { ping: { enabled: true, intervalMs: 5_000 }, client: { reconnectAfterInactivityMs: 15_000 } },
})

/** Turn the engine's own errors into the matching HTTP status. */
const engineErrors = t.middleware(async ({ next }) => {
  const result = await next()
  if (!result.ok && result.error.cause instanceof EngineError)
    throw new TRPCError({ code: result.error.cause.code, message: result.error.cause.message })
  return result
})

const open = t.procedure
const signedIn = t.procedure.use(engineErrors).use(({ ctx, next }) => {
  if (!ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Sign in first' })
  return next({ ctx: { user: ctx.user } })
})
const onHost = signedIn.input(s.hostInput).use(({ ctx, input, next }) => next({ ctx: { engine: ctx.app.hosts[input.host] } }))

export const appRouter = t.router({
  auth: t.router({
    state: open.query(async ({ ctx }) => ({
      user: ctx.user,
      oidc: !!ctx.app.config.oidc,
      local: ctx.app.config.hideLocalLogin ? ('hidden' as const) : (await ctx.app.admin.needsSetup()) ? ('setup' as const) : ('login' as const),
      version: ctx.user ? ctx.app.config.version : null, // which build this is; not told to strangers
    })),

    /** Local admin. If no password exists yet, this first login sets it. */
    login: open.input(s.loginInput).mutation(async ({ ctx, input }) => {
      const { admin, limiter, config } = ctx.app
      if (config.hideLocalLogin) throw new TRPCError({ code: 'FORBIDDEN', message: 'Local login is switched off' })
      const wait = limiter.wait()
      if (wait) throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: `Too many attempts. Try again in ${Math.ceil(wait / 1000)} seconds.` })
      if ((await admin.needsSetup()) && input.password.length < 8)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Choose a password of at least 8 characters' })
      if (!(await admin.login(input.password))) {
        limiter.fail()
        throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Wrong password' })
      }
      const user: User = { name: 'admin', via: 'local' }
      ctx.startSession(user)
      return user
    }),

    logout: open.mutation(({ ctx }) => ctx.endSession()),
  }),

  stacks: t.router({
    list: onHost.query(({ ctx }) => ctx.engine.stacks()),

    /** The whole list and what the host can do, again on every change on disk or in Docker. */
    watch: onHost.subscription(async function* ({ ctx, signal }): AsyncGenerator<Snapshot> {
      yield* ctx.engine.watch(signal!)
    }),

    files: onHost.input(s.stackInput).query(({ ctx, input }) => ctx.engine.files(input.stack)),
    create: onHost.input(s.createInput).mutation(({ ctx, input }) => ctx.engine.create(input.name, input.mode)),
    /** Choose compose or swarm for a stack that is down, or confirm a guessed mode. Swarm managers only. */
    setMode: onHost.input(s.modeInput).mutation(({ ctx, input }) => ctx.engine.setMode(input.stack, input.mode, ctx.user.name)),
    /** Have every update check followed by an update of this stack, or stop that. */
    setAutoUpdate: onHost.input(s.autoUpdateInput).mutation(({ ctx, input }) => ctx.engine.setAutoUpdate(input.stack, input.enabled)),
    scale: onHost.input(s.scaleInput).mutation(({ ctx, input }) => ctx.engine.scale(input.stack, input.service, input.replicas, ctx.user.name)),
    save: onHost.input(s.saveInput).mutation(({ ctx, input }) => ctx.engine.save(input.stack, input, ctx.user.name)),
    /** Save, validate, and deploy if valid. The deploy itself is followed in the activity stream. */
    deploy: onHost.input(s.saveInput).mutation(({ ctx, input }) => ctx.engine.deploy(input.stack, input, ctx.user.name)),
    run: onHost.input(s.actionInput).mutation(({ ctx, input }) => ctx.engine.act(input.stack, input.action, ctx.user.name)),
    delete: onHost.input(s.deleteInput).mutation(({ ctx, input }) => ctx.engine.remove(input.stack, input.confirm, ctx.user.name)),
  }),

  logs: t.router({
    history: onHost.input(s.logHistoryInput).query(({ ctx, input }) => ctx.engine.logHistory(input.stack, input)),

    /** Batches of new lines. The event ID is the newest timestamp, so a reconnect resumes there. */
    follow: onHost.input(s.logFollowInput).subscription(async function* ({ ctx, input, signal }) {
      for await (const batch of ctx.engine.followLogs(input.stack, input.lastEventId ?? null, signal!)) yield tracked(batch.at(-1)!.ts, batch)
    }),
  }),

  /** Images, volumes and networks of the host: what is there, who uses it, and removing what nothing uses. */
  objects: t.router({
    images: onHost.query(({ ctx }) => ctx.engine.objects.images()),
    volumes: onHost.query(({ ctx }) => ctx.engine.objects.volumes()),
    networks: onHost.query(({ ctx }) => ctx.engine.objects.networks()),
    /** Docker's totals. Apart from the lists, because measuring can take long. */
    imageUsage: onHost.query(({ ctx }) => ctx.engine.objects.imageUsage()),
    volumeUsage: onHost.query(({ ctx }) => ctx.engine.objects.volumeUsage()),
    /** The command behind each cleanup button, so a dialog can show exactly what will run. */
    cleanups: onHost.query(() => CLEANUPS),
    /** Both return at once; the command is followed in the activity stream. */
    remove: onHost.input(s.removeObjectInput).mutation(({ ctx, input }) => ctx.engine.objects.remove(input.kind, input.id, input.confirm ?? '', ctx.user.name)),
    cleanUp: onHost.input(s.cleanUpInput).mutation(({ ctx, input }) => ctx.engine.objects.cleanUp(input.kind, ctx.user.name)),
  }),

  /** DockGUI's own settings: the file dockgui.yml in the data folder, and nothing else. */
  settings: t.router({
    get: signedIn.query(({ ctx }) => settingsView(ctx.app)),

    /** Change lines of the file. Nothing is written unless the whole file can be used afterwards. */
    save: signedIn.input(s.settingsInput).mutation(async ({ ctx, input }) => {
      const { dataDir } = ctx.app.config
      const changes = { ...input.changes, ...(input.adminPassword ? { admin_password_hash: await hashPassword(input.adminPassword) } : {}) }
      try {
        const text = editSettings(readSettingsText(dataDir), changes)
        buildConfig(parseSettings(text))
        writeSettingsText(dataDir, text)
      } catch (e) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: (e as Error).message })
      }
      await ctx.app.reload?.()
      return settingsView(ctx.app)
    }),
  }),

  updates: t.router({
    /** Ask the registries now, and update the stacks set to update themselves. Returns at once; the result arrives with the stack list. */
    check: onHost.mutation(({ ctx }) => void ctx.engine.checkUpdates().catch(() => {})),
  }),

  activity: t.router({
    /** Everything the command runner remembers, then each change as it happens. */
    watch: onHost.subscription(async function* ({ ctx, signal }): AsyncGenerator<ActivityEvent> {
      const events = on(ctx.engine.activity.events, 'activity', { signal })
      yield { type: 'snapshot', commands: ctx.engine.activity.list() }
      try {
        for await (const [event] of events) yield event as ActivityEvent
      } catch (e) {
        if (!signal?.aborted) throw e
      }
    }),
  }),
})

export type AppRouter = typeof appRouter
