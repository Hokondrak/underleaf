import { defineConfig } from 'vite'

export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: {
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/pdfjs-dist/')) return 'pdf-viewer'
          if (id.includes('/katex/')) return 'math-renderer'
          if (id.includes('/@codemirror/') || id.includes('/@lezer/')) return 'source-editor'
          if (id.includes('/prosemirror-')) return 'visual-editor'
        },
      },
    },
  },
})
