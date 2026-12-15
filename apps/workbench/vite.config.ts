import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  build: {
    rollupOptions: {
      output: {
        // Keep every emitted chunk under Vite's 500 kB warning threshold so
        // `make check` stays warning-free. Vendor code changes far less often
        // than app code, so separate chunks also cache better.
        manualChunks(id: string) {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("simple-icons") || id.includes("@lobehub/icons-static-svg"))
            return "icons";
          if (id.includes("react") || id.includes("scheduler")) return "react";
          return "vendor";
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
  },
});
