<script setup lang="ts">
// One of the three pages about the host: its images, its volumes or its networks. It shows what is
// there and who uses it, and removes what nothing uses. Every removal asks first and shows the
// command, which comes from the server, and what that command will take.
import { RefreshCw, Trash2 } from '@lucide/vue'
import { computed, h, ref, watch } from 'vue'
import { api, HOST, messageOf, type Holder, type Image, type Network, type PruneKind, type Usage, type Volume } from '@/api.ts'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ago, bytes, shellQuote } from '@/lib/text.ts'
import { commands, go, host, isBusy, lastCommand, now, openDrawer, stackPath, stacks, type Page } from '@/state.ts'
import ActivityLine from './ActivityLine.vue'

const props = defineProps<{ kind: Page }>()
const kind = props.kind // the component is keyed by page, so this never changes

const PAGE = {
  images: { title: 'Images', one: 'image', third: 'Size', swarm: 'This page shows the images on the node DockGUI runs on. Every other node has its own.' },
  volumes: { title: 'Volumes', one: 'volume', third: 'Size', swarm: 'This page shows the volumes on the node DockGUI runs on. Every other node has its own.' },
  networks: { title: 'Networks', one: 'network', third: 'Subnet', swarm: 'This page shows the networks this node knows: its own, and those of the swarm with the services that use them.' },
} as const
const T = PAGE[kind]

const CLEANUP: Record<PruneKind, { button: string; title: string; does: string; notes: string[] }> = {
  'images-dangling': { button: 'Remove dangling', title: 'Remove dangling images?', does: 'removes the images that no tag points to and no container uses', notes: [] },
  'images-unused': {
    button: 'Remove all unused',
    title: 'Remove all unused images?',
    does: 'removes every image that no container uses, running or stopped',
    notes: ['Images of stacks that are down are removed too. They are pulled again at the next deploy.'],
  },
  'build-cache': {
    button: 'Clear build cache',
    title: 'Clear the build cache?',
    does: 'removes the part of the build cache that nothing is using: what Docker kept from earlier builds to make the next one faster',
    notes: ['No image is removed. The next build of each image takes longer.'],
  },
  volumes: {
    button: 'Remove unused anonymous volumes',
    title: 'Remove unused anonymous volumes?',
    does: 'removes the anonymous volumes that no container uses, running or stopped, with all the data in them',
    notes: ['Named volumes are never removed this way. This cannot be undone.'],
  },
  networks: { button: 'Remove unused', title: 'Remove unused networks?', does: 'removes the networks that no running container and no service is attached to', notes: [] },
}
const BUTTONS: Record<Page, PruneKind[]> = { images: ['images-dangling', 'images-unused'], volumes: ['volumes'], networks: ['networks'] }

// ---- the list: three kinds, one shape ----

type Row = {
  id: string // what a removal names: an image ID, a volume name, a network ID
  names: string[]
  marks: { text: string; tone: string; title: string }[]
  notes: string[]
  stack: string | null // the stack a volume or network was created for
  size: number | null // of an image; a volume's size arrives later, apart from the list
  subnets: string
  created: number | null
  builtin: boolean
  anonymous: boolean // a volume without a name of its own
  usedBy: Holder[]
  remove: string[] | null
  prunedBy: PruneKind[]
}
const blank = { marks: [], stack: null, size: null, subnets: '', builtin: false, anonymous: false }
const fromImage = (i: Image): Row => ({
  ...blank,
  ...i,
  names: i.tags.length ? i.tags : [i.repos.length ? `untagged, from ${i.repos.join(', ')}` : 'untagged'],
  marks: i.dangling ? [{ text: 'Dangling', tone: 'warn', title: 'No tag points to this image any more. That happens when a newer image takes over its tag.' }] : [],
  notes: [i.id.replace(/^sha256:/, '').slice(0, 12)],
})
const fromVolume = (v: Volume): Row => ({
  ...blank,
  ...v,
  id: v.name,
  names: [v.name],
  marks: v.anonymous ? [{ text: 'Anonymous', tone: 'off', title: 'Created without a name, for one container. Only volumes like this are removed in bulk.' }] : [],
  notes: [v.driver],
})
const fromNetwork = (n: Network): Row => ({
  ...blank,
  ...n,
  names: [n.name],
  marks: n.builtin ? [{ text: 'Docker’s own', tone: 'off', title: 'Docker creates this network itself. DockGUI never removes it.' }] : [],
  notes: [n.driver, n.scope],
  subnets: n.subnets.join(', '),
})

