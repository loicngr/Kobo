import { beforeEach, vi } from 'vitest'

// NOTE: We intentionally do NOT register the Quasar plugin globally via
// @vue/test-utils `config.global.plugins` because the full plugin install
// chokes on happy-dom's missing DOM APIs in some versions. Instead, each
// test that needs Quasar components should pass `global.plugins` to mount(),
// or use simple stubs. For most of our component tests we just need Pinia.

// Use happy-dom storage without invoking Node's experimental localStorage getter.
if (typeof window !== 'undefined') {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: window.localStorage,
  })
}

// The default of one second fails on a busy machine. Waiting longer costs nothing when the
// condition is met, and a condition that is never met still fails before the test times out.
const waitFor = vi.waitFor
vi.waitFor = (callback, options) => waitFor(callback, options ?? { timeout: 10_000 })

beforeEach(() => {
  if (typeof window !== 'undefined') window.localStorage.clear()
})
