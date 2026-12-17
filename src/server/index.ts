import fs from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { createApp } from "./app";
import { createServices } from "./context";
import { loadDotEnv } from "./dotenv";

loadDotEnv();
const services = await createServices();
const api = createApp(services);
const { config } = services;

// Node serves the built SPA from dist/ (the Cloudflare Worker uses the assets
// binding instead and imports createApp() directly).
const distDir = path.resolve(process.cwd(), "dist");
const indexFile = path.join(distDir, "index.html");
let handler: Hono<any> = api;
if (fs.existsSync(indexFile)) {
  const root = path.relative(process.cwd(), distDir).replace(/\\/g, "/") || ".";
  const html = fs.readFileSync(indexFile, "utf8");
  const app = new Hono();
  app.use("/assets/*", serveStatic({ root }));
  app.get("/favicon.ico", (c) => c.body(null, 204));
  app.use("*", async (c, next) => {
    if (c.req.method === "GET" && !c.req.path.startsWith("/api/") && c.req.path !== "/favicon.ico") {
      return c.html(html);
    }
    return next();
  });
  app.all("*", (c) => api.fetch(c.req.raw));
  handler = app;
}

const server = serve(
  { fetch: handler.fetch, port: config.port, hostname: process.env.HOST ?? "127.0.0.1" },
  (info) => {
    console.log(`[xeera] API listening on http://${info.address}:${info.port}`);
    console.log(`[xeera] data: ${config.databaseUrl ? "postgres" : config.dbPath} · worker: ${config.worker.enabled ? "running" : "disabled"}`);
  },
);

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  services.worker.stop();
  server.close(async () => {
    await services.dispose();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3_000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
