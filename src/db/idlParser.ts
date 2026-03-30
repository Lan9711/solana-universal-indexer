import type { DbClient } from "./client";

type LogLevel = "debug" | "info" | "warn" | "error";

type StructuredLogger = {
  debug?: (obj: unknown, msg?: string) => void;
  info?: (obj: unknown, msg?: string) => void;
  warn?: (obj: unknown, msg?: string) => void;
  error?: (obj: unknown, msg?: string) => void;
};

type AnchorIdl = {
  name?: string;
  metadata?: { name?: string };
  accounts?: Array<{
    name: string;
    type?: { fields?: Array<{ name: string; type: AnchorIdlType }> };
  }>;
  instructions?: Array<{
    name: string;
    args?: Array<{ name: string; type: AnchorIdlType }>;
  }>;
};

type AnchorIdlType =
  | "publicKey"
  | "u8"
  | "u16"
  | "u32"
  | "u64"
  | "i8"
  | "i16"
  | "i32"
  | "i64"
  | "string"
  | "bool"
  | string
  | { defined?: string; option?: AnchorIdlType; vec?: AnchorIdlType; array?: [AnchorIdlType, number] }
  | Array<unknown>;

function createFallbackLogger(scope: string): StructuredLogger {
  const emit = (level: LogLevel, obj: unknown, msg?: string) => {
    const payload =
      obj && typeof obj === "object"
        ? { level, scope, msg, ...(obj as Record<string, unknown>) }
        : { level, scope, msg, data: obj };
    // eslint-disable-next-line no-console
    console.log(JSON.stringify(payload));
  };
  return {
    debug: (obj, msg) => emit("debug", obj, msg),
    info: (obj, msg) => emit("info", obj, msg),
    warn: (obj, msg) => emit("warn", obj, msg),
    error: (obj, msg) => emit("error", obj, msg),
  };
}

function getLogger(dbClient: unknown): StructuredLogger {
  const maybe = dbClient as { logger?: StructuredLogger } | null;
  if (maybe?.logger) return maybe.logger;
  return createFallbackLogger("idlParser");
}

function quoteIdent(ident: string): string {
  // Always quote to preserve case and avoid reserved keywords collisions.
  return `"${ident.replaceAll('"', '""')}"`;
}

