# AI System

Status: **design** (implementation begins in Milestone 1).

## Goals

* No vendor coupling: orchestration, runtimes and the UI depend on FORGE's
  own `AIProvider` interface only.
* Capabilities are explicit. Models differ in structured output, streaming,
  tool calling, context length and vision; FORGE checks before it relies on one.
* Failures are normalized into `ForgeError` codes so retry and routing
  decisions never parse vendor error strings.
* Keys never leave the server.

## Interface (packages/ai-core)

```ts
interface AIProvider {
  id: ProviderId;                         // "gemini" | "groq" | "ollama" | "mock"
  listModels(signal?): Promise<ModelInfo[]>;
  generate(input: GenerateInput): Promise<GenerateResult>;
  generateStructured<T>(input: StructuredInput<T>): Promise<StructuredResult<T>>;
  stream(input: GenerateInput): AsyncIterable<StreamChunk>;
  checkHealth(signal?): Promise<ProviderHealth>;
}

interface ModelCapabilities {
  structuredOutput: "native-schema" | "json-mode" | "none";
  streaming: boolean;
  toolCalling: boolean;
  vision: boolean;
  contextWindow: number;      // tokens
  maxOutputTokens: number;
}
```

`generateStructured` always validates the result with the caller's Zod schema.
When the model returns invalid JSON or a schema mismatch, the provider-neutral
layer re-prompts with the validation issues (bounded, default 2 corrections)
and finally throws `INVALID_MODEL_OUTPUT`. For models with `structuredOutput:
"none"`, JSON is requested by instruction and extracted defensively.

## Adapters (packages/ai-providers)

| Provider | Transport | Structured output | Notes |
| --- | --- | --- | --- |
| Gemini | REST `generativelanguage.googleapis.com/v1beta` | `responseMimeType: application/json` + `responseSchema` | Default when configured. Key in `x-goog-api-key` header (never a URL query). |
| Groq | OpenAI-compatible REST `api.groq.com/openai/v1` | `response_format: json_object` (json_schema where supported) | Strict rate limits on free tier; honour `retry-after`. |
| Ollama | Local REST `OLLAMA_BASE_URL/api/*` | `format: <json schema>` | Models discovered from `/api/tags`; context window from `/api/show`. |
| Mock | In-process | Scripted | Deterministic tests; never registered in production. |

Each adapter maps native errors to codes:

| Condition | Code | Retryable |
| --- | --- | --- |
| 401/403, missing key | `NOT_CONFIGURED` / `FORBIDDEN` | no |
| 429 | `RATE_LIMITED` (+`retryAfterMs`) | yes |
| 5xx, connection refused | `PROVIDER_UNAVAILABLE` | yes |
| client timeout | `TIMEOUT` | yes |
| AbortSignal | `CANCELLED` | no |
| other 4xx | `PROVIDER_ERROR` | no |

## Reliability

* **Timeouts:** every call has a deadline (`FORGE_AI_REQUEST_TIMEOUT_MS`),
  combined with the caller's `AbortSignal`.
* **Retries:** exponential backoff with jitter, only for retryable codes,
  bounded by `FORGE_AI_MAX_RETRIES`; `retry-after` honoured. Streams are not
  retried after the first chunk.
* **Usage tracking:** input/output tokens, latency and outcome per call are
  recorded on `agent_executions` (structured summary, not raw prompts).

## Model selection & routing

Resolution order for a request from agent role `R`:

1. The user's explicit selection for the session (provider + model).
2. The user's per-role override in `provider_preferences.role_overrides[R]`.
3. The user's default provider/model.
4. `FORGE_DEFAULT_PROVIDER`, else Gemini if configured, else the first
   configured provider.

The router checks the chosen model satisfies the task's requirements (e.g.
structured output, minimum context window). If an **explicitly selected**
provider is unavailable or unsuitable, the call fails with an actionable
error — FORGE never silently switches it. Automatic fallback applies only to
levels 3–4 and is recorded on the execution record.

If no provider is configured, the UI shows the setup screen instead of a
prompt box.

## Secrets

* Keys live in server-only environment variables (`GEMINI_API_KEY`,
  `GROQ_API_KEY`). Nothing prefixed `NEXT_PUBLIC_` ever holds a secret.
* The logger redacts credential-like keys and token-shaped values.
* Generated applications never receive platform keys (sandbox env is
  constructed from an allow-list; see SANDBOX_SECURITY.md).
* Bring-your-own-key (later): encrypted at rest with a KMS/Vault-held key,
  decrypted only inside the worker, never readable through RLS.
