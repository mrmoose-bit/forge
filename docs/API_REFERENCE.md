# API Reference

All endpoints return the envelope:

```json
{ "ok": true,  "data": { … }, "requestId": "…" }
{ "ok": false, "error": { "code": "NOT_FOUND", "message": "…", "details": { … } }, "requestId": "…" }
```

`x-request-id` is echoed (or generated) on every response. Authentication is
the Supabase session cookie. Error codes: `BAD_REQUEST 400`, `UNAUTHENTICATED
401`, `FORBIDDEN 403`, `NOT_FOUND 404`, `CONFLICT 409`, `VALIDATION_FAILED 422`,
`RATE_LIMITED 429`, `INTERNAL 500`, `PROVIDER_ERROR 502`,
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

### Auth
Email/password via server actions on `/login` and `/signup`; sign-out from the
Studio sidebar; `GET /auth/callback?code=…` completes email confirmation.

## Planned

| Milestone | Endpoint |
| --- | --- |
| M1 | `GET /api/ai/providers`, `GET /api/ai/providers/:id/health`, `GET/PUT /api/ai/preferences` |
| M2 | `POST /api/projects/:id/generations`, `GET /api/generations/:id`, `GET /api/generations/:id/events` (SSE), `POST /api/generations/:id/cancel`, `GET /api/projects/:id/blueprint` |
| M3 | `GET /api/projects/:id/files`, `GET /api/projects/:id/files/*path`, `GET /api/projects/:id/versions`, `POST /api/projects/:id/versions/:v/restore` |
| M4 | `GET /api/sandboxes/:id/logs`, `GET /api/sandboxes/:id/preview`, `DELETE /api/sandboxes/:id` |

Generation and AI endpoints will be rate limited per user.
