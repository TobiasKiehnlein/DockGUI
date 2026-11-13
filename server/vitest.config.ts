import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Tests only ever talk to local Docker Desktop, whatever the shell's context is.
    env: { DOCKER_CONTEXT: 'desktop-linux' },
    globalSetup: ['test/setup.ts'],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 180_000,
  },
})
