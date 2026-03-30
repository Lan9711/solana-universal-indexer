import type { DbClient } from "./client";
import type { Logger } from "pino";

export async function ensureCoreSchema(db: DbClient, logger: Logger): Promise<void> {
  await db.query("create schema if not exists indexer");

  await db.query(`
    create table if not exists indexer.kv (
      key text primary key,
      value jsonb not null,
      updated_at timestamptz not null default now()
    )
  `);

  logger.info("core schema ensured");
}