const rows = ref<Row[] | null>(null) // null until the first answer
const cleanups = ref<Record<PruneKind, string[]> | null>(null) // the command behind each cleanup button
const loading = ref(false)
const error = ref('')
// Docker's own figures. They can take long, so they are asked for after the list and may never come.
const imageUsage = ref<{ images: Usage | null; buildCache: Usage | null } | null>(null)
const volumeUsage = ref<(Usage & { sizes: Record<string, number> }) | null>(null)
const measuring = ref(false)

let latest = 0 // only the newest answer counts
async function load() {
  const mine = ++latest
  loading.value = true
  try {
    const q = { host: HOST }
    const list = kind === 'images' ? api.objects.images.query(q).then((l) => l.map(fromImage)) : kind === 'volumes' ? api.objects.volumes.query(q).then((l) => l.map(fromVolume)) : api.objects.networks.query(q).then((l) => l.map(fromNetwork))
    const [fresh, commandOf] = await Promise.all([list, api.objects.cleanups.query(q)])
    if (mine !== latest) return
    rows.value = fresh
    cleanups.value = commandOf
    error.value = ''
  } catch (e) {
    if (mine === latest) error.value = messageOf(e)
  } finally {
    if (mine === latest) loading.value = false
  }
  if (mine === latest && kind !== 'networks') void measure(mine)
}
async function measure(mine: number) {
  measuring.value = true
  try {
    if (kind === 'images') {
      const usage = await api.objects.imageUsage.query({ host: HOST })
      if (mine === latest) imageUsage.value = usage
    } else {
      const usage = await api.objects.volumeUsage.query({ host: HOST })
      if (mine === latest) volumeUsage.value = usage
    }
  } catch {
    if (mine === latest) imageUsage.value = volumeUsage.value = null // shown as unknown
  } finally {
    if (mine === latest) measuring.value = false
  }
}
void load()

// Every command DockGUI runs can change these lists: a deploy pulls images and creates volumes and networks.
watch(
  () => Math.max(0, ...commands.value.map((c) => c.endedAt ?? 0)),
  (_, before) => before && void load(),
)
// A removal that Docker refuses should not go unnoticed.
const last = computed(() => lastCommand(null))
watch(
  () => last.value?.endedAt,
  (ended, before) => {
    const c = last.value
    if (c && ended && before === null && c.exitCode !== 0) openDrawer(null, c.id)
  },
)

const filter = ref('')
const onlyUnused = ref(false)
const unused = (r: Row) => !r.usedBy.length && !r.builtin
const shown = computed(() => {
  const q = filter.value.trim().toLowerCase()
  const words = (r: Row) => [...r.names, r.id, r.stack ?? '', ...r.notes, ...r.usedBy.flatMap((u) => [u.name, u.stack ?? ''])]
  return (rows.value ?? []).filter((r) => (!onlyUnused.value || unused(r)) && (!q || words(r).some((w) => w.toLowerCase().includes(q))))
})

