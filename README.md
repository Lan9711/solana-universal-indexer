# Solana Universal Indexer 🧬⚡️

**A production-minded, schema-on-demand Solana indexer that decodes on-chain instructions and serves them through a safe, flexible SQL-backed API.**

---

## 1) Title & Abstract

**Solana Universal Indexer** is a lightweight backend pipeline that ingests Solana program activity from an RPC node, decodes instructions via Anchor IDL, writes the results into PostgreSQL using a dynamic schema strategy, and exposes a query API designed for safety (SQL injection protection) and operational resilience (retry/backoff, cold start backfill, graceful shutdown).

---

## 2) Features

- **Dynamic Schema (IDL → PostgreSQL tables) 🧩**
  - Includes an IDL-to-PostgreSQL schema generator (`src/db/idlParser.ts`) that can *ensure tables exist* for both:
    - **Accounts**: `${program}_account_${AccountName}`
    - **Instructions**: `${program}_ix_${InstructionName}`
  - Instruction tables include core indexing columns by default: `id`, `tx_signature`, `block_time`, `slot`.

- **Exponential Backoff with Full Jitter (RPC resilience) ⏳**
  - RPC requests are retried with **exponential backoff + full jitter** and a strict cap (`src/indexer/rpcClient.ts`), tuned for real-world Solana RPC conditions (rate limits, timeouts, transient 5xx).

- **Cold Start & Real-time Backfill (no missing history) 🧊➡️🔥**
  - The indexing engine implements a **cold-start backfill** by paging signatures backward and then processing them **chronologically** (`src/indexer/engine.ts`).
  - Real-time ingestion uses `onLogs` subscription and processes tx signatures as they arrive, with retries handled internally.

- **Graceful Shutdown (SIGINT/SIGTERM) 🧯**
  - Coordinated shutdown via `AbortController`, stops indexer work, closes HTTP server, and drains PostgreSQL cleanly (`src/index.ts`).

- **Advanced SQL API with Injection Protection 🛡️**
  - `GET /api/:programName/instructions/:ixName`
    - Advanced filtering via query-string fields (e.g. `?user=...&amount=...`), plus pagination (`limit`, `offset`).
  - `GET /api/:programName/stats/:ixName`
    - Fast aggregate counts with optional time window.
  - Injection defenses include:
    - **Strict identifier allowlist** (`^[A-Za-z_][A-Za-z0-9_]*$`) for tables/fields
    - **Quoted identifiers** for SQL identifiers
    - **Parameterized placeholders** (`$1`, `$2`, …) for values
    - **Schema introspection** (`information_schema.columns`) to reject unknown fields
    - All implemented in `src/api/routes.ts`.

---

## 3) Architectural Overview

At a high level, the system is a streaming pipeline:

```text
Solana RPC Node
  ├─ (1) fetch signatures / subscribe logs
  │
  ├─ (2) fetch full transactions (with retries + backoff)
  │
  ├─ (3) decode program instructions (Anchor BorshCoder via IDL)
  │
  ├─ (4) write into PostgreSQL (dynamic table per instruction)
  │       └─ (state checkpoint: indexer_state.last_processed_slot)
  │
  └─ (5) query via HTTP API (/api/…)
```

**Data flow in practice:**

- **RPC → Decoder**
  - The RPC client (`src/indexer/rpcClient.ts`) provides retry + backoff wrappers around `getTransaction` / `getSignaturesForAddress` etc.
  - The decoder (`src/indexer/decoder.ts`) uses Anchor’s `BorshCoder` to decode instruction data and converts it into JSON-safe values.

- **Decoder → Engine**
  - The engine (`src/indexer/engine.ts`) extracts instructions for a target program from each transaction, decodes them, and prepares parameterized inserts.

- **Engine → PostgreSQL**
  - Instruction rows are inserted into `public."${program}_ix_${instruction}"`.
  - Progress is tracked in `indexer_state(program_id, last_processed_slot)` and updated **inside the same DB transaction** as the data write.

---

## 4) Setup and Running Instructions

### One-command start with Docker Compose 🐳

The recommended way to run the full stack is Docker Compose:

```bash
docker-compose up -d
```

This will start:

- **PostgreSQL 16** on `localhost:5432`
- **API service** on `localhost:3000`

### Environment variables (`.env`) 🔐

Copy the example file and adjust as needed:

```bash
cp .env.example .env
```

Supported variables (validated at startup in `src/config.ts`):

- `PORT` (default: `3000`)
- `DATABASE_URL` (required)
  - Example: `postgres://postgres:postgres@localhost:5432/solana_indexer`
- `RPC_URL` (required)
  - Example: `https://api.mainnet-beta.solana.com`
- `LOG_LEVEL` (default: `info`)
- `LOG_PRETTY` (`true|false`, default: `false`)

