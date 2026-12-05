import type { BunWebSocketHandler } from "hono/bun";
import type { Hono, Context } from "hono";
import type { AstrakeEmailConfig, AstrakeEmailService } from "./email";
import type { AstrakeAIConfig, AstrakeAIService, AstrakeAIChatMessage, AIUsageSummary } from "./ai";

export type AstrakeMode = "development" | "production" | "test";

export type FilterOperator =
  | "eq" | "neq" | "gt" | "gte" | "lt" | "lte"
  | "in" | "nin" | "like" | "ilike" | "isnull" | "notnull";

export type FieldType = "string" | "number" | "decimal" | "boolean" | "json" | "datetime" | "file" | "file[]";

export interface FileFieldOptions {
  accept?: string[];       // e.g. ["image/*", ".pdf"]
  maxSize?: string;        // e.g. "10MB"
  maxCount?: number;       // max files for file[] fields
  public?: boolean;        // mark uploaded files from this field as publicly readable
}

export interface ResourceField {
  type: FieldType;
  required?: boolean;
  description?: string;
  filterable?: boolean;
  sortable?: boolean;
  searchable?: boolean;
  default?: unknown;
  hidden?: boolean;
  writeOnly?: boolean;
  encrypted?: boolean;
  readOnly?: boolean;
  createOnly?: boolean;
  immutable?: boolean;
  precision?: number;
  scale?: number;
  unique?: boolean;
  indexed?: boolean;
  visibleTo?: string[];
  fileOptions?: FileFieldOptions;  // only used when type is "file" or "file[]"
}

export interface ComputedFieldContext {
  auth?: AstrakeAuthResult;
  database: import("./db").AstrakeDatabase;
}

export interface ComputedFieldDef {
  type?: FieldType;
  description?: string;
  resolve: (record: Record<string, unknown>, ctx: ComputedFieldContext) => Promise<unknown> | unknown;
}

export type ComputedFields = Record<string, ComputedFieldDef>;

export interface ResourceRelation {
  resource: string;             // name of the related resource
  foreignKey: string;           // for belongsTo: FK field on THIS resource; for hasMany: FK field on the RELATED resource
  type: "belongsTo" | "hasMany";
  matchOn?: string;             // field on the RELATED resource to match FK against (default: "id")
}

export interface BulkResult {
  success: boolean;
  id?: string;
  data?: Record<string, unknown>;
  error?: string;
}

export interface ResourceExportCsvOptions {
  columns?: string[];   // explicit column list; defaults to all non-hidden schema fields
  filename?: string;    // download filename; defaults to "{resource}-export.csv"
  /** Maximum rows to export. Defaults to 10_000. */
  maxRows?: number;
  /** Prefix spreadsheet formula triggers (=, +, -, @, \t, \r) on non-numeric strings with a single quote. Defaults to true. */
  neutralizeFormulas?: boolean;
}

export type ResourceExportConfig = {
  csv?: boolean | ResourceExportCsvOptions;
};

export interface ResourceQueryOptions {
  filterable?: string[];
  sortable?: string[];
  searchable?: string[];
  defaultPageSize?: number;
  maxPageSize?: number;
}

export interface ResourceAuth {
  mode?: "inherit" | "public" | "protected";
}

export interface ResourceHookServices {
  email?: AstrakeEmailService;
  ai?: AstrakeAIService;
  logger: import("./logger").AstrakeLogger;
  events: TypedEventEmitter<AstrakeEventMap>;
  realtime: AstrakeRealtime;
}

export interface ResourceHookContext<TFields extends ResourceFields = ResourceFields> {
  input: Record<string, unknown>;
  id?: string;
  operation?: "create" | "update" | "delete";
  existing?: Record<string, unknown>;
  result?: Record<string, unknown>;
  state: Record<string, unknown>;
  auth?: AstrakeAuthResult;
  resource: ResourceSchema<TFields>;
  database: import("./db").AstrakeDatabase;
  tx?: AstrakeSqlTransaction;
  services?: ResourceHookServices;
  onCommit: (fn: () => Promise<void> | void) => void;
}

