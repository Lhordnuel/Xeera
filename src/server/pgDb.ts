import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";
import type { DbParam, RunResult, XeeraDb } from "./db";

const { Pool, types } = pg;
type PoolClient = pg.PoolClient;

// Supabase/Postgres returns timestamptz/timestamp as Date objects and bigint/
// numeric as strings. Xeera's domain layer works with ISO strings and numbers
// (matching the SQLite driver), so normalise at the driver boundary.
function isoFromPg(value: string): string {
  const normalized = value.includes("T") ? value : value.replace(" ", "T");
  const withZone = /[+-]\d{2}$/.test(normalized) ? `${normalized}:00` : normalized;
  const date = new Date(withZone);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}
types.setTypeParser(1184, isoFromPg); // timestamptz
types.setTypeParser(1114, (value) => isoFromPg(`${value}+00`)); // timestamp without tz
types.setTypeParser(20, (value) => Number(value)); // int8 (COUNT(*))
types.setTypeParser(1700, (value) => Number(value)); // numeric

/**
 * Translate the small SQLite-flavoured SQL dialect used across the services
 * into Postgres SQL:
 *  - `?` placeholders → `$1..$n` (outside string literals)
 *  - `rowid` → `seq` (a bigserial tiebreaker column added in migration 0003)
 *  - `json_extract(col, '$.key')` → `(col->>'key')`
 *  - scalar `MAX(a, b)` → `GREATEST(a, b)`
 */
export function toPgSql(sql: string): string {
  let out = sql
    .replace(/\browid\b/g, "seq")
    .replace(/json_extract\(([^,()]+),\s*'\$\.([A-Za-z0-9_]+)'\)/g, "($1->>'$2')")
    .replace(/\bMAX\(([^()]+),\s*([^()]+)\)/gi, "GREATEST($1, $2)");
  let index = 0;
  let result = "";
  let inString = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (ch === "'") {
      // Handle escaped single quotes inside SQL string literals ('').
      if (inString && out[i + 1] === "'") {
        result += "''";
        i += 1;
        continue;
      }
      inString = !inString;
      result += ch;
    } else if (ch === "?" && !inString) {
      index += 1;
      result += `$${index}`;
    } else {
      result += ch;
    }
  }
  return result;
}

function isInvalidUuidError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "22P02");
}

function pgParam(value: DbParam): string | number | boolean | null {
  if (value === undefined || value === null) return null;
  return value;
}

/**
 * Postgres driver for the hosted Supabase database. Uses a connection pool and
 * AsyncLocalStorage-backed transactions so the same `db.transaction(async () =>
 * …)` code path works without threading a transaction client through services.
 */
export class PostgresDb implements XeeraDb {
  readonly dialect = "postgres" as const;
  private readonly pool: InstanceType<typeof Pool>;
  private readonly txStore = new AsyncLocalStorage<PoolClient>();

  constructor(connectionString: string, options: { max?: number } = {}) {
    const isLocal = /@(localhost|127\.0\.0\.1|\[::1\])/.test(connectionString);
    this.pool = new Pool({
      connectionString,
      max: options.max ?? (Number(process.env.XEERA_DB_POOL_MAX ?? 8) || 8),
      ssl: isLocal || /sslmode=disable/.test(connectionString) ? undefined : { rejectUnauthorized: false },
      connectionTimeoutMillis: 15_000,
      idleTimeoutMillis: 30_000,
      allowExitOnIdle: true,
    });
    this.pool.on("error", (error) => {
      console.error("[xeera] postgres pool error", error instanceof Error ? error.message : error);
    });
  }

  private executor(): PoolClient | InstanceType<typeof Pool> {
    return this.txStore.getStore() ?? this.pool;
  }

  async run(sql: string, ...params: DbParam[]): Promise<RunResult> {
    const result = await this.executor().query(toPgSql(sql), params.map(pgParam));
    return { changes: result.rowCount ?? 0, lastInsertRowid: 0 };
  }

  async get<T = Record<string, unknown>>(sql: string, ...params: DbParam[]): Promise<T | undefined> {
    try {
      const result = await this.executor().query(toPgSql(sql), params.map(pgParam));
      return result.rows[0] as T | undefined;
    } catch (error) {
      // A malformed UUID in a lookup behaves like "not found", as it does on SQLite.
      if (isInvalidUuidError(error)) return undefined;
      throw error;
    }
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: DbParam[]): Promise<T[]> {
    try {
      const result = await this.executor().query(toPgSql(sql), params.map(pgParam));
      return result.rows as T[];
    } catch (error) {
      if (isInvalidUuidError(error)) return [];
      throw error;
    }
  }

  async transaction<T>(fn: () => T | Promise<T>): Promise<T> {
    if (this.txStore.getStore()) return await fn();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await this.txStore.run(client, fn);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore rollback failures
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
