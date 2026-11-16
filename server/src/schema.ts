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

/** How a stack is deployed: as a Compose project or as a swarm stack. */
export const mode = z.enum(['compose', 'swarm'])
export type Mode = z.infer<typeof mode>

/** A container of a Compose service, or a task of a swarm service. */
export const instance = z.object({
  id: z.string(), // container ID, or task ID in swarm
  container: z.string().nullable(), // the container on this host, if there is one: logs and exec need it
  name: z.string(), // container name, or "web.1" for a task
  state: z.string(), // Docker's: running, exited, restarting, … and for tasks also pending, preparing, failed, shutdown
  status: z.string(), // Docker's own wording ("Up 6 days"), or a task's message or error
  since: z.string().nullable(), // when a task entered its state; null for containers
  node: z.string().nullable(), // host name of the swarm node; null for containers
})
export type Instance = z.infer<typeof instance>

export const service = z.object({
  name: z.string(),
  image: z.string(),
  ports: z.array(z.number()), // published host ports
  replicas: z.number().nullable(), // wanted replicas of a replicated swarm service; null otherwise
  // Whether the registry has something newer under the same tag. Null for a service that runs nothing.
  update: z
    .object({
      status: z.enum(['available', 'current', 'failed', 'unchecked', 'skipped']),
      image: z.string(), // the reference that is tracked: "nginx:alpine"
      detail: z.string(), // why it was skipped, or what went wrong
      installed: z.string().nullable(), // digest of the image in use
      latest: z.string().nullable(), // digest the tag points to in the registry
      checkedAt: z.number().nullable(),
    })
    .nullable(),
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
  mode, // how it would be deployed next
  // Where the mode comes from. Anything but "marker" and "host" is a guess until the user deploys or confirms.
  modeSource: z.enum(['host', 'marker', 'running', 'keys', 'default']),
  deployedAs: mode.nullable(), // what Docker runs under this name right now
  status: z.enum(['running', 'partial', 'stopped', 'down']),
  running: z.number(), // services with at least one running instance
  updating: z.boolean(), // an update of this stack is queued or running
  services: z.array(service),
  warnings: z.array(z.string()),
})
export type Stack = z.infer<typeof stack>

/** Everything the stack list shows, sent again whenever any of it changes. */
export const snapshot = z.object({
  manager: z.boolean(), // this host is a swarm manager, so stacks can be deployed either way
  problem: z.string().nullable(), // Docker is not answering; status may be out of date
  updates: z.object({
    checking: z.boolean(), // a check of the registries is running right now
    checkedAt: z.number().nullable(), // when the last one finished
    everyHours: z.number(), // 0: only when asked
  }),
  stacks: z.array(stack),
})
export type Snapshot = z.infer<typeof snapshot>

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
export const createInput = hostInput.extend({ name: stackName, mode: mode.optional() })
export const modeInput = hostInput.extend({ stack: stackName, mode })
export const scaleInput = stackInput.extend({ service: z.string().min(1), replicas: z.number().int().min(0).max(1000) })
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