export type HookContext<TFields extends ResourceFields = ResourceFields> = ResourceHookContext<TFields>;

export interface ResourceHooks<TFields extends ResourceFields = ResourceFields> {
  beforeCreate?(ctx: ResourceHookContext<TFields>): Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  afterCreate?(record: Record<string, unknown>, ctx?: ResourceHookContext<TFields>): Promise<void> | void;
  beforeUpdate?(ctx: ResourceHookContext<TFields>): Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  afterUpdate?(record: Record<string, unknown>, ctx?: ResourceHookContext<TFields>): Promise<void> | void;
  beforeDelete?(ctx: ResourceHookContext<TFields>): Promise<void> | void;
  afterDelete?(record: Record<string, unknown>, ctx?: ResourceHookContext<TFields>): Promise<void> | void;
}

export type ResourceMethod = "GET_LIST" | "GET_ONE" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ResourceScope {
  /** The field on this resource (and in auth.scope) that carries the scope value. */
  field: string;
}

export interface ResourcePermissions {
  roles?: string[];
  allow?: (auth: AstrakeAuthResult, method: ResourceMethod) => boolean | Promise<boolean>;
  allowRecord?: (auth: AstrakeAuthResult, record: Record<string, unknown>) => boolean | Promise<boolean>;
  scope?: ResourceScope;
}

export interface AuditLogRecord {
  id: string;
  resource: string;
  action: "create" | "update" | "delete" | (string & {});
  record_id: string;
  actor_subject: string;
  actor_strategy: string;
  old_value: string;
  new_value: string;
  request_id: string;
  request_path: string;
  timestamp: string;
  tenant_id?: string | null;
  previous_hash?: string | null;
  chained_hash?: string | null;
}

export interface AuditChainVerifyResult {
  valid: boolean;
  checkedCount: number;
  brokenAtId?: string;
  expectedHash?: string;
  actualHash?: string;
}

export type AstrakeSqlTransaction = import("bun").TransactionSQL;

export interface ResourceMeta {
  title?: string;
  description?: string;
  group?: string;
  admin?: {
    hidden?: boolean;
    icon?: string;
  };
}

export type ResourceFields = Record<string, ResourceField>;

/**
 * Schema definition for an `@astrake/server` resource.
 *
 * @example
 * ```typescript
 * import { defineResource } from "@astrake/server";
 *
 * export default defineResource({
 *   resource: "users",
 *   fields: {
 *     name: { type: "string", required: true, searchable: true },
 *     email: { type: "string", required: true, unique: true },
 *     role: { type: "string", default: "user" },
 *     avatar: { type: "file", fileOptions: { accept: ["image/*"] } }
 *   },
 *   relations: {
 *     posts: { resource: "posts", foreignKey: "author_id", type: "hasMany" }
 *   },
 *   computed: {
 *     initials: { type: "string", resolve: (r) => String(r.name ?? "")[0] ?? "" }
 *   },
 *   audit: true,
 *   permissions: {
 *     scope: { field: "tenant_id" },
 *     roles: ["admin"]
 *   },
 *   rateLimit: { max: 10, windowMs: 60000 }
 * });
 * ```
 */
export interface ResourceSchema<TFields extends ResourceFields = ResourceFields> {
  resource: string;
  table?: string;
  fields: TFields;
  /** Columns to explicitly exclude from SQL SELECT projection and responses. */
  excludeFields?: string[];
  auth?: ResourceAuth;
  query?: ResourceQueryOptions;
  hooks?: ResourceHooks<TFields>;
  meta?: ResourceMeta;
  permissions?: ResourcePermissions;
  audit?: boolean | { hashChain?: boolean };
  readOnly?: boolean;
  immutable?: boolean;
  /** Per-resource rate limit override. Merges with global rateLimit config. */
  rateLimit?: {
    /** Override max requests per window for this resource. */
    max?: number;
    /** Override time window in ms for this resource. */
    windowMs?: number;
    /** Set true to completely bypass global rate limiting for this resource. */
    disabled?: boolean;
  };
  computed?: ComputedFields;
  relations?: Record<string, ResourceRelation>;
  transactional?: boolean;
  bulk?: boolean | { enabled?: boolean; transactional?: boolean; maxBatchSize?: number };
  export?: ResourceExportConfig;
  updateMethod?: "put" | "patch" | "both";
}

