import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { SQL } from "bun";
import { AstrakeHttpError } from "./errors";
import type {
  DefineResourceResult,
  AstrakeDatabaseConfig,
  AstrakeEventMap,
  AstrakeSqlTransaction,
  RequestAudit,
  ResourceField,
  SchemaDiffEntry,
  SchemaDiffReport,
  TransactionEventPayload,
  TypedEventEmitter,
  AuditLogRecord,
  AuditChainVerifyResult,
  BulkResult
} from "./types";
import { AstrakeDuplicateError } from "./types";

export interface MigrationRecord {
  id: number;
  name: string;       // filename stem, e.g. "20260524_001_create_company"
  checksum: string;   // SHA-256 hex of file content
  applied_at: string; // ISO timestamp
}

interface ListOptions {
  filters: URLSearchParams;
  search?: string;
  sort?: string;
  cursor?: string;
  page: number;
  pageSize: number;
  scope?: { field: string; value: unknown };
}

type DbClient = AstrakeDatabaseConfig["client"];

function quoteIdentifier(client: DbClient, identifier: string): string {
  const safe = identifier.replace(/[`"]/g, "");
  return client === "postgresql" ? `"${safe}"` : `\`${safe}\``;
}

export function validateEncryptionKey(key: string): Buffer {
  if (!key || typeof key !== "string") {
    throw new Error("Encryption key must be a non-empty string of at least 32 bytes.");
  }
  if (/^[0-9a-fA-F]{64}$/.test(key)) {
    return Buffer.from(key, "hex");
  }
  if (/^[A-Za-z0-9+/]+=*$/.test(key)) {
    const decoded = Buffer.from(key, "base64");
    if (decoded.length === 32) {
      return decoded;
    }
  }
  const utf8 = Buffer.from(key, "utf8");
  if (utf8.length < 32) {
    throw new Error("Encryption key must be at least 32 bytes.");
  }
  return utf8.length === 32 ? utf8 : createHash("sha256").update(utf8).digest();
}

function formatPrecisionScale(field: ResourceField, fieldName?: string): string | null {
  if (field.precision === undefined && field.scale === undefined) return null;
  const p = field.precision ?? 18;
  const s = field.scale ?? 0;
  if (!Number.isInteger(p) || p < 1 || !Number.isInteger(s) || s < 0 || s > p) {
    throw new Error(`Invalid precision/scale (${field.precision}, ${field.scale}) on field "${fieldName ?? "unknown"}".`);
  }
  return field.scale !== undefined ? `(${p},${s})` : `(${p})`;
}

function sqlTextType(client: DbClient, field: ResourceField, fieldName?: string): string {
  const ps = formatPrecisionScale(field, fieldName);
  if (client === "postgresql") {
    switch (field.type) {
      case "decimal":
      case "number":   return ps ? `NUMERIC${ps}` : "NUMERIC";
      case "boolean":  return "BOOLEAN";
      case "json":     return "JSONB";
      case "datetime": return "TIMESTAMPTZ";
      case "file":
      case "file[]":   return "TEXT";
      default:         return "TEXT";
    }
  }
  switch (field.type) {
    case "decimal":
      if (client === "mysql") {
        const p = field.precision ?? 18;
        const s = field.scale ?? 2;
        return `DECIMAL(${p},${s})`;
      }
      return "TEXT";
    case "number":
      if (client === "mysql") {
        return ps ? `DECIMAL${field.scale !== undefined ? `(${field.precision ?? 18},${field.scale})` : `(${field.precision ?? 18},0)`}` : "DOUBLE";
      }
      return "REAL";
    case "boolean":
      return client === "mysql" ? "BOOLEAN" : "INTEGER";
    case "json":
      return client === "mysql" ? "JSON" : "TEXT";
    case "datetime":
      return client === "mysql" ? "DATETIME" : "TEXT";
    case "file":
    case "file[]":
      return "TEXT";
    case "string":
    default:
      return client === "mysql" && (field.unique || field.indexed) ? "VARCHAR(255)" : "TEXT";
  }
}

function escapeSqlString(client: DbClient, str: string): string {
  const escaped = client === "mysql"
    ? str.replace(/\\/g, "\\\\").replace(/'/g, "''")
    : str.replace(/'/g, "''");
  return `'${escaped}'`;
}

function escapeValue(client: DbClient, value: unknown, field?: ResourceField): string {
  if (value === null || value === undefined) {
    return "NULL";
  }
  if (field?.type === "decimal") {
    const raw = typeof value === "number" ? (Number.isFinite(value) ? String(value) : "") : typeof value === "string" ? value.trim() : "";
    if (!/^-?\d+(\.\d+)?$/.test(raw)) {
      throw new AstrakeHttpError(400, "INVALID_DECIMAL", `Invalid decimal value "${String(value)}".`);
    }
    return client === "sqlite" ? `'${raw}'` : raw;
  }
  if (field?.type === "file[]" && Array.isArray(value)) {
    return escapeSqlString(client, JSON.stringify(value));
  }
  if (field?.type === "json") {
    return escapeSqlString(client, JSON.stringify(value));
  }
  if (field?.type === "boolean") {
    return client === "postgresql" ? (value ? "TRUE" : "FALSE") : (value ? "1" : "0");
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "NULL";
  }
  return escapeSqlString(client, String(value));
}

function isHiddenOrPrivateField(field: ResourceField, fieldName: string, excluded: Set<string>): boolean {
  return Boolean(field.hidden || field.writeOnly || field.encrypted || excluded.has(fieldName));
}

function normalizeRecord(
  record: Record<string, unknown>,
  resource: DefineResourceResult,
  options?: { includeInternal?: boolean }
): Record<string, unknown> {
  const excluded = new Set(resource.excludeFields ?? []);
  const normalized: Record<string, unknown> = {
    id: record.id,
    createdAt: record.created_at ?? record.createdAt,
    updatedAt: record.updated_at ?? record.updatedAt
  };

  for (const [fieldName, field] of Object.entries(resource.fields)) {
    if (!options?.includeInternal && isHiddenOrPrivateField(field, fieldName, excluded)) continue;
    const raw = record[fieldName];
    if (field.type === "boolean") {
      normalized[fieldName] = raw === true || raw === 1 || raw === "1";
    } else if (field.type === "decimal") {
      normalized[fieldName] = raw === null || raw === undefined ? raw : String(raw);
    } else if (field.type === "number") {
      normalized[fieldName] = raw === null || raw === undefined ? raw : Number(raw);
    } else if (field.type === "file[]") {
      if (typeof raw === "string") {
        try {
          const parsed = JSON.parse(raw);
          normalized[fieldName] = Array.isArray(parsed) ? parsed : raw;
        } catch {
          normalized[fieldName] = raw;
        }
      } else {
        normalized[fieldName] = raw;
      }
    } else if (field.type === "json") {
      if (typeof raw === "string") {
        try {
          normalized[fieldName] = JSON.parse(raw);
        } catch {
          normalized[fieldName] = raw;
        }
      } else {
        normalized[fieldName] = raw;
      }
    } else {
      normalized[fieldName] = raw;
    }
  }

  return normalized;
}

function buildWhereClause(client: DbClient, resource: DefineResourceResult, filters: URLSearchParams, searchTerm?: string): string[] {
  const reservedParams = new Set(["page", "pageSize", "limit", "sort", "search", "include", "cursor", "since"]);
  const excluded = new Set(resource.excludeFields ?? []);
  const filterable = new Set(
    (resource.query?.filterable ?? Object.keys(resource.fields).filter((key) => resource.fields[key]!.filterable))
      .filter((key) => {
        const f = resource.fields[key];
        return !f || !isHiddenOrPrivateField(f, key, excluded);
      })
  );
  const clauses: string[] = [];

  const since = filters.get("since");
  if (since) {
    clauses.push(`${quoteIdentifier(client, "updated_at")} > ${escapeValue(client, since)}`);
  }

  const OPERATOR_RE = /^(.+?)__(gt|gte|lt|lte|neq|in|nin|like|ilike|isnull|notnull)$/;

  for (const [rawKey, value] of filters.entries()) {
    if (reservedParams.has(rawKey)) continue;

    const match = rawKey.match(OPERATOR_RE);
    const rawFieldName = match ? match[1]! : rawKey;
    const fieldName = rawFieldName === "createdAt" ? "created_at" : rawFieldName === "updatedAt" ? "updated_at" : rawFieldName;
    const operator  = match ? match[2]! : "eq";

    const isMetaField = fieldName === "id" || fieldName === "created_at" || fieldName === "updated_at";
    if (!isMetaField && !filterable.has(fieldName) && !filterable.has(rawFieldName)) continue;

    const col   = quoteIdentifier(client, fieldName);
    const field = resource.fields[fieldName];
    if (field && isHiddenOrPrivateField(field, fieldName, excluded)) continue;

    switch (operator) {
      case "gt":      clauses.push(`${col} > ${escapeValue(client, value, field)}`); break;
      case "gte":     clauses.push(`${col} >= ${escapeValue(client, value, field)}`); break;
      case "lt":      clauses.push(`${col} < ${escapeValue(client, value, field)}`); break;
      case "lte":     clauses.push(`${col} <= ${escapeValue(client, value, field)}`); break;
      case "neq":     clauses.push(`${col} != ${escapeValue(client, value, field)}`); break;
      case "like":    clauses.push(`${col} LIKE ${escapeValue(client, value)}`);      break;
      case "ilike":
        if (client === "postgresql") {
          clauses.push(`${col} ILIKE ${escapeValue(client, value)}`);
        } else {
          clauses.push(`LOWER(${col}) LIKE LOWER(${escapeValue(client, value)})`);
        }
        break;
      case "isnull":  clauses.push(`${col} IS NULL`);                                 break;
      case "notnull": clauses.push(`${col} IS NOT NULL`);                             break;
      case "in": {
        const vals = value.split(",").map(v => escapeValue(client, v.trim(), field)).join(", ");
        clauses.push(`${col} IN (${vals})`);
        break;
      }
      case "nin": {
        const vals = value.split(",").map(v => escapeValue(client, v.trim(), field)).join(", ");
        clauses.push(`${col} NOT IN (${vals})`);
        break;
      }
      default: clauses.push(`${col} = ${escapeValue(client, value, field)}`); break;
    }
  }

  if (searchTerm) {
    const searchable = Object.keys(resource.fields).filter((k) => {
      const f = resource.fields[k]!;
      return f.searchable && !isHiddenOrPrivateField(f, k, excluded);
    });
    if (searchable.length > 0) {
      const like = searchable
        .map((k) => `${quoteIdentifier(client, k)} LIKE ${escapeValue(client, `%${searchTerm}%`)}`)
        .join(" OR ");
      clauses.push(`(${like})`);
    }
  }

  return clauses;
}

function buildSortClause(client: DbClient, resource: DefineResourceResult, sort?: string): string {
  if (!sort) {
    return "ORDER BY updated_at DESC";
  }

  const descending = sort.startsWith("-");
  const rawField = descending ? sort.slice(1) : sort;
  const field = rawField === "createdAt" ? "created_at" : rawField === "updatedAt" ? "updated_at" : rawField;
  const excluded = new Set(resource.excludeFields ?? []);
  const sortable = new Set(
    (resource.query?.sortable ?? Object.keys(resource.fields).filter((key) => resource.fields[key]!.sortable))
      .filter((key) => {
        const f = resource.fields[key];
        return !f || !isHiddenOrPrivateField(f, key, excluded);
      })
  );

  if (field !== "id" && field !== "created_at" && field !== "updated_at" && !sortable.has(field) && !sortable.has(rawField)) {
    return "ORDER BY updated_at DESC";
  }

  return `ORDER BY ${quoteIdentifier(client, field)} ${descending ? "DESC" : "ASC"}`;
}

function buildTransactionPayload(resource: DefineResourceResult, action: TransactionEventPayload["action"], sql: string): TransactionEventPayload {
  return {
    resource: resource.resource,
    action,
    sql
  };
}

function buildSelectClause(client: DbClient, resource: DefineResourceResult, includeInternal = false): string {
  const excluded = new Set(resource.excludeFields ?? []);
  const fields = [
    "id",
    "created_at",
    "updated_at",
    ...Object.keys(resource.fields).filter((f) => {
      if (includeInternal) return true;
      const def = resource.fields[f];
      return def ? !isHiddenOrPrivateField(def, f, excluded) : !excluded.has(f);
    })
  ];
  return fields.map(f => quoteIdentifier(client, f)).join(", ");
}

let lastUuidMs = 0;
let uuidSeq = 0;

function monotonicUuid(): string {
  const now = Date.now();
  if (now === lastUuidMs) {
    uuidSeq = (uuidSeq + 1) & 0xfff;
  } else {
    lastUuidMs = now;
    uuidSeq = 0;
  }
  const timeHex = now.toString(16).padStart(12, "0");
  const seqHex = uuidSeq.toString(16).padStart(3, "0");
  const randomUuid = crypto.randomUUID().replace(/-/g, "");
  return `${timeHex.slice(0, 8)}-${timeHex.slice(8, 12)}-7${seqHex}-${randomUuid.slice(16, 20)}-${randomUuid.slice(20, 32)}`;
}

function normalizeAuditTimestamp(ts: unknown): string {
  if (ts instanceof Date) return ts.toISOString();
  const str = String(ts ?? "");
  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? str : new Date(parsed).toISOString();
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj).sort();
  const result: Record<string, unknown> = {};
  for (const k of sortedKeys) {
    if (obj[k] !== undefined) {
      result[k] = canonicalizeValue(obj[k]);
    }
  }
  return result;
}

export function canonicalJson(value: unknown): string {
  if (typeof value === "string") {
    try {
      return JSON.stringify(canonicalizeValue(JSON.parse(value)));
    } catch {
      return value;
    }
  }
  return JSON.stringify(canonicalizeValue(value ?? null));
}

function sha256Hex(input: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(input);
  return hasher.digest("hex");
}

function computeAuditChainHash(params: {
  previousHash: string;
  tenantId: string | null;
  resource: string;
  action: string;
  recordId: string;
  actorSubject: string;
  oldValue: string;
  newValue: string;
  timestamp: string;
}): string {
  const payload = [
    params.previousHash,
    params.tenantId ?? "global",
    params.resource,
    params.action,
    params.recordId,
    params.actorSubject,
    canonicalJson(params.oldValue),
    canonicalJson(params.newValue),
    params.timestamp
  ].join("|");
  return sha256Hex(payload);
}

export class AstrakeDatabase {
  readonly sql: SQL;
  tenantId?: string;
  private _tx?: AstrakeSqlTransaction;
  private sequencesEnsured = false;
  private readonly txPoolState: { active: number; max: number; waiters: Array<() => void> };
  private static sqliteAuditQueues = new Map<string, Promise<void>>();

  constructor(
    public readonly config: AstrakeDatabaseConfig,
    private readonly events: TypedEventEmitter<AstrakeEventMap>,
    public readonly multiTenancy?: { enabled: boolean; tenantIdField: string },
    private readonly encryptionKey?: string
  ) {
    if (config.client === "postgresql") {
      const pgSchema = config.schema && config.schema !== "public" ? config.schema : undefined;
      const connectionParams: Record<string, string> = {};
      if (pgSchema) connectionParams.search_path = pgSchema;
      if (config.statementTimeoutMs) connectionParams.statement_timeout = String(config.statementTimeoutMs);

      this.sql = new SQL(config.url, {
        max:         config.pool?.max ?? 10,
        idleTimeout: config.pool?.idleTimeout ?? 30_000,
        ssl:         config.ssl ?? false,
        ...(Object.keys(connectionParams).length > 0 ? { connection: connectionParams } : {}),
      });
    } else {
      this.sql = new SQL(config.url, config.client === "mysql" ? { adapter: "mysql" } : { adapter: "sqlite" });
    }

    const configuredMax =
      config.client === "postgresql"
        ? (config.pool?.max ?? 10)
        : 10;
    const txConcurrencyCap =
      config.client === "postgresql" || config.client === "mysql"
        ? Math.max(1, configuredMax - 1)
        : 1;
    this.txPoolState = { active: 0, max: txConcurrencyCap, waiters: [] };

    if (config.maxRows) {
      const maxRows = config.maxRows;
      const onMaxRows = config.onMaxRows ?? "throw";
      const rawSql = this.sql;
      this.sql = new Proxy(rawSql, {
        apply: async (target, thisArg, args) => {
          const result = await Reflect.apply(target as unknown as (...a: unknown[]) => Promise<unknown>, thisArg, args);
          if (Array.isArray(result) && result.length > maxRows) {
            if (onMaxRows === "throw") {
              throw new Error(`Query returned ${result.length} rows, exceeding maxRows of ${maxRows}`);
            } else if (onMaxRows === "truncate") {
              result.length = maxRows;
            } else if (onMaxRows === "warn") {
              console.warn(`Query returned ${result.length} rows, exceeding maxRows of ${maxRows}`);
            }
          }
          return result;
        }
      }) as unknown as SQL;
    }
  }

  async connect(): Promise<void> {
    await this.sql.connect();
    if (this.config.client === "sqlite") {
      const pragmas = this.config.pragmas ?? {};
      const isMemory = this.config.url === ":memory:" || this.config.url.includes("mode=memory");
      const journalMode = pragmas.journalMode ?? (isMemory ? "MEMORY" : "WAL");
      const busyTimeoutMs = pragmas.busyTimeoutMs ?? 5000;
      const synchronous = pragmas.synchronous ?? "NORMAL";
      const foreignKeys = pragmas.foreignKeys ?? true;
      const cacheSizeKb = pragmas.cacheSizeKb ?? -64000;

      await this.sql.unsafe(`PRAGMA journal_mode = ${journalMode};`);
      await this.sql.unsafe(`PRAGMA busy_timeout = ${Number(busyTimeoutMs)};`);
      await this.sql.unsafe(`PRAGMA synchronous = ${synchronous};`);
      await this.sql.unsafe(`PRAGMA foreign_keys = ${foreignKeys ? "ON" : "OFF"};`);
      await this.sql.unsafe(`PRAGMA cache_size = ${Number(cacheSizeKb)};`);
    }
  }

  async close(): Promise<void> {
    if (this.config.client === "sqlite") {
      try {
        const isMemory = this.config.url === ":memory:" || this.config.url.includes("mode=memory");
        if (!isMemory) {
          await this.sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE);");
        }
      } catch {
        // Ignore if connection is already closed
      }
    }
    if (this.config.client === "postgresql" || this.config.client === "mysql") {
      await this.sql.close({ timeout: 5 });
    } else {
      await this.sql.close();
    }
  }

  scoped(tenantId: string): AstrakeDatabase {
    const clone = Object.create(this) as AstrakeDatabase;
    clone.tenantId = tenantId;
    return clone;
  }

  private withSql(tx: AstrakeSqlTransaction): AstrakeDatabase {
    const clone = Object.create(this) as AstrakeDatabase;
    Object.defineProperty(clone, "sql", { value: tx, writable: false, configurable: true });
    clone._tx = tx;
    return clone;
  }

  private async runWithTxSlot<T>(fn: () => Promise<T>): Promise<T> {
    const state = this.txPoolState;
    if (!Number.isFinite(state.max)) {
      return fn();
    }
    if (state.active < state.max) {
      state.active++;
    } else {
      await new Promise<void>((resolve) => {
        state.waiters.push(resolve);
      });
    }
    try {
      return await fn();
    } finally {
      const next = state.waiters.shift();
      if (next) {
        next();
      } else {
        state.active--;
      }
    }
  }

  async withTransaction<T>(fn: (txDb: AstrakeDatabase, tx: AstrakeSqlTransaction) => Promise<T>): Promise<T> {
    if (this._tx) {
      return fn(this, this._tx);
    }
    return this.runWithTxSlot(() => this.sql.begin(async (tx) => fn(this.withSql(tx), tx)));
  }

  async beginTransaction<T>(fn: (txDb: AstrakeDatabase, tx: AstrakeSqlTransaction) => Promise<T>): Promise<T> {
    return this.withTransaction(fn);
  }

  private async execInTx<T>(fn: (sql: SQL) => Promise<T>): Promise<T> {
    if (this._tx) {
      return fn(this._tx);
    }
    return this.runWithTxSlot(() => this.sql.begin(async (tx) => fn(tx)));
  }

  encryptField(plaintext: string): string {
    if (!this.encryptionKey) {
      throw new Error("Cannot encrypt field: config.encryption.key is not configured.");
    }
    const keyBuf = validateEncryptionKey(this.encryptionKey);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", keyBuf, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `enc:v1:${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
  }

  decryptField(ciphertext: string): string {
    if (!this.encryptionKey) {
      throw new Error("Cannot decrypt field: config.encryption.key is not configured.");
    }
    const parts = ciphertext.split(":");
    if (parts.length !== 5 || parts[0] !== "enc" || parts[1] !== "v1") {
      throw new Error("Invalid encrypted field format.");
    }
    const keyBuf = validateEncryptionKey(this.encryptionKey);
    const iv = Buffer.from(parts[2]!, "base64");
    const tag = Buffer.from(parts[3]!, "base64");
    const data = Buffer.from(parts[4]!, "base64");
    const decipher = createDecipheriv("aes-256-gcm", keyBuf, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
    return decrypted.toString("utf8");
  }

  private encryptResourceInput(resource: DefineResourceResult, input: Record<string, unknown>): Record<string, unknown> {
    let out: Record<string, unknown> | undefined;
    for (const [key, value] of Object.entries(input)) {
      const field = resource.fields[key];
      if (!field?.encrypted || value === null || value === undefined) continue;
      if (typeof value === "string" && value.startsWith("enc:v1:")) continue;
      if (!out) out = { ...input };
      out[key] = this.encryptField(typeof value === "string" ? value : JSON.stringify(value));
    }
    return out ?? input;
  }

  get tsql() {
    return (strings: TemplateStringsArray, ...values: any[]) => {
      if (!this.multiTenancy?.enabled || !this.tenantId) {
        return this.sql(strings, ...values);
      }
      const field = this.multiTenancy.tenantIdField ?? "tenant_id";
      return this.sql`${this.sql(strings, ...values)} AND ${this.sql(field)} = ${this.tenantId}`;
    };
  }

  async page<T extends Record<string, unknown>>(
    fragment: any,
    opts: { page: number; pageSize: number; sort?: string; sortAllowList?: string[] }
  ) {
    const offset = (opts.page - 1) * opts.pageSize;
    const countQuery = this.sql`SELECT COUNT(*) as total FROM (${fragment}) AS sub`;
    const countResult = (await countQuery) as { total: number | string }[];
    const total = Number(countResult[0]?.total ?? 0);

    let orderClause = this.sql``;
    if (opts.sort && opts.sortAllowList?.length) {
      const isDesc = opts.sort.startsWith("-");
      const field = isDesc ? opts.sort.slice(1) : opts.sort;
      if (opts.sortAllowList.includes(field)) {
        orderClause = isDesc ? this.sql` ORDER BY ${this.sql(field)} DESC` : this.sql` ORDER BY ${this.sql(field)} ASC`;
      }
    }

    const dataQuery = this.sql`SELECT * FROM (${fragment}) AS sub ${orderClause} LIMIT ${opts.pageSize} OFFSET ${offset}`;
    const data = (await dataQuery) as T[];
    const totalPages = opts.pageSize > 0 ? Math.ceil(total / opts.pageSize) : 0;
    const hasNextPage = opts.page < totalPages;

    return { total, page: opts.page, pageSize: opts.pageSize, totalPages, hasNextPage, data };
  }

  async ensureResource(resource: DefineResourceResult): Promise<void> {
    const tableName = resource.table ?? resource.resource;
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = schemaPrefix + quoteIdentifier(this.config.client, tableName);

    const fieldLines = Object.entries(resource.fields).map(([name, field]) => {
      const suffix = field.required ? " NOT NULL" : "";
      return `${quoteIdentifier(this.config.client, name)} ${sqlTextType(this.config.client, field, name)}${suffix}`;
    });

    let ddl: string;
    if (this.config.client === "postgresql") {
      ddl = [
        `CREATE TABLE IF NOT EXISTS ${table} (`,
        `${quoteIdentifier(this.config.client, "id")} TEXT PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,`,
        ...fieldLines.map((line) => `${line},`),
        `${quoteIdentifier(this.config.client, "created_at")} TIMESTAMPTZ NOT NULL DEFAULT NOW(),`,
        `${quoteIdentifier(this.config.client, "updated_at")} TIMESTAMPTZ NOT NULL DEFAULT NOW()`,
        ")"
      ].join(" ");
    } else {
      ddl = [
        `CREATE TABLE IF NOT EXISTS ${table} (`,
        `${quoteIdentifier(this.config.client, "id")} VARCHAR(191) PRIMARY KEY,`,
        ...fieldLines.map((line) => `${line},`),
        `${quoteIdentifier(this.config.client, "created_at")} TEXT NOT NULL,`,
        `${quoteIdentifier(this.config.client, "updated_at")} TEXT NOT NULL`,
        ")"
      ].join(" ");
    }
    await this.sql.unsafe(ddl);

    for (const [name, field] of Object.entries(resource.fields)) {
      if (field.unique) {
        await this.sql.unsafe(
          `CREATE UNIQUE INDEX IF NOT EXISTS ${quoteIdentifier(this.config.client, `idx_${tableName}_${name}_unique`)} ON ${table} (${quoteIdentifier(this.config.client, name)})`
        );
      } else if (field.indexed) {
        await this.sql.unsafe(
          `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(this.config.client, `idx_${tableName}_${name}`)} ON ${table} (${quoteIdentifier(this.config.client, name)})`
        );
      }
    }
  }

  async list(resource: DefineResourceResult, options: ListOptions): Promise<{ items: Record<string, unknown>[]; total: number; page: number; pageSize: number; nextCursor?: string }> {
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = schemaPrefix + quoteIdentifier(this.config.client, resource.table ?? resource.resource);
    const where = buildWhereClause(this.config.client, resource, options.filters, options.search);
    if (options.cursor) {
      const order = options.sort && options.sort.startsWith("-") ? "desc" : "asc";
      const op = order === "desc" ? "<" : ">";
      where.push(`id ${op} ${escapeValue(this.config.client, options.cursor)}`);
    }
    if (options.scope) {
      where.push(`${quoteIdentifier(this.config.client, options.scope.field)} = ${escapeValue(this.config.client, options.scope.value)}`);
    }
    if (this.multiTenancy?.enabled && this.tenantId) {
      const tenantField = this.multiTenancy.tenantIdField ?? "tenant_id";
      where.push(`${quoteIdentifier(this.config.client, tenantField)} = ${escapeValue(this.config.client, this.tenantId)}`);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const sort = buildSortClause(this.config.client, resource, options.sort);

    let limitOffset = `LIMIT ${options.pageSize}`;
    if (!options.cursor) {
      const offset = (options.page - 1) * options.pageSize;
      limitOffset += ` OFFSET ${offset}`;
    }

    const select = buildSelectClause(this.config.client, resource);
    const dataQuery = `SELECT ${select} FROM ${table} ${clause} ${sort} ${limitOffset}`;
    const countQuery = `SELECT COUNT(*) as total FROM ${table} ${clause}`;
    const [rows, countRows] = await Promise.all([
      this.sql.unsafe<Record<string, unknown>[]>(dataQuery),
      this.sql.unsafe<{ total: number | string }[]>(countQuery)
    ]);
    const items = rows.map((row) => normalizeRecord(row, resource));
    return {
      items,
      total: Number(countRows[0]?.total ?? 0),
      page: options.page,
      pageSize: options.pageSize,
      nextCursor: items.length > 0 ? (items[items.length - 1]?.id as string) : undefined
    };
  }

  async get(
    resource: DefineResourceResult,
    id: string,
    options?: { forUpdate?: boolean; includeInternal?: boolean }
  ): Promise<Record<string, unknown> | null> {
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = schemaPrefix + quoteIdentifier(this.config.client, resource.table ?? resource.resource);
    const tenantClause = (this.multiTenancy?.enabled && this.tenantId)
      ? ` AND ${quoteIdentifier(this.config.client, this.multiTenancy.tenantIdField ?? "tenant_id")} = ${escapeValue(this.config.client, this.tenantId)}`
      : "";
    const select = buildSelectClause(this.config.client, resource, options?.includeInternal);
    const forUpdateClause =
      options?.forUpdate && this._tx && (this.config.client === "postgresql" || this.config.client === "mysql")
        ? " FOR UPDATE"
        : "";
    const query = `SELECT ${select} FROM ${table} WHERE id = ${escapeValue(this.config.client, id)}${tenantClause} LIMIT 1${forUpdateClause}`;
    const rows = await this.sql.unsafe<Record<string, unknown>[]>(query);
    return rows[0] ? normalizeRecord(rows[0], resource, { includeInternal: options?.includeInternal }) : null;
  }

  async create(
    resource: DefineResourceResult,
    input: Record<string, unknown>,
    _audit?: RequestAudit
  ): Promise<Record<string, unknown>> {
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = schemaPrefix + quoteIdentifier(this.config.client, resource.table ?? resource.resource);

    if (this.multiTenancy?.enabled && this.tenantId) {
      input = { ...input, [this.multiTenancy.tenantIdField ?? "tenant_id"]: this.tenantId };
    }
    const preparedInput = this.encryptResourceInput(resource, input);

    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const record = {
      id,
      ...preparedInput,
      created_at: now,
      updated_at: now
    };
    const columns = Object.keys(record).map(k => quoteIdentifier(this.config.client, k)).join(", ");
    const values = Object.entries(record)
      .map(([key, value]) => escapeValue(this.config.client, value, key in resource.fields ? resource.fields[key] : undefined))
      .join(", ");
    const query = `INSERT INTO ${table} (${columns}) VALUES (${values})`;
    const txPayload = buildTransactionPayload(resource, "create", query);
    this.events.emit("db:transaction:before", txPayload);

    try {
      await this.execInTx(async (sql) => {
        await sql.unsafe(query);
      });
      this.events.emit("db:transaction:after", txPayload);
      return normalizeRecord(record, resource);
    } catch (error) {
      this.events.emit("db:transaction:rollback", { ...txPayload, error: String(error) });
      const errStr = String(error);
      if (errStr.includes("UNIQUE constraint failed") || errStr.includes("duplicate key value violates unique constraint") || errStr.includes("Duplicate entry")) {
        throw new AstrakeDuplicateError("Duplicate value for unique field.");
      }
      throw error;
    }
  }

  async update(
    resource: DefineResourceResult,
    id: string,
    input: Record<string, unknown>,
    _audit?: RequestAudit
  ): Promise<Record<string, unknown> | null> {
    const existing = await this.get(resource, id);
    if (!existing) {
      return null;
    }

    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = schemaPrefix + quoteIdentifier(this.config.client, resource.table ?? resource.resource);
    const preparedInput = this.encryptResourceInput(resource, input);
    const updatedAt = new Date().toISOString();
    const assignments = Object.entries(preparedInput)
      .map(([key, value]) => `${quoteIdentifier(this.config.client, key)} = ${escapeValue(this.config.client, value, resource.fields[key])}`)
      .concat(`${quoteIdentifier(this.config.client, "updated_at")} = ${escapeValue(this.config.client, updatedAt)}`)
      .join(", ");

    const tenantClause = (this.multiTenancy?.enabled && this.tenantId)
      ? ` AND ${quoteIdentifier(this.config.client, this.multiTenancy.tenantIdField ?? "tenant_id")} = ${escapeValue(this.config.client, this.tenantId)}`
      : "";

    const query = `UPDATE ${table} SET ${assignments} WHERE id = ${escapeValue(this.config.client, id)}${tenantClause}`;
    const txPayload = buildTransactionPayload(resource, "update", query);
    this.events.emit("db:transaction:before", txPayload);

    try {
      await this.execInTx(async (sql) => {
        await sql.unsafe(query);
      });
      this.events.emit("db:transaction:after", txPayload);
      return normalizeRecord(
        {
          ...existing,
          ...preparedInput,
          created_at: existing.createdAt,
          updated_at: updatedAt
        },
        resource
      );
    } catch (error) {
      this.events.emit("db:transaction:rollback", { ...txPayload, error: String(error) });
      const errStr = String(error);
      if (errStr.includes("UNIQUE constraint failed") || errStr.includes("duplicate key value violates unique constraint") || errStr.includes("Duplicate entry")) {
        throw new AstrakeDuplicateError("Duplicate value for unique field.");
      }
      throw error;
    }
  }

  async delete(resource: DefineResourceResult, id: string, _audit?: RequestAudit): Promise<Record<string, unknown> | null> {
    const existing = await this.get(resource, id);
    if (!existing) {
      return null;
    }

    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = schemaPrefix + quoteIdentifier(this.config.client, resource.table ?? resource.resource);
    const tenantClause = (this.multiTenancy?.enabled && this.tenantId)
      ? ` AND ${quoteIdentifier(this.config.client, this.multiTenancy.tenantIdField ?? "tenant_id")} = ${escapeValue(this.config.client, this.tenantId)}`
      : "";
    const query = `DELETE FROM ${table} WHERE id = ${escapeValue(this.config.client, id)}${tenantClause}`;
    const txPayload = buildTransactionPayload(resource, "delete", query);
    this.events.emit("db:transaction:before", txPayload);

    try {
      await this.execInTx(async (sql) => {
        await sql.unsafe(query);
      });
      this.events.emit("db:transaction:after", txPayload);
      return existing;
    } catch (error) {
      this.events.emit("db:transaction:rollback", { ...txPayload, error: String(error) });
      throw error;
    }
  }

  async ensureAuditTable(): Promise<void> {
    if (this.config.client === "postgresql") {
      let schemaPrefix = "";
      if (this.config.schema && this.config.schema !== "public") {
        schemaPrefix = `"${this.config.schema}".`;
      }
      const ddl = `
        CREATE TABLE IF NOT EXISTS ${schemaPrefix}"_audit_logs" (
          "id"              TEXT        PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,
          "resource"        TEXT        NOT NULL,
          "action"          TEXT        NOT NULL,
          "record_id"       TEXT        NOT NULL,
          "actor_subject"   TEXT        NOT NULL,
          "actor_strategy"  TEXT        NOT NULL,
          "old_value"       JSONB,
          "new_value"       JSONB,
          "request_id"      TEXT        NOT NULL,
          "request_path"    TEXT        NOT NULL,
          "timestamp"       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          "tenant_id"       TEXT,
          "previous_hash"   TEXT,
          "chained_hash"    TEXT
        );
        ALTER TABLE ${schemaPrefix}"_audit_logs" DROP CONSTRAINT IF EXISTS "_audit_logs_action_check";
        ALTER TABLE ${schemaPrefix}"_audit_logs" ADD COLUMN IF NOT EXISTS "tenant_id" TEXT;
        ALTER TABLE ${schemaPrefix}"_audit_logs" ADD COLUMN IF NOT EXISTS "previous_hash" TEXT;
        ALTER TABLE ${schemaPrefix}"_audit_logs" ADD COLUMN IF NOT EXISTS "chained_hash" TEXT;
        CREATE INDEX IF NOT EXISTS "_audit_logs_resource_record_idx"
          ON ${schemaPrefix}"_audit_logs" ("resource", "record_id");`;
      await this.sql.unsafe(ddl);
    } else {
      const ddl = `
        CREATE TABLE IF NOT EXISTS \`_audit_logs\` (
          \`id\` VARCHAR(191) PRIMARY KEY,
          \`resource\` TEXT NOT NULL,
          \`action\` TEXT NOT NULL,
          \`record_id\` TEXT NOT NULL,
          \`actor_subject\` TEXT NOT NULL,
          \`actor_strategy\` TEXT NOT NULL,
          \`old_value\` TEXT NOT NULL,
          \`new_value\` TEXT NOT NULL,
          \`request_id\` TEXT NOT NULL,
          \`request_path\` TEXT NOT NULL,
          \`timestamp\` TEXT NOT NULL,
          \`tenant_id\` TEXT,
          \`previous_hash\` TEXT,
          \`chained_hash\` TEXT
        )`;
      await this.sql.unsafe(ddl);
      for (const col of ["tenant_id", "previous_hash", "chained_hash"]) {
        try {
          await this.sql.unsafe(`ALTER TABLE \`_audit_logs\` ADD COLUMN \`${col}\` TEXT`);
        } catch {
          // Column already exists
        }
      }
    }
  }

  async ensureCronLogTable(): Promise<void> {
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = this.config.client === "postgresql" ? `${schemaPrefix}"_astrake_cron_log"` : "`_astrake_cron_log`";
    if (this.config.client === "postgresql") {
      await this.sql.unsafe(`
        CREATE TABLE IF NOT EXISTS ${table} (
          id SERIAL PRIMARY KEY,
          task_name TEXT NOT NULL,
          executed_at TIMESTAMPTZ NOT NULL,
          duration_ms INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('success', 'failed')),
          error_message TEXT
        );
      `);
    } else if (this.config.client === "mysql") {
      await this.sql.unsafe(`
        CREATE TABLE IF NOT EXISTS ${table} (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          task_name TEXT NOT NULL,
          executed_at TEXT NOT NULL,
          duration_ms INTEGER NOT NULL,
          status VARCHAR(32) NOT NULL,
          error_message TEXT
        );
      `);
    } else {
      await this.sql.unsafe(`
        CREATE TABLE IF NOT EXISTS ${table} (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_name TEXT NOT NULL,
          executed_at TEXT NOT NULL,
          duration_ms INTEGER NOT NULL,
          status TEXT NOT NULL,
          error_message TEXT
        );
      `);
    }
  }

  async writeCronLog(name: string, durationMs: number, error?: string): Promise<void> {
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = this.config.client === "postgresql" ? `${schemaPrefix}"_astrake_cron_log"` : "`_astrake_cron_log`";
    const now = new Date().toISOString();
    const status = error ? "failed" : "success";
    const errorMsg = error ? escapeValue(this.config.client, String(error)) : "NULL";
    await this.sql.unsafe(`
      INSERT INTO ${table} (task_name, executed_at, duration_ms, status, error_message)
      VALUES (${escapeValue(this.config.client, name)}, '${now}', ${durationMs}, '${status}', ${errorMsg})
    `);
  }

  private static async withSqliteAuditLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = AstrakeDatabase.sqliteAuditQueues.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    AstrakeDatabase.sqliteAuditQueues.set(lockKey, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (AstrakeDatabase.sqliteAuditQueues.get(lockKey) === chained) {
        AstrakeDatabase.sqliteAuditQueues.delete(lockKey);
      }
    }
  }

  async installAuditImmutabilityTrigger(): Promise<void> {
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    if (this.config.client === "postgresql") {
      const table = `${schemaPrefix}"_audit_logs"`;
      await this.sql.unsafe(`
        CREATE OR REPLACE FUNCTION ${schemaPrefix}"astrake_audit_immutable"() RETURNS trigger AS '
        BEGIN
          RAISE EXCEPTION ''Audit logs are immutable and cannot be updated or deleted'';
        END;
        ' LANGUAGE plpgsql;
      `).simple();
      await this.sql.unsafe(`DROP TRIGGER IF EXISTS "trg_audit_logs_immutable" ON ${table};`).simple();
      await this.sql.unsafe(`
        CREATE TRIGGER "trg_audit_logs_immutable"
        BEFORE UPDATE OR DELETE ON ${table}
        FOR EACH ROW EXECUTE FUNCTION ${schemaPrefix}"astrake_audit_immutable"();
      `).simple();
    } else if (this.config.client === "sqlite") {
      await this.sql.unsafe(`
        CREATE TRIGGER IF NOT EXISTS \`trg_audit_logs_no_update\`
        BEFORE UPDATE ON \`_audit_logs\`
        BEGIN
          SELECT RAISE(ABORT, 'Audit logs are immutable and cannot be updated');
        END;
      `);
      await this.sql.unsafe(`
        CREATE TRIGGER IF NOT EXISTS \`trg_audit_logs_no_delete\`
        BEFORE DELETE ON \`_audit_logs\`
        BEGIN
          SELECT RAISE(ABORT, 'Audit logs are immutable and cannot be deleted');
        END;
      `);
    } else if (this.config.client === "mysql") {
      await this.sql.unsafe(`DROP TRIGGER IF EXISTS \`trg_audit_logs_no_update\``);
      await this.sql.unsafe(`
        CREATE TRIGGER \`trg_audit_logs_no_update\`
        BEFORE UPDATE ON \`_audit_logs\`
        FOR EACH ROW
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Audit logs are immutable'
      `);
      await this.sql.unsafe(`DROP TRIGGER IF EXISTS \`trg_audit_logs_no_delete\``);
      await this.sql.unsafe(`
        CREATE TRIGGER \`trg_audit_logs_no_delete\`
        BEFORE DELETE ON \`_audit_logs\`
        FOR EACH ROW
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Audit logs are immutable'
      `);
    }
  }

  async writeAuditLog(
    entry: Omit<AuditLogRecord, "id">,
    options?: { hashChain?: boolean }
  ): Promise<void> {
    const tenantId = entry.tenant_id ?? this.tenantId ?? undefined;
    const normalizedTs = normalizeAuditTimestamp(entry.timestamp);

    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = this.config.client === "postgresql" ? `${schemaPrefix}"_audit_logs"` : "`_audit_logs`";

    const performInsert = async (execSql: SQL) => {
      let previousHash = entry.previous_hash;
      let chainedHash = entry.chained_hash;

      if (options?.hashChain) {
        if (this.config.client === "postgresql") {
          const lockId = `astrake_audit_chain:${tenantId ?? "global"}`;
          await execSql.unsafe(`SELECT pg_advisory_xact_lock(hashtext(${escapeValue("postgresql", lockId)}))`).simple();
        }
        const tenantWhere = tenantId
          ? `${quoteIdentifier(this.config.client, "tenant_id")} = ${escapeValue(this.config.client, tenantId)}`
          : `${quoteIdentifier(this.config.client, "tenant_id")} IS NULL`;
        const prevQuery = `SELECT ${quoteIdentifier(this.config.client, "chained_hash")} FROM ${table} WHERE ${quoteIdentifier(this.config.client, "chained_hash")} IS NOT NULL AND ${tenantWhere} ORDER BY ${quoteIdentifier(this.config.client, "id")} DESC LIMIT 1`;
        const prevRows = this.config.client === "postgresql"
          ? await execSql.unsafe<{ chained_hash: string }[]>(prevQuery).simple()
          : await execSql.unsafe<{ chained_hash: string }[]>(prevQuery);
        previousHash = prevRows[0]?.chained_hash ?? "GENESIS";
        chainedHash = computeAuditChainHash({
          previousHash,
          tenantId: tenantId ?? null,
          resource: entry.resource,
          action: entry.action,
          recordId: entry.record_id,
          actorSubject: entry.actor_subject,
          oldValue: entry.old_value,
          newValue: entry.new_value,
          timestamp: normalizedTs
        });
      }

      const id = monotonicUuid();
      const row: Record<string, unknown> = {
        id,
        resource: entry.resource,
        action: entry.action,
        record_id: entry.record_id,
        actor_subject: entry.actor_subject,
        actor_strategy: entry.actor_strategy,
        old_value: entry.old_value,
        new_value: entry.new_value,
        request_id: entry.request_id,
        request_path: entry.request_path,
        timestamp: normalizedTs,
        ...(tenantId !== undefined ? { tenant_id: tenantId } : {}),
        ...(previousHash !== undefined ? { previous_hash: previousHash } : {}),
        ...(chainedHash !== undefined ? { chained_hash: chainedHash } : {})
      };

      const columns = Object.keys(row).map(k => quoteIdentifier(this.config.client, k)).join(", ");
      const values = Object.values(row)
        .map((v) => escapeValue(this.config.client, v))
        .join(", ");

      const insertQuery = `INSERT INTO ${table} (${columns}) VALUES (${values})`;
      if (this.config.client === "postgresql") {
        await execSql.unsafe(insertQuery).simple();
      } else {
        await execSql.unsafe(insertQuery);
      }
    };

    if (options?.hashChain) {
      if (this.config.client === "sqlite") {
        if (this._tx) {
          await performInsert(this._tx);
        } else {
          const lockKey = `${this.config.url}:${tenantId ?? "global"}`;
          await AstrakeDatabase.withSqliteAuditLock(lockKey, async () => {
            await this.execInTx(performInsert);
          });
        }
      } else {
        await this.execInTx(performInsert);
      }
      return;
    }

    await performInsert(this._tx ?? this.sql);
  }

  /**
   * Verify cryptographic SHA-256 hash chain integrity of `_audit_logs`.
   */
  async verifyAuditChain(tenantId?: string): Promise<AuditChainVerifyResult> {
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = this.config.client === "postgresql" ? `${schemaPrefix}"_audit_logs"` : "`_audit_logs`";
    const effectiveTenant = tenantId ?? this.tenantId;
    const tenantFilter = effectiveTenant !== undefined
      ? ` AND ${quoteIdentifier(this.config.client, "tenant_id")} = ${escapeValue(this.config.client, effectiveTenant)}`
      : "";

    const rows = await this.sql.unsafe<Record<string, unknown>[]>(
      `SELECT * FROM ${table} WHERE ${quoteIdentifier(this.config.client, "chained_hash")} IS NOT NULL${tenantFilter} ORDER BY ${quoteIdentifier(this.config.client, "id")} ASC`
    );

    const lastHashByTenant = new Map<string, string>();
    let checkedCount = 0;

    for (const row of rows) {
      checkedCount++;
      const rowTenant = row.tenant_id ? String(row.tenant_id) : null;
      const tKey = rowTenant ?? "global";
      const expectedPrev = lastHashByTenant.get(tKey) ?? "GENESIS";
      const actualPrev = String(row.previous_hash ?? "");

      if (actualPrev !== expectedPrev) {
        return {
          valid: false,
          checkedCount,
          brokenAtId: String(row.id),
          expectedHash: expectedPrev,
          actualHash: actualPrev
        };
      }

      const expectedHash = computeAuditChainHash({
        previousHash: expectedPrev,
        tenantId: rowTenant,
        resource: String(row.resource),
        action: String(row.action),
        recordId: String(row.record_id),
        actorSubject: String(row.actor_subject),
        oldValue: typeof row.old_value === "string" ? row.old_value : JSON.stringify(row.old_value ?? {}),
        newValue: typeof row.new_value === "string" ? row.new_value : JSON.stringify(row.new_value ?? {}),
        timestamp: normalizeAuditTimestamp(row.timestamp)
      });

      const actualHash = String(row.chained_hash ?? "");
      if (actualHash !== expectedHash) {
        return {
          valid: false,
          checkedCount,
          brokenAtId: String(row.id),
          expectedHash,
          actualHash
        };
      }

      lastHashByTenant.set(tKey, expectedHash);
    }

    return { valid: true, checkedCount };
  }

  async getByField(
    resource: DefineResourceResult,
    field: string,
    value: unknown
  ): Promise<Record<string, unknown> | null> {
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = schemaPrefix + quoteIdentifier(this.config.client, resource.table ?? resource.resource);
    const tenantClause = (this.multiTenancy?.enabled && this.tenantId)
      ? ` AND ${quoteIdentifier(this.config.client, this.multiTenancy.tenantIdField ?? "tenant_id")} = ${escapeValue(this.config.client, this.tenantId)}`
      : "";
    const select = buildSelectClause(this.config.client, resource);
    const query = `SELECT ${select} FROM ${table} WHERE ${quoteIdentifier(this.config.client, field)} = ${escapeValue(this.config.client, value)}${tenantClause} LIMIT 1`;
    const rows = await this.sql.unsafe<Record<string, unknown>[]>(query);
    return rows[0] ? normalizeRecord(rows[0], resource) : null;
  }

  async listByField(
    resource: DefineResourceResult,
    field: string,
    value: unknown,
    limit = 1000
  ): Promise<Record<string, unknown>[]> {
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = schemaPrefix + quoteIdentifier(this.config.client, resource.table ?? resource.resource);
    const tenantClause = (this.multiTenancy?.enabled && this.tenantId)
      ? ` AND ${quoteIdentifier(this.config.client, this.multiTenancy.tenantIdField ?? "tenant_id")} = ${escapeValue(this.config.client, this.tenantId)}`
      : "";
    const select = buildSelectClause(this.config.client, resource);
    const query = `SELECT ${select} FROM ${table} WHERE ${quoteIdentifier(this.config.client, field)} = ${escapeValue(this.config.client, value)}${tenantClause} ORDER BY updated_at DESC LIMIT ${limit}`;
    const rows = await this.sql.unsafe<Record<string, unknown>[]>(query);
    return rows.map((row) => normalizeRecord(row, resource));
  }

  /** Batch fetch by primary key. Returns id -> normalized record map. */
  async getByIds(
    resource: DefineResourceResult,
    ids: string[]
  ): Promise<Map<string, Record<string, unknown>>> {
    if (ids.length === 0) return new Map();
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table  = schemaPrefix + quoteIdentifier(this.config.client, resource.table ?? resource.resource);
    const select = buildSelectClause(this.config.client, resource);
    const inList = [...new Set(ids)].map(id => escapeValue(this.config.client, id)).join(", ");

    const tenantClause = (this.multiTenancy?.enabled && this.tenantId)
      ? ` AND ${quoteIdentifier(this.config.client, this.multiTenancy.tenantIdField ?? "tenant_id")} = ${escapeValue(this.config.client, this.tenantId)}`
      : "";

    const rows   = await this.sql.unsafe<Record<string, unknown>[]>(
      `SELECT ${select} FROM ${table} WHERE id IN (${inList})${tenantClause}`
    );
    const result = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
      const normalized = normalizeRecord(row, resource);
      result.set(String(normalized.id), normalized);
    }
    return result;
  }

  /** Batch fetch by FK field — returns all rows where field IN (values). */
  async listByIds(
    resource: DefineResourceResult,
    field: string,
    values: unknown[]
  ): Promise<Record<string, unknown>[]> {
    if (values.length === 0) return [];
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table  = schemaPrefix + quoteIdentifier(this.config.client, resource.table ?? resource.resource);
    const select = buildSelectClause(this.config.client, resource);
    const inList = [...new Set(values)].map(v => escapeValue(this.config.client, v)).join(", ");

    const tenantClause = (this.multiTenancy?.enabled && this.tenantId)
      ? ` AND ${quoteIdentifier(this.config.client, this.multiTenancy.tenantIdField ?? "tenant_id")} = ${escapeValue(this.config.client, this.tenantId)}`
      : "";

    const rows   = await this.sql.unsafe<Record<string, unknown>[]>(
      `SELECT ${select} FROM ${table} WHERE ${quoteIdentifier(this.config.client, field)} IN (${inList})${tenantClause} ORDER BY updated_at DESC`
    );
    return rows.map(row => normalizeRecord(row, resource));
  }

  async createBulk(
    resource: DefineResourceResult,
    inputs: Record<string, unknown>[],
    _audit?: RequestAudit
  ): Promise<BulkResult[]> {
    if (inputs.length === 0) return [];

    if (this.multiTenancy?.enabled && this.tenantId) {
      const tenantField = this.multiTenancy.tenantIdField ?? "tenant_id";
      inputs = inputs.map(i => ({ ...i, [tenantField]: this.tenantId }));
    }

    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = schemaPrefix + quoteIdentifier(this.config.client, resource.table ?? resource.resource);
    const now = new Date().toISOString();
    const transactional = typeof resource.bulk === "object" ? resource.bulk.transactional !== false : true;

    const prepared: { record: Record<string, unknown>; query: string }[] = inputs.map((input) => {
      const preparedInput = this.encryptResourceInput(resource, input);
      const id = crypto.randomUUID();
      const record = { id, ...preparedInput, created_at: now, updated_at: now };
      const columns = Object.keys(record).map(k => quoteIdentifier(this.config.client, k)).join(", ");
      const values = Object.entries(record)
        .map(([key, value]) => escapeValue(this.config.client, value, key in resource.fields ? resource.fields[key] : undefined))
        .join(", ");
      return { record, query: `INSERT INTO ${table} (${columns}) VALUES (${values})` };
    });

    if (transactional) {
      const tx = buildTransactionPayload(resource, "create", `BULK INSERT ${prepared.length} records into ${table}`);
      this.events.emit("db:transaction:before", tx);
      try {
        await this.sql.begin(async (sql) => {
          for (const { query } of prepared) {
            await sql.unsafe(query);
          }
        });
        this.events.emit("db:transaction:after", tx);
        return prepared.map(({ record }) => ({
          success: true,
          id: record.id as string,
          data: normalizeRecord(record, resource)
        }));
      } catch (error) {
        this.events.emit("db:transaction:rollback", { ...tx, error: String(error) });
        return inputs.map(() => ({ success: false, error: String(error) }));
      }
    } else {
      const results: BulkResult[] = [];
      for (const { record, query } of prepared) {
        const tx = buildTransactionPayload(resource, "create", query);
        this.events.emit("db:transaction:before", tx);
        try {
          await this.sql.begin(async (sql) => { await sql.unsafe(query); });
          this.events.emit("db:transaction:after", tx);
          results.push({ success: true, id: record.id as string, data: normalizeRecord(record, resource) });
        } catch (error) {
          this.events.emit("db:transaction:rollback", { ...tx, error: String(error) });
          results.push({ success: false, error: String(error) });
        }
      }
      return results;
    }
  }

  async updateBulk(
    resource: DefineResourceResult,
    inputs: Record<string, unknown>[],
    _audit?: RequestAudit
  ): Promise<BulkResult[]> {
    if (inputs.length === 0) return [];

    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = schemaPrefix + quoteIdentifier(this.config.client, resource.table ?? resource.resource);
    const transactional = typeof resource.bulk === "object" ? resource.bulk.transactional !== false : true;
    const tenantClause = (this.multiTenancy?.enabled && this.tenantId)
      ? ` AND ${quoteIdentifier(this.config.client, this.multiTenancy.tenantIdField ?? "tenant_id")} = ${escapeValue(this.config.client, this.tenantId)}`
      : "";

    const prepared: { id: string; query: string }[] = inputs.map((input) => {
      const id = String(input.id);
      const preparedInput = this.encryptResourceInput(resource, input);
      const updatedAt = new Date().toISOString();
      const assignments = Object.entries(preparedInput)
        .filter(([key]) => key !== "id" && key !== "created_at" && key !== "updated_at")
        .map(([key, value]) => `${quoteIdentifier(this.config.client, key)} = ${escapeValue(this.config.client, value, resource.fields[key])}`)
        .concat(`${quoteIdentifier(this.config.client, "updated_at")} = ${escapeValue(this.config.client, updatedAt)}`)
        .join(", ");

      const query = `UPDATE ${table} SET ${assignments} WHERE id = ${escapeValue(this.config.client, id)}${tenantClause}`;
      return { id, query };
    });

    if (transactional) {
      const tx = buildTransactionPayload(resource, "update", `BULK UPDATE ${prepared.length} records in ${table}`);
      this.events.emit("db:transaction:before", tx);
      try {
        await this.sql.begin(async (sql) => {
          for (const { query } of prepared) {
            await sql.unsafe(query);
          }
        });
        this.events.emit("db:transaction:after", tx);
        return prepared.map(({ id }) => ({
          success: true,
          id,
          data: { id }
        }));
      } catch (error) {
        this.events.emit("db:transaction:rollback", { ...tx, error: String(error) });
        return inputs.map(() => ({ success: false, error: String(error) }));
      }
    } else {
      const results: BulkResult[] = [];
      for (const { id, query } of prepared) {
        const tx = buildTransactionPayload(resource, "update", query);
        this.events.emit("db:transaction:before", tx);
        try {
          await this.sql.begin(async (sql) => { await sql.unsafe(query); });
          this.events.emit("db:transaction:after", tx);
          results.push({ success: true, id, data: { id } });
        } catch (error) {
          this.events.emit("db:transaction:rollback", { ...tx, error: String(error) });
          results.push({ success: false, error: String(error) });
        }
      }
      return results;
    }
  }

  async deleteBulk(
    resource: DefineResourceResult,
    ids: string[],
    _audit?: RequestAudit
  ): Promise<BulkResult[]> {
    if (ids.length === 0) return [];

    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = schemaPrefix + quoteIdentifier(this.config.client, resource.table ?? resource.resource);
    const transactional = typeof resource.bulk === "object" ? resource.bulk.transactional !== false : true;
    const tenantClause = (this.multiTenancy?.enabled && this.tenantId)
      ? ` AND ${quoteIdentifier(this.config.client, this.multiTenancy.tenantIdField ?? "tenant_id")} = ${escapeValue(this.config.client, this.tenantId)}`
      : "";

    const prepared = ids.map(id => {
      return { id, query: `DELETE FROM ${table} WHERE id = ${escapeValue(this.config.client, id)}${tenantClause}` };
    });

    if (transactional) {
      const tx = buildTransactionPayload(resource, "delete", `BULK DELETE ${prepared.length} records in ${table}`);
      this.events.emit("db:transaction:before", tx);
      try {
        await this.sql.begin(async (sql) => {
          for (const { query } of prepared) {
            await sql.unsafe(query);
          }
        });
        this.events.emit("db:transaction:after", tx);
        return prepared.map(({ id }) => ({
          success: true,
          id,
          data: { id }
        }));
      } catch (error) {
        this.events.emit("db:transaction:rollback", { ...tx, error: String(error) });
        return ids.map(() => ({ success: false, error: String(error) }));
      }
    } else {
      const results: BulkResult[] = [];
      for (const { id, query } of prepared) {
        const tx = buildTransactionPayload(resource, "delete", query);
        this.events.emit("db:transaction:before", tx);
        try {
          await this.sql.begin(async (sql) => { await sql.unsafe(query); });
          this.events.emit("db:transaction:after", tx);
          results.push({ success: true, id, data: { id } });
        } catch (error) {
          this.events.emit("db:transaction:rollback", { ...tx, error: String(error) });
          results.push({ success: false, error: String(error) });
        }
      }
      return results;
    }
  }

  async ensureMigrationsTable(): Promise<void> {
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const ddl = this.config.client === "postgresql"
      ? `CREATE TABLE IF NOT EXISTS ${schemaPrefix}"_migrations" (
          "id"         SERIAL      PRIMARY KEY,
          "name"       TEXT        NOT NULL UNIQUE,
          "checksum"   TEXT        NOT NULL,
          "applied_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`
      : (this.config.client === "mysql"
      ? `CREATE TABLE IF NOT EXISTS \`_migrations\` (
          \`id\`         BIGINT AUTO_INCREMENT PRIMARY KEY,
          \`name\`       VARCHAR(512) NOT NULL UNIQUE,
          \`checksum\`   VARCHAR(64)  NOT NULL,
          \`applied_at\` TEXT         NOT NULL
        )`
      : `CREATE TABLE IF NOT EXISTS \`_migrations\` (
          \`id\`         INTEGER PRIMARY KEY AUTOINCREMENT,
          \`name\`       TEXT NOT NULL UNIQUE,
          \`checksum\`   TEXT NOT NULL,
          \`applied_at\` TEXT NOT NULL
        )`);
    await this.sql.unsafe(ddl);
  }

  async getAppliedMigrations(): Promise<MigrationRecord[]> {
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = this.config.client === "postgresql" ? `${schemaPrefix}"_migrations"` : "`_migrations`";
    const rows = await this.sql.unsafe<MigrationRecord[]>(
      `SELECT id, name, checksum, applied_at FROM ${table} ORDER BY id ASC`
    );
    return rows.map((r) => ({ ...r, id: Number(r.id) }));
  }

  async recordMigration(name: string, checksum: string): Promise<void> {
    const applied_at = new Date().toISOString();
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = this.config.client === "postgresql" ? `${schemaPrefix}"_migrations"` : "`_migrations`";
    const cols = this.config.client === "postgresql" ? `"name", "checksum", "applied_at"` : "`name`, `checksum`, `applied_at`";
    await this.sql.unsafe(
      `INSERT INTO ${table} (${cols}) VALUES (${escapeValue(this.config.client, name)}, ${escapeValue(this.config.client, checksum)}, ${escapeValue(this.config.client, applied_at)})`
    );
  }

  async ensureSequencesTable(): Promise<void> {
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const table = this.config.client === "postgresql" ? `${schemaPrefix}"_astrake_sequences"` : "`_astrake_sequences`";
    if (this.config.client === "postgresql") {
      await this.sql.unsafe(`
        CREATE TABLE IF NOT EXISTS ${table} (
          "scope_key" TEXT NOT NULL,
          "fy" TEXT NOT NULL,
          "series" TEXT NOT NULL,
          "last_val" BIGINT NOT NULL DEFAULT 0,
          PRIMARY KEY ("scope_key", "fy", "series")
        )
      `);
    } else if (this.config.client === "mysql") {
      await this.sql.unsafe(`
        CREATE TABLE IF NOT EXISTS ${table} (
          \`scope_key\` VARCHAR(191) NOT NULL,
          \`fy\` VARCHAR(64) NOT NULL,
          \`series\` VARCHAR(128) NOT NULL,
          \`last_val\` BIGINT NOT NULL DEFAULT 0,
          PRIMARY KEY (\`scope_key\`, \`fy\`, \`series\`)
        )
      `);
    } else {
      await this.sql.unsafe(`
        CREATE TABLE IF NOT EXISTS ${table} (
          \`scope_key\` TEXT NOT NULL,
          \`fy\` TEXT NOT NULL,
          \`series\` TEXT NOT NULL,
          \`last_val\` INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (\`scope_key\`, \`fy\`, \`series\`)
        )
      `);
    }
    this.sequencesEnsured = true;
  }

  async nextSequence(
    scopeKey: string,
    fy: string,
    series: string,
    tx?: AstrakeSqlTransaction
  ): Promise<number> {
    if (!this.sequencesEnsured && !tx && !this._tx) {
      await this.ensureSequencesTable();
    }
    const execSql = tx ?? this._tx ?? this.sql;
    let schemaPrefix = "";
    if (this.config.client === "postgresql" && this.config.schema && this.config.schema !== "public") {
      schemaPrefix = `"${this.config.schema}".`;
    }
    const s = escapeValue(this.config.client, scopeKey);
    const f = escapeValue(this.config.client, fy);
    const sr = escapeValue(this.config.client, series);

    if (this.config.client === "postgresql") {
      const table = `${schemaPrefix}"_astrake_sequences"`;
      const rows = await execSql.unsafe<{ last_val: number | string }[]>(`
        INSERT INTO ${table} ("scope_key", "fy", "series", "last_val")
        VALUES (${s}, ${f}, ${sr}, 1)
        ON CONFLICT ("scope_key", "fy", "series") DO UPDATE SET
          "last_val" = ${table}."last_val" + 1
        RETURNING "last_val"
      `);
      return Number(rows[0]?.last_val ?? 1);
    }

    if (this.config.client === "mysql") {
      const runMysql = async (qSql: SQL) => {
        await qSql.unsafe(`
          INSERT INTO \`_astrake_sequences\` (\`scope_key\`, \`fy\`, \`series\`, \`last_val\`)
          VALUES (${s}, ${f}, ${sr}, 1)
          ON DUPLICATE KEY UPDATE \`last_val\` = LAST_INSERT_ID(\`last_val\` + 1)
        `);
        const rows = await qSql.unsafe<{ last_val: number | string }[]>(`SELECT LAST_INSERT_ID() AS last_val`);
        return Number(rows[0]?.last_val ?? 1);
      };
      return tx || this._tx ? runMysql(execSql) : this.sql.begin(runMysql);
    }

    const rows = await execSql.unsafe<{ last_val: number | string }[]>(`
      INSERT INTO \`_astrake_sequences\` (\`scope_key\`, \`fy\`, \`series\`, \`last_val\`)
      VALUES (${s}, ${f}, ${sr}, 1)
      ON CONFLICT (\`scope_key\`, \`fy\`, \`series\`) DO UPDATE SET
        \`last_val\` = \`last_val\` + 1
      RETURNING \`last_val\`
    `);
    return Number(rows[0]?.last_val ?? 1);
  }

  async diffResources(resources: DefineResourceResult[]): Promise<SchemaDiffReport> {
    const entries: SchemaDiffEntry[] = [];
    let hasDrift = false;

    for (const resource of resources) {
      const tableName = resource.table ?? resource.resource;
      const expectedCols = new Map<string, string>();
      expectedCols.set("id", "TEXT");
      expectedCols.set("created_at", this.config.client === "postgresql" ? "TIMESTAMPTZ" : "TEXT");
      expectedCols.set("updated_at", this.config.client === "postgresql" ? "TIMESTAMPTZ" : "TEXT");
      for (const [name, field] of Object.entries(resource.fields)) {
        expectedCols.set(name, sqlTextType(this.config.client, field, name).toUpperCase());
      }

      const actualCols = new Map<string, string>();
      if (this.config.client === "postgresql") {
        const schemaName = this.config.schema ?? "public";
        const rows = await this.sql.unsafe<{
          column_name: string;
          data_type: string;
          numeric_precision: number | null;
          numeric_scale: number | null;
        }[]>(
          `SELECT column_name, data_type, numeric_precision, numeric_scale
           FROM information_schema.columns
           WHERE table_schema = ${escapeValue("postgresql", schemaName)}
             AND table_name = ${escapeValue("postgresql", tableName)}`
        );
        for (const r of rows) {
          let dt = r.data_type.toUpperCase();
          if (dt === "TIMESTAMP WITH TIME ZONE") dt = "TIMESTAMPTZ";
          if (dt === "NUMERIC" && r.numeric_precision !== null) {
            dt = r.numeric_scale !== null
              ? `NUMERIC(${r.numeric_precision},${r.numeric_scale})`
              : `NUMERIC(${r.numeric_precision})`;
          }
          actualCols.set(r.column_name, dt);
        }
      } else if (this.config.client === "mysql") {
        const rows = await this.sql.unsafe<{
          COLUMN_NAME: string;
          DATA_TYPE: string;
          NUMERIC_PRECISION: number | null;
          NUMERIC_SCALE: number | null;
        }[]>(
          `SELECT COLUMN_NAME, DATA_TYPE, NUMERIC_PRECISION, NUMERIC_SCALE
           FROM information_schema.columns
           WHERE table_schema = DATABASE()
             AND table_name = ${escapeValue("mysql", tableName)}`
        );
        for (const r of rows) {
          let dt = r.DATA_TYPE.toUpperCase();
          if (dt === "DECIMAL" && r.NUMERIC_PRECISION !== null) {
            dt = `DECIMAL(${r.NUMERIC_PRECISION},${r.NUMERIC_SCALE ?? 0})`;
          }
          actualCols.set(r.COLUMN_NAME, dt);
        }
      } else {
        const rows = await this.sql.unsafe<{ name: string; type: string }[]>(
          `PRAGMA table_info(${quoteIdentifier("sqlite", tableName)})`
        );
        for (const r of rows) {
          actualCols.set(r.name, (r.type || "TEXT").toUpperCase());
        }
      }

      if (actualCols.size === 0) {
        hasDrift = true;
        entries.push({
          resource: resource.resource,
          table: tableName,
          missingTable: true,
          missingColumns: [...expectedCols.keys()],
          extraColumns: [],
          typeMismatches: []
        });
        continue;
      }

      const missingColumns: string[] = [];
      const extraColumns: string[] = [];
      const typeMismatches: Array<{ column: string; expected: string; actual: string }> = [];

      for (const [col, expectedType] of expectedCols.entries()) {
        const actualType = actualCols.get(col);
        if (!actualType) {
          missingColumns.push(col);
        } else if (col !== "id" && col !== "created_at" && col !== "updated_at") {
          const normExpected = expectedType.replace(/\s+/g, "");
          const normActual = actualType.replace(/\s+/g, "");
          const compatible =
            normExpected === normActual ||
            (this.config.client === "mysql" && normExpected === "BOOLEAN" && normActual === "TINYINT") ||
            (this.config.client === "mysql" && normExpected === "VARCHAR(255)" && normActual === "VARCHAR");
          if (!compatible) {
            typeMismatches.push({ column: col, expected: expectedType, actual: actualType });
          }
        }
      }

      for (const col of actualCols.keys()) {
        if (!expectedCols.has(col)) {
          extraColumns.push(col);
        }
      }

      if (missingColumns.length > 0 || extraColumns.length > 0 || typeMismatches.length > 0) {
        hasDrift = true;
      }
      entries.push({
        resource: resource.resource,
        table: tableName,
        missingColumns,
        extraColumns,
        typeMismatches
      });
    }

    return { hasDrift, entries };
  }
}
