"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createLogger = createLogger;
const pino_1 = __importDefault(require("pino"));
function createLogger(cfg) {
    const options = {
        level: cfg.level,
        base: {
            service: "solana-universal-indexer",
        },
        timestamp: pino_1.default.stdTimeFunctions.isoTime,
        redact: {
            paths: ["req.headers.authorization", "headers.authorization", "password", "DATABASE_URL"],
            remove: true,
        },
    };
    const destination = cfg.pretty
        ? pino_1.default.transport({
            target: "pino-pretty",
            options: {
                colorize: true,
                translateTime: "SYS:standard",
                ignore: "pid,hostname",
            },
        })
        : undefined;
    return destination ? (0, pino_1.default)(options, destination) : (0, pino_1.default)(options);
}
//# sourceMappingURL=logger.js.map