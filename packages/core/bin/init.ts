#!/usr/bin/env bun
/**
 * @astrake/server CLI — multi-command dispatcher (`astrake-server`)
 *
 * Usage:
 *   astrake-server                         — show help
 *   astrake-server init                    — interactive project scaffolding wizard
 *   astrake-server migrate                 — apply all pending migrations (production deploy step)
 *   astrake-server migrate --status        — show applied/pending migration list
 *   astrake-server migrate --dry-run       — print SQL without applying
 *   astrake-server sfe-prep                — embed SQL migrations for Single File Executable builds
 */

import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { runInitWizard } from "../src/init-wizard";
import { AstrakeMigrationEngine } from "../src/migrations";
import { AstrakeDatabase } from "../src/db";
import { loadAstrakeConfig } from "../src/config";
import { AstrakeEventEmitter } from "../src/events";
import { loadResources } from "../src/runtime";
import type { AstrakeEventMap } from "../src/types";

const args = process.argv.slice(2);
const command = args[0] ?? "help";

switch (command) {
  case "init":
    await runInitWizard();
    break;

  case "migrate":
    await runMigrate(args.slice(1));
    break;

  case "sfe-prep":
    await runSfePrep();
    break;

  case "schema:diff":
    await runSchemaDiff();
    break;

  default:
    printHelp();
    break;
}

async function runMigrate(flags: string[]): Promise<void> {
  const isStatus = flags.includes("--status");
  const isDryRun = flags.includes("--dry-run");

  const { db, config } = await connectFromCwd();

  try {
    const engine = new AstrakeMigrationEngine(db, config);

    if (isStatus) {
      const { applied, pending } = await engine.status();
      console.log("\nApplied migrations:");
      if (applied.length === 0) {
        console.log("  (none)");
      } else {
        for (const m of applied) {
          console.log(`  ✓ ${m.name}  [${m.applied_at}]`);
        }
      }
      console.log("\nPending migrations:");
      if (pending.length === 0) {
        console.log("  (none — database is up to date)");
      } else {
        for (const name of pending) {
          console.log(`  • ${name}`);
        }
        process.exit(1);
      }
      return;
    }

    if (isDryRun) {
      console.log("\n[dry-run] Migrations that would be applied:\n");
      const results = await engine.applyPending({ dryRun: true });
      if (results.length === 0) {
        console.log("  (none — database is up to date)");
      } else {
        for (const r of results) {
          console.log(`\n── ${r.name} ──\n${r.sql}`);
        }
      }
      return;
    }

    const results = await engine.applyPending();
    if (results.length === 0) {
      console.log("No pending migrations — database is up to date.");
    } else {
      console.log(`\nApplied ${results.length} migration(s) successfully.`);
    }
  } finally {
    await db.close();
  }
}

async function connectFromCwd(): Promise<{
  db: AstrakeDatabase;
  config: Awaited<ReturnType<typeof loadAstrakeConfig>>;
}> {
  const cwd = process.cwd();
  const configPath = path.join(cwd, "astrake.config.ts");

  let config: Awaited<ReturnType<typeof loadAstrakeConfig>>;
  try {
    config = await loadAstrakeConfig(configPath, cwd);
  } catch (err) {
    console.error(`Could not load astrake.config.ts from ${cwd}:\n  ${String(err)}`);
    console.error("\nMake sure you are running this command from your project root.");
    process.exit(1);
  }

  const events = new AstrakeEventEmitter<AstrakeEventMap>();
  const db = new AstrakeDatabase(config.database, events);
  await db.connect();
  return { db, config };
}

function printHelp(): void {
  console.log(`
@astrake/server CLI (bin: astrake-server)

Usage:
  astrake-server init                       Interactive project scaffolding
  astrake-server migrate                    Apply all pending migrations (production pre-deploy)
  astrake-server migrate --status           Show applied / pending migrations
  astrake-server migrate --dry-run          Print SQL without applying
  astrake-server sfe-prep                   Embed *.sql migrations for SFE binary builds
  astrake-server schema:diff                Compare defineResource() schemas against live DB columns

Run commands from your project root (where astrake.config.ts lives).
`);
}

async function runSfePrep(): Promise<void> {
  const cwd = process.cwd();
  const configPath = path.join(cwd, "astrake.config.ts");
  let config;
  try {
    config = await loadAstrakeConfig(configPath, cwd);
  } catch (err) {
    console.error(`Could not load astrake.config.ts from ${cwd}:\n  ${String(err)}`);
    process.exit(1);
  }

  const dir = config.migrations.dir;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    entries = [];
  }

  const fileNames = entries.filter((f) => f.endsWith(".sql")).sort();
  const payload: Record<string, string> = {};
  for (const f of fileNames) {
    payload[f] = await readFile(path.join(dir, f), "utf8");
  }

  const outPath = path.join(dir, "_migrations_embedded.ts");
  const code = `// GENERATED BY ASTRAKE-SERVER SFE-PREP
export const embeddedFiles: Record<string, string> = ${JSON.stringify(payload, null, 2)};
`;
  await writeFile(outPath, code, "utf8");
  console.log(`\nGenerated ${outPath} with ${fileNames.length} embedded migration(s).`);
  console.log(`Pass 'embeddedFiles' from this module to 'migrations.embeddedFiles' in your config.`);
}

async function runSchemaDiff(): Promise<void> {
  const { db, config } = await connectFromCwd();
  try {
    const resources = config.resources
      ? config.resources
      : config.routes
        ? await loadResources(config)
        : [];
    const report = await db.diffResources(resources);

    if (!report.hasDrift) {
      console.log(`Schema conformance OK (${report.entries.length} resource(s) checked, 0 drift).`);
      return;
    }

    console.error("Schema drift detected:\n");
    for (const entry of report.entries) {
      const hasEntryDrift =
        entry.missingTable ||
        entry.missingColumns.length > 0 ||
        entry.extraColumns.length > 0 ||
        entry.typeMismatches.length > 0;
      if (!hasEntryDrift) continue;
      console.error(`  • ${entry.resource} (table: ${entry.table})`);
      if (entry.missingTable) {
        console.error(`      missing table`);
      }
      if (entry.missingColumns.length > 0) {
        console.error(`      missing columns: ${entry.missingColumns.join(", ")}`);
      }
      if (entry.extraColumns.length > 0) {
        console.error(`      extra columns:   ${entry.extraColumns.join(", ")}`);
      }
      for (const m of entry.typeMismatches) {
        console.error(`      type mismatch on "${m.column}": expected ${m.expected}, got ${m.actual}`);
      }
    }
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}
