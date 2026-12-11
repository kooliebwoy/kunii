# Kunii Roadmap

Kuratchi ORM is Cloudflare-first. The supported runtime targets are:

- Cloudflare D1
- Durable Objects with SQLite `SqlStorage`
- Worker-safe custom executors for advanced users

The Drizzle comparison pass is closed. Future work should be planned from
Kuratchi's own product goals, not from upstream parity.

## Agent-first schema and query DX

**Status** — The agent evaluation and conditional batch follow-up are complete. D1 and Durable Object SQLite can gate a dependent insert on the preceding update inside the same transaction.

**Outcome** — An agent can open an application's schema and one nearby query, implement a routine database change with Kunii, and verify the result. The typed Kunii query API should be the shortest reliable path for the supported tasks. Runtime performance is outside this workstream.

### Scope and decisions

- Use named table and column objects for authored schemas. `validateSchema` checks a schema and returns the effective `DatabaseSchema` without a database. Query initialization, code generation, and migrations use that model. An inspection command that prints the effective schema and initial DDL remains planned.
- Infer query types directly from literal TypeScript schemas. Code generation supplies the same metadata for runtime-built schemas or applications that specify JSON shapes. The typed path checks read fields, enum values, sorts, includes, and write inputs. `Where` remains available for runtime-built filters.
- Treat changes in effective columns, defaults, constraints, or rename hints as migration changes. The corrected README enum example now matches the tested grammar. Existing databases that lack the constraint need a forward migration to add it.
- Export reusable table and column definitions from separate TypeScript files. Assemble them under one schema name and version. A table can apply a local override to a shared column with ordinary object composition.

### Milestones

