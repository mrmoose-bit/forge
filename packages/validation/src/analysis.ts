import { z } from "zod";
import { list, text } from "./common";
import { PROJECT_CATEGORIES, RUNTIME_KINDS } from "./blueprint";

/**
 * Requirements analysis: the Architect's first, small structured step. It
 * captures what was asked (and what was not said) before the full blueprint
 * is designed, which keeps each model call short and focused.
 */
export const requestAnalysisSchema = z.object({
  summary: text(800),
  category: z.enum(PROJECT_CATEGORIES),
  runtime: z.enum(RUNTIME_KINDS),
  runtimeRationale: text(600),
  coreFeatures: list(text(300), 25, 1),
  technicalRequirements: list(text(300), 25),
  constraints: list(text(300), 15),
  ambiguities: list(
    z.object({
      question: text(400),
      assumption: text(400),
      impact: z.enum(["low", "medium", "high"]),
    }),
    15,
  ),
  complexity: z.enum(["small", "medium", "large"]),
});
export type RequestAnalysis = z.infer<typeof requestAnalysisSchema>;

export function summarizeAnalysis(analysis: RequestAnalysis) {
  return {
    category: analysis.category,
    runtime: analysis.runtime,
    complexity: analysis.complexity,
    coreFeatures: analysis.coreFeatures.length,
    ambiguities: analysis.ambiguities.length,
    highImpactAmbiguities: analysis.ambiguities.filter((a) => a.impact === "high").length,
  };
}
