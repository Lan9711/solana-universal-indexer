"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createApiRouter = createApiRouter;
const express_1 = require("express");
const health_1 = require("./routes/health");
function createApiRouter(ctx) {
    const router = (0, express_1.Router)();
    router.use("/health", (0, health_1.createHealthRouter)(ctx));
    return router;
}
//# sourceMappingURL=router.js.map