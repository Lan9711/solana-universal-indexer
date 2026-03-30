import { Connection, PublicKey } from "@solana/web3.js";
import type {
  Commitment,
  ConfirmedSignatureInfo,
  GetMultipleAccountsConfig,
  Finality,
  GetTransactionConfig,
  RpcResponseAndContext,
  SignatureResult,
  SignaturesForAddressOptions,
  TransactionSignature,
  VersionedTransactionResponse,
  AccountInfo,
} from "@solana/web3.js";
import type { Logger } from "pino";

export type RpcClientRetryConfig = {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
};

export type RpcClientConfig = {
  rpcUrl: string;
  commitment?: Commitment;
  logger?: Logger;
  retry?: Partial<RpcClientRetryConfig>;
};

type LogLike = {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
  debug: (obj: unknown, msg?: string) => void;
  child: (bindings: Record<string, unknown>) => LogLike;
};

const DEFAULT_RETRY: RpcClientRetryConfig = {
  maxRetries: 7,
  baseDelayMs: 1000,
  maxDelayMs: 30_000,
};

function consoleLogger(): LogLike {
  const base = {
    info: (obj: unknown, msg?: string) => console.log(msg ?? "", obj),
    warn: (obj: unknown, msg?: string) => console.warn(msg ?? "", obj),
    error: (obj: unknown, msg?: string) => console.error(msg ?? "", obj),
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
    info: (obj, msg) => l.info(obj, msg),
    warn: (obj, msg) => l.warn(obj, msg),
    error: (obj, msg) => l.error(obj, msg),
    debug: (obj, msg) => l.debug(obj, msg),
    child: (b) => wrapLogger(child as unknown as Logger, b),
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Aborted"));
      return;
    }
    const t = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(new Error("Aborted"));
    };
    const cleanup = () => {
      clearTimeout(t);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function computeBackoffDelayMs(baseDelayMs: number, attempt: number, maxDelayMs: number): number {
  const exp = baseDelayMs * Math.pow(2, Math.max(0, attempt - 1));
  // full jitter: random(0, exp), capped
  const jittered = Math.floor(Math.random() * exp);
  return clamp(jittered, 0, maxDelayMs);
}

function getErrMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function isRetryableRpcError(err: unknown): boolean {
  const msg = getErrMessage(err).toLowerCase();
  // web3.js / node fetch / undici variants
  if (msg.includes("429") || msg.includes("too many request")) return true;
  if (msg.includes("rate limit")) return true;
  if (msg.includes("timeout") || msg.includes("timed out")) return true;
  if (msg.includes("econnreset") || msg.includes("socket hang up")) return true;
  if (msg.includes("fetch failed") || msg.includes("networkerror")) return true;
  if (msg.includes("503") || msg.includes("service unavailable")) return true;
  if (msg.includes("502") || msg.includes("bad gateway")) return true;
  if (msg.includes("504") || msg.includes("gateway timeout")) return true;
  return false;
}

export class RpcClient {
  public readonly connection: Connection;
  private readonly log: LogLike;
  private readonly retryCfg: RpcClientRetryConfig;

  constructor(cfg: RpcClientConfig) {
    this.connection = new Connection(cfg.rpcUrl, cfg.commitment);
    this.retryCfg = {
      ...DEFAULT_RETRY,
      ...(cfg.retry ?? {}),
    };
    this.log = wrapLogger(cfg.logger, { module: "rpc" });
  }

  private async withRetry<T>(params: {
    method: string;
    fn: () => Promise<T>;
    signal?: AbortSignal;
  }): Promise<T> {
    const { maxRetries, baseDelayMs, maxDelayMs } = this.retryCfg;
    let attempt = 0;
    // maxRetries means "number of retries after first failure"
    const maxAttempts = 1 + Math.max(0, maxRetries);

    // eslint-disable-next-line no-constant-condition
    while (true) {
      attempt += 1;
      try {
        return await params.fn();
      } catch (err: unknown) {
        const retryable = isRetryableRpcError(err);
        const remaining = maxAttempts - attempt;
        if (!retryable || remaining <= 0) {
          this.log.error(
            { method: params.method, attempt, maxAttempts, retryable, err },
            "rpc request failed"
          );
          throw err;
        }

        const delayMs = computeBackoffDelayMs(baseDelayMs, attempt, maxDelayMs);
        this.log.warn(
          { method: params.method, attempt, maxAttempts, delayMs, err },
          "rpc request retrying"
        );
        await sleep(delayMs, params.signal);
      }
    }
  }

  async getSignaturesForAddress(
    address: PublicKey,
    options?: SignaturesForAddressOptions,
    finality?: Finality,
    signal?: AbortSignal
  ): Promise<Array<ConfirmedSignatureInfo>> {
    return this.withRetry({
      method: "getSignaturesForAddress",
      signal,
      fn: () => this.connection.getSignaturesForAddress(address, options, finality),
    });
  }

  async getTransaction(
    signature: TransactionSignature,
    config?: GetTransactionConfig,
    signal?: AbortSignal
  ): Promise<VersionedTransactionResponse | null> {
    return this.withRetry({
      method: "getTransaction",
      signal,
      fn: () => this.connection.getTransaction(signature, config),
    });
  }

  async getMultipleAccountsInfo(
    publicKeys: PublicKey[],
    commitmentOrConfig?: Commitment | GetMultipleAccountsConfig,
    signal?: AbortSignal
  ): Promise<Array<AccountInfo<Buffer> | null>> {
    return this.withRetry({
      method: "getMultipleAccountsInfo",
      signal,
      fn: () => this.connection.getMultipleAccountsInfo(publicKeys, commitmentOrConfig),
    });
  }

  // Optional helper: useful for health checks / RPC warm-up
  async getSignatureStatus(
    signature: TransactionSignature,
    signal?: AbortSignal
  ): Promise<RpcResponseAndContext<SignatureResult | null>> {
    return this.withRetry({
      method: "getSignatureStatus",
      signal,
      fn: () => this.connection.getSignatureStatus(signature),
    });
  }
}

