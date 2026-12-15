import { ForgeError } from "@forge/shared";
import type { AIProvider, ProviderId } from "./types";

/**
 * Holds the providers that are configured in this process. Only configured
 * providers are registered; asking for any other id is a NOT_CONFIGURED
 * error — never a silent substitute.
 */
export class ProviderRegistry {
  private readonly providers = new Map<ProviderId, AIProvider>();

  register(provider: AIProvider): this {
    if (!/^[a-z][a-z0-9-]{1,31}$/.test(provider.id)) {
      throw new ForgeError("BAD_REQUEST", `Invalid provider id "${provider.id}".`);
    }
    if (this.providers.has(provider.id)) {
      throw new ForgeError("CONFLICT", `Provider "${provider.id}" is already registered.`);
    }
    this.providers.set(provider.id, provider);
    return this;
  }

  has(id: ProviderId): boolean {
    return this.providers.has(id);
  }

  get(id: ProviderId): AIProvider {
    const provider = this.providers.get(id);
    if (!provider) {
      throw new ForgeError("NOT_CONFIGURED", `AI provider "${id}" is not configured.`, {
        details: { provider: id },
        retryable: false,
      });
    }
    return provider;
  }

  /** Providers in registration order. */
  list(): AIProvider[] {
    return [...this.providers.values()];
  }

  ids(): ProviderId[] {
    return [...this.providers.keys()];
  }
}
