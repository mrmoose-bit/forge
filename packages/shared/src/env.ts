import { z } from "zod";

/**
 * Environment configuration.
 *
 * Split into PUBLIC values (safe to ship to the browser, prefixed NEXT_PUBLIC_)
 * and SERVER values (secrets, never imported by client components).
 * Every variable is optional at parse time: FORGE must boot and render an
 * actionable setup screen when configuration is missing, rather than crash
 * or pretend features work. Use `getConfigStatus()` to report readiness.
 */
const optionalString = z
  .string()
  .trim()
  .transform((v) => (v === "" ? undefined : v))
  .optional();

const optionalUrl = optionalString.pipe(z.url().optional());

export const publicEnvSchema = z.object({
  NEXT_PUBLIC_SUPABASE_URL: optionalUrl,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: optionalString,
  NEXT_PUBLIC_APP_URL: optionalUrl,
});

export const serverEnvSchema = publicEnvSchema.extend({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  SUPABASE_SERVICE_ROLE_KEY: optionalString,
  GEMINI_API_KEY: optionalString,
  GEMINI_MODEL: optionalString,
  GROQ_API_KEY: optionalString,
  GROQ_MODEL: optionalString,
  OLLAMA_BASE_URL: optionalUrl,
  OLLAMA_MODEL: optionalString,
  FORGE_DEFAULT_PROVIDER: z.enum(["gemini", "groq", "ollama"]).optional(),
  FORGE_AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600_000).default(60_000),
  FORGE_AI_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  // Shared (database-backed) rate limits, per user.
  FORGE_RATE_LIMIT_GENERATIONS_PER_HOUR: z.coerce.number().int().min(1).max(10_000).default(20),
  FORGE_RATE_LIMIT_AI_CALLS_PER_HOUR: z.coerce.number().int().min(1).max(100_000).default(200),
  FORGE_RATE_LIMIT_PROVIDER_CHECKS_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(20),
  FORGE_RATE_LIMIT_SESSION_ACTIONS_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(30),
  FORGE_RATE_LIMIT_READS_PER_MINUTE: z.coerce.number().int().min(1).max(100_000).default(600),
});

/**
 * Worker-only configuration (apps/worker). DATABASE_URL is a direct Postgres
 * connection (Supabase: the "postgres" connection string); it is a secret
 * and is never used by the web app.
 */
export const workerEnvSchema = serverEnvSchema.extend({
  DATABASE_URL: z.string().trim().min(1, "DATABASE_URL is required for the worker."),
  FORGE_WORKER_ID: optionalString,
  FORGE_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  FORGE_WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(60_000).default(1000),
  FORGE_WORKER_LEASE_SECONDS: z.coerce.number().int().min(10).max(600).default(60),
  FORGE_WORKER_HEARTBEAT_MS: z.coerce.number().int().min(500).max(60_000).default(5000),
  FORGE_SESSION_TIMEOUT_MS: z.coerce.number().int().min(10_000).max(3_600_000).default(900_000),
  FORGE_AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(1024).max(65_536).default(16_384),
});
export type WorkerEnv = z.infer<typeof workerEnvSchema>;

export function parseWorkerEnv(source: Record<string, string | undefined>): WorkerEnv {
  const result = workerEnvSchema.safeParse(source);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((i) => i.path.join(".")))].join(", ");
    throw new Error(`Invalid worker configuration for: ${fields}`);
  }
  const env = result.data;
  if (env.FORGE_WORKER_HEARTBEAT_MS * 3 > env.FORGE_WORKER_LEASE_SECONDS * 1000) {
    throw new Error("Invalid worker configuration for: FORGE_WORKER_HEARTBEAT_MS (must be at most a third of the lease).");
  }
  return env;
}

export type PublicEnv = z.infer<typeof publicEnvSchema>;
export type ServerEnv = z.infer<typeof serverEnvSchema>;

export function parseServerEnv(source: Record<string, string | undefined>): ServerEnv {
  const result = serverEnvSchema.safeParse(source);
  if (!result.success) {
    const fields = result.error.issues.map((i) => i.path.join(".")).join(", ");
    // Names only — never echo values, which may be secrets.
    throw new Error(`Invalid environment configuration for: ${fields}`);
  }
  return result.data;
}

export function parsePublicEnv(source: Record<string, string | undefined>): PublicEnv {
  const result = publicEnvSchema.safeParse(source);
  if (!result.success) {
    const fields = result.error.issues.map((i) => i.path.join(".")).join(", ");
    throw new Error(`Invalid public environment configuration for: ${fields}`);
  }
  return result.data;
}

export interface ConfigCheck {
  id: string;
  label: string;
  ready: boolean;
  required: boolean;
  /** Environment variable names involved — names only, never values. */
  variables: string[];
  help: string;
}

export interface ConfigStatus {
  /** True when everything required to run the platform is configured. */
  platformReady: boolean;
  /** True when at least one AI provider is configured. */
  aiReady: boolean;
  checks: ConfigCheck[];
}

export function getConfigStatus(env: ServerEnv): ConfigStatus {
  const supabase = Boolean(env.NEXT_PUBLIC_SUPABASE_URL && env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
  const checks: ConfigCheck[] = [
    {
      id: "supabase",
      label: "Supabase (database & auth)",
      ready: supabase,
      required: true,
      variables: ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY"],
      help: "Create a Supabase project (or run `supabase start` locally), apply supabase/migrations, then copy the API URL and anon key into apps/web/.env.local.",
    },
    {
      id: "gemini",
      label: "Google Gemini",
      ready: Boolean(env.GEMINI_API_KEY),
      required: false,
      variables: ["GEMINI_API_KEY", "GEMINI_MODEL"],
      help: "Create an API key in Google AI Studio and set GEMINI_API_KEY (server-side only).",
    },
    {
      id: "groq",
      label: "Groq",
      ready: Boolean(env.GROQ_API_KEY),
      required: false,
      variables: ["GROQ_API_KEY", "GROQ_MODEL"],
      help: "Create an API key in the Groq console and set GROQ_API_KEY (server-side only).",
    },
    {
      id: "ollama",
      label: "Ollama (local models)",
      ready: Boolean(env.OLLAMA_BASE_URL),
      required: false,
      variables: ["OLLAMA_BASE_URL", "OLLAMA_MODEL"],
      help: "Install Ollama, pull a model (e.g. `ollama pull qwen2.5-coder`), then set OLLAMA_BASE_URL=http://127.0.0.1:11434 and OLLAMA_MODEL to the model name.",
    },
  ];
  const aiReady = checks.some((c) => ["gemini", "groq", "ollama"].includes(c.id) && c.ready);
  return { platformReady: supabase, aiReady, checks };
}
