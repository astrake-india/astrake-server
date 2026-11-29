import { readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import type { AstrakeDatabase, MigrationRecord } from "./db";
import type { ResolvedAstrakeConfig } from "./types";
import type { AstrakeLogger } from "./logger";
import { backupSqliteDatabase, restoreSqliteBackup } from "./sqlite-backup";

export interface MigrationStatus {
  applied: MigrationRecord[];
  pending: string[]; // file stems not yet in the ledger
}

export interface MigrationApplyResult {
  name: string;
  success: boolean;
  dryRun?: boolean;
  sql?: string;
  error?: string;
}

/**
 * AstrakeMigrationEngine
 *
 * Discovers *.sql files in config.migrations.dir (date-prefixed: YYYYMMDD_NNN_description.sql),
 * applies pending migrations in lexicographic order, and records each in the _migrations ledger.
 */
export class AstrakeMigrationEngine {
  constructor(
    private readonly db: AstrakeDatabase,
    private readonly config: ResolvedAstrakeConfig,
    private readonly logger?: AstrakeLogger
  ) {}

  /**
   * Mode-aware entry point called by initAstrakeServer during startup.
   */
  async run(): Promise<void> {
    const mode = this.config.migrations.mode;
    if (mode === "off") return;

    await this.db.ensureMigrationsTable();
    const { pending } = await this.status();

    if (pending.length === 0) return;

    if (mode === "auto") {
      this.logger?.event("migrate", `${pending.length} pending migration(s) — applying now (schema changed / fresh start)...`);
      await this.applyPending();
      return;
    }

    throw new Error(
      `[astrake] ${pending.length} pending migration(s) detected:\n` +
      pending.map((f) => `  • ${f}`).join("\n") +
      `\n\nRun the following command before starting the server:\n  bun run astrake-server migrate`
    );
  }

  /**
   * Return current applied / pending status.
   */
  async status(): Promise<MigrationStatus> {
    await this.db.ensureMigrationsTable();
    const applied = await this.db.getAppliedMigrations();
    const appliedNames = new Set(applied.map((r) => r.name));
    const files = await this.discoverMigrations();
    const fileMap = new Map(files.map((f) => [path.basename(f.name, ".sql"), f.content]));

    for (const appliedMigration of applied) {
      if (fileMap.has(appliedMigration.name)) {
        const content = fileMap.get(appliedMigration.name)!;
        const checksum = sha256(content);
        if (checksum !== appliedMigration.checksum) {
          throw new Error(
            `[astrake] Migration "${appliedMigration.name}" checksum mismatch (expected ${appliedMigration.checksum}, got ${checksum}). Editing applied migrations is prohibited.`
          );
        }
      } else if (!this.config.migrations.allowDowngrade) {
        throw new Error(
          `[astrake] Forward-only guard failed: Migration "${appliedMigration.name}" was applied to the database, but is missing from the local filesystem. Downgrades are blocked by config.migrations.allowDowngrade.`
        );
      }
    }

    const pending = files
      .map((f) => path.basename(f.name, ".sql"))
      .filter((stem) => !appliedNames.has(stem));
    return { applied, pending };
  }

  /**
   * Apply all pending migrations sequentially.
   * @param opts.dryRun — print SQL without applying (used by CLI --dry-run)
   */
  async applyPending(opts: { dryRun?: boolean } = {}): Promise<MigrationApplyResult[]> {
    await this.db.ensureMigrationsTable();

    const applied = await this.db.getAppliedMigrations();
    const appliedMap = new Map(applied.map((r) => [r.name, r]));

    const files = await this.discoverMigrations();
    const pendingFiles = files.filter((f) => !appliedMap.has(path.basename(f.name, ".sql")));

    let backupPath: string | undefined;
    if (pendingFiles.length > 0 && this.config.database.client === "sqlite" && this.config.database.autoBackup && !opts.dryRun) {
      backupPath = await backupSqliteDatabase(this.config.database.url, this.logger, {
        sql: this.db.sql,
        maxRetainedBackups: this.config.database.maxRetainedBackups,
      });
    }

    const results: MigrationApplyResult[] = [];

    for (const file of files) {
      const stem = path.basename(file.name, ".sql");
      const content = file.content;
      if (appliedMap.has(stem)) {
        const existing = appliedMap.get(stem)!;
        const checksum = sha256(content);
        if (checksum !== existing.checksum) {
          throw new Error(`[astrake] Migration "${stem}" checksum mismatch (expected ${existing.checksum}, got ${checksum}). Editing applied migrations is prohibited.`);
        }
        continue;
      }

      const checksum = sha256(content);

      if (this.config.migrations.blockDestructive) {
        const u = content.toUpperCase();
        if (u.includes("DROP TABLE") || u.includes("DROP COLUMN") || u.includes("TRUNCATE") || u.includes("DELETE FROM")) {
          throw new Error(`[astrake] Destructive operation detected in "${stem}". This is blocked by config.migrations.blockDestructive.`);
        }
      }

      if (opts.dryRun) {
        results.push({ name: stem, success: true, dryRun: true, sql: content });
        continue;
      }

      try {
        await this.db.sql.begin(async (sql) => {
          await sql.unsafe(content);
        });
        await this.db.recordMigration(stem, checksum);
        this.logger?.event("migrate:apply", `✓ ${stem}`);
        results.push({ name: stem, success: true });
      } catch (error) {
        const errMsg = String(error);
        this.logger?.event("migrate:error", `✗ ${stem}: ${errMsg}`);
        results.push({ name: stem, success: false, error: errMsg });
        if (backupPath && this.config.database.client === "sqlite") {
          try {
            await this.db.close();
            await restoreSqliteBackup(this.config.database.url, backupPath, this.logger);
            await this.db.connect();
          } catch {}
        }
        throw new Error(`[astrake] Migration "${stem}" failed: ${errMsg}`);
      }
    }

    return results;
  }

  private async discoverMigrations(): Promise<{ name: string; content: string }[]> {
    if (this.config.migrations.embeddedFiles) {
      const entries = Object.entries(this.config.migrations.embeddedFiles);
      return entries
        .filter(([f]) => f.endsWith(".sql"))
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([name, content]) => ({ name, content }));
    }

    const dir = this.config.migrations.dir;
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return [];
    }

    const fileNames = entries.filter((f) => f.endsWith(".sql")).sort();
    const result: { name: string; content: string }[] = [];
    for (const f of fileNames) {
      const content = await readFile(path.join(dir, f), "utf8");
      result.push({ name: f, content });
    }
    return result;
  }
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}
