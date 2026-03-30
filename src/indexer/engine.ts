import { PublicKey, type LogsCallback, type Logs, type TransactionSignature } from "@solana/web3.js";
import type { Idl } from "@coral-xyz/anchor";
import type { PoolClient } from "pg";
import type { Logger } from "pino";

import type { DbClient } from "../db/client";
import { SolanaDecoder, type DecodedInstruction } from "./decoder";
import { RpcClient } from "./rpcClient";

type IndexerEngineConfig = {
  db: DbClient;
  rpcClient: RpcClient;
  logger: Logger;
};

type TxContext = {
  signature: string;
  slot: number | null;
  blockTime: number | null;
};

type ProgramRuntime = {
  programId: string;
  programKey: PublicKey;
  programName: string;
  decoder: SolanaDecoder;
  realtimeSubId: number | null;
  backfillRunning: boolean;
};

function quoteIdent(ident: string): string {
  return `"${ident.replaceAll('"', '""')}"`;
}

function normalizeProgramNameFromIdl(idl: Idl): string {
  const raw = String((idl as any)?.name ?? (idl as any)?.metadata?.name ?? "program").trim();
  const normalized = raw.replaceAll(/[^A-Za-z0-9_]/g, "_");
  return normalized.length > 0 ? normalized : "program";
}

function safeTableName(name: string): string {
  // Conservative: match idlParser's approach (only allow alphanumerics/underscore; starts with letter/_).
  const normalized = name.replaceAll(/[^A-Za-z0-9_]/g, "_");
  const base = normalized.match(/^[A-Za-z_]/) ? normalized : `t_${normalized}`;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(base)) throw new Error(`unsafe table name: ${name}`);
  return base;
}

function normalizeIxArgColumn(argName: string): string {
  const n = String(argName ?? "").trim();
  if (!n) return n;
  if (n === "id" || n === "slot" || n === "block_time") return `${n}_arg`;
  return n;
}

function isAbortError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.toLowerCase().includes("aborted");
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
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

async function withRetry<T>(params: {
  label: string;
  fn: () => Promise<T>;
  signal?: AbortSignal;
  logger: Logger;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}): Promise<T> {
  const maxRetries = params.maxRetries ?? 6;
  const baseDelayMs = params.baseDelayMs ?? 300;
  const maxDelayMs = params.maxDelayMs ?? 15_000;
  const maxAttempts = 1 + Math.max(0, maxRetries);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await params.fn();
    } catch (err: unknown) {
      if (params.signal?.aborted || isAbortError(err)) throw err;

      const remaining = maxAttempts - attempt;
      if (remaining <= 0) {
        params.logger.error({ err, attempt, maxAttempts, label: params.label }, "operation failed");
        throw err;
      }

      const exp = baseDelayMs * Math.pow(2, Math.max(0, attempt - 1));
      const delayMs = Math.min(maxDelayMs, Math.floor(Math.random() * exp));
      params.logger.warn(
        { err, attempt, maxAttempts, remaining, delayMs, label: params.label },
        "operation retrying",
      );
      await sleep(delayMs, params.signal);
    }
  }

  // unreachable
  throw new Error("unreachable");
}

function pickAccountKeys(msg: any): Array<{ toBase58: () => string }> {
  // web3.js VersionedMessage exposes `staticAccountKeys` (and maybe `accountKeys` in legacy)
  if (Array.isArray(msg?.staticAccountKeys)) return msg.staticAccountKeys;
  if (Array.isArray(msg?.accountKeys)) return msg.accountKeys;
  if (typeof msg?.getAccountKeys === "function") {
    const keysObj = msg.getAccountKeys();
    const keys = keysObj?.staticAccountKeys ?? keysObj?.keySegments?.flat?.() ?? keysObj?.accountKeys;
    if (Array.isArray(keys)) return keys;
  }
  return [];
}

function extractProgramInstructionsFromTx(params: {
  tx: any;
  programId: string;
}): Array<{ data: string }> {
  const msg = params.tx?.transaction?.message;
  const keys = pickAccountKeys(msg);
  const ixs = Array.isArray(msg?.instructions) ? msg.instructions : [];

  const out: Array<{ data: string }> = [];
  for (const ix of ixs) {
    const programKey = typeof ix?.programIdIndex === "number" ? keys[ix.programIdIndex] : null;
    const program = programKey?.toBase58?.() ?? null;
    if (!program || program !== params.programId) continue;
    const data = typeof ix?.data === "string" ? ix.data : null;
    if (!data) continue;
    out.push({ data });
  }
  return out;
}

