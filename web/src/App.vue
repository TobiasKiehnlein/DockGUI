<script setup lang="ts">
import { computed, watch, watchEffect } from 'vue'
import ActivityDrawer from './components/ActivityDrawer.vue'
import Login from './components/Login.vue'
import ObjectsPage from './components/ObjectsPage.vue'
import SettingsPage from './components/SettingsPage.vue'
import Sidebar from './components/Sidebar.vue'
import StackDetail from './components/StackDetail.vue'
import { auth, go, loadAuth, page, path, selectedName, SETTINGS, stacks } from './state.ts'

void loadAuth()

const stack = computed(() => stacks.value?.find((s) => s.name === selectedName.value) ?? null)

// The open stack was deleted: go back to the start instead of showing "no such stack".
watch(stack, (now, before) => {
  if (before && !now && selectedName.value === before.name) go('/', { replace: true, force: true })
})

watchEffect(() => {
  if (auth.value?.user && path.value === '/login') go('/', { replace: true, force: true })
})
</script>

<template>
  <template v-if="auth">
    <Login v-if="!auth.user" />
    <div v-else class="app">
      <Sidebar />
      <ObjectsPage v-if="page" :key="page" :kind="page" />
      <SettingsPage v-else-if="path === SETTINGS" />
      <StackDetail v-else-if="stack" :key="stack.name" :stack="stack" />
      <main v-else class="detail place-content-center text-center">
        <template v-if="stacks">
          <h1 class="m-0 text-2xl font-medium">{{ selectedName ? `There is no stack called “${selectedName}”` : 'No stack selected' }}</h1>
          <p class="dim mt-2">Pick a stack from the list, or create one with the + button.</p>
        </template>
      </main>
      <ActivityDrawer />
    </div>
  </template>
</template>
