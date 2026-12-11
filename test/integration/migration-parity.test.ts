import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { initKuniiORM } from '../../src/init.js';
import type { KuniiColumnDefinition, KuniiSchema, KuniiSchemaDefinition, KuniiTableDefinition } from '../../src/index.js';
import { previewDurableObjectMigrations } from '../../src/migrations/durable-object.js';
import { splitSqlStatements } from '../../src/migrations/utils.js';

async function database(backend: 'D1' | 'DO') {
  const table = 'parity_' + crypto.randomUUID().replaceAll('-', '');
  const stub = env.TEST_DO.get(env.TEST_DO.idFromName(table));
  const exec = async (sql: string): Promise<any[]> => {
    if (backend === 'D1') return (await env.DB.prepare(sql).all()).results;
    const result = await stub.execChecked(sql);
    if (result.error) throw new Error(result.error);
    return result.rows;
  };
  const migrate = async (schema: KuniiSchema) => {
    if (backend === 'DO') {
      const result = await stub.initializeSchema(schema);
      if (!result.success) throw new Error(result.error);
    } else await initKuniiORM({ DB: schema }).migrateOnce({ DB: env.DB });
  };
  const preview = (schema: KuniiSchema) => backend === 'D1'
    ? initKuniiORM({ DB: schema }).previewMigration(env, 'DB')
    : runInDurableObject(stub, (_, state) => previewDurableObjectMigrations(state.storage, schema));
  const schema = (version: number, columns: Record<string, KuniiColumnDefinition>, indexes?: KuniiTableDefinition['indexes']): KuniiSchemaDefinition => ({
    name: table, version, tables: { [table]: { columns: { id: { type: 'integer', primaryKey: true }, ...columns }, indexes } },
  });
  const history = () => exec(`SELECT version FROM _kuratchi_migrations WHERE schema_name = '${table}' ORDER BY version`);
  return { table, exec, migrate, preview, schema, history };
}

