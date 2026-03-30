"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createIndexer = createIndexer;
function createIndexer(params) {
    const log = params.logger.child({ module: "indexer" });
    let running = false;
    let startedAt;
    let lastTickAt;
    let stopPromise;
    let stopResolve;
    async function loop(signal) {
        while (!signal.aborted) {
            lastTickAt = new Date().toISOString();
            log.debug({ lastTickAt }, "indexer tick");
            await new Promise((r) => setTimeout(r, 2000));
        }
    }
    return {
        async start({ signal }) {
            if (running)
                return;
            running = true;
            startedAt = new Date().toISOString();
            log.info({ rpcUrl: params.rpcUrl }, "indexer starting");
            stopPromise = new Promise((resolve) => {
                stopResolve = resolve;
            });
            void loop(signal)
                .catch((err) => {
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
//# sourceMappingURL=index.js.map