<script setup lang="ts">
// Logs as ordinary page lines, not a terminal: per-service filter, search, timestamps, follow, wrap, download.
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import { api, HOST, messageOf, type LogLine, type Stack } from '@/api.ts'
import { parseAnsi, plainText, searchPattern, tag, tagLevels, type Segment } from '@/lib/text.ts'
import { AnsiText } from './AnsiText.ts'

const props = defineProps<{ stack: Stack }>()

const PAGE = 1000 // lines per request
const MAX = 50_000 // lines kept in the browser

type Line = LogLine & { id: number; plain: string; segments: Segment[]; time: string }
let nextId = 0
const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const toLine = (l: LogLine): Line => {
  const segments = parseAnsi(l.text)
  return { ...l, id: nextId++, plain: plainText(segments).toLowerCase(), segments: tagLevels(segments), time: clock.format(new Date(l.ts)) }
}

const lines = shallowRef<Line[]>([])
const loading = ref(true)
const error = ref('')
const older = reactive({ more: false, loading: false })
const following = ref(true)
const showTime = ref(true)
const wrap = ref(false)
const hidden = reactive(new Set<string>()) // services filtered out
const query = ref('')

// ---- services: one colour each, in the order of the cards ----
const services = computed(() => [...new Set([...props.stack.services.map((s) => s.name), ...lines.value.map((l) => l.service)])])
const colour = (service: string) => `s${services.value.indexOf(service) % 6}`
const tagWidth = computed(() => `${Math.min(Math.max(...services.value.map((s) => s.length), 4), 24) + 1}ch`)
const toggle = (service: string) => void (hidden.has(service) ? hidden.delete(service) : hidden.add(service))

const shown = computed(() => (hidden.size ? lines.value.filter((l) => !hidden.has(l.service)) : lines.value))
// Logs are read from containers on this host. Swarm tasks on other nodes have none here.
const elsewhere = computed(() => props.stack.services.some((s) => s.instances.some((i) => i.state === 'running' && i.node && !i.container)))

// ---- search: highlights hits in the loaded lines and steps through them ----
const needle = computed(() => query.value.trim().toLowerCase())
const pattern = computed(() => searchPattern(query.value.trim()))
const hits = computed(() => (needle.value ? shown.value.filter((l) => l.plain.includes(needle.value)) : []))
const current = ref(-1) // index into hits
const currentId = computed(() => hits.value[current.value]?.id)
const marked = (l: Line) => (pattern.value && l.plain.includes(needle.value) ? tag(l.segments, pattern.value, { mark: true }) : l.segments)

function step(by: number) {
  if (!hits.value.length) return
  current.value = (current.value + by + hits.value.length) % hits.value.length
  following.value = false
  void nextTick(() => scroller.value?.querySelector('.logline.current')?.scrollIntoView({ block: 'center' }))
}
watch(needle, () => (current.value = -1))

// ---- scrolling ----
const scroller = ref<HTMLElement>()
const toBottom = () => scroller.value && (scroller.value.scrollTop = scroller.value.scrollHeight)

function onScroll() {
  const el = scroller.value!
  following.value = el.scrollHeight - el.scrollTop - el.clientHeight < 40
  if (el.scrollTop < 400) void loadOlder()
}

async function loadOlder() {
  const first = lines.value[0]
  if (!first || !older.more || older.loading || lines.value.length >= MAX) return
  older.loading = true
  try {
    const page = await api.logs.history.query({ host: HOST, stack: props.stack.name, before: first.ts, loaded: lines.value.length, limit: PAGE })
    older.more = page.more && page.lines.length > 0
    const el = scroller.value!
    const height = el.scrollHeight
    lines.value = [...page.lines.map(toLine), ...lines.value]
    await nextTick()
    el.scrollTop += el.scrollHeight - height // stay on the line the reader was on
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    older.loading = false
  }
}

function append(batch: LogLine[]) {
  const all = [...lines.value, ...batch.map(toLine)]
  if (all.length > MAX) older.more = true
  lines.value = all.slice(-MAX)
  if (following.value) void nextTick(toBottom)
}

