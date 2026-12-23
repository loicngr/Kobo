import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/__tests__/**/*.test.ts'],
    globals: true,
    // Many tests drive real git repositories or start a real server, and many hooks reload the
    // modules. A busy machine takes over ten times longer, which short limits turn into false
    // failures. These only stop a test that hangs.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Runs ONCE per test process, before any test module is loaded.
    // Pins KOBO_HOME to a tmp dir so no test can ever accidentally write
    // to the developer's real ~/.config/kobo/ database.
    setupFiles: ['src/__tests__/vitest.setup.ts'],
  },
})
