import { describe, expect, it } from "vitest";
import {
  BLUEPRINT_SCHEMA_VERSION,
  BlueprintValidationError,
  blueprintDraftSchema,
  blueprintRefIds,
  createBlueprint,
  migrateBlueprint,
  parseBlueprint,
  summarizeBlueprint,
  type BlueprintDraft,
} from "./index";
import { sampleBlueprintDraft } from "./testing";

const metadata = {
  originalRequest: "Build me a task manager",
  generatedAt: "2026-12-15T10:00:00.000Z",
  generator: { provider: "mock", model: "mock-model" },
  sessionId: "30000000-0000-4000-8000-000000000001",
};

function messages(draft: unknown): string[] {
  const result = blueprintDraftSchema.safeParse(draft);
  return result.success ? [] : result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
}

describe("blueprint schema", () => {
  it("accepts a valid draft and builds a versioned blueprint", () => {
    expect(messages(sampleBlueprintDraft())).toEqual([]);
    const blueprint = createBlueprint(sampleBlueprintDraft(), metadata);
    expect(blueprint.schemaVersion).toBe(BLUEPRINT_SCHEMA_VERSION);
    expect(blueprint.metadata.originalRequest).toBe("Build me a task manager");
    expect(summarizeBlueprint(blueprint)).toMatchObject({ runtime: "web", pages: 2, components: 4, features: 3 });
  });

  it("round-trips through JSON (serializable and persistable)", () => {
    const blueprint = createBlueprint(sampleBlueprintDraft(), metadata);
    expect(parseBlueprint(JSON.parse(JSON.stringify(blueprint)))).toEqual(blueprint);
  });

  it("rejects missing required sections and fields", () => {
    const draft = sampleBlueprintDraft() as Partial<BlueprintDraft>;
    delete draft.functional;
    expect(messages(draft).some((m) => m.startsWith("functional"))).toBe(true);

    const noName = sampleBlueprintDraft();
    (noName.identity as { name?: string }).name = undefined;
    expect(messages(noName)).toContainEqual(expect.stringMatching(/^identity\.name/));

    const noFeatures = sampleBlueprintDraft();
    noFeatures.functional.features = [];
    expect(messages(noFeatures)).toContainEqual(expect.stringMatching(/^functional\.features/));
  });

  it("rejects invalid structures and values", () => {
    const badRuntime = sampleBlueprintDraft() as unknown as { runtime: unknown };
    badRuntime.runtime = { kind: "mainframe" };
    expect(messages(badRuntime)).toContainEqual(expect.stringMatching(/^runtime/));

    const badId = sampleBlueprintDraft();
    badId.interface.pages[0]!.id = "Tasks Page";
    expect(messages(badId)).toContainEqual(expect.stringMatching(/^interface\.pages\.0\.id/));

    const badLibrary = sampleBlueprintDraft();
    badLibrary.architecture.libraries[0]!.name = "react; rm -rf /";
    expect(messages(badLibrary)).toContainEqual(expect.stringMatching(/libraries\.0\.name/));

    const tooMany = sampleBlueprintDraft();
    tooMany.functional.features = Array.from({ length: 41 }, (_, i) => ({ id: `f-${i}`, name: "F", description: "d", priority: "must" as const }));
    expect(messages(tooMany)).toContainEqual(expect.stringMatching(/^functional\.features/));
  });

  it("rejects unknown cross-references and duplicates", () => {
    const draft = sampleBlueprintDraft();
    draft.interface.pages[0]!.components.push("ghost");
    draft.interface.navigation.items.push({ label: "Nowhere", page: "missing-page" });
    draft.functional.workflows[0]!.features.push("no-such-feature");
    draft.functional.dataModels[0]!.fields[2]!.references = "nothing";
    draft.architecture.subsystems[1]!.dependsOn.push("store");
    draft.interface.components.push({ ...draft.interface.components[0]! });
    const out = messages(draft);
    expect(out).toContainEqual('interface.pages.0.components.2: Unknown component "ghost".');
    expect(out).toContainEqual('interface.navigation.items.2.page: Unknown page "missing-page".');
    expect(out).toContainEqual('functional.workflows.0.features.1: Unknown feature "no-such-feature".');
    expect(out).toContainEqual('functional.dataModels.0.fields.2.references: Unknown data model "nothing".');
    expect(out).toContainEqual('architecture.subsystems.1.dependsOn: Subsystem "store" cannot depend on itself.');
    expect(out).toContainEqual(expect.stringMatching(/Duplicate component id "task-list"/));
  });

  it("requires at least one must-have feature and a page for web apps", () => {
    const draft = sampleBlueprintDraft();
    draft.functional.features.forEach((f) => (f.priority = "could"));
    draft.interface.pages = [];
    draft.interface.navigation.items = [];
    const out = messages(draft);
    expect(out).toContainEqual(expect.stringMatching(/must/));
    expect(out).toContainEqual("interface.pages: A web application needs at least one page.");
  });

  it("represents every runtime kind, including hybrid", () => {
    const three = sampleBlueprintDraft();
    three.runtime = {
      kind: "3d",
      sceneDescription: "A solar system",
      cameraModel: "orbit",
      objects: [{ id: "sun", name: "Sun", description: "The star" }],
      assets: [],
      physics: false,
    };
    expect(messages(three)).toEqual([]);

    const sim = sampleBlueprintDraft();
    sim.runtime = {
      kind: "simulation",
      model: "Predator-prey dynamics",
      timeStep: { mode: "fixed" },
      deterministic: true,
      entities: [{ id: "rabbit", name: "Rabbit", description: "Prey" }],
      parameters: [],
      outputs: [],
    };
    expect(messages(sim)).toContainEqual("runtime.timeStep.seconds: A fixed time step needs `seconds`.");

    const data = sampleBlueprintDraft();
    data.runtime = {
      kind: "data",
      sources: [{ id: "sales", name: "Sales", format: "csv", description: "Uploaded CSV" }],
      transformations: [],
      visualizations: [{ id: "trend", title: "Trend", chartType: "line", source: "missing", description: "d" }],
    };
    expect(messages(data)).toContainEqual('runtime.visualizations.0.source: Unknown data source "missing".');

    const hybrid = sampleBlueprintDraft();
    hybrid.runtime = {
      kind: "hybrid",
      primary: "3d",
      parts: [
        { kind: "web", appStyle: "dashboard", routing: "none" },
        { kind: "web", appStyle: "tool", routing: "none" },
      ],
      integration: "Dashboard controls the scene.",
    };
    const out = messages(hybrid);
    expect(out).toContainEqual("runtime.parts: Each hybrid part must be a different runtime kind.");
    expect(out).toContainEqual('runtime.primary: The primary runtime "3d" must be one of the parts.');
  });

  it("collects blueprint ids for plan references", () => {
    const ids = blueprintRefIds(sampleBlueprintDraft());
    expect(ids.has("tasks-page")).toBe(true);
    expect(ids.has("task")).toBe(true);
    expect(ids.has("nope")).toBe(false);
  });
});

