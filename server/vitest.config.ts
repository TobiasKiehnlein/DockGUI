import path from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    env: {
      // Tests only ever talk to local Docker Desktop, whatever the shell's context is,
      DOCKER_CONTEXT: 'desktop-linux',
      // and with a Docker config of their own, without the developer's registry logins (test/setup.ts).
      DOCKER_CONFIG: path.resolve(import.meta.dirname, '../.dev/docker-config'),
    },
    globalSetup: ['test/setup.ts'],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 180_000,
  },
})
