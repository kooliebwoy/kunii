/**
 * Type generation from TypeScript schema definitions.
 *
 * `generateTypes(schema)` walks the schema and produces a `.d.ts` source
 * string with one `XxxRow` interface per table plus an `XxxOrm`
 * typed client with row and relation metadata. Users save
 * the output and import the client type to get row inference on
 * `db.users.where(...).first()`.
 *
 * Tests cover:
 *   - Column type mappings (integer/real/text/blob/json + modes)
 *   - Nullability (notNull, primaryKey, default-nullable)
 *   - Enum types
 *   - JSON shape overrides
 *   - Naming conventions (PascalCase row interfaces)
 *   - Exact emitted text for a representative schema
 */

import { describe, it, expect } from 'vitest';
import { generateTypes } from '../src/codegen.js';
import type { KuniiSchemaDefinition } from '../src/schema.js';

describe('generateTypes', () => {
  it('emits one XxxRow interface per table + XxxOrm top-level', () => {
    const schema: KuniiSchemaDefinition = {
      name: 'app',
      version: 1,
      tables: {
        users: {
          columns: {
            id: { type: 'integer', primaryKey: true },
            email: { type: 'text', notNull: true },
          },
        },
        posts: {
          columns: {
            id: { type: 'integer', primaryKey: true },
            title: { type: 'text', notNull: true },
          },
        },
      },
    };
    const dts = generateTypes(schema);
    expect(dts).toContain('export interface UsersRow {');
    expect(dts).toContain('export interface PostsRow {');
    expect(dts).toContain('export type AppOrm = TypedQueryClient<{');
    expect(dts).toContain('row: UsersRow;');
    expect(dts).toContain('row: PostsRow;');
    expect(dts).toContain(
      "import type { TypedQueryClient } from '@kuratchi/kunii';"
    );
  });

  it('maps storage types to TS types', () => {
    const schema: KuniiSchemaDefinition = {
      name: 'demo',
      version: 1,
      tables: {
        types: {
          columns: {
            int: { type: 'integer', notNull: true },
            real: { type: 'real', notNull: true },
            text: { type: 'text', notNull: true },
            blob: { type: 'blob', notNull: true },
          },
        },
      },
    };
    const dts = generateTypes(schema);
    expect(dts).toContain('int: number;');
    expect(dts).toContain('real: number;');
    expect(dts).toContain('text: string;');
    expect(dts).toContain('blob: ArrayBuffer | number[];');
  });

  it('honors mode: boolean and timestamp_ms', () => {
    const schema: KuniiSchemaDefinition = {
      name: 'demo',
      version: 1,
      tables: {
        items: {
          columns: {
            flag: { type: 'integer', mode: 'boolean', notNull: true },
            createdAt: { type: 'integer', mode: 'timestamp_ms', notNull: true },
          },
        },
      },
    };
    const dts = generateTypes(schema);
    expect(dts).toContain('flag: number;');
    expect(dts).toContain('createdAt: number;');
  });

  it('makes columns nullable when not declared NOT NULL or PK', () => {
    const schema: KuniiSchemaDefinition = {
      name: 'demo',
      version: 1,
      tables: {
        items: {
          columns: {
            id: { type: 'integer', primaryKey: true },           // not null (PK)
            required: { type: 'text', notNull: true },           // not null
            optional: { type: 'text' },                    // nullable
          },
        },
      },
    };
    const dts = generateTypes(schema);
    expect(dts).toContain('id: number;');
    expect(dts).toContain('required: string;');
    expect(dts).toContain('optional: string | null;');
  });

  it('emits enum literals as union type', () => {
    const schema: KuniiSchemaDefinition = {
      name: 'demo',
      version: 1,
      tables: {
        users: {
          columns: {
            id: { type: 'integer', primaryKey: true },
            tier: { type: 'text', enum: ['free', 'pro', 'enterprise'], notNull: true },
          },
        },
      },
    };
    const dts = generateTypes(schema);
    expect(dts).toContain('tier: "free" | "pro" | "enterprise";');
  });

  it('JSON columns default to unknown', () => {
    const schema: KuniiSchemaDefinition = {
      name: 'demo',
      version: 1,
      tables: {
        events: {
          columns: {
            id: { type: 'integer', primaryKey: true },
            payload: { type: 'json' },
          },
        },
      },
    };
    const dts = generateTypes(schema);
    expect(dts).toContain('payload: unknown;');
  });

  it('JSON columns honor jsonShapes override', () => {
    const schema: KuniiSchemaDefinition = {
      name: 'demo',
      version: 1,
      tables: {
        events: {
          columns: {
            id: { type: 'integer', primaryKey: true },
            payload: { type: 'json', notNull: true },
          },
        },
      },
    };
    const dts = generateTypes(schema, {
      jsonShapes: { events: { payload: "import('./types').Payload" } },
    });
    expect(dts).toContain("payload: import('./types').Payload;");
  });

  it('quotes table/column names that are not bare identifiers', () => {
    const schema: KuniiSchemaDefinition = {
      name: 'demo',
      version: 1,
      tables: {
        users: {
          columns: {
            'first-name': { type: 'text' },
            email_address: { type: 'text' },
          },
        },
      },
    };
    const dts = generateTypes(schema);
    expect(dts).toContain("'first-name': string | null;");
    // Snake case is a bare identifier — no quotes.
    expect(dts).toMatch(/^\s*email_address: string \| null;$/m);
  });

  it('PascalCases multi-word schema names for the Orm interface', () => {
    const schema: KuniiSchemaDefinition = {
      name: 'admin-portal',
      version: 1,
      tables: { users: { columns: { id: { type: 'integer', primaryKey: true } } } },
    };
    const dts = generateTypes(schema);
    expect(dts).toContain('export type AdminPortalOrm = TypedQueryClient<{');
  });

  it('respects ormName option', () => {
    const schema: KuniiSchemaDefinition = {
      name: 'app',
      version: 1,
      tables: { users: { columns: { id: { type: 'integer', primaryKey: true } } } },
    };
    const dts = generateTypes(schema, { ormName: 'MyDb' });
    expect(dts).toContain('export type MyDb = TypedQueryClient<{');
    expect(dts).not.toContain('export type AppOrm =');
  });

  it('respects importFrom option', () => {
    const schema: KuniiSchemaDefinition = {
      name: 'app',
      version: 1,
      tables: { users: { columns: { id: { type: 'integer', primaryKey: true } } } },
    };
    const dts = generateTypes(schema, { importFrom: '../../packages/kunii/src' });
    expect(dts).toContain(
      "import type { TypedQueryClient } from '../../packages/kunii/src';"
    );
  });

  it('produces a stable, predictable snapshot', () => {
    // Lock in the exact emitted text for a representative schema.
    // Updates here are intentional behavior changes — review carefully.
    const schema: KuniiSchemaDefinition = {
      name: 'app',
      version: 2,
      tables: {
        users: {
          columns: {
            id: { type: 'integer', primaryKey: true },
            email: { type: 'text', notNull: true },
            name: { type: 'text' },
            tier: { type: 'text', enum: ['free', 'pro'], notNull: true, default: 'free' },
            meta: { type: 'json' },
            deleted_at: { type: 'integer', mode: 'timestamp_ms' },
          },
        },
        posts: {
          columns: {
            id: { type: 'integer', primaryKey: true },
            userId: { type: 'integer', references: { table: 'users', column: 'id' } },
            title: { type: 'text', notNull: true },
            published: { type: 'integer', mode: 'boolean', notNull: true, default: 0 },
          },
        },
      },
    };
    const dts = generateTypes(schema);
    expect(dts).toBe(
      [
        '// AUTO-GENERATED by kunii - do not edit by hand.',
        '// Source schema: app v2',
        '',
        "import type { TypedQueryClient } from '@kuratchi/kunii';",
        '',
        'export interface UsersRow {',
        '  id: number;',
        '  email: string;',
        '  name: string | null;',
        '  tier: "free" | "pro";',
        '  meta: unknown;',
        '  deleted_at: number | null;',
        '}',
        '',
        'export interface PostsRow {',
        '  id: number;',
        '  userId: number | null;',
        '  title: string;',
        '  published: number;',
        '}',
        '',
        'export type AppOrm = TypedQueryClient<{',
        '  users: {',
        '    row: UsersRow;',
        '    json: "meta";',
        '    boolean: never;',
        '    required: "email";',
        '    nonNull: "email" | "tier";',
        '    conflicts: "id";',
        '    references: {',
        '    };',
        '  };',
        '  posts: {',
        '    row: PostsRow;',
        '    json: never;',
        '    boolean: "published";',
        '    required: "title";',
        '    nonNull: "title" | "published";',
        '    conflicts: "id";',
        '    references: {',
        '      userId: { table: "users"; column: "id" };',
        '    };',
        '  };',
        '}>;',
        '',
      ].join('\n')
    );
  });

  it('accepts a normalized DatabaseSchema', () => {
    // ensureNormalizedSchema short-circuits for already-normalized input.
    const dts = generateTypes({
      name: 'app',
      version: 1,
      tables: [
        {
          name: 'users',
          columns: [
            { name: 'id', type: 'integer', primaryKey: true },
            { name: 'email', type: 'text', notNull: true },
          ],
        },
      ],
    });
    expect(dts).toContain('export interface UsersRow {');
    expect(dts).toContain('id: number;');
    expect(dts).toContain('email: string;');
  });
});
