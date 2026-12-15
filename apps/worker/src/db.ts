import pg from "pg";
import { StoreUnavailableError } from "@forge/orchestration";

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

export function createPool(connectionString: string, max: number): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max,
    // Fail fast instead of hanging forever when the database is unreachable.
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    application_name: "forge-worker",
  });
  // Idle-client errors (e.g. the server restarted) must not crash the process.
  pool.on("error", () => undefined);
  return pool;
}

/**
 * Errors that mean "the database is (temporarily) unavailable" rather than
 * "this operation is wrong": connection failures, server shutdown, and
 * serialization/deadlock conflicts. These requeue a session (bounded);
 * anything else is a bug or a constraint violation and fails it.
 */
export function isTransientDbError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") {
    if (code.startsWith("08")) return true; // connection exceptions
    if (["57P01", "57P02", "57P03", "53300", "40001", "40P01"].includes(code)) return true;
    if (["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN"].includes(code)) return true;
  }
  return /Connection terminated|timeout exceeded when trying to connect|Client has encountered a connection error/i.test(error.message);
}

export function wrapDbError(error: unknown): unknown {
  return isTransientDbError(error) ? new StoreUnavailableError("The database is unavailable.", { cause: error }) : error;
}

export async function query<R extends pg.QueryResultRow>(
  db: Pick<pg.Pool | pg.PoolClient, "query">,
  text: string,
  values: unknown[] = [],
): Promise<pg.QueryResult<R>> {
  try {
    return await db.query<R>(text, values);
  } catch (error) {
    throw wrapDbError(error);
  }
}

export async function withTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  let client: pg.PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    throw wrapDbError(error);
  }
  try {
    await query(client, "begin");
    const result = await fn(client);
    await query(client, "commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw wrapDbError(error);
  } finally {
    client.release();
  }
}
