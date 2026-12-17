<script setup lang="ts">
// DockGUI's own settings. The page edits dockgui.yml in the data folder and nothing else: it shows
// what the file says, and Save changes lines of it. DockGUI follows the file, so a change applies
// without a restart, whether it was made here or on disk.
import { RefreshCw } from '@lucide/vue'
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { api, messageOf } from '@/api.ts'
import { leaveGuards } from '@/state.ts'

type View = Awaited<ReturnType<typeof api.settings.get.query>>
type Name = keyof View['values']
type Field = { name: Name; label: string; help: string; placeholder?: string; kind?: 'number' | 'flag' | 'secret'; unit?: string }

// `placeholder` is what applies when the line is left empty, or an example where there is no default.
const SECTIONS: { title: string; about: string; fields: Field[] }[] = [
  {
    title: 'General',
    about: 'Where DockGUI is reached and where it finds the stacks.',
    fields: [
      { name: 'public_url', label: 'Public address', placeholder: 'https://dockgui.example.com', help: 'The address people type to open DockGUI. Needed for single sign-on, and used for the links in Home Assistant.' },
      { name: 'stacks_dir', label: 'Stacks folder', placeholder: '/opt/stacks', help: 'The folder with one folder per stack. Read when DockGUI starts.' },
      { name: 'port', label: 'Port', placeholder: '5080', kind: 'number', help: 'The port DockGUI listens on inside its container. Read when DockGUI starts.' },
    ],
  },
  {
    title: 'Sign-in',
    about: 'Single sign-on through an OIDC provider, and the local admin as the way in when the provider is down.',
    fields: [
      { name: 'oidc_issuer', label: 'OIDC issuer', placeholder: 'https://auth.example.com/application/o/dockgui/', help: 'Setting it turns single sign-on on. It also needs the client ID and the public address.' },
      { name: 'oidc_client_id', label: 'Client ID', placeholder: 'dockgui', help: 'The name DockGUI has at the provider.' },
      { name: 'oidc_client_secret', label: 'Client secret', kind: 'secret', help: 'Leave it out for a public client.' },
      { name: 'oidc_group', label: 'Required group', placeholder: 'admins', help: 'Only members of this group get in. Empty: everyone the provider lets through.' },
      { name: 'oidc_group_claim', label: 'Group claim', placeholder: 'groups', help: 'The claim the groups are read from.' },
      { name: 'admin_password_hash', label: 'Local admin password', kind: 'secret', help: 'Stored as a hash. With none in the file, the password set at the first local login applies.' },
      { name: 'hide_local_login', label: 'Hide the local login', kind: 'flag', help: 'Offers single sign-on only. If the provider is ever down, set hide_local_login to false in the file to get back in.' },
    ],
  },
  {
    title: 'Updates',
    about: 'How DockGUI looks for newer images.',
    fields: [
      { name: 'update_check_hours', label: 'Check for updates every', placeholder: '6', kind: 'number', unit: 'hours', help: '0: only when you press “Check now”. At most 596.' },
      { name: 'update_hide_stopped', label: 'Keep quiet about stopped stacks', kind: 'flag', help: 'Shows no update for a stack that is stopped, neither here nor in Home Assistant.' },
    ],
  },
  {
    title: 'Home Assistant',
    about: 'Tells Home Assistant about updates over MQTT. It finds the stacks by itself (auto-discovery).',
    fields: [
      { name: 'mqtt_url', label: 'MQTT broker', placeholder: 'mqtt://mosquitto:1883', help: 'Setting the address turns MQTT on. Use mqtts:// for TLS.' },
      { name: 'mqtt_username', label: 'Username', help: 'Empty: the broker asks for no login.' },
      { name: 'mqtt_password', label: 'Password', kind: 'secret', help: '' },
      { name: 'mqtt_install', label: 'Let Home Assistant install updates', kind: 'flag', help: 'Also lets it switch auto-update per stack. Anyone who can publish to the broker can then do the same.' },
    ],
  },
  {
    title: 'Webhooks',
    about: 'Addresses DockGUI calls before and after it does something to a stack, a Node-RED flow that takes snapshots for example. It sends a POST with JSON (the stack, the action, who asked, its volumes and mounts) and waits for the answer.',
    fields: [
      { name: 'hook_pre_deploy', label: 'Before a deploy', placeholder: 'http://nodered:1880/dockgui/pre-deploy', help: 'Without an answer of 2xx the deploy does not run. The same holds for every “before” hook.' },
      { name: 'hook_post_deploy', label: 'After a deploy', help: 'Also told whether it worked, as is every “after” hook.' },
      { name: 'hook_pre_update', label: 'Before an update', help: 'Also before an update that auto-update or Home Assistant starts.' },
      { name: 'hook_post_update', label: 'After an update', help: 'Not called after DockGUI updates itself.' },
      { name: 'hook_pre_stop', label: 'Before a stop', help: '' },
      { name: 'hook_post_stop', label: 'After a stop', help: 'The moment for a snapshot of data that must not change meanwhile.' },
      { name: 'hook_pre_delete', label: 'Before a stack is deleted', help: 'The last chance to keep a copy of the folder.' },
      { name: 'hook_post_delete', label: 'After a stack is deleted', help: '' },
      { name: 'hook_timeout_seconds', label: 'Wait for an answer', placeholder: '120', kind: 'number', unit: 'seconds', help: 'After that the hook counts as failed. At most 3600.' },
    ],
  },
]
const FIELDS = SECTIONS.flatMap((s) => s.fields)