const sizeOf = (r: Row) => (kind === 'volumes' ? volumeUsage.value?.sizes[r.id] : r.size) ?? null
function third(r: Row): string {
  if (kind === 'networks') return r.subnets || '—'
  const size = sizeOf(r)
  return size !== null ? bytes(size) : measuring.value ? '…' : '—'
}
const cache = computed(() => imageUsage.value?.buildCache ?? null)
/** Docker's own totals, as a sentence. */
const totals = computed(() => {
  const u = kind === 'images' ? imageUsage.value?.images : kind === 'volumes' ? volumeUsage.value : undefined
  if (kind === 'networks') return ''
  if (!u) return measuring.value ? 'Docker is measuring…' : 'Docker gave no sizes.'
  return `${bytes(u.total)} in all. Docker could free ${bytes(u.reclaimable)} of that, from ${kind} that nothing uses.`
})

function whyNot(r: Row): string {
  if (r.builtin) return 'One of Docker’s own networks. DockGUI never removes it.'
  if (r.usedBy.length) return `In use by ${r.usedBy.map((u) => u.name).join(', ')}`
  if (r.notes.includes('swarm')) return 'A network of the swarm can only be removed on a swarm manager.'
  return 'Its name cannot be handed to the docker CLI safely. Remove it on the command line.'
}

/** A stack's name, as a link to its page if DockGUI lists that stack. */
const StackLink = (p: { name: string }) =>
  stacks.value?.some((s) => s.name === p.name)
    ? h('a', { href: stackPath(p.name), onClick: (e: Event) => (e.preventDefault(), go(stackPath(p.name))) }, p.name)
    : h('span', p.name)
StackLink.props = ['name']

// ---- removing: always asked first ----

const busy = computed(() => isBusy(null)) // host commands run one at a time
const asking = ref<{ row: Row } | { cleanup: PruneKind } | null>(null)
const typed = ref('')
const askError = ref('')
const sending = ref(false)

