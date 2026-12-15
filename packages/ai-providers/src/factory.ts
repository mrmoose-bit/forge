import { AIService, ProviderRegistry, type AIProvider, type CallRecord, type ProviderFeatures, type ProviderId } from "@forge/ai-core";
import type { ServerEnv } from "@forge/shared/env";
import { GEMINI_DEFAULT_MODEL, GeminiProvider } from "./gemini";
import { GROQ_DEFAULT_MODEL, GroqProvider } from "./groq";
import { OllamaProvider } from "./ollama";

/** Built-in providers, in default-selection order. */
export const BUILTIN_PROVIDER_IDS = ["gemini", "groq", "ollama"] as const;
export type BuiltinProviderId = (typeof BUILTIN_PROVIDER_IDS)[number];

export interface ProviderDescriptor {
  id: BuiltinProviderId;
  label: string;
  configured: boolean;
  /** Names of the env vars that configure it — never their values. */
  variables: string[];
  defaultModel: string | undefined;
  features: ProviderFeatures;
}

type ProviderEnv = Pick<
  ServerEnv,
  "GEMINI_API_KEY" | "GEMINI_MODEL" | "GROQ_API_KEY" | "GROQ_MODEL" | "OLLAMA_BASE_URL" | "OLLAMA_MODEL"
>;

export interface FactoryOptions {
  /** Injected for tests. */
  fetch?: typeof fetch;
}

/**
 * Instantiate only the providers whose configuration is present. A missing
 * or broken provider never prevents the others from registering.
 */
export function createProviders(env: ProviderEnv, options: FactoryOptions = {}): AIProvider[] {
  const f = options.fetch ? { fetch: options.fetch } : {};
  const providers: AIProvider[] = [];
  if (env.GEMINI_API_KEY) providers.push(new GeminiProvider({ apiKey: env.GEMINI_API_KEY, defaultModel: env.GEMINI_MODEL, ...f }));
  if (env.GROQ_API_KEY) providers.push(new GroqProvider({ apiKey: env.GROQ_API_KEY, defaultModel: env.GROQ_MODEL, ...f }));
  if (env.OLLAMA_BASE_URL) providers.push(new OllamaProvider({ baseUrl: env.OLLAMA_BASE_URL, defaultModel: env.OLLAMA_MODEL, ...f }));
  return providers;
}

export function createProviderRegistry(env: ProviderEnv, options: FactoryOptions = {}): ProviderRegistry {
  const registry = new ProviderRegistry();
  for (const provider of createProviders(env, options)) registry.register(provider);
  return registry;
}

/** Static, secret-free description of every built-in provider (configured or not). */
export function describeProviders(env: ProviderEnv): ProviderDescriptor[] {
  const features = (structuredOutput: ProviderFeatures["structuredOutput"]): ProviderFeatures => ({
    streaming: true,
    structuredOutput,
    toolCalling: false,
    vision: false,
  });
  return [
    {
      id: "gemini",
      label: "Google Gemini",
      configured: Boolean(env.GEMINI_API_KEY),
      variables: ["GEMINI_API_KEY", "GEMINI_MODEL"],
      defaultModel: env.GEMINI_MODEL ?? GEMINI_DEFAULT_MODEL,
      features: features("native-schema"),
    },
    {
      id: "groq",
      label: "Groq",
      configured: Boolean(env.GROQ_API_KEY),
      variables: ["GROQ_API_KEY", "GROQ_MODEL"],
      defaultModel: env.GROQ_MODEL ?? GROQ_DEFAULT_MODEL,
      features: features("json-mode"),
    },
    {
      id: "ollama",
      label: "Ollama",
      configured: Boolean(env.OLLAMA_BASE_URL),
      variables: ["OLLAMA_BASE_URL", "OLLAMA_MODEL"],
      defaultModel: env.OLLAMA_MODEL,
      features: features("native-schema"),
    },
  ];
}

export interface AIServiceConfig extends ProviderEnv {
  FORGE_DEFAULT_PROVIDER?: ProviderId | undefined;
  FORGE_AI_REQUEST_TIMEOUT_MS: number;
  FORGE_AI_MAX_RETRIES: number;
}

export function createAIService(
  env: AIServiceConfig,
  options: FactoryOptions & { onCall?: (record: CallRecord) => void; registry?: ProviderRegistry } = {},
): AIService {
  return new AIService({
    registry: options.registry ?? createProviderRegistry(env, options),
    policy: { timeoutMs: env.FORGE_AI_REQUEST_TIMEOUT_MS, maxRetries: env.FORGE_AI_MAX_RETRIES },
    defaults: { defaultProvider: env.FORGE_DEFAULT_PROVIDER, providerOrder: [...BUILTIN_PROVIDER_IDS] },
    ...(options.onCall ? { onCall: options.onCall } : {}),
  });
}
