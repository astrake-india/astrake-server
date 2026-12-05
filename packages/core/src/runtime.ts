import { readdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Hono, type Context } from "hono";
import { createBunWebSocket } from "hono/bun";
import { buildOpenApiDocument, renderDocsUi } from "./docs";
import { AstrakeEventEmitter } from "./events";
import { resolveAuthFromContext } from "./auth";
import { loadAstrakeConfig } from "./config";
import { AstrakeDatabase, validateEncryptionKey } from "./db";
import { AstrakeRealtimeHub } from "./realtime";
import { normalizeResourcePath } from "./resource";
import { createEmailService } from "./email";
import { createAIService } from "./ai";
import { AstrakeLogger } from "./logger";
import { handleFileUpload, hasFileFields, serveUploadedFile } from "./upload";
import { exportToCsv, getCsvFilename } from "./export";
import { rateLimit, MemoryRateLimitStore, DatabaseRateLimitStore, registerRequestIp, type RateLimitStore } from "./rate-limit";
import { startScheduler } from "./scheduler";
import { createQueryExecutor } from "./query";
import { AstrakeMigrationEngine } from "./migrations";
import { AstrakeDuplicateError } from "./types";
import { AstrakeHttpError } from "./errors";
import { parsePagination } from "./utils";

import type {
  DefineResourceResult,
  AstrakeConfig,
  AstrakeEventMap,
  AstrakeInstance,
  AstrakeSqlTransaction,
  RequestAudit,
  ResourceEventPayload,
  ResourceHookContext,
  ResourceHookServices,
  ResolvedAstrakeConfig,
  ResourceMethod,
  AstrakeAuthResult,
  ResourceExportCsvOptions,
  AuditLogOpts,
  AstrakeModuleContext,
  SseAuthOptions,
  AstrakeHonoVariables
} from "./types";

interface AppVariables extends AstrakeHonoVariables {
  jwtPayload?: unknown;
}

function apiPrefix(config: ResolvedAstrakeConfig): string {
  return `/${normalizeResourcePath(config.api.base)}/${normalizeResourcePath(config.api.version)}`.replace(/\/+/g, "/");
}

function parseBody(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {};
  }
  return body as Record<string, unknown>;
}

function validatePayload(
  resource: DefineResourceResult,
  input: Record<string, unknown>,
  mode: "create" | "update"
): Record<string, unknown> {
  const output: Record<string, unknown> = {};

  for (const [name, field] of Object.entries(resource.fields)) {
    if (field.readOnly) continue;
    if (field.type === "file" || field.type === "file[]") continue;

    const hasKey = Object.prototype.hasOwnProperty.call(input, name);

    if (mode === "update") {
      if (!hasKey) continue;
      if (field.createOnly || field.immutable) {
        throw new AstrakeHttpError(400, "FIELD_IMMUTABLE", `Field "${name}" is immutable after creation.`);
      }
      const val = input[name];
      if (val === undefined) continue;
      if (field.type === "decimal" && val !== null) {
        const strVal = typeof val === "number" ? (Number.isFinite(val) ? String(val) : "") : typeof val === "string" ? val.trim() : "";
        if (!/^-?\d+(\.\d+)?$/.test(strVal)) {
          throw new AstrakeHttpError(400, "INVALID_DECIMAL", `Field "${name}" must be a valid decimal number.`);
        }
        output[name] = strVal;
        continue;
      }
      output[name] = val;
      continue;
    }

    const defaultVal = typeof field.default === "function" ? (field.default as () => unknown)() : field.default;
    const value = input[name] !== undefined ? input[name] : defaultVal;
    if (field.required && (value === undefined || value === null || value === "")) {
      throw new AstrakeHttpError(400, "VALIDATION_ERROR", `Field "${name}" is required.`);
    }
    if (value === undefined) {
      continue;
    }
    if (field.type === "decimal" && value !== null) {
      const strVal = typeof value === "number" ? (Number.isFinite(value) ? String(value) : "") : typeof value === "string" ? value.trim() : "";
      if (!/^-?\d+(\.\d+)?$/.test(strVal)) {
        throw new AstrakeHttpError(400, "INVALID_DECIMAL", `Field "${name}" must be a valid decimal number.`);
      }
      output[name] = strVal;
      continue;
    }
    output[name] = value;
  }

  return output;
}

async function parseRequestPayload(
  c: Context,
  resource: DefineResourceResult,
  config: ResolvedAstrakeConfig,
  mode: "create" | "update"
): Promise<Record<string, unknown>> {
  const contentType = c.req.header("content-type") ?? "";
  if (hasFileFields(resource) && contentType.includes("multipart/form-data")) {
    const rawBody = await c.req.parseBody({ all: true });
    const fileMap = await handleFileUpload(c, resource, config, rawBody);
    const textFields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawBody)) {
      if (typeof v === "string") textFields[k] = v;
    }
    const payload = validatePayload(resource, textFields, mode);
    for (const [name, field] of Object.entries(resource.fields)) {
      if (field.type !== "file" && field.type !== "file[]") continue;
      if (field.readOnly) continue;
      const uploaded = fileMap[name];
      const textSupplied = textFields[name];
      if (uploaded !== undefined) {
        if (mode === "update" && (field.createOnly || field.immutable)) {
          throw new AstrakeHttpError(400, "FIELD_IMMUTABLE", `Field "${name}" is immutable after creation.`);
        }
        payload[name] = uploaded;
      } else if (textSupplied !== undefined) {
        if (mode === "update" && (field.createOnly || field.immutable)) {
          throw new AstrakeHttpError(400, "FIELD_IMMUTABLE", `Field "${name}" is immutable after creation.`);
        }
        payload[name] = textSupplied;
      } else if (mode === "create" && field.required) {
        throw new AstrakeHttpError(400, "VALIDATION_ERROR", `Field "${name}" is required.`);
      }
    }
    return payload;
  }

  const rawJson = parseBody(await c.req.json().catch(() => ({})));
  const payload = validatePayload(resource, rawJson, mode);
  for (const [name, field] of Object.entries(resource.fields)) {
    if (field.type !== "file" && field.type !== "file[]") continue;
    if (field.readOnly) continue;
    if (Object.prototype.hasOwnProperty.call(rawJson, name)) {
      if (mode === "update" && (field.createOnly || field.immutable)) {
        throw new AstrakeHttpError(400, "FIELD_IMMUTABLE", `Field "${name}" is immutable after creation.`);
      }
      if (rawJson[name] !== undefined) {
        payload[name] = rawJson[name];
      }
    } else if (mode === "create" && field.required) {
      throw new AstrakeHttpError(400, "VALIDATION_ERROR", `Field "${name}" is required.`);
    }
  }
  return payload;
}

function errorResponse(message: string, status: number, requestId?: string): Response {
  return new Response(
    JSON.stringify({ ok: false, error: message, ...(requestId ? { requestId } : {}) }),
    { status, headers: { "Content-Type": "application/json" } }
  );
}

interface ExtractedHttpError {
  status: number;
  code: string;
  message: string;
  details?: unknown;
}

function extractHttpError(err: unknown): ExtractedHttpError | null {
  if (err instanceof AstrakeHttpError) {
    return { status: err.status, code: err.code, message: err.message, details: err.details };
  }
  if (err instanceof AstrakeDuplicateError) {
    return { status: 409, code: "CONFLICT", message: err.message };
  }
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    const rawStatus = typeof rec.status === "number" ? rec.status : typeof rec.statusCode === "number" ? rec.statusCode : undefined;
    if (rawStatus !== undefined && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 499) {
      const code = typeof rec.code === "string" && rec.code ? rec.code : "BAD_REQUEST";
      const message = typeof rec.message === "string" && rec.message ? rec.message : "Request failed";
      return { status: rawStatus, code, message, details: rec.details };
    }
  }
  return null;
}

function formatRouteError(
  err: unknown,
  c: Context,
  config: ResolvedAstrakeConfig,
  logger: AstrakeLogger,
  label: string
): Response {
  const requestId = c.get("requestId") as string | undefined;
  const httpErr = extractHttpError(err);
  if (httpErr) {
    return c.json(
      {
        ok: false,
        error: httpErr.message,
        code: httpErr.code,
        ...(httpErr.details !== undefined ? { details: httpErr.details } : {}),
        ...(requestId ? { requestId } : {})
      },
      httpErr.status as 400
    );
  }
  logger.error(label, err, requestId);
  const message = config.mode === "production"
    ? "Internal server error"
    : (err instanceof Error ? err.message : String(err));
  return c.json(
    {
      ok: false,
      error: message,
      ...(requestId ? { requestId } : {})
    },
    500
  );
}

function stripSensitiveFields(
  record: Record<string, unknown>,
  resource: DefineResourceResult
): Record<string, unknown> {
  const excluded = new Set(resource.excludeFields ?? []);
  const clean: Record<string, unknown> = { ...record };
  for (const [name, field] of Object.entries(resource.fields)) {
    if (field.hidden || field.writeOnly || field.encrypted || excluded.has(name)) {
      delete clean[name];
    }
  }
  for (const ex of excluded) {
    delete clean[ex];
  }
  return clean;
}

function redactForAudit(
  record: Record<string, unknown>,
  resource: DefineResourceResult
): Record<string, unknown> {
  const redacted: Record<string, unknown> = { ...record };
  for (const [name, field] of Object.entries(resource.fields)) {
    if ((field.hidden || field.writeOnly || field.encrypted) && name in redacted && redacted[name] !== undefined) {
      redacted[name] = "[REDACTED]";
    }
  }
  return redacted;
}

async function runInOptionalTx<T>(
  db: AstrakeDatabase,
  transactional: boolean,
  fn: (txDb: AstrakeDatabase, tx?: AstrakeSqlTransaction) => Promise<T>
): Promise<T> {
  if (transactional) {
    return db.withTransaction((txDb, tx) => fn(txDb, tx));
  }
  return fn(db, undefined);
}