function buildInsertSql(params: {
  tableName: string;
  decoded: DecodedInstruction;
  tx: TxContext;
}): { sql: string; values: unknown[] } {
  const table = safeTableName(params.tableName);

  const dataObj =
    params.decoded.data && typeof params.decoded.data === "object" && !Array.isArray(params.decoded.data)
      ? (params.decoded.data as Record<string, unknown>)
      : {};

  const columns: string[] = ["tx_signature"];
  const values: unknown[] = [params.tx.signature];

  // These columns are created by idlParser, but we only include them if present.
  // We treat null as "unknown" (e.g., if tx wasn't available).
  if (params.tx.blockTime !== null) {
    columns.push("block_time");
    values.push(params.tx.blockTime);
  }
  if (params.tx.slot !== null) {
    columns.push("slot");
    values.push(params.tx.slot);
  }

  for (const [kRaw, v] of Object.entries(dataObj)) {
    const k = normalizeIxArgColumn(kRaw);
    if (!k) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue; // extremely defensive
    columns.push(k);
    values.push(v);
  }

  const colSql = columns.map((c) => quoteIdent(c)).join(", ");
  const placeholders = columns.map((_, i) => `$${i + 1}`).join(", ");
  const sql = `insert into ${quoteIdent(table)} (${colSql}) values (${placeholders})`;
  return { sql, values };
}

export class IndexerEngine {
  private readonly db: DbClient;
  private readonly rpc: RpcClient;
  private readonly log: Logger;

  private readonly abortController = new AbortController();
  private readonly runtimes = new Map<string, ProgramRuntime>();
  private stopping = false;

  constructor(cfg: IndexerEngineConfig) {
    this.db = cfg.db;
    this.rpc = cfg.rpcClient;
    this.log = cfg.logger.child({ module: "engine" });
  }

  private signal(): AbortSignal {
    return this.abortController.signal;
  }

  async ensureStateTable(): Promise<void> {
    await this.db.query(
      "CREATE TABLE IF NOT EXISTS indexer_state (program_id VARCHAR(44) PRIMARY KEY, last_processed_slot BIGINT)",
    );
  }

