<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { api, HOST, messageOf, type Instance, type Mode, type Service, type Stack, type Validation } from '@/api.ts'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ago } from '@/lib/text.ts'
import { host, isBusy, lastCommand, leaveGuards, now, openDrawer, updatesFor } from '@/state.ts'
import ActivityLine from './ActivityLine.vue'
import EditorPane from './EditorPane.vue'
import LogPane from './LogPane.vue'

// xterm.js is loaded only when a terminal is opened.
const TerminalDialog = defineAsyncComponent(() => import('./TerminalDialog.vue'))

const props = defineProps<{ stack: Stack }>()
const name = props.stack.name // the component is keyed by stack, so this never changes

// ---- the files, for stacks that have a folder ----

const files = reactive({
  loaded: false,
  composeFile: props.stack.composeFile ?? 'compose.yaml',
  saved: { compose: '', env: '', version: '' }, // what is on disk, as far as we know
  compose: '',
  env: '',
  changedOnDisk: false,
  saving: false,
  validation: null as Validation | null,
  error: '',
})
const dirty = computed(() => files.loaded && (files.compose !== files.saved.compose || files.env !== files.saved.env))

async function load() {
  try {
    const f = await api.stacks.files.query({ host: HOST, stack: name })
    Object.assign(files, { loaded: true, composeFile: f.composeFile, saved: f, compose: f.compose, env: f.env, changedOnDisk: false, validation: null, error: '' })
  } catch (e) {
    files.error = messageOf(e)
  }
}
if (props.stack.managed) void load()

// Edited outside DockGUI: reload quietly, unless that would throw away what the user typed.
watch(
  () => props.stack.version,
  (version) => {
    if (!files.loaded || files.saving || version === files.saved.version) return
    if (dirty.value) files.changedOnDisk = true
    else void load()
  },
)
// The first load failed (the server was restarting, say): try again when the stack list is back.
watch(
  () => props.stack,
  () => {
    if (props.stack.managed && !files.loaded && files.error) void load()
  },
)
// A validation result describes the text it was run on.
watch(
  () => files.compose,
  (text) => {
    if (text !== files.saved.compose) files.validation = null
  },
)

/** Save, or save, validate and deploy. Validation never blocks the save itself. */
async function send(deploy: boolean) {
  const sent = { compose: files.compose, env: files.env }
  files.saving = true
  files.error = ''
  try {
    const result = await (deploy ? api.stacks.deploy : api.stacks.save).mutate({ host: HOST, stack: name, ...sent })
    files.saved = { ...sent, version: result.files.version }
    files.changedOnDisk = false
    files.validation = result.validation
  } catch (e) {
    files.error = messageOf(e)
  } finally {
    files.saving = false
  }
}

const guard = () => !dirty.value || confirm(`Discard the unsaved changes to ${name}?`)
const beforeUnload = (e: BeforeUnloadEvent) => dirty.value && e.preventDefault()
leaveGuards.add(guard)
addEventListener('beforeunload', beforeUnload)
onBeforeUnmount(() => {
  leaveGuards.delete(guard)
  removeEventListener('beforeunload', beforeUnload)
})

// ---- actions ----

const sending = ref(false)
const actionError = ref('')
const busy = computed(() => sending.value || files.saving || isBusy(name))
const locked = computed(() => busy.value || props.stack.self)
// DockGUI can replace itself from a helper container, but only as a Compose project whose file is in the stacks folder.
const canSelfUpdate = computed(() => props.stack.self && props.stack.managed && props.stack.deployedAs === 'compose')
const up = computed(() => props.stack.status === 'running' || props.stack.status === 'partial')

async function run(action: 'start' | 'stop' | 'restart' | 'update') {
  sending.value = true
  actionError.value = ''
  try {
    await api.stacks.run.mutate({ host: HOST, stack: name, action })
  } catch (e) {
    actionError.value = messageOf(e)
  } finally {
    sending.value = false
  }
}

/** Run a request and show its error next to the buttons. */
async function attempt(request: () => Promise<unknown>) {
  sending.value = true
  actionError.value = ''
  try {
    await request()
  } catch (e) {
    actionError.value = messageOf(e)
  } finally {
    sending.value = false
  }
}

