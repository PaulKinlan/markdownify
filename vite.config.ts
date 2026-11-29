import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  plugins: process.env.VITEST ? [] : [cloudflare()],
  resolve: {
    alias: {
      turndown: "turndown/lib/turndown.browser.es.js",
    },
  },
  build: {
    target: "es2022",
    sourcemap: false,
  },
});
