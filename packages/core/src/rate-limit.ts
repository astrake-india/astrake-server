import type { Context, MiddlewareHandler } from "hono";
import type { AstrakeDatabaseConfig } from "./types";

type DbClient = AstrakeDatabaseConfig["client"];

const requestIpMap = new WeakMap<Request, string>();

/**
 * Records the real socket remote address for a Request (called by server.fetch).
 */
export function registerRequestIp(request: Request, ip: string): void {
  if (ip) {
    requestIpMap.set(request, ip);
  }
}

/**
 * Resolves the client IP safely without trusting spoofable proxy headers unless `trustProxy` is enabled.
 */
export function getClientIp(c: Context, trustProxy: boolean | string[] = false): string {
  const socketIp =
    requestIpMap.get(c.req.raw) ??
    (c.env as { server?: { requestIP?: (req: Request) => { address?: string } | null } } | undefined)?.server?.requestIP?.(c.req.raw)?.address;

  if (!trustProxy) {
    return socketIp || "unknown";
  }

  if (Array.isArray(trustProxy)) {
    if (!socketIp || !trustProxy.includes(socketIp)) {
      return socketIp || "unknown";
    }
    const xff = c.req.header("x-forwarded-for");
    if (xff) {
      const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
      for (let i = parts.length - 1; i >= 0; i--) {
        const candidate = parts[i]!;
        if (!trustProxy.includes(candidate)) {
          return candidate;
        }
      }
      if (parts[0]) return parts[0];
    }
    return c.req.header("cf-connecting-ip")?.trim() || c.req.header("x-real-ip")?.trim() || socketIp;
  }

  const xff = c.req.header("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  return c.req.header("cf-connecting-ip")?.trim() || c.req.header("x-real-ip")?.trim() || socketIp || "unknown";
}

export interface RateLimitStore {
  increment(key: string, windowMs: number): Promise<{ count: number; resetAt: number }>;
}

export class MemoryRateLimitStore implements RateLimitStore {
  private counters = new Map<string, { count: number; resetAt: number }>();
  private opsSincePrune = 0;
  private readonly maxEntries: number;

  constructor(opts?: { maxEntries?: number }) {
    this.maxEntries = opts?.maxEntries ?? 10_000;
  }

  private pruneExpired(now: number): void {
    for (const [k, v] of this.counters.entries()) {
      if (now > v.resetAt) {
        this.counters.delete(k);
      }
    }
  }

  async increment(key: string, windowMs: number) {
    const now = Date.now();
    this.opsSincePrune++;
    if (this.opsSincePrune >= 250 || this.counters.size > 2000) {
      this.opsSincePrune = 0;
      this.pruneExpired(now);
    }

    const entry = this.counters.get(key);
    if (!entry || now > entry.resetAt) {
      if (!entry && this.counters.size >= this.maxEntries) {
        this.pruneExpired(now);
        while (this.counters.size >= this.maxEntries) {
          const oldestKey = this.counters.keys().next().value;
          if (oldestKey === undefined) break;
          this.counters.delete(oldestKey);
        }
      }
      const resetAt = now + windowMs;
      this.counters.set(key, { count: 1, resetAt });
      return { count: 1, resetAt };
    } else {
      entry.count++;
      return { count: entry.count, resetAt: entry.resetAt };
    }
  }
}

export class DatabaseRateLimitStore implements RateLimitStore {
  private initPromise: Promise<void>;
  private readonly client: DbClient;
  private readonly schema?: string;

  constructor(
    private sql: import("bun").SQL,
    opts?: { client?: DbClient; schema?: string } | string
  ) {
    if (typeof opts === "string") {
      this.client = "postgresql";
      this.schema = opts;
    } else {
      this.client = opts?.client ?? "postgresql";
      this.schema = opts?.schema;
    }
    this.initPromise = this.init().catch((err) => {
      console.error("[astrake:rate-limit] Error initializing table:", err);
    });
  }

  private get tableName(): string {
    if (this.client === "postgresql") {
      const safeSchema = this.schema && this.schema !== "public" ? this.schema.replace(/[`"]/g, "") : undefined;
      return safeSchema ? `"${safeSchema}"."_astrake_rate_limits"` : `"_astrake_rate_limits"`;
    }
    return "`_astrake_rate_limits`";
  }

  private async init() {
    const table = this.tableName;
    if (this.client === "postgresql") {
      await this.sql.unsafe(`
        CREATE TABLE IF NOT EXISTS ${table} (
          key TEXT PRIMARY KEY,
          count INTEGER NOT NULL,
          reset BIGINT NOT NULL
        )
      `);
    } else if (this.client === "mysql") {
      await this.sql.unsafe(`
        CREATE TABLE IF NOT EXISTS ${table} (
          \`key\` VARCHAR(255) PRIMARY KEY,
          \`count\` INTEGER NOT NULL,
          \`reset\` BIGINT NOT NULL
        )
      `);
    } else {
      await this.sql.unsafe(`
        CREATE TABLE IF NOT EXISTS ${table} (
          \`key\` TEXT PRIMARY KEY,
          \`count\` INTEGER NOT NULL,
          \`reset\` INTEGER NOT NULL
        )
      `);
    }
  }

  async increment(key: string, windowMs: number) {
    await this.initPromise;
    const table = this.tableName;
    const safeKey = this.client === "mysql"
      ? key.replace(/\\/g, "\\\\").replace(/'/g, "''")
      : key.replace(/'/g, "''");
    const now = Date.now();
    const reset = now + windowMs;

    if (this.client === "mysql") {
      const rows = await this.sql.begin(async (tx) => {
        await tx.unsafe(`
          INSERT INTO ${table} (\`key\`, \`count\`, \`reset\`)
          VALUES ('${safeKey}', 1, ${reset})
          ON DUPLICATE KEY UPDATE
            \`count\` = IF(\`reset\` < ${now}, 1, \`count\` + 1),
            \`reset\` = IF(\`reset\` < ${now}, ${reset}, \`reset\`)
        `);
        return await tx.unsafe<{ count: number | string; reset: number | string }[]>(
          `SELECT \`count\`, \`reset\` FROM ${table} WHERE \`key\` = '${safeKey}' LIMIT 1`
        );
      });
      const row = rows[0] ?? { count: 1, reset };
      return { count: Number(row.count), resetAt: Number(row.reset) };
    }

    const qKey = this.client === "postgresql" ? "key" : "`key`";
    const qCount = this.client === "postgresql" ? "count" : "`count`";
    const qReset = this.client === "postgresql" ? "reset" : "`reset`";
    const query = `
      INSERT INTO ${table} (${qKey}, ${qCount}, ${qReset})
      VALUES ('${safeKey}', 1, ${reset})
      ON CONFLICT (${qKey}) DO UPDATE SET
        ${qCount} = CASE WHEN ${table}.${qReset} < ${now} THEN 1 ELSE ${table}.${qCount} + 1 END,
        ${qReset} = CASE WHEN ${table}.${qReset} < ${now} THEN ${reset} ELSE ${table}.${qReset} END
      RETURNING ${qCount} AS count, ${qReset} AS reset
    `;
    const rows = await this.sql.unsafe<{ count: number | string; reset: number | string }[]>(query);
    const row = rows[0] ?? { count: 1, reset };
    return { count: Number(row.count), resetAt: Number(row.reset) };
  }
}

export interface RateLimitOptions {
  /** Maximum number of requests per window. */
  limit: number;
  /** Time window in milliseconds. */
  windowMs: number;
  /** Custom key extraction function. */
  keyFn?: (c: Context) => string;
  /** Trust X-Forwarded-For / X-Real-IP / CF-Connecting-IP headers (default: false). */
  trustProxy?: boolean | string[];
  store?: RateLimitStore;
}

export function rateLimit(opts: RateLimitOptions): MiddlewareHandler {
  const { limit, windowMs, keyFn, trustProxy = false } = opts;
  const store = opts.store ?? new MemoryRateLimitStore();

  return async function rateLimitMiddleware(c, next) {
    const key = keyFn ? keyFn(c) : getClientIp(c, trustProxy);

    const entry = await store.increment(key, windowMs);
    const remaining = Math.max(0, limit - entry.count);
    const resetSeconds = Math.ceil(entry.resetAt / 1000);

    c.header("X-RateLimit-Limit", String(limit));
    c.header("X-RateLimit-Remaining", String(remaining));
    c.header("X-RateLimit-Reset", String(resetSeconds));

    if (entry.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - Date.now()) / 1000));
      c.header("Retry-After", String(retryAfter));
      return c.json({ ok: false, error: "Too many requests" }, 429);
    }

    await next();
  };
}