export interface DefineResourceResult<TFields extends ResourceFields = ResourceFields> extends ResourceSchema<TFields> {
  kind: "resource";
}

export interface JwtClaimMapping {
  /** Claim key for principal subject (default: "sub") */
  subject?: string;
  /** Claim key for roles array or single role string (default: "roles") */
  roles?: string;
  /** Claim key for primary tenant identifier (default: "tenant_id") */
  tenantId?: string;
  /** Additional claim keys to extract into AstrakeAuthResult.scope */
  scopes?: string[];
}

/**
 * Configuration for authentication.
 *
 * @example
 * ```typescript
 * auth: {
 *   mode: "jwt",
 *   secret: process.env.JWT_SECRET!,
 *   customClaims: { fields: ["tenant_id"] },
 *   afterVerify: async (auth, c) => {
 *     if (auth.claims?.tenant_id !== "expected") return c.text("Forbidden", 403);
 *   }
 * }
 * ```
 */
export type AstrakeAuthConfig = {
  protectedPaths?: string[];
  publicPaths?: string[];
} & (
  | { mode: "disabled" }
  | { mode: "static"; token: string; header?: string }
  | {
      mode: "custom";
      verify: (c: Context) => Promise<AstrakeAuthResult | null | undefined> | AstrakeAuthResult | null | undefined;
      afterVerify?: (
        auth: import("./types").AstrakeAuthResult,
        c: import("hono").Context
      ) => Promise<Response | void> | Response | void;
    }
  | {
      mode: "jwt";
      secret: string;
      refreshSecret?: string;
      issuer?: string;
      audience?: string;
      clockSkewSeconds?: number;
      /** Opt-in to accept JWTs without an `exp` claim (default: false — `exp` required). */
      allowNoExpiry?: boolean;
      claimMapping?: JwtClaimMapping;
      /**
       * Declare additional JWT payload fields that your application embeds.
       * These fields already pass through in AstrakeAuthResult.claims.
       */
      customClaims?: {
        fields: string[];
      };
      /**
       * Called after `@astrake/server` successfully verifies a JWT. Receives the resolved
       * auth result and the Hono context. If this function returns a Response,
       * that response is returned to the client immediately.
       */
      afterVerify?: (
        auth: import("./types").AstrakeAuthResult,
        c: import("hono").Context
      ) => Promise<Response | void> | Response | void;
    }
);

export interface SqlitePragmasConfig {
  /** Default: "WAL" (for file-backed DBs) */
  journalMode?: "WAL" | "DELETE" | "TRUNCATE" | "PERSIST" | "MEMORY" | "OFF";
  /** Default: 5000 */
  busyTimeoutMs?: number;
  /** Default: "NORMAL" */
  synchronous?: "OFF" | "NORMAL" | "FULL" | "EXTRA";
  /** Default: true */
  foreignKeys?: boolean;
  /** Default: -64000 (64MB) */
  cacheSizeKb?: number;
}

/**
 * Configuration for database connections.
 */
export interface SchemaDiffEntry {
  resource: string;
  table: string;
  missingTable?: boolean;
  missingColumns: string[];
  extraColumns: string[];
  typeMismatches: Array<{ column: string; expected: string; actual: string }>;
}

export interface SchemaDiffReport {
  hasDrift: boolean;
  entries: SchemaDiffEntry[];
}