describe.each(['D1', 'DO'] as const)('%s public initialization migration parity', backend => {
  it('adopts an equivalent object definition and preserves rows and indexes through later edits', async () => {
    const { table, exec, migrate, preview, schema, history } = await database(backend);
    await migrate({ name: table, version: 1, tables: [{ name: table, columns: [
      { name: 'id', type: 'integer', primaryKey: true },
      { name: 'title', type: 'text', default: { kind: 'value', value: 'draft' }, notNull: true },
    ] }] });
    await exec(`INSERT INTO ${table} (id, title) VALUES (1, 'keep me')`);

    const title = { type: 'text', notNull: true, default: 'draft' } as const;
    await migrate(schema(1, { title }));
    expect(await history()).toHaveLength(1);

    const status = { type: 'text', notNull: true, enum: ['open', 'done'], default: 'open' } as const;
    const indexes = { [`${table}_status`]: { columns: ['status'] } };
    await migrate(schema(2, { title, status }, indexes));
    await expect(exec(`INSERT INTO ${table} (id, status) VALUES (2, 'pending')`)).rejects.toThrow(/CHECK constraint/i);
    const next = schema(3, { label: { ...title, renameFrom: 'title' }, status }, indexes);
    expect(await preview(next)).toMatchObject({
      currentVersion: 2, targetVersion: 3, blockers: [], affectedTables: [table],
      statements: [`ALTER TABLE "${table}" RENAME COLUMN "title" TO "label";`],
    });
    expect(await history()).toHaveLength(2);
    expect(await exec(`SELECT title FROM ${table}`)).toEqual([{ title: 'keep me' }]);
    await migrate(next);

    expect(await history()).toHaveLength(3);
    expect(await exec(`SELECT id, label, status FROM ${table}`)).toEqual([{ id: 1, label: 'keep me', status: 'open' }]);
    expect(await exec(`PRAGMA index_info(${table}_status)`)).toEqual([expect.objectContaining({ name: 'status' })]);
  });

  it('previews and rebuilds both shared defaults after a legacy required-column addition', async () => {
    const { table, exec, migrate, preview, schema, history } = await database(backend);
    const activity = `${table}_activity`;
    const index = `${activity}_source`;
    const first = schema(1, {});
    const combined = (version: number, value: 'app' | 'sync'): KuniiSchemaDefinition => {
      const source = { type: 'text', default: value } as const;
      const items = schema(version, { source });
      return {
        ...items,
        tables: {
          ...items.tables,
          [activity]: {
            columns: { id: { type: 'integer', primaryKey: true }, source: { ...source, notNull: true } },
            indexes: { [index]: { columns: ['source'] } },
          },
        },
      };
    };
    await migrate({ ...first, tables: { ...first.tables, [activity]: { columns: first.tables[table].columns } } });
    await exec(`INSERT INTO "${table}" VALUES (1)`);
    await exec(`INSERT INTO "${activity}" VALUES (1)`);
    // The previous release wrote defaults before NOT NULL when adding columns.
    await exec(`ALTER TABLE "${activity}" ADD COLUMN "source" TEXT DEFAULT 'app' NOT NULL`);
    await migrate(combined(2, 'app'));
    const next = combined(3, 'sync');
    const plan = await preview(next);
    expect(plan).toMatchObject({
      currentVersion: 2, targetVersion: 3, blockers: [], warnings: [], affectedTables: [table, activity],
      recordsMigration: true, unresolved: false,
    });
    expect(plan.statements).toHaveLength(9);
    expect(plan.statements.slice(1, 4)).toEqual([
      `INSERT INTO "_kunii_rebuild_${table}" ("id", "source") SELECT "id", "source" FROM "${table}";`,
      `DROP TABLE "${table}";`,
      `ALTER TABLE "_kunii_rebuild_${table}" RENAME TO "${table}";`,
    ]);
    expect(plan.statements[8]).toContain(`CREATE INDEX "${index}"`);
    expect(await history()).toHaveLength(2);
    expect(await exec(`PRAGMA table_info("${activity}")`)).toContainEqual(expect.objectContaining({
      name: 'source', dflt_value: "'app'", notnull: 1,
    }));
    await migrate(next);
    expect(await history()).toHaveLength(3);
    expect(await exec(`SELECT statements_run FROM _kuratchi_migrations WHERE schema_name = '${table}' AND version = 3`))
      .toEqual([{ statements_run: plan.statements.length }]);
    for (const name of [table, activity]) {
      await exec(`INSERT INTO "${name}" (id) VALUES (2)`);
      expect(await exec(`SELECT source FROM "${name}" ORDER BY id`)).toEqual([{ source: 'app' }, { source: 'sync' }]);
    }
    expect(await exec(`PRAGMA table_info("${table}")`)).toContainEqual(expect.objectContaining({ name: 'source', notnull: 0 }));
    await expect(exec(`UPDATE "${activity}" SET source = NULL WHERE id = 1`)).rejects.toThrow(/NOT NULL/);
    expect(await exec(`PRAGMA index_info("${index}")`)).toContainEqual(expect.objectContaining({ name: 'source' }));
    expect(await preview(next)).toMatchObject({ currentVersion: 3, statements: [], recordsMigration: false });
  });

  it('applies expression defaults and multiword foreign-key actions', async () => {
    const { table, exec, migrate } = await database(backend);
    await migrate({ name: table, version: 1, tables: {
      [table]: { columns: { id: { type: 'integer', primaryKey: true } } },
      [table + '_child']: {
        columns: {
          id: { type: 'integer', primaryKey: true },
          nullable: { type: 'integer', references: { table, column: 'id', onDelete: 'set null' } },
          fallback: { type: 'integer', references: { table, column: 'id', onDelete: 'set default' }, default: 0 },
          fixed: { type: 'integer', references: { table, column: 'id', onDelete: 'no action' } },
          created: { type: 'integer', default: { sql: "(strftime('%s', 'now'))" } },
        },
      },
    } });
    await exec(`INSERT INTO ${table} VALUES (0), (1)`);
    await exec(`INSERT INTO ${table}_child (id, nullable, fallback, fixed) VALUES (1, 1, 1, 0)`);
    await exec(`DELETE FROM ${table} WHERE id = 1`);
    expect(await exec(`SELECT nullable, fallback, fixed, created FROM ${table}_child`)).toEqual([
      { nullable: null, fallback: 0, fixed: 0, created: expect.any(Number) },
    ]);
  });

  it('keeps mismatched adopted FTS definitions pending on both backends', async () => {
    const { table, exec, migrate, history } = await database(backend);
    await exec(`CREATE VIRTUAL TABLE ${table} USING fts5(old_content)`);
    await exec(`INSERT INTO ${table} (old_content) VALUES ('keep searchable')`);
    await migrate({ name: table, version: 1, tables: {}, virtualTables: {
      [table]: { module: 'fts5', columns: ['new_content'] },
    } });
    expect(await history()).toHaveLength(0);
    expect(await exec(`SELECT old_content FROM ${table} WHERE ${table} MATCH 'searchable'`)).toEqual([{ old_content: 'keep searchable' }]);
  });

  it('preserves data through rename, rebuild, raw defaults, repeated hints, and rollback', async () => {
    const { table, exec, migrate, schema, history } = await database(backend);
    const first = schema(1, { phone: { type: 'text' } });
    await migrate(first);
    await exec(`INSERT INTO ${table} VALUES (1, '555')`);
    await migrate(schema(3, { mobile: { type: 'text', renameFrom: 'phone' } }));
    await migrate(schema(4, { mobile: { type: 'text', renameFrom: 'phone' } }));
    const final = schema(5, { mobile: { type: 'text', notNull: true, unique: true }, created: { type: 'text', default: { sql: "(strftime('%s', 'now'))" } }, label: { type: 'text', default: 'a;b' } });
    await migrate(final);
    await migrate(final);
    await migrate(first);
    expect(await exec(`SELECT mobile, label, created IS NOT NULL AS stamped FROM ${table}`)).toEqual([{ mobile: '555', label: 'a;b', stamped: 1 }]);
    await exec(`INSERT INTO ${table} (id, mobile) VALUES (2, '666')`);
    expect(await exec(`SELECT COUNT(*) AS n FROM ${table} WHERE created IS NOT NULL`)).toEqual([{ n: 2 }]);
    expect(await history()).toHaveLength(4);
  });

  it('rolls back invalid data and permits a corrected retry', async () => {
    const { table, exec, migrate, schema, history } = await database(backend);
    await migrate(schema(1, { email: { type: 'text' } }));
    await exec(`INSERT INTO ${table} VALUES (1, 'same'), (2, 'same')`);
    const next = schema(2, { email: { type: 'text', unique: true } });
    await expect(migrate(next)).rejects.toThrow(/UNIQUE/);
    expect(await history()).toHaveLength(1);
    expect(await exec(`SELECT COUNT(*) AS n FROM ${table}`)).toEqual([{ n: 2 }]);
    await exec(`UPDATE ${table} SET email = 'other' WHERE id = 2`);
    await migrate(next);
    await expect(exec(`INSERT INTO ${table} VALUES (3, 'same')`)).rejects.toThrow(/UNIQUE/);
  });

  it('enforces version immutability and rejects conflicting rename destinations', async () => {
    const { table, exec, migrate, schema, history } = await database(backend);
    await migrate(schema(1, { old: { type: 'text' }, destination: { type: 'text' } }));
    await expect(migrate(schema(1, { changed: { type: 'text' } }))).rejects.toThrow('immutable');
    await expect(migrate(schema(2, { destination: { type: 'text', renameFrom: 'old' } }))).rejects.toThrow('also exists');
    expect(await history()).toHaveLength(1);
    expect((await exec(`PRAGMA table_info(${table})`)).map(row => row.name)).toEqual(['id', 'old', 'destination']);
  });

  it('preserves adopted data and indexes and keeps unverified constraints pending', async () => {
    const { table, exec, migrate, schema, history } = await database(backend);
    await exec(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, email TEXT, extra TEXT)`);
    await exec(`CREATE INDEX ${table}_extra ON ${table}(extra)`);
    await exec(`INSERT INTO ${table} VALUES (1, NULL, 'keep')`);
    await migrate(schema(1, { email: { type: 'text', notNull: true, unique: true } }));
    expect(await history()).toHaveLength(0);
    expect(await exec(`SELECT extra FROM ${table}`)).toEqual([{ extra: 'keep' }]);
    expect(await exec(`PRAGMA index_list(${table})`)).toContainEqual(expect.objectContaining({ name: table + '_extra' }));
  });

  it('automatically replaces an owned index and preserves it on code rollback', async () => {
    const { table, exec, migrate, schema } = await database(backend);
    const columns = { email: { type: 'text' } } as const;
    const first = schema(1, columns, { [`${table}_lookup`]: { columns: ['email'] } });
    await migrate(first);
    await migrate(schema(2, columns, { [`${table}_lookup`]: { columns: ['id'], unique: true } }));
    await migrate(first);
    expect(await exec(`PRAGMA index_info(${table}_lookup)`)).toEqual([expect.objectContaining({ name: 'id' })]);
    expect(await exec(`PRAGMA index_list(${table})`)).toContainEqual(expect.objectContaining({ unique: 1 }));
  });

  it('protects cascading child rows and permits native parent-column renames', async () => {
    const { table, exec, migrate, preview, schema, history } = await database(backend);
    await migrate(schema(1, { label: { type: 'text' } }));
    await exec(`INSERT INTO ${table} VALUES (1, 'keep')`);
    await exec(`CREATE TABLE ${table}_child (parent INTEGER REFERENCES ${table}(id) ON DELETE CASCADE)`);
    await exec(`INSERT INTO ${table}_child VALUES (1)`);
    const target = schema(2, { label: { type: 'text', unique: true } });
    expect(await preview(target)).toMatchObject({
      currentVersion: 1, targetVersion: 2, affectedTables: [table], statements: [],
      blockers: [expect.stringContaining('incoming foreign keys')], recordsMigration: false,
    });
    expect(await history()).toHaveLength(1);
    await expect(migrate(target)).rejects.toThrow('incoming foreign keys');
    await migrate({ name: table, version: 2, tables: { [table]: { columns: { key: { type: 'integer', primaryKey: true, renameFrom: 'id' }, label: { type: 'text' } } } } });
    expect(await exec(`SELECT parent FROM ${table}_child`)).toEqual([{ parent: 1 }]);
    expect(await exec(`PRAGMA foreign_key_list(${table}_child)`)).toContainEqual(expect.objectContaining({ to: 'key' }));
  });

  it('preserves multi-statement triggers and semicolon literals through rebuilds', async () => {
    const { table, exec, migrate, schema } = await database(backend);
    await migrate(schema(1, { value: { type: 'text' } }));
    const script = `CREATE TABLE ${table}_audit (value TEXT);
      CREATE TRIGGER ${table}_trigger AFTER INSERT ON ${table} BEGIN
        INSERT INTO ${table}_audit VALUES (CASE WHEN new.value IS NULL THEN 'null;' ELSE new.value END);
        INSERT INTO ${table}_audit VALUES ('second;');
      END;`;
    for (const statement of splitSqlStatements(script)) await exec(statement);
    await migrate(schema(2, { value: { type: 'text', notNull: true, default: 'a;b' } }));
    await exec(`INSERT INTO ${table} (id) VALUES (1)`);
    expect(await exec(`SELECT value FROM ${table}_audit ORDER BY rowid`)).toEqual([{ value: 'a;b' }, { value: 'second;' }]);
  });

  it('preserves every row through a populated rebuild', async () => {
    const { table, exec, migrate, schema } = await database(backend);
    await migrate(schema(1, { value: { type: 'text' } }));
    await exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<500)
      INSERT INTO ${table} SELECT i, 'value-' || i FROM n`);
    await migrate(schema(2, { value: { type: 'text', notNull: true, unique: true } }));
    expect(await exec(`SELECT COUNT(*) AS n, SUM(id) AS total FROM ${table} WHERE value = 'value-' || id`)).toEqual([{ n: 500, total: 125250 }]);
  });
});