async function flushPostCommit(callbacks: Array<() => Promise<void> | void>, logger: AstrakeLogger, requestId?: string): Promise<void> {
  for (const cb of callbacks) {
    try {
      await cb();
    } catch (err) {
      logger.error("hook:onCommit", err, requestId);
    }
  }
}

function getScopeOption(
  resource: DefineResourceResult,
  auth: AstrakeAuthResult | undefined
): { field: string; value: unknown } | undefined {
  const scopeDef = resource.permissions?.scope;
  const scopeVal = scopeDef && auth?.scope?.[scopeDef.field];
  if (scopeDef && scopeVal !== undefined) {
    return { field: scopeDef.field, value: scopeVal };
  }
  return undefined;
}

async function resolveComputed(
  record: Record<string, unknown>,
  resource: DefineResourceResult,
  auth: AstrakeAuthResult | undefined,
  database: AstrakeDatabase
): Promise<Record<string, unknown>> {
  if (!resource.computed || Object.keys(resource.computed).length === 0) return record;
  const entries = await Promise.all(
    Object.entries(resource.computed).map(async ([key, def]) => {
      const value = await def.resolve(record, { auth, database });
      return [key, value] as [string, unknown];
    })
  );
  return { ...record, ...Object.fromEntries(entries) };
}

function filterIncludeByScope(
  relatedRecord: Record<string, unknown> | null,
  relatedResource: DefineResourceResult,
  auth: AstrakeAuthResult | undefined,
  userRoles: string[]
): Record<string, unknown> | null {
  if (!relatedRecord) return null;
  const scopeDef = relatedResource.permissions?.scope;
  const scopeVal = scopeDef && auth?.scope?.[scopeDef.field];
  if (scopeDef && scopeVal !== undefined && relatedRecord[scopeDef.field] !== scopeVal) {
    return null;
  }
  return filterFieldsByRole(relatedRecord, relatedResource, userRoles);
}

async function resolveIncludes(
  record: Record<string, unknown>,
  resource: DefineResourceResult,
  includes: string[],
  allResources: DefineResourceResult[],
  database: AstrakeDatabase,
  auth?: AstrakeAuthResult,
  userRoles: string[] = []
): Promise<Record<string, unknown>> {
  if (!resource.relations || includes.length === 0) return record;
  const resolved: Record<string, unknown> = { ...record };

  for (const includeName of includes) {
    const relation = resource.relations[includeName];
    if (!relation) continue;

    const relatedResource = allResources.find((r) => r.resource === relation.resource);
    if (!relatedResource) continue;

    if (relation.type === "belongsTo") {
      const fkValue = record[relation.foreignKey];
      if (fkValue === null || fkValue === undefined) {
        resolved[includeName] = null;
        continue;
      }
      const matchField = relation.matchOn ?? "id";
      const rel = matchField === "id"
        ? await database.get(relatedResource, String(fkValue))
        : await database.getByField(relatedResource, matchField, fkValue);
      resolved[includeName] = filterIncludeByScope(rel, relatedResource, auth, userRoles);
    } else if (relation.type === "hasMany") {
      const relRows = await database.listByField(relatedResource, relation.foreignKey, record.id);
      resolved[includeName] = relRows
        .map((r) => filterIncludeByScope(r, relatedResource, auth, userRoles))
        .filter((r): r is Record<string, unknown> => r !== null);
    }
  }

  return resolved;
}

async function resolveIncludesBatch(
  records: Record<string, unknown>[],
  resource: DefineResourceResult,
  includes: string[],
  allResources: DefineResourceResult[],
  database: AstrakeDatabase,
  auth?: AstrakeAuthResult,
  userRoles: string[] = []
): Promise<Record<string, unknown>[]> {
  if (!resource.relations || includes.length === 0) return records;
  const result = records.map(r => ({ ...r }));

  for (const includeName of includes) {
    const relation = resource.relations[includeName];
    if (!relation) continue;
    const relatedResource = allResources.find(r => r.resource === relation.resource);
    if (!relatedResource) continue;

    if (relation.type === "belongsTo") {
      const matchField = relation.matchOn ?? "id";
      const fkValues = [...new Set(
        result.map(r => r[relation.foreignKey]).filter(v => v != null) as string[]
      )];
      let lookup: Map<string, Record<string, unknown>>;
      if (matchField === "id") {
        lookup = await database.getByIds(relatedResource, fkValues);
      } else {
        const rows = await database.listByIds(relatedResource, matchField, fkValues);
        lookup = new Map(rows.map(r => [String(r[matchField]), r]));
      }
      for (const record of result) {
        const fkVal = record[relation.foreignKey];
        const rawRel = fkVal != null ? (lookup.get(String(fkVal)) ?? null) : null;
        record[includeName] = filterIncludeByScope(rawRel, relatedResource, auth, userRoles);
      }
    } else if (relation.type === "hasMany") {
      const parentIds = result.map(r => r.id).filter(v => v != null) as string[];
      const allRelated = await database.listByIds(relatedResource, relation.foreignKey, parentIds);
      for (const record of result) {
        record[includeName] = allRelated
          .filter(r => String(r[relation.foreignKey]) === String(record.id))
          .map(r => filterIncludeByScope(r, relatedResource, auth, userRoles))
          .filter((r): r is Record<string, unknown> => r !== null);
      }
    }
  }
  return result;
}

function filterFieldsByRole(
  record: Record<string, unknown>,
  resource: DefineResourceResult,
  userRoles: string[]
): Record<string, unknown> {
  const filtered = stripSensitiveFields(record, resource);
  for (const [name, field] of Object.entries(resource.fields)) {
    if (field.visibleTo && field.visibleTo.length > 0) {
      if (!userRoles.includes("super-admin") && !field.visibleTo.some((r) => userRoles.includes(r))) {
        delete filtered[name];
      }
    }
  }
  return filtered;
}

async function walkRoutes(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkRoutes(absolute)));
      continue;
    }
    if (entry.isFile() && /\.(ts|tsx|js|mjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      files.push(absolute);
    }
  }
  return files;
}

export async function loadResources(config: ResolvedAstrakeConfig): Promise<DefineResourceResult[]> {
  if (!config.routes) return [];
  const routeDir = path.resolve(config.rootDir, config.routes.dir);
  const files = await walkRoutes(routeDir);
  const resources: DefineResourceResult[] = [];

  for (const file of files) {
    const mod = await import(pathToFileURL(file).href);
    const resource = mod.default ?? mod.resource;
    if (!resource) {
      continue;
    }
    resources.push(resource as DefineResourceResult);
  }

  return resources;
}

function buildAudit(method: string, pathname: string, requestId: string): RequestAudit {
  return {
    requestId,
    method,
    path: pathname
  };
}

function matchesPathPattern(pathname: string, pattern: string): boolean {
  if (pattern.endsWith("/*")) {
    const base = pattern.slice(0, -2);
    return pathname === base || pathname.startsWith(`${base}/`);
  }
  return pathname === pattern;
}

function extractTenantIdFromAuth(
  config: ResolvedAstrakeConfig,
  authResult: AstrakeAuthResult | undefined
): string | undefined {
  if (!authResult) return undefined;
  const mappedKey = config.auth.mode === "jwt" ? config.auth.claimMapping?.tenantId : undefined;
  const candidate =
    authResult.scope?.tenant_id ??
    authResult.scope?.tenantId ??
    (mappedKey ? authResult.claims?.[mappedKey] : undefined) ??
    authResult.claims?.tenant_id ??
    authResult.claims?.tenantId ??
    authResult.claims?.companyId;
  return typeof candidate === "string" ? candidate : undefined;
}

async function authorize(
  config: ResolvedAstrakeConfig,
  resource: DefineResourceResult,
  c: Context<{ Variables: AppVariables }>,
  tokenOverride?: string,
  database?: AstrakeDatabase
) {
  const mode = resource.auth?.mode ?? "inherit";
  if (mode === "public") {
    return undefined;
  }
  if (config.mode !== "production" && config.auth.mode === "disabled") {
    return undefined;
  }
  const authResult = await resolveAuthFromContext(c as unknown as Context, config.auth, tokenOverride);
  if (authResult && (config.auth.mode === "jwt" || config.auth.mode === "custom") && config.auth.afterVerify) {
    const hookResult = await config.auth.afterVerify(authResult, c as unknown as Context);
    if (hookResult instanceof Response) return hookResult;
  }

  if (authResult) {
    const tenantId = extractTenantIdFromAuth(config, authResult);
    const principal = {
      id: authResult.subject,
      subject: authResult.subject,
      roles: authResult.roles ?? (authResult.claims?.roles as string[] | undefined) ?? [],
      tenantId,
      scopes: authResult.scopes ?? authResult.scope,
      claims: authResult.claims
    };
    c.set("user", principal);
    c.set("userRole", principal.roles[0] ?? "user");
    if (database && tenantId) {
      const scopedDb = database.scoped(tenantId);
      c.set("db", scopedDb);
      c.set("logAudit", (opts, options) => logAudit(scopedDb, opts, options));
    }
  }

  return authResult;
}

