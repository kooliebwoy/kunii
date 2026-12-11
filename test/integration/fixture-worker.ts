/**
 * Fixture worker for integration tests.
 *
 * Hosts a Durable Object that runs schema migrations against `ctx.storage`
 * via `autoMigrate()`, then constructs an ORM client via `kunii()`.
 * Tests interact with the DO over an RPC method `run()` that accepts a
 * JSON-serializable command and replays it against the ORM.
 *
 * Why a command shape instead of exposing the ORM proxy directly? The ORM's
 * fluent API uses chained method calls on a Proxy; that surface doesn't
 * cross the DO RPC boundary as-is (the proxy is local-only). The command
 * shape gives tests a JSON-safe transport that exercises the *same* ORM
 * code paths the D1 tests use. Tests share a helper (`runOnDO`) that hides
 * this serialization, so test source reads identically across backends.
 */

import { DurableObject } from 'cloudflare:workers';
import { autoMigrate, initKuniiDO, kunii } from '../../src/index.js';
import type { KuniiSchema, SchemaQueryClient } from '../../src/index.js';
import { runDurableObjectMigrations } from '../../src/migrations/index.js';
import type { KuniiSchemaDefinition } from '../../src/schema.js';

export const testSchema = {
  name: 'orm-integration',
  version: 1,
  tables: {
    users: {
      columns: {
        id: { type: 'integer', primaryKey: true },
        email: { type: 'text', notNull: true },
        name: { type: 'text' },
        tier: { type: 'text', enum: ['free', 'pro', 'enterprise'], default: 'free' },
        meta: { type: 'json' },
        deleted_at: { type: 'integer', mode: 'timestamp_ms' },
      },
    },
    events: {
      columns: {
        id: { type: 'integer', primaryKey: true },
        userId: { type: 'integer' },
        kind: { type: 'text', notNull: true },
        payload: { type: 'json' },
      },
    },
    posts: {
      columns: {
        id: { type: 'integer', primaryKey: true },
        userId: { type: 'integer', references: { table: 'users', column: 'id' } },
        title: { type: 'text', notNull: true },
        published: { type: 'integer', mode: 'boolean', default: 0 },
        createdAt: { type: 'integer' },
        views: { type: 'integer', default: 0 },
        meta: { type: 'json' },
      },
    },
    comments: {
      columns: {
        id: { type: 'integer', primaryKey: true },
        postId: { type: 'integer', references: { table: 'posts', column: 'id' } },
        body: { type: 'text', notNull: true },
      },
    },
    members: {
      columns: {
        id: { type: 'integer', primaryKey: true },
        handle: { type: 'text', notNull: true, unique: true },
        name: { type: 'text', notNull: true },
      },
    },
    assignments: {
      columns: {
        id: { type: 'integer', primaryKey: true },
        ownerRef: { type: 'text', references: { table: 'members', column: 'handle' } },
        title: { type: 'text', notNull: true },
      },
    },
  },
} as const satisfies KuniiSchemaDefinition;

export async function runTypedProjection(db: SchemaQueryClient<typeof testSchema>) {
  await db.users.insert([
    { id: 1, name: 'Ada', email: 'a@example.com', tier: 'pro' },
    { id: 2, name: 'Bob', email: 'b@example.com', tier: 'free' },
  ]);
  await db.posts.insert([
    { id: 10, userId: 1, title: 'Old', published: 1, createdAt: 10 },
    { id: 11, userId: 1, title: 'New', published: 1, createdAt: 20 },
    { id: 12, userId: 1, title: 'Draft', published: 0, createdAt: 30 },
  ]);
  await db.comments.insert({ id: 100, postId: 11, body: 'Published' });

  return db.users.select({ displayName: 'name', tier: true })
    .where({ tier: { in: ['pro', 'enterprise'] } })
    .orderBy({ name: 'asc' })
    .include({ posts: {
      where: { published: true }, orderBy: 'createdAt DESC', limit: 1, select: ['title', 'published'],
      include: { comments: { select: ['body'] } },
    } }).many();
}

export async function runTypedWrites(db: SchemaQueryClient<typeof testSchema>) {
  const rows = [
    { id: 11, email: 'draft@example.com', name: null, meta: { keep: 'original', flags: { reviewed: false } } },
    { id: 12, email: 'published@example.com', tier: 'pro' },
  ] as const;
  const insert = db.users.returning(['id', 'tier', 'name']);
  const insertPreview = insert.toSQL({ insert: rows });

  const stage = (async tx => {
    await tx.users.returning(['id']).insert({ id: 13, email: 'batch@example.com' });
    await tx.users.where({ id: 11 }).returning(['meta']).update({ 'meta.flags.approved': true });
  }) satisfies Parameters<typeof db.batch>[0];
  const batchPreview = await db.previewBatch(stage);
  const before = await db.users.count();

  const inserted = await insert.insert(rows);
  const returning = db.users.returning(['id', 'tier']);
  const options = {
    values: { id: 11, email: 'draft@example.com' },
    onConflict: 'id',
    update: { tier: 'enterprise', 'meta.flags.reviewed': true },
  } as const;
  const upsertPreview = returning.toSQL({ upsert: options });
  const upserted = await returning.upsert(options);

  const update = db.users.where({ id: 11 }).returning(['meta']);
  const patch = { 'meta.notes[0]': 'ready' } as const;
  const updatePreview = update.toSQL({ update: patch });
  const updated = await update.update(patch);

  const invalidBatch = await db.batch(async tx => {
    await tx.users.insert({ id: 99, email: 'discard@example.com' });
    await tx.users.update({ tier: 'pro' });
  });
  const discarded = await db.users.where({ id: 99 }).exists();
  const committed = await db.batch(stage);
  const failedCommit = await db.batch(async tx => {
    await tx.users.insert({ id: 14, email: 'rollback@example.com' });
    await tx.users.insert({ id: 13, email: 'duplicate-id@example.com' });
  });
  const rolledBack = !(await db.users.where({ id: 14 }).exists());
  const final = await db.users.where({ id: 11 }).select(['meta']).one();

  return {
    insertPreview, batchPreview, before, inserted, upsertPreview, upserted, updatePreview, updated,
    invalidBatch, discarded, committed, failedCommit, rolledBack, final,
  };
}

