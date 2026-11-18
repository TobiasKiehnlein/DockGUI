<script setup lang="ts">
// The last command DockGUI ran for a stack, or for the host (`stack` is null), with a way to see them all.
import { computed } from 'vue'
import { ago, duration, shellQuote } from '@/lib/text.ts'
import { lastCommand, now, openDrawer } from '@/state.ts'

const props = defineProps<{ stack: string | null }>()
const last = computed(() => lastCommand(props.stack))
</script>

<template>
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
    <span v-else class="dim">No commands have run {{ stack ? 'for this stack' : 'here' }} yet.</span>
    <button class="link push" @click="openDrawer(stack, last?.id)">View all</button>
  </footer>
</template>
