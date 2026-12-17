// What the whole app shares: who is signed in, which stack is open, and the two live streams.
import { computed, reactive, ref } from 'vue'
import { api, HOST, whenSignedOut, type ActivityEvent, type Command, type Stack } from './api.ts'

// ---- session ----

export type Auth = Awaited<ReturnType<typeof api.auth.state.query>>
export const auth = ref<Auth | null>(null) // null while loading

export async function loadAuth() {
  auth.value = await api.auth.state.query()
  if (auth.value.user) connect()
  else disconnect()
}
whenSignedOut(() => {
  if (auth.value?.user) void loadAuth()
})

// ---- route: "/", "/stack/<name>", one of the pages about the host ("/images", "/volumes", "/networks"), or "/settings" ----

export const path = ref(location.pathname)
/** Return false to keep the user where they are (unsaved edits). */
export const leaveGuards = new Set<() => boolean>()
const mayLeave = () => [...leaveGuards].every((ok) => ok())

export function go(to: string, opts: { replace?: boolean; force?: boolean } = {}) {
  if (to === path.value || (!opts.force && !mayLeave())) return
  history[opts.replace ? 'replaceState' : 'pushState'](null, '', to)
  path.value = to
}
addEventListener('popstate', () => {
  if (mayLeave()) path.value = location.pathname
  else history.pushState(null, '', path.value) // stay
})

export const selectedName = computed(() => {
  const name = /^\/stack\/([^/]+)$/.exec(path.value)?.[1]
  return name ? decodeURIComponent(name) : null
})
export const stackPath = (name: string) => `/stack/${encodeURIComponent(name)}`
/** What the host holds besides stacks. Each has a page of its own. */
export const PAGES = ['images', 'volumes', 'networks'] as const
export type Page = (typeof PAGES)[number]
export const page = computed(() => PAGES.find((p) => path.value === `/${p}`) ?? null)
/** DockGUI's own settings have a page too. */
export const SETTINGS = '/settings'

// ---- live data ----

export const stacks = ref<Stack[] | null>(null) // null until the first snapshot
/** What this host can do: on a swarm manager a stack is deployed with compose or as a swarm stack. */
export const host = ref({ manager: false, problem: null as string | null, updates: { checking: false, checkedAt: null as number | null, everyHours: 0 } })
/** How many services of a stack have a newer image waiting in their registry. */
export const updatesFor = (stack: Stack) => stack.services.filter((s) => s.update?.status === 'available').length
export const commands = ref<Command[]>([])
export const reconnecting = ref(false)
export const now = ref(Date.now()) // ticks, so "2 minutes ago" and running timers stay current
setInterval(() => (now.value = Date.now()), 1000)

function onActivity(event: ActivityEvent) {
  if (event.type === 'snapshot') commands.value = event.commands
  else if (event.type === 'start') commands.value = [...commands.value, event.command].slice(-200)
  else {
    const command = commands.value.find((c) => c.id === event.id)
    if (!command) return
    if (event.type === 'output') command.output = (command.output + event.data).slice(-200_000)
    else Object.assign(command, { exitCode: event.exitCode, endedAt: event.endedAt })
  }
}

let streams: { unsubscribe(): void }[] = []
function connect() {
  disconnect()
  streams = [
    api.stacks.watch.subscribe(
      { host: HOST },
      {
        onData(snapshot) {
          stacks.value = snapshot.stacks
          host.value = { manager: snapshot.manager, problem: snapshot.problem, updates: snapshot.updates }
        },
        onConnectionStateChange: (s) => (reconnecting.value = s.state === 'connecting' && !!s.error),
      },
    ),
    api.activity.watch.subscribe({ host: HOST }, { onData: onActivity }),
  ]
}
function disconnect() {
  for (const s of streams) s.unsubscribe()
  streams = []
  stacks.value = null
  commands.value = []
}

/** A stack is busy while one of its commands runs. `null` stands for the host: commands that belong to no stack. */
export const isBusy = (stack: string | null) => commands.value.some((c) => c.stack === stack && c.endedAt === null)
export const lastCommand = (stack: string | null) => commands.value.findLast((c) => c.stack === stack)

// ---- the activity drawer ----

export const drawer = reactive({ open: false, stack: null as string | null, focus: null as number | null })
export function openDrawer(stack: string | null, focus: number | null = null) {
  Object.assign(drawer, { open: true, stack, focus })
}
