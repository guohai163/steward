import { defineConfig } from "vite";

export default defineConfig({
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api/v1": "http://127.0.0.1:8080",
      "/s3/": "http://127.0.0.1:8080",
    },
  },
});
