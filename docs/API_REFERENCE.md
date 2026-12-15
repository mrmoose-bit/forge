# API Reference

All endpoints return the envelope:

```json
{ "ok": true,  "data": { … }, "requestId": "…" }
{ "ok": false, "error": { "code": "NOT_FOUND", "message": "…", "details": { … } }, "requestId": "…" }
```

`x-request-id` is echoed (or generated) on every response. Authentication is
the Supabase session cookie. Error codes: `BAD_REQUEST 400`, `UNAUTHENTICATED
401`, `FORBIDDEN 403`, `NOT_FOUND 404`, `CONFLICT 409`, `VALIDATION_FAILED 422`,
`MODEL_NOT_FOUND 400`, `RATE_LIMITED 429`, `INTERNAL 500`, `PROVIDER_ERROR 502`,
`INVALID_CREDENTIALS 502`,
`INVALID_MODEL_OUTPUT 502`, `NOT_CONFIGURED 503`, `PROVIDER_UNAVAILABLE 503`,
`TIMEOUT 504`.

## Implemented

### `GET /api/health`
Public. Liveness and configuration readiness (names only, never values).
```json
{ "status": "ok", "platformReady": true, "aiReady": false,
  "checks": [{ "id": "supabase", "ready": true, "required": true }, …] }
```

### `GET /api/projects`
List the caller's projects (most recently updated first, max 200).

### `POST /api/projects`
Body `{ "name": string(1..120), "description"?: string(..2000), "projectType"?: "web"|"3d"|"simulation"|"data"|"hybrid"|null }` → `{ project }`.

### `GET /api/projects/:projectId`
→ `{ project }`; `404` for missing *or* not-owned ids.

### `PATCH /api/projects/:projectId`
Body: any of `name`, `description`, `projectType` (at least one) → `{ project }`.

### `DELETE /api/projects/:projectId?confirm=true`
Permanently deletes the project and everything under it. Without
`confirm=true` → `400`.

### `GET /api/ai/providers`
Signed in. All built-in providers with `configured`, `defaultModel`,
`features` and the env variable *names* that configure them. Also returns the
user's saved `preference` and the effective `selection` (or `selectionError`,
e.g. `NOT_CONFIGURED`). Never returns keys.

### `GET /api/ai/providers/:providerId/health`
Signed in; shares the per-user `provider:check` limit (default 20/min). Makes a real, token-free metadata request.
```json
{ "health": { "provider": "ollama", "status": "ok" | "degraded" | "unavailable",
  "latencyMs": 12, "message": "…", "errorCode"?: "INVALID_CREDENTIALS",
  "defaultModel"?: "llama3.2", "defaultModelAvailable"?: true } }
```
Unknown provider → `404`; known but unconfigured → `503 NOT_CONFIGURED`.

### `GET /api/ai/providers/:providerId/models`
Signed in; same `provider:check` limit. Live model list with per-model
`capabilities` (`contextWindow`/`maxOutputTokens` when the provider reports them).

### `GET /api/ai/preferences` · `PUT /api/ai/preferences`
Body `{ "provider": "gemini"|"groq"|"ollama"|null, "model"?: string|null }`.
A model requires a provider. Saving an unconfigured provider → `503
NOT_CONFIGURED`. The preference is binding (see AI_SYSTEM.md §4).

### Generations (M2)

All generation endpoints require a session cookie. Ownership is checked on
every call (RLS plus explicit `created_by`/project filters). Ids that do not
exist **or** belong to someone else both return `404`.

| Method & path | Limit bucket | Result |
| --- | --- | --- |
| `POST /api/projects/:projectId/generations` | `generation:start` (20/h) | `{ session }` (state `QUEUED`) |
| `GET /api/projects/:projectId/generations` | `generation:read` (600/min) | `{ sessions }` (newest first, ≤ 20) |
| `GET /api/generations/:sessionId` | read | `{ session }` |
| `GET /api/generations/:sessionId/blueprint` | read | `{ blueprint: { id, version, blueprint } \| null }` (re-validated on read) |
| `GET /api/generations/:sessionId/plan` | read | `{ plan: { id, version, plan } \| null }` |
| `GET /api/generations/:sessionId/tasks` | read | `{ tasks }` in execution order |
| `GET /api/generations/:sessionId/events?after=0&limit=200` (limit 1–500) | read | `{ events, nextAfter }` |
| `GET /api/generations/:sessionId/events/stream` | `generation:action` (30/min) | Server-Sent Events |
| `POST /api/generations/:sessionId/cancel` | action | `{ session }`; terminal session → `409` |
| `POST /api/generations/:sessionId/approve` | action | `{ session }`; only in `WAITING_FOR_APPROVAL`, else `409` |

**Start body** (strict, unknown keys rejected):
```json
{ "prompt": "string(10..20000)", "provider"?: "gemini|groq|ollama", "model"?: "string (requires provider)",
  "reviewBlueprint"?: false }
```
The provider/model is resolved **at start**: explicit choice, then the
user's saved preference, then the operator default. It is stored on the
session and is binding for every call. An unconfigured explicit provider →
`503 NOT_CONFIGURED`, and an invalid body → `422`. A second active session on
the same project → `409 CONFLICT`.

**Session view**: `id, projectId, prompt, state, status (queued|running|waiting|ready|failed|cancelled),
provider, model, selectionSource, reviewBlueprint, approvedAt, cancelRequested,
attempt, maxAttempts, blueprintId, planId, cancelRequestedAt, error {code,message,stage,retryable,details?}, lastEventSeq,
createdAt, startedAt, finishedAt, updatedAt`. Lease and worker internals are never returned.

**SSE stream** frames:
```
retry: 3000
event: session    data: { session }            (initial snapshot and after changes)
id: 7
event: progress   data: { seq, type, level, message, data, createdAt }
event: end        data: { state }              (after the terminal event; stream closes)
event: notice     data: { message }            (server-side read error; stream closes, client reconnects)
: keep-alive
```
Resume with the standard `Last-Event-ID` header (or `?after=`). The stream
closes after ~120s, and `EventSource` reconnects automatically from the last id.

### Rate limiting

Limits are per user and enforced in Postgres (`consume_rate_limit`), so
they hold across any number of web instances and the worker. Exceeding one
returns `429 RATE_LIMITED` with `retry-after` (seconds) and
`details: { limit, retryAfterMs }`. If the limiter itself is unavailable,
requests **fail closed** (`500`). Model calls made by the worker consume a
separate `ai:calls` budget (200/h); exhaustion fails the session with
`RATE_LIMITED`. All limits are configurable (see ENVIRONMENT.md).

### Auth
Email/password via server actions on `/login` and `/signup`; sign-out from the
Studio sidebar; `GET /auth/callback?code=…` completes email confirmation.

## Planned

| Milestone | Endpoint |
| --- | --- |
| M3 | `GET /api/projects/:id/files`, `GET /api/projects/:id/files/*path`, `GET /api/projects/:id/versions`, `POST /api/projects/:id/versions/:v/restore` |
| M4 | `GET /api/sandboxes/:id/logs`, `GET /api/sandboxes/:id/preview`, `DELETE /api/sandboxes/:id` |