export type AstrakeDatabaseConfig =
  | {
      client: "sqlite";
      url: string;
      autoBackup?: boolean;
      maxRetainedBackups?: number;
      pragmas?: SqlitePragmasConfig;
      auditHashChain?: boolean;
      auditImmutable?: boolean;
      schemaCheck?: "off" | "warn" | "strict";
      maxRows?: number;
      onMaxRows?: "throw" | "truncate" | "warn";
      statementTimeoutMs?: number;
    }
  | {
      client: "mysql";
      url: string;
      autoBackup?: boolean;
      auditHashChain?: boolean;
      auditImmutable?: boolean;
      schemaCheck?: "off" | "warn" | "strict";
      maxRows?: number;
      onMaxRows?: "throw" | "truncate" | "warn";
      statementTimeoutMs?: number;
    }
  | {
      client: "postgresql";
      url: string;
      autoBackup?: boolean;
      auditHashChain?: boolean;
      auditImmutable?: boolean;
      schemaCheck?: "off" | "warn" | "strict";
      pool?: { min?: number; max?: number; idleTimeout?: number };
      schema?: string;
      ssl?: boolean | { ca?: string; cert?: string; key?: string; rejectUnauthorized?: boolean };
      maxRows?: number;
      onMaxRows?: "throw" | "truncate" | "warn";
      statementTimeoutMs?: number;
    };

export interface SchedulerContext {
  database: import("./db").AstrakeDatabase;
  logger: import("./logger").AstrakeLogger;
  email?: AstrakeEmailService;
  ai?: AstrakeAIService;
  events?: TypedEventEmitter<AstrakeEventMap>;
  realtime?: AstrakeRealtime;
  config?: ResolvedAstrakeConfig;
}

export interface AstrakeScheduledTask {
  name: string;
  /** Standard 5-field cron expression (e.g. "0/5 * * * *" for every 5 minutes) */
  cron: string;
  /** Optional IANA timezone (e.g. "Asia/Kolkata") overriding global scheduleOptions.timezone */
  timezone?: string;
  log?: boolean;
  handler: (ctx: SchedulerContext) => Promise<void>;
  onError?: (err: unknown, ctx: SchedulerContext) => Promise<void> | void;
  /** Max retry attempts on handler failure (default: 0) */
  retries?: number;
  /** Delay between retries (e.g. "30s", "2m") — supports exponential backoff */
  retryDelay?: string;
  /** Whether this task is active (default: true) */
  enabled?: boolean;
}

/**
 * Configuration for the migration engine.
 */
export interface AstrakeMigrationsConfig {
  /**
   * Directory containing *.sql migration files.
   * Relative to astrake.config.ts location. Default: "migrations"
   */
  dir?: string;
  /**
   * "auto"   — apply pending migrations automatically on startup (default in development)
   * "strict" — fail startup if any pending migration exists (default in production)
   * "off"    — disable migration engine entirely (default in test)
   */
  mode?: "auto" | "strict" | "off";
  allowDowngrade?: boolean;
  blockDestructive?: boolean;
  /**
   * Statically embedded SQL files (key: filename, value: SQL content).
   * Used for Single File Executable (SFE) deployments.
   */
  embeddedFiles?: Record<string, string>;
}

/**
 * Configuration schema for `@astrake/server`.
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
 *   routes: { dir: "./src/resources" },
 *   migrations: { dir: "./migrations" },
 *   realtime: { enabled: true },
 *   rateLimit: { enabled: true, max: 100, windowMs: 60000, store: "memory" },
 *   schedule: [
 *     { name: "sync", cron: "0 8 * * *", handler: async (_ctx) => {} }
 *   ]
 * });
 * ```
 */
export interface AstrakeUploadConfig {
  dir: string;                 // local directory to write uploaded files
  serveAt?: string;            // URL prefix to serve files (default: /__astrake/uploads)
  auth?: "protected" | "public"; // default: "protected" when auth is enabled
  publicPrefixes?: string[];   // filename prefixes served without auth
  defaultMaxSize?: string;     // default: "10MB"
  defaultMaxCount?: number;    // default: 20
  allowedMimeTypes?: string[]; // global MIME allowlist
  allowedExtensions?: string[]; // global extension allowlist
  blockedExtensions?: string[]; // overrides default dangerous extension blocklist
  inlineMimeTypes?: string[];  // MIME types allowed to use Content-Disposition: inline
}

