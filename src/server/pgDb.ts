import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";
import type { DbParam, RunResult, XeeraDb } from "./db";

const { Pool, Client, types } = pg;
type Queryable = { query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }> };
type ClientInstance = InstanceType<typeof Client>;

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
    // Hyperdrive can return empty results for unqualified `SELECT *` with parameters;
    // fully qualify the table and column list (works identically on Postgres).
    .replace(/\bSELECT \* FROM ([A-Za-z_][A-Za-z0-9_]*)/gi, (_match, table: string) => `SELECT ${table}.* FROM public.${table}`)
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

export interface PostgresDbOptions {
  max?: number;
  /** false disables TLS (e.g. Cloudflare Hyperdrive's local tunnel). */
  ssl?: boolean;
  /**
   * Use one lazily-connected pg.Client instead of a pg.Pool. Required inside
   * Cloudflare Workers (pg.Pool does not establish connections there); the Node
   * server keeps using the pool for concurrency.
   */
  singleConnection?: boolean;
}

/**
 * Postgres driver for the hosted Supabase database. Uses a connection pool on
 * Node and a single client per request in Cloudflare Workers. Transactions are
 * AsyncLocalStorage-backed so the same `db.transaction(async () => …)` code
 * path works without threading a transaction client through services.
 */
export class PostgresDb implements XeeraDb {
  readonly dialect = "postgres" as const;
  private readonly pool: InstanceType<typeof Pool> | null;
  private readonly connectionString: string;
  private readonly sslConfig: false | { rejectUnauthorized: boolean } | undefined;
  private readonly singleConnection: boolean;
  private readonly max: number;
  private client: ClientInstance | null = null;
  private connecting: Promise<ClientInstance> | null = null;
  private readonly txStore = new AsyncLocalStorage<Queryable>();

  constructor(connectionString: string, options: PostgresDbOptions = {}) {
    this.connectionString = connectionString;
    const isLocal = /@(localhost|127\.0\.0\.1|\[::1\]|hyperdrive\.local)/.test(connectionString);
    this.sslConfig = options.ssl === false || isLocal || /sslmode=disable/.test(connectionString)
      ? undefined
      : { rejectUnauthorized: false };
    this.max = options.max ?? (Number(process.env.XEERA_DB_POOL_MAX ?? 8) || 8);
    this.singleConnection = Boolean(options.singleConnection);
    if (this.singleConnection) {
      this.pool = null;
    } else {
      this.pool = new Pool({
        connectionString,
        max: this.max,
        ssl: this.sslConfig,
        connectionTimeoutMillis: 15_000,
        idleTimeoutMillis: 30_000,
        allowExitOnIdle: true,
      });
      this.pool.on("error", (error) => {
        console.error("[xeera] postgres pool error", error instanceof Error ? error.message : error);
      });
    }
  }

  private async single(): Promise<ClientInstance> {
    if (this.client) return this.client;
    if (!this.connecting) {
      const client = new Client({
        connectionString: this.connectionString,
        ssl: this.sslConfig,
        connectionTimeoutMillis: 15_000,
      });
      client.on("error", (error: Error) => {
        console.error("[xeera] postgres client error", error.message);
        if (this.client === client) this.client = null;
      });
      this.connecting = client
        .connect()
        .then(() => {
          this.client = client;
          this.connecting = null;
          return client;
        })
        .catch((error) => {
          this.connecting = null;
          try {
            void client.end();
          } catch {
            // ignore
          }
          throw error;
        });
    }
    return this.connecting;
  }

  private async executor(): Promise<Queryable> {
    const tx = this.txStore.getStore();
    if (tx) return tx;
    if (this.singleConnection) return this.single();
    return this.pool!;
  }

  async run(sql: string, ...params: DbParam[]): Promise<RunResult> {
    const result = await (await this.executor()).query(toPgSql(sql), params.map(pgParam));
    return { changes: result.rowCount ?? 0, lastInsertRowid: 0 };
  }

  async get<T = Record<string, unknown>>(sql: string, ...params: DbParam[]): Promise<T | undefined> {
    try {
      const result = await (await this.executor()).query(toPgSql(sql), params.map(pgParam));
      return result.rows[0] as T | undefined;
    } catch (error) {
      // A malformed UUID in a lookup behaves like "not found", as it does on SQLite.
      if (isInvalidUuidError(error)) return undefined;
      throw error;
    }
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: DbParam[]): Promise<T[]> {
    try {
      const result = await (await this.executor()).query(toPgSql(sql), params.map(pgParam));
      return result.rows as T[];
    } catch (error) {
      if (isInvalidUuidError(error)) return [];
      throw error;
    }
  }

  async transaction<T>(fn: () => T | Promise<T>): Promise<T> {
    if (this.txStore.getStore()) return await fn();
    if (this.singleConnection) {
      const client = await this.single();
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
      }
    }
    const client = await this.pool!.connect();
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
    if (this.client) {
      const client = this.client;
      this.client = null;
      try {
        await client.end();
      } catch {
        // ignore
      }
    }
    if (this.pool) await this.pool.end();
  }
}