// ---- compose or swarm (only a swarm manager has the choice) ----

/** What the buttons act on: what Docker runs now, or else how the stack would be deployed. */
const runsAs = computed(() => props.stack.deployedAs ?? props.stack.mode)
const guessed = computed(() => host.value.manager && props.stack.managed && props.stack.modeSource !== 'marker')
const guessReason = computed(
  () => ({ running: 'Docker already runs it this way', keys: 'the file uses keys only this mode understands', default: 'nothing says otherwise' })[props.stack.modeSource as 'running' | 'keys' | 'default'],
)
const canSwitch = computed(() => !locked.value && !up.value)
const modeHint = computed(() => (up.value ? 'Stop the stack before changing how it is deployed' : 'How this stack is deployed'))

const switching = ref(false) // asking before stopped Compose containers are removed
function setMode(mode: Mode, confirmed = false) {
  if (mode === props.stack.mode && !guessed.value) return
  // Stopped Compose containers are still there and have to go before the stack can be a swarm stack.
  if (mode !== props.stack.mode && props.stack.deployedAs === 'compose' && !confirmed) return void (switching.value = true)
  switching.value = false
  void attempt(() => api.stacks.setMode.mutate({ host: HOST, stack: name, mode }))
}

// ---- replicas of a swarm service ----

const wanted = reactive<Record<string, number>>({}) // typed but not applied yet, per service
const scale = (svc: Service) =>
  attempt(async () => {
    await api.stacks.scale.mutate({ host: HOST, stack: name, service: svc.name, replicas: wanted[svc.name]! })
    delete wanted[svc.name]
  })

const deleting = ref(false)
const typedName = ref('')
async function remove() {
  actionError.value = ''
  try {
    await api.stacks.delete.mutate({ host: HOST, stack: name, confirm: typedName.value })
    deleting.value = false
  } catch (e) {
    actionError.value = messageOf(e)
  }
}

// ---- status ----

const status = computed(() => {
  const s = props.stack
  if (s.status === 'running' || s.status === 'partial') return { tone: s.status === 'running' ? 'ok' : 'warn', text: `${s.running} of ${s.services.length} running` }
  return { tone: 'off', text: s.status === 'stopped' ? 'Stopped' : 'Not deployed' }
})

const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1) // Docker says "Less than a second"

const isSwarm = (svc: Service) => svc.replicas !== null || svc.instances.some((i) => i.node)

function serviceState(svc: Service): { tone: string; text: string; detail: string } {
  const all = svc.instances
  if (isSwarm(svc)) {
    // A swarm service is judged against what it should run, not against what happens to exist.
    const running = all.filter((i) => i.state === 'running').length
    const wants = svc.replicas ?? all.length
    if (!wants) return { tone: 'off', text: 'Scaled to 0', detail: '' }
    return { tone: running >= wants ? 'ok' : 'warn', text: `${running} of ${wants} running`, detail: '' }
  }
  if (!all.length) return { tone: 'off', text: 'Not created', detail: '' }
  if (all.length > 1) {
    const running = all.filter((i) => i.state === 'running').length
    return { tone: running === all.length ? 'ok' : running ? 'warn' : 'off', text: `${running} of ${all.length} running`, detail: '' }
  }
  const { state, status } = all[0]!
  if (state === 'running') {
    const detail = lower(status.replace(/^Up /, '').replace(/ \(.*\)$/, '')) // "6 days"
    if (status.includes('(unhealthy)')) return { tone: 'err', text: 'Unhealthy', detail }
    if (status.includes('(health: starting)')) return { tone: 'warn', text: 'Starting', detail }
    return { tone: 'ok', text: 'Running', detail }
  }
  const exited = /^Exited \((\d+)\) (.*)$/.exec(status)
  if (exited) return { tone: 'off', text: 'Exited', detail: `code ${exited[1]}, ${lower(exited[2]!)}` }
  return { tone: state === 'restarting' || state === 'paused' ? 'warn' : 'off', text: state.charAt(0).toUpperCase() + state.slice(1), detail: '' }
}
const portUrl = (port: number) => `http://${location.hostname}:${port}`

