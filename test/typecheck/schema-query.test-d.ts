import { initKuniiDO, initKuniiORM, kunii } from '../../src/index.js';
import type { KuniiSchemaDefinition, TypedQueryClient, Where } from '../../src/index.js';
import type { runTypedProjection } from '../integration/fixture-worker.js';

const schema = {
  name: 'typed', version: 1, tables: {
    users: { columns: {
      id: { type: 'integer', primaryKey: true },
      name: { type: 'text', notNull: true },
    } },
    todos: { columns: {
      id: { type: 'integer', primaryKey: true },
      ownerId: { type: 'integer', references: { table: 'users', column: 'id' } },
      title: { type: 'text', notNull: true },
      status: { type: 'text', notNull: true, enum: ['open', 'done'], default: 'open' },
      done: { type: 'integer', mode: 'boolean', notNull: true },
      meta: { type: 'json' },
      settings: { type: 'json', notNull: true, default: { sql: "('{}')" } },
    }, indexes: { ownerTitle: { columns: ['ownerId', 'title'], unique: true } } },
    notes: { columns: {
      id: { type: 'integer', primaryKey: true },
      todoId: { type: 'integer', references: { table: 'todos', column: 'id' } },
      body: { type: 'text', notNull: true },
    } },
  }, virtualTables: { search: { module: 'fts5', columns: ['body'] } },
} as const satisfies KuniiSchemaDefinition;

declare function expectType<T>(value: T): void;
const db = kunii({}, schema);
expectType<{ body: unknown }[] | undefined>((await db.search.select(['body']).many()).data);

// Source fields remain available to later chain steps after a projection.
const projected = await db.todos.select(['id', 'status']).where({ title: { contains: 'ship' } })
  .whereAny([{ status: { in: ['open'] } }, { id: { between: [1, 5] } }])
  .orderBy([{ title: 'desc' }, 'id ASC']).many();
expectType<{ id: number; status: 'open' | 'done' }[] | undefined>(projected.data);
// @ts-expect-error the selected row has no title
projected.data?.[0].title;

const withOwner = await db.todos.include({ owner: { table: 'users', select: ['name'] } })
  .select(['title']).where({ done: false }).one();
expectType<{ title: string; owner: { name: string } | undefined } | undefined>(withOwner.data);
// @ts-expect-error ownerId and related id were only used to match the rows
withOwner.data?.owner?.id;

const nested = await db.users.select(['name']).include({ todos: {
  where: { status: 'open', 'meta.rank': { gte: 1 } }, orderBy: { 'meta.rank': 'desc' }, select: ['title'],
  include: { notes: { select: ['body'] } },
} }).first();
expectType<{ name: string; todos: { title: string; notes: { body: string }[] }[] } | undefined>(nested.data);
expectType<{ id: number; status: 'open' | 'done'; done: number } | undefined>(
  (await db.todos.select({ id: true, status: true, done: true }).one()).data,
);
const computed = await db.todos.select({ state: 'status', count: { count: '*' }, average: { avg: 'id' }, path: 'meta.rank' })
  .groupBy('status').orderBy({ count: 'desc' }).first();
expectType<{ state: 'open' | 'done'; count: number; average: number | null; path: unknown } | undefined>(computed.data);

db.users.where({ todos: { any: { status: 'open' } } });
const runtimeFilter: Where = { [String(Date.now())]: 'open' };
db.todos.where(runtimeFilter);
db.todos.where({ 'meta.items[0].name': 'a' });

// @ts-expect-error unknown application table
db.todoz;
// @ts-expect-error unknown filter key
db.todos.where({ id: 1, stauts: 'open' });
// @ts-expect-error enum filter checks literal values
db.todos.where({ status: 'invalid' });
// @ts-expect-error enum operator checks array values
db.todos.where({ status: { in: ['invalid'] } });
// @ts-expect-error undeclared JSON path root
db.todos.where({ 'title.foo': 'text' });
// @ts-expect-error wrong value inside a relation predicate
db.users.where({ todos: { any: { status: 'invalid' } } });
// @ts-expect-error unknown order field
db.todos.orderBy({ stauts: 'asc' });
// @ts-expect-error unknown column in a string sort
db.todos.orderBy('stauts desc');
// @ts-expect-error unknown projection column
db.todos.select(['titel']);
// @ts-expect-error true selects a column of the same name
db.todos.select({ bogus: true });
// @ts-expect-error alias source must be a field
db.todos.select({ alias: 'bogus' });
// @ts-expect-error unknown relation
db.todos.include({ ownerz: true });
// @ts-expect-error include filters use the included table types
db.users.include({ todos: { where: { status: 'invalid' } } });
// @ts-expect-error child sort fields are checked
db.users.include({ todos: { orderBy: { stauts: 'desc' } } });
// @ts-expect-error nested include names are checked
db.users.include({ todos: { include: { annotationz: true } } });
// @ts-expect-error nested projections expose only selected fields
nested.data?.todos[0].notes[0].id;
// @ts-expect-error every whereAny branch checks its own filter
db.todos.whereAny([{ title: 'ship' }, { status: 'invalid' }]);
const badSort = { id: 'asc', stauts: 'desc' } as const;
// @ts-expect-error known sort fields do not make extra keys valid
db.todos.orderBy(badSort);

