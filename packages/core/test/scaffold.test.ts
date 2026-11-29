import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { scaffoldAstrakeProject } from "../src/init-wizard";

describe("scaffoldAstrakeProject", () => {
  test("creates astrake config and routes in an empty directory", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "astrake-init-"));
    await scaffoldAstrakeProject(
      dir,
      {
        projectName: "demo-app",
        base: "/api",
        version: "v1",
        mode: "development",
        auth: "disabled",
        database: "sqlite",
        routesDir: "routes",
        docs: true,
        realtime: true,
        agentic: false
      },
      false
    );

    const config = await readFile(path.join(dir, "astrake.config.ts"), "utf8");
    const route = await readFile(path.join(dir, "routes", "company.ts"), "utf8");
    expect(config).toContain("defineAstrakeConfig");
    expect(route).toContain('resource: "company"');
  });
});
