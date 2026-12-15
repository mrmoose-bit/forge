import type { BlueprintDraft } from "../blueprint";
import type { RequestAnalysis } from "../analysis";
import type { PlanDraft } from "../plan";

/**
 * Deterministic fixtures for tests (exported from `@forge/validation/testing`
 * only). They model what a well-behaved Architect / Planner returns.
 */
export function sampleAnalysis(): RequestAnalysis {
  return {
    summary: "A personal task manager with projects, due dates and filtering.",
    category: "productivity",
    runtime: "web",
    runtimeRationale: "An interactive single-page web app fits a personal productivity tool.",
    coreFeatures: ["Create, edit and complete tasks", "Group tasks into projects", "Filter by status and due date"],
    technicalRequirements: ["Persist data in the browser"],
    constraints: [],
    ambiguities: [
      { question: "Should tasks sync across devices?", assumption: "No; data stays in this browser.", impact: "medium" },
    ],
    complexity: "small",
  };
}

export function sampleBlueprintDraft(): BlueprintDraft {
  return {
    identity: {
      name: "Taskboard",
      description: "A focused personal task manager.",
      category: "productivity",
      primaryPurpose: "Help one person track tasks across a few projects.",
      targetExperience: "Fast, keyboard-friendly and calm.",
      targetUsers: ["Individuals managing personal work"],
    },
    runtime: { kind: "web", appStyle: "single-page", routing: "client" },
    architecture: {
      pattern: "Component-based SPA with a single client-side store",
      subsystems: [
        { id: "ui", name: "User interface", responsibility: "Render pages and components.", dependsOn: ["store"] },
        { id: "store", name: "Task store", responsibility: "Hold tasks and projects; persist to localStorage.", dependsOn: [] },
      ],
      data: { storage: "local-storage", description: "Tasks and projects are serialized to localStorage." },
      integrations: [],
      libraries: [
        { name: "react", role: "framework", purpose: "UI rendering" },
        { name: "zustand", role: "state", purpose: "Client state" },
        { name: "vitest", role: "testing", purpose: "Unit tests", dev: true },
      ],
    },
    interface: {
      pages: [
        { id: "tasks-page", name: "Tasks", route: "/", purpose: "List and manage tasks.", components: ["task-list", "task-form"] },
        { id: "projects-page", name: "Projects", route: "/projects", purpose: "Manage projects.", components: ["project-list"] },
      ],
      components: [
        { id: "task-list", name: "TaskList", kind: "display", purpose: "Show filtered tasks.", children: ["task-item"] },
        { id: "task-item", name: "TaskItem", kind: "display", purpose: "One task row.", children: [] },
        { id: "task-form", name: "TaskForm", kind: "input", purpose: "Create or edit a task.", children: [] },
        { id: "project-list", name: "ProjectList", kind: "display", purpose: "Show projects.", children: [] },
      ],
      navigation: {
        kind: "top-bar",
        items: [
          { label: "Tasks", page: "tasks-page" },
          { label: "Projects", page: "projects-page" },
        ],
      },
      layout: "Top navigation bar above a single content column.",
      interactions: [{ id: "complete-task", trigger: "Click a task checkbox", component: "task-item", effect: "Marks the task complete." }],
      visualDirection: { theme: "system", mood: "Calm and focused", palette: ["slate", "amber"] },
      responsive: { targets: ["mobile", "desktop"], notes: "Single column on mobile." },
    },
    functional: {
      features: [
        { id: "task-crud", name: "Task management", description: "Create, edit, complete and delete tasks.", priority: "must" },
        { id: "projects", name: "Projects", description: "Group tasks into projects.", priority: "should" },
        { id: "filters", name: "Filters", description: "Filter by status and due date.", priority: "could" },
      ],
      workflows: [{ id: "add-task", name: "Add a task", steps: ["Open the form", "Enter a title", "Save"], features: ["task-crud"] }],
      behavior: ["Completed tasks move to the bottom of the list."],
      state: {
        approach: "One store with derived selectors for filtered views.",
        stores: [{ id: "task-store", name: "Task store", holds: "Tasks and projects", persistence: "local" }],
      },
      dataModels: [
        {
          id: "task",
          name: "Task",
          description: "A unit of work.",
          fields: [
            { name: "id", type: "id", required: true },
            { name: "title", type: "string", required: true },
            { name: "projectId", type: "reference", required: false, references: "project" },
            { name: "dueDate", type: "date", required: false },
            { name: "done", type: "boolean", required: true },
          ],
        },
        {
          id: "project",
          name: "Project",
          description: "A group of tasks.",
          fields: [
            { name: "id", type: "id", required: true },
            { name: "name", type: "string", required: true },
          ],
        },
      ],
      validation: [{ target: "Task.title", rule: "Required, 1–200 characters." }],
      errorStates: [{ condition: "localStorage is unavailable", handling: "Show a banner and keep data in memory." }],
    },
    analysis: {
      assumptions: ["Single user, no accounts."],
      ambiguities: [{ question: "Sync across devices?", assumption: "No.", impact: "medium" }],
      outOfScope: ["Collaboration"],
    },
  };
}

export function samplePlanDraft(): PlanDraft {
  const task = (id: string, type: PlanDraft["tasks"][number]["type"], dependsOn: string[], blueprintRefs: string[] = []) => ({
    id,
    title: `Implement ${id}`,
    description: `Implement ${id}.`,
    type,
    dependsOn,
    expectedOutputs: [`${id} implemented`],
    acceptanceCriteria: [`${id} works as specified`],
    complexity: "low" as const,
    blueprintRefs,
  });
  return {
    summary: "Scaffold, build the store, then components and pages.",
    tasks: [
      task("setup-project", "setup", []),
      task("task-store", "state", ["setup-project"], ["task-store", "task"]),
      task("task-components", "component", ["task-store"], ["task-list", "task-item", "task-form"]),
      task("project-components", "component", ["task-store"], ["project-list"]),
      task("pages", "page", ["task-components", "project-components"], ["tasks-page", "projects-page"]),
      task("tests", "testing", ["pages"]),
    ],
    risks: [
      {
        description: "localStorage quota",
        likelihood: "low",
        impact: "medium",
        mitigation: "Handle quota errors.",
        relatedTasks: ["task-store"],
      },
    ],
  };
}
