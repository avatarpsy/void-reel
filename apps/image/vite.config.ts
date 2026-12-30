import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

export default defineConfig({
  // Served from /image/, so every emitted URL has to say so. Without this Vite
  // defaults to "/" and the built index.html asks for /assets/index-*.js, which
  // is not where the assets are — the website answers that with a redirect, the
  // browser never gets JavaScript, and the editor is a blank page. The board has
  // carried `base: '/board/'` since it was written; this app never had the line.
  base: "/image/",
  plugins: [react()],
  assetsInclude: ["**/*.wasm"],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  worker: { format: "es" },
  optimizeDeps: { exclude: ["onnxruntime-web"] },
  build: {
    target: "esnext",
    chunkSizeWarningLimit: 1000,
    rollupOptions: {
      output: {
        manualChunks: (id) => {
          if (id.includes("node_modules/react") || id.includes("node_modules/react-dom") || id.includes("node_modules/scheduler")) {
            return "vendor-react";
          }
          if (id.includes("node_modules/zustand")) {
            return "vendor-zustand";
          }
          if (id.includes("node_modules/@radix-ui")) {
            return "vendor-radix";
          }
          if (id.includes("node_modules/lucide-react")) {
            return "vendor-icons";
          }
          if (id.includes("components/editor/canvas/Canvas")) {
            return "editor-canvas";
          }
          if (id.includes("components/editor/ExportDialog")) {
            return "editor-export";
          }
          if (id.includes("components/editor/inspector")) {
            return "editor-inspector";
          }
        },
      },
    },
  },
  server: {
    port: 5174,
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
  preview: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
});
