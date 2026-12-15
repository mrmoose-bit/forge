# AI System

Status: **implemented (Milestone 1)**: provider contract, Gemini, Groq and
Ollama adapters, registry, selection, reliability layer, structured output,
provider API and settings page. Since M2 the orchestrator
([GENERATION_PIPELINE.md](GENERATION_PIPELINE.md)) is the main consumer: it
calls `generateStructured` with the session's stored selection, so the
no-silent-switching rule also holds for background work.

## 1. Architecture

```
apps/web ── lib/ai.ts ──► AIService (packages/ai-core)
                            │  resolveSelection()   explicit → user pref → operator default → first configured
                            │  capability checks    streaming / structured / context window
                            │  callWithPolicy()     deadline + cancellation + bounded retries
                            │  streamWithPolicy()   idle deadline, retry only before first chunk
                            │  generateStructuredWith()  JSON → Zod → bounded corrections
                            ▼
                         ProviderRegistry ──► AIProvider (interface)
                                                ├── GeminiProvider  (@google/genai)      packages/ai-providers
                                                ├── GroqProvider    (groq-sdk)
                                                └── OllamaProvider  (HTTP via fetch)
```

* **`@forge/ai-core`** holds the contract and all provider-neutral behaviour
  and has no vendor dependencies. `@forge/ai-core/testing` exports a scripted
  `MockProvider` for tests; production code never registers it.
* **`@forge/ai-providers`** contains the vendor-specific code and nothing else.
  Each adapter performs **one** network attempt per call and translates native
  requests, responses and errors. `createAIService(env)` registers only the
  configured providers.
* Callers use `AIService` and never import an adapter.

## 2. The contract

```ts
interface AIProvider {
  id: string;                      // open string: new providers need no core change
  label: string;
  features: ProviderFeatures;      // what the ADAPTER implements
  defaultModel: string | undefined;
  generate(input: GenerateInput): Promise<GenerateResult>;
  stream(input: GenerateInput): AsyncIterable<StreamEvent>;   // {type:"text"} … {type:"done", usage}
  generateStructured<S extends ZodType>(input: StructuredInput<S>): Promise<StructuredResult<output<S>>>;
  listModels(signal?): Promise<ModelInfo[]>;   // live, with per-model limits where reported
  checkHealth(signal?): Promise<ProviderHealth>;
}
```

`GenerateInput`: `messages` (system/user/assistant), `model?`, `temperature?`,
`maxOutputTokens?`, `responseFormat?` (`text` | `json` with optional JSON
Schema), `signal?`. `GenerateResult`: `text`, `provider`, `model`,
`finishReason` (`stop`/`length`/`content_filter`/`other`), `usage?`
(`inputTokens`/`outputTokens`/`totalTokens`, only what the provider reports).

## 3. Capabilities

Capabilities are reported for what FORGE **actually implements**, intersected
with what the provider reports for each model. Unknown limits stay
`undefined`; they are never guessed.

| | Gemini | Groq | Ollama |
| --- | --- | --- | --- |
| Text generation | ✔ | ✔ | ✔ |
| Streaming | ✔ (SSE) | ✔ (SSE) | ✔ (NDJSON) |
| Structured output | **native-schema**: `responseMimeType: application/json` + `responseJsonSchema` | **json-mode**: `response_format: json_object`, schema in instructions | **native-schema**: `format: <JSON Schema>` (Ollama ≥ 0.5) |
| Context window / max output | from `models.list` (`inputTokenLimit`/`outputTokenLimit`) | `context_window` / `max_completion_tokens` from `/models` when returned | `*.context_length` from `/api/show` |
| Usage | prompt / candidates + thoughts / total | prompt / completion / total (stream: `x_groq.usage`) | `prompt_eval_count` / `eval_count` |
| Health check (no tokens used) | `models.get(defaultModel)` | `models.retrieve(defaultModel)` | `/api/version` + `/api/tags` |
| Tool calling | ✘ not implemented | ✘ | ✘ (model support is read from `/api/show` but not used) |
| Vision | ✘ not implemented | ✘ | ✘ |

In every mode, FORGE validates structured output with Zod before returning it.

## 4. Choosing a provider and model

Precedence for each request (`resolveSelection`):