| Milestone | Status | Evidence required to mark done |
| --- | --- | --- |
| 0. Adopt plain TypeScript schema authoring | Done | The public entry points use the new definitions, the string parser and mixins are retired, and the README and fixtures use the new format. Verified with the schema authoring unit tests and the D1 and Durable Object migration parity suite. |
| 1. Ship one typed query slice | Done | Authored and generated types check filters, sorts, and nested includes. Array and object selections infer the result shape for `many()`, `first()`, and `one()`. Compile-time fixtures check invalid inputs and omitted fields. D1 and Durable Object SQLite return identical results for a query with an enum filter, sorting, an aliased projection, and nested includes. |
| 2. Extend the typed path | Done | [Type checks](test/typecheck/schema-query.test-d.ts) cover required insert fields, defaults, nullability, conflict targets, `returning()` projections, JSON path updates, and staged writes. [Workers tests](test/integration/orm-surface.test.ts) verify returned rows, preview SQL and ordered bindings, and batch rollback on D1 and Durable Object SQLite. [README examples](README.md#writes-upserts--atomic-batches) show both execution and inspection. |
| 3. Verify agent outcomes | Done | Three independent implementations passed all five assignments on both Workers backends after the migration fix. The rerun exercised a read-only runtime preview plus the actual shared-default upgrade. See the [evaluation results](#december-11-agent-evaluation). |
| 4. Gate dependent batch inserts | Done | `insert(values, { ifPreviousUpdateMatched: true })` skips the insert when the preceding update affects zero rows. [Paired Workers tests](test/integration/orm-surface.test.ts) verify tenant scoping, bulk inserts, and rollback after an insert constraint failure. |

### Evidence from the format review

- The equivalent string DSL and structured schema produced identical normalized snapshots, initial DDL, and generated declarations in the `users` and `todos` test case.
- The existing generated client caught a table typo and an invalid enum on write. It accepted a misspelled filter or sort key, an invalid filter enum, an unknown include, an unknown selected column, and a read of an unselected field. A small typed facade using the same DSL-generated row types caught all six mistakes while accepting the valid query. The facade is a compile-time probe for those cases. It does not cover the full query API.
- Before the eager-loading fix, a SQLite probe showed that `select(['id', 'title']).include({ users: { select: ['name'] } })` inferred the wrong relation direction when the projection excluded `userId`. The related SQL failed and Kunii returned success without the related user. The D1 and Durable Object tests now cover this behavior through nested projections and custom key names.

### Edit comparison from the prototype

| Edit | String DSL | Plain TypeScript | Verified outcome |
| --- | --- | --- | --- |
| Add an enum with a literal default | `text enum(open,done) not null default open` | `{ type: 'text', notNull: true, enum: ['open', 'done'], default: 'open' }` | Both emitted the same default and SQLite `CHECK`. The default applied to existing rows during the rebuild. SQLite rejected `pending`, and `validateSchema` reported the same column path for an invalid default in either format. |
| Add an optional owner with `SET NULL` and an index | `integer -> users.id set null` plus a top-level index entry | A `references` object and an index nested under the table | Both produced the same foreign-key action and ordered index keys. SQLite rejected bogus owners and cleared the reference when the owner was deleted. Both produced the same SQL, bindings, and rows for a public-client query. |
| Rename populated `title` to `label` | `text not null renameFrom title default draft` | `{ type: 'text', notNull: true, renameFrom: 'title', default: 'draft' }` | A forward migration preserved `keep me` and the existing index. Switching either way between equivalent inputs at the same version left the migration history unchanged. |

The compile-time tests confirm the object input catches a misspelled `notNull` key and unsupported `int` type. The DSL accepts strings at compile time and reports those mistakes when passed to `validateSchema`. The object form is longer for a single constraint and puts foreign keys, index definitions, and rename intent in ordinary editable fields. Tables can live in separate files and opt into shared columns through imports. One schema version covers the assembled tables. The prototype preserves the existing query and codegen surface.

Workers verification used D1 and Durable Object SQLite through the public initializers. A separate in-memory SQLite comparison ran both formats through all three versions and compared the final rows, DDL, and index. The rename ran in its own version because the existing engine can reject a combined rename and rebuild when it cannot verify the recorded definition.

### TypeScript schema and inspection output

`KuniiSchemaDefinition` describes the assembled schema. The keys are the physical table and column names, and the properties describe SQLite storage, constraints, and defaults explicitly. Queries expose their compiled statements through `toSQL()`. A schema inspection command remains planned.

```ts
import type { KuniiSchemaDefinition } from '@kuratchi/kunii';

export const schema = {
  name: 'app',
  version: 1,
  tables: {
    users: {
      columns: {
        id: { type: 'integer', primaryKey: true },
        name: { type: 'text', notNull: true },
      },
    },
    todos: {
      columns: {
        id: { type: 'integer', primaryKey: true },
        userId: {
          type: 'integer',
          notNull: true,
          references: { table: 'users', column: 'id' },
        },
        title: { type: 'text', notNull: true },
        status: {
          type: 'text',
          notNull: true,
          enum: ['open', 'done'],
          default: 'open',
        },
      },
    },
  },
} as const satisfies KuniiSchemaDefinition;
```

Default values belong to the column. `enum` lists the permitted values, `notNull` requires a value, and `default: 'open'` supplies the value when an insert omits `status`. Defaults also work on columns without an enum. Use a plain literal for a stored value and `default: { sql: 'CURRENT_TIMESTAMP' }` for a SQLite expression on a timestamp column. Normalize both forms into the existing tagged `SqlDefault` internally. An enum default outside the allowed values should fail schema validation with the column path.

The query result contains `id`, `title`, and `status`, with `status` typed as `'open' | 'done'`.

```ts
const query = kunii(env.DB, schema).todos
  .where({ userId: 42, status: 'open' })
  .select(['id', 'title', 'status'])
  .orderBy({ id: 'desc' })
  .limit(10);

const result = await query.many();
```

```json
{
  "success": true,
  "data": [{ "id": 19, "title": "Ship schema preview", "status": "open" }]
}
```

| What to inspect | Where to find it |
| --- | --- |
| Table names, allowed filter values, and projected result types | Editor completion and hover at the query site. `tsc --noEmit` gives agents the same compile-time checks from the terminal. Apps using codegen can write declarations to `src/db/schema.generated.d.ts`. |
| Effective schema, initial DDL, and validation diagnostics | Today, call `validateSchema(schema)` for the normalized schema or a path such as `tables.todos.columns.userId.references` and the missing target. `buildInitialSql` from `@kuratchi/kunii/migrations` accepts the effective schema. A proposed `kunii schema inspect src/db/schema.ts --json` command would expose all three in one place. |
| Compiled query and ordered bindings | `query.toSQL()` previews a SELECT, `query.toSQL({ update: values })` previews a write, and `db.previewBatch(stage)` previews the staged statements in order. Eager-loading previews report root include aliases in `deferredIncludes` when related queries depend on the first result. |
| Upgrade from an existing database | `runtime.previewMigration(env, 'DB')` or `previewDurableObjectMigrations(ctx.storage, schema)`. The live planner returns the starting and target versions, affected tables, ordered application statements, warnings, and blockers without writing application data or migration history. |

Example output from `query.toSQL()` for the query above.

```json
{
  "sql": "SELECT id, title, status FROM todos WHERE (userId = ?) AND (status = ?) ORDER BY id DESC LIMIT 10",
  "params": [42, "open"]
}
```

The inspect command would show the enum in the effective schema and `"status" TEXT NOT NULL DEFAULT 'open' CHECK ("status" IN ('open', 'done'))` in the initial DDL. This gives the agent a way to verify the emitted constraint alongside the inferred TypeScript type.

### Schema and query evaluation

Use a small Workers app with `users` and `todos`. Give each run the same starting context and verify outcomes with tests. Keep the prompts free of API hints that would give one version an advantage.

1. Fetch a tenant's open todos, ordered by creation time, with selected owner fields.
2. Upsert a todo and return only its ID and status. Check conflict behavior and the inferred result.
3. Update one field inside a JSON column and batch a related write. Check that other fields survive and failures roll back where the backend contract guarantees atomicity.
4. Add an enum column, then rename a populated column in a forward migration. Check that invalid values are rejected and existing values and indexes survive.
5. Move tables into separate files and give two tables one shared column definition. Make a constraint change to one table only. Check that the other table and its effective schema remain unchanged. Then change the shared definition and confirm that the migration preview identifies every affected table.

Evaluate the resulting schema and query behavior. The release bar is zero silent schema or data regressions in these fixtures, useful diagnostics for invalid edits, and a clear path to reuse or customize a column without touching unrelated tables. Record when a task needs raw SQL and identify the missing Kunii operation.

### December 11 agent evaluation

Three agents independently implemented all five assignments against the same Workers app schema using the built Kunii package and its public docs and declarations. They reported friction before seeing the checks. The harness used local workerd with D1 and Durable Object SQLite. It passed 24 of 30 runtime checks and all six exact TypeScript projection assertions. The results describe task correctness and where agents considered switching tools while using Kunii.

| Task | Result across both backends |
| --- | --- |
| Tenant filter, sort, and projected owner | 6/6. The included owner contained only the display name. No matching keys appeared in the returned payload. |
| Composite upsert with `RETURNING` | 6/6. The conflict changed only title and status. The other tenant's row, original owner, and creation time survived. |
| JSON patch and batch | 6/6. The boolean and unrelated JSON fields survived, and a duplicate activity ID rolled the patch back. A separate zero-match probe found that the activity insert still committed when the tenant filter matched no row in all six runs. Staged callbacks have no affected-row result to branch on. |
| Add enum and rename a populated column | 6/6. The runtime rollout preserved titles and indexes, defaulted existing rows to open, and rejected an invalid value. |
| Compose tables and change a shared default | 0/6 for the full upgrade. V4 applied the local `NOT NULL` only to `activity.source`. All three previews found both affected tables by comparing normalized schemas. They got two warnings and no executable plan from the static diff. V5 rejected the live definition on both backends and left the V4 schema and history in place. |

All three agents used Kunii for the application code. Two said they would consider handwritten SQLite if they needed an exact offline migration file. No agent switched to Drizzle. The first concrete reason to reach for SQL was the migration inspection gap.

The shared-default blocker came from V4 creating `activity.source` as `TEXT DEFAULT 'app' NOT NULL` and the verifier comparing it with `TEXT NOT NULL DEFAULT 'app'`. The first static rename diff also rendered add then drop. Executing that SQL in disposable SQLite lost the original title.

#### Rerun after the migration fixes

The same three submissions passed all 30 Workers checks and six projection type assertions. The harness used the new live preview before V5 on each backend. It reported both rebuilds in execution order while V4 was still recorded. V5 preserved existing values, applied the new default, and kept the local constraint. [Paired migration regression tests](test/integration/migration-parity.test.ts) also cover previously deployed constraint ordering, native rename SQL, and a blocked rebuild with incoming foreign keys.

The README now normalizes literals before offline DDL generation. The static diff leaves declared renames to the runtime planner. The preview uses the same planner as execution and leaves application tables and migration history untouched, even for fresh and legacy databases.

#### Conditional batch follow-up

The dependent insert can opt in with `ifPreviousUpdateMatched: true`. The batch stages a SQLite guard immediately after the update and executes both statements in one native D1 batch or Durable Object `transactionSync`. The paired test reproduces the wrong-tenant update after an unrelated successful write and verifies that only the unrelated write commits. It also confirms both bulk rows insert after a match and a later duplicate ID rolls back the JSON update and dependent rows.

### Progress log

| Date | Status | Evidence and next action |
| --- | --- | --- |
| 2026-12-09 | Plan defined | The audit reproduced silently dropped DSL constraints and order-dependent mixin overrides. The current query client exposes broad table and include records, so the typed path needs its own verification. A prior Windows integration run failed to start the Workers runtime with `cloudflare:test-internal` missing. Recheck the integration environment and capture the baseline in milestone 0. |
| 2026-12-10 | Examples drafted | Added the TypeScript authoring example and expected inspection surfaces. Milestone 0 remains next. |
| 2026-12-10 | Rewrite deferred | Local probes showed that the current DSL can supply the same row metadata and that narrower query types catch the target mistakes. The SQLite probe exposed a projection and relation bug. Continue baseline collection and prioritize fixes on the current DSL. |
| 2026-12-10 | Object prototype verified | Added `KuniiSchemaDefinition` and shared `validateSchema`. Passed 228 unit and 226 Workers integration tests, type checks, and the build. |
| 2026-12-10 | Composition verified | The documented table modules type-check and pass `validateSchema` together. A local override of the shared column affected only `todos` in the effective schema. The migration-preview check for a change to the shared definition remains planned. |
| 2026-12-10 | Schema rewrite complete | Removed the string authoring API and converted the fixtures. Both README schemas compile and create their tables in SQLite. Passed 230 unit tests, 226 Workers integration tests, type checks, and the build. The migration parity tests verify that an equivalent schema can reuse an applied version and that a later rename preserves data and indexes. |
| 2026-12-10 | Known bugs rechecked | SQLite enforced the object-schema enum and validation rejected a missing foreign-key target. Property reordering stayed at the same version. Column declaration order remained significant. Eager loading still missed relations when a projection omitted its key or the foreign key used a custom name such as `ownerId`. Milestone 1 covers those cases. |
| 2026-12-10 | Eager loading fixed | Declared foreign keys drive both directions. The tests cover custom referenced keys, nested projections, alias collisions, ambiguous references, and relation failures through `many()`, `first()`, and `one()`. Passed 232 unit tests, 232 D1 and Durable Object integration tests, type checks, and the build. |
| 2026-12-10 | Typed query slice complete | Literal schemas and codegen feed the same query types. The shared Workers test exposed and verified a fix for boolean filter bindings on Durable Object SQLite. Passed 232 unit tests, 234 D1 and Durable Object integration tests, type checks, and the build. |
| 2026-12-11 | Typed writes and SQL previews complete | `toSQL()` and `previewBatch()` reuse the execution compiler without sending statements. Bulk writes apply omitted defaults. Batch writes return decoded JSON and roll back on a constraint failure on both backends. Passed 234 unit tests, 236 Workers integration tests, type checks, and the build. Next is the agent task evaluation. |
| 2026-12-11 | Agent evaluation run | Three implementations passed 24 of 30 Workers checks and all projection type checks. The shared-default upgrade failed on both backends. The [evaluation results](#december-11-agent-evaluation) record the reproduction and the migration preview gap. |
| 2026-12-11 | Migration fixes and agent rerun complete | All 30 agent checks passed on D1 and Durable Object SQLite. The shared-default upgrade preserves data on both backends, and the live preview returns rebuilds, renames, and blockers without writes. The [rerun results](#rerun-after-the-migration-fixes) record the open conditional-batch question. |
| 2026-12-11 | Conditional batches complete | Both Workers backends skipped the dependent insert on a zero-match update and rolled back the update when the insert failed. Passed 237 unit tests, 241 Workers integration tests, type checks, and the build. |

Update this log when a milestone starts, completes, or becomes blocked. Mark a milestone **Done** only after its exit criteria pass and the row links to the commit, tests, or evaluation results. On a blocked row, name the blocker and the next check. Keep the status at the top pointed at the active milestone.

## Near-Term Cleanup

- Keep D1 and Durable Object integration coverage paired for behavior that
  touches SQLite execution semantics.
- Keep type checks focused on the TypeScript schema and Kunii's fluent
  API, while preserving intentional escape hatches for JSON paths, relation
  predicates, and runtime-filtered fields.
- Keep runtime migrations automatic and versioned. Use explicit rename intent,
  verified rebuild plans, and atomic execution to preserve existing data.
- Review public docs against the current behavior: default inserts,
  undefined-field omission, nested includes, JSON-path include filters,
  top-N writes, and migration safety warnings.

## Product Direction

- Improve generated relation result types for common include shapes.
- Extend the runtime migration specification in MIGRATIONS.md with coordinated
  dependency rebuilds and configurable execution for large migrations.
- Tighten observability around migrations and batch execution in Workers.
- Keep the query API small and predictable; add new operators only when they
  remove real Cloudflare application friction.
