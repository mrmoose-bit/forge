import type { GenerationSessionState, Logger } from "@forge/shared";
import type { InterruptReason, Orchestrator, RunOutcome, SessionErrorInfo, SessionRun } from "@forge/orchestration";
import type { Pool } from "./db";
import { PgEventPublisher, PgSessionStore } from "./pg-store";
import { claimNext, heartbeat, recoverAbandoned, requeue, type ClaimedSession } from "./queue";

export interface WorkerOptions {
  pool: Pool;
  orchestrator: Pick<Orchestrator, "run">;
  workerId: string;
  concurrency: number;
  pollIntervalMs: number;
  leaseSeconds: number;
  heartbeatMs: number;
  sessionTimeoutMs: number;
  /** How often abandoned sessions are swept (default: every lease period / 2). */
  recoveryIntervalMs?: number;
  logger: Logger;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * Database-backed job runner. `concurrency` independent loops each claim one
 * session at a time, run it through the orchestrator under a lease, and keep
 * the lease alive with heartbeats that double as the cancellation channel.
 */
export class Worker {
  private readonly stopController = new AbortController();
  private readonly active = new Map<string, { abort: (reason: InterruptReason) => void; done: Promise<RunOutcome> }>();
  private loops: Promise<void>[] = [];
  private lastRecovery = 0;

  constructor(private readonly options: WorkerOptions) {}

  start(): void {
    this.options.logger.info("worker.started", {
      workerId: this.options.workerId,
      concurrency: this.options.concurrency,
      leaseSeconds: this.options.leaseSeconds,
    });
    for (let i = 0; i < this.options.concurrency; i++) this.loops.push(this.loop(i));
  }

  /** Graceful shutdown: stop claiming, interrupt running sessions (they are requeued), wait. */
  async stop(): Promise<void> {
    this.stopController.abort();
    for (const run of this.active.values()) run.abort("shutdown");
    await Promise.allSettled([...this.active.values()].map((r) => r.done));
    await Promise.allSettled(this.loops);
    this.options.logger.info("worker.stopped", { workerId: this.options.workerId });
  }

  private get stopping(): boolean {
    return this.stopController.signal.aborted;
  }

  private async loop(slot: number): Promise<void> {
    const log = this.options.logger.child({ slot });
    while (!this.stopping) {
      try {
        await this.maybeRecover();
        const claimed = await claimNext(this.options.pool, this.options.workerId, this.options.leaseSeconds);
        if (!claimed) {
          await this.sleep(this.options.pollIntervalMs);
          continue;
        }
        await this.process(claimed);
      } catch (error) {
        // Database unreachable or similar: back off and keep going.
        log.error("worker.loop_error", { error });
        await this.sleep(Math.min(this.options.pollIntervalMs * 5, 15_000));
      }
    }
  }

  private async maybeRecover(): Promise<void> {
    const interval = this.options.recoveryIntervalMs ?? (this.options.leaseSeconds * 1000) / 2;
    if (Date.now() - this.lastRecovery < interval) return;
    this.lastRecovery = Date.now();
    const result = await recoverAbandoned(this.options.pool);
    if (result.requeued.length || result.failed.length) this.options.logger.warn("worker.recovered", { ...result });
  }

  /** Run one claimed session to an outcome. Exposed for tests. */
  async process(claimed: ClaimedSession): Promise<RunOutcome> {
    const { record, leaseToken } = claimed;
    const log = this.options.logger.child({ sessionId: record.id, attempt: record.attempt });
    const controller = new AbortController();
    let reason: InterruptReason | undefined;
    const abort = (r: InterruptReason) => {
      if (reason) return;
      reason = r;
      controller.abort(new Error(r));
    };
    const store = new PgSessionStore(this.options.pool, record.id, record.projectId, leaseToken);
    const run: SessionRun = {
      session: record,
      store,
      events: new PgEventPublisher(this.options.pool, record.id, leaseToken),
      signal: controller.signal,
      interruptReason: () => reason,
    };

    const watcher = this.watch(record.id, leaseToken, abort, log);
    const done = (async () => {
      try {
        if (!claimed.ownerVerified) {
          // Defense in depth: the session's creator must still own the project.
          await failForbidden(store, record.state);
          return { kind: "failed", error: FORBIDDEN(record.state) } satisfies RunOutcome;
        }
        return await this.options.orchestrator.run(run);
      } finally {
        watcher.stop();
      }
    })();
    this.active.set(record.id, { abort, done });
    try {
      const outcome = await done;
      log.info("worker.session_finished", { outcome: outcome.kind });
      if (outcome.kind === "interrupted") {
        const requeued = await requeue(this.options.pool, record.id, leaseToken, outcome.reason).catch((error) => {
          log.error("worker.requeue_failed", { error });
          return false;
        });
        if (!requeued) log.warn("worker.requeue_skipped", { note: "lease expired or database unavailable; recovery will handle it" });
      }
      return outcome;
    } finally {
      this.active.delete(record.id);
    }
  }

  /**
   * Heartbeat + cancellation + deadline for one run. If heartbeats keep
   * failing until the lease would have expired, the run is aborted as
   * lease-lost: another worker may legitimately own the session by then.
   */
  private watch(sessionId: string, leaseToken: string, abort: (r: InterruptReason) => void, log: Logger) {
    let lastOk = Date.now();
    const leaseMs = this.options.leaseSeconds * 1000;
    const beat = setInterval(() => {
      heartbeat(this.options.pool, sessionId, leaseToken, this.options.leaseSeconds)
        .then((result) => {
          if (!result.held) return abort("lease-lost");
          lastOk = Date.now();
          if (result.cancelRequested) abort("cancel");
        })
        .catch((error) => {
          log.warn("worker.heartbeat_failed", { error });
          if (Date.now() - lastOk > leaseMs - this.options.heartbeatMs) abort("lease-lost");
        });
    }, this.options.heartbeatMs);
    const deadline = setTimeout(() => abort("timeout"), this.options.sessionTimeoutMs);
    return {
      stop: () => {
        clearInterval(beat);
        clearTimeout(deadline);
      },
    };
  }

  private sleep(ms: number): Promise<void> {
    const signal = this.stopController.signal;
    if (this.options.sleep) return this.options.sleep(ms, signal);
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  }
}

const FORBIDDEN = (stage: GenerationSessionState): SessionErrorInfo => ({
  code: "FORBIDDEN",
  message: "The session's creator does not own this project.",
  stage,
  retryable: false,
});

async function failForbidden(store: PgSessionStore, state: GenerationSessionState): Promise<void> {
  await store.transition("FAILED", {
    error: FORBIDDEN(state),
    events: [{ type: "session.failed", level: "error", message: "Ownership check failed; the session was not processed.", data: { code: "FORBIDDEN" } }],
  });
}
