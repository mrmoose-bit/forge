import { z } from "zod";
import { addIssues, duplicateIds, issuesOf, list, refId, text, unknownRefs, type Issue } from "./common";

/**
 * FORGE architecture blueprint.
 *
 * A blueprint is a validated *specification* of an application, produced
 * before any code exists. It is data only: nothing in it is ever executed,
 * evaluated or used as a command. Later milestones read it to generate code
 * through allow-listed templates and dependency policies.
 *
 * Two layers:
 * - `BlueprintDraft` — what the Architect model writes (the design).
 * - `Blueprint` — the persisted document: `schemaVersion` + system-authored
 *   `metadata` (original request, generator, timestamps) + the draft. The
 *   model never writes metadata, so the "original request" is always the
 *   user's real prompt, not the model's paraphrase.
 */
export const BLUEPRINT_SCHEMA_VERSION = 1;

export const RUNTIME_KINDS = ["web", "3d", "simulation", "data", "hybrid"] as const;
export type RuntimeKind = (typeof RUNTIME_KINDS)[number];

export const PROJECT_CATEGORIES = [
  "productivity",
  "game",
  "visualization",
  "education",
  "commerce",
  "social",
  "content",
  "developer-tool",
  "data-analysis",
  "simulation",
  "creative",
  "utility",
  "other",
] as const;

// ---------------------------------------------------------------------------
// Runtime-specific configuration (extensible discriminated union)
// ---------------------------------------------------------------------------

export const webRuntimeSchema = z.object({
  kind: z.literal("web"),
  appStyle: z.enum(["single-page", "multi-page", "dashboard", "landing", "tool"]),
  routing: z.enum(["none", "client"]),
  offlineCapable: z.boolean().optional(),
});

export const threeDRuntimeSchema = z.object({
  kind: z.literal("3d"),
  sceneDescription: text(1000),
  cameraModel: z.enum(["orbit", "first-person", "third-person", "fixed", "top-down", "free"]),
  objects: list(z.object({ id: refId, name: text(80), description: text(300), animated: z.boolean().optional() }), 40),
  assets: list(
    z.object({
      id: refId,
      name: text(80),
      kind: z.enum(["model", "texture", "audio", "procedural"]),
      description: text(300),
    }),
    40,
  ),
  physics: z.boolean(),
  targetFps: z.number().int().min(15).max(240).optional(),
});

export const simulationRuntimeSchema = z.object({
  kind: z.literal("simulation"),
  model: text(1000),
  timeStep: z.object({
    mode: z.enum(["fixed", "variable", "event-driven"]),
    seconds: z.number().positive().max(86_400).optional(),
  }),
  deterministic: z.boolean(),
  entities: list(z.object({ id: refId, name: text(80), description: text(300) }), 40, 1),
  parameters: list(
    z.object({
      id: refId,
      name: text(80),
      description: text(300),
      unit: text(30).optional(),
      defaultValue: z.union([z.number(), z.string().max(100), z.boolean()]).optional(),
      userAdjustable: z.boolean(),
    }),
    60,
  ),
  outputs: list(text(200), 20),
});

export const dataRuntimeSchema = z.object({
  kind: z.literal("data"),
  sources: list(
    z.object({
      id: refId,
      name: text(80),
      format: z.enum(["csv", "json", "api", "manual", "generated"]),
      description: text(300),
    }),
    20,
    1,
  ),
  transformations: list(text(300), 30),
  visualizations: list(
    z.object({
      id: refId,
      title: text(120),
      chartType: z.enum(["line", "bar", "area", "scatter", "pie", "table", "heatmap", "map", "metric", "other"]),
      source: refId,
      description: text(300),
    }),
    30,
  ),
});

/** A single runtime part of a hybrid experience (any non-hybrid runtime). */
export const runtimePartSchema = z.discriminatedUnion("kind", [
  webRuntimeSchema,
  threeDRuntimeSchema,
  simulationRuntimeSchema,
  dataRuntimeSchema,
]);

export const hybridRuntimeSchema = z.object({
  kind: z.literal("hybrid"),
  primary: z.enum(["web", "3d", "simulation", "data"]),
  parts: list(runtimePartSchema, 4, 2),
  integration: text(1000),
});

