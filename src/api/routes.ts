import { Router } from "express";
import type { AppContext } from "../context";

function quoteIdent(ident: string): string {
  return `"${ident.replaceAll('"', '""')}"`;
}

function isSafeName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function buildTableName(parts: string[]): string {
  const joined = parts
    .filter(Boolean)
    .join("_")
    .replaceAll(/[^A-Za-z0-9_]/g, "_");
  return joined.match(/^[A-Za-z_]/) ? joined : `t_${joined}`;
}

async function tableExists(ctx: AppContext, tableName: string): Promise<boolean> {
  const qualified = `public.${quoteIdent(tableName)}`;
  const r = await ctx.db.query<{ reg: string | null }>("select to_regclass($1) as reg", [qualified]);
  return Boolean(r.rows?.[0]?.reg);
}

type ColumnInfo = { name: string; dataType: string; udtName: string };

async function getColumns(ctx: AppContext, tableName: string): Promise<Map<string, ColumnInfo>> {
  const r = await ctx.db.query<{
    column_name: string;
    data_type: string;
    udt_name: string;
  }>(
    `
      select column_name, data_type, udt_name
      from information_schema.columns
      where table_schema = 'public' and table_name = $1
    `,
    [tableName],
  );

  const out = new Map<string, ColumnInfo>();
  for (const row of r.rows) {
    out.set(row.column_name, { name: row.column_name, dataType: row.data_type, udtName: row.udt_name });
  }
  return out;
}

function toSingleValue(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return typeof v[0] === "string" ? v[0] : undefined;
  return undefined;
}

function tryCoerceScalar(raw: string): string | number | boolean {
  const lower = raw.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;

  if (/^-?\d+$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n)) return n;
  }
  return raw;
}

export function createAdvancedRoutes(ctx: AppContext): Router {
  const router = Router();

  router.get("/:programName/instructions/:ixName", async (req, res) => {
    const programName = String(req.params.programName ?? "").trim();
    const ixName = String(req.params.ixName ?? "").trim();

    const tableName = buildTableName([programName, "ix", ixName]);
    if (!isSafeName(tableName)) return res.status(400).json({ ok: false, error: "unsafe table name" });

    try {
      const exists = await tableExists(ctx, tableName);
      if (!exists) return res.status(404).json({ ok: false, error: "table not found", table: tableName });

      const columns = await getColumns(ctx, tableName);
      if (columns.size === 0) return res.status(404).json({ ok: false, error: "table not found", table: tableName });

      const limitRaw = toSingleValue((req.query as Record<string, unknown>)["limit"]);
      const offsetRaw = toSingleValue((req.query as Record<string, unknown>)["offset"]);
      const limit = limitRaw ? Number(limitRaw) : 100;
      const offset = offsetRaw ? Number(offsetRaw) : 0;

      if (!Number.isFinite(limit) || limit <= 0 || limit > 10_000) {
        return res.status(400).json({ ok: false, error: "invalid limit (1..10000)" });
      }
      if (!Number.isFinite(offset) || offset < 0 || offset > 10_000_000) {
        return res.status(400).json({ ok: false, error: "invalid offset" });
      }

      const whereParts: string[] = [];
      const values: Array<string | number | boolean> = [];

      for (const [rawKey, rawValue] of Object.entries(req.query ?? {})) {
        if (rawKey === "limit" || rawKey === "offset") continue;

        const key = String(rawKey).trim();
        if (!key) continue;
        if (!isSafeName(key)) {
          return res.status(400).json({ ok: false, error: "unsafe field name", field: key });
        }
        if (!columns.has(key)) {
          return res.status(400).json({ ok: false, error: "unknown field", field: key });
        }

        const vals = Array.isArray(rawValue) ? rawValue : [rawValue];
        const clean: Array<string | number | boolean> = [];
        for (const v of vals) {
          if (typeof v !== "string") continue;
          clean.push(tryCoerceScalar(v));
        }
        if (clean.length === 0) continue;

        if (clean.length === 1) {
          values.push(clean[0]);
          whereParts.push(`${quoteIdent(key)} = $${values.length}`);
        } else {
          const placeholders: string[] = [];
          for (const c of clean) {
            values.push(c);
            placeholders.push(`$${values.length}`);
          }
          whereParts.push(`${quoteIdent(key)} in (${placeholders.join(", ")})`);
        }
      }

      const whereSql = whereParts.length > 0 ? ` where ${whereParts.join(" and ")}` : "";
      const sql = `select * from ${quoteIdent(tableName)}${whereSql} order by ${quoteIdent("id")} desc limit $${values.length + 1} offset $${values.length + 2}`;
      const r = await ctx.db.query(sql, [...values, limit, offset]);

      return res.json({
        ok: true,
        table: tableName,
        count: r.rows.length,
        rows: r.rows,
      });
    } catch (err: unknown) {
      ctx.logger.error({ err, table: tableName }, "advanced instructions query failed");
      return res.status(500).json({ ok: false, error: "sql error" });
    }
  });

  router.get("/:programName/stats/:ixName", async (req, res) => {
    const programName = String(req.params.programName ?? "").trim();
    const ixName = String(req.params.ixName ?? "").trim();

    const tableName = buildTableName([programName, "ix", ixName]);
    if (!isSafeName(tableName)) return res.status(400).json({ ok: false, error: "unsafe table name" });

    try {
      const exists = await tableExists(ctx, tableName);
      if (!exists) return res.status(404).json({ ok: false, error: "table not found", table: tableName });

      const columns = await getColumns(ctx, tableName);
      if (columns.size === 0) return res.status(404).json({ ok: false, error: "table not found", table: tableName });
      if (!columns.has("block_time")) {
        return res.status(400).json({ ok: false, error: "table has no block_time column", table: tableName });
      }

      const startRaw = toSingleValue((req.query as Record<string, unknown>)["start_time"]);
      const endRaw = toSingleValue((req.query as Record<string, unknown>)["end_time"]);

      const whereParts: string[] = [];
      const values: number[] = [];

      if (startRaw != null) {
        const n = Number.parseInt(startRaw, 10);
        if (!Number.isFinite(n)) return res.status(400).json({ ok: false, error: "invalid start_time" });
        values.push(n);
        whereParts.push(`${quoteIdent("block_time")} >= $${values.length}`);
      }
      if (endRaw != null) {
        const n = Number.parseInt(endRaw, 10);
        if (!Number.isFinite(n)) return res.status(400).json({ ok: false, error: "invalid end_time" });
        values.push(n);
        whereParts.push(`${quoteIdent("block_time")} <= $${values.length}`);
      }

      const whereSql = whereParts.length > 0 ? ` where ${whereParts.join(" and ")}` : "";
      const sql = `select count(*)::bigint as count from ${quoteIdent(tableName)}${whereSql}`;
      const r = await ctx.db.query<{ count: string }>(sql, values);

      return res.json({
        ok: true,
        table: tableName,
        start_time: startRaw ? Number.parseInt(startRaw, 10) : undefined,
        end_time: endRaw ? Number.parseInt(endRaw, 10) : undefined,
        count: Number.parseInt(r.rows?.[0]?.count ?? "0", 10),
      });
    } catch (err: unknown) {
      ctx.logger.error({ err, table: tableName }, "advanced stats query failed");
      return res.status(500).json({ ok: false, error: "sql error" });
    }
  });

  return router;
}