function isSafeName(name: string): boolean {
  // Conservative: allow alphanumerics and underscore only.
  // This prevents accidental SQL injection via identifiers before we quote.
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function normalizeProgramName(idl: AnchorIdl): string {
  const raw = (idl?.name ?? idl?.metadata?.name ?? "program").trim();
  const normalized = raw.replaceAll(/[^A-Za-z0-9_]/g, "_");
  return normalized.length > 0 ? normalized : "program";
}

function buildTableName(parts: string[]): string {
  const joined = parts
    .filter(Boolean)
    .join("_")
    .replaceAll(/[^A-Za-z0-9_]/g, "_");
  // Ensure it starts with a letter/underscore to satisfy identifier rule.
  return joined.match(/^[A-Za-z_]/) ? joined : `t_${joined}`;
}

function uniqueColumnName(desired: string, used: Set<string>): string {
  let name = desired;
  if (!used.has(name)) {
    used.add(name);
    return name;
  }

  for (let i = 2; i < 10_000; i += 1) {
    const candidate = `${desired}_${i}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }

  throw new Error(`failed to generate unique column name for: ${desired}`);
}

export function mapTypeToPg(idlType: AnchorIdlType): string {
  const t = idlType as unknown;

  if (typeof t === "string") {
    switch (t) {
      case "publicKey":
        return "VARCHAR(44)";
      case "u8":
      case "u16":
      case "i8":
      case "i16":
      case "u32":
      case "i32":
        return "INTEGER";
      case "u64":
      case "i64":
        return "BIGINT";
      case "string":
        return "TEXT";
      case "bool":
        return "BOOLEAN";
      default:
        return "JSONB";
    }
  }

  // Anchor IDL often uses object forms like { vec: "u8" }, { option: "publicKey" }, { defined: "SomeType" }
  if (t && typeof t === "object") return "JSONB";

  return "JSONB";
}

function buildCreateTableSql(params: {
  tableName: string;
  columns: Array<{ name: string; type: string; constraints?: string }>;
}): string {
  if (!isSafeName(params.tableName)) {
    throw new Error(`unsafe table name: ${params.tableName}`);
  }

  const seen = new Set<string>();
  const cols = params.columns.map((c) => {
    if (!isSafeName(c.name)) throw new Error(`unsafe column name: ${c.name}`);
    const name = uniqueColumnName(c.name, seen);
    const constraints = c.constraints ? ` ${c.constraints}` : "";
    return `${quoteIdent(name)} ${c.type}${constraints}`;
  });

  return `CREATE TABLE IF NOT EXISTS ${quoteIdent(params.tableName)} (\n  ${cols.join(",\n  ")}\n)`;
}

function buildAccountTables(programName: string, idl: AnchorIdl): Array<{ tableName: string; sql: string }> {
  const accounts = Array.isArray(idl.accounts) ? idl.accounts : [];
  const out: Array<{ tableName: string; sql: string }> = [];

  for (const acc of accounts) {
    const accountName = String(acc?.name ?? "").trim();
    if (!accountName) continue;

    const tableName = buildTableName([programName, "account", accountName]);
    const fields = Array.isArray(acc?.type?.fields) ? acc.type!.fields! : [];

    const columns: Array<{ name: string; type: string; constraints?: string }> = [
      { name: "address", type: "VARCHAR(44)", constraints: "PRIMARY KEY" },
    ];

    for (const f of fields) {
      const fieldName = String(f?.name ?? "").trim();
      if (!fieldName) continue;
      const pgType = mapTypeToPg(f.type);
      columns.push({ name: fieldName, type: pgType });
    }

    const sql = buildCreateTableSql({ tableName, columns });
    out.push({ tableName, sql });
  }

  return out;
}

function buildInstructionTables(programName: string, idl: AnchorIdl): Array<{ tableName: string; sql: string }> {
  const ixs = Array.isArray(idl.instructions) ? idl.instructions : [];
  const out: Array<{ tableName: string; sql: string }> = [];

  for (const ix of ixs) {
    const ixName = String(ix?.name ?? "").trim();
    if (!ixName) continue;

    const tableName = buildTableName([programName, "ix", ixName]);
    const args = Array.isArray(ix?.args) ? ix.args : [];

    const columns: Array<{ name: string; type: string; constraints?: string }> = [
      { name: "id", type: "SERIAL", constraints: "PRIMARY KEY" },
      { name: "tx_signature", type: "VARCHAR(88)", constraints: "NOT NULL" },
      { name: "block_time", type: "BIGINT" },
      { name: "slot", type: "BIGINT" },
    ];

    for (const a of args) {
      const argNameRaw = String(a?.name ?? "").trim();
      if (!argNameRaw) continue;
      const argName = argNameRaw === "id" || argNameRaw === "slot" || argNameRaw === "block_time" ? `${argNameRaw}_arg` : argNameRaw;
      const pgType = mapTypeToPg(a.type);
      columns.push({ name: argName, type: pgType });
    }

    const sql = buildCreateTableSql({ tableName, columns });
    out.push({ tableName, sql });
  }

  return out;
}

export async function generateSchemaFromIdl(dbClient: Pick<DbClient, "query">, idlJSON: unknown): Promise<{
  programName: string;
  createdOrEnsuredTables: string[];
}> {
  const logger = getLogger(dbClient);
  const idl = (idlJSON ?? {}) as AnchorIdl;
  const programName = normalizeProgramName(idl);

  logger.info?.({ programName }, "schema generation from idl starting");

  const accountTables = buildAccountTables(programName, idl);
  const ixTables = buildInstructionTables(programName, idl);
  const all = [...accountTables, ...ixTables];

  if (all.length === 0) {
    logger.warn?.({ programName }, "idl had no accounts/instructions; no tables generated");
    return { programName, createdOrEnsuredTables: [] };
  }

  const createdOrEnsuredTables: string[] = [];

  for (const t of all) {
    try {
      await dbClient.query(t.sql);
      createdOrEnsuredTables.push(t.tableName);
      logger.info?.({ table: t.tableName }, "table ensured");
    } catch (err: unknown) {
      logger.error?.({ err, table: t.tableName, sql: t.sql }, "failed to ensure table");
      throw err;
    }
  }

  logger.info?.(
    { programName, tableCount: createdOrEnsuredTables.length, tables: createdOrEnsuredTables },
    "schema generation from idl complete",
  );

  return { programName, createdOrEnsuredTables };
}

