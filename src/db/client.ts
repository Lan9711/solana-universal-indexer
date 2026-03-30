import { Pool } from "pg";
import type { Logger } from "pino";

export type DbClient = {
  pool: Pool;
  query: Pool["query"];
  close: () => Promise<void>;
  healthCheck: () => Promise<{ ok: true }>;
};

export function createDbClient(params: {
  databaseUrl: string;
  logger: Logger;
}): DbClient {
  const pool = new Pool({
    connectionString: params.databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });

  pool.on("error", (err) => {
    params.logger.error({ err }, "pg pool error");
  });

  return {
    pool,
    query: pool.query.bind(pool),
    async close() {
      await pool.end();
    },
    async healthCheck() {
      await pool.query("select 1 as ok");
      return { ok: true };
    },
  };
}

