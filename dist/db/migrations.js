"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ensureCoreSchema = ensureCoreSchema;
async function ensureCoreSchema(db, logger) {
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
//# sourceMappingURL=migrations.js.map