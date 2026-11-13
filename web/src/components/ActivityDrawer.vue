<script setup lang="ts">
// Every CLI command DockGUI has run: where, what, who, how it ended, and its output as it arrives.
import { computed } from 'vue'
import type { Command } from '@/api.ts'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { ago, duration, parseAnsi, shellQuote } from '@/lib/text.ts'
import { commands, drawer, now } from '@/state.ts'
import { AnsiText } from './AnsiText.ts'

const shown = computed(() => commands.value.filter((c) => !drawer.stack || c.stack === drawer.stack).toReversed())
const stackNames = computed(() => [...new Set(commands.value.map((c) => c.stack).filter((s): s is string => !!s))].sort())
// \r redraws a line in a terminal; here each redraw is simply its own line.
const output = (c: Command) => parseAnsi(c.output.replace(/\r\n?/g, '\n'))
</script>

<template>
  <Sheet v-model:open="drawer.open">
    <SheetContent class="gap-0 p-0" @open-auto-focus.prevent>
      <SheetHeader class="gap-3 p-5 pr-12 pb-3">
        <SheetTitle class="text-lg font-medium">Activity</SheetTitle>
        <SheetDescription class="dim">Every command DockGUI has run since it started, newest first. Variable names from <code class="cmd">.env</code> are listed; their values never are.</SheetDescription>
        <label class="flex items-center gap-2 text-[13px]">
          <span class="dim">Stack</span>
          <select v-model="drawer.stack" class="textbox h-8! w-auto!">
            <option :value="null">All stacks</option>
            <option v-for="s in stackNames" :key="s" :value="s">{{ s }}</option>
            <option v-if="drawer.stack && !stackNames.includes(drawer.stack)" :value="drawer.stack">{{ drawer.stack }}</option>
          </select>
        </label>
      </SheetHeader>

      <div class="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-5 pb-5">
        <p v-if="!shown.length" class="dim">No commands yet{{ drawer.stack ? ' for this stack' : '' }}.</p>
        <details v-for="c in shown" :key="c.id" class="card px-3.5 py-2.5" :open="c.endedAt === null || c.id === drawer.focus || undefined">
          <summary class="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 text-[13.5px]">
            <code class="cmd basis-full">{{ shellQuote(c.argv) }}</code>
            <span v-if="c.endedAt === null" class="pill warn">running</span>
            <span v-else class="pill" :class="c.exitCode === 0 ? 'ok' : 'err'">exit {{ c.exitCode }}</span>
            <span class="dim">{{ duration((c.endedAt ?? now) - c.startedAt) }}</span>
            <span class="dim">{{ c.user }}, {{ ago(c.startedAt, now) }}</span>
            <span v-if="c.stack && !drawer.stack" class="pill off ml-auto">{{ c.stack }}</span>
          </summary>
          <dl class="mt-2.5 mb-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12.5px]">
            <dt class="dim">Folder</dt>
            <dd class="m-0 font-mono break-all">{{ c.cwd }}</dd>
            <template v-if="c.envNames.length">
              <dt class="dim">.env</dt>
              <dd class="m-0 font-mono break-all">{{ c.envNames.join(', ') }}</dd>
            </template>
          </dl>
          <pre v-if="c.output" class="output mt-2.5"><AnsiText :segments="output(c)" /></pre>
          <p v-else class="dim mt-2 mb-0 text-[12.5px]">{{ c.endedAt === null ? 'No output yet.' : 'No output.' }}</p>
        </details>
      </div>
    </SheetContent>
  </Sheet>
</template>
