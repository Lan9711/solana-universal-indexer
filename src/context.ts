import type { Logger } from "pino";
import type { DbClient } from "./db/client";
import type { Indexer } from "./indexer";

export type AppContext = {
  logger: Logger;
  db: DbClient;
  indexer: Indexer;
};

