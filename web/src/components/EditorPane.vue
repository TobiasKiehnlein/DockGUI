<script setup lang="ts">
import { ref, watch } from 'vue'
import type { Validation } from '@/api.ts'
import CodeEditor from './CodeEditor.vue'

const props = defineProps<{
  composeFile: string
  dirty: boolean
  saving: boolean
  changedOnDisk: boolean
  validation: Validation | null
  error: string
}>()
defineEmits<{ save: []; reload: []; keep: [] }>()
const compose = defineModel<string>('compose', { required: true })
const env = defineModel<string>('env', { required: true })

const tab = ref<'compose' | 'env'>('compose')
// A validation error is about the compose file; show it.
watch(
  () => props.validation,
  (v) => {
    if (v && !v.ok) tab.value = 'compose'
  },
)
</script>

<template>
  <div class="card pane">
    <div class="pane-head">
      <span class="seg" role="tablist">
        <button role="tab" :aria-selected="tab === 'compose'" @click="tab = 'compose'">{{ composeFile }}</button>
        <button role="tab" :aria-selected="tab === 'env'" @click="tab = 'env'">.env</button>
      </span>
      <span class="dim push">{{ saving ? 'Saving…' : dirty ? 'Unsaved changes' : 'Saved' }}</span>
      <button class="btn small" :disabled="!dirty || saving" title="Save (Ctrl/⌘ S)" @click="$emit('save')">Save</button>
    </div>

    <div v-if="changedOnDisk" class="notice nested" role="alert">
      <span class="pill warn">Changed on disk</span>
      <span class="min-w-40 flex-1">These files were changed outside DockGUI, and you have unsaved edits.</span>
      <span class="flex gap-3 whitespace-nowrap">
        <button class="link" @click="$emit('reload')">Reload</button>
        <button class="link" @click="$emit('keep')">Keep mine</button>
      </span>
    </div>
    <div v-if="error" class="notice nested" role="alert"><span class="pill err">Error</span><pre>{{ error }}</pre></div>
    <div v-if="validation && (!validation.ok || validation.message)" class="notice nested" :role="validation.ok ? 'status' : 'alert'">
      <span class="pill" :class="validation.ok ? 'warn' : 'err'">{{ validation.ok ? 'Warning' : 'Not valid' }}</span>
      <pre>{{ validation.message }}</pre>
    </div>

    <CodeEditor v-show="tab === 'compose'" v-model="compose" yaml :label="composeFile" :error-line="validation?.ok ? undefined : validation?.line" :error-message="validation?.message" @save="$emit('save')" />
    <CodeEditor v-show="tab === 'env'" v-model="env" label=".env" @save="$emit('save')" />
  </div>
</template>
