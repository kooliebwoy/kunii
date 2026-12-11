/**
 * `db.batch(callback)` — atomic multi-write.
 *
 * Inside the callback, write terminals stage SQL+params instead of
 * running them. After the callback resolves, the queue commits
 * atomically against the underlying binding (one HTTP RTT on D1, one
 * DO transaction on SqlStorage, sequential on plain executors).
 *
 * Read terminals throw inside batch — run them outside.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createMockExecutor, type MockExecutor } from './helpers.js';
import { kunii } from '../src/index.js';
import type { KuniiSchemaDefinition } from '../src/schema.js';

const schema: KuniiSchemaDefinition = {
  name: 'batch',
  version: 1,
  tables: {
    users: {
      columns: {
        id: { type: 'integer', primaryKey: true },
        email: { type: 'text' },
        tier: { type: 'text' },
      },
    },
    audit: {
      columns: {
        id: { type: 'integer', primaryKey: true },
        event: { type: 'text' },
        userId: { type: 'integer' },
      },
    },
  },
};

describe('db.batch()', () => {
  let m: MockExecutor;
  let db: ReturnType<typeof kunii>;

  beforeEach(() => {
    m = createMockExecutor();
    // Adapter config path — exercises the sequential-fallback commit
    // branch since there's no native batch on a mock executor.
    db = kunii({ adapter: 'executor', execute: m.execute }, schema);
  });

  it('commits multiple writes from a callback', async () => {
    const result = await db.batch(async (tx: any) => {
      await tx.users.where({ id: 1 }).update({ tier: 'pro' });
      await tx.audit.insert({ event: 'tier_change', userId: 1 });
    });
    expect(result.success).toBe(true);
    expect(result.results).toHaveLength(2);
    expect(m.calls).toHaveLength(2);
    expect(m.calls[0].sql).toBe('UPDATE users SET tier = ? WHERE id = ?');
    expect(m.calls[0].params).toEqual(['pro', 1]);
    expect(m.calls[1].sql).toBe(
      'INSERT INTO audit (event, userId) VALUES (?, ?)'
    );
    expect(m.calls[1].params).toEqual(['tier_change', 1]);
  });

  it('staged terminals do not execute until commit', async () => {
    let executedDuringCallback = 0;
    await db.batch(async (tx: any) => {
      await tx.users.where({ id: 1 }).update({ tier: 'pro' });
      executedDuringCallback = m.calls.length;
      await tx.audit.insert({ event: 'x', userId: 1 });
    });
    // No DB calls happened during the callback (only after).
    expect(executedDuringCallback).toBe(0);
    expect(m.calls).toHaveLength(2);
  });

  it('empty callback commits with empty result', async () => {
    const result = await db.batch(async () => {});
    expect(result.success).toBe(true);
    expect(result.results).toEqual([]);
    expect(m.calls).toHaveLength(0);
  });

  it('callback throwing returns failure with error', async () => {
    const result = await db.batch(async () => {
      throw new Error('boom');
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/batch callback threw/);
    expect(m.calls).toHaveLength(0);
  });

  it('reads inside batch throw a clear error', async () => {
    const result = await db.batch(async (tx: any) => {
      await tx.users.where({ id: 1 }).first();
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/'first' is not supported inside batch/);
  });

  it('reads via many() inside batch throw too', async () => {
    const result = await db.batch(async (tx: any) => {
      await tx.users.many();
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/'many' is not supported inside batch/);
  });

  it('chains compose normally inside batch', async () => {
    await db.batch(async (tx: any) => {
      await tx.users
        .where({ tier: 'free' })
        .update({ tier: 'pro' });
    });
    expect(m.calls[0].sql).toBe(
      'UPDATE users SET tier = ? WHERE tier = ?'
    );
  });

  it('returning() inside batch is recorded and commits with RETURNING clause', async () => {
    await db.batch(async (tx: any) => {
      await tx.users.returning().insert({ email: 'a@b.com' });
    });
    expect(m.calls[0].sql).toBe(
      'INSERT INTO users (email) VALUES (?) RETURNING *'
    );
  });

  it('previews reads, writes, and batches without calling the executor', async () => {
    const query = db.users.select(['id', 'tier']).where({ id: 1 }).orderBy({ id: 'desc' }).limit(1);
    const select = query.toSQL();
    const update = db.users.where({ id: 1 }).returning(['tier']);
    const patch = { tier: 'pro' };
    const statement = update.toSQL({ update: patch });
    const writes = (async tx => {
      await tx.users.where({ id: 1 }).returning(['tier']).update(patch);
      await tx.audit.insert({ event: 'tier_change', userId: 1 });
    }) satisfies Parameters<typeof db.batch>[0];
    const batch = await db.previewBatch(writes);

    expect(select).toEqual({ sql: 'SELECT id, tier FROM users WHERE id = ? ORDER BY id DESC LIMIT 1', params: [1] });
    expect(batch).toEqual([statement, { sql: 'INSERT INTO audit (event, userId) VALUES (?, ?)', params: ['tier_change', 1] }]);
    expect(m.calls).toEqual([]);

    await query.many();
    await update.update(patch);
    await db.batch(writes);
    expect(m.calls).toEqual([select, statement, ...batch]);
  });

  it('reports invalid preview writes and prevents partially staged batches', async () => {
    expect(() => db.users.toSQL({ delete: true })).toThrow('Delete requires a where clause');
    expect(db.users.toSQL({ insert: [] })).toBeUndefined();
    const writes = (async tx => {
      await tx.audit.insert({ event: 'discard' });
      await tx.users.update({ tier: 'pro' });
    }) satisfies Parameters<typeof db.batch>[0];
    await expect(db.previewBatch(writes)).rejects.toThrow('update() requires a where clause');
    await expect(db.batch(writes)).resolves.toEqual({ success: false, results: [], error: 'update() requires a where clause' });
    expect(m.calls).toEqual([]);
  });

  it('requires the conditional insert to follow an update', async () => {
    const writes = (async tx => {
      await tx.users.where({ id: 1 }).update({ tier: 'pro' });
      await tx.audit.insert({ event: 'unrelated' });
      await tx.audit.insert({ event: 'conditional' }, { ifPreviousUpdateMatched: true });
    }) satisfies Parameters<typeof db.batch>[0];
    const error = 'A conditional insert must immediately follow an update in the same batch';
    await expect(db.previewBatch(writes)).rejects.toThrow(error);
    await expect(db.batch(writes)).resolves.toEqual({ success: false, results: [], error });
    expect(m.calls).toEqual([]);
  });

  it('rejects a conditional batch before execution on bindings without atomic batch support', async () => {
    const writes = (async tx => {
      await tx.users.where({ id: 1 }).update({ tier: 'pro' });
      await tx.audit.insert({}, { ifPreviousUpdateMatched: true });
    }) satisfies Parameters<typeof db.batch>[0];
    const exec = vi.fn();
    const bareStorage = kunii({ exec }, schema);
    const error = 'Conditional inserts require D1 batch() or Durable Object transactionSync()';

    expect(await db.previewBatch(writes)).toEqual([
      { sql: 'UPDATE users SET tier = ? WHERE id = ?', params: ['pro', 1] },
      { sql: 'INSERT INTO audit (id) SELECT * FROM (VALUES (?)) WHERE changes() > 0', params: [null] },
    ]);
    await expect(db.batch(writes)).resolves.toEqual({ success: false, results: [], error });
    await expect(bareStorage.batch(writes)).resolves.toEqual({ success: false, results: [], error });
    expect(m.calls).toEqual([]);
    expect(exec).not.toHaveBeenCalled();
  });

  it('sequential commit stops on first error and reports it', async () => {
    // Set the responder so the first call succeeds, second fails.
    m.respond([
      { match: 'UPDATE users', result: { success: true, data: [], results: [] } },
      { match: 'INSERT INTO audit', result: { success: false, error: 'fk fail' } },
    ]);
    const result = await db.batch(async (tx: any) => {
      await tx.users.where({ id: 1 }).update({ tier: 'pro' });
      await tx.audit.insert({ event: 'x', userId: 999 });
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/fk fail/);
    // Both calls were attempted before failure surfaced.
    expect(m.calls).toHaveLength(2);
  });

  it('batch survives many writes (no D1 placeholder issue at queue level)', async () => {
    await db.batch(async (tx: any) => {
      for (let i = 0; i < 50; i++) {
        await tx.users.insert({ id: i, email: `u${i}@b.com` });
      }
    });
    expect(m.calls).toHaveLength(50);
  });
});
