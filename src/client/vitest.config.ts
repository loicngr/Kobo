import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [vue({ template: { transformAssetUrls: {} } })],
  test: {
    environment: 'happy-dom',
    globals: true,
    // Same reason as the backend suite: a busy machine must not turn into false failures.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    setupFiles: ['./src/__tests__/setup.ts'],
    include: ['src/**/*.test.ts'],
  },
  resolve: {
    alias: {
      src: fileURLToPath(new URL('./src', import.meta.url)),
      '#q-app': fileURLToPath(new URL('./node_modules/@quasar/app-vite/exports/wrappers.js', import.meta.url)),
    },
  },
})
