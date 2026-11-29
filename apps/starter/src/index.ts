import { initAstrakeServer, createModuleContext } from "@astrake/server";
import customRoutes from "./routes/custom.js";

const configPath = process.env.ASTRAKE_CONFIG ?? "./apps/starter/astrake.config.ts";
const server = await initAstrakeServer(configPath);
const _ctx = createModuleContext(server);

console.log(`[astrake] API prefix: ${server.apiPrefix}`);
server.mountModule("/custom", customRoutes, {
  rateLimit: true,
  audit: { hashChain: true },
  openApiTags: ["custom"]
});

const bunServer = Bun.serve({
  port: server.config.server.port,
  fetch: server.fetch,
  websocket: server.websocket,
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    bunServer.stop(true);
    await server.stop();
    process.exit(0);
  });
}

console.log(`[astrake] Todo app running on :${bunServer.port} (${server.config.name})`);