export const runtimeSchema = z.discriminatedUnion("kind", [
  webRuntimeSchema,
  threeDRuntimeSchema,
  simulationRuntimeSchema,
  dataRuntimeSchema,
  hybridRuntimeSchema,
]);
export type RuntimeConfig = z.infer<typeof runtimeSchema>;

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

export const identitySchema = z.object({
  name: text(80),
  description: text(1000),
  category: z.enum(PROJECT_CATEGORIES),
  primaryPurpose: text(500),
  targetExperience: text(500),
  targetUsers: list(text(200), 10),
});

export const architectureSchema = z.object({
  pattern: text(300),
  subsystems: list(
    z.object({
      id: refId,
      name: text(80),
      responsibility: text(400),
      dependsOn: list(refId, 20),
    }),
    30,
    1,
  ),
  data: z.object({
    storage: z.enum(["none", "memory", "local-storage", "indexeddb", "file", "remote-api", "database"]),
    description: text(600),
  }),
  integrations: list(
    z.object({
      id: refId,
      name: text(80),
      kind: z.enum(["api", "auth", "storage", "payment", "maps", "analytics", "ai", "other"]),
      purpose: text(300),
      required: z.boolean(),
    }),
    20,
  ),
  /** Frameworks and libraries (single list; no separate "frameworks" section to keep in sync). */
  libraries: list(
    z.object({
      name: z.string().trim().min(1).max(100).regex(/^[@a-zA-Z0-9][\w@./+-]*$/, "Use the package name only."),
      role: z.enum(["framework", "ui", "state", "routing", "data", "graphics", "physics", "charts", "testing", "tooling", "other"]),
      purpose: text(200),
      dev: z.boolean().optional(),
    }),
    40,
  ),
});

const componentKinds = ["layout", "navigation", "display", "input", "feedback", "visualization", "scene", "control", "other"] as const;

export const interfaceSchema = z.object({
  pages: list(
    z.object({
      id: refId,
      name: text(80),
      route: z
        .string()
        .max(120)
        .regex(/^\/[a-z0-9\-/:[\]]*$/, "Routes start with / and use lowercase segments.")
        .optional(),
      purpose: text(400),
      components: list(refId, 40),
    }),
    30,
  ),
  components: list(
    z.object({
      id: refId,
      name: text(80),
      kind: z.enum(componentKinds),
      purpose: text(400),
      children: list(refId, 30),
    }),
    80,
  ),
  navigation: z.object({
    kind: z.enum(["none", "top-bar", "sidebar", "tabs", "bottom-bar", "menu", "in-scene"]),
    items: list(z.object({ label: text(60), page: refId }), 20),
  }),
  layout: text(800),
  interactions: list(
    z.object({
      id: refId,
      trigger: text(200),
      component: refId.optional(),
      effect: text(300),
    }),
    60,
  ),
  visualDirection: z.object({
    theme: z.enum(["light", "dark", "system"]),
    mood: text(200),
    palette: list(text(60), 8),
    typography: text(200).optional(),
  }),
  responsive: z.object({
    targets: list(z.enum(["mobile", "tablet", "desktop", "large-display"]), 4, 1),
    notes: text(500),
  }),
});

const fieldTypes = ["string", "number", "integer", "boolean", "date", "datetime", "enum", "id", "reference", "list", "object"] as const;

export const functionalSchema = z.object({
  features: list(
    z.object({
      id: refId,
      name: text(80),
      description: text(600),
      priority: z.enum(["must", "should", "could"]),
    }),
    40,
    1,
  ),
  workflows: list(
    z.object({
      id: refId,
      name: text(80),
      steps: list(text(300), 15, 1),
      features: list(refId, 20),
    }),
    30,
  ),
  behavior: list(text(400), 30),
  state: z.object({
    approach: text(400),
    stores: list(
      z.object({
        id: refId,
        name: text(80),
        holds: text(300),
        persistence: z.enum(["none", "session", "local", "remote"]),
      }),
      20,
    ),
  }),
  dataModels: list(
    z.object({
      id: refId,
      name: text(80),
      description: text(400),
      fields: list(
        z.object({
          name: z.string().trim().min(1).max(60).regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Use an identifier-style field name."),
          type: z.enum(fieldTypes),
          required: z.boolean(),
          description: text(200).optional(),
          references: refId.optional(),
        }),
        50,
        1,
      ),
    }),
    30,
  ),
  validation: list(z.object({ target: text(120), rule: text(300) }), 50),
  errorStates: list(z.object({ condition: text(300), handling: text(300) }), 30),
});

