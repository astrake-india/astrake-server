import { access } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AstrakeAuthConfig, AstrakeConfig, ResolvedAstrakeConfig } from "./types";

/**
 * Defines and types an `@astrake/server` configuration object.
 *
 * @example
 * ```typescript
 * import { defineAstrakeConfig } from "@astrake/server";
 *
 * export default defineAstrakeConfig({
 *   name: "my-app",
 *   mode: "development",
 *   api: { base: "/api", version: "v1" },
 *   database: { client: "postgresql", url: process.env.PG_URL! },
 *   auth: { mode: "jwt", secret: process.env.JWT_SECRET! },
 *   routes: { dir: "./src/resources" }
 * });
 * ```
 */
export function defineAstrakeConfig<TConfig extends AstrakeConfig>(config: TConfig): TConfig {
  return config;
}

export async function loadAstrakeConfig(
  configOrPath: AstrakeConfig | string,
  cwd = process.cwd()
): Promise<ResolvedAstrakeConfig> {
  const loaded = typeof configOrPath === "string" ? await importConfigFile(configOrPath, cwd) : configOrPath;
  return resolveAstrakeConfig(loaded, typeof configOrPath === "string" ? path.dirname(path.resolve(cwd, configOrPath)) : cwd);
}

async function importConfigFile(configPath: string, cwd: string): Promise<AstrakeConfig> {
  const absolute = path.resolve(cwd, configPath);
  await access(absolute);
  const mod = await import(pathToFileURL(absolute).href);
  const config = mod.default ?? mod.config;
  if (!config) {
    throw new Error(`Missing default export from ${absolute}`);
  }
  return config satisfies AstrakeConfig;
}

function validateTimeZone(timeZone: string, label: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new Error(`Invalid IANA timezone "${timeZone}" in ${label}.`);
  }
}

export function resolveAstrakeConfig(config: AstrakeConfig, rootDir: string): ResolvedAstrakeConfig {
  validateAuth(config.mode, config.auth);

  if (config.scheduleOptions?.timezone) {
    validateTimeZone(config.scheduleOptions.timezone, "scheduleOptions.timezone");
  }
  if (config.schedule) {
    for (const task of config.schedule) {
      if (task.timezone) {
        validateTimeZone(task.timezone, `schedule task "${task.name}"`);
      }
    }
  }

  const migrationMode = config.migrations?.mode ?? (
    config.mode === "development" ? "auto"
    : config.mode === "production" ? "strict"
    : "off"
  );

  return {
    ...config,
    rootDir,
    database: {
      ...config.database,
      autoBackup: config.database.autoBackup ?? (config.database.client === "sqlite" && config.mode === "production")
    },
    server: {
      port: config.server?.port ?? 3000,
      trustProxy: config.server?.trustProxy ?? false
    },
    docs: {
      enabled: config.docs?.enabled ?? config.mode !== "production",
      path: config.docs?.path ?? "/__astrake/docs",
      openApiPath: config.docs?.openApiPath ?? "/__astrake/openapi.json"
    },
    realtime: {
      enabled: config.realtime?.enabled ?? false,
      sseSuffix: config.realtime?.sseSuffix ?? "events",
      websocketSuffix: config.realtime?.websocketSuffix ?? "ws",
      heartbeatIntervalMs: config.realtime?.heartbeatIntervalMs ?? 25_000,
      maxReplayBuffer: config.realtime?.maxReplayBuffer ?? 100,
      allowClientPublish: config.realtime?.allowClientPublish ?? false,
      allowQueryToken: config.realtime?.allowQueryToken ?? true,
      cookieName: config.realtime?.cookieName,
      ticketTtlMs: config.realtime?.ticketTtlMs ?? 30_000
    },
    logging: {
      level: config.logging?.level ?? (
        config.mode === "development" ? "verbose" : config.mode === "production" ? "minimal" : "silent"
      )
    },
    cors: {
      origin: config.cors?.origin ?? (config.mode === "development" ? "*" : ""),
      methods: [
        ...new Set([
          ...(config.cors?.methods ?? ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]),
          ...(config.cors?.allowMethods ?? [])
        ])
      ],
      headers: [
        ...new Set([
          ...(config.cors?.headers ?? ["Content-Type", "Authorization"]),
          ...(config.cors?.allowHeaders ?? [])
        ])
      ],
      credentials: config.cors?.credentials ?? false,
      exposeHeaders: config.cors?.exposeHeaders,
      maxAge: config.cors?.maxAge,
      passthrough: config.cors?.passthrough
    },
    upload: config.upload ? {
      ...config.upload,
      serveAt: config.upload.serveAt ?? "/__astrake/uploads",
      auth: config.upload.auth ?? (config.auth.mode === "disabled" ? "public" : "protected"),
      defaultMaxSize: config.upload.defaultMaxSize ?? "10MB",
      defaultMaxCount: config.upload.defaultMaxCount ?? 20
    } : undefined,
    bulk: {
      enabled: config.bulk?.enabled ?? true,
      maxBatchSize: config.bulk?.maxBatchSize ?? 500
    },
    rateLimit: {
      enabled: config.rateLimit?.enabled ?? false,
      max: config.rateLimit?.max ?? 100,
      windowMs: config.rateLimit?.windowMs ?? 60000,
      store: config.rateLimit?.store ?? "memory"
    },
    multiTenancy: {
      enabled: config.multiTenancy?.enabled ?? false,
      tenantIdField: config.multiTenancy?.tenantIdField ?? "tenant_id"
    },
    migrations: {
      dir: path.resolve(rootDir, config.migrations?.dir ?? "migrations"),
      mode: migrationMode,
      allowDowngrade: config.migrations?.allowDowngrade ?? false,
      blockDestructive: config.migrations?.blockDestructive ?? (config.mode === "production"),
      embeddedFiles: config.migrations?.embeddedFiles
    }
  };
}

export function validateAuth(mode: AstrakeConfig["mode"], auth: AstrakeAuthConfig): void {
  if (mode === "production" && auth.mode === "disabled") {
    throw new Error("Production mode requires Astrake auth to be configured.");
  }

  if (auth.mode === "static" && !auth.token) {
    throw new Error("Static auth requires a token.");
  }

  if (auth.mode === "jwt" && !auth.secret) {
    throw new Error("JWT auth requires a secret.");
  }

  if (auth.mode === "custom" && typeof auth.verify !== "function") {
    throw new Error("Custom auth requires a verify function.");
  }
}
