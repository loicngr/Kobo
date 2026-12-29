import { defineConfig } from '#q-app'

export default defineConfig((ctx) => {
  const backendPort = import.meta.env.KOBO_BACKEND_PORT || '3300'
  const apiTarget = `http://localhost:${backendPort}`
  const wsTarget = `ws://localhost:${backendPort}`

  return {
    boot: ['i18n', 'network-auth', 'notification-navigation', 'notify-theme'],

    css: ['app.scss'],

    // The Roboto extra was removed: DESIGN.md forbids that typeface by name.
    // 'material-icons' stays — the whole UI uses Quasar's Material icon names.
    extras: ['material-icons'],

    build: {
      alias: {
        src: ctx.appPaths.srcDir,
      },
      target: {
        browser: ['es2022', 'firefox115', 'chrome115', 'safari14'],
        node: 'node26',
      },
      vueRouterMode: 'hash',
      extendViteConf(config) {
        config.build ??= {}
        config.build.rolldownOptions ??= {}
        config.build.rolldownOptions.output = {
          strictExecutionOrder: true,
          codeSplitting: {
            groups: [{ name: 'monaco', test: /node_modules\/monaco-editor\//, maxSize: 400_000 }],
          },
        }
      },
    },

    pwa: {
      workboxMode: 'GenerateSW',
      // Keep live workspace data network-only: Workbox only precaches the
      // versioned application shell and does not install API runtime caching.
      extendPWAGenerateSWOptions(config) {
        config.skipWaiting = false
        config.clientsClaim = true
        // A shared file is opened as a page: the app shell must not answer for it.
        config.navigateFallbackDenylist = [...(config.navigateFallbackDenylist ?? []), /^\/api\//]
        config.importScripts = ['notification-worker.js']
      },
    },

    devServer: {
      port: 8080,
      proxy: {
        '/api': {
          target: apiTarget,
          changeOrigin: true,
        },
        '/ws': {
          target: wsTarget,
          ws: true,
          changeOrigin: true,
        },
      },
    },

    framework: {
      config: {
        dark: true,
        brand: {
          // Mirror of src/css/quasar.variables.scss — keep both in sync.
          primary: '#6c63ff',
          secondary: '#26a69a',
          accent: '#9c27b0',
          dark: '#1a1a2e',
          'dark-page': '#1a1a2e',
          positive: '#21ba45',
          negative: '#c10015',
          info: '#31ccec',
          warning: '#f2c037',
        },
      },
      plugins: ['Notify', 'Dialog'],
    },

    animations: [],
  }
})