export async function runConditionalBatch(db: SchemaQueryClient<typeof testSchema>) {
  await db.users.insert([
    { id: 1, email: 'owner@example.com' },
    { id: 2, email: 'other@example.com' },
  ]);
  await db.posts.insert({ id: 11, userId: 1, title: 'Review me', meta: { reviewed: false, keep: 'original' } });

  const review = (userId: number, eventIds: number[], reviewed: boolean) => (async tx => {
    await tx.posts.where({ id: 11, userId }).update({ 'meta.reviewed': reviewed });
    await tx.events.returning(['id', 'payload']).insert(
      eventIds.map(id => ({ id, userId, kind: 'reviewed', payload: { postId: 11 } })),
      { ifPreviousUpdateMatched: true },
    );
  }) satisfies Parameters<typeof db.batch>[0];

  const matched = review(1, [92, 93], true);
  const preview = await db.previewBatch(matched);
  const before = await db.events.count();

  const skipped = await db.batch(async tx => {
    await tx.events.insert({ id: 90, kind: 'independent' });
    // This would fail on the duplicate ID if the previous update were ignored.
    await review(2, [91, 90], true)(tx);
  });
  const afterSkip = await db.posts.where({ id: 11 }).select(['meta']).one();
  const committed = await db.batch(matched);
  const sameValue = await db.batch(review(1, [95], true));
  const failed = await db.batch(review(1, [94, 93], false));
  const final = await db.posts.where({ id: 11 }).select(['meta']).one();
  const events = await db.events.select(['id']).orderBy({ id: 'asc' }).many();
  return { preview, before, skipped, afterSkip, committed, sameValue, failed, final, events };
}

interface Env {
  DB: D1Database;
  TEST_DO: DurableObjectNamespace<TestDO>;
}

/**
 * A serialized ORM call. Each step is a method invocation on the chain.
 * Example for `db.users.where({ id: 1 }).first()`:
 *   { table: 'users', steps: [['where', [{id:1}]], ['first', []]] }
 */
export type OrmCommand = {
  table: string;
  steps: [string, any[]][];
};

function applyCommand(db: Record<string, any>, cmd: OrmCommand): Promise<any> {
  let cursor: any = db[cmd.table];
  for (const [method, args] of cmd.steps) {
    const fn = cursor[method];
    if (typeof fn !== 'function') {
      throw new Error(`Unknown ORM method '${method}' on ${cmd.table}`);
    }
    cursor = fn.apply(cursor, args);
  }
  return Promise.resolve(cursor);
}

export class TestDO extends DurableObject<Env> {
  db: Record<string, any>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Pass ctx.storage (not ctx.storage.sql) so autoMigrate can pick up
    // transactionSync and attach it to the SqlStorage; kunii uses
    // that for atomic db.batch() commits.
    autoMigrate(ctx.storage, testSchema);
    this.db = kunii(ctx.storage.sql, testSchema);
  }

  async run(cmd: OrmCommand): Promise<any> {
    return await applyCommand(this.db, cmd);
  }

  async runTypedProjection() {
    return runTypedProjection(kunii(this.ctx.storage.sql, testSchema));
  }

  async runTypedWrites() {
    return runTypedWrites(kunii(this.ctx.storage.sql, testSchema));
  }

  async runConditionalBatch() {
    return runConditionalBatch(kunii(this.ctx.storage.sql, testSchema));
  }

  async runBatch(cmds: OrmCommand[]): Promise<any> {
    // Translate the queued OrmCommands into ORM operations inside a
    // single db.batch() callback so the writes commit atomically.
    return await this.db.batch(async (tx: any) => {
      for (const cmd of cmds) {
        let cursor: any = tx[cmd.table];
        for (const [method, args] of cmd.steps) {
          const fn = cursor[method];
          if (typeof fn !== 'function') {
            throw new Error(
              `Unknown ORM method '${method}' on ${cmd.table} in batch`
            );
          }
          cursor = fn.apply(cursor, args);
        }
        // The terminal call returned its result (a Promise) — await so
        // recording completes before moving on.
        await cursor;
      }
    });
  }

  async reset() {
    // Delete child tables before parents so FK constraints don't fire.
    const orderedTables = ['assignments', 'members', 'comments', 'posts', 'events', 'users'];
    for (const name of orderedTables) {
      try {
        this.ctx.storage.sql.exec(`DELETE FROM ${name}`);
      } catch {
        // table may not exist on first run
      }
    }
  }

  async migrateSchema(schema: KuniiSchemaDefinition): Promise<any> {
    return runDurableObjectMigrations(this.ctx.storage, schema);
  }

  initializeSchema(schema: KuniiSchema) {
    try {
      initKuniiDO(this.ctx.storage, schema);
      return { success: true, error: '' };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  }

  execChecked(sql: string) {
    try {
      return { rows: this.ctx.storage.sql.exec(sql).toArray(), error: '' };
    } catch (error) {
      return { rows: [], error: (error as Error).message };
    }
  }

  async exec(sql: string): Promise<any[]> {
    return this.ctx.storage.sql.exec(sql).toArray();
  }
}

export default {
  async fetch() {
    return new Response('ok');
  },
};
