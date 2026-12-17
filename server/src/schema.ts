// The single definition of every input and event. Types are inferred from these schemas;
// nothing here knows about HTTP.
import { z } from 'zod'
import { SETTING_NAMES } from './config.ts'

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
      // hidden: available, but the stack is stopped and DockGUI was told not to show the updates of stopped stacks
      status: z.enum(['available', 'hidden', 'current', 'failed', 'unchecked', 'skipped']),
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
  autoUpdate: z.boolean(), // every update check is followed by an update, if it found a newer image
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

// ---- images, volumes and networks ----

/** The cleanup buttons. Each is one `docker … prune` command. */
export const pruneKind = z.enum(['images-dangling', 'images-unused', 'build-cache', 'volumes', 'networks'])
export type PruneKind = z.infer<typeof pruneKind>

/** A container that holds on to an image, a volume or a network; for a swarm network also a service. */
export const holder = z.object({
  name: z.string(),
  stack: z.string().nullable(),
  running: z.boolean(), // a stopped container holds on as well, except to a network when Docker cleans up
  service: z.boolean(),
})
export type Holder = z.infer<typeof holder>

// What the three kinds share.
const held = {
  usedBy: z.array(holder),
  remove: z.array(z.string()).nullable(), // the command that removes it; null if DockGUI does not offer that
  prunedBy: z.array(pruneKind), // the cleanups that would take it, as Docker decides
}
export const image = z.object({
  id: z.string(), // "sha256:…"
  tags: z.array(z.string()),
  repos: z.array(z.string()), // where it was pulled from; all there is to show for an image without a tag
  dangling: z.boolean(), // what Docker calls dangling
  size: z.number(),
  created: z.number(),
  ...held,
})
export type Image = z.infer<typeof image>
export const volume = z.object({
  name: z.string(),
  driver: z.string(),
  created: z.number().nullable(),
  stack: z.string().nullable(), // from the labels of Compose and `docker stack`, so known without a container
  anonymous: z.boolean(),
  ...held,
})
export type Volume = z.infer<typeof volume>
export const network = z.object({
  id: z.string(),
  name: z.string(),
  driver: z.string(),
  scope: z.string(), // "local" or "swarm"
  subnets: z.array(z.string()),
  created: z.number().nullable(),
  stack: z.string().nullable(),
  builtin: z.boolean(), // one of Docker's own: bridge, host, none, ingress, docker_gwbridge
  ...held,
})
export type Network = z.infer<typeof network>

/** Docker's own figures, in bytes. */
export const usage = z.object({ total: z.number(), reclaimable: z.number() })
export type Usage = z.infer<typeof usage>

export const user = z.object({ name: z.string(), via: z.enum(['local', 'oidc']) })
export type User = z.infer<typeof user>

// ---- inputs ----

export const hostInput = z.object({ host: hostId })
export const stackInput = hostInput.extend({ stack: z.string().min(1) })
export const createInput = hostInput.extend({ name: stackName, mode: mode.optional() })
export const modeInput = hostInput.extend({ stack: stackName, mode })
export const autoUpdateInput = hostInput.extend({ stack: stackName, enabled: z.boolean() })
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
// An image ID ("sha256:…"), a volume name or a network ID. It is looked up in Docker's own list and
// never handed to the CLI as it came, but it must not be readable as an option or a path all the same.
const objectRef = z.string().max(255).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/, 'Not the ID or name of an image, volume or network')
export const removeObjectInput = hostInput.extend({
  kind: z.enum(['image', 'volume', 'network']),
  id: objectRef,
  confirm: z.string().optional(), // the volume's name, typed
})
export const cleanUpInput = hostInput.extend({ kind: pruneKind })
// A setting as it is written in dockgui.yml, on one line. null takes it back to its default.
export const settingsInput = z.object({
  changes: z.partialRecord(z.enum(SETTING_NAMES), z.string().max(2000).regex(/^[^\r\n]*$/, 'A setting is a single line').nullable()),
  adminPassword: z.string().min(8, 'Choose a password of at least 8 characters').max(1024).optional(), // stored as its hash
})
export const loginInput = z.object({ password: z.string().min(1).max(1024) })