// ---- updates ----

const updates = computed(() => updatesFor(props.stack))
const short = (digest: string | null) => digest?.replace(/^sha256:/, '').slice(0, 12) ?? 'unknown'
/** What the last check found for a service, for the tooltip of its image and its badge. */
function updateNote(svc: Service): string {
  const u = svc.update
  if (!u) return ''
  const when = u.checkedAt ? ago(u.checkedAt, now.value) : ''
  if (u.status === 'available') return `The registry has a newer image for ${u.image} (${short(u.latest)}). This service runs ${short(u.installed)}. Checked ${when}.`
  if (u.status === 'hidden') return `The registry has a newer image for ${u.image} (${short(u.latest)}). It is not shown as an update while the stack is stopped. Checked ${when}.`
  if (u.status === 'current') return `Up to date with ${u.image}. Checked ${when}.`
  if (u.status === 'failed') return `Could not be checked: ${u.detail}. Tried ${when}.`
  if (u.status === 'skipped') return `Not checked for updates: ${u.detail}.`
  return 'Not checked for updates yet.'
}

const setAutoUpdate = (enabled: boolean) => attempt(() => api.stacks.setAutoUpdate.mutate({ host: HOST, stack: name, enabled }))

/** One line per instance: every swarm task with its node, and the containers of a scaled Compose service. */
const rows = (svc: Service) => (isSwarm(svc) || svc.instances.length > 1 ? svc.instances : [])
function instanceState(i: Instance): { tone: string; detail: string } {
  const tone = i.state === 'running' ? 'ok' : ['failed', 'rejected', 'orphaned', 'dead'].includes(i.state) ? 'err' : ['shutdown', 'complete', 'exited', 'created'].includes(i.state) ? 'off' : 'warn'
  if (!i.since) return { tone, detail: lower(i.status.replace(/^Up /, '')) } // a container: Docker's own wording
  const problem = tone === 'err' || i.state === 'pending' ? i.status : '' // why a task is not running
  return { tone, detail: [ago(Date.parse(i.since), now.value), problem].filter(Boolean).join(', ') }
}

// A terminal needs a container on this host. A swarm task on another node has none here.
const canExec = (svc: Service) => svc.instances.some((i) => i.state === 'running' && i.container)
const execHint = (svc: Service) =>
  canExec(svc)
    ? 'Terminal'
    : svc.instances.some((i) => i.state === 'running')
      ? 'Its tasks run on other nodes. A terminal there needs an agent on that node, which DockGUI does not have yet.'
      : 'A terminal needs a running container'

const terminal = ref<Service | null>(null)

// ---- activity ----

const last = computed(() => lastCommand(name))
// A command that fails while this stack is open should not go unnoticed. Validation errors show in the editor instead.
watch(
  () => last.value?.endedAt,
  (ended, before) => {
    const c = last.value
    if (c && ended && before === null && c.exitCode !== 0 && !c.argv.includes('config')) openDrawer(name, c.id)
  },
)
</script>

