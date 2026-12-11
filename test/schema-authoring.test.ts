import { describe, expect, it } from 'vitest';
import { generateTypes } from '../src/codegen.js';
import { kunii, normalizeSchema, validateSchema, type KuniiSchemaDefinition } from '../src/index.js';
import { generateInitialMigration } from '../src/migrations/index.js';
import { createMockExecutor } from './helpers.js';

const createdAt = { type: 'text', default: { sql: 'CURRENT_TIMESTAMP' } } as const;
const object = {
  name: 'app', version: 1,
  tables: {
    users: { columns: { id: { type: 'integer', primaryKey: true }, createdAt } },
    todos: {
      columns: {
        id: { type: 'integer', primaryKey: true },
        userId: { type: 'integer', notNull: true, references: { table: 'users', column: 'id', onDelete: 'cascade' } },
        status: { type: 'text', notNull: true, enum: ['open', 'done'], default: 'open' },
        createdAt,
      },
      indexes: { todos_owner_status: { columns: ['userId', 'status'] } },
    },
  },
  virtualTables: { search: { module: 'fts5', columns: ['body'] } },
} as const satisfies KuniiSchemaDefinition;

describe('TypeScript schema definitions', () => {
  it('feeds schema validation, DDL, code generation, and the public query client', async () => {
    const checked = validateSchema(object);
    expect(checked).toEqual(normalizeSchema(object));
    const ddl = await generateInitialMigration(object).migrations.m0001();
    expect(ddl).toContain(`DEFAULT 'open' CHECK ("status" IN ('open', 'done'))`);
    expect(ddl).toContain('DEFAULT CURRENT_TIMESTAMP');
    expect(generateTypes(object)).toContain('status: "open" | "done"');

    const mock = createMockExecutor([{ match: 'FROM todos', rows: [{ id: 1, status: 'open' }] }]);
    const db = kunii({ adapter: 'executor', execute: mock.execute }, object);
    const result = await db.todos.where({ userId: 42, status: 'open' }).select(['id', 'status']).many();
    expect(result.data).toEqual([{ id: 1, status: 'open' }]);
    expect(mock.lastParams()).toEqual([42, 'open']);
  });

  it('validates enum defaults before creating a query client', () => {
    const badObject = { ...object, tables: { ...object.tables, todos: { ...object.tables.todos, columns: {
      ...object.tables.todos.columns, status: { ...object.tables.todos.columns.status, default: 'pending' },
    } } } };
    expect(() => validateSchema(badObject)).toThrow('tables.todos.columns.status.default: "pending" is outside the enum');
    expect(() => kunii({}, badObject)).toThrow('tables.todos.columns.status.default');
  });

  it('reports an invalid reference after tables are assembled', () => {
    const badObject = { ...object, tables: { ...object.tables, todos: { ...object.tables.todos, columns: {
      ...object.tables.todos.columns, userId: { type: 'integer', references: { table: 'users', column: 'missing' } },
    } } } } as const;
    expect(() => validateSchema(badObject)).toThrow('tables.todos.columns.userId.references: unknown target users.missing');
  });

  it('applies a shared column override to the table that declares it', () => {
    const { users, todos } = object.tables;
    const updated = {
      ...object, tables: { users, todos: { ...todos, columns: { ...todos.columns, createdAt: { ...createdAt, notNull: true } } } },
    } satisfies KuniiSchemaDefinition;
    const [userTable, todoTable] = normalizeSchema(updated).tables;
    expect(userTable.columns.find(column => column.name === 'createdAt')?.notNull).toBeUndefined();
    expect(todoTable.columns.find(column => column.name === 'createdAt')?.notNull).toBe(true);
  });

  it('rejects retired string definitions at the public query entry point', () => {
    const legacy = { name: 'app', version: 1, tables: { todos: { id: 'integer primary key' } } };
    // @ts-expect-error schema definitions require named column objects
    expect(() => kunii({}, legacy)).toThrow('tables.todos.columns: expected a column record');
  });
});
