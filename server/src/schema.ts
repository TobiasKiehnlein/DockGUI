// The single definition of every input and event. Types are inferred from these schemas;
// nothing here knows about HTTP.
import { z } from 'zod'

/** Only `local` exists today. Every route carries it so an agent can be added later. */
export const hostId = z.literal('local')

/** Compose's own rule for project names, so the folder name is the project name. */
export const stackName = z
  .string()
  .max(63)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Use lowercase letters, digits, - and _, starting with a letter or digit')

export const instance = z.object({
  id: z.string(),
  name: z.string(),
  state: z.string(), // Docker's: running, exited, restarting, paused, created, dead
  status: z.string(), // Docker's own wording: "Up 6 days", "Exited (0) 3 minutes ago"
  ports: z.array(z.number()), // published host ports
})
export type Instance = z.infer<typeof instance>

export const service = z.object({
  name: z.string(),
  image: z.string(),
  instances: z.array(instance),
})
export type Service = z.infer<typeof service>

export const stack = z.object({
  name: z.string(),
  managed: z.boolean(), // has a folder in the stacks directory
  self: z.boolean(), // DockGUI's own stack
  dir: z.string().nullable(),
  composeFile: z.string().nullable(),
  version: z.string().nullable(), // changes whenever the files change on disk
  status: z.enum(['running', 'partial', 'stopped', 'down']),
  running: z.number(), // services with at least one running instance
  services: z.array(service),
  warnings: z.array(z.string()),
})
export type Stack = z.infer<typeof stack>

export const stackFiles = z.object({
  composeFile: z.string(),
  compose: z.string(),
  env: z.string(),
  version: z.string(),
})
export type StackFiles = z.infer<typeof stackFiles>

export const validation = z.object({
  ok: z.boolean(),
  message: z.string(),
  line: z.number().optional(),
})
export type Validation = z.infer<typeof validation>

export const command = z.object({
  id: z.number(),
  stack: z.string().nullable(),
  cwd: z.string(),
  argv: z.array(z.string()),
  envNames: z.array(z.string()), // names from .env, never values
  user: z.string(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  exitCode: z.number().nullable(),
  output: z.string(),
})
export type Command = z.infer<typeof command>

export const activityEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('snapshot'), commands: z.array(command) }),
  z.object({ type: z.literal('start'), command }),
  z.object({ type: z.literal('output'), id: z.number(), data: z.string() }),
  z.object({ type: z.literal('end'), id: z.number(), exitCode: z.number(), endedAt: z.number() }),
])
export type ActivityEvent = z.infer<typeof activityEvent>

export const logLine = z.object({
  ts: z.string(), // Docker's fixed-width UTC timestamp, so string order is time order
  service: z.string(),
  instance: z.string(),
  text: z.string(),
  err: z.boolean(),
})
export type LogLine = z.infer<typeof logLine>

export const user = z.object({ name: z.string(), via: z.enum(['local', 'oidc']) })
export type User = z.infer<typeof user>

// ---- inputs ----

export const hostInput = z.object({ host: hostId })
export const stackInput = hostInput.extend({ stack: z.string().min(1) })
export const createInput = hostInput.extend({ name: stackName })
export const saveInput = hostInput.extend({ stack: stackName, compose: z.string(), env: z.string() })
export const actionInput = stackInput.extend({ action: z.enum(['start', 'stop', 'restart', 'update']) })
export const deleteInput = hostInput.extend({ stack: stackName, confirm: z.string() })
export const logHistoryInput = stackInput.extend({
  before: z.string().optional(), // timestamp of the oldest line the browser has
  loaded: z.number().int().min(0).max(200_000).default(0), // how many lines it has
  limit: z.number().int().min(1).max(5000).default(1000),
})
export const logFollowInput = stackInput.extend({ lastEventId: z.string().nullish() })
export const loginInput = z.object({ password: z.string().min(1).max(1024) })
