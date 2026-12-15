import type { SessionRecord } from "@forge/orchestration";
import { RUNNING_SESSION_STATES, isSessionState } from "@forge/shared";
import { query, withTransaction, type Pool } from "./db";
import { appendEvent } from "./pg-store";

export interface ClaimedSession {
  record: SessionRecord;
  leaseToken: string;
  /** False when the session's creator no longer owns the project. */
  ownerVerified: boolean;
}

interface SessionRow {
  id: string;
  project_id: string;
  created_by: string;
  prompt: string;
  state: string;
  provider: string | null;
  model: string | null;
  review_blueprint: boolean;
  approved_at: Date | null;
  cancel_requested: boolean;
  blueprint_id: string | null;
  plan_id: string | null;
  attempt_count: number;
  max_attempts: number;
  lease_token: string;
  owner_ok: boolean | null;
}

const RUNNING = RUNNING_SESSION_STATES.map((s) => `'${s}'`).join(", ");

/**
 * Claim the oldest claimable session, atomically.
 *
 * `FOR UPDATE SKIP LOCKED` lets concurrent workers pick different rows
 * without blocking, and the lease columns are written in the same statement,
 * so no two workers can ever hold the same session: a second worker either
 * skips the locked row or, after the first commits, sees a live lease and
 * does not match it.
 */
export async function claimNext(pool: Pool, workerId: string, leaseSeconds: number): Promise<ClaimedSession | null> {
  const { rows } = await query<SessionRow>(
    pool,
    `with candidate as (
       select s.id
         from public.generation_sessions s
        where (s.state = 'QUEUED'
               or (s.state = 'WAITING_FOR_APPROVAL' and (s.approved_at is not null or s.cancel_requested)))
          and (s.lease_expires_at is null or s.lease_expires_at < now())
          and s.attempt_count < s.max_attempts
        order by s.created_at
        limit 1
        for update skip locked
     )
     update public.generation_sessions s
        set lease_token = gen_random_uuid(),
            locked_by = $1,
            lease_expires_at = now() + make_interval(secs => $2),
            heartbeat_at = now(),
            attempt_count = s.attempt_count + 1
       from candidate
      where s.id = candidate.id
     returning s.id, s.project_id, s.created_by, s.prompt, s.state, s.provider, s.model, s.review_blueprint,
               s.approved_at, s.cancel_requested, s.blueprint_id, s.plan_id, s.attempt_count, s.max_attempts,
               s.lease_token,
               (select p.owner_id = s.created_by from public.projects p where p.id = s.project_id) as owner_ok`,
    [workerId, leaseSeconds],
  );
  const row = rows[0];
  if (!row) return null;
  if (!isSessionState(row.state)) throw new Error(`Unknown session state ${row.state}.`);
  return {
    leaseToken: row.lease_token,
    ownerVerified: row.owner_ok === true,
    record: {
      id: row.id,
      projectId: row.project_id,
      userId: row.created_by,
      prompt: row.prompt,
      state: row.state,
      provider: row.provider,
      model: row.model,
      reviewBlueprint: row.review_blueprint,
      approvedAt: row.approved_at ? row.approved_at.toISOString() : null,
      cancelRequested: row.cancel_requested,
      blueprintId: row.blueprint_id,
      planId: row.plan_id,
      attempt: row.attempt_count,
      maxAttempts: row.max_attempts,
    },
  };
}

export type HeartbeatResult = { held: true; cancelRequested: boolean } | { held: false };

/** Extend the lease (fenced) and report whether cancellation was requested. */
export async function heartbeat(pool: Pool, sessionId: string, leaseToken: string, leaseSeconds: number): Promise<HeartbeatResult> {
  const { rows } = await query<{ cancel_requested: boolean }>(
    pool,
    `update public.generation_sessions
        set lease_expires_at = now() + make_interval(secs => $3), heartbeat_at = now()
      where id = $1 and lease_token = $2
      returning cancel_requested`,
    [sessionId, leaseToken, leaseSeconds],
  );
  return rows[0] ? { held: true, cancelRequested: rows[0].cancel_requested } : { held: false };
}

/**
 * Give a session back after an interruption (shutdown, database outage).
 * Running sessions return to QUEUED (allowed recovery transition) so another
 * attempt can resume them; waiting/queued sessions just drop the lease.
 */
export async function requeue(pool: Pool, sessionId: string, leaseToken: string, reason: string): Promise<boolean> {
  return withTransaction(pool, async (client) => {
    const { rows } = await query<{ state: string; attempt_count: number; max_attempts: number }>(
      client,
      "select state, attempt_count, max_attempts from public.generation_sessions where id = $1 and lease_token = $2 for update",
      [sessionId, leaseToken],
    );
    const row = rows[0];
    if (!row) return false;
    if ((RUNNING_SESSION_STATES as readonly string[]).includes(row.state)) {
      await query(client, "update public.generation_sessions set state = 'QUEUED' where id = $1", [sessionId]);
    } else {
      await query(
        client,
        "update public.generation_sessions set lease_token = null, locked_by = null, lease_expires_at = null where id = $1",
        [sessionId],
      );
    }
    await appendEvent(client, sessionId, {
      type: "session.requeued",
      level: "warn",
      message: `Work was interrupted (${reason}); the session will be retried (attempt ${row.attempt_count} of ${row.max_attempts} used).`,
      data: { reason, stage: row.state, attempt: row.attempt_count, maxAttempts: row.max_attempts },
    });
    return true;
  });
}

export interface RecoveryResult {
  requeued: string[];
  failed: string[];
}

/**
 * Abandoned-session recovery. A session whose lease expired (its worker
 * crashed, was killed, or lost the database) is requeued while attempts
 * remain, and failed explicitly once they are exhausted — never retried
 * forever. Safe to run from every worker concurrently (SKIP LOCKED).
 */
export async function recoverAbandoned(pool: Pool, batch = 20): Promise<RecoveryResult> {
  return withTransaction(pool, async (client) => {
    const { rows } = await query<{ id: string; state: string; attempt_count: number; max_attempts: number }>(
      client,
      `select id, state, attempt_count, max_attempts
         from public.generation_sessions
        where (state in (${RUNNING}) and lease_expires_at < now())
           or (state = 'QUEUED' and attempt_count >= max_attempts
               and (lease_expires_at is null or lease_expires_at < now()))
        order by lease_expires_at nulls first
        limit $1
        for update skip locked`,
      [batch],
    );
    const result: RecoveryResult = { requeued: [], failed: [] };
    for (const row of rows) {
      if (row.attempt_count < row.max_attempts && row.state !== "QUEUED") {
        await query(client, "update public.generation_sessions set state = 'QUEUED' where id = $1", [row.id]);
        await appendEvent(client, row.id, {
          type: "session.recovered",
          level: "warn",
          message: `The worker processing this session stopped responding during ${row.state}; it was requeued.`,
          data: { stage: row.state, attempt: row.attempt_count, maxAttempts: row.max_attempts },
        });
        result.requeued.push(row.id);
      } else {
        const error = {
          code: "WORKER_INTERRUPTED",
          message: `Processing was interrupted ${row.attempt_count} time(s); giving up after ${row.max_attempts} attempts.`,
          stage: row.state,
          retryable: true,
        };
        await query(client, "update public.generation_sessions set state = 'FAILED', error = $2 where id = $1", [
          row.id,
          JSON.stringify(error),
        ]);
        await appendEvent(client, row.id, {
          type: "session.failed",
          level: "error",
          message: error.message,
          data: { code: error.code, stage: row.state, attempts: row.attempt_count },
        });
        result.failed.push(row.id);
      }
    }
    return result;
  });
}
