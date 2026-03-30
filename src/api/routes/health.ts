import { Router } from "express";
import type { AppContext } from "../../context";

export function createHealthRouter(ctx: AppContext): Router {
  const router = Router();

  router.get("/", async (_req, res) => {
    const db = await ctx.db.healthCheck().catch((err: unknown) => {
      ctx.logger.warn({ err }, "db health check failed");
      return { ok: false as const };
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

