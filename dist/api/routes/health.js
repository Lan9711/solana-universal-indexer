"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createHealthRouter = createHealthRouter;
const express_1 = require("express");
function createHealthRouter(ctx) {
    const router = (0, express_1.Router)();
    router.get("/", async (_req, res) => {
        const db = await ctx.db.healthCheck().catch((err) => {
            ctx.logger.warn({ err }, "db health check failed");
            return { ok: false };
        });
        res.json({
            ok: true,
            db,
            indexer: ctx.indexer.status(),
            uptimeSec: Math.round(process.uptime()),
        });
    });
    return router;
}
//# sourceMappingURL=health.js.map