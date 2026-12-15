# Generation Pipeline

Status: **design** (orchestration in M2, web runtime in M3, execution in M4).

## Session state machine

```
QUEUED ─► ANALYZING ─► PLANNING ─► GENERATING ─► BUILDING ─► TESTING ─► READY
   │          │            │            │            │           │
   │          ▼            ▼            ▼            ▼           ▼
   │   WAITING_FOR_APPROVAL (critical questions / destructive change proposals)
   │
   └─(any non-terminal)─► CANCELLED      (any non-terminal)─► FAILED
```

* Transitions are validated by a pure function (`canTransition(from, to)`)
  and persisted before the corresponding work starts, so the UI only ever
  reflects real state.
* `READY`, `FAILED`, `CANCELLED` are terminal.
* `BUILDING → GENERATING` is allowed only through the repair loop, which is
  bounded (default 3 attempts) and recorded.

## Agent roles

One orchestrator invokes specialized roles; roles do not call each other.

| Role | Input | Output (Zod-validated) |
| --- | --- | --- |
| Architect | prompt + project context | `Blueprint` or `ClarificationRequest` |
| Planner | blueprint | `TaskGraph` (tasks, dependencies, files) |
| Builder | task + relevant files | `FileChangeSet` (create/modify/delete, full contents) |
| Debugger | build/runtime errors + files | minimal `FileChangeSet` |
| Tester | blueprint validation criteria + app | `RequirementCoverage` |
| Conversation | modification request + context | `ChangeProposal` against current blueprint |

## Blueprint

Versioned (`blueprints.version`), schema-versioned (`schema_version`), and
validated before persistence. Contents: name, description, project type
(`web | 3d | simulation | data | hybrid`), requirements, pages, components,
data models, state, interactions, backend/database requirements, runtimes,
dependencies, implementation tasks, validation criteria.

Modifications produce a **change proposal** (diff against the current
blueprint) which is applied to create version N+1 — the architecture is not
regenerated for small requests.

## Files

* Paths are validated (relative, no `..`, no backslashes or control chars,
  allow-listed roots and extensions) before anything is written — mirrored by
  a database CHECK constraint.
* Dependencies come from an allow-list with pinned versions per runtime.
* Every successful session snapshots a `project_versions` manifest
  (path → sha256), so any version can be compared and restored. Original
  generated files are preserved; repairs are recorded as separate change sets.

## Build, test and repair (M4)

1. Validate change set → 2. write to sandbox → 3. install allow-listed deps →
4. production build → 5. capture diagnostics → 6. run tests → 7. check
requirement coverage → 8. if failing and attempts remain: Debugger proposes a
minimal repair → apply → rebuild. → 9. `READY` only if required checks pass.

`generation_sessions.checks` records each check independently:

```json
{ "build": "passed", "runtime": "passed", "tests": "failed", "requirements": { "covered": 7, "total": 9 } }
```

Compiling is never reported as "tested".