export interface AstrakeConfig {
  name: string;
  mode: AstrakeMode;
  server?: {
    port?: number;
    trustProxy?: boolean | string[];
  };
  api: {
    base: string;
    version: string;
  };
  auth: AstrakeAuthConfig;
  database: AstrakeDatabaseConfig;
  routes?: {
    dir: string;
  };
  /** Inline resources for programmatic usage or testing (bypasses file-based route loading) */
  resources?: DefineResourceResult[];
  docs?: {
    enabled?: boolean;
    path?: string;
    openApiPath?: string;
  };
  realtime?: {
    enabled?: boolean;
    sseSuffix?: string;
    websocketSuffix?: string;
    /** Interval in ms for SSE `: ping` keep-alive frames (default: 25000, 0 to disable) */
    heartbeatIntervalMs?: number;
    /** Max buffered events per resource/topic for Last-Event-ID replay (default: 100) */
    maxReplayBuffer?: number;
    /** Allow WebSocket clients to publish messages for rebroadcast (default: false) */
    allowClientPublish?: boolean;
    /** Allow legacy `?token=` JWT query parameter on SSE endpoints (default: true, deprecated) */
    allowQueryToken?: boolean;
    /** Optional httpOnly cookie name carrying bearer JWT for SSE/upload auth */
    cookieName?: string;
    /** TTL in ms for single-use SSE auth tickets (default: 30000) */
    ticketTtlMs?: number;
  };
  admin?: {
    enabled?: boolean;
    path?: string;
  };
  email?: AstrakeEmailConfig;
  ai?: AstrakeAIConfig;
  encryption?: {
    /** AES-256-GCM key (>= 32 bytes UTF-8, 64-char hex, or 32-byte base64) */
    key: string;
  };
  logging?: {
    level?: "silent" | "minimal" | "verbose";
  };
  cors?: {
    origin?: string | string[];
    methods?: string[];
    headers?: string[];
    credentials?: boolean;
    allowHeaders?: string[];
    allowMethods?: string[];
    exposeHeaders?: string[];
    maxAge?: number;
    passthrough?: boolean;
  };
  multiTenancy?: {
    enabled?: boolean;
    tenantIdField?: string;
  };
  upload?: AstrakeUploadConfig;
  bulk?: {
    enabled?: boolean;
    maxBatchSize?: number;
  };
  schedule?: AstrakeScheduledTask[];
  scheduleOptions?: {
    timezone?: string;
  };
  migrations?: AstrakeMigrationsConfig;
  /** Enable SHA-256 cryptographic hash chaining on _audit_logs globally */
  auditHashChain?: boolean;
  rateLimit?: {
    enabled?: boolean;
    windowMs?: number;
    max?: number;
    store?: "memory" | "database";
  };
}

export type AstrakeServerConfig = AstrakeConfig;

export interface ResolvedAstrakeConfig extends Omit<AstrakeConfig, "database" | "upload"> {
  rootDir: string;
  database: AstrakeDatabaseConfig & { autoBackup: boolean };
  server: {
    port: number;
    trustProxy: boolean | string[];
  };
  docs: {
    enabled: boolean;
    path: string;
    openApiPath: string;
  };
  realtime: {
    enabled: boolean;
    sseSuffix: string;
    websocketSuffix: string;
    heartbeatIntervalMs: number;
    maxReplayBuffer: number;
    allowClientPublish: boolean;
    allowQueryToken: boolean;
    cookieName?: string;
    ticketTtlMs: number;
  };
  logging: {
    level: "silent" | "minimal" | "verbose";
  };
  cors: {
    origin: string | string[];
    methods: string[];
    headers: string[];
    credentials: boolean;
    exposeHeaders?: string[];
    maxAge?: number;
    passthrough?: boolean;
  };
  multiTenancy?: {
    enabled: boolean;
    tenantIdField: string;
  };
  upload?: AstrakeUploadConfig & {
    serveAt: string;
    auth: "protected" | "public";
    defaultMaxSize: string;
    defaultMaxCount: number;
  };
  bulk: {
    enabled: boolean;
    maxBatchSize: number;
  };
  migrations: {
    /** Absolute resolved path to migrations directory */
    dir: string;
    mode: "auto" | "strict" | "off";
    allowDowngrade?: boolean;
    blockDestructive?: boolean;
    embeddedFiles?: Record<string, string>;
  };
  rateLimit: {
    enabled: boolean;
    windowMs: number;
    max: number;
    store: "memory" | "database";
  };
}

