import { defineAstrakeConfig } from "../src/index";

export default defineAstrakeConfig({
  name: "test-pg",
  mode: "test",
  api:  { base: "/api", version: "v1" },
  auth: { mode: "disabled" },
  database: {
    client: "postgresql",
    url:    process.env.TEST_PG_URL ?? "postgres://astrake_test:astrake_test@localhost:5432/astrake_test",
    schema: "astrake_test_schema",
    pool:   { min: 1, max: 5 },
    ssl:    false,
  },
  migrations: { mode: "off" },
});