1. **Explicit**: `selection: { provider, model? }` on the request.
2. **User preference**: `provider_preferences` row, set at *Studio → AI providers*.
3. **Operator default**: `FORGE_DEFAULT_PROVIDER`.
4. **First configured** in the order Gemini → Groq → Ollama (only when nobody chose anything).

The model comes from the request, else from the user preference (only if it
names the same provider), else the provider's configured default
(`GEMINI_MODEL`, `GROQ_MODEL`, `OLLAMA_MODEL`).

**No silent switching.** A level that names a provider is binding. If that
provider is not configured, the result is `NOT_CONFIGURED`. If it fails at
runtime, the error is returned to the caller. There is no failure-based
fallback; if one is ever added it must be opt-in, and it is out of scope for M1.
Tests in `ai-core/src/service.test.ts` assert that the other providers receive
zero calls.

Capability requirements can be attached to a request (`requirements:
{ streaming, structuredOutput, minContextWindow }`). Unmet or unverifiable
requirements fail with `UNSUPPORTED` before any tokens are spent.

## 5. Errors

All failures are `ProviderError` (a `ForgeError`), with client-safe `details`
(`provider`, `model`) and log-only `diagnostics` (upstream status and message,
attempts). Credentials never appear in either.

| Situation | Code | HTTP | Retried |
| --- | --- | --- | --- |
| Provider not configured / no model set | `NOT_CONFIGURED` | 503 | no |
| Key rejected (401/403, Gemini 400 `API_KEY_INVALID`, Groq `invalid_api_key`) | `INVALID_CREDENTIALS` | 502 | no |
| Unknown / decommissioned / not-pulled model | `MODEL_NOT_FOUND` | 400 | no |
| 429 / quota | `RATE_LIMITED` (+`retryAfterMs` from `Retry-After` or Gemini `RetryInfo`) | 429 | yes, if wait ≤ 20 s |
| Deadline exceeded, 408/504 | `TIMEOUT` | 504 | yes |
| 5xx, connection refused/reset, Ollama not running | `PROVIDER_UNAVAILABLE` | 503 | yes (streams: only before the first chunk) |
| Capability missing or unverifiable | `UNSUPPORTED` | 400 | no |
| JSON invalid after corrections, or truncated | `INVALID_MODEL_OUTPUT` | 502 | no |
| Caller aborted | `CANCELLED` | 499 | no |
| Other 4xx, blocked prompt, malformed response | `PROVIDER_ERROR` | 502 | no |

## 6. Reliability

* **Deadline:** each attempt runs under `FORGE_AI_REQUEST_TIMEOUT_MS`, merged
  with the caller's `AbortSignal`. The deadline wins even if an adapter
  ignores its signal. For streams it is an *idle* deadline, reset on each chunk.
* **Retries:** only `RATE_LIMITED`, `TIMEOUT` and `PROVIDER_UNAVAILABLE`, at
  most `FORGE_AI_MAX_RETRIES` times, with exponential backoff and jitter.
  `Retry-After` is honoured; a wait over 20 s fails fast. Credentials,
  malformed requests, missing models and cancellations are never retried.
* **SDK retries are disabled** (Gemini `retryOptions.attempts = 1`, Groq
  `maxRetries = 0`), so retry behaviour is the same for every provider and
  never multiplies.
* **Streams:** a failure after text has been delivered is raised as
  interrupted (`details.interrupted: true`) and is not restarted. Breaking out
  of a stream closes the connection; cleanup is bounded even if an adapter hangs.
* **Structured output:** at most 3 corrections (default 1). Truncated output
  (`finishReason: length`) is not re-prompted. Transport errors are not
  counted as corrections.

## 7. Configuration and secrets

See [ENVIRONMENT.md](ENVIRONMENT.md). In short:

* Keys are read from server-only environment variables, at runtime. A
  production build with canary keys was searched: no key appears in the browser
  bundles or the compiled server output, and the vendor SDKs are not bundled
  for the browser.
* `/api/ai/*` responses carry ids, models, features and statuses, never keys.
* The logger redacts key-like fields and token-shaped strings. `ai.call` log
  records carry provider, model, operation, outcome, latency, usage and error
  code, but no prompt content.
* Users cannot store credentials in M1. `provider_preferences` holds only
  provider and model names. Bring-your-own-key will need encrypted storage
  (ADR-007).

