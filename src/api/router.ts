import { Router } from "express";
import { createHealthRouter } from "./routes/health";
import type { AppContext } from "../context";

export function createApiRouter(ctx: AppContext): Router {
  const router = Router();

  router.use("/health", createHealthRouter(ctx));

  return router;
}