async function ask(what: NonNullable<typeof asking.value>) {
  typed.value = askError.value = ''
  if ('cleanup' in what) await load() // what a cleanup takes is worked out on the list as it is now
  if (!error.value) asking.value = what
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`
/** What the cleanup in the dialog would take, by the rules Docker goes by. */
const preview = computed(() => {
  const a = asking.value
  return a && 'cleanup' in a ? (rows.value ?? []).filter((r) => r.prunedBy.includes(a.cleanup)) : []
})
const dialog = computed(() => {
  const a = asking.value
  if (!a) return null
  if ('row' in a) {
    const r = a.row
    const belongs = r.stack ? `It was created for the stack ${r.stack}.` : r.anonymous ? 'It is an anonymous volume, created for a container that is gone.' : ''
    const text = {
      images: 'This deletes the image from this host. A stack that needs it pulls it again at its next deploy.',
      volumes: `This deletes the volume and everything stored in it. It cannot be undone. ${belongs}`,
      networks: `A stack that needs it creates it again at its next deploy. ${belongs}`,
    }[kind]
    return { title: `Remove this ${T.one}?`, command: r.remove!, text, summary: '', notes: [] as string[], confirm: `Remove ${T.one}`, ready: !needsName(r) || typed.value === r.id }
  }
  const c = CLEANUP[a.cleanup]
  const notes = [...c.notes]
  let summary: string
  if (a.cleanup === 'build-cache') summary = cache.value ? `Up to ${bytes(cache.value.reclaimable)} right now.` : ''
  else {
    const sizes = preview.value.map(sizeOf).filter((n) => n !== null)
    // Layers shared with images that stay are not freed, so for images the sum is an upper limit.
    const size = sizes.length ? `, ${kind === 'images' ? 'up to ' : ''}${bytes(sizes.reduce((x, y) => x + y, 0))}` : ''
    summary = preview.value.length ? `${plural(preview.value.length, T.one)} right now${size}:` : `Nothing right now: every ${T.one} it could take is in use.`
    const spare = (rows.value ?? []).filter((r) => r.usedBy.length && r.names.length > 1).length
    if (a.cleanup === 'images-unused' && spare) notes.push(`${plural(spare, 'image')} in use ${spare === 1 ? 'has' : 'have'} more than one tag. Docker keeps what it needs and removes the other tags.`)
    notes.push('Docker decides again when the command runs, so the result can differ from this list.')
  }
  const ready = a.cleanup === 'build-cache' || preview.value.length > 0
  return { title: c.title, command: cleanups.value![a.cleanup], text: `It ${c.does}.`, summary, notes, confirm: c.button, ready }
})

/** A named volume is removed only once its name is typed. An anonymous one has 64 random characters for a name. */
const needsName = (r: Row) => kind === 'volumes' && !r.anonymous

async function confirm() {
  const a = asking.value!
  sending.value = true
  askError.value = ''
  try {
    if ('cleanup' in a) await api.objects.cleanUp.mutate({ host: HOST, kind: a.cleanup })
    else await api.objects.remove.mutate({ host: HOST, kind: T.one, id: a.row.id, confirm: typed.value })
    asking.value = null // the list is read again when the command has ended
  } catch (e) {
    askError.value = messageOf(e)
    void load() // refused, most likely because something changed: show what is there now
  } finally {
    sending.value = false
  }
}
</script>

<template>
  <main class="detail">
    <header class="top">
      <div class="title">
        <h1>{{ T.title }}</h1>
        <span v-if="rows" class="dim">{{ rows.length }} on this host, {{ rows.filter(unused).length }} unused</span>
        <p v-if="totals" class="dim m-0 basis-full text-[13px]">{{ totals }}</p>
      </div>
      <div class="actions">
        <button v-for="c in BUTTONS[kind]" :key="c" class="btn" :disabled="busy || !rows || !cleanups" :title="cleanups ? shellQuote(cleanups[c]) : undefined" @click="ask({ cleanup: c })">
          {{ CLEANUP[c].button }}
        </button>
        <button class="icon-btn" aria-label="Read the list again" title="Read the list again" :disabled="loading" @click="load"><RefreshCw /></button>
      </div>
    </header>

    <div v-if="host.manager" class="card notice" role="note">
      <span class="pill off">Swarm</span><span>This host is a swarm manager. {{ T.swarm }}</span>
    </div>
    <div v-if="error" class="card notice" role="alert"><span class="pill err">Error</span><span>{{ error }}</span></div>
    <div v-if="kind === 'images' && cache?.total" class="card notice">
      <span class="pill off">Build cache</span>
      <span>{{ bytes(cache.total) }} kept from earlier builds, {{ bytes(cache.reclaimable) }} of it not in use right now.</span>
      <button class="link" :disabled="busy || !cleanups" :title="cleanups ? shellQuote(cleanups['build-cache']) : undefined" @click="ask({ cleanup: 'build-cache' })">Clear build cache</button>
    </div>

    <section class="card objects" :aria-label="T.title">
      <div class="pane-head">
        <label class="field">
          <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
          <input v-model="filter" type="search" :placeholder="`Find ${kind}`" :aria-label="`Find ${kind}`" />
        </label>
        <span class="seg push" role="group" aria-label="Show">
          <button :aria-pressed="!onlyUnused" @click="onlyUnused = false">All</button>
          <button :aria-pressed="onlyUnused" @click="onlyUnused = true">Only unused</button>
        </span>
      </div>
      <div class="obj-row head" aria-hidden="true"><span>Name</span><span>Used by</span><span>{{ T.third }}</span><span>Created</span><span></span></div>
      <ul class="obj-list">
        <li v-for="r in shown" :key="r.id" class="obj-row">
          <div class="min-w-0">
            <div v-for="n in r.names" :key="n" class="obj-name" :title="n">{{ n }}</div>
            <div class="obj-notes">
              <span v-for="m in r.marks" :key="m.text" class="pill" :class="m.tone" :title="m.title">{{ m.text }}</span>
              <span v-for="note in r.notes" :key="note">{{ note }}</span>
              <span v-if="r.stack">stack <StackLink :name="r.stack" /></span>
            </div>
          </div>
          <div class="obj-users">
            <span v-if="r.builtin && !r.usedBy.length" class="dim">—</span>
            <span v-else-if="!r.usedBy.length" class="pill off">Unused</span>
            <span v-for="u in r.usedBy.slice(0, 3)" :key="u.name" class="obj-user">
              <span class="obj-name">{{ u.name }}</span>
              <span v-if="u.service" class="dim">service</span>
              <span v-else-if="!u.running" class="dim">stopped</span>
              <StackLink v-if="u.stack" :name="u.stack" />
            </span>
            <span v-if="r.usedBy.length > 3" class="dim" :title="r.usedBy.slice(3).map((u) => u.name).join('\n')">and {{ r.usedBy.length - 3 }} more</span>
          </div>
          <div class="obj-meta">
            <span :title="kind === 'volumes' && sizeOf(r) === null && !measuring ? 'Docker gave no size for this volume' : undefined">{{ third(r) }}</span>
            <span class="dim" :title="r.created ? new Date(r.created).toLocaleString() : undefined">{{ r.created ? ago(r.created, now) : '—' }}</span>
          </div>
          <button class="chip-icon" :disabled="!r.remove || busy" :aria-label="`Remove ${r.names[0]}${kind === 'images' ? ` ${r.notes[0]}` : ''}`" :title="r.remove ? shellQuote(r.remove) : whyNot(r)" @click="ask({ row: r })"><Trash2 /></button>
        </li>
      </ul>
      <p v-if="!shown.length" class="dim m-0 px-4 pt-2 pb-6 text-center">{{ !rows ? (error ? '' : 'Reading…') : rows.length ? `No ${T.one} matches.` : `There are no ${kind} on this host.` }}</p>
    </section>

    <ActivityLine :stack="null" />

    <Dialog :open="!!asking" @update:open="(open) => open || (asking = null)">
      <DialogContent class="sm:max-w-[520px]">
        <form v-if="asking && dialog" class="grid min-w-0 gap-4" @submit.prevent="confirm">
          <DialogHeader>
            <DialogTitle class="text-lg font-medium">{{ dialog.title }}</DialogTitle>
            <DialogDescription class="dim">
              This runs <code class="cmd">{{ shellQuote(dialog.command) }}</code>. {{ dialog.text }}
            </DialogDescription>
          </DialogHeader>
          <template v-if="'cleanup' in asking">
            <p v-if="dialog.summary" class="m-0 text-[13.5px] font-medium">{{ dialog.summary }}</p>
            <ul v-if="preview.length" class="output max-h-[36vh]! list-none">
              <li v-for="r in preview" :key="r.id">
                {{ r.names.join(', ') }} <span v-if="kind === 'images'" class="dim">{{ r.notes[0] }}</span>
                <span v-if="r.usedBy.length" class="text-warn">(the stopped {{ r.usedBy.length === 1 ? 'container' : 'containers' }} {{ r.usedBy.map((u) => u.name).join(', ') }} cannot start without it until the stack is deployed again)</span>
              </li>
            </ul>
            <p v-for="note in dialog.notes" :key="note" class="dim m-0 text-[13px]">{{ note }}</p>
          </template>
          <label v-else-if="needsName(asking.row)" class="flex flex-col gap-1.5 text-[13px]">
            <span class="dim">Type the volume name to confirm</span>
            <input v-model="typed" class="textbox font-mono" :placeholder="asking.row.id" required autofocus autocapitalize="off" spellcheck="false" />
          </label>
          <p v-if="askError" class="m-0 text-[13px] text-err" role="alert">{{ askError }}</p>
          <DialogFooter>
            <Button type="button" variant="outline" @click="asking = null">Cancel</Button>
            <Button type="submit" variant="destructive" :disabled="!dialog.ready || sending">{{ dialog.confirm }}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </main>
</template>
