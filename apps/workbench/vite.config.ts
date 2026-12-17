import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  // The lazy noVNC viewer probes WebCodecs with top-level await. Keep Vite's
  // other transforms and browser targets intact for the main workbench.
  esbuild: { supported: { "top-level-await": true } },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
  },
});