// ---- the stream ----
let stream: { unsubscribe(): void } | undefined
async function start() {
  loading.value = true
  error.value = ''
  try {
    const page = await api.logs.history.query({ host: HOST, stack: props.stack.name, limit: PAGE })
    lines.value = page.lines.map(toLine)
    older.more = page.more
    await nextTick(toBottom)
    stream = api.logs.follow.subscribe(
      { host: HOST, stack: props.stack.name, lastEventId: page.lines.at(-1)?.ts ?? null },
      { onData: (event) => append(event.data) },
    )
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    loading.value = false
  }
}
onMounted(start)
onBeforeUnmount(() => stream?.unsubscribe())
// The first load failed (the server was restarting, say): try again when the stack list is back.
watch(
  () => props.stack,
  () => {
    if (error.value && !loading.value && !stream) void start()
  },
)

function follow() {
  following.value = !following.value
  if (following.value) toBottom()
}

function download() {
  const text = shown.value.map((l) => `${l.ts} ${l.service} ${plainText(l.segments)}\n`).join('')
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
  a.download = `${props.stack.name}-${new Date().toISOString().slice(0, 19).replaceAll(':', '')}.log`
  a.click()
  URL.revokeObjectURL(a.href)
}
</script>

<template>
  <div class="card pane">
    <div class="pane-head">
      <h2>Logs</h2>
      <button class="pill" :class="following ? 'ok' : 'off'" :aria-pressed="following" :title="following ? 'Pause: stop scrolling with new lines' : 'Follow new lines'" @click="follow">
        {{ following ? 'Following' : 'Paused' }}
      </button>
      <span v-if="needle" class="dim push text-[12.5px]">{{ hits.length ? `${current < 0 ? hits.length : `${current + 1} of ${hits.length}`} ${hits.length === 1 ? 'hit' : 'hits'}` : 'No hits' }}</span>
      <label class="field" :class="{ push: !needle }" title="Enter: previous hit, Shift+Enter: next hit">
        <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
        <input v-model="query" type="search" placeholder="Search" aria-label="Search logs" @keydown.enter.prevent="step($event.shiftKey ? 1 : -1)" />
      </label>
    </div>
    <div class="pane-head" style="padding-top: 0">
      <button v-for="s in services" :key="s" class="legend" :class="colour(s)" :aria-pressed="!hidden.has(s)" :title="hidden.has(s) ? `Show ${s}` : `Hide ${s}`" @click="toggle(s)"><i></i>{{ s }}</button>
      <span class="seg push">
        <button :aria-pressed="showTime" @click="showTime = !showTime">Timestamps</button>
        <button :aria-pressed="wrap" @click="wrap = !wrap">Wrap</button>
      </span>
      <button class="link" :disabled="!shown.length" title="Download the loaded lines" @click="download">Download</button>
    </div>

    <div ref="scroller" class="scroll logs" :class="{ wrap, 'no-time': !showTime }" :style="{ '--svc-width': tagWidth, overflowAnchor: 'none' }" tabindex="0" role="log" aria-label="Log lines" @scroll.passive="onScroll">
      <p v-if="elsewhere" class="dim m-0 px-4 pb-1 font-sans">Tasks on other nodes are running too. Their logs are not shown here; that needs an agent on those nodes.</p>
      <p v-if="older.loading || (older.more && lines.length >= MAX)" class="dim m-0 px-4 font-sans">{{ older.loading ? 'Loading older lines…' : `Showing the newest ${MAX.toLocaleString('en')} lines.` }}</p>
      <div v-for="l in shown" :key="l.id" v-memo="[pattern, l.id === currentId, colour(l.service), showTime]" class="logline" :class="{ current: l.id === currentId }">
        <time v-if="showTime" :datetime="l.ts" :title="l.ts">{{ l.time }}</time>
        <span class="svc-tag" :class="colour(l.service)" :title="l.instance">{{ l.service }}</span>
        <span><AnsiText :segments="marked(l)" /></span>
      </div>
      <p v-if="!shown.length" class="dim m-0 px-4 font-sans">
        {{ error || (loading ? 'Loading…' : lines.length ? 'Every service is filtered out.' : stack.status === 'down' ? 'Nothing is deployed, so there are no logs yet.' : 'No log lines yet.') }}
      </p>
    </div>
  </div>
</template>
