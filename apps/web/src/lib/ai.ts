import "server-only";
import type { AIService } from "@forge/ai-core";
import { createAIService, describeProviders, type ProviderDescriptor } from "@forge/ai-providers";
import { serverEnv } from "./env";
import { logger } from "./logger";

let service: AIService | undefined;

/**
 * Process-wide AI service. Provider keys are read here, on the server, and
 * never leave it: responses only carry provider ids, models and statuses.
 */
export function aiService(): AIService {
  service ??= createAIService(serverEnv(), {
    onCall: (record) => logger().info("ai.call", { ...record }),
  });
  return service;
}

export function providerDescriptors(): ProviderDescriptor[] {
  return describeProviders(serverEnv());
}

export function isKnownProvider(id: string): id is ProviderDescriptor["id"] {
  return providerDescriptors().some((d) => d.id === id);
}
