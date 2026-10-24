import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "path";

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: "jsdom",
    include: [
      "src/**/*.test.ts",
      "src/**/*.test.tsx",
      "src/**/*.spec.ts",
      "src/**/*.spec.tsx",
    ],
    setupFiles: ["./src/test/setup.ts"],
    /**
     * ONE REACT. `@openreel/ui` (a linked workspace package) imports Radix,
     * and Radix resolved from the hoisted root `node_modules`, where pnpm
     * keeps a SECOND physical copy of react. Externalized, Node loaded that
     * copy, so a Radix component's hooks ran against a React with no
     * dispatcher ("Cannot read properties of null (reading 'useState')").
     * Same for `motion`/`framer-motion` (hoisted the same way). Inlining
     * them lets Vite resolve their `react` import, and `dedupe` below pins
     * that to this app's react.
     */
    server: { deps: { inline: [/@radix-ui\//, /[\/]motion[\/]/, /framer-motion/] } },
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
    },
  },
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@openreel/core": path.resolve(__dirname, "../../packages/core/src"),
    },
  },
});
