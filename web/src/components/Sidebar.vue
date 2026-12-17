<script setup lang="ts">
import { Box, HardDrive, LogOut, Network, Settings } from '@lucide/vue'
import { computed, ref } from 'vue'
import { api, HOST, messageOf, type Mode, type Stack } from '@/api.ts'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ago } from '@/lib/text.ts'
import { auth, go, host, loadAuth, now, page, PAGES, path, reconnecting, selectedName, SETTINGS, stackPath, stacks, updatesFor } from '@/state.ts'

// The pages about the host itself, below the stacks.
const PLACE = { images: { name: 'Images', icon: Box }, volumes: { name: 'Volumes', icon: HardDrive }, networks: { name: 'Networks', icon: Network } }

const filter = ref('')
const matching = (managed: boolean) =>
  (stacks.value ?? []).filter((s) => s.managed === managed && s.name.includes(filter.value.trim().toLowerCase()))
const managed = computed(() => matching(true))
const external = computed(() => matching(false))

const user = computed(() => auth.value!.user!)
async function signOut() {
  await api.auth.logout.mutate()
  await loadAuth()
}

// ---- new stack ----
const creating = ref(false)
const name = ref('')
const error = ref('')
const NAME = '[a-z0-9][a-z0-9_\\-]*'
const mode = ref<Mode>('swarm') // only asked on a swarm manager, where swarm is the default
async function create() {
  error.value = ''
  try {
    await api.stacks.create.mutate({ host: HOST, name: name.value, mode: host.value.manager ? mode.value : undefined })
    creating.value = false
    go(stackPath(name.value))
    name.value = ''
  } catch (e) {
    error.value = messageOf(e)
  }
}

// ---- update checks ----
/** The services whose registry could not be asked, as "stack / service: why". */
const failedChecks = computed(() =>
  (stacks.value ?? []).flatMap((s) => s.services.filter((v) => v.update?.status === 'failed').map((v) => `${s.name} / ${v.name}: ${v.update!.detail}`)),
)
const checkNow = () => api.updates.check.mutate({ host: HOST }).catch(() => {})

const dotState = (s: Stack) => (s.status === 'running' || s.status === 'partial' ? 'running' : 'stopped')
</script>

<template>
  <aside class="side">
    <a class="brand" href="/" @click.prevent="go('/')">
      <span class="logo"><svg viewBox="0 0 24 24"><path d="M12 3 3 8l9 5 9-5-9-5Z" /><path d="m3 12 9 5 9-5" /><path d="m3 16 9 5 9-5" /></svg></span>
      DockGUI
      <span v-if="auth?.version" class="version" title="The version of DockGUI that is running">{{ /^\d/.test(auth.version) ? `v${auth.version}` : auth.version }}</span>
    </a>
    <div class="side-tools">
      <label class="field"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg><input v-model="filter" type="search" placeholder="Find a stack" aria-label="Find a stack" /></label>
      <button class="icon-btn" aria-label="New stack" title="New stack" @click="creating = true"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg></button>
    </div>

    <ul class="stacks">
      <template v-for="(group, g) in [managed, external]" :key="g">
        <li v-if="g === 1 && group.length" class="group">Not managed by DockGUI</li>
        <li v-for="s in group" :key="s.name">
          <a class="stack" :href="stackPath(s.name)" :data-state="dotState(s)" :aria-current="s.name === selectedName ? 'page' : undefined" @click.prevent="go(stackPath(s.name))">
            <span class="dot"></span><span class="name">{{ s.name }}</span>
            <span v-if="updatesFor(s)" class="pill warn" :title="`A newer image is available for ${updatesFor(s)} of its services`">Update</span>
            <span v-else-if="s.self" class="pill off">This tool</span>
            <span v-else-if="s.status === 'running'" class="count">{{ s.services.length }}</span>
            <span v-else-if="s.status === 'partial'" class="count">{{ s.running }}/{{ s.services.length }}</span>
            <span v-else class="pill off">{{ s.status === 'stopped' ? 'Stopped' : 'Not deployed' }}</span>
          </a>
        </li>
      </template>
      <li v-if="stacks && !managed.length && !external.length" class="group">{{ filter ? 'No stack matches.' : 'No stacks yet. Create one with +.' }}</li>
    </ul>

    <nav class="places" aria-label="This host and DockGUI">
      <a v-for="p in PAGES" :key="p" class="stack" :href="`/${p}`" :aria-current="page === p ? 'page' : undefined" @click.prevent="go(`/${p}`)">
        <component :is="PLACE[p].icon" /><span class="name">{{ PLACE[p].name }}</span>
      </a>
      <a class="stack" :href="SETTINGS" :aria-current="path === SETTINGS ? 'page' : undefined" @click.prevent="go(SETTINGS)"><Settings /><span class="name">Settings</span></a>
    </nav>

    <p v-if="stacks" class="checks">
      <span v-if="host.updates.checking">Checking for updates…</span>
      <span v-else-if="host.updates.checkedAt" :title="host.updates.everyHours ? `Checked every ${host.updates.everyHours} hours` : 'Checked only when you ask'">Updates checked {{ ago(host.updates.checkedAt, now) }}</span>
      <span v-else>Updates not checked yet</span>
      <button class="link" :disabled="host.updates.checking" title="Ask the registries now whether the images in use have changed. Nothing is pulled, except for stacks with auto-update on." @click="checkNow">Check now</button>
      <span v-if="failedChecks.length && !host.updates.checking" class="failed" :title="failedChecks.join('\n')">{{ failedChecks.length }} could not be checked</span>
    </p>
    <div v-if="reconnecting" class="pill warn self-start">Reconnecting…</div>
    <div v-else-if="host.problem" class="pill warn self-start" :title="host.problem">Docker is not answering</div>
    <div class="card user">
      <span class="avatar">{{ user.name.slice(0, 1).toUpperCase() }}</span>
      <span class="min-w-0 flex-1 truncate">{{ user.name }}<small>{{ user.via === 'oidc' ? 'Single sign-on' : 'Local admin' }}</small></span>
      <button class="chip-icon" aria-label="Sign out" title="Sign out" @click="signOut"><LogOut /></button>
    </div>

    <Dialog v-model:open="creating">
      <DialogContent class="sm:max-w-[420px]">
        <form class="grid gap-4" @submit.prevent="create">
          <DialogHeader>
            <DialogTitle class="text-lg font-medium">New stack</DialogTitle>
            <DialogDescription class="dim">Creates a folder with a starter compose file. The name is also the Compose project name and cannot be changed later.</DialogDescription>
          </DialogHeader>
          <input v-model="name" class="textbox font-mono" placeholder="my-stack" aria-label="Stack name" required autofocus :pattern="NAME" maxlength="63" title="Lowercase letters, digits, - and _, starting with a letter or digit" autocapitalize="off" spellcheck="false" />
          <div v-if="host.manager" class="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px]">
            <span class="dim">Deploy as</span>
            <span class="seg" role="group" aria-label="Deploy as">
              <button type="button" :aria-pressed="mode === 'swarm'" @click="mode = 'swarm'">Swarm stack</button>
              <button type="button" :aria-pressed="mode === 'compose'" @click="mode = 'compose'">Compose project</button>
            </span>
            <span class="dim basis-full">This host is a swarm manager. You can change this later while the stack is down.</span>
          </div>
          <p v-if="error" class="m-0 text-[13px] text-err" role="alert">{{ error }}</p>
          <DialogFooter>
            <Button type="button" variant="outline" @click="creating = false">Cancel</Button>
            <Button type="submit">Create</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </aside>
</template>
