import pino, { type Logger, type LoggerOptions, type DestinationStream } from "pino";

export type LoggerConfig = {
  level: string;
  pretty: boolean;
};

export function createLogger(cfg: LoggerConfig): Logger {
  const options: LoggerOptions = {
    level: cfg.level,
    base: {
      service: "solana-universal-indexer",
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: ["req.headers.authorization", "headers.authorization", "password", "DATABASE_URL"],
      remove: true,
    },
  };

  const destination: DestinationStream | undefined = cfg.pretty
    ? pino.transport({
        target: "pino-pretty",
        options: {
          colorize: true,
          translateTime: "SYS:standard",
          ignore: "pid,hostname",
        },
      })
    : undefined;

  return destination ? pino(options, destination) : pino(options);
}

