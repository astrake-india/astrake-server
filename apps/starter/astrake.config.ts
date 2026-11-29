import { defineAstrakeConfig } from "@astrake/server";

export default defineAstrakeConfig({
  name: "astrake-todo-sqlite",
  mode: "development",
  api:  { base: "/api", version: "v1" },
  auth: { mode: "disabled" },
  database: { client: "sqlite", url: "sqlite://./astrake.db", autoBackup: true },
  routes: {
    dir: "./src/resources"
  },
  migrations: { dir: "./migrations/sqlite" },
  docs: { enabled: true },
  realtime: { enabled: true },
  cors: { origin: "*" },
  rateLimit: {
    enabled: true,
    max: 100,
    windowMs: 60000,
    store: "memory"
  },
  schedule: [
    {
      name: "Cleanup logs",
      cron: "0 0 * * *",
      log: true,
      handler: async () => {
        console.log("Running scheduled cleanup task!");
      }
    }
  ]
});
