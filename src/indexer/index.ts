import type { Logger } from "pino";

export type IndexerStatus = {
  running: boolean;
  startedAt?: string;
  lastTickAt?: string;
};

export type Indexer = {
  start: (params: { signal: AbortSignal }) => Promise<void>;
  stop: () => Promise<void>;
  status: () => IndexerStatus;
};

export function createIndexer(params: {
  logger: Logger;
  rpcUrl: string;
}): Indexer {
  const log = params.logger.child({ module: "indexer" });

  let running = false;
  let startedAt: string | undefined;
  let lastTickAt: string | undefined;
  let stopPromise: Promise<void> | undefined;
  let stopResolve: (() => void) | undefined;

  async function loop(signal: AbortSignal) {
    while (!signal.aborted) {
      lastTickAt = new Date().toISOString();
      log.debug({ lastTickAt }, "indexer tick");
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  return {
    async start({ signal }) {
      if (running) return;
      running = true;
      startedAt = new Date().toISOString();
      log.info({ rpcUrl: params.rpcUrl }, "indexer starting");

      stopPromise = new Promise<void>((resolve) => {
        stopResolve = resolve;
      });

      void loop(signal)
        .catch((err: unknown) => {
          log.error({ err }, "indexer loop crashed");
        })
        .finally(() => {
          running = false;
          log.info("indexer stopped");
          stopResolve?.();
        });
    },
    async stop() {
      await stopPromise;
    },
    status() {
      return { running, startedAt, lastTickAt };
    },
  };
}