async function checkPermission(
  resource: DefineResourceResult,
  method: ResourceMethod,
  auth: AstrakeAuthResult | undefined,
  _id?: string
): Promise<Response | undefined> {
  const perms = resource.permissions;
  if (!perms) return undefined;

  if (perms.roles && perms.roles.length > 0) {
    const userRoles = auth?.roles ?? (auth?.claims?.roles as string[] | undefined) ?? [];
    if (
      !userRoles.includes("super-admin") &&
      !perms.roles.some((r) => userRoles.includes(r))
    ) {
      return new Response(
        JSON.stringify({ ok: false, error: "Forbidden" }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  if (perms.allow) {
    const allowed = await perms.allow(auth as AstrakeAuthResult, method);
    if (!allowed) {
      return new Response(
        JSON.stringify({ ok: false, error: "Forbidden" }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  return undefined;
}

async function writeAudit(
  config: ResolvedAstrakeConfig,
  database: AstrakeDatabase,
  resource: DefineResourceResult,
  action: "create" | "update" | "delete",
  auth: AstrakeAuthResult | undefined,
  audit: RequestAudit,
  oldValue: Record<string, unknown>,
  newValue: Record<string, unknown>,
  recordId: string
): Promise<void> {
  if (!resource.audit) return;
  const hashChain = Boolean(
    config.auditHashChain ||
    config.database.auditHashChain ||
    (typeof resource.audit === "object" && resource.audit.hashChain)
  );
  const tenantId = extractTenantIdFromAuth(config, auth);
  const safeOld = redactForAudit(oldValue, resource);
  const safeNew = redactForAudit(newValue, resource);
  await database.writeAuditLog(
    {
      resource: resource.resource,
      action,
      record_id: recordId,
      actor_subject: auth?.subject ?? "anonymous",
      actor_strategy: auth?.strategy ?? "none",
      old_value: JSON.stringify(safeOld),
      new_value: JSON.stringify(safeNew),
      request_id: audit.requestId,
      request_path: audit.path,
      timestamp: new Date().toISOString(),
      ...(tenantId ? { tenant_id: tenantId } : {})
    },
    { hashChain }
  );
}

function mergeRedactedInput(
  record: Record<string, unknown>,
  input: Record<string, unknown>,
  resource: DefineResourceResult
): Record<string, unknown> {
  const out = redactForAudit(record, resource);
  for (const [name, field] of Object.entries(resource.fields)) {
    if ((field.hidden || field.writeOnly || field.encrypted) && Object.prototype.hasOwnProperty.call(input, name) && input[name] !== undefined) {
      out[name] = "[REDACTED]";
    }
  }
  return out;
}

function handlePermissionError(
  err: unknown,
  c: Context,
  config: ResolvedAstrakeConfig,
  logger: AstrakeLogger
): Response {
  if (err instanceof Response) return err;
  if (extractHttpError(err)) {
    return formatRouteError(err, c, config, logger, "permit");
  }
  const requestId = c.get("requestId") as string | undefined;
  logger.error("permit", err, requestId);
  return errorResponse(config.mode === "production" ? "Forbidden" : String(err), 403, requestId);
}

function extractCookieToken(c: Context, cookieName?: string): string | undefined {
  if (!cookieName) return undefined;
  const cookieHeader = c.req.header("cookie");
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    if (part.slice(0, eqIdx).trim() === cookieName) {
      try {
        return decodeURIComponent(part.slice(eqIdx + 1).trim());
      } catch {
        return part.slice(eqIdx + 1).trim();
      }
    }
  }
  return undefined;
}

/**
 * Initializes an `@astrake/server` runtime instance.
 *
 * @example
 * ```typescript
 * import { initAstrakeServer } from "@astrake/server";
 *
 * const server = await initAstrakeServer("./astrake.config.ts");
 * export default {
 *   port: server.config.server.port,
 *   fetch: server.fetch,
 *   websocket: server.websocket
 * };
 * ```
 */
export async function initAstrakeServer(configOrPath: AstrakeConfig | string): Promise<AstrakeInstance> {
  const config = await loadAstrakeConfig(configOrPath);
  const events = new AstrakeEventEmitter<AstrakeEventMap>();
  const realtime = new AstrakeRealtimeHub(
    config.auth.mode === "jwt" ? config.auth.secret : undefined,
    {
      heartbeatIntervalMs: config.realtime.heartbeatIntervalMs,
      maxReplayBuffer: config.realtime.maxReplayBuffer
    }
  );
  const resources: DefineResourceResult[] = config.resources
    ? config.resources
    : config.routes
      ? await loadResources(config)
      : [];

  const usesEncryption = resources.some((r) =>
    Object.values(r.fields).some((f) => f.encrypted === true)
  );
  if (usesEncryption) {
    if (!config.encryption?.key) {
      throw new Error("A resource declares encrypted fields, but config.encryption.key is missing.");
    }
    validateEncryptionKey(config.encryption.key);
  } else if (config.encryption?.key) {
    validateEncryptionKey(config.encryption.key);
  }

  const database = new AstrakeDatabase(config.database, events, config.multiTenancy, config.encryption?.key);

  const { upgradeWebSocket, websocket } = createBunWebSocket();
  const app = new Hono<{ Variables: AppVariables }>();
  const logger = new AstrakeLogger(config.logging.level);

  const startedAt = Date.now();
  let requestsTotal = 0;
  let errorsTotal = 0;
  let latencySumMs = 0;
  const statusCounts: Record<string, number> = {};

  app.use("*", async (c, next) => {
    if (config.cors.passthrough) {
      await next();
      return;
    }
    const { origin, methods, headers, credentials, exposeHeaders, maxAge } = config.cors;
    const requestOrigin = c.req.header("origin") ?? "";
    const allowed = origin === "*"
      || (Array.isArray(origin) ? origin.includes(requestOrigin) : requestOrigin === origin);
    if (allowed && origin) {
      c.header("Access-Control-Allow-Origin", Array.isArray(origin) ? requestOrigin : origin as string);
    }
    c.header("Access-Control-Allow-Methods", methods.join(", "));
    c.header("Access-Control-Allow-Headers", headers.join(", "));
    if (credentials) c.header("Access-Control-Allow-Credentials", "true");
    if (exposeHeaders && exposeHeaders.length > 0) {
      c.header("Access-Control-Expose-Headers", exposeHeaders.join(", "));
    }
    if (maxAge !== undefined) {
      c.header("Access-Control-Max-Age", String(maxAge));
    }
    if (c.req.method === "OPTIONS") return c.body(null, 204);
    await next();
  });

  app.onError((err, c) => {
    logger.error("app:error", err, c.get("requestId"));

    const httpErr = extractHttpError(err);
    if (httpErr) {
      return c.json({
        ok: false,
        error: { code: httpErr.code, message: httpErr.message, details: httpErr.details },
        requestId: c.get("requestId")
      }, httpErr.status as 400);
    }

    const isProd = config.mode === "production";
    return c.json({
      ok: false,
      error: {
        code: "INTERNAL_SERVER_ERROR",
        message: isProd ? "Internal server error" : (err as Error).message,
        details: isProd ? undefined : (err as Error).stack
      },
      requestId: c.get("requestId")
    }, 500);
  });

  app.use("*", async (c, next) => {
    const requestId = crypto.randomUUID();
    c.set("requestId", requestId);
    c.set("db", database);
    c.set("logAudit", (opts, options) => logAudit(database, opts, {
      ...options,
      hashChain: options?.hashChain ?? opts.hashChain ?? config.auditHashChain ?? config.database.auditHashChain
    }));
    c.header("X-Request-Id", requestId);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");

    c.set("ok", ((data: unknown, meta?: Record<string, unknown>) => {
      return c.json({ ok: true, data, meta, requestId: c.get("requestId") }, 200);
    }) as AstrakeHonoVariables["ok"]);
    c.set("list", ((rows: unknown[], meta: { total: number; page: number; pageSize: number; [key: string]: unknown }) => {
      return c.json({ ok: true, data: rows, meta, requestId: c.get("requestId") }, 200);
    }) as AstrakeHonoVariables["list"]);
    c.set("created", ((data: unknown) => {
      return c.json({ ok: true, data, requestId: c.get("requestId") }, 201);
    }) as AstrakeHonoVariables["created"]);
    c.set("noContent", () => {
      return new Response(null, { status: 204 });
    });
    c.set("fail", (code: string, message: string, status: number, details?: unknown) => {
      return c.json({ ok: false, error: { code, message, details }, requestId: c.get("requestId") }, status as 400);
    });
    const start = Date.now();
    await next();
    const durationMs = Date.now() - start;
    requestsTotal++;
    latencySumMs += durationMs;
    const statusKey = String(c.res.status);
    statusCounts[statusKey] = (statusCounts[statusKey] ?? 0) + 1;
    if (c.res.status >= 500) {
      errorsTotal++;
    }
    logger.request(c.req.method, new URL(c.req.url).pathname, c.res.status, durationMs, requestId);
  });

  if (config.auth.protectedPaths && config.auth.protectedPaths.length > 0) {
    const publicPaths = config.auth.publicPaths ?? [];
    for (const p of config.auth.protectedPaths) {
      app.use(p, async (c, next) => {
        const pathname = new URL(c.req.url).pathname;
        if (publicPaths.some((pub) => matchesPathPattern(pathname, pub))) {
          await next();
          return;
        }
        const auth = await authorize(config, { kind: "resource", resource: "_root", fields: {} }, c, undefined, database).catch((err) => {
          logger.event("auth", String(err));
          return errorResponse(String(err), 401, c.get("requestId"));
        });
        if (auth instanceof Response) return auth;
        await next();
      });
    }
  }

  await database.connect();
  await database.ensureAuditTable();
  await database.ensureCronLogTable();
  await database.ensureSequencesTable();
  if (config.database.auditImmutable) {
    await database.installAuditImmutabilityTrigger();
  }

  const migrationEngine = new AstrakeMigrationEngine(database, config, logger);
  try {
    await migrationEngine.run();
  } catch (err) {
    await database.close().catch(() => {});
    throw err;
  }

  const emailService = config.email
    ? createEmailService(config.email, database.sql, config.database.client)
    : undefined;

  const aiService = config.ai
    ? createAIService(config.ai, database.sql, config.database.client)
    : undefined;

  const hookServices: ResourceHookServices = {
    email: emailService,
    ai: aiService,
    logger,
    events,
    realtime
  };

  let sharedRateLimitStore: RateLimitStore | undefined;
  const getRateLimitStore = (): RateLimitStore => {
    if (!sharedRateLimitStore) {
      sharedRateLimitStore = config.rateLimit.store === "database"
        ? new DatabaseRateLimitStore(database.sql, {
            client: config.database.client,
            schema: config.database.client === "postgresql" ? config.database.schema : undefined
          })
        : new MemoryRateLimitStore();
    }
    return sharedRateLimitStore;
  };
  if (config.rateLimit.enabled) {
    getRateLimitStore();
  }

  logger.event("init", "starting astrake server...");
  events.emit("lifecycle:init", { config });

  for (const resource of resources) {
    await database.ensureResource(resource);
    const resourceBase = `${apiPrefix(config)}/${normalizeResourcePath(resource.resource)}`.replace(/\/+/g, "/");

    const globalRl  = config.rateLimit;
    const resourceRl = resource.rateLimit;
    const applyRl   = resourceRl ? !resourceRl.disabled : globalRl.enabled;

    if (applyRl) {
      const effectiveMax      = resourceRl?.max      ?? globalRl.max;
      const effectiveWindowMs = resourceRl?.windowMs ?? globalRl.windowMs;
      const rlMw = rateLimit({
        limit:    effectiveMax,
        windowMs: effectiveWindowMs,
        trustProxy: config.server.trustProxy,
        store:    getRateLimitStore(),
      });
      const seenReq = new WeakSet<Request>();
      const guardedRl: import("hono").MiddlewareHandler = async (c, next) => {
        if (seenReq.has(c.req.raw)) {
          await next();
          return;
        }
        seenReq.add(c.req.raw);
        return rlMw(c, next);
      };
      app.use(resourceBase, guardedRl);
      app.use(`${resourceBase}/*`, guardedRl);
    }

    app.get(resourceBase, async (c) => {
      const auth = await authorize(config, resource, c, undefined, database).catch((err) => {
        logger.event("auth", String(err));
        return errorResponse(String(err), 401, c.get("requestId"));
      });
      if (auth instanceof Response) {
        return auth;
      }
      const denied = await checkPermission(resource, "GET_LIST", auth).catch((err) =>
        handlePermissionError(err, c, config, logger)
      );
      if (denied) return denied;
      const { page, pageSize } = parsePagination(
        c,
        resource.query?.defaultPageSize ?? 20,
        resource.query?.maxPageSize ?? 100
      );
      const scopeOption = getScopeOption(resource, auth);
      const reqDb = c.get("db") ?? database;
      const result = await reqDb.list(resource, {
        filters: new URL(c.req.url).searchParams,
        search: c.req.query("search"),
        sort: c.req.query("sort"),
        cursor: c.req.query("cursor"),
        page,
        pageSize,
        scope: scopeOption
      });

      const includeParam = c.req.query("include");
      const includes = includeParam ? includeParam.split(",").map((s) => s.trim()).filter(Boolean) : [];
      const userRoles = auth?.roles ?? (auth?.claims?.roles as string[] | undefined) ?? [];
      let items = result.items;
      if (includes.length > 0) {
        items = await resolveIncludesBatch(items, resource, includes, resources, reqDb, auth, userRoles);
      }
      if (resource.computed) {
        items = await Promise.all(
          items.map(async (record) => await resolveComputed(record, resource, auth, reqDb))
        );
      }
      items = items.map(record => filterFieldsByRole(record, resource, userRoles));
      const totalPages = result.pageSize > 0 ? Math.ceil(result.total / result.pageSize) : 0;
      const hasNextPage = result.page < totalPages;
      return c.json({ ok: true, data: items, total: result.total, page: result.page, pageSize: result.pageSize, totalPages, hasNextPage, nextCursor: result.nextCursor });
    });

    if (resource.export?.csv) {
      const csvOpts: ResourceExportCsvOptions = typeof resource.export.csv === "object" ? resource.export.csv : {};
      app.get(`${resourceBase}/export/csv`, async (c) => {
        const auth = await authorize(config, resource, c, undefined, database).catch((err) => {
          logger.event("auth", String(err));
          return errorResponse(String(err), 401, c.get("requestId"));
        });
        if (auth instanceof Response) return auth;
        const denied = await checkPermission(resource, "GET_LIST", auth).catch((err) =>
          handlePermissionError(err, c, config, logger)
        );
        if (denied) return denied;
        const maxRows = csvOpts.maxRows ?? 10_000;
        const scopeOption = getScopeOption(resource, auth);
        const reqDb = c.get("db") ?? database;
        const result = await reqDb.list(resource, {
          filters: new URL(c.req.url).searchParams,
          search: c.req.query("search"),
          sort: c.req.query("sort"),
          page: 1,
          pageSize: maxRows,
          scope: scopeOption
        });
        const userRoles = auth?.roles ?? (auth?.claims?.roles as string[] | undefined) ?? [];
        const redactedItems = result.items.map((record) => filterFieldsByRole(record, resource, userRoles));
        const csv = exportToCsv(redactedItems, resource, csvOpts);
        const filename = getCsvFilename(resource, csvOpts);
        return new Response(csv, {
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="${filename}"`
          }
        });
      });
    }

    const bulkConfig = typeof resource.bulk === "object" ? resource.bulk : undefined;
    const bulkEnabled =
      config.bulk.enabled !== false &&
      resource.bulk !== false &&
      bulkConfig?.enabled !== false;

    if (bulkEnabled) {
      app.post(`${resourceBase}/bulk`, async (c) => {
        if (resource.readOnly) return c.json({ ok: false, error: "Method Not Allowed" }, 405);
        const auth = await authorize(config, resource, c, undefined, database).catch((err) => {
          logger.event("auth", String(err));
          return errorResponse(String(err), 401, c.get("requestId"));
        });
        if (auth instanceof Response) return auth;

        const requestId = c.get("requestId");
        const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
        const rawOp = body.operation ?? "create";
        if (rawOp !== "create" && rawOp !== "update" && rawOp !== "delete") {
          return c.json({ ok: false, error: `Invalid bulk operation "${String(rawOp)}". Expected "create", "update", or "delete".`, requestId }, 400);
        }
        const operation = rawOp;

        if ((operation === "update" || operation === "delete") && resource.immutable) {
          return c.json({ ok: false, error: "Method Not Allowed" }, 405);
        }

        const updatePermMethod: ResourceMethod = resource.updateMethod === "put" ? "PUT" : "PATCH";
        const permMethod: ResourceMethod =
          operation === "create" ? "POST" : operation === "update" ? updatePermMethod : "DELETE";
        const denied = await checkPermission(resource, permMethod, auth).catch((err) =>
          handlePermissionError(err, c, config, logger)
        );
        if (denied) return denied;

        const rawRecords: unknown[] = Array.isArray(body.records) ? body.records : [];
        if (rawRecords.length === 0) {
          return c.json({ ok: false, error: "No records provided in body.records" }, 400);
        }

        const maxBatchSize = bulkConfig?.maxBatchSize ?? config.bulk.maxBatchSize;
        if (rawRecords.length > maxBatchSize) {
          return c.json({ ok: false, error: `Bulk batch size ${rawRecords.length} exceeds maximum allowed (${maxBatchSize})`, requestId }, 400);
        }

        const audit = buildAudit("POST", new URL(c.req.url).pathname, requestId);
        const bulkTransactional = bulkConfig?.transactional !== false;
        const useItemTx = resource.transactional !== false;
        const reqDb = c.get("db") ?? database;
        const tenantId = extractTenantIdFromAuth(config, auth);
        const scopeOption = getScopeOption(resource, auth);
        const userRoles = auth?.roles ?? (auth?.claims?.roles as string[] | undefined) ?? [];

        const processBulkItem = async (
          txDb: AstrakeDatabase,
          tx: AstrakeSqlTransaction | undefined,
          raw: unknown,
          postCommitQueue: Array<() => Promise<void> | void>,
          pendingEvents: Array<{ eventName: keyof AstrakeEventMap; payload: ResourceEventPayload }>
        ): Promise<{ success: boolean; id?: string; data?: Record<string, unknown>; error?: string }> => {
          const itemCallbacks: Array<() => Promise<void> | void> = [];
          const onCommit = (fn: () => Promise<void> | void) => {
            itemCallbacks.push(fn);
          };

          if (operation === "delete") {
            const targetId = typeof raw === "object" && raw !== null && "id" in raw
              ? String((raw as Record<string, unknown>).id ?? "")
              : String(raw ?? "");
            if (!targetId) {
              throw new AstrakeHttpError(400, "VALIDATION_ERROR", "Missing record id for bulk delete.");
            }
            const existing = await txDb.get(resource, targetId, { forUpdate: Boolean(tx) });
            if (!existing) {
              throw new AstrakeHttpError(404, "NOT_FOUND", `Not found: ${targetId}`);
            }
            if (scopeOption && existing[scopeOption.field] !== scopeOption.value) {
              throw new AstrakeHttpError(403, "FORBIDDEN", "Forbidden");
            }
            if (resource.permissions?.allowRecord) {
              const allowedRecord = await resource.permissions.allowRecord(auth as AstrakeAuthResult, existing);
              if (!allowedRecord) throw new AstrakeHttpError(403, "FORBIDDEN", "Forbidden");
            }
            const ctx: ResourceHookContext = {
              id: targetId,
              operation: "delete",
              input: {},
              existing,
              state: {},
              auth,
              resource,
              database: txDb,
              tx,
              services: hookServices,
              onCommit
            };
            await resource.hooks?.beforeDelete?.(ctx);
            const record = await txDb.delete(resource, targetId, audit);
            if (!record) {
              throw new AstrakeHttpError(404, "NOT_FOUND", `Not found: ${targetId}`);
            }
            await writeAudit(config, txDb, resource, "delete", auth, audit, record, {}, targetId);
            ctx.result = record;
            await resource.hooks?.afterDelete?.(record, ctx);

            const cleanRecord = stripSensitiveFields(record, resource);
            const eventPayload: ResourceEventPayload = {
              id: targetId,
              resource: resource.resource,
              action: "deleted",
              record: cleanRecord,
              audit,
              tenantId,
              scope: scopeOption ? { [scopeOption.field]: scopeOption.value } : undefined
            };
            postCommitQueue.push(...itemCallbacks);
            pendingEvents.push(
              { eventName: "resource:delete:after", payload: eventPayload },
              { eventName: `resource:${resource.resource}:afterDelete`, payload: eventPayload }
            );
            return { success: true, id: targetId, data: filterFieldsByRole(cleanRecord, resource, userRoles) };
          }

          const isUpdate = operation === "update";
          const parsedRaw = parseBody(raw);
          let existingSnapshot: Record<string, unknown> = {};
          let targetId: string | undefined;

          if (isUpdate) {
            targetId = String(parsedRaw.id ?? "");
            if (!targetId) {
              throw new AstrakeHttpError(400, "VALIDATION_ERROR", "Missing record id for bulk update.");
            }
            const existing = await txDb.get(resource, targetId, { forUpdate: Boolean(tx) });
            if (!existing) {
              throw new AstrakeHttpError(404, "NOT_FOUND", `Not found: ${targetId}`);
            }
            if (scopeOption && existing[scopeOption.field] !== scopeOption.value) {
              throw new AstrakeHttpError(403, "FORBIDDEN", "Forbidden");
            }
            if (resource.permissions?.allowRecord) {
              const allowedRecord = await resource.permissions.allowRecord(auth as AstrakeAuthResult, existing);
              if (!allowedRecord) throw new AstrakeHttpError(403, "FORBIDDEN", "Forbidden");
            }
            existingSnapshot = existing;
          }

          const payload = validatePayload(resource, parsedRaw, isUpdate ? "update" : "create");
          if (scopeOption) {
            if (payload[scopeOption.field] !== undefined && payload[scopeOption.field] !== scopeOption.value) {
              throw new AstrakeHttpError(403, "FORBIDDEN", "Forbidden");
            }
            if (!isUpdate) {
              payload[scopeOption.field] = scopeOption.value;
            }
          }

          const ctx: ResourceHookContext = {
            ...(targetId ? { id: targetId } : {}),
            operation: isUpdate ? "update" : "create",
            input: payload,
            ...(isUpdate ? { existing: existingSnapshot } : {}),
            state: {},
            auth,
            resource,
            database: txDb,
            tx,
            services: hookServices,
            onCommit
          };

          const hookOut = isUpdate
            ? (resource.hooks?.beforeUpdate ? await resource.hooks.beforeUpdate(ctx) : undefined)
            : (resource.hooks?.beforeCreate ? await resource.hooks.beforeCreate(ctx) : undefined);
          const input = hookOut ?? ctx.input;

          if (isUpdate) {
            const record = await txDb.update(resource, targetId!, input, audit);
            if (!record) {
              throw new AstrakeHttpError(404, "NOT_FOUND", `Not found: ${targetId}`);
            }
            const auditNew = mergeRedactedInput(record, input, resource);
            await writeAudit(config, txDb, resource, "update", auth, audit, existingSnapshot, auditNew, targetId!);
            ctx.result = record;
            await resource.hooks?.afterUpdate?.(record, ctx);

            const cleanRecord = stripSensitiveFields(record, resource);
            const eventPayload: ResourceEventPayload = {
              id: targetId,
              resource: resource.resource,
              action: "updated",
              record: cleanRecord,
              audit,
              tenantId,
              scope: scopeOption ? { [scopeOption.field]: scopeOption.value } : undefined
            };
            postCommitQueue.push(...itemCallbacks);
            pendingEvents.push(
              { eventName: "resource:update:after", payload: eventPayload },
              { eventName: `resource:${resource.resource}:afterUpdate`, payload: eventPayload }
            );
            return { success: true, id: targetId, data: filterFieldsByRole(cleanRecord, resource, userRoles) };
          } else {
            const record = await txDb.create(resource, input, audit);
            const recordId = String(record.id ?? "");
            const auditNew = mergeRedactedInput(record, input, resource);
            await writeAudit(config, txDb, resource, "create", auth, audit, {}, auditNew, recordId);
            ctx.result = record;
            await resource.hooks?.afterCreate?.(record, ctx);

            const cleanRecord = stripSensitiveFields(record, resource);
            const eventPayload: ResourceEventPayload = {
              id: recordId,
              resource: resource.resource,
              action: "created",
              record: cleanRecord,
              audit,
              tenantId,
              scope: scopeOption ? { [scopeOption.field]: scopeOption.value } : undefined
            };
            postCommitQueue.push(...itemCallbacks);
            pendingEvents.push(
              { eventName: "resource:create:after", payload: eventPayload },
              { eventName: `resource:${resource.resource}:afterCreate`, payload: eventPayload }
            );
            return { success: true, id: recordId, data: filterFieldsByRole(cleanRecord, resource, userRoles) };
          }
        };

        if (bulkTransactional) {
          const postCommitQueue: Array<() => Promise<void> | void> = [];
          const pendingEvents: Array<{ eventName: keyof AstrakeEventMap; payload: ResourceEventPayload }> = [];
          let results: Array<{ success: boolean; id?: string; data?: Record<string, unknown>; error?: string }>;
          try {
            results = await runInOptionalTx(reqDb, useItemTx, async (txDb, tx) => {
              const out: Array<{ success: boolean; id?: string; data?: Record<string, unknown>; error?: string }> = [];
              for (const raw of rawRecords) {
                out.push(await processBulkItem(txDb, tx, raw, postCommitQueue, pendingEvents));
              }
              return out;
            });
          } catch (err) {
            return formatRouteError(err, c, config, logger, "bulk");
          }

          await flushPostCommit(postCommitQueue, logger, requestId);
          for (const ev of pendingEvents) {
            events.emit(ev.eventName, ev.payload);
          }
          for (const ev of pendingEvents) {
            if (
              ev.eventName === "resource:create:after" ||
              ev.eventName === "resource:update:after" ||
              ev.eventName === "resource:delete:after"
            ) {
              realtime.publish(ev.payload, resource);
            }
          }
          return c.json({ ok: true, results });
        }

        const results: Array<{ success: boolean; id?: string; data?: Record<string, unknown>; error?: string }> = [];
        for (const raw of rawRecords) {
          const postCommitQueue: Array<() => Promise<void> | void> = [];
          const pendingEvents: Array<{ eventName: keyof AstrakeEventMap; payload: ResourceEventPayload }> = [];
          try {
            const itemResult = await runInOptionalTx(reqDb, useItemTx, (txDb, tx) =>
              processBulkItem(txDb, tx, raw, postCommitQueue, pendingEvents)
            );
            await flushPostCommit(postCommitQueue, logger, requestId);
            for (const ev of pendingEvents) {
              events.emit(ev.eventName, ev.payload);
            }
            for (const ev of pendingEvents) {
              if (
                ev.eventName === "resource:create:after" ||
                ev.eventName === "resource:update:after" ||
                ev.eventName === "resource:delete:after"
              ) {
                realtime.publish(ev.payload, resource);
              }
            }
            results.push(itemResult);
          } catch (err) {
            const httpErr = extractHttpError(err);
            if (httpErr && httpErr.status === 403) {
              return errorResponse(httpErr.message, 403, requestId);
            }
            const errMsg = httpErr
              ? httpErr.message
              : (config.mode === "production" ? "Operation failed" : String(err));
            results.push({ success: false, error: errMsg });
          }
        }
        return c.json({ ok: true, results });
      });
    }

    app.post(resourceBase, async (c) => {
      if (resource.readOnly) return c.json({ ok: false, error: "Method Not Allowed" }, 405);
      const auth = await authorize(config, resource, c, undefined, database).catch((err) => {
        logger.event("auth", String(err));
        return errorResponse(String(err), 401, c.get("requestId"));
      });
      if (auth instanceof Response) {
        return auth;
      }
      const denied = await checkPermission(resource, "POST", auth).catch((err) =>
        handlePermissionError(err, c, config, logger)
      );
      if (denied) return denied;
      const requestId = c.get("requestId");
      const reqDb = c.get("db") ?? database;
      let payload: Record<string, unknown>;
      try {
        payload = await parseRequestPayload(c, resource, config, "create");
      } catch (err) {
        return formatRouteError(err, c, config, logger, "validate:create");
      }

      const scopeOption = getScopeOption(resource, auth);
      if (scopeOption) {
        if (payload[scopeOption.field] !== undefined && payload[scopeOption.field] !== scopeOption.value) {
          return errorResponse("Forbidden", 403, requestId);
        }
        payload[scopeOption.field] = scopeOption.value;
      }

      const audit = buildAudit("POST", new URL(c.req.url).pathname, requestId);
      const tenantId = extractTenantIdFromAuth(config, auth);
      const postCommitCallbacks: Array<() => Promise<void> | void> = [];
      let record: Record<string, unknown>;
      try {
        record = await runInOptionalTx(reqDb, resource.transactional !== false, async (txDb, tx) => {
          const ctx: ResourceHookContext = {
            operation: "create",
            input: payload,
            state: {},
            auth,
            resource,
            database: txDb,
            tx,
            services: hookServices,
            onCommit: (fn) => postCommitCallbacks.push(fn)
          };
          const hookOut = resource.hooks?.beforeCreate ? await resource.hooks.beforeCreate(ctx) : undefined;
          const input = hookOut ?? ctx.input;
          const beforePayload: ResourceEventPayload = {
            resource: resource.resource,
            action: "created",
            record: stripSensitiveFields(input, resource),
            audit,
            tenantId
          };
          events.emit("resource:create:before", beforePayload);
          const created = await txDb.create(resource, input, audit);
          const auditNew = mergeRedactedInput(created, input, resource);
          await writeAudit(config, txDb, resource, "create", auth, audit, {}, auditNew, created.id as string);
          ctx.result = created;
          await resource.hooks?.afterCreate?.(created, ctx);
          return created;
        });
      } catch (err) {
        return formatRouteError(err, c, config, logger, "db:create");
      }

      await flushPostCommit(postCommitCallbacks, logger, requestId);
      const cleanRecord = stripSensitiveFields(record, resource);
      const eventPayload: ResourceEventPayload = {
        id: String(cleanRecord.id ?? ""),
        resource: resource.resource,
        action: "created",
        record: cleanRecord,
        audit,
        tenantId,
        scope: scopeOption ? { [scopeOption.field]: scopeOption.value } : undefined
      };
      events.emit("resource:create:after", eventPayload);
      events.emit(`resource:${resource.resource}:afterCreate`, eventPayload);
      realtime.publish(eventPayload, resource);
      const userRoles = auth?.roles ?? (auth?.claims?.roles as string[] | undefined) ?? [];
      return c.json({ ok: true, data: filterFieldsByRole(cleanRecord, resource, userRoles) }, 201);
    });

    const updateHandler = async (c: Context<{ Variables: AppVariables }>) => {
      if (resource.readOnly || resource.immutable) return c.json({ ok: false, error: "Method Not Allowed" }, 405);
      const method = c.req.method as "PUT" | "PATCH";
      const auth = await authorize(config, resource, c, undefined, database).catch((err) => {
        logger.event("auth", String(err));
        return errorResponse(String(err), 401, c.get("requestId"));
      });
      if (auth instanceof Response) {
        return auth;
      }
      const denied = await checkPermission(resource, method, auth, c.req.param("id")).catch((err) =>
        handlePermissionError(err, c, config, logger)
      );
      if (denied) return denied;
      const id = c.req.param("id") as string;
      const requestId = c.get("requestId");
      const reqDb = c.get("db") ?? database;
      const scopeOption = getScopeOption(resource, auth);

      let payload: Record<string, unknown>;
      try {
        payload = await parseRequestPayload(c, resource, config, "update");
      } catch (err) {
        return formatRouteError(err, c, config, logger, "validate:update");
      }

      if (scopeOption && payload[scopeOption.field] !== undefined && payload[scopeOption.field] !== scopeOption.value) {
        return errorResponse("Forbidden", 403, requestId);
      }

      const audit = buildAudit(method, new URL(c.req.url).pathname, requestId);
      const tenantId = extractTenantIdFromAuth(config, auth);
      const postCommitCallbacks: Array<() => Promise<void> | void> = [];
      let record: Record<string, unknown>;
      try {
        record = await runInOptionalTx(reqDb, resource.transactional !== false, async (txDb, tx) => {
          const existingSnapshot = await txDb.get(resource, id, { forUpdate: Boolean(tx) });
          if (!existingSnapshot) {
            throw new AstrakeHttpError(404, "NOT_FOUND", "Not found");
          }
          if (scopeOption && existingSnapshot[scopeOption.field] !== scopeOption.value) {
            throw new AstrakeHttpError(403, "FORBIDDEN", "Forbidden");
          }
          if (resource.permissions?.allowRecord) {
            const allowedRecord = await resource.permissions.allowRecord(auth as AstrakeAuthResult, existingSnapshot);
            if (!allowedRecord) {
              throw new AstrakeHttpError(403, "FORBIDDEN", "Forbidden");
            }
          }

          const ctx: ResourceHookContext = {
            id,
            operation: "update",
            input: payload,
            existing: existingSnapshot,
            state: {},
            auth,
            resource,
            database: txDb,
            tx,
            services: hookServices,
            onCommit: (fn) => postCommitCallbacks.push(fn)
          };
          const hookOut = resource.hooks?.beforeUpdate ? await resource.hooks.beforeUpdate(ctx) : undefined;
          const input = hookOut ?? ctx.input;
          events.emit("resource:update:before", {
            resource: resource.resource,
            action: "updated",
            record: stripSensitiveFields(input, resource),
            audit,
            tenantId
          });
          const updated = await txDb.update(resource, id, input, audit);
          if (!updated) {
            throw new AstrakeHttpError(404, "NOT_FOUND", "Not found");
          }
          const auditNew = mergeRedactedInput(updated, input, resource);
          await writeAudit(config, txDb, resource, "update", auth, audit, existingSnapshot, auditNew, id);
          ctx.result = updated;
          await resource.hooks?.afterUpdate?.(updated, ctx);
          return updated;
        });
      } catch (err) {
        return formatRouteError(err, c, config, logger, "db:update");
      }

      await flushPostCommit(postCommitCallbacks, logger, requestId);
      const cleanRecord = stripSensitiveFields(record, resource);
      const eventPayload: ResourceEventPayload = {
        id,
        resource: resource.resource,
        action: "updated",
        record: cleanRecord,
        audit,
        tenantId,
        scope: scopeOption ? { [scopeOption.field]: scopeOption.value } : undefined
      };
      events.emit("resource:update:after", eventPayload);
      events.emit(`resource:${resource.resource}:afterUpdate`, eventPayload);
      realtime.publish(eventPayload, resource);
      const userRoles = auth?.roles ?? (auth?.claims?.roles as string[] | undefined) ?? [];
      return c.json({ ok: true, data: filterFieldsByRole(cleanRecord, resource, userRoles) });
    };

    const updateMethod = resource.updateMethod ?? "both";
    if (updateMethod === "put" || updateMethod === "both") {
      app.put(`${resourceBase}/:id`, updateHandler);
    }
    if (updateMethod === "patch" || updateMethod === "both") {
      app.patch(`${resourceBase}/:id`, updateHandler);
    }

    app.delete(`${resourceBase}/:id`, async (c) => {
      if (resource.readOnly || resource.immutable) return c.json({ ok: false, error: "Method Not Allowed" }, 405);
      const auth = await authorize(config, resource, c, undefined, database).catch((err) => {
        logger.event("auth", String(err));
        return errorResponse(String(err), 401, c.get("requestId"));
      });
      if (auth instanceof Response) {
        return auth;
      }
      const id = c.req.param("id");
      const denied = await checkPermission(resource, "DELETE", auth, id).catch((err) =>
        handlePermissionError(err, c, config, logger)
      );
      if (denied) return denied;
      const requestId = c.get("requestId");
      const reqDb = c.get("db") ?? database;
      const scopeOption = getScopeOption(resource, auth);
      const audit = buildAudit("DELETE", new URL(c.req.url).pathname, requestId);
      const tenantId = extractTenantIdFromAuth(config, auth);
      const postCommitCallbacks: Array<() => Promise<void> | void> = [];
      let record: Record<string, unknown>;
      try {
        record = await runInOptionalTx(reqDb, resource.transactional !== false, async (txDb, tx) => {
          const existing = await txDb.get(resource, id, { forUpdate: Boolean(tx) });
          if (!existing) {
            throw new AstrakeHttpError(404, "NOT_FOUND", "Not found");
          }
          if (scopeOption && existing[scopeOption.field] !== scopeOption.value) {
            throw new AstrakeHttpError(403, "FORBIDDEN", "Forbidden");
          }
          if (resource.permissions?.allowRecord) {
            const allowedRecord = await resource.permissions.allowRecord(auth as AstrakeAuthResult, existing);
            if (!allowedRecord) {
              throw new AstrakeHttpError(403, "FORBIDDEN", "Forbidden");
            }
          }
          const ctx: ResourceHookContext = {
            id,
            operation: "delete",
            input: {},
            existing,
            state: {},
            auth,
            resource,
            database: txDb,
            tx,
            services: hookServices,
            onCommit: (fn) => postCommitCallbacks.push(fn)
          };
          await resource.hooks?.beforeDelete?.(ctx);
          events.emit("resource:delete:before", { resource: resource.resource, action: "deleted", audit, tenantId });
          const deleted = await txDb.delete(resource, id, audit);
          if (!deleted) {
            throw new AstrakeHttpError(404, "NOT_FOUND", "Not found");
          }
          await writeAudit(config, txDb, resource, "delete", auth, audit, deleted, {}, deleted.id as string);
          ctx.result = deleted;
          await resource.hooks?.afterDelete?.(deleted, ctx);
          return deleted;
        });
      } catch (err) {
        return formatRouteError(err, c, config, logger, "db:delete");
      }

      await flushPostCommit(postCommitCallbacks, logger, requestId);
      const cleanRecord = stripSensitiveFields(record, resource);
      const eventPayload: ResourceEventPayload = {
        id,
        resource: resource.resource,
        action: "deleted",
        record: cleanRecord,
        audit,
        tenantId,
        scope: scopeOption ? { [scopeOption.field]: scopeOption.value } : undefined
      };
      events.emit("resource:delete:after", eventPayload);
      events.emit(`resource:${resource.resource}:afterDelete`, eventPayload);
      realtime.publish(eventPayload, resource);
      const userRoles = auth?.roles ?? (auth?.claims?.roles as string[] | undefined) ?? [];
      return c.json({ ok: true, data: filterFieldsByRole(cleanRecord, resource, userRoles) });
    });

    if (config.realtime.enabled) {
      app.get(`${resourceBase}/${config.realtime.sseSuffix}`, async (c) => {
        const ticket = c.req.query("ticket");
        let authResult: AstrakeAuthResult | Response | undefined;
        if (ticket) {
          const consumed = realtime.consumeTicket(ticket);
          if (!consumed) {
            return errorResponse("Invalid or expired realtime ticket.", 401, c.get("requestId"));
          }
          authResult = consumed;
        } else {
          const queryToken = c.req.query("token");
          const cookieToken = !c.req.header("authorization")
            ? extractCookieToken(c, config.realtime.cookieName)
            : undefined;
          let tokenOverride = cookieToken;
          if (!tokenOverride && queryToken) {
            if (config.realtime.allowQueryToken === false) {
              return errorResponse("Query token authentication is disabled for SSE.", 401, c.get("requestId"));
            }
            logger.event("realtime", "DEPRECATION: ?token= on SSE is deprecated; use POST /__astrake/realtime/ticket");
            tokenOverride = queryToken;
          }
          authResult = await authorize(config, resource, c, tokenOverride, database).catch((err) => {
            logger.event("auth", String(err));
            return errorResponse(String(err), 401, c.get("requestId"));
          });
          if (authResult instanceof Response) {
            return authResult;
          }
        }
        const denied = await checkPermission(resource, "GET_LIST", authResult).catch((err) =>
          handlePermissionError(err, c, config, logger)
        );
        if (denied) return denied;

        const tenantId = extractTenantIdFromAuth(config, authResult);
        const scopeOption = getScopeOption(resource, authResult);
        const userRoles = authResult?.roles ?? (authResult?.claims?.roles as string[] | undefined) ?? [];
        const authOpts: SseAuthOptions = {
          mode: "none",
          tenantId,
          scope: scopeOption,
          roles: userRoles,
          resource
        };
        return realtime.createSseResponse(resource.resource, c as unknown as Context, authOpts);
      });

      app.get(
        `${resourceBase}/${config.realtime.websocketSuffix}`,
        async (c, next) => {
          let tokenOverride: string | undefined;
          const protocols = c.req.header("sec-websocket-protocol");
          if (protocols) {
            tokenOverride = protocols.split(",")[0]?.trim();
          }

          const auth = await authorize(config, resource, c, tokenOverride, database).catch((err) => {
            logger.event("auth", String(err));
            return errorResponse(String(err), 401, c.get("requestId"));
          });
          if (auth instanceof Response) {
            return auth;
          }
          const denied = await checkPermission(resource, "GET_LIST", auth).catch((err) =>
            handlePermissionError(err, c, config, logger)
          );
          if (denied) return denied;

          const tenantId = extractTenantIdFromAuth(config, auth);
          const scopeOption = getScopeOption(resource, auth);
          const userRoles = auth?.roles ?? (auth?.claims?.roles as string[] | undefined) ?? [];

          const handler = upgradeWebSocket((c) => ({
            onOpen: (_event, ws) => {
              realtime.attachSocket(resource.resource, ws, {
                tenantId,
                scope: scopeOption,
                roles: userRoles,
                resourceDef: resource
              });
              ws.send(JSON.stringify({ type: "ready", resource: resource.resource, tenantId }));
            },
            onMessage: async (event) => {
              if (!config.realtime.allowClientPublish) {
                return;
              }
              const postDenied = await checkPermission(resource, "POST", auth).catch(() => new Response(null, { status: 403 }));
              if (postDenied) {
                return;
              }
              const text = typeof event.data === "string" ? event.data : "";
              let message: unknown = text;
              try {
                message = JSON.parse(text);
              } catch {}
              const payload: ResourceEventPayload = {
                resource: resource.resource,
                action: "message",
                message,
                tenantId,
                scope: scopeOption ? { [scopeOption.field]: scopeOption.value } : undefined,
                audit: buildAudit("WS", new URL(c.req.url).pathname, c.get("requestId"))
              };
              events.emit("realtime:message", payload);
              realtime.publish(payload, resource);
            },
            onClose: (_event, ws) => {
              realtime.detachSocket(resource.resource, ws);
            }
          }))(c, next);

          return handler;
        }
      );
    }

    app.get(`${resourceBase}/:id`, async (c) => {
      const auth = await authorize(config, resource, c, undefined, database).catch((err) => {
        logger.event("auth", String(err));
        return errorResponse(String(err), 401, c.get("requestId"));
      });
      if (auth instanceof Response) {
        return auth;
      }
      const denied = await checkPermission(resource, "GET_ONE", auth, c.req.param("id")).catch((err) =>
        handlePermissionError(err, c, config, logger)
      );
      if (denied) return denied;
      const reqDb = c.get("db") ?? database;
      let record = await reqDb.get(resource, c.req.param("id"));
      if (!record) {
        return c.json({ ok: false, error: "Not found" }, 404);
      }
      const scopeOption = getScopeOption(resource, auth);
      if (scopeOption && record[scopeOption.field] !== scopeOption.value) {
        return errorResponse("Forbidden", 403, c.get("requestId"));
      }
      if (resource.permissions?.allowRecord) {
        const allowedRecord = await resource.permissions.allowRecord(auth as AstrakeAuthResult, record);
        if (!allowedRecord) {
          return errorResponse("Forbidden", 403, c.get("requestId"));
        }
      }
      const includeParam = c.req.query("include");
      const includes = includeParam ? includeParam.split(",").map((s) => s.trim()).filter(Boolean) : [];
      const userRoles = auth?.roles ?? (auth?.claims?.roles as string[] | undefined) ?? [];
      if (resource.computed) record = await resolveComputed(record, resource, auth, reqDb);
      if (includes.length > 0) record = await resolveIncludes(record, resource, includes, resources, reqDb, auth, userRoles);
      return c.json({ ok: true, data: filterFieldsByRole(record, resource, userRoles) });
    });
  }

  const schemaCheckMode = config.database.schemaCheck ?? "off";
  if (schemaCheckMode !== "off" && resources.length > 0) {
    const diff = await database.diffResources(resources);
    if (diff.hasDrift) {
      const summary = diff.entries
        .filter((e) => e.missingTable || e.missingColumns.length > 0 || e.extraColumns.length > 0 || e.typeMismatches.length > 0)
        .map((e) => `${e.table}: missing=[${e.missingColumns.join(",")}] extra=[${e.extraColumns.join(",")}] mismatches=${e.typeMismatches.length}`)
        .join("; ");
      if (schemaCheckMode === "strict") {
        await database.close().catch(() => {});
        throw new Error(`[astrake] Schema drift detected: ${summary}`);
      }
      logger.error("schema:diff", `Schema drift detected: ${summary}`);
    }
  }

  if (config.realtime.enabled) {
    app.post("/__astrake/realtime/ticket", async (c) => {
      const cookieToken = !c.req.header("authorization")
        ? extractCookieToken(c, config.realtime.cookieName)
        : undefined;
      const authResult = await authorize(
        config,
        { kind: "resource", resource: "_realtime_ticket", fields: {} },
        c,
        cookieToken,
        database
      ).catch((err) => {
        logger.event("auth", String(err));
        return errorResponse(String(err), 401, c.get("requestId"));
      });
      if (authResult instanceof Response) return authResult;
      const effectiveAuth: AstrakeAuthResult = authResult ?? {
        subject: "anonymous",
        strategy: "custom",
        token: ""
      };
      const issued = realtime.issueTicket(effectiveAuth, config.realtime.ticketTtlMs);
      return c.json({ ok: true, data: issued, requestId: c.get("requestId") });
    });
  }

  const openapi = buildOpenApiDocument(config, resources);
  if (config.docs.enabled) {
    app.get(config.docs.openApiPath, (c) => c.json(openapi));
    app.get(config.docs.path, (c) => c.html(renderDocsUi(config)));
  }

  if (config.upload) {
    const uploadCfg = config.upload;
    const uploadDir = uploadCfg.dir;
    const serveAt = uploadCfg.serveAt;
    app.get(`${serveAt}/:filename`, async (c) => {
      const filename = c.req.param("filename");
      const isPublicFile =
        uploadCfg.auth === "public" ||
        filename.startsWith("pub_") ||
        Boolean(uploadCfg.publicPrefixes?.some((prefix) => filename.startsWith(prefix)));
      if (!isPublicFile) {
        const cookieToken = !c.req.header("authorization")
          ? extractCookieToken(c, config.realtime.cookieName)
          : undefined;
        const auth = await authorize(
          config,
          { kind: "resource", resource: "_upload", fields: {} },
          c,
          cookieToken,
          database
        ).catch((err) => {
          logger.event("auth", String(err));
          return errorResponse(String(err), 401, c.get("requestId"));
        });
        if (auth instanceof Response) return auth;
      }
      return serveUploadedFile(filename, uploadDir, { inlineMimeTypes: uploadCfg.inlineMimeTypes });
    });
  }

  const healthHandler = async (c: Context) => {
    const probeStart = performance.now();
    let dbStatus: "connected" | "disconnected" = "connected";
    try {
      await database.sql.unsafe("SELECT 1");
    } catch {
      dbStatus = "disconnected";
    }
    const latencyMs = Number((performance.now() - probeStart).toFixed(2));
    const healthy = dbStatus === "connected";
    return c.json(
      {
        ok: healthy,
        status: healthy ? "healthy" : "degraded",
        name: config.name,
        version: config.api.version,
        resources: resources.length,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        database: {
          status: dbStatus,
          client: config.database.client,
          latencyMs
        }
      },
      healthy ? 200 : 503
    );
  };
  app.get("/health", healthHandler);
  app.get("/__astrake/health", healthHandler);

  app.get("/__astrake/metrics", (c) => {
    const uptimeSeconds = Math.floor((Date.now() - startedAt) / 1000);
    const avgLatencyMs = requestsTotal > 0 ? Number((latencySumMs / requestsTotal).toFixed(2)) : 0;
    const accept = c.req.header("accept") ?? "";
    const format = c.req.query("format");

    if (format === "prometheus" || accept.includes("text/plain")) {
      const lines = [
        "# HELP astrake_requests_total Total number of HTTP requests processed.",
        "# TYPE astrake_requests_total counter",
        `astrake_requests_total ${requestsTotal}`,
        "# HELP astrake_errors_total Total number of HTTP 5xx errors.",
        "# TYPE astrake_errors_total counter",
        `astrake_errors_total ${errorsTotal}`,
        "# HELP astrake_request_duration_ms_sum Cumulative request duration in milliseconds.",
        "# TYPE astrake_request_duration_ms_sum counter",
        `astrake_request_duration_ms_sum ${latencySumMs}`,
        "# HELP astrake_uptime_seconds Process uptime in seconds.",
        "# TYPE astrake_uptime_seconds gauge",
        `astrake_uptime_seconds ${uptimeSeconds}`
      ];
      for (const [code, count] of Object.entries(statusCounts)) {
        lines.push(`astrake_http_responses_total{status="${code}"} ${count}`);
      }
      return new Response(lines.join("\n") + "\n", {
        status: 200,
        headers: { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" }
      });
    }

    return c.json({
      ok: true,
      name: config.name,
      uptimeSeconds,
      requestsTotal,
      errorsTotal,
      avgLatencyMs,
      statusCounts
    });
  });

  logger.banner(config, resources);
  events.emit("lifecycle:ready", { resources: resources.map((resource) => resource.resource) });

  const schedulerHandle = config.schedule && config.schedule.length > 0
    ? startScheduler(
        config.schedule,
        { database, logger, email: emailService, ai: aiService, events, realtime, config },
        { timezone: config.scheduleOptions?.timezone }
      )
    : undefined;

  const shutdownHooks: Array<() => Promise<void> | void> = [];

  const instance: AstrakeInstance = {
    get apiPrefix() {
      return apiPrefix(config);
    },
    mountModule(modulePath, router, options) {
      const normalizedSub = normalizeResourcePath(modulePath);
      const moduleBase = normalizedSub
        ? `${apiPrefix(config)}/${normalizedSub}`.replace(/\/+/g, "/")
        : apiPrefix(config);

      const attachOnce = (mw: import("hono").MiddlewareHandler) => {
        const seen = new WeakSet<Request>();
        const guarded: import("hono").MiddlewareHandler = async (c, next) => {
          if (seen.has(c.req.raw)) {
            await next();
            return;
          }
          seen.add(c.req.raw);
          return mw(c, next);
        };
        app.use(moduleBase, guarded);
        app.use(`${moduleBase}/*`, guarded);
      };

      if (options?.protected || options?.roles) {
        attachOnce(async (c, next) => {
          const auth = await authorize(config, { kind: "resource", resource: "_module", fields: {} }, c as unknown as Context<{ Variables: AppVariables }>, undefined, database).catch((err) => {
            logger.event("auth", String(err));
            return errorResponse(String(err), 401, c.get("requestId"));
          });
          if (auth instanceof Response) return auth;

          if (options.roles && options.roles.length > 0) {
            const userRoles = auth?.roles ?? (auth?.claims?.roles as string[] | undefined) ?? [];
            if (!userRoles.includes("super-admin") && !options.roles.some((r) => userRoles.includes(r))) {
              return errorResponse("Forbidden", 403, c.get("requestId"));
            }
          }
          await next();
        });
      }

      const rlDisabled =
        options?.rateLimit === false ||
        (typeof options?.rateLimit === "object" && options.rateLimit.disabled === true);
      const shouldRateLimit = !rlDisabled && (Boolean(options?.rateLimit) || config.rateLimit.enabled);

      if (shouldRateLimit) {
        const rlOpts = typeof options?.rateLimit === "object" ? options.rateLimit : {};
        const effectiveMax = rlOpts.max ?? config.rateLimit.max;
        const effectiveWindowMs = rlOpts.windowMs ?? config.rateLimit.windowMs;
        attachOnce(rateLimit({
          limit: effectiveMax,
          windowMs: effectiveWindowMs,
          keyFn: rlOpts.keyFn,
          trustProxy: config.server.trustProxy,
          store: getRateLimitStore(),
        }));
      }

      if (options?.audit) {
        const hashChain = Boolean(
          config.auditHashChain ||
          config.database.auditHashChain ||
          (typeof options.audit === "object" && options.audit.hashChain)
        );
        attachOnce(async (c, next) => {
          await next();
          if (c.req.method !== "GET" && c.res.status < 400) {
            const auth = c.get("user") as { subject?: string; tenantId?: string } | undefined;
            let action = "update";
            if (c.req.method === "POST") action = "create";
            else if (c.req.method === "DELETE") action = "delete";
            await database.writeAuditLog(
              {
                resource: normalizedSub || "_module",
                action,
                record_id: new URL(c.req.url).pathname,
                actor_subject: auth?.subject ?? "anonymous",
                actor_strategy: "procedural",
                old_value: "{}",
                new_value: "{}",
                request_id: c.get("requestId"),
                request_path: new URL(c.req.url).pathname,
                timestamp: new Date().toISOString(),
                ...(auth?.tenantId ? { tenant_id: auth.tenantId } : {})
              },
              { hashChain }
            ).catch(err => logger.error("audit", err, c.get("requestId")));
          }
        });
      }

      const defaultTags = options?.openApiTags ?? [normalizedSub || "module"];
      const openApiRouter = router as unknown as {
        getOpenAPI31Document?: (docConfig: { openapi: string; info: { title: string; version: string } }) => {
          paths?: Record<string, Record<string, unknown>>;
          components?: Record<string, unknown>;
        };
        routes?: Array<{ method: string; path: string }>;
      };

      if (typeof openApiRouter.getOpenAPI31Document === "function") {
        try {
          const subDoc = openApiRouter.getOpenAPI31Document({
            openapi: "3.1.0",
            info: { title: config.name, version: config.api.version }
          });
          if (subDoc.paths) {
            for (const [subPath, pathItem] of Object.entries(subDoc.paths)) {
              const fullPath = `${moduleBase}/${subPath.replace(/^\/+/, "")}`.replace(/\/+$/, "") || "/";
              const existing = openapi.paths[fullPath] ?? {};
              const enriched: Record<string, unknown> = {};
              for (const [methodKey, opVal] of Object.entries(pathItem)) {
                if (opVal && typeof opVal === "object") {
                  const opObj = opVal as Record<string, unknown>;
                  enriched[methodKey] = {
                    tags: opObj.tags ?? defaultTags,
                    ...(options?.protected ? { security: [{ bearerAuth: [] }] } : {}),
                    ...opObj
                  };
                }
              }
              openapi.paths[fullPath] = { ...existing, ...enriched };
            }
          }
          if (subDoc.components) {
            openapi.components = {
              ...(openapi.components ?? {}),
              ...subDoc.components
            };
          }
        } catch {
          // Fallback to route table introspection below
        }
      }

      if (Array.isArray(openApiRouter.routes)) {
        for (const r of openApiRouter.routes) {
          const methodUpper = r.method.toUpperCase();
          if (methodUpper === "ALL" || r.path.endsWith("/*")) continue;
          const methodLower = methodUpper.toLowerCase();
          const cleanSub = r.path === "/" ? "" : r.path.replace(/^\/+/, "");
          const rawFullPath = cleanSub ? `${moduleBase}/${cleanSub}` : moduleBase;
          const openApiPath = rawFullPath.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
          const existingPathItem = openapi.paths[openApiPath] ?? {};
          if (!existingPathItem[methodLower]) {
            existingPathItem[methodLower] = {
              summary: `${methodUpper} ${openApiPath}`,
              tags: defaultTags,
              ...(options?.protected ? { security: [{ bearerAuth: [] }] } : {})
            };
            openapi.paths[openApiPath] = existingPathItem;
          }
        }
      }

      if (options?.openApi?.paths) {
        for (const [customPath, pathItem] of Object.entries(options.openApi.paths)) {
          const fullCustomPath = customPath.startsWith(apiPrefix(config))
            ? customPath
            : `${moduleBase}/${customPath.replace(/^\/+/, "")}`.replace(/\/+$/, "");
          openapi.paths[fullCustomPath] = {
            ...(openapi.paths[fullCustomPath] ?? {}),
            ...pathItem
          };
        }
      }
      if (options?.openApi?.tags) {
        openapi.tags = [...(openapi.tags ?? []), ...options.openApi.tags];
      }

      app.route(moduleBase, router);
      return this;
    },
    shutdown: async () => {
      logger.event("shutdown", "Initiating graceful shutdown...");
      for (const hook of shutdownHooks) {
        try {
          await hook();
        } catch (err) {
          logger.error("shutdown:hook", err, "");
        }
      }
      await instance.close();
    },
    stop: async () => {
      await instance.shutdown();
    },
    onShutdown: (callback) => {
      shutdownHooks.push(callback);
    },
    app,
    fetch: (request, server) => {
      const ip = server?.requestIP?.(request)?.address;
      if (ip) registerRequestIp(request, ip);
      return app.fetch(request, { server } as never);
    },
    websocket,
    config,
    events,
    realtime,
    email: emailService,
    ai: aiService,
    docs: {
      openapi,
      path: config.docs.path,
      openApiPath: config.docs.openApiPath
    },
    database,
    scheduler: schedulerHandle,
    query: createQueryExecutor(),
    resources,
    async close() {
      await schedulerHandle?.stop();
      realtime.close();
      await database.close();
      logger.event("close", "astrake server closed");
      events.emit("lifecycle:close", { name: config.name });
    }
  };
  return instance;
}

export function logAudit(
  db: AstrakeDatabase,
  opts: AuditLogOpts,
  options?: { strict?: boolean; hashChain?: boolean }
): Promise<void> | void {
  const write = async () => {
    try {
      await db.writeAuditLog(
        {
          resource: opts.entityType,
          action: opts.action,
          record_id: opts.entityId,
          actor_subject: opts.userId,
          actor_strategy: opts.actorStrategy ?? "procedural",
          old_value: JSON.stringify(opts.before ?? opts.details ?? {}),
          new_value: JSON.stringify(opts.after ?? opts.details ?? {}),
          request_id: crypto.randomUUID(),
          request_path: opts.entityType,
          timestamp: new Date().toISOString(),
          ...(opts.tenantId ? { tenant_id: opts.tenantId } : {})
        },
        { hashChain: options?.hashChain ?? opts.hashChain ?? db.config.auditHashChain }
      );
    } catch (err) {
      if (options?.strict) throw err;
      console.error("[astrake:audit] failed:", (err as Error).message);
    }
  };

  if (options?.strict) {
    return write();
  } else {
    setTimeout(() => {
      write().catch(() => {});
    }, 0);
  }
}

export function createModuleContext(instance: AstrakeInstance): AstrakeModuleContext {
  return {
    db: instance.database,
    auth: instance.config.auth,
    ai: instance.ai,
    email: instance.email,
    events: instance.events,
    realtime: instance.realtime,
    logAudit: (opts, options) =>
      logAudit(instance.database, opts, {
        ...options,
        hashChain: options?.hashChain ?? opts.hashChain ?? instance.config.auditHashChain ?? instance.config.database.auditHashChain
      }),
  };
}
