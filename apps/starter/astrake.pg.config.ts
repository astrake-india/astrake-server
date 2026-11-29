import { defineAstrakeConfig } from "@astrake/server";

export default defineAstrakeConfig({
  name: "astrake-todo-pg",
  mode: "development",
  api:  { base: "/api", version: "v1" },
  auth: { mode: "disabled" },
  database: {
    client: "postgresql",
    url:    process.env.PG_URL ?? "postgres://postgres:postgres@localhost:5432/astrake_todo",
    schema: process.env.PG_SCHEMA ?? "public",
    pool:   { min: 2, max: 10 },
    ssl:    false,
  },
  routes: {
    dir: "./src/resources"
  },
  migrations: { dir: "./migrations/pg" },
  docs: { enabled: true },
  cors: { origin: "*" },
});