export interface AstrakeAuthResult {
  subject: string;
  strategy: "jwt" | "static" | "custom";
  token: string;
  claims?: Record<string, unknown>;
  roles?: string[];
  scope?: Record<string, unknown>;
  scopes?: Record<string, unknown>;
}

export interface RequestAudit {
  requestId: string;
  path: string;
  method: string;
}

export interface ResourceEventPayload {
  id?: string;
  resource: string;
  action: "created" | "updated" | "deleted" | "message";
  record?: Record<string, unknown>;
  message?: unknown;
  audit?: RequestAudit;
  tenantId?: string;
  scope?: Record<string, unknown>;
}

export interface TransactionEventPayload {
  resource: string;
  action: "create" | "update" | "delete";
  sql: string;
}

export interface AstrakeEventMap {
  "lifecycle:init": { config: ResolvedAstrakeConfig };
  "lifecycle:ready": { resources: string[] };
  "lifecycle:close": { name: string };
  "db:transaction:before": TransactionEventPayload;
  "db:transaction:after": TransactionEventPayload;
  "db:transaction:rollback": TransactionEventPayload & { error?: string };
  "resource:create:before": ResourceEventPayload;
  "resource:create:after": ResourceEventPayload;
  "resource:update:before": ResourceEventPayload;
  "resource:update:after": ResourceEventPayload;
  "resource:delete:before": ResourceEventPayload;
  "resource:delete:after": ResourceEventPayload;
  "realtime:message": ResourceEventPayload;
  [key: `resource:${string}:afterCreate`]: ResourceEventPayload;
  [key: `resource:${string}:afterUpdate`]: ResourceEventPayload;
  [key: `resource:${string}:afterDelete`]: ResourceEventPayload;
}

export interface OpenApiDocument {
  openapi: "3.1.0";
  info: {
    title: string;
    version: string;
  };
  paths: Record<string, Record<string, unknown>>;
  components?: Record<string, unknown>;
  tags?: Array<{ name: string; description?: string }>;
}

export type SseAuthOptions = (
  | { mode: "bearer-header"; secret?: string }
  | { mode: "query-token"; secret?: string }
  | { mode: "none" }
) & {
  heartbeatIntervalMs?: number;
  tenantId?: string;
  scope?: { field: string; value: unknown };
  roles?: string[];
  resource?: DefineResourceResult;
  allowNoExpiry?: boolean;
};

export interface AstrakeRealtime {
  publish(payload: ResourceEventPayload, resource?: DefineResourceResult): void;
  publishToTenant(tenantId: string, topic: string, data: unknown): void;
  subscribe(resource: string, listener: (payload: ResourceEventPayload) => void): () => void;
  broadcast(topic: string, data: unknown): void;
  createSseResponse(resource: string, c?: Context, options?: SseAuthOptions): Response | Promise<Response>;
  createTenantSseResponse(
    tenantId: string,
    topic: string,
    c?: Context,
    options?: SseAuthOptions
  ): Promise<Response>;
  issueTicket(auth: AstrakeAuthResult, ttlMs?: number): { ticket: string; expiresAt: number };
  consumeTicket(ticket: string): AstrakeAuthResult | null;
  close(): void;
}

export interface MountModuleRouteOpenApi {
  summary?: string;
  description?: string;
  tags?: string[];
  requestBody?: Record<string, unknown>;
  responses?: Record<string, unknown>;
}

export interface MountModuleOptions {
  protected?: boolean;
  roles?: string[];
  rateLimit?: boolean | {
    disabled?: boolean;
    max?: number;
    windowMs?: number;
    keyFn?: (c: Context) => string;
  };
  audit?: boolean | {
    hashChain?: boolean;
  };
  openApiTags?: string[];
  openApi?: {
    paths?: Record<string, Record<string, unknown>>;
    tags?: Array<{ name: string; description?: string }>;
  };
}

