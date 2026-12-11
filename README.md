# Kunii

Lightweight, zero-dependency, Workers-native ORM for **Cloudflare D1** and **Durable Object SQLite**.

**[Full Documentation → https://kuratchi.dev/docs/kunii](https://kuratchi.dev/docs/kunii)**

---

## Install

```bash
npm install @kuratchi/kunii
```

---

## Quick Start

### 1. Define your schema

Define tables and columns with plain TypeScript objects. The keys are the SQLite names.

```ts
// src/db/schema.ts
import type { KuniiSchemaDefinition } from '@kuratchi/kunii';

export const appSchema = {
  name: 'app',
  version: 1,
  tables: {
    users: {
      columns: {
        id: { type: 'integer', primaryKey: true },
        email: { type: 'text', notNull: true, unique: true },
        tier: { type: 'text', enum: ['free', 'pro', 'enterprise'], default: 'free' },
        meta: { type: 'json' },
      },
    },
    todos: {
      columns: {
        id: { type: 'integer', primaryKey: true },
        userId: {
          type: 'integer',
          notNull: true,
          references: { table: 'users', column: 'id', onDelete: 'cascade' },
        },
        title: { type: 'text', notNull: true },
        done: { type: 'integer', mode: 'boolean', notNull: true, default: false },
        created_at: { type: 'text', notNull: true, default: { sql: 'CURRENT_TIMESTAMP' } },
      },
      indexes: {
        idx_todos_user_done: { columns: ['userId', 'done'] },
      },
    },
  },
  virtualTables: {
    todos_fts: {
      module: 'fts5',
      columns: ['title'],
      options: ["tokenize='porter unicode61'"],
    },
  },
} as const satisfies KuniiSchemaDefinition;
```

Use `default: 'free'` for a literal or `default: { sql: 'CURRENT_TIMESTAMP' }` for a SQLite expression. Columns can use `text`, `integer`, `real`, `blob`, or `json`. For integer-backed application values, use `mode: 'boolean'` or `mode: 'timestamp_ms'`. Call `validateSchema(appSchema)` to inspect the effective schema without opening a database.

For an application that used the retired string DSL, see [Converting a schema definition](MIGRATIONS.md#converting-a-schema-definition).

#### Split tables and reuse columns

Export table definitions from their own files. Use a shared column definition where the tables should have the same behavior.

```ts
// db/columns.ts
export const createdAt = {
  type: 'text',
  notNull: true,
  default: { sql: 'CURRENT_TIMESTAMP' },
} as const;
```

```ts
// db/users.ts
import type { KuniiTableDefinition } from '@kuratchi/kunii';
import { createdAt } from './columns.js';

export const users = {
  columns: { id: { type: 'integer', primaryKey: true }, createdAt },
} as const satisfies KuniiTableDefinition;
```

```ts
// db/todos.ts
import type { KuniiTableDefinition } from '@kuratchi/kunii';
import { createdAt } from './columns.js';

export const todos = {
  columns: {
    id: { type: 'integer', primaryKey: true },
    ownerId: { type: 'integer', notNull: true, references: { table: 'users', column: 'id' } },
    title: { type: 'text', notNull: true },
    createdAt,
  },
} as const satisfies KuniiTableDefinition;
```

```ts
// db/schema.ts
import { validateSchema, type KuniiSchemaDefinition } from '@kuratchi/kunii';
import { todos } from './todos.js';
import { users } from './users.js';

export const appSchema = {
  name: 'app',
  version: 1,
  tables: { users, todos },
} as const satisfies KuniiSchemaDefinition;

validateSchema(appSchema);
```

The keys in `tables` give the tables their SQLite names. Foreign keys name those tables, so reference checking can run on the assembled schema. The version belongs to the assembled schema. Changing a shared definition can change every table that imports it and may require a forward migration. For larger fragments, standard object spread works. When spread keys overlap, JavaScript keeps the last value. Listing shared columns by name makes each table's choices visible.

### 2. Connect to D1

Pass your D1 binding and schema to `kunii()`. Passing the schema gives you surgical JSON path queries, automatic JSON serialization/parsing, relation loading, and insert field validation out of the box:

```ts
import { kunii } from '@kuratchi/kunii';
import { env } from 'cloudflare:workers';
import { appSchema } from './schema';

// Immediate binding
const db = kunii(env.DB, appSchema);

// Or lazy getter for module-level singletons (resolved at query time)
const lazyDb = kunii(() => env.DB, appSchema);

await db.todos.insert({ userId: 1, title: 'Ship Kunii' });
const todos = await db.todos.where({ done: false }).orderBy({ created_at: 'desc' }).many();
```

### 3. Connect to Durable Object SQLite

Inside a Durable Object, initialize synchronously in the constructor with `initKuniiDO()`:

```ts
import { DurableObject } from 'cloudflare:workers';
import { initKuniiDO } from '@kuratchi/kunii';
import { appSchema } from './schema';

export class OrgDO extends DurableObject {
  db;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = initKuniiDO(ctx.storage, appSchema);
  }

  async listTodos() {
    return this.db.todos.orderBy({ created_at: 'desc' }).many();
  }
}
```

`initKuniiDO(ctx.storage, schema)` runs the same versioned migration engine as D1 synchronously, using `transactionSync` for atomic migrations. It supports the same rename hints, verified rebuilds, index updates, rollback protection, and pending-change rules. It also attaches `transactionSync` for atomic `db.batch()` calls and returns a schema-aware `kunii` client. Pass `ctx.storage` to supply transaction support. Bare `ctx.storage.sql` without an attached transaction function retains the executor-only additive fallback.

---

## Setup & Framework Adapters

Kunii is built specifically for Cloudflare Workers. Every framework adapter runs `migrateOnce(env)` on the first request per Worker isolate and exposes schema-aware clients. Direct query clients (`kunii`, `orm.db`, and `orm.clients`) never run DDL on their own.

| Environment | Import Path | Helper | Where Clients Live |
| :--- | :--- | :--- | :--- |
| **Plain Workers** | `@kuratchi/kunii` | `orm.migrateOnce(env)` + `orm.db(env, 'DB')` | Returned directly |
| **Koze** | `@kuratchi/kunii/koze` | `orm.middleware({ locals: 'kunii' })` | `ctx.locals.kunii.DB` (opt-in) |
| **SvelteKit** | `@kuratchi/kunii/sveltekit` | `orm.handle()` | `event.locals.kunii.DB` |
| **Astro** | `@kuratchi/kunii/astro` | `orm.middleware()` | `context.locals.kunii.DB` |
| **Nuxt (Nitro)** | `@kuratchi/kunii/nuxt` | `orm.eventHandler()` | `event.context.kunii.DB` |
| **Next.js (OpenNext)** | `@kuratchi/kunii/next` | `orm.route(handler)` | `{ db }` handler context (`db.DB`) |

### Plain Cloudflare Workers

```ts
import { initKuniiORM } from '@kuratchi/kunii';
import { appSchema } from './schema';

const orm = initKuniiORM({ DB: appSchema });

export default {
  async fetch(request: Request, env: Env) {
    await orm.migrateOnce(env);
    const db = orm.db(env, 'DB');
    const todos = await db.todos.orderBy({ created_at: 'desc' }).many();
    return Response.json(todos.data);
  },
};
```

### Koze

```ts
// src/middleware.ts
import { defineMiddleware } from '@kuratchi/koze';
import { initKuniiORM } from '@kuratchi/kunii/koze';
import { appSchema } from './server/schemas/app';

const orm = initKuniiORM({ DB: appSchema });

export default defineMiddleware({
  orm: orm.middleware({ locals: 'kunii' }),
});
```

### SvelteKit (`@sveltejs/adapter-cloudflare`)

```ts
// src/hooks.server.ts
import { initKuniiORM } from '@kuratchi/kunii/sveltekit';
import { appSchema } from '$lib/server/schemas/app';

const orm = initKuniiORM({ DB: appSchema });

export const handle = orm.handle(); // populates event.locals.kunii.DB
```

### Astro (`@astrojs/cloudflare`)

```ts
// src/middleware.ts
import { initKuniiORM } from '@kuratchi/kunii/astro';
import { appSchema } from './schemas/app';

const orm = initKuniiORM({ DB: appSchema });

export const onRequest = orm.middleware(); // populates context.locals.kunii.DB
```

### Nuxt (Nitro on Cloudflare)

```ts
// server/middleware/orm.ts
import { initKuniiORM } from '@kuratchi/kunii/nuxt';
import { appSchema } from '../schemas/app';

const orm = initKuniiORM({ DB: appSchema });

export default orm.eventHandler(); // populates event.context.kunii.DB
```

### Next.js (`@opennextjs/cloudflare`)

```ts
// app/api/todos/route.ts
import { initKuniiORM } from '@kuratchi/kunii/next';
import { appSchema } from '@/server/schemas/app';

const orm = initKuniiORM({ DB: appSchema });

export const GET = orm.route(async ({ db }) => {
  const todos = await db.DB.todos.many();
  return Response.json(todos.data);
});
```

> 📖 See [Framework Adapters](https://kuratchi.dev/docs/kunii/framework-adapters) and [Koze Integration](https://kuratchi.dev/docs/kunii/koze-integration) for multi-database configurations and custom binding resolution.

---

## Querying & API Surface

There is one core interface: `Table<Row>`. `db.users` *is* an empty query representing all rows. Every method either continues the chain (returns `Table<Row>`) or terminates it (returns `Promise<QueryResult<T>>` or `Promise<boolean>` for `exists()`).

Cardinality always comes from the chain, never the verb:

```ts
await db.users.many();                                    // all rows
await db.users.where({ id: 1 }).first();                  // first matching row (or undefined)
await db.users.where({ id: 1 }).one();                    // exact single row (errors if 0 or >1)
await db.users.where({ email: 'a@b.com' }).exists();      // boolean
await db.users.where({ tier: 'pro' }).count();            // row count
await db.users.where({ tier: 'pro' }).distinct('email');  // distinct values array

// Writes require a preceding .where() to prevent accidental full-table mutations
await db.users.where({ id: 1 }).update({ tier: 'pro' });  // updates matching rows
await db.users.where({ tier: 'free' }).delete();          // deletes matching rows

// Chain .limit(1) with .orderBy() to narrow a broad update/delete to one row
await db.todos
  .where({ done: 0 })
  .orderBy({ created_at: 'asc' })
  .limit(1)
  .update({ done: 1 });
```

### Filtering (`where` & `whereAny`)

`where({ ... })` reads value shapes for common predicates and accepts an operator object for everything else:

```ts
// Value-shape shortcuts
db.users.where({ id: 1 })                          // id = 1
db.users.where({ deleted_at: null })               // deleted_at IS NULL
db.users.where({ tier: ['pro', 'enterprise'] })    // tier IN (SELECT value FROM json_each(?))

// Operator objects
db.users.where({ age: { gte: 18, lt: 65 } })       // age >= 18 AND age < 65
db.users.where({ score: { between: [50, 100] } })  // score BETWEEN 50 AND 100
db.users.where({ email: { contains: '50%' } })     // LIKE '%50\%%' ESCAPE '\' (auto-escapes % and _)
db.users.where({ name: { like: 'Ada%' } })         // raw LIKE pattern
db.users.where({ name: { notLike: '%bot%' } })     // raw NOT LIKE pattern
db.users.where({ tier: { notIn: ['banned'] } })    // NOT IN via json_each
db.users.where({ bio: { isNull: false } })         // IS NOT NULL

// OR groups — entries OR together, keys inside each entry AND together
db.users.whereAny([
  { tier: 'pro' },
  { tier: 'enterprise', age: { gte: 21 } },
])

// Raw parameterized SQL escape hatch
db.users.sql({ query: 'LOWER(email) = ?', params: ['ada@example.com'] })
```

- **Unbounded `IN` lists:** Both array shortcuts (`{ id: [...] }`) and `{ in: [...] }` / `{ notIn: [...] }` compile to `SELECT value FROM json_each(?)` with a single bound JSON parameter—bypassing D1's placeholder limit even with 10,000+ items.
- **Predictable empty arrays:** `{ id: [] }` / `{ in: [] }` compiles to `WHERE 0` (matches nothing); `{ notIn: [] }` compiles to `WHERE 1` (matches everything).

> 📖 See [Querying](https://kuratchi.dev/docs/kunii/querying) for the complete reference.

---

## First-Class JSON Columns

Set a column's `type` to `'json'` and Kunii compiles dotted paths and array indexes to surgical SQLite JSON expressions—no manual `json_extract` and no hauling full blobs into your Worker just to filter or patch a field.

```ts
// Reads compile to `->>` (SQL-typed extraction)
await db.users.where({ 'meta.profile.tier': 'pro' }).many();
// -> SELECT * FROM users WHERE meta ->> '$.profile.tier' = ?

await db.users.where({ 'meta.tags[0]': 'founder' }).orderBy({ 'meta.score': 'desc' }).many();
await db.users.select(['id', 'meta.profile.tier']).many();

// Writes compile to `json_set(...)` — multiple paths on the same column merge into one call
await db.users.where({ id: 1 }).update({
  'meta.tier': 'pro',
  'meta.seats': 5,
  'meta.flags': { beta: true }, // nested objects/arrays bind safely via json(?)
});
// -> UPDATE users SET meta = json_set(meta, '$.tier', ?, '$.seats', ?, '$.flags', json(?)) WHERE id = ?
```

> 📖 See [JSON Columns](https://kuratchi.dev/docs/kunii/json-columns) for details.

---

## Relations

Declare foreign keys with `references: { table, column }` to enable relation predicates and eager loading. `include()` follows those references in either direction, including custom column names and referenced keys other than `id`. If two references connect the same tables, use `localKey` and `foreignKey` to pick the columns on the current and included tables. Matching keys omitted from `select()` stay internal. A failed eager-load query returns `success: false` with the relation and database error.

```ts
// Filter parents by child existence or count
await db.users.where({ todos: { any: { done: 0 } } }).many();   // EXISTS (...)
await db.users.where({ todos: { none: {} } }).many();           // NOT EXISTS (...)
await db.users.where({ todos: { gte: 5 } }).many();             // (SELECT count(*) ...) >= 5
await db.users.where({ todos: { between: [1, 10] } }).many();   // count BETWEEN 1 AND 10

// Filtered eager loading
await db.users.include({
  todos: {
    where: { done: 0 },
    orderBy: { created_at: 'desc' },
    limit: 5,                   // top 5 PER USER via ROW_NUMBER() window function
    select: ['id', 'title'],    // Only these fields are returned on each todo
  },
}).many();
```

> 📖 See [Relations](https://kuratchi.dev/docs/kunii/relations) for nested predicates and custom key mappings.

---

## Writes, Upserts & Atomic Batches

With a typed schema, inserts and upserts check required columns, nullable fields, and enum values. Omit a column to use its schema default or generated integer primary key. An explicit `null` is accepted for nullable columns. An upsert can target a primary key, unique column, or composite unique index.

```ts
// data contains an array of { id, email } rows on success
const { data } = await db.users.returning(['id', 'email'])
  .insert({ email: 'ada@example.com', meta: {} });

await db.users.upsert({
  values: { id: 1, email: 'ada@example.com', tier: 'pro' },
  onConflict: 'id',
  update: { tier: 'pro', 'meta.upgraded': true },
});

const stage = (async tx => {
  await tx.users.where({ id: 1 }).update({ tier: 'pro' });
  await tx.todos.insert(
    { userId: 1, title: 'Onboarding complete' },
    { ifPreviousUpdateMatched: true },
  );
}) satisfies Parameters<typeof db.batch>[0];
const statements = await db.previewBatch(stage);
const batchResult = await db.batch(stage);
```

`returning()` without a column list returns the full row. JSON path updates check the root against declared JSON columns and accept JSON values such as strings, booleans, arrays, and objects. In a batch, calls on `tx` stage writes. `batch()` executes them atomically on D1 and on Durable Objects with `transactionSync`. `previewBatch()` returns the same statements and bindings in order without sending them to the database.

Use `ifPreviousUpdateMatched: true` on an insert immediately after its update. SQLite inserts the rows only if the update affected a row. The option works with bulk inserts and `returning()`, which returns an empty array when the insert is skipped. A failed dependent insert rolls back the update. Conditional inserts require native D1 batch support or a Durable Object initialized with `ctx.storage` for `transactionSync`.

### Preview SQL and bindings

Call `toSQL()` to inspect the SELECT compiled for `many()`. Pass a write operation to preview the corresponding insert, upsert, update, or delete on the same builder. The preview uses the execution compiler and returns `{ sql, params }` with bindings in placeholder order.

```ts
const query = db.users.where({ id: 1 }).select(['id', 'email']);
const read = query.toSQL();

const write = db.users.where({ id: 1 }).returning(['id'])
  .toSQL({ update: { 'meta.upgraded': true } });
// {
//   sql: "UPDATE users SET meta = json_set(meta, '$.upgraded', json(?)) WHERE id = ? RETURNING id",
//   params: ['true', 1],
// }
```

For eager loads, the SELECT preview also lists `deferredIncludes` whose bindings depend on rows returned by the first query. A preview throws for a statement Kunii cannot stage and returns `undefined` for an empty bulk write. Database constraints are checked during execution.

> 📖 See [Writes and Transactions](https://kuratchi.dev/docs/kunii/writes-and-transactions) for details.

---

## Aggregates & Reporting

Run scalar aggregates directly or combine object-form `select()` with `groupBy()` and `having()`:

```ts
const totalViews = await db.posts.where({ published: 1 }).sum('views'); // number | null
const avgScore = await db.users.avg('meta.score');                      // JSON paths work too

const topAuthors = await db.posts
  .where({ published: 1 })
  .select({
    userId: true,
    totalViews: { sum: 'views' },
    postCount: { count: '*' },
    uniqueTags: { countDistinct: 'tag' },
  })
  .groupBy('userId')
  .having({ postCount: { gte: 5 }, totalViews: { gte: 1000 } })
  .orderBy({ totalViews: 'desc' })
  .limit(10)
  .many();
```

> 📖 See [Aggregates and Reporting](https://kuratchi.dev/docs/kunii/aggregates-and-reporting) for details.

---

## Type Generation (`@kuratchi/kunii/codegen`)

Plain TypeScript schemas declared with `as const satisfies KuniiSchemaDefinition` infer query types directly. The schema guides filter and sort fields, enum values, and includes. A projection narrows `data` on `many()`, `first()`, and `one()`.

```ts
const db = kunii(env.DB, appSchema);
const { data } = await db.todos
  .where({ done: false })
  .orderBy({ created_at: 'desc' })
  .select(['id', 'title'])
  .include({ owner: { table: 'users', select: ['email'] } })
  .many();
// data?.[0] has id, title, and owner. owner can be undefined.
```

Object selections infer aliases and aggregate results. JSON-path results are `unknown` until narrowed by the caller. An integer-backed boolean column accepts boolean filters and returns its stored numeric value. For filters built dynamically at runtime, pass an explicitly typed `Where` object.

Use code generation for a runtime-built schema or to supply application types for whole JSON columns on the main row. The generator accepts your TypeScript schema or a normalized `DatabaseSchema` and emits a typed client with its relation metadata:

```ts
import { generateTypes } from '@kuratchi/kunii/codegen';
import { writeFile } from 'node:fs/promises';
import { appSchema } from './schema';

const dts = generateTypes(appSchema, {
  ormName: 'AppOrm',
  jsonShapes: {
    users: { meta: "import('./types').UserMeta" },
  },
});

await writeFile('src/db-types.d.ts', dts);
```

Type your client with the generated interface:

```ts
import { kunii } from '@kuratchi/kunii';
import type { AppOrm } from './db-types';
import { appSchema } from './schema';

const db = kunii(env.DB, appSchema) as unknown as AppOrm;
const user = await db.users.where({ id: 1 }).first();
// user.data?.email -> string
// user.data?.tier  -> "free" | "pro" | "enterprise" | null
```

> 📖 See [Type Generation](https://kuratchi.dev/docs/kunii/type-generation) for details.

---

## Migrations & Schema Drift Checks

When using `initKuniiORM` (or framework adapters), Kunii automatically tracks and applies schema changes at runtime in a `_kuratchi_migrations` table.

The D1 migrator creates missing tables, columns, and indexes. It preserves columns and indexes omitted from the target schema, including objects created outside Kunii. A forward version can rename a column with `mobile: { type: 'text', renameFrom: 'phone' }` in its table's columns. Keep the hint until supported databases have upgraded. Kunii also rebuilds fully verified tables for constraint and default changes when dependencies allow an atomic swap. See [the runtime migration specification](MIGRATIONS.md) for supported operations and dependency limits. Kunii logs migration warnings before executing the plan, and `migrateOnce(env)` returns each binding's result.

Increase `schema.version` for forward deployments. Kunii skips versions older than its recorded snapshot. With a native D1 binding, a newer version can also replace an index that Kunii created and whose live definition still matches its recorded definition. D1 commits the replacement and migration history together. Legacy history is upgraded in place. Deploy this version of Kunii to every active Worker before relying on rollback protection.

Preview a migration against the database you plan to upgrade. The preview uses the runtime planner and returns the recorded and target schema versions, affected tables, ordered application statements, warnings, and blockers. It reads the live schema and history without creating or updating either.

```ts
import { initKuniiORM } from '@kuratchi/kunii';
import { previewDurableObjectMigrations } from '@kuratchi/kunii/migrations';

const runtime = initKuniiORM({ DB: appSchema });
const d1Plan = await runtime.previewMigration(env, 'DB');

// Inside a Durable Object, pass storage so the planner sees transactionSync.
const objectPlan = previewDurableObjectMigrations(ctx.storage, appSchema);
```

Inspect `blockers` before deploying. `recordsMigration` also covers changes that only advance the schema version. `unresolved` means some requested changes would remain pending. Execution can still fail if rows violate a new constraint or the database changes after inspection.

For initial DDL or an offline comparison of two declarations, normalize the schemas first. The static diff warns when a rename needs runtime planning.

```ts
import { validateSchema } from '@kuratchi/kunii';
import { buildInitialSql, buildDiffSql } from '@kuratchi/kunii/migrations';

const effective = validateSchema(appSchema);
const initialSql = buildInitialSql(effective);
const offlineDiff = buildDiffSql(validateSchema(previousSchema), effective);
```

For a custom executor, `previewMigrations({ execute, client, schema })` inspects the live plan and `runMigrations({ execute, client, schema })` applies it. Include the native client so the planner can use atomic operations such as renames and rebuilds.

### Dev-mode Schema Drift Check & Legacy Helpers

If you manage migrations out-of-band, you can wire `assertSchemaInSync({ DB: appSchema })` in development to fail fast if the live D1 database has drifted from your TypeScript schema:

```ts
import { assertSchemaInSync, autoMigrate } from '@kuratchi/kunii';

export default defineMiddleware({
  // Fail fast in dev if migrations haven't been applied
  schemaCheck: import.meta.env.DEV ? assertSchemaInSync({ DB: appSchema }) : null,
  // Or use the standalone autoMigrate middleware helper
  migrate: autoMigrate({ DB: appSchema }),
});
```

> 📖 See [Migrations](https://kuratchi.dev/docs/kunii/migrations) for full details.

---

## Testing

Kunii ships with three verification suites:

- **Unit (`bun run test`)** — Fast (~220ms) SQL compilation and runtime behavioral suite (217 tests across 18 test files).
- **Typecheck (`bun run test:types`)** — Static type inference assertions (`tsc --noEmit`).
- **Integration (`bun run test:integration`)** — Runs inside `workerd` via `@cloudflare/vitest-pool-workers` against a real Cloudflare D1 binding and a real Durable Object `SqlStorage`.

Run everything with:

```bash
bun run test:all
```

---

## License

MIT
