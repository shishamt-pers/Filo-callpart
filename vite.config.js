import { defineConfig } from "vite";
import { loadEnv } from "vite";
import react from "@vitejs/plugin-react";

function localAdminApi() {
  return {
    name: "local-admin-api",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith("/api/admin/")) return next();
        try {
          const { default: handler } = await import("./api/admin/[...path].js");
          await handler(req, res);
        } catch (error) {
          console.error("Local admin API failed:", error);
          if (!res.headersSent) res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        }
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const workerPort = Number(env.PORT || 8787);
  const workerHttp = `http://127.0.0.1:${workerPort}`;

  return {
    plugins: [react(), localAdminApi()],
    server: {
      proxy: {
        "/ws": {
          target: `ws://127.0.0.1:${workerPort}`,
          ws: true,
          changeOrigin: true,
          configure(proxy) {
            proxy.on("proxyReqWs", proxyReq => {
              proxyReq.setHeader("origin", env.ALLOWED_ORIGIN || "http://localhost:5173");
            });
          },
        },
        "/recording": { target: workerHttp, changeOrigin: true },
      },
    },
  };
});