export const analysisSectionSchema = z.object({
  assumptions: list(text(400), 20),
  ambiguities: list(
    z.object({
      question: text(400),
      assumption: text(400),
      impact: z.enum(["low", "medium", "high"]),
    }),
    15,
  ),
  outOfScope: list(text(300), 20),
});

// ---------------------------------------------------------------------------
// Draft (model-authored) and persisted blueprint
// ---------------------------------------------------------------------------

const blueprintDraftShape = z.object({
  identity: identitySchema,
  runtime: runtimeSchema,
  architecture: architectureSchema,
  interface: interfaceSchema,
  functional: functionalSchema,
  analysis: analysisSectionSchema,
});
export type BlueprintDraft = z.infer<typeof blueprintDraftShape>;

/**
 * Cross-reference ("semantic") validation. Structural validity is not
 * enough: a page that lists a component that does not exist, or navigation
 * to a page that does not exist, would produce a broken application later.
 */
export function blueprintSemanticIssues(draft: BlueprintDraft): Issue[] {
  const issues: Issue[] = [];
  const { architecture, functional, runtime } = draft;
  const ui = draft.interface;

  issues.push(...duplicateIds(ui.pages, ["interface", "pages"], "page"));
  issues.push(...duplicateIds(ui.components, ["interface", "components"], "component"));
  issues.push(...duplicateIds(ui.interactions, ["interface", "interactions"], "interaction"));
  issues.push(...duplicateIds(architecture.subsystems, ["architecture", "subsystems"], "subsystem"));
  issues.push(...duplicateIds(architecture.integrations, ["architecture", "integrations"], "integration"));
  issues.push(...duplicateIds(functional.features, ["functional", "features"], "feature"));
  issues.push(...duplicateIds(functional.workflows, ["functional", "workflows"], "workflow"));
  issues.push(...duplicateIds(functional.state.stores, ["functional", "state", "stores"], "store"));
  issues.push(...duplicateIds(functional.dataModels, ["functional", "dataModels"], "data model"));

  const pageIds = new Set(ui.pages.map((p) => p.id));
  const componentIds = new Set(ui.components.map((c) => c.id));
  const featureIds = new Set(functional.features.map((f) => f.id));
  const subsystemIds = new Set(architecture.subsystems.map((s) => s.id));
  const modelIds = new Set(functional.dataModels.map((m) => m.id));

  ui.pages.forEach((page, i) =>
    issues.push(...unknownRefs(page.components, componentIds, ["interface", "pages", i, "components"], "component")),
  );
  ui.components.forEach((component, i) => {
    issues.push(...unknownRefs(component.children, componentIds, ["interface", "components", i, "children"], "component"));
    if (component.children.includes(component.id)) {
      issues.push({ path: ["interface", "components", i, "children"], message: `Component "${component.id}" cannot contain itself.` });
    }
  });
  ui.navigation.items.forEach((item, i) => {
    if (!pageIds.has(item.page)) issues.push({ path: ["interface", "navigation", "items", i, "page"], message: `Unknown page "${item.page}".` });
  });
  ui.interactions.forEach((interaction, i) => {
    if (interaction.component && !componentIds.has(interaction.component)) {
      issues.push({ path: ["interface", "interactions", i, "component"], message: `Unknown component "${interaction.component}".` });
    }
  });
  const routes = new Map<string, number>();
  ui.pages.forEach((page, i) => {
    if (!page.route) return;
    const first = routes.get(page.route);
    if (first !== undefined) issues.push({ path: ["interface", "pages", i, "route"], message: `Route "${page.route}" is also used by page index ${first}.` });
    else routes.set(page.route, i);
  });

  architecture.subsystems.forEach((subsystem, i) => {
    issues.push(...unknownRefs(subsystem.dependsOn, subsystemIds, ["architecture", "subsystems", i, "dependsOn"], "subsystem"));
    if (subsystem.dependsOn.includes(subsystem.id)) {
      issues.push({ path: ["architecture", "subsystems", i, "dependsOn"], message: `Subsystem "${subsystem.id}" cannot depend on itself.` });
    }
  });

  functional.workflows.forEach((workflow, i) =>
    issues.push(...unknownRefs(workflow.features, featureIds, ["functional", "workflows", i, "features"], "feature")),
  );
  functional.dataModels.forEach((model, i) => {
    const names = new Set<string>();
    model.fields.forEach((field, j) => {
      const path = ["functional", "dataModels", i, "fields", j];
      if (names.has(field.name)) issues.push({ path: [...path, "name"], message: `Duplicate field "${field.name}" in data model "${model.id}".` });
      names.add(field.name);
      if (field.type === "reference" && !field.references) {
        issues.push({ path: [...path, "references"], message: `Reference field "${field.name}" must name the data model it references.` });
      }
      if (field.references && !modelIds.has(field.references)) {
        issues.push({ path: [...path, "references"], message: `Unknown data model "${field.references}".` });
      }
    });
  });

  if (!functional.features.some((f) => f.priority === "must")) {
    issues.push({ path: ["functional", "features"], message: "At least one feature must have priority \"must\"." });
  }

  issues.push(...runtimeIssues(runtime, ui.pages.length, ["runtime"]));
  return issues;
}

