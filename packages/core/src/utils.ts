import type { Context } from "hono";

export interface PaginationOptions {
  page: number;
  pageSize: number;
}

export function parsePagination(
  c: Context,
  defaultPageSize = 20,
  maxPageSize = 100
): PaginationOptions {
  const rawPage = Number(c.req.query("page") ?? 1);
  const rawPageSize = Number(c.req.query("pageSize") ?? c.req.query("limit") ?? defaultPageSize);
  const page = Number.isFinite(rawPage) ? Math.max(1, Math.floor(rawPage)) : 1;
  const parsedSize = Number.isFinite(rawPageSize) ? Math.floor(rawPageSize) : defaultPageSize;
  const pageSize = Math.max(1, Math.min(parsedSize, maxPageSize));
  return { page, pageSize };
}

export interface PaginatedList {
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasNextPage: boolean;
  nextCursor?: string;
  [key: string]: unknown;
}

export function paginated<T>(
  _rows: T[],
  meta: { total: number; page: number; pageSize: number; nextCursor?: string; [key: string]: unknown }
): PaginatedList {
  const totalPages = meta.pageSize > 0 ? Math.ceil(meta.total / meta.pageSize) : 0;
  const hasNextPage = meta.page < totalPages;
  return {
    ...meta,
    totalPages,
    hasNextPage,
  };
}
