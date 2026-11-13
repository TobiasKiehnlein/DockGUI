<script setup lang="ts">
import { computed, ref } from 'vue'
import { api, messageOf } from '@/api.ts'
import { auth, loadAuth } from '@/state.ts'

const state = computed(() => auth.value!)
const setup = computed(() => state.value.local === 'setup')
// With OIDC configured the local admin is a small secondary link; without it, it is the only way in.
const showLocal = ref(!state.value.oidc)
const password = ref('')
const repeat = ref('')
const busy = ref(false)
// The OIDC callback reports a refusal as /login?error=…
const error = ref(new URLSearchParams(location.search).get('error') ?? '')
// The `autofocus` attribute only works on the first page load, not on a field shown later.
const vFocus = { mounted: (el: HTMLElement) => el.focus() }

async function signIn() {
  if (setup.value && password.value !== repeat.value) return void (error.value = 'The two passwords are not the same.')
  busy.value = true
  error.value = ''
  try {
    await api.auth.login.mutate({ password: password.value })
    await loadAuth() // the page the user asked for stays in the address bar
  } catch (e) {
    error.value = messageOf(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <main class="grid min-h-dvh place-items-center p-5">
    <div class="card flex w-full max-w-[380px] flex-col gap-5 p-7">
      <div class="brand p-0!">
        <span class="logo"><svg viewBox="0 0 24 24"><path d="M12 3 3 8l9 5 9-5-9-5Z" /><path d="m3 12 9 5 9-5" /><path d="m3 16 9 5 9-5" /></svg></span>
        DockGUI
      </div>

      <div v-if="error" class="notice card" role="alert"><span class="pill err">Not signed in</span><span>{{ error }}</span></div>

      <a v-if="state.oidc" class="btn primary text-center" href="/auth/oidc/login">Sign in with single sign-on</a>

      <template v-if="state.local !== 'hidden'">
        <button v-if="!showLocal" class="link self-center text-[13px]" @click="showLocal = true">Use the local admin account</button>
        <form v-else class="flex flex-col gap-3" @submit.prevent="signIn">
          <p v-if="setup" class="dim m-0 text-[13.5px]">No admin password is set yet. Choose one now; it is the break-glass account for when single sign-on is down.</p>
          <!-- The account name is fixed; the hidden field lets password managers file it properly. -->
          <input type="text" name="username" value="admin" autocomplete="username" hidden />
          <label class="flex flex-col gap-1.5 text-[13px]">
            <span class="dim">{{ setup ? 'New admin password' : 'Admin password' }}</span>
            <input v-model="password" v-focus class="textbox" type="password" name="password" required :autocomplete="setup ? 'new-password' : 'current-password'" :minlength="setup ? 8 : undefined" />
          </label>
          <label v-if="setup" class="flex flex-col gap-1.5 text-[13px]">
            <span class="dim">Repeat it</span>
            <input v-model="repeat" class="textbox" type="password" name="repeat" required autocomplete="new-password" />
          </label>
          <button class="btn" :class="{ primary: !state.oidc }" :disabled="busy">{{ setup ? 'Set password and sign in' : 'Sign in as admin' }}</button>
        </form>
      </template>
    </div>
  </main>
</template>
