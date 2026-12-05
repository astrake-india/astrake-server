import path from "node:path";
import { mkdir } from "node:fs/promises";
import type { Context } from "hono";
import { AstrakeHttpError } from "./errors";
import type { DefineResourceResult, ResolvedAstrakeConfig } from "./types";

const DEFAULT_SERVE_AT = "/__astrake/uploads";

export const DEFAULT_BLOCKED_EXTENSIONS = [
  ".html", ".htm", ".svg", ".js", ".mjs", ".cjs",
  ".exe", ".dll", ".sh", ".bat", ".cmd", ".ps1",
  ".php", ".jsp", ".asp", ".aspx"
] as const;

function matchesMimePattern(mimeType: string, pattern: string): boolean {
  const normalizedMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  const normalizedPattern = pattern.trim().toLowerCase();
  if (normalizedPattern.endsWith("/*")) {
    return normalizedMime.startsWith(normalizedPattern.slice(0, -1));
  }
  return normalizedMime === normalizedPattern;
}

/**
 * Parse a human-readable size string (e.g. "10MB") into bytes.
 */
function parseMaxSize(maxSize: string): number {
  const match = maxSize.match(/^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)$/i);
  if (!match) {
    throw new AstrakeHttpError(400, "INVALID_MAX_SIZE", `Invalid maxSize format "${maxSize}".`);
  }
  const value = parseFloat(match[1]!);
  const unit = match[2]!.toUpperCase();
  const multipliers: Record<string, number> = {
    B: 1,
    KB: 1024,
    MB: 1024 * 1024,
    GB: 1024 * 1024 * 1024
  };
  return value * (multipliers[unit] ?? 1);
}

/**
 * Returns true if the resource has any file or file[] fields.
 */
export function hasFileFields(resource: DefineResourceResult): boolean {
  return Object.values(resource.fields).some((f) => f.type === "file" || f.type === "file[]");
}

/**
 * Handle multipart/form-data upload for a resource request.
 */
export async function handleFileUpload(
  c: Context,
  resource: DefineResourceResult,
  config: ResolvedAstrakeConfig,
  parsedBody?: Record<string, unknown>
): Promise<Record<string, string | string[]>> {
  const uploadDir = config.upload?.dir ?? "./uploads";
  const serveAt = config.upload?.serveAt ?? DEFAULT_SERVE_AT;

  const body = parsedBody ?? (await c.req.parseBody({ all: true }));
  const fileMap: Record<string, string | string[]> = {};

  const blockedExts = new Set(
    (config.upload?.blockedExtensions ?? DEFAULT_BLOCKED_EXTENSIONS).map((e) => e.toLowerCase())
  );
  const globalAllowedExts = config.upload?.allowedExtensions?.map((e) => e.toLowerCase());
  const globalAllowedMimes = config.upload?.allowedMimeTypes;

  await mkdir(uploadDir, { recursive: true });

  for (const [fieldName, field] of Object.entries(resource.fields)) {
    if (field.type !== "file" && field.type !== "file[]") continue;

    const rawValue = body[fieldName];
    if (!rawValue) continue;

    const files = Array.isArray(rawValue) ? rawValue : [rawValue];
    const opts = field.fileOptions ?? {};
    const maxSizeLabel = opts.maxSize ?? config.upload?.defaultMaxSize ?? "10MB";
    const maxSizeBytes = parseMaxSize(maxSizeLabel);
    const maxCount = opts.maxCount ?? (field.type === "file[]" ? (config.upload?.defaultMaxCount ?? 20) : 1);
    const saved: string[] = [];

    for (const file of files.slice(0, maxCount)) {
      if (!(file instanceof File)) continue;

      const rawExt = path.extname(file.name).toLowerCase();
      const ext = rawExt.replace(/[^a-z0-9.]/g, "");

      const explicitlyAllowedByField = Boolean(
        opts.accept?.some((p) => p.startsWith(".") && p.toLowerCase() === ext)
      );
      const explicitlyAllowedGlobally = Boolean(globalAllowedExts?.includes(ext));

      if (ext && blockedExts.has(ext) && !explicitlyAllowedByField && !explicitlyAllowedGlobally) {
        throw new AstrakeHttpError(400, "DISALLOWED_FILE_TYPE", `File extension "${ext}" is blocked for field "${fieldName}"`);
      }

      if (globalAllowedExts && globalAllowedExts.length > 0 && (!ext || !globalAllowedExts.includes(ext))) {
        throw new AstrakeHttpError(400, "DISALLOWED_FILE_TYPE", `File extension "${ext || "(none)"}" is not allowed for field "${fieldName}"`);
      }

      if (globalAllowedMimes && globalAllowedMimes.length > 0) {
        const mimeAllowed = globalAllowedMimes.some((pattern) => matchesMimePattern(file.type, pattern));
        if (!mimeAllowed) {
          throw new AstrakeHttpError(400, "DISALLOWED_FILE_TYPE", `File MIME type "${file.type}" is not allowed for field "${fieldName}"`);
        }
      }

      if (opts.accept && opts.accept.length > 0) {
        const accepted = opts.accept.some((pattern) => {
          if (pattern.startsWith(".")) {
            return file.name.toLowerCase().endsWith(pattern.toLowerCase());
          }
          return matchesMimePattern(file.type, pattern);
        });
        if (!accepted) {
          throw new AstrakeHttpError(400, "DISALLOWED_FILE_TYPE", `File type "${file.type}" not accepted for field "${fieldName}"`);
        }
      }

      if (file.size > maxSizeBytes) {
        throw new AstrakeHttpError(413, "FILE_TOO_LARGE", `File "${file.name}" (${file.size} bytes) exceeds max size of "${maxSizeLabel}" for field "${fieldName}"`);
      }

      const prefix = opts.public ? "pub_" : "";
      const filename = `${prefix}${crypto.randomUUID()}${ext}`;
      const filePath = path.join(uploadDir, filename);

      await Bun.write(filePath, await file.arrayBuffer());
      saved.push(`${serveAt}/${filename}`);
    }

    if (saved.length > 0) {
      fileMap[fieldName] = field.type === "file[]" ? saved : saved[0]!;
    }
  }

  return fileMap;
}

/**
 * Serve a single uploaded file by filename from the upload directory with safe sandbox headers.
 */
export async function serveUploadedFile(
  filename: string,
  uploadDir: string,
  options?: { inlineMimeTypes?: string[] }
): Promise<Response> {
  const safeName = path.basename(filename).replace(/["\r\n]/g, "");
  if (!safeName || safeName === "." || safeName === "..") {
    return new Response(JSON.stringify({ ok: false, error: "File not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" }
    });
  }
  const filePath = path.join(uploadDir, safeName);
  const file = Bun.file(filePath);
  if (!(await file.exists())) {
    return new Response(JSON.stringify({ ok: false, error: "File not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" }
    });
  }
  const ext = path.extname(safeName).toLowerCase();
  const isBlockedInline = (DEFAULT_BLOCKED_EXTENSIONS as readonly string[]).includes(ext);
  const mime = file.type?.split(";")[0]?.trim().toLowerCase() ?? "";
  const allowInline = !isBlockedInline && Boolean(
    options?.inlineMimeTypes?.some((p) => matchesMimePattern(mime, p))
  );
  const disposition = allowInline ? `inline; filename="${safeName}"` : `attachment; filename="${safeName}"`;

  return new Response(file, {
    headers: {
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": disposition
    }
  });
}