const shown = ref<View | null>(null)
const draft = reactive({} as Record<Name, string>) // what the inputs hold; a secret's is what to replace it with
const cleared = reactive(new Set<Name>()) // secrets to take out of the file
const error = ref('')
const saved = ref(false)
const busy = ref(false)

const on = (value: string | null | undefined) => value === 'true' || value === '1'
const isSet = (name: Name) => !!shown.value?.secretsSet.includes(name)

function show(view: View) {
  shown.value = view
  for (const f of FIELDS) draft[f.name] = f.kind === 'secret' ? '' : f.kind === 'flag' ? String(on(view.values[f.name])) : (view.values[f.name] ?? '')
  cleared.clear()
}

/** The lines to change: only what differs from the file. Emptied means back to the default. */
const changes = computed(() => {
  const out: Partial<Record<Name, string | null>> = {}
  if (!shown.value) return out
  for (const f of FIELDS) {
    const now = draft[f.name].trim()
    if (f.kind === 'secret') {
      if (f.name !== 'admin_password_hash' && now) out[f.name] = now
      else if (cleared.has(f.name) && !now) out[f.name] = null
    } else if (f.kind === 'flag') {
      if (on(now) !== on(shown.value.values[f.name])) out[f.name] = on(now) ? 'true' : null
    } else if (now !== (shown.value.values[f.name] ?? '')) out[f.name] = now || null
  }
  return out
})
const newPassword = computed(() => draft.admin_password_hash || undefined) // sent as it is; the server keeps only its hash
const dirty = computed(() => Object.keys(changes.value).length > 0 || !!newPassword.value)
watch(dirty, (now) => now && (saved.value = false)) // "Saved" is about the last save, not about new edits
const changed = (f: Field) => f.name in changes.value || (f.name === 'admin_password_hash' && !!newPassword.value)

async function load() {
  error.value = ''
  saved.value = false
  busy.value = true
  try {
    show(await api.settings.get.query())
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    busy.value = false
  }
}
async function save() {
  error.value = ''
  saved.value = false
  busy.value = true
  try {
    show(await api.settings.save.mutate({ changes: changes.value, adminPassword: newPassword.value }))
    saved.value = true
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    busy.value = false
  }
}
const reread = () => (!dirty.value || confirm('Discard the changes you have not saved?')) && load()
void load()

const guard = () => !dirty.value || confirm('Discard the changes to the settings you have not saved?')
const beforeUnload = (e: BeforeUnloadEvent) => dirty.value && e.preventDefault()
leaveGuards.add(guard)
addEventListener('beforeunload', beforeUnload)
onBeforeUnmount(() => {
  leaveGuards.delete(guard)
  removeEventListener('beforeunload', beforeUnload)
})
</script>