export interface AstrakeInstance {
  app: Hono<any>;
  fetch: (request: Request, server?: Bun.Server<any>) => Response | Promise<Response>;
  websocket: BunWebSocketHandler<any>;
  config: ResolvedAstrakeConfig;
  events: TypedEventEmitter<AstrakeEventMap>;
  realtime: AstrakeRealtime;
  docs: {
    openapi: OpenApiDocument;
    path: string;
    openApiPath: string;
  };
  email?: AstrakeEmailService;
  ai?: AstrakeAIService;
  database: import("./db").AstrakeDatabase;
  scheduler?: { stop: () => Promise<void> | void };
  query: import("./query").QueryExecutor;
  /** All loaded resource definitions (inline or file-based). */
  resources: DefineResourceResult[];
  readonly apiPrefix: string;
  mountModule(path: string, router: Hono<any>, options?: MountModuleOptions): this;
  shutdown(): Promise<void>;
  stop(): Promise<void>;
  onShutdown(callback: () => Promise<void> | void): void;
  close(): Promise<void>;
}

export interface AuditLogOpts {
  userId: string;
  action: string;
  entityType: string;
  entityId: string;
  tenantId?: string;
  hashChain?: boolean;
  /** State of record BEFORE the change. Written to old_value in audit log. */
  before?: Record<string, unknown>;
  /** State of record AFTER the change. Written to new_value in audit log. */
  after?: Record<string, unknown>;
  /** Strategy label written to actor_strategy. Defaults to "procedural". */
  actorStrategy?: "jwt" | "static" | "procedural" | (string & {});
  /** @deprecated Use before/after instead. */
  details?: Record<string, unknown>;
}

export interface AstrakeModuleContext {
  db: import("./db").AstrakeDatabase;
  auth: AstrakeAuthConfig;
  ai?: AstrakeAIService;
  email?: AstrakeEmailService;
  events?: TypedEventEmitter<AstrakeEventMap>;
  realtime?: AstrakeRealtime;
  logAudit: (opts: AuditLogOpts, options?: { strict?: boolean; hashChain?: boolean }) => Promise<void> | void;
}

export interface AstrakePrincipal {
  id: string;
  subject: string;
  roles: string[];
  tenantId?: string;
  scopes?: Record<string, unknown>;
  claims?: Record<string, unknown>;
}

export interface AstrakeEnvelope<T> {
  ok: boolean;
  data?: T;
  meta?: Record<string, unknown>;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
  requestId: string;
}

export type AstrakeHonoVariables = {
  user: AstrakePrincipal;
  userRole: string;
  requestId: string;
  db: import("./db").AstrakeDatabase;
  logAudit: (opts: AuditLogOpts, options?: { strict?: boolean; hashChain?: boolean }) => Promise<void> | void;
  ok: {
    <T>(data: T): Response & import("hono").TypedResponse<{ ok: boolean; data: T; requestId: string }, 200, "json">;
    <T, M extends Record<string, unknown>>(data: T, meta: M): Response & import("hono").TypedResponse<{ ok: boolean; data: T; meta: M; requestId: string }, 200, "json">;
  };
  list: <T>(rows: T[], meta: { total: number; page: number; pageSize: number; [key: string]: unknown }) => Response & import("hono").TypedResponse<{ ok: boolean; data: T[]; meta: { total: number; page: number; pageSize: number; [key: string]: unknown }; requestId: string }, 200, "json">;
  created: <T>(data: T) => Response & import("hono").TypedResponse<{ ok: boolean; data: T; requestId: string }, 201, "json">;
  noContent: () => Response;
  fail: (code: string, message: string, status: number, details?: unknown) => Response;
  valid?: {
    json?: Record<string, unknown>;
    query?: Record<string, string>;
    params?: Record<string, string>;
  };
};

export interface TypedEventEmitter<TMap extends object> {
  on<TKey extends keyof TMap>(event: TKey, listener: (payload: TMap[TKey]) => void): () => void;
  emit<TKey extends keyof TMap>(event: TKey, payload: TMap[TKey]): void;
}

export class AstrakeDuplicateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AstrakeDuplicateError";
  }
}
