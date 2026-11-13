<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { api, HOST, messageOf, type Service, type Stack, type Validation } from '@/api.ts'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ago, duration, shellQuote } from '@/lib/text.ts'
import { isBusy, lastCommand, leaveGuards, now, openDrawer } from '@/state.ts'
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
const locked = computed(() => sending.value || files.saving || isBusy(name) || props.stack.self)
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

function serviceState(svc: Service): { tone: string; text: string; detail: string } {
  const all = svc.instances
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
const portsOf = (svc: Service) => [...new Set(svc.instances.flatMap((i) => i.ports))]
const portUrl = (port: number) => `http://${location.hostname}:${port}`
const canExec = (svc: Service) => svc.instances.some((i) => i.state === 'running')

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
        <span v-if="stack.self" class="pill off">This tool</span>
        <span v-else-if="!stack.managed" class="pill off">Not managed by DockGUI</span>
        <p class="path" :title="stack.dir ?? undefined">{{ stack.dir ?? 'Started outside the stacks folder' }}</p>
      </div>
      <div class="actions" :title="stack.self ? 'DockGUI cannot stop, restart or redeploy itself. Use the docker CLI on the host.' : undefined">
        <template v-if="stack.managed">
          <button class="btn quiet" :disabled="locked" @click="((typedName = ''), (deleting = true))">Delete</button>
          <button class="btn" :disabled="locked || !up" @click="run('stop')">Stop</button>
          <button class="btn" :disabled="locked || stack.status === 'down'" @click="run('restart')">Restart</button>
          <button class="btn" :disabled="locked" title="Pull the images, then deploy" @click="run('update')">Update</button>
          <button class="btn primary" :disabled="locked || !files.loaded" title="Save, validate and deploy" @click="send(true)">Deploy</button>
        </template>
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
          <button class="chip-icon" :disabled="!canExec(svc)" :aria-label="`Open a terminal in ${svc.name}`" :title="canExec(svc) ? 'Terminal' : 'A terminal needs a running container'" @click="terminal = svc">
            <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3" /><path d="m7 9 3 3-3 3M13 15h4" /></svg>
          </button>
        </div>
        <div class="svc-image" :title="svc.image">{{ svc.image || 'Built from source' }}</div>
        <div class="svc-foot">
          <span class="pill" :class="serviceState(svc).tone">{{ serviceState(svc).text }}</span>
          <span class="dim">{{ serviceState(svc).detail }}</span>
          <a v-for="port in portsOf(svc)" :key="port" :href="portUrl(port)" target="_blank" rel="noopener">Port {{ port }}</a>
        </div>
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

    <footer class="card activity">
      <span class="chip-icon"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg></span>
      <strong>Activity</strong>
      <template v-if="last">
        <code>{{ shellQuote(last.argv) }}</code>
        <span v-if="last.endedAt === null" class="pill warn">running</span>
        <span v-else class="pill" :class="last.exitCode === 0 ? 'ok' : 'err'">exit {{ last.exitCode }}</span>
        <span class="dim">{{ duration((last.endedAt ?? now) - last.startedAt) }}</span>
        <span class="dim">{{ last.user }}, {{ ago(last.startedAt, now) }}</span>
      </template>
      <span v-else class="dim">No commands have run for this stack yet.</span>
      <button class="link push" @click="openDrawer(name, last?.id)">View all</button>
    </footer>

    <TerminalDialog v-if="terminal" :service="terminal" @close="terminal = null" />

    <Dialog v-model:open="deleting">
      <DialogContent class="sm:max-w-[460px]">
        <form class="grid gap-4" @submit.prevent="remove">
          <DialogHeader>
            <DialogTitle class="text-lg font-medium">Delete {{ name }}?</DialogTitle>
            <DialogDescription class="dim">
              This {{ stack.status === 'down' ? 'removes' : 'runs docker compose down, then removes' }} the folder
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
