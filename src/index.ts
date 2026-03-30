import "dotenv/config";
import express from "express";
import http from "http";

import { loadConfig } from "./config";
import { createLogger } from "./utils/logger";
import { createDbClient } from "./db/client";
import { ensureCoreSchema } from "./db/migrations";
import { createIndexer } from "./indexer";
import { createApiRouter } from "./api/router";
import { createAdvancedRoutes } from "./api/routes";

async function main() {
  const config = loadConfig();
  const logger = createLogger({ level: config.LOG_LEVEL, pretty: config.LOG_PRETTY });

  const abortController = new AbortController();

  const db = createDbClient({ databaseUrl: config.DATABASE_URL, logger });
  await ensureCoreSchema(db, logger);

  const indexer = createIndexer({ logger, rpcUrl: config.RPC_URL });

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb" }));

  const ctx = { logger, db, indexer } as const;
  app.use("/api", createApiRouter(ctx));
  app.use("/api", createAdvancedRoutes(ctx));

  app.get("/", (_req, res) => {
    res.json({ ok: true, service: "solana-universal-indexer" });
  });

  const server = http.createServer(app);

  await new Promise<void>((resolve) => {
    server.listen(config.PORT, () => resolve());
  });

  logger.info({ port: config.PORT }, "http server listening");

  await indexer.start({ signal: abortController.signal });

  let shuttingDown = false;
  const shutdown = async (reason: string, err?: unknown) => {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.warn({ reason, err }, "graceful shutdown starting");

    abortController.abort();

    await Promise.race([
      indexer.stop(),
      new Promise<void>((resolve) => setTimeout(resolve, 15_000)),
    ]);

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });

    await db.close().catch((closeErr: unknown) => {
      logger.error({ err: closeErr }, "db close failed");
    });

    logger.warn("graceful shutdown complete");
    process.exit(err ? 1 : 0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  process.on("unhandledRejection", (err) => void shutdown("unhandledRejection", err));
  process.on("uncaughtException", (err) => void shutdown("uncaughtException", err));
}

void main().catch((err: unknown) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});

