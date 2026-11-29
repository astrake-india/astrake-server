import path from "node:path";
import { mkdir } from "node:fs/promises";
import type { Context } from "hono";
import type { DefineResourceResult, ResolvedAstrakeConfig } from "./types";

const DEFAULT_SERVE_AT = "/__astrake/uploads";

/**
 * Parse a human-readable size string (e.g. "10MB") into bytes.
 */
function parseMaxSize(maxSize: string): number {
  const match = maxSize.match(/^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)$/i);
  if (!match) return Infinity;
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
  config: ResolvedAstrakeConfig
): Promise<Record<string, string | string[]>> {
  const uploadDir = config.upload?.dir ?? "./uploads";
  const serveAt = config.upload?.serveAt ?? DEFAULT_SERVE_AT;

  const body = await c.req.parseBody({ all: true });
  const fileMap: Record<string, string | string[]> = {};

  await mkdir(uploadDir, { recursive: true });

  for (const [fieldName, field] of Object.entries(resource.fields)) {
    if (field.type !== "file" && field.type !== "file[]") continue;

    const rawValue = body[fieldName];
    if (!rawValue) continue;

    const files = Array.isArray(rawValue) ? rawValue : [rawValue];
    const opts = field.fileOptions ?? {};
    const maxSizeBytes = opts.maxSize ? parseMaxSize(opts.maxSize) : Infinity;
    const maxCount = opts.maxCount ?? (field.type === "file[]" ? Infinity : 1);
    const saved: string[] = [];

    for (const file of files.slice(0, maxCount)) {
      if (!(file instanceof File)) continue;

      if (opts.accept && opts.accept.length > 0) {
        const accepted = opts.accept.some((pattern) => {
          if (pattern.endsWith("/*")) {
            return file.type.startsWith(pattern.slice(0, -1));
          }
          if (pattern.startsWith(".")) {
            return file.name.toLowerCase().endsWith(pattern.toLowerCase());
          }
          return file.type === pattern;
        });
        if (!accepted) {
          throw new Error(`File type "${file.type}" not accepted for field "${fieldName}"`);
        }
      }

      if (file.size > maxSizeBytes) {
        throw new Error(`File "${file.name}" (${file.size} bytes) exceeds max size of "${opts.maxSize}" for field "${fieldName}"`);
      }

      const ext = path.extname(file.name);
      const filename = `${crypto.randomUUID()}${ext}`;
      const filePath = path.join(uploadDir, filename);

      await Bun.write(filePath, await file.arrayBuffer());
      saved.push(`${serveAt}/${filename}`);
    }

    fileMap[fieldName] = field.type === "file[]" ? saved : (saved[0] ?? "");
  }

  return fileMap;
}

/**
 * Serve a single uploaded file by filename from the upload directory with safe sandbox headers.
 */
export async function serveUploadedFile(filename: string, uploadDir: string): Promise<Response> {
  const safeName = path.basename(filename).replace(/["\r\n]/g, "");
  const filePath = path.join(uploadDir, safeName);
  const file = Bun.file(filePath);
  if (!(await file.exists())) {
    return new Response(JSON.stringify({ ok: false, error: "File not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" }
    });
  }
  return new Response(file, {
    headers: {
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": `attachment; filename="${safeName}"`
    }
  });
}
