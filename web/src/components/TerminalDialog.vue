<script setup lang="ts">
// An interactive shell in a container. xterm.js is used here and nowhere else.
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { onBeforeUnmount, ref, watch } from 'vue'
import { HOST, type Service } from '@/api.ts'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'

const props = defineProps<{ service: Service }>()
defineEmits<{ close: [] }>()

// Only containers on this host can be reached; a swarm task on another node has none here.
const running = props.service.instances.filter((i) => i.state === 'running' && i.container)
const container = ref(running[0]!.container!)
const screen = ref<HTMLElement>()
let cleanup = () => {}

function open(el: HTMLElement) {
  cleanup()
  // A terminal is dark in both themes, in the dark theme's own navy.
  const term = new Terminal({
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono'),
    fontSize: 13,
    cursorBlink: true,
    theme: { background: '#060a1c', foreground: '#e9eefb', cursor: '#e9eefb', selectionBackground: 'rgba(29, 99, 237, 0.45)' },
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  term.open(el)
  fit.fit()

  const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
  const socket = new WebSocket(`${scheme}://${location.host}/exec?host=${HOST}&container=${container.value}&cols=${term.cols}&rows=${term.rows}`)
  socket.binaryType = 'arraybuffer'
  const encoder = new TextEncoder()
  // Binary frames are the terminal itself; text frames are control messages.
  socket.onmessage = (e) => term.write(new Uint8Array(e.data))
  socket.onclose = (e) => term.write(`\r\n\x1b[2m${e.reason || (e.code === 1000 ? 'The shell has exited.' : 'The connection was closed.')}\x1b[0m\r\n`)
  term.onData((data) => socket.readyState === WebSocket.OPEN && socket.send(encoder.encode(data)))
  term.onResize(({ cols, rows }) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify({ type: 'resize', cols, rows })))
  const resized = new ResizeObserver(() => fit.fit())
  resized.observe(el)
  term.focus()

  cleanup = () => {
    resized.disconnect()
    socket.close()
    term.dispose()
    cleanup = () => {}
  }
}

// The dialog renders its content a tick after opening; start when the element exists, restart on another instance.
watch([screen, container], ([el]) => el && open(el), { flush: 'post' })
onBeforeUnmount(() => cleanup())
</script>

<template>
  <Dialog :open="true" @update:open="(o) => !o && $emit('close')">
    <!-- Escape belongs to the shell (vim, less), and a stray click outside must not end the session: only × closes. -->
    <DialogContent class="gap-3 p-4 sm:max-w-[920px]" @open-auto-focus.prevent @escape-key-down.prevent @interact-outside.prevent>
      <DialogHeader class="pr-8">
        <DialogTitle class="flex flex-wrap items-center gap-3 text-[15px] font-medium">
          Terminal in {{ service.name }}
          <select v-if="running.length > 1" v-model="container" class="textbox h-8! w-auto! font-mono text-[12.5px]" aria-label="Instance">
            <option v-for="i in running" :key="i.id" :value="i.container">{{ i.name }}</option>
          </select>
          <code v-else class="dim font-mono text-[12.5px] font-normal">{{ running[0]!.name }}</code>
        </DialogTitle>
        <DialogDescription class="sr-only">An interactive shell inside the container. Closing this window ends it.</DialogDescription>
      </DialogHeader>
      <div class="overflow-hidden rounded-[12px] bg-[#060a1c] p-2.5">
        <div ref="screen" class="h-[min(62vh,560px)]"></div>
      </div>
    </DialogContent>
  </Dialog>
</template>