describe("blueprint versioning", () => {
  it("rejects missing, invalid and future schema versions", () => {
    const blueprint = createBlueprint(sampleBlueprintDraft(), metadata);
    const { schemaVersion: _drop, ...unversioned } = blueprint;
    expect(() => parseBlueprint(unversioned)).toThrow(BlueprintValidationError);
    expect(() => parseBlueprint({ ...blueprint, schemaVersion: "1" })).toThrow(/schemaVersion/);
    expect(() => parseBlueprint({ ...blueprint, schemaVersion: BLUEPRINT_SCHEMA_VERSION + 1 })).toThrow(/newer/);
    expect(() => parseBlueprint(null)).toThrow(BlueprintValidationError);
  });

  it("applies registered migrations in order without mutating the input", () => {
    const v1 = { schemaVersion: 1, title: "Old" };
    const migrated = migrateBlueprint(
      v1,
      {
        1: (doc) => ({ ...doc, name: doc.title }),
        2: (doc) => ({ ...doc, upgraded: true }),
      },
      3,
    );
    expect(migrated).toEqual({ schemaVersion: 3, title: "Old", name: "Old", upgraded: true });
    expect(v1).toEqual({ schemaVersion: 1, title: "Old" });
    expect(() => migrateBlueprint({ schemaVersion: 1 }, {}, 2)).toThrow(/No migration/);
  });

  it("refuses to persist metadata the model could have authored", () => {
    const blueprint = createBlueprint(sampleBlueprintDraft(), metadata);
    expect(() => parseBlueprint({ ...blueprint, metadata: { ...metadata, sessionId: "not-a-uuid" } })).toThrow(BlueprintValidationError);
  });
});