function runtimeIssues(runtime: RuntimeConfig, pageCount: number, path: (string | number)[]): Issue[] {
  const issues: Issue[] = [];
  switch (runtime.kind) {
    case "web":
      if (pageCount === 0) issues.push({ path: ["interface", "pages"], message: "A web application needs at least one page." });
      break;
    case "3d":
      issues.push(...duplicateIds(runtime.objects, [...path, "objects"], "scene object"));
      issues.push(...duplicateIds(runtime.assets, [...path, "assets"], "asset"));
      break;
    case "simulation":
      issues.push(...duplicateIds(runtime.entities, [...path, "entities"], "entity"));
      issues.push(...duplicateIds(runtime.parameters, [...path, "parameters"], "parameter"));
      if (runtime.timeStep.mode === "fixed" && runtime.timeStep.seconds === undefined) {
        issues.push({ path: [...path, "timeStep", "seconds"], message: "A fixed time step needs `seconds`." });
      }
      break;
    case "data": {
      issues.push(...duplicateIds(runtime.sources, [...path, "sources"], "data source"));
      issues.push(...duplicateIds(runtime.visualizations, [...path, "visualizations"], "visualization"));
      const sources = new Set(runtime.sources.map((s) => s.id));
      runtime.visualizations.forEach((v, i) => {
        if (!sources.has(v.source)) issues.push({ path: [...path, "visualizations", i, "source"], message: `Unknown data source "${v.source}".` });
      });
      break;
    }
    case "hybrid": {
      const kinds = runtime.parts.map((p) => p.kind);
      if (new Set(kinds).size !== kinds.length) issues.push({ path: [...path, "parts"], message: "Each hybrid part must be a different runtime kind." });
      if (!kinds.includes(runtime.primary)) issues.push({ path: [...path, "primary"], message: `The primary runtime "${runtime.primary}" must be one of the parts.` });
      runtime.parts.forEach((part, i) => issues.push(...runtimeIssues(part, pageCount, [...path, "parts", i])));
      break;
    }
  }
  return issues;
}

/** The schema the Architect must satisfy: structure + cross-references. */
export const blueprintDraftSchema = blueprintDraftShape.superRefine((draft, ctx) =>
  addIssues(ctx, blueprintSemanticIssues(draft)),
);

export const blueprintMetadataSchema = z.object({
  /** The user's prompt, copied by the system — never model-authored. */
  originalRequest: z.string().min(1).max(20_000),
  generatedAt: z.iso.datetime(),
  generator: z.object({ provider: z.string().min(1).max(64), model: z.string().min(1).max(200) }),
  sessionId: z.uuid(),
});
export type BlueprintMetadata = z.infer<typeof blueprintMetadataSchema>;

export const blueprintSchema = blueprintDraftShape
  .extend({
    schemaVersion: z.literal(BLUEPRINT_SCHEMA_VERSION),
    metadata: blueprintMetadataSchema,
  })
  .superRefine((blueprint, ctx) => addIssues(ctx, blueprintSemanticIssues(blueprint)));
export type Blueprint = z.infer<typeof blueprintSchema>;

