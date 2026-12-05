import type { AstrakeAuthResult, DefineResourceResult, FilterOperator } from "./types";
import type { AstrakeDatabase } from "./db";

export interface FilterClause {
  field: string;
  operator?: FilterOperator; // default "eq"
  value: unknown;
}

export interface SortClause {
  field: string;
  direction?: "asc" | "desc"; // default "asc"
}

export interface QueryDescriptor {
  resource: string;
  filters?: FilterClause[];
  sort?: SortClause;
  limit?: number;
  offset?: number;
  include?: string[];
  computed?: string[];
}

export type QueryResult = {
  ok: true;
  data: Record<string, unknown>[];
  total?: number;
} | {
  ok: false;
  error: string;
};

export interface QueryExecutor {
  execute(
    descriptor: QueryDescriptor,
    context: {
      auth?: AstrakeAuthResult;
      resources: DefineResourceResult[];
      database: AstrakeDatabase;
    }
  ): Promise<QueryResult>;
}

const META_FIELDS = new Set(["id", "createdAt", "created_at", "updatedAt", "updated_at"]);

export function createQueryExecutor(): QueryExecutor {
  return {
    async execute(descriptor, { auth, resources, database }) {
      const resource = resources.find((r) => r.resource === descriptor.resource);
      if (!resource) {
        return { ok: false, error: `Unknown resource: "${descriptor.resource}"` };
      }

      const excluded = new Set(resource.excludeFields ?? []);
      const isPrivateField = (fieldName: string): boolean => {
        if (excluded.has(fieldName)) return true;
        const f = resource.fields[fieldName];
        return Boolean(f?.hidden || f?.writeOnly || f?.encrypted);
      };

      if (descriptor.filters) {
        for (const filter of descriptor.filters) {
          if (!(filter.field in resource.fields) && !META_FIELDS.has(filter.field)) {
            return { ok: false, error: `Unknown field "${filter.field}" on resource "${descriptor.resource}"` };
          }
          if (isPrivateField(filter.field)) {
            return { ok: false, error: `Field "${filter.field}" on resource "${descriptor.resource}" cannot be queried` };
          }
        }
      }

      if (descriptor.sort) {
        if (!(descriptor.sort.field in resource.fields) && !META_FIELDS.has(descriptor.sort.field)) {
          return { ok: false, error: `Unknown sort field "${descriptor.sort.field}" on resource "${descriptor.resource}"` };
        }
        if (isPrivateField(descriptor.sort.field)) {
          return { ok: false, error: `Field "${descriptor.sort.field}" on resource "${descriptor.resource}" cannot be sorted` };
        }
      }

      const searchParams = new URLSearchParams();
      if (descriptor.filters) {
        for (const f of descriptor.filters) {
          const op = f.operator ?? "eq";
          if (op === "eq") {
            searchParams.set(f.field, String(f.value));
          } else {
            const formattedVal = Array.isArray(f.value) ? f.value.join(",") : String(f.value ?? "");
            searchParams.set(`${f.field}__${op}`, formattedVal);
          }
        }
      }

      const pageSize = descriptor.limit ?? 10_000;
      const page = descriptor.offset !== undefined
        ? Math.floor(descriptor.offset / pageSize) + 1
        : 1;

      let scope: { field: string; value: unknown } | undefined;
      if (auth?.scope && resource.permissions?.scope?.field) {
        const scopeField = resource.permissions.scope.field;
        const scopeValue = auth.scope[scopeField];
        if (scopeValue !== undefined) {
          scope = { field: scopeField, value: scopeValue };
        }
      }

      const augmentedResource: DefineResourceResult = {
        ...resource,
        query: resource.query
          ? { ...resource.query, filterable: undefined, sortable: undefined }
          : undefined,
        fields: Object.fromEntries(
          Object.entries(resource.fields).map(([name, field]) => {
            const privateField = Boolean(field.hidden || field.writeOnly || field.encrypted || excluded.has(name));
            return [
              name,
              privateField ? { ...field, filterable: false, sortable: false } : { ...field, filterable: true, sortable: true }
            ];
          })
        )
      };

      let sortString: string | undefined;
      if (descriptor.sort) {
        sortString = descriptor.sort.direction === "desc"
          ? `-${descriptor.sort.field}`
          : descriptor.sort.field;
      }

      let rows: Record<string, unknown>[];
      let total: number;
      try {
        const result = await database.list(augmentedResource, {
          filters: searchParams,
          search: undefined,
          sort: sortString,
          page,
          pageSize,
          scope
        });
        rows = result.items;
        total = result.total;
      } catch (err) {
        return { ok: false, error: `Database error: ${String(err)}` };
      }

      if (descriptor.computed && resource.computed) {
        for (const row of rows) {
          for (const fieldName of descriptor.computed) {
            const computedField = resource.computed[fieldName];
            if (computedField) {
              try {
                row[fieldName] = await computedField.resolve(row, { auth, database });
              } catch {
                row[fieldName] = null;
              }
            }
          }
        }
      }

      if (descriptor.include && resource.relations && rows.length > 0) {
        for (const includeKey of descriptor.include) {
          const rel = resource.relations[includeKey];
          if (!rel) continue;

          const relResource = resources.find((r) => r.resource === rel.resource);
          if (!relResource) continue;

          if (rel.type === "belongsTo") {
            const matchField = rel.matchOn ?? "id";
            const fkValues = [...new Set(
              rows.map((r) => r[rel.foreignKey]).filter((v) => v != null).map(String)
            )];
            let lookup: Map<string, Record<string, unknown>>;
            if (matchField === "id") {
              lookup = await database.getByIds(relResource, fkValues);
            } else {
              const relatedRows = await database.listByIds(relResource, matchField, fkValues);
              lookup = new Map(relatedRows.map((r) => [String(r[matchField]), r]));
            }
            for (const row of rows) {
              const fkVal = row[rel.foreignKey];
              row[includeKey] = fkVal != null ? (lookup.get(String(fkVal)) ?? null) : null;
            }
          } else if (rel.type === "hasMany") {
            const parentIds = rows.map((r) => r.id).filter((v) => v != null).map(String);
            const allRelated = await database.listByIds(relResource, rel.foreignKey, parentIds);
            for (const row of rows) {
              row[includeKey] = allRelated.filter(
                (r) => String(r[rel.foreignKey]) === String(row.id)
              );
            }
          }
        }
      }

      return { ok: true, data: rows, total };
    },
  };
}
