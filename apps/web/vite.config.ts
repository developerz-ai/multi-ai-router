import { brotliCompressSync, gzipSync } from "node:zlib"
import solid from "@solidjs/vite-plugin"
import { defineConfig, type Plugin } from "vite"

// The API in production serves this bundle from its own origin, so there is no
// CORS layer to configure. Dev has two ports, and proxying the API's path
// prefixes back through Vite keeps the origin single there too — cookie auth
// and CSRF behave in dev exactly as they do in the image.
const API_ORIGIN = "http://localhost:8080"

const proxyToApi = {
  target: API_ORIGIN,
  changeOrigin: false,
  // SSE and streamed completions must not be buffered by the dev proxy.
  ws: false,
}

// The prefixes the API actually mounts. A proxy path that is *nearly* right
// fails silently — the request lands on Vite's own 404 and reads as a broken
// API rather than a broken config, which is exactly what `/admin` did here
// while the API mounts `/api/admin`.
//
//   /api      — every `ADMIN_*_BASE_PATH` in apps/api/src/routes/admin/*.ts is
//               `/api/admin/<group>`. One prefix, not five, so a new admin
//               group needs no change here.
//   /v1       — apps/api/src/routes/v1/, mounted at `DATA_PLANE_BASE_PATH`.
//   /healthz  — apps/api/src/routes/health.ts. Unguarded by design.
//   /readyz   — likewise.
//   /metrics  — apps/api/src/routes/metrics.ts.
//   /.well-known/oauth-authorization-server
//             — how a client given only this router's address finds `/v1/connect/*`.
//
// Only the dev server needs the list: Vite answers any other path with the page.
// The router answers a console screen with it and nothing else
// (apps/api/src/routes/spa.ts).
const API_PREFIXES = [
  "/api",
  "/v1",
  "/healthz",
  "/readyz",
  "/metrics",
  "/.well-known/oauth-authorization-server",
] as const

/**
 * A `.br` and a `.gz` beside every script and stylesheet, for the router to send as they are
 * (apps/api/src/routes/spa.ts). Both, because a browser asks for Brotli over HTTPS only, and a
 * console on a LAN address is often plain HTTP. Source maps stay as they are: only devtools asks.
 */
function precompress(): Plugin {
  return {
    name: "precompress",
    apply: "build",
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        for (const file of Object.values(bundle)) {
          if (!/\.(js|css)$/.test(file.fileName)) continue
          const source = file.type === "chunk" ? file.code : file.source
          this.emitFile({
            type: "asset",
            fileName: `${file.fileName}.br`,
            source: brotliCompressSync(source),
          })
          this.emitFile({
            type: "asset",
            fileName: `${file.fileName}.gz`,
            source: gzipSync(source),
          })
        }
      },
    },
  }
}

export default defineConfig({
  plugins: [solid(), precompress()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: Object.fromEntries(API_PREFIXES.map((prefix) => [prefix, proxyToApi])),
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: true,
    // One chunk per screen and one for what two or more of them use, the framework included. Left
    // alone, the bundler cuts a chunk per combination of screens: 53 files on Accounts, and the
    // router speaks HTTP/1.1, where a browser fetches six at a time.
    rolldownOptions: {
      output: {
        codeSplitting: { groups: [{ name: "shared", test: /src/, minShareCount: 2 }] },
      },
    },
  },
})