export function createBlueprint(draft: BlueprintDraft, metadata: BlueprintMetadata): Blueprint {
  return parseBlueprint({ schemaVersion: BLUEPRINT_SCHEMA_VERSION, metadata, ...draft });
}

// ---------------------------------------------------------------------------
// Versioning & migration
// ---------------------------------------------------------------------------

/**
 * Upgrades a stored blueprint from version N to N+1. Register one entry per
 * schema bump; `parseBlueprint` applies them in order, then validates
 * against the current schema. Never mutate the input.
 */
export type BlueprintMigration = (previous: Record<string, unknown>) => Record<string, unknown>;
export const BLUEPRINT_MIGRATIONS: Readonly<Record<number, BlueprintMigration>> = {};

export class BlueprintValidationError extends Error {
  constructor(
    message: string,
    readonly issues: Issue[],
  ) {
    super(message);
    this.name = "BlueprintValidationError";
  }
}

export function migrateBlueprint(
  raw: unknown,
  migrations: Readonly<Record<number, BlueprintMigration>> = BLUEPRINT_MIGRATIONS,
  target = BLUEPRINT_SCHEMA_VERSION,
): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new BlueprintValidationError("A blueprint must be a JSON object.", [{ path: [], message: "Expected an object." }]);
  }
  let doc = raw as Record<string, unknown>;
  let version = doc.schemaVersion;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new BlueprintValidationError("The blueprint has no valid schemaVersion.", [
      { path: ["schemaVersion"], message: "Expected a positive integer schema version." },
    ]);
  }
  if (version > target) {
    throw new BlueprintValidationError(`Blueprint schema version ${version} is newer than this FORGE supports (${target}).`, [
      { path: ["schemaVersion"], message: `Unsupported schema version ${version}.` },
    ]);
  }
  while (version < target) {
    const migrate = migrations[version];
    if (!migrate) {
      throw new BlueprintValidationError(`No migration from blueprint schema version ${version}.`, [
        { path: ["schemaVersion"], message: `Cannot migrate from version ${version}.` },
      ]);
    }
    doc = { ...migrate(doc), schemaVersion: version + 1 };
    version += 1;
  }
  return doc;
}

/** Migrate (if needed) and fully validate a stored or freshly built blueprint. */
export function parseBlueprint(raw: unknown): Blueprint {
  const migrated = migrateBlueprint(raw);
  const result = blueprintSchema.safeParse(migrated);
  if (!result.success) {
    throw new BlueprintValidationError("The blueprint failed validation.", issuesOf(result.error));
  }
  return result.data;
}

/** All ids a plan may reference, by kind (used to validate plan → blueprint links). */
export function blueprintRefIds(blueprint: BlueprintDraft): Set<string> {
  const ids = new Set<string>();
  const add = (items: readonly { id: string }[]) => items.forEach((i) => ids.add(i.id));
  add(blueprint.interface.pages);
  add(blueprint.interface.components);
  add(blueprint.interface.interactions);
  add(blueprint.architecture.subsystems);
  add(blueprint.architecture.integrations);
  add(blueprint.functional.features);
  add(blueprint.functional.workflows);
  add(blueprint.functional.state.stores);
  add(blueprint.functional.dataModels);
  const addRuntime = (runtime: RuntimeConfig) => {
    if (runtime.kind === "3d") {
      add(runtime.objects);
      add(runtime.assets);
    } else if (runtime.kind === "simulation") {
      add(runtime.entities);
      add(runtime.parameters);
    } else if (runtime.kind === "data") {
      add(runtime.sources);
      add(runtime.visualizations);
    } else if (runtime.kind === "hybrid") {
      runtime.parts.forEach(addRuntime);
    }
  };
  addRuntime(blueprint.runtime);
  return ids;
}

/** Compact counts for progress events and UI summaries (no free text). */
export function summarizeBlueprint(blueprint: BlueprintDraft) {
  return {
    name: blueprint.identity.name,
    category: blueprint.identity.category,
    runtime: blueprint.runtime.kind,
    pages: blueprint.interface.pages.length,
    components: blueprint.interface.components.length,
    features: blueprint.functional.features.length,
    dataModels: blueprint.functional.dataModels.length,
    subsystems: blueprint.architecture.subsystems.length,
    ambiguities: blueprint.analysis.ambiguities.length,
  };
}
