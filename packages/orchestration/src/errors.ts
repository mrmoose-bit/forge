/** This worker no longer holds the session's lease; it must stop writing. */
export class LeaseLostError extends Error {
  constructor(message = "The session lease was lost.") {
    super(message);
    this.name = "LeaseLostError";
  }
}

/** The user requested cancellation; no further stage may start. */
export class CancellationRequestedError extends Error {
  constructor(message = "Cancellation was requested.") {
    super(message);
    this.name = "CancellationRequestedError";
  }
}

/** Database or other infrastructure failure: transient, the session is requeued. */
export class StoreUnavailableError extends Error {
  constructor(message = "The session store is unavailable.", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StoreUnavailableError";
  }
}

/** The session's own state makes it impossible to continue (not transient). */
export class InvalidSessionError extends Error {
  constructor(
    message: string,
    readonly code: "NOT_CONFIGURED" | "FORBIDDEN" | "CONFLICT" | "INTERNAL" = "INTERNAL",
  ) {
    super(message);
    this.name = "InvalidSessionError";
  }
}
