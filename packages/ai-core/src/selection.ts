import { ForgeError } from "@forge/shared";
import type { ProviderRegistry } from "./registry";
import type { ProviderId } from "./types";

export interface SelectionRequest {
  /** Provider chosen for this request. When set it is binding. */
  provider?: ProviderId | undefined;
  /** Model chosen for this request; requires `provider`. */
  model?: string | undefined;
}

export interface SelectionDefaults {
  /** The user's saved preference (provider_preferences). Binding when set. */
  userPreference?: { provider?: ProviderId | undefined; model?: string | undefined } | undefined;
  /** Operator default (FORGE_DEFAULT_PROVIDER). Binding when set. */
  defaultProvider?: ProviderId | undefined;
  /** Order used only when nothing was chosen by anyone. */
  providerOrder?: ProviderId[] | undefined;
}

export type SelectionSource = "explicit" | "user-preference" | "configured-default" | "first-configured";

export interface ResolvedSelection {
  provider: ProviderId;
  model: string;
  source: SelectionSource;
}

/**
 * Decide which provider and model serve a request.
 *
 * Precedence: explicit request → user preference → operator default →
 * first configured provider. Any level that NAMES a provider is binding: if
 * that provider is not configured the result is an error, never another
 * provider. There is no failure-based fallback here; a failing call is
 * reported to the caller (automatic fallback is out of scope for M1 and must
 * be opt-in when added).
 */
export function resolveSelection(
  registry: ProviderRegistry,
  request: SelectionRequest = {},
  defaults: SelectionDefaults = {},
): ResolvedSelection {
  if (request.model && !request.provider) {
    throw new ForgeError("BAD_REQUEST", "A model can only be selected together with its provider.", { retryable: false });
  }

  let provider: ProviderId | undefined;
  let source: SelectionSource;
  if (request.provider) {
    provider = request.provider;
    source = "explicit";
  } else if (defaults.userPreference?.provider) {
    provider = defaults.userPreference.provider;
    source = "user-preference";
  } else if (defaults.defaultProvider) {
    provider = defaults.defaultProvider;
    source = "configured-default";
  } else {
    const order = defaults.providerOrder ?? registry.ids();
    provider = order.find((id) => registry.has(id)) ?? registry.ids()[0];
    source = "first-configured";
    if (!provider) {
      throw new ForgeError("NOT_CONFIGURED", "No AI provider is configured.", { retryable: false });
    }
  }

  // Throws NOT_CONFIGURED for a named-but-unconfigured provider (no substitution).
  const instance = registry.get(provider);

  const preferenceModel =
    defaults.userPreference?.provider === provider ? defaults.userPreference.model : undefined;
  const model = request.model ?? preferenceModel ?? instance.defaultModel;
  if (!model) {
    throw new ForgeError("NOT_CONFIGURED", `No model is selected or configured for provider "${provider}".`, {
      details: { provider },
      retryable: false,
    });
  }
  return { provider, model, source };
}
