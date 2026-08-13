import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

export default defineConfig({
  plugins: [react()],
  base: "/admin/",
  build: {
    outDir: path.resolve(__dirname, "../server/awb_server/static/admin"),
    emptyOutDir: true,
  },
  server: {
    port: 5179,
    proxy: {
      "/rpc": "http://127.0.0.1:8788",
      "/claim": "http://127.0.0.1:8788",
      "/health": "http://127.0.0.1:8788",
      "/admin/processes": "http://127.0.0.1:8788",
      "/admin/reap": "http://127.0.0.1:8788",
    },
  },
});
