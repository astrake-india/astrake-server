import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";

export interface InitAnswers {
  projectName: string;
  base: string;
  version: string;
  mode: "development" | "production";
  auth: "disabled" | "static" | "jwt";
  database: "sqlite" | "mysql" | "postgresql";
  routesDir: string;
  docs: boolean;
  realtime: boolean;
  agentic: boolean;
}

export async function detectExistingBunApp(targetDir: string): Promise<boolean> {
  try {
    const info = await stat(path.join(targetDir, "package.json"));
    return info.isFile();
  } catch {
    return false;
  }
}

export async function runInitWizard(targetDir = process.cwd()): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const existing = await detectExistingBunApp(targetDir);

  const projectName = (await rl.question(`Project name (${path.basename(targetDir)}): `)) || path.basename(targetDir);
  const base = (await rl.question("API base path (/api): ")) || "/api";
  const version = (await rl.question("API version (v1): ")) || "v1";
  const mode = ((await rl.question("Default mode (development/production): ")) || "development") as InitAnswers["mode"];
  const auth = ((await rl.question("Auth mode (disabled/static/jwt): ")) || "disabled") as InitAnswers["auth"];
  const database = ((await rl.question("Database (sqlite/mysql/postgresql): ")) || "sqlite") as InitAnswers["database"];

  const agentic = ((await rl.question("Use recommended AI-agentic project structure? (Y/n): ")) || "y").toLowerCase() !== "n";
  const defaultRoutesDir = agentic ? "src/resources" : "routes";
  const routesDir = (await rl.question(`Resource directory (${defaultRoutesDir}): `)) || defaultRoutesDir;

  const docs = ((await rl.question("Enable docs in development? (Y/n): ")) || "y").toLowerCase() !== "n";
  const realtime = ((await rl.question("Enable realtime (SSE/WebSocket) endpoints? (y/N): ")) || "n").toLowerCase() === "y";

  const answers: InitAnswers = { projectName, base, version, mode, auth, database, routesDir, docs, realtime, agentic };

  rl.close();
  await scaffoldAstrakeProject(targetDir, answers, existing);
  console.log(`@astrake/server initialized in ${targetDir}`);
}