<template>
  <main class="detail">
    <header class="top">
      <div class="title">
        <h1>{{ stack.name }}</h1>
        <span class="pill" :class="status.tone">{{ status.text }}</span>
        <span v-if="stack.updating" class="pill warn">Updating…</span>
        <span
          v-else-if="updates"
          class="pill warn"
          :title="stack.managed ? 'The Update button pulls the new images and redeploys.' : 'DockGUI does not have this stack’s compose file, so it cannot update it. Update it where that file is.'"
        >
          {{ updates === 1 ? 'Update available' : `${updates} updates available` }}
        </span>
        <span v-if="stack.self" class="pill off">This tool</span>
        <span v-else-if="!stack.managed" class="pill off">Not managed by DockGUI</span>
        <template v-if="host.manager && stack.managed">
          <span class="seg" role="group" aria-label="Deploy as" :title="modeHint">
            <button :aria-pressed="stack.mode === 'compose'" :disabled="!canSwitch" @click="setMode('compose')">Compose</button>
            <button :aria-pressed="stack.mode === 'swarm'" :disabled="!canSwitch" @click="setMode('swarm')">Swarm</button>
          </span>
          <span v-if="guessed" class="dim text-[12.5px]">
            Guessed: {{ guessReason }}.
            <button class="link" :disabled="locked" title="Keep this mode. It is also settled when you deploy." @click="setMode(stack.mode)">Confirm</button>
          </span>
        </template>
        <span v-else-if="host.manager && stack.mode === 'swarm'" class="pill off">Swarm stack</span>
        <p class="path" :title="stack.dir ?? undefined">{{ stack.dir ?? 'Started outside the stacks folder' }}</p>
      </div>
      <div class="actions" :title="stack.self ? 'DockGUI can update itself, but not stop, restart or redeploy itself. Use the docker CLI on the host for those.' : undefined">
        <template v-if="stack.managed">
          <button class="btn quiet" :disabled="locked" @click="((typedName = ''), (deleting = true))">Delete</button>
          <button class="btn" :disabled="locked || !up" :title="runsAs === 'swarm' ? 'Remove the stack from the swarm. The files stay.' : undefined" @click="run('stop')">Stop</button>
          <button class="btn" :disabled="locked || stack.status === 'down'" @click="run('restart')">Restart</button>
          <!-- One control: the button updates now, the switch has every update check do it. -->
          <span class="update">
            <button
              class="btn"
              :disabled="canSelfUpdate ? busy : locked"
              :title="canSelfUpdate ? 'Pull the image, then replace DockGUI from a helper container. This page reconnects after a few seconds.' : stack.mode === 'swarm' ? 'Deploy again and look the images up afresh' : 'Pull the images, then deploy'"
              @click="run('update')"
            >
              Update
            </button>
            <!-- Only where DockGUI can update: itself only as a Compose project. -->
            <button
              v-if="!stack.self || canSelfUpdate"
              class="switch"
              role="switch"
              :aria-checked="stack.autoUpdate"
              :disabled="sending"
              :title="
                stack.autoUpdate
                  ? 'On: when an update check finds a newer image, DockGUI pulls and redeploys this stack by itself. Not while the stack is stopped.'
                  : 'Off: updates wait for the Update button. Switch on to have DockGUI update this stack by itself whenever an update check finds a newer image.'
              "
              @click="setAutoUpdate(!stack.autoUpdate)"
            >
              Auto-update<i></i>
            </button>
          </span>
          <button class="btn primary" :disabled="locked || !files.loaded" title="Save, validate and deploy" @click="send(true)">Deploy</button>
        </template>
        <!-- Without its file, a swarm stack that was removed could not be started again: only restart is offered. -->
        <button v-else-if="runsAs === 'swarm'" class="btn" :disabled="locked" title="Restart every service. Stopping is not offered: without its file, DockGUI could not start the stack again." @click="run('restart')">Restart</button>
        <template v-else>
          <button class="btn" :disabled="locked || stack.status === 'running'" @click="run('start')">Start</button>
          <button class="btn" :disabled="locked || !up" @click="run('stop')">Stop</button>
          <button class="btn" :disabled="locked" @click="run('restart')">Restart</button>
        </template>
      </div>
    </header>

    <div v-for="w in stack.warnings" :key="w" class="card notice" role="status"><span class="pill warn">Check</span><span>{{ w }}</span></div>
    <div v-if="actionError" class="card notice" role="alert"><span class="pill err">Error</span><span>{{ actionError }}</span></div>

    <section v-if="stack.services.length" class="services" aria-label="Services">
      <article v-for="svc in stack.services" :key="svc.name" class="card svc">
        <div class="svc-top">
          <span class="svc-name">{{ svc.name }}</span>
          <span v-if="svc.update?.status === 'available'" class="pill warn" :title="updateNote(svc)">Update available</span>
          <span v-else-if="svc.update?.status === 'failed'" class="pill off" :title="updateNote(svc)">Check failed</span>
          <button class="chip-icon" :disabled="!canExec(svc)" :aria-label="`Open a terminal in ${svc.name}`" :title="execHint(svc)" @click="terminal = svc">
            <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3" /><path d="m7 9 3 3-3 3M13 15h4" /></svg>
          </button>
        </div>
        <div class="svc-image" :title="[svc.image, updateNote(svc)].filter(Boolean).join('\n')">{{ svc.image || 'Built from source' }}</div>
        <div class="svc-foot">
          <span class="pill" :class="serviceState(svc).tone">{{ serviceState(svc).text }}</span>
          <span class="dim">{{ serviceState(svc).detail }}</span>
          <a v-for="port in svc.ports" :key="port" :href="portUrl(port)" target="_blank" rel="noopener">Port {{ port }}</a>
          <form v-if="svc.replicas !== null && stack.managed" class="replicas push" title="Runs docker service scale. The next deploy sets it back to what the compose file says." @submit.prevent="scale(svc)">
            <label class="dim" :for="`replicas-${svc.name}`">Replicas</label>
            <input :id="`replicas-${svc.name}`" class="textbox" type="number" min="0" max="1000" :value="wanted[svc.name] ?? svc.replicas" :disabled="locked" @input="wanted[svc.name] = ($event.target as HTMLInputElement).valueAsNumber" />
            <button v-if="wanted[svc.name] !== undefined && wanted[svc.name] !== svc.replicas" class="btn small" :disabled="locked || !Number.isInteger(wanted[svc.name]) || wanted[svc.name]! < 0">Scale</button>
          </form>
        </div>
        <ul v-if="rows(svc).length" class="tasks" :aria-label="`Instances of ${svc.name}`">
          <li v-for="i in rows(svc)" :key="i.id">
            <span class="task-name" :title="i.name">{{ i.name }}</span>
            <span v-if="i.node" class="dim" :title="i.container ? 'On the node DockGUI runs on' : 'On another node'">on {{ i.node }}</span>
            <span class="pill" :class="instanceState(i).tone">{{ i.state }}</span>
            <span class="dim task-detail" :title="instanceState(i).detail">{{ instanceState(i).detail }}</span>
          </li>
        </ul>
      </article>
    </section>

    <section class="work" :class="{ single: !stack.managed }">
      <EditorPane
        v-if="stack.managed"
        v-model:compose="files.compose"
        v-model:env="files.env"
        :compose-file="files.composeFile"
        :dirty="dirty"
        :saving="files.saving"
        :changed-on-disk="files.changedOnDisk"
        :validation="files.validation"
        :error="files.error"
        @save="dirty && send(false)"
        @reload="load"
        @keep="((files.saved.version = stack.version ?? ''), (files.changedOnDisk = false))"
      />
      <LogPane :stack="stack" />
    </section>

    <ActivityLine :stack="name" />

    <TerminalDialog v-if="terminal" :service="terminal" @close="terminal = null" />

    <Dialog v-model:open="switching">
      <DialogContent class="sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle class="text-lg font-medium">Switch {{ name }} to swarm?</DialogTitle>
          <DialogDescription class="dim">
            Its stopped containers are removed first, with <code class="cmd">docker compose down</code>. Volumes are kept. After that, Deploy starts it as a swarm stack.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" @click="switching = false">Cancel</Button>
          <Button type="button" @click="setMode('swarm', true)">Remove containers and switch</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog v-model:open="deleting">
      <DialogContent class="sm:max-w-[460px]">
        <form class="grid gap-4" @submit.prevent="remove">
          <DialogHeader>
            <DialogTitle class="text-lg font-medium">Delete {{ name }}?</DialogTitle>
            <DialogDescription class="dim">
              This {{ stack.status === 'down' ? 'removes' : `runs ${runsAs === 'swarm' ? 'docker stack rm' : 'docker compose down'}, then removes` }} the folder
              <code class="cmd">{{ stack.dir }}</code> with everything in it. Volumes are kept. It cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <label class="flex flex-col gap-1.5 text-[13px]">
            <span class="dim">Type the stack name to confirm</span>
            <input v-model="typedName" class="textbox font-mono" :placeholder="name" required autofocus autocapitalize="off" spellcheck="false" />
          </label>
          <DialogFooter>
            <Button type="button" variant="outline" @click="deleting = false">Cancel</Button>
            <Button type="submit" variant="destructive" :disabled="typedName !== name">Delete stack</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </main>
</template>