  async getLastProcessedSlot(programId: string): Promise<number | null> {
    await this.ensureStateTable();
    const res = await this.db.query<{ last_processed_slot: string | number | null }>(
      "select last_processed_slot from indexer_state where program_id = $1",
      [programId],
    );
    const v = res.rows[0]?.last_processed_slot ?? null;
    if (v === null || v === undefined) return null;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) ? n : null;
  }

  async updateLastProcessedSlot(programId: string, slot: number): Promise<void> {
    await this.ensureStateTable();
    await this.db.query(
      `insert into indexer_state (program_id, last_processed_slot)
       values ($1, $2)
       on conflict (program_id) do update set last_processed_slot = excluded.last_processed_slot`,
      [programId, slot],
    );
  }

  private getOrCreateRuntime(programId: string, idl: Idl): ProgramRuntime {
    const existing = this.runtimes.get(programId);
    if (existing) return existing;

    const programKey = new PublicKey(programId);
    const programName = normalizeProgramNameFromIdl(idl);
    const decoder = new SolanaDecoder(idl, this.log);
    const rt: ProgramRuntime = {
      programId,
      programKey,
      programName,
      decoder,
      realtimeSubId: null,
      backfillRunning: false,
    };
    this.runtimes.set(programId, rt);
    return rt;
  }

  private async withDbTx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.db.pool.connect();
    try {
      await client.query("begin");
      const res = await fn(client);
      await client.query("commit");
      return res;
    } catch (err) {
      try {
        await client.query("rollback");
      } catch {
        // ignore
      }
      throw err;
    } finally {
      client.release();
    }
  }

  private async upsertStateInTx(client: PoolClient, programId: string, slot: number): Promise<void> {
    await client.query(
      `insert into indexer_state (program_id, last_processed_slot)
       values ($1, $2)
       on conflict (program_id) do update set last_processed_slot = excluded.last_processed_slot`,
      [programId, slot],
    );
  }

  private async processTransaction(params: {
    rt: ProgramRuntime;
    signature: string;
    tx: any;
  }): Promise<{ processed: boolean; maxSlot: number | null }> {
    const signature = params.signature;
    const slot = typeof params.tx?.slot === "number" ? params.tx.slot : null;
    const blockTime = typeof params.tx?.blockTime === "number" ? params.tx.blockTime : null;

    const txCtx: TxContext = { signature, slot, blockTime };
    const programIxs = extractProgramInstructionsFromTx({ tx: params.tx, programId: params.rt.programId });
    if (programIxs.length === 0) return { processed: false, maxSlot: slot };

    let didWrite = false;
    await this.withDbTx(async (client) => {
      for (const ix of programIxs) {
        const decoded = params.rt.decoder.decodeInstruction(ix.data);
        if (!decoded) continue;

        const tableName = `${params.rt.programName}_ix_${decoded.name}`;
        const { sql, values } = buildInsertSql({
          tableName,
          decoded,
          tx: txCtx,
        });

        await client.query(sql, values);
        didWrite = true;
      }

      // Even if a tx contains no decodable instructions, we still advance progress when slot is known.
      if (slot !== null) {
        await this.upsertStateInTx(client, params.rt.programId, slot);
      }
    });

    return { processed: didWrite, maxSlot: slot };
  }

  private async fetchAndProcessSignature(params: { rt: ProgramRuntime; signature: TransactionSignature }): Promise<void> {
    const log = this.log.child({ programId: params.rt.programId, signature: params.signature });
    const signal = this.signal();

    await withRetry({
      label: "fetch+process tx",
      logger: log,
      signal,
      fn: async () => {
        const tx = await this.rpc.getTransaction(
          params.signature,
          {
            commitment: "confirmed",
            maxSupportedTransactionVersion: 0,
          },
          signal,
        );
        if (!tx) return;
        await this.processTransaction({ rt: params.rt, signature: params.signature, tx });
      },
    });
  }

  async startBackfill(programId: string, idl: Idl): Promise<void> {
    await this.ensureStateTable();
    const rt = this.getOrCreateRuntime(programId, idl);
    const signal = this.signal();
    const log = this.log.child({ programId, mode: "backfill" });

    if (rt.backfillRunning) return;
    rt.backfillRunning = true;

    try {
      const lastProcessedSlot = await this.getLastProcessedSlot(programId);
      log.info({ lastProcessedSlot }, "backfill starting");

      let before: string | undefined;
      let total = 0;
      let maxSeenSlot = lastProcessedSlot ?? null;

      // We page backwards (newest -> oldest), accumulate candidates, then process in chronological order.
      // This is safer for progress updates and deterministic.
      // NOTE: This can be heavy for a true cold start, but it is correct and stoppable.
      // eslint-disable-next-line no-constant-condition
      while (true) {
        if (signal.aborted) break;

        const sigs = await this.rpc.getSignaturesForAddress(
          rt.programKey,
          { limit: 1000, before },
          "confirmed",
          signal,
        );

        if (sigs.length === 0) break;

        // Filter to "newer than lastProcessedSlot" if we have a checkpoint.
        const filtered = lastProcessedSlot === null ? sigs : sigs.filter((s) => (s.slot ?? 0) > lastProcessedSlot);

        // If checkpoint exists and none of this page is newer, we are done.
        if (lastProcessedSlot !== null && filtered.length === 0) break;

        // Process oldest -> newest within the filtered page.
        const toProcess = [...filtered].reverse();
        for (const s of toProcess) {
          if (signal.aborted) break;
          if (!s.signature) continue;

          await this.fetchAndProcessSignature({ rt, signature: s.signature });
          total += 1;
          if (typeof s.slot === "number") maxSeenSlot = maxSeenSlot === null ? s.slot : Math.max(maxSeenSlot, s.slot);
        }

        before = sigs[sigs.length - 1]?.signature ?? before;

        // If checkpoint exists and the oldest in this page is already <= checkpoint, we can stop early.
        const oldestSlot = sigs[sigs.length - 1]?.slot ?? null;
        if (lastProcessedSlot !== null && typeof oldestSlot === "number" && oldestSlot <= lastProcessedSlot) break;
      }

      log.info({ processedSignatures: total, maxSeenSlot }, "backfill complete");
    } catch (err: unknown) {
      if (signal.aborted || isAbortError(err)) {
        log.warn("backfill aborted");
        return;
      }
      log.error({ err }, "backfill crashed");
      throw err;
    } finally {
      rt.backfillRunning = false;
    }
  }

  async startRealtime(programId: string, idl: Idl): Promise<void> {
    const rt = this.getOrCreateRuntime(programId, idl);
    const log = this.log.child({ programId, mode: "realtime" });

    // Ensure progress table exists early.
    await this.ensureStateTable();

    if (rt.realtimeSubId !== null) return;
    if (this.signal().aborted) return;

    const callback: LogsCallback = (logs: Logs, _ctx) => {
      if (this.signal().aborted || this.stopping) return;
      const signature = logs?.signature as string | undefined;
      if (!signature) return;

      // Fire-and-forget; retries handled inside.
      void this.fetchAndProcessSignature({ rt, signature }).catch((err: unknown) => {
        log.error({ err, signature }, "realtime tx processing failed");
      });
    };

    const subId = rt.programKey
      ? this.rpc.connection.onLogs(rt.programKey, callback, "confirmed")
      : this.rpc.connection.onLogs(new PublicKey(programId), callback, "confirmed");

    rt.realtimeSubId = subId;
    log.info({ subId }, "realtime subscription started");
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;

    this.abortController.abort();

    const tasks: Array<Promise<unknown>> = [];
    for (const rt of this.runtimes.values()) {
      if (rt.realtimeSubId !== null) {
        const subId = rt.realtimeSubId;
        rt.realtimeSubId = null;
        tasks.push(
          this.rpc.connection
            .removeOnLogsListener(subId)
            .catch((err: unknown) => this.log.warn({ err, subId, programId: rt.programId }, "remove listener failed")),
        );
      }
    }

    await Promise.all(tasks);
    this.log.warn("engine stopped");
  }
}