export async function scaffoldAstrakeProject(targetDir: string, answers: InitAnswers, existingApp: boolean): Promise<void> {
  await mkdir(targetDir, { recursive: true });
  await mkdir(path.join(targetDir, answers.routesDir), { recursive: true });
  await mkdir(path.join(targetDir, "src"), { recursive: true });
  await mkdir(path.join(targetDir, "migrations"), { recursive: true });
  if (answers.agentic) {
    await mkdir(path.join(targetDir, "src", "routes"), { recursive: true });
    await mkdir(path.join(targetDir, "src", "services"), { recursive: true });
    await mkdir(path.join(targetDir, "tests"), { recursive: true });
  }

  const packageJsonPath = path.join(targetDir, "package.json");
  const currentPackage = existingApp ? JSON.parse(await readFile(packageJsonPath, "utf8")) : { name: answers.projectName, version: "0.1.0", scripts: {} };

  currentPackage.name ??= answers.projectName;
  currentPackage.private ??= true;
  currentPackage.type ??= "module";
  currentPackage.dependencies = {
    ...(currentPackage.dependencies ?? {}),
    "@astrake/server": "latest"
  };
  currentPackage.scripts = {
    ...(currentPackage.scripts ?? {}),
    "dev:astrake": "bun run src/index.ts"
  };

  const authSnippet =
    answers.auth === "disabled"
      ? `{ mode: "disabled" }`
      : answers.auth === "static"
        ? `{ mode: "static", token: process.env.ASTRAKE_STATIC_TOKEN ?? "change-me" }`
        : `{ mode: "jwt", secret: process.env.ASTRAKE_JWT_SECRET ?? "change-me" }`;

  const dbSnippet =
    answers.database === "sqlite"
      ? `{ client: "sqlite", url: "sqlite://./astrake.db" }`
      : answers.database === "postgresql"
        ? `{ client: "postgresql", url: process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/${answers.projectName}" }`
        : `{ client: "mysql", url: process.env.DATABASE_URL ?? "mysql://root:password@localhost:3306/${answers.projectName}" }`;

  await writeFile(
    packageJsonPath,
    `${JSON.stringify(currentPackage, null, 2)}\n`
  );
  await writeFile(
    path.join(targetDir, "astrake.config.ts"),
    `import { defineAstrakeConfig } from "@astrake/server";

export default defineAstrakeConfig({
  name: ${JSON.stringify(answers.projectName)},
  mode: ${JSON.stringify(answers.mode)},
  api: {
    base: ${JSON.stringify(answers.base)},
    version: ${JSON.stringify(answers.version)}
  },
  auth: ${authSnippet},
  database: ${dbSnippet},
  routes: {
    dir: ${JSON.stringify(answers.routesDir)}
  },
  // Migration files: migrations/YYYYMMDD_NNN_description.sql
  // dev  \u2192 applied automatically on startup
  // prod \u2192 run \`bunx astrake-server migrate\` before deploying
  migrations: {
    dir: "./migrations"
  },
  docs: {
    enabled: ${answers.docs ? "true" : "false"}
  }${answers.realtime ? ",\n  realtime: {\n    enabled: true\n  }" : ""}
});
`
  );
  await writeFile(
    path.join(targetDir, answers.routesDir, "company.ts"),
    `import { defineResource } from "@astrake/server";

export default defineResource({
  resource: "company",
  fields: {
    name: { type: "string", required: true, filterable: true, sortable: true },
    domain: { type: "string", filterable: true, sortable: true },
    active: { type: "boolean", default: true, filterable: true }
  },
  query: {
    defaultPageSize: 20,
    maxPageSize: 100
  }
});
`
  );
  await writeFile(
    path.join(targetDir, "src", "index.ts"),
    `import { initAstrakeServer } from "@astrake/server";

const server = await initAstrakeServer("./astrake.config.ts");

const bunServer = Bun.serve({
  port: server.config.server.port,
  fetch: server.fetch,
  websocket: server.websocket
});

console.log(\`@astrake/server listening on http://localhost:\${bunServer.port}\`);
`
  );
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  await writeFile(
    path.join(targetDir, "migrations", `${today}_001_initial_schema.sql`),
    `-- Migration: ${today}_001_initial_schema
-- Initial schema for ${answers.projectName}.
-- Add future structural changes in new numbered files:
--   ${today}_002_add_column.sql

-- Example: uncomment and adapt the table below to your first resource
-- CREATE TABLE IF NOT EXISTS \`company\` (
--   \`id\`         VARCHAR(191) PRIMARY KEY,
--   \`name\`       TEXT NOT NULL,
--   \`created_at\` TEXT NOT NULL,
--   \`updated_at\` TEXT NOT NULL
-- );
`
  );
  const agentLayoutLine = answers.agentic
    ? `- Declarative resources: \`${answers.routesDir}/\` (\`defineResource\`)
- Procedural OpenAPIHono routes: \`src/routes/\` (mounted via \`server.mountModule()\`)
- Domain services: \`src/services/\`
- Tests: \`tests/\` (\`bun test\`)`
    : `- Declarative resources: \`${answers.routesDir}/\` (\`defineResource\`)
- Entry point: \`src/index.ts\` (\`initAstrakeServer\`, optional \`mountModule()\`)`;

  const agentsMdContent = `# ${answers.projectName} — AI Agent Guide

This application is built with \`@astrake/server\` (composing Bun, Hono, \`@hono/zod-openapi\`, Zod, and \`${answers.database}\`).

## Canonical References (Read Before Coding)
- Complete API contracts & signatures: \`node_modules/@astrake/server/llms-full.txt\`
- Concise reference: \`node_modules/@astrake/server/llms.txt\`
- Framework agent guide: \`node_modules/@astrake/server/AGENTS.md\`
- Open-source credits & MIT disclaimer: \`node_modules/@astrake/server/CREDITS.md\`, \`node_modules/@astrake/server/LICENSE\`
- Upstream repository (all official docs): https://github.com/astrake-india/astrake-server

## Project Layout
- Config: \`astrake.config.ts\` (database: \`${answers.database}\`, auth: \`${answers.auth}\`, api: \`${answers.base}/${answers.version}\`, realtime: \`${answers.realtime ? "enabled" : "disabled"}\`)
- Migrations: \`migrations/\` (\`bunx astrake-server migrate [--status | --dry-run]\`, \`bunx astrake-server sfe-prep\`)
${agentLayoutLine}

## Strict Rules
1. Top-level config uses \`name\`, \`mode\`, \`api\`, \`auth\`, \`database\`, \`routes\`, \`migrations\`. Never use legacy \`db:\`, \`auth.type:\`, or root \`base:\`.
2. In \`defineResource()\`, put fields directly under \`fields: { ... }\`, upload constraints in \`fileOptions\`, \`permissions.roles\` as \`string[]\`, and lowercase \`updateMethod\`.
3. For custom endpoints, use \`new OpenAPIHono<{ Variables: AstrakeHonoVariables }>()\`, \`validate()\`, \`c.var.ok/list/created/noContent/fail\`, \`AstrakeHttpError\`, \`c.var.db.page()\`, and \`server.mountModule()\` before \`Bun.serve(...)\`.
4. Never use \`as any\`. Verify \`@astrake/server\` types in \`node_modules/@astrake/server/dist/src/types.d.ts\`.
5. \`@astrake/server\` is provided "as is" with no guarantees — always verify auth, permissions, validation, and migrations with tests.
`;

  const cursorRulesContent = answers.agentic
    ? `# ${answers.projectName} — @astrake/server Recommended Agentic Structure
1. Read \`AGENTS.md\` and \`node_modules/@astrake/server/llms-full.txt\` before adding or changing code.
2. Put declarative schemas (\`defineResource\`) in \`${answers.routesDir}/\` with flat \`fields: { ... }\`, \`fileOptions\`, and \`permissions.roles: string[]\`.
3. Put procedural endpoints (\`OpenAPIHono<{ Variables: AstrakeHonoVariables }>\`) in \`src/routes/\`, validated with \`validate()\`, returning \`c.var.ok/list/created/noContent/fail\` and \`AstrakeHttpError\`, mounted via \`server.mountModule()\`.
4. Put domain logic in \`src/services/\` and tests in \`tests/\` (\`bun test\`).
5. Prefer built-in \`bun\` \`SQL\`, \`Bun.cron\`, Hono, and Zod primitives rather than external ORMs or queues.
`
    : `# ${answers.projectName} — @astrake/server Custom Structure
1. Read \`AGENTS.md\` and \`node_modules/@astrake/server/llms-full.txt\` before adding or changing code.
2. Place declarative \`defineResource()\` schemas in \`${answers.routesDir}/\` with flat \`fields: { ... }\`, \`fileOptions\`, and \`permissions.roles: string[]\`.
3. Mount optional \`OpenAPIHono<{ Variables: AstrakeHonoVariables }>\` routers in \`src/index.ts\` via \`server.mountModule()\`.
4. Prefer built-in \`bun\` \`SQL\`, \`Bun.cron\`, Hono, and Zod primitives rather than external ORMs or queues.
`;

  const llmsTxtContent = `# ${answers.projectName}

> Built on \`@astrake/server\` (Bun + Hono + \`@hono/zod-openapi\` + Zod + \`${answers.database}\`). Provided "as is" with no guarantees.

- **API Prefix:** \`${answers.base}/${answers.version}\`
- **Database:** \`${answers.database}\` · **Auth:** \`${answers.auth}\` · **Realtime:** \`${answers.realtime ? "enabled" : "disabled"}\`
- **Dev Command:** \`bun run dev:astrake\`
- **Config:** \`astrake.config.ts\`
- **Resources Dir:** \`${answers.routesDir}/\`
- **AI Docs:** Read \`AGENTS.md\` and \`node_modules/@astrake/server/llms-full.txt\`
- **Upstream Docs (GitHub only):** https://github.com/astrake-india/astrake-server
`;

  await writeFile(path.join(targetDir, "AGENTS.md"), agentsMdContent);
  await writeFile(path.join(targetDir, ".cursorrules"), cursorRulesContent);
  await writeFile(path.join(targetDir, "llms.txt"), llmsTxtContent);

  await writeFile(
    path.join(targetDir, "ASTRAKE_SETUP.md"),
    `# @astrake/server Setup

- Config file: \`astrake.config.ts\`
- Resource directory: \`${answers.routesDir}\`
- Migrations directory: \`migrations/\`
- Dev command: \`bun run dev:astrake\`
- Generated REST path: ${answers.base}/${answers.version}/company
${answers.realtime
    ? `- Realtime endpoints:\n  - SSE: ${answers.base}/${answers.version}/company/events\n  - WebSocket: ${answers.base}/${answers.version}/company/ws`
    : `- Realtime endpoints: disabled (add \`realtime: { enabled: true }\` to config to enable)`}
- AI coding context files: \`AGENTS.md\`, \`.cursorrules\`, \`llms.txt\` (plus full spec at \`node_modules/@astrake/server/llms-full.txt\`)
- Documentation & attribution (GitHub only): https://github.com/astrake-india/astrake-server

## Migrations

Add SQL files to \`migrations/\` using this naming convention:

  YYYYMMDD_NNN_description.sql

Development: migrations apply automatically on \`bun run dev:astrake\`.
Production:  run \`bunx astrake-server migrate\` before starting the server.
Status:      \`bunx astrake-server migrate --status\`
`
  );
}
