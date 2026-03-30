import { BorshCoder, type Idl } from "@coral-xyz/anchor";
import bs58 from "bs58";
import type { Logger } from "pino";

type LogLike = {
  warn: (obj: unknown, msg?: string) => void;
  debug: (obj: unknown, msg?: string) => void;
  child: (bindings: Record<string, unknown>) => LogLike;
};

function consoleLogger(): LogLike {
  const base = {
    warn: (obj: unknown, msg?: string) => console.warn(msg ?? "", obj),
    debug: (obj: unknown, msg?: string) => console.debug(msg ?? "", obj),
  } satisfies Omit<LogLike, "child">;
  const withChild: LogLike = {
    ...base,
    child: () => withChild,
  };
  return withChild;
}

function wrapLogger(logger?: Logger, bindings?: Record<string, unknown>): LogLike {
  if (!logger) return consoleLogger();
  const child = bindings ? logger.child(bindings) : logger;
  const l: any = child;
  return {
    warn: (obj, msg) => l.warn(obj, msg),
    debug: (obj, msg) => l.debug(obj, msg),
    child: (b) => wrapLogger(child as unknown as Logger, b),
  };
}

function toJsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (Buffer.isBuffer(value)) return value.toString("base64");

  // BN.js (Anchor commonly uses it)
  if (typeof value === "object") {
    const v = value as Record<string, unknown>;

    // PublicKey-like: { toBase58() }
    const maybeToBase58 = (v as unknown as { toBase58?: () => string }).toBase58;
    if (typeof maybeToBase58 === "function") {
      try {
        return maybeToBase58.call(value);
      } catch {
        // fallthrough
      }
    }

    // BN-like: { toString(radix?) }
    const maybeToString = (v as unknown as { toString?: (...args: unknown[]) => string }).toString;
    if (typeof maybeToString === "function" && (v as unknown as { words?: unknown }).words) {
      try {
        return maybeToString.call(value, 10);
      } catch {
        // fallthrough
      }
    }

    if (Array.isArray(value)) return value.map(toJsonSafe);

    const out: Record<string, unknown> = {};
    for (const [k, vv] of Object.entries(v)) out[k] = toJsonSafe(vv);
    return out;
  }

  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

export type DecodedInstruction = {
  name: string;
  data: unknown; // JSON-safe object
};

export class SolanaDecoder {
  private readonly coder: BorshCoder;
  private readonly log: LogLike;

  constructor(idl: Idl, logger?: Logger) {
    this.coder = new BorshCoder(idl);
    this.log = wrapLogger(logger, { module: "decoder" });
  }

  decodeInstruction(data: string): DecodedInstruction | null {
    try {
      const buf = bs58.decode(data);
      const decoded = this.coder.instruction.decode(buf);
      if (!decoded) return null;
      return { name: decoded.name, data: toJsonSafe(decoded.data) };
    } catch (err: unknown) {
      this.log.warn({ err }, "instruction decode failed");
      return null;
    }
  }

  decodeAccount(accountName: string, data: Buffer): unknown | null {
    try {
      const decoded = this.coder.accounts.decode(accountName, data);
      return toJsonSafe(decoded);
    } catch (err: unknown) {
      this.log.warn({ err, accountName }, "account decode failed");
      return null;
    }
  }
}