const d1 = initKuniiORM({ DB: schema });
expectType<{ title: string } | undefined>((await d1.db({}, 'DB').todos.select(['title']).first()).data);
expectType<{ title: string } | undefined>((await d1.clients({}).DB.todos.select(['title']).first()).data);
const object = initKuniiDO({}, schema);
expectType<{ title: string } | undefined>((await object.todos.select(['title']).first()).data);

// Code generation supplies the same query metadata for a runtime-built schema.
declare const generated: TypedQueryClient<{
  users: { row: { id: number; name: string }; json: never; boolean: never; references: {} };
  todos: { row: { id: number; ownerId: number; status: 'open' | 'done' }; json: never; boolean: never;
    references: { ownerId: { table: 'users'; column: 'id' } } };
}>;
expectType<{ id: number; users: { name: string } | undefined } | undefined>(
  (await generated.todos.select(['id']).include({ users: { select: ['name'] } }).first()).data,
);
// @ts-expect-error generated clients also check enum filters
generated.todos.where({ status: 'invalid' });

declare const workersResult: Awaited<ReturnType<typeof runTypedProjection>>;
expectType<{
  displayName: string | null;
  tier: 'free' | 'pro' | 'enterprise' | null;
  posts: { title: string; published: number | null; comments: { body: string }[] }[];
}[] | undefined>(workersResult.data);
// @ts-expect-error the underlying matching key stays internal on both backends
workersResult.data?.[0].posts[0].userId;

const inserted = await db.todos.returning(['id', 'status']).insert({ title: 'Draft', done: false });
expectType<{ id: number; status: 'open' | 'done' }[] | undefined>(inserted.data);
// @ts-expect-error RETURNING exposes only the requested fields
inserted.data?.[0].title;
db.todos.insert([{ title: 'Draft', done: false }, { title: 'Published', done: true, status: 'done', meta: null }]);
// @ts-expect-error missing required column without a default
db.todos.insert({ done: false });
// @ts-expect-error required columns are checked in each bulk row
db.todos.insert([{ title: 'Draft', done: false }, { title: 'Incomplete' }]);
// @ts-expect-error a default permits omission, not null in a NOT NULL column
db.todos.insert({ title: 'Draft', done: false, status: null });
// @ts-expect-error JSON columns also honor NOT NULL even when they have a default
db.todos.insert({ title: 'Draft', done: false, settings: null });
const misspelledWrite = { title: 'Draft', done: false, stauts: 'open' };
// @ts-expect-error known fields do not permit extra fields in a variable
db.todos.insert(misspelledWrite);

const upserted = await db.todos.returning(['id']).upsert({
  values: { ownerId: 1, title: 'Draft', done: false }, onConflict: ['title', 'ownerId'],
  update: { status: 'done', 'meta.flags.enabled': true },
});
expectType<{ id: number }[] | undefined>(upserted.data);
// @ts-expect-error a declared ordinary column is not a conflict target
db.todos.upsert({ values: { title: 'Draft', done: false }, onConflict: 'title', update: 'ignore' });
// @ts-expect-error unknown enum value in conflict update
db.todos.upsert({ values: { title: 'Draft', done: false }, onConflict: 'id', update: { status: 'invalid' } });
// @ts-expect-error JSON path writes require a declared JSON column at the root
db.todos.where({ id: 1 }).update({ 'title.foo': 1 });
// @ts-expect-error values at JSON paths must be JSON-compatible
db.todos.where({ id: 1 }).update({ 'meta.foo': () => 1 });
// @ts-expect-error RETURNING validates fields
db.todos.returning(['bogus']);

db.todos.where({ id: 1 }).returning(['status']).toSQL({ update: { status: 'open' } });
// @ts-expect-error write preview checks the same required columns as execution
db.todos.toSQL({ insert: { title: 'Missing done' } });
// @ts-expect-error write preview uses the declared conflict keys
db.todos.toSQL({ upsert: { values: { title: 'Draft', done: false }, onConflict: 'title', update: 'ignore' } });
await db.batch(async tx => {
  await tx.todos.returning(['id']).insert({ title: 'Draft', done: false });
  await tx.todos.where({ id: 1 }).update({ 'meta.flags.enabled': false });
  await tx.todos.insert({ title: 'Dependent', done: false }, { ifPreviousUpdateMatched: true });
  // @ts-expect-error conditional inserts still check required fields
  await tx.todos.insert({ status: 'open' }, { ifPreviousUpdateMatched: true });
  // @ts-expect-error the conditional flag is boolean
  await tx.todos.insert({ title: 'Dependent', done: false }, { ifPreviousUpdateMatched: 'yes' });
  // @ts-expect-error batch inserts require the same fields as direct inserts
  await tx.todos.insert({ status: 'open' });
  // @ts-expect-error batch filters check fields and values
  tx.todos.where({ status: 'invalid' });
  // @ts-expect-error batch staging has no read operations
  tx.todos.many();
  // @ts-expect-error unknown batch table
  tx.todoz;
});
// @ts-expect-error standalone inserts have no preceding batch update
db.todos.insert({ title: 'Dependent', done: false }, { ifPreviousUpdateMatched: true });
await db.previewBatch(async tx => {
  // @ts-expect-error preview uses the same typed transaction
  await tx.todos.update({ stauts: 'open' });
});
