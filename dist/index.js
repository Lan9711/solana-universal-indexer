"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
require("dotenv/config");
const express_1 = __importDefault(require("express"));
const http_1 = __importDefault(require("http"));
const config_1 = require("./config");
const logger_1 = require("./utils/logger");
const client_1 = require("./db/client");
const migrations_1 = require("./db/migrations");
const indexer_1 = require("./indexer");
const router_1 = require("./api/router");
async function main() {
    const config = (0, config_1.loadConfig)();
    const logger = (0, logger_1.createLogger)({ level: config.LOG_LEVEL, pretty: config.LOG_PRETTY });
    const abortController = new AbortController();
    const db = (0, client_1.createDbClient)({ databaseUrl: config.DATABASE_URL, logger });
    await (0, migrations_1.ensureCoreSchema)(db, logger);
    const indexer = (0, indexer_1.createIndexer)({ logger, rpcUrl: config.RPC_URL });
    const app = (0, express_1.default)();
    app.disable("x-powered-by");
    app.use(express_1.default.json({ limit: "1mb" }));
    const ctx = { logger, db, indexer };
    app.use("/api", (0, router_1.createApiRouter)(ctx));
    app.get("/", (_req, res) => {
        res.json({ ok: true, service: "solana-universal-indexer" });
    });
    const server = http_1.default.createServer(app);
    await new Promise((resolve) => {
        server.listen(config.PORT, () => resolve());
    });
    logger.info({ port: config.PORT }, "http server listening");
    await indexer.start({ signal: abortController.signal });
    let shuttingDown = false;
    const shutdown = async (reason, err) => {
        if (shuttingDown)
            return;
        shuttingDown = true;
        logger.warn({ reason, err }, "graceful shutdown starting");
        abortController.abort();
        await Promise.race([
            indexer.stop(),
            new Promise((resolve) => setTimeout(resolve, 15_000)),
        ]);
        await new Promise((resolve) => {
            server.close(() => resolve());
        });
        await db.close().catch((closeErr) => {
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
void main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error(err);
    process.exit(1);
});
//# sourceMappingURL=index.js.map