### Health check ✅

```bash
curl http://localhost:3000/api/health
```

Expected shape:

```json
{
  "ok": true,
  "db": { "ok": true },
  "indexer": { "running": true, "startedAt": "...", "lastTickAt": "..." },
  "uptimeSec": 123
}
```

---

## 5) API Query Examples

> Base URL: `http://localhost:3000`

### A) `GET /api/:programName/instructions/:ixName` 📦

Query the instruction table (dynamic) with pagination and safe filtering.

Example request (curl):

```bash
curl "http://localhost:3000/api/my_program/instructions/transfer?limit=2&offset=0&user=7Yk7...&amount=1000"
```

Example response shape:

```json
{
  "ok": true,
  "table": "my_program_ix_transfer",
  "count": 2,
  "rows": [
    {
      "id": 123,
      "tx_signature": "5YpB...",
      "block_time": 1712345678,
      "slot": 267890123,
      "user": "7Yk7...",
      "amount": 1000
    }
  ]
}
```

Notes:

- Only **known columns** (from `information_schema.columns`) can be filtered.
- Field names must match `^[A-Za-z_][A-Za-z0-9_]*$`.
- Values are always passed as **SQL parameters** (never string-concatenated).
- `limit` is capped to `1..10000`; `offset` is validated.

### B) `GET /api/:programName/stats/:ixName` 📊

Fetch an aggregate count for an instruction table, optionally within a time window.

Example request:

```bash
curl "http://localhost:3000/api/my_program/stats/transfer?start_time=1710000000&end_time=1720000000"
```

Example response shape:

```json
{
  "ok": true,
  "table": "my_program_ix_transfer",
  "start_time": 1710000000,
  "end_time": 1720000000,
  "count": 424242
}
```

---

## 6) Key Architectural Decisions and Trade-offs

> This section is written from an operational backend perspective: correctness first, then flexibility, then performance.

### Decision 1 — Why PostgreSQL + native `pg` instead of Prisma/TypeORM? 🧠

We chose **PostgreSQL** as the storage engine and the **native `pg` client** as the database access layer because the system’s core requirement is **Dynamic Schema**:

- **Schema is derived from Anchor IDL at runtime** (accounts + instruction args), which implies:
  - Potentially many tables
  - Evolving shapes across programs and versions
  - A need to *introspect and validate* columns dynamically

ORMs like Prisma/TypeORM excel when you have a **static, pre-modeled schema**. In a universal indexer, that assumption breaks quickly:

- You would either:
  - Generate ORM models continuously (complex build pipelines, migrations, codegen synchronization), or
  - Collapse everything into a generic JSON blob (losing typeable columns and query ergonomics)

Using raw `pg` gives us:

- **Precise control** over identifier quoting, parameter binding, transaction boundaries
- **Low-level primitives** to implement a safe “SQL builder” while still supporting flexible filtering
- A straightforward path to support **schema-on-demand table creation** without fighting ORM constraints

### Decision 2 — Why write `indexer_state` and business rows in the same DB transaction? 🔒

Indexing is fundamentally about **exactly-once semantics for progress**, even when the world is messy:

- container restarts
- process crashes
- SIGTERM from orchestrators
- RPC flakiness / timeouts
- partial writes

The engine writes:

- decoded instruction rows **and**
- the progress checkpoint (`indexer_state.last_processed_slot`)

**inside a single PostgreSQL transaction** (`BEGIN … COMMIT`).

This is critical because it enforces **atomicity**:

- If the transaction commits, we have both:
  - the data
  - the checkpoint proving it’s safe to move forward
- If anything fails, the transaction rolls back, so on restart we will:
  - reprocess the same region, but never advance state without data being durable

In other words: **no “checkpoint ahead of data”** and no “data written but checkpoint missing” ambiguity.

### Trade-off — Real-time polling / WebSocket subscriptions can drop events; backfill is the safety net 🧊

Solana RPC real-time mechanisms (polling or `onLogs` websockets) can miss events due to:

- transient network issues
- websocket disconnects
- RPC provider hiccups
- rate limiting under load

Relying exclusively on real-time streams risks **silent data gaps**—the worst failure mode for an indexer.

To address this, the engine includes a **Cold Start / Backfill** mechanism:

- It pages historical signatures, filters by checkpoint (`last_processed_slot`), and processes in deterministic order.
- This turns real-time ingestion into an “optimization,” while **backfill is the correctness layer**.

The result is a pragmatic design:

- **Real-time** for low-latency ingestion
- **Backfill** for completeness and recovery

---

## Appendix: Quick URLs 🔗

- `GET /` → service info
- `GET /api/health` → health probe
- `GET /api/:programName/instructions/:ixName` → instruction rows query
- `GET /api/:programName/stats/:ixName` → instruction count stats

