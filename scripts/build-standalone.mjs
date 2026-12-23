import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
await build({
  root,
  configFile: false,
  publicDir: false,
  build: {
    target: 'node22',
    ssr: path.join(root, 'node-functions', 'api', 'index.ts'),
    outDir: path.join(root, 'dist-server'),
    emptyOutDir: true,
    rollupOptions: { output: { entryFileNames: 'api.mjs' } },
  },
})
