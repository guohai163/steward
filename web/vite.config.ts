import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Connect, type Plugin } from "vite";

function protectLoginRoute(token: string): Plugin {
  const loginPath = /^[0-9a-f]{32}$/.test(token) ? `/login/${token}` : "";
  const guard: Connect.NextHandleFunction = (request, response, next) => {
    const pathname = request.url?.split("?", 1)[0];
    if (pathname === "/login" || pathname?.startsWith("/login/")) {
      if (pathname !== loginPath) {
        response.statusCode = 404;
        response.end("Not found");
        return;
      }
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Referrer-Policy", "no-referrer");
      response.setHeader("X-Robots-Tag", "noindex");
    }
    next();
  };
  return {
    name: "steward-login-route",
    configureServer: (server) => { server.middlewares.use(guard); },
    configurePreviewServer: (server) => { server.middlewares.use(guard); },
  };
}

export default defineConfig(({ mode }) => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const { STEWARD_LOGIN_TOKEN = "" } = loadEnv(mode, root, "STEWARD_LOGIN_TOKEN");
  return {
    plugins: [protectLoginRoute(STEWARD_LOGIN_TOKEN)],
    server: {
      port: 5173,
      strictPort: true,
      proxy: {
        "/api/v1": "http://127.0.0.1:8080",
        "/s3/": "http://127.0.0.1:8080",
      },
    },
  };
});
