import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// Production CSP (also the value committed in src/renderer/index.html).
const PROD_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'"

// Dev-only CSP: @vitejs/plugin-react injects an inline React Refresh preamble <script>,
// and Vite injects CSS as inline <style> tags for HMR. 'self' already covers the
// same-origin HMR websocket. Never shipped: the plugin below only runs for `serve`.
const DEV_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'"

function devCsp(): Plugin {
  return {
    name: 'pixel-office:dev-csp',
    apply: 'serve',
    transformIndexHtml(html) {
      if (!html.includes(PROD_CSP)) {
        throw new Error('index.html CSP does not match PROD_CSP in electron.vite.config.ts')
      }
      return html.replace(PROD_CSP, DEV_CSP)
    }
  }
}

export default defineConfig({
  main: {},
  preload: {
    build: {
      rolldownOptions: {
        // Sandboxed preload scripts cannot be ES modules, so emit CommonJS even though
        // the package is "type": "module". The .cjs extension keeps Node tooling honest.
        output: { format: 'cjs', entryFileNames: '[name].cjs' }
      }
    }
  },
  renderer: {
    root: resolve('src/renderer'),
    build: {
      rolldownOptions: {
        input: resolve('src/renderer/index.html')
      }
    },
    plugins: [react(), devCsp()]
  }
})