<template>
  <main class="detail">
    <header class="top">
      <div class="title">
        <h1>Settings</h1>
        <p v-if="shown" class="path" :title="shown.file">{{ shown.file }}</p>
      </div>
      <div class="actions">
        <button v-if="dirty" class="btn" :disabled="busy" @click="shown && show(shown)">Discard</button>
        <button class="btn primary" :disabled="busy || !dirty || !!shown?.problem" @click="save">Save</button>
        <button class="icon-btn" aria-label="Read the file again" title="Read the file again" :disabled="busy" @click="reread"><RefreshCw /></button>
      </div>
    </header>

    <div class="card notice" role="note">
      <span class="pill off">One file</span>
      <span>Every setting is a line in the file above, and this page only edits that file. DockGUI follows it: a change applies at once, whether you save it here or edit the file on disk.</span>
    </div>
    <div v-if="shown?.problem" class="card notice" role="alert">
      <span class="pill err">File not usable</span>
      <span>DockGUI goes on with the settings it had. Fix the file on disk, then read it again.<pre>{{ shown.problem }}</pre></span>
    </div>
    <div v-if="shown?.restartNeeded.length" class="card notice" role="status">
      <span class="pill warn">Restart needed</span>
      <span>
        <template v-for="(name, i) in shown.restartNeeded" :key="name"><template v-if="i"> and </template><code>{{ name }}</code></template>
        {{ shown.restartNeeded.length > 1 ? 'are' : 'is' }} read only when DockGUI starts. The file has the new value; restart DockGUI to use it.
      </span>
    </div>
    <div v-if="error" class="card notice" role="alert">
      <span class="pill err">Not saved</span><span><pre>{{ error }}</pre></span>
    </div>
    <div v-else-if="saved && !dirty" class="card notice" role="status"><span class="pill ok">Saved</span><span>The file is written and DockGUI is using it.</span></div>

    <form v-if="shown" class="settings" @submit.prevent="dirty && !busy && save()">
      <section v-for="s in SECTIONS" :key="s.title" class="card" :aria-label="s.title">
        <div class="pane-head">
          <h2>{{ s.title }}</h2>
          <span class="dim">{{ s.about }}</span>
        </div>
        <div v-for="f in s.fields" :key="f.name" class="setting" :data-changed="changed(f) || undefined">
          <label :for="`setting-${f.name}`">
            {{ f.label }}
            <code>{{ f.name }}</code>
            <small v-if="f.help">{{ f.help }}</small>
          </label>

          <button v-if="f.kind === 'flag'" :id="`setting-${f.name}`" type="button" class="switch bare" role="switch" :aria-checked="on(draft[f.name])" @click="draft[f.name] = String(!on(draft[f.name]))"><i></i></button>

          <div v-else-if="f.kind === 'secret'" class="control">
            <input
              :id="`setting-${f.name}`"
              v-model="draft[f.name]"
              class="textbox"
              type="password"
              autocomplete="new-password"
              :minlength="f.name === 'admin_password_hash' ? 8 : undefined"
              :placeholder="cleared.has(f.name) ? 'Will be taken out of the file' : isSet(f.name) ? 'Set. Type a new one to replace it.' : f.name === 'admin_password_hash' ? 'Not in the file. Type one to set it.' : 'Not set'"
            />
            <button v-if="isSet(f.name) && !cleared.has(f.name)" type="button" class="link" @click="(cleared.add(f.name), (draft[f.name] = ''))">Remove</button>
            <button v-else-if="cleared.has(f.name)" type="button" class="link" @click="cleared.delete(f.name)">Keep</button>
          </div>

          <div v-else class="control">
            <input
              :id="`setting-${f.name}`"
              v-model="draft[f.name]"
              class="textbox"
              :class="{ short: f.kind === 'number' }"
              :inputmode="f.kind === 'number' ? 'decimal' : undefined"
              :placeholder="f.placeholder"
              autocapitalize="off"
              autocomplete="off"
              spellcheck="false"
            />
            <span v-if="f.unit" class="dim">{{ f.unit }}</span>
          </div>
        </div>
      </section>
      <button type="submit" hidden></button>
    </form>
  </main>
</template>
