"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createDbClient = createDbClient;
const pg_1 = require("pg");
function createDbClient(params) {
    const pool = new pg_1.Pool({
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
//# sourceMappingURL=client.js.map