### Setting up each provider

**Gemini:** create a key in Google AI Studio and set `GEMINI_API_KEY`.
Optionally set `GEMINI_MODEL`; the default is Google's rolling alias
`gemini-flash-latest`. The key is sent in the `x-goog-api-key` header, never
in a URL.

**Groq:** create a key in the Groq console and set `GROQ_API_KEY`. Optionally
set `GROQ_MODEL`; the default is `openai/gpt-oss-20b`. Free-tier rate limits
are low, and FORGE surfaces them as `RATE_LIMITED` with the server's
`retry-after`.

**Ollama:** install Ollama, run `ollama serve`, pull a model
(`ollama pull qwen2.5-coder`), then set `OLLAMA_BASE_URL=http://127.0.0.1:11434`
and `OLLAMA_MODEL=qwen2.5-coder`. There is no built-in default model. Health
checks explain when the server is unreachable or the model is not pulled.

Then open **Studio → AI providers** and use *Check connection*. It makes a
real metadata request that consumes no tokens.

## 8. Adding a provider

1. Create `packages/ai-providers/src/<name>.ts` implementing `AIProvider`
   (extending `BaseProvider` gives you `generateStructured` for free). Do one
   network attempt per call, honour `input.signal`, and map native errors to
   `ProviderError` codes (`errorFromHttpStatus` covers the common cases).
2. Set `features` to what your adapter really implements.
3. Register it in `createProviders()` behind its configuration, add a
   descriptor in `describeProviders()`, and add its variables to
   `@forge/shared/env`.
4. Add adapter tests with `scriptedFetch` (see `gemini.test.ts`) and a block
   in `tests/live/providers.live.test.ts`.

No change to `ai-core`, the service or the selection logic is needed. A test
(`service.test.ts`, "accepts a new provider…") registers a provider written
directly against the interface to prove it.

## 9. Tests

* `pnpm test`: deterministic. Adapters run their real SDK code against
  scripted HTTP via an injected `fetch`. No keys or network needed.
* `pnpm test:live`: **opt-in** smoke tests against real providers, each
  skipped unless configured. They make small billable requests and are never
  part of CI.

## 10. Known limitations

* Groq structured output uses JSON mode rather than `json_schema` (which only
  some Groq models support), so the schema is enforced by validation and
  correction rather than by decoding.
* Gemini's newest structured-output field (`responseJsonSchema`) is used
  through the SDK's default API version. Successful generation against live
  Gemini, Groq and Ollama has **not** been verified in the build environment
  (no keys; Groq's and Ollama's hosts are unreachable). Run `pnpm test:live`
  after configuring keys.
* The rate limit on health and model endpoints is per process.
* Default models are configuration, not guarantees: vendors retire models.
  Health checks report a missing default model as `degraded`.

## Real-model validation (`pnpm validate:real`)

`apps/worker/src/validation/real-model.ts` runs the M2 pipeline end to end
against a real Gemini model, using the production wiring (`runtime.ts`):
adapter, `AIService` policy, orchestrator limits, Postgres store, worker and
queue. Every verdict comes from data read back from the database and
validated again.

```bash
FORGE_VALIDATION_DATABASE_URL=postgresql://…  GEMINI_API_KEY=…  pnpm validate:real --out ./real-model-report [--only A,B,C,F1,…]
```

* The database must be **disposable** with migrations applied (for example a
  `supabase/postgres` container). The run creates users, projects and
  sessions there.
* Scenarios: A (full-stack web architecture), B (3D experience), C (revision
  of A's project). Failures: F1 (corrupted output, corrected), F2 (invalid
  blueprint after all corrections), F3 (deadline shorter than a real call),
  F4 (unreachable endpoint), F4b (endpoint that never answers), F5 (cancel
  during a real request) and F6 (worker SIGKILL and recovery).
* F1/F2 wrap the real provider and corrupt responses it really returned;
  the report labels them as fault-injected.
* Bounded: about 30 model requests for a full run.
* Output: `report.json` (statistics, independent checks, per-call tokens and
  latency), the persisted blueprints and plans, and a log.
* `FORGE_VALIDATION_SELFTEST_GEMINI_URL` points the adapter at a fake
  endpoint, to debug the harness itself. Self-test reports are marked and
  say nothing about model quality.

