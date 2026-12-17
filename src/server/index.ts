import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { createServices } from "./context";

const services = await createServices();
const app = createApp(services);
const { config } = services;

const server = serve(
  { fetch: app.fetch, port: config.port, hostname: process.env.HOST ?? "127.0.0.1" },
  (info) => {
    console.log(`[xeera] API listening on http://${info.address}:${info.port}`);
    console.log(`[xeera] data: ${config.dbPath} · worker: ${config.worker.enabled ? "running" : "disabled"}`);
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
