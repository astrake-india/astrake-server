import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { scaffoldAstrakeProject } from "../src/init-wizard";

describe("scaffoldAstrakeProject", () => {
  test("creates astrake config, routes, and AI context in custom layout", async () => {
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
    const agents = await readFile(path.join(dir, "AGENTS.md"), "utf8");
    const cursorrules = await readFile(path.join(dir, ".cursorrules"), "utf8");
    const llms = await readFile(path.join(dir, "llms.txt"), "utf8");
    const setup = await readFile(path.join(dir, "ASTRAKE_SETUP.md"), "utf8");

    expect(config).toContain("defineAstrakeConfig");
    expect(route).toContain('resource: "company"');
    expect(agents).toContain("node_modules/@astrake/server/llms-full.txt");
    expect(agents).toContain("no guarantees");
    expect(agents).not.toContain("astrake.com");
    expect(cursorrules).toContain("routes/");
    expect(llms).toContain("demo-app");
    expect(llms).toContain("https://github.com/astrake-india/astrake-server");
    expect(setup).toContain("AGENTS.md");
  });

  test("scaffolds agentic structure directories and AI rules when agentic is true", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "astrake-init-agentic-"));
    await scaffoldAstrakeProject(
      dir,
      {
        projectName: "agentic-app",
        base: "/api",
        version: "v1",
        mode: "production",
        auth: "jwt",
        database: "postgresql",
        routesDir: "src/resources",
        docs: false,
        realtime: false,
        agentic: true
      },
      false
    );

    expect((await stat(path.join(dir, "src", "routes"))).isDirectory()).toBe(true);
    expect((await stat(path.join(dir, "src", "services"))).isDirectory()).toBe(true);
    expect((await stat(path.join(dir, "tests"))).isDirectory()).toBe(true);

    const agents = await readFile(path.join(dir, "AGENTS.md"), "utf8");
    const cursorrules = await readFile(path.join(dir, ".cursorrules"), "utf8");
    const llms = await readFile(path.join(dir, "llms.txt"), "utf8");

    expect(agents).toContain("src/routes/");
    expect(agents).toContain("src/services/");
    expect(agents).toContain("postgresql");
    expect(cursorrules).toContain("Recommended Agentic Structure");
    expect(llms).toContain("**Auth:** `jwt`");
    expect(llms).not.toContain("astrake.com");
  });
});
