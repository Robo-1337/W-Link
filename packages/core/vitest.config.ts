import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 20_000,
    // W-Link's Windows helpers, built once before the tests when their source changed.
    globalSetup: ['test/build-helpers.ts'],
    env: { WLINK_HELPERS_DIR: fileURLToPath(new URL('../../native/helpers/build', import.meta.url)) },
  },
})
