/**
 * Schema types and normalization
 *
 * Converts TypeScript schema definitions into SQLite metadata.
 */

// ── JSON Schema Types ───────────────────────────────────────

type DefaultValue = string | number | boolean | null;

export type SqlDefault =
  | { kind: 'raw'; sql: string }
  | { kind: 'value'; value: DefaultValue };

export type Reference = {
  table: string;
  column: string;
  onDelete?: 'cascade' | 'restrict' | 'set null' | 'no action' | 'set default';
};

export type Column = {
  name: string;
  /** Previous physical name. Keep until supported databases have upgraded. */
  renameFrom?: string;
  type: 'text' | 'integer' | 'real' | 'blob' | 'json';
  mode?: 'boolean' | 'timestamp_ms';
  notNull?: boolean;
  primaryKey?: boolean;
  unique?: boolean;
  enum?: string[];
  default?: SqlDefault;
  references?: Reference;
};

export type Index = {
  name: string;
  columns: string[];
  unique?: boolean;
};

export type Table = {
  name: string;
  columns: Column[];
  indexes?: Index[];
  checks?: string[];
  comment?: string;
};

export type VirtualTable = {
  name: string;
  module: 'fts5';
  columns: string[];
  options?: string[];
};

export type DatabaseSchema = {
  name: string;
  version?: number;
  tables: Table[];
  virtualTables?: VirtualTable[];
};

/** Plain TypeScript schema input. Record keys are SQLite names. */
export type KuniiSchemaDefinition = {
  name: string;
  version: number;
  tables: Record<string, KuniiTableDefinition>;
  virtualTables?: Record<string, {
    module: 'fts5';
    columns: readonly string[];
    options?: readonly string[];
  }>;
};

export type KuniiTableDefinition = {
  columns: Record<string, KuniiColumnDefinition>;
  indexes?: Record<string, { columns: readonly string[]; unique?: boolean }>;
  checks?: readonly string[];
  comment?: string;
};

export type KuniiColumnDefinition = Omit<Column, 'name' | 'enum' | 'default'> & {
  enum?: readonly string[];
  default?: DefaultValue | { sql: string };
};

export type KuniiSchema = DatabaseSchema | KuniiSchemaDefinition;

export function isDatabaseSchema(value: unknown): value is DatabaseSchema {
  return !!value && typeof value === 'object' && 'name' in value && typeof value.name === 'string' &&
    'tables' in value && Array.isArray(value.tables);
}

function normalizeVirtualTables(input: KuniiSchemaDefinition['virtualTables']): VirtualTable[] | undefined {
  const virtualTables = Object.entries(input ?? {}).map(([name, definition]) => ({
    name,
    module: definition.module,
    columns: [...definition.columns],
    options: definition.options ? [...definition.options] : undefined,
  }));
  return virtualTables.length ? virtualTables : undefined;
}

function checkProperties(object: object, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) throw new Error(`${path}.${key}: unknown property`);
  }
}

function normalizeDefinition(schema: KuniiSchemaDefinition): DatabaseSchema {
  checkProperties(schema, ['name', 'version', 'tables', 'virtualTables'], 'schema');
  if (!Number.isSafeInteger(schema.version) || schema.version < 1) throw new Error('version: expected a positive integer');
  if (!schema.tables || typeof schema.tables !== 'object' || Array.isArray(schema.tables)) {
    throw new Error('tables: expected a table record');
  }
  const tables = Object.entries(schema.tables).map(([name, table]) => {
    if (!table?.columns || typeof table.columns !== 'object' || Array.isArray(table.columns)) {
      throw new Error(`tables.${name}.columns: expected a column record`);
    }
    checkProperties(table, ['columns', 'indexes', 'checks', 'comment'], `tables.${name}`);
    const columns = Object.entries(table.columns).map(([columnName, definition]): Column => {
      const path = `tables.${name}.columns.${columnName}`;
      if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
        throw new Error(`${path}: expected a column object`);
      }
      const { enum: choices, default: value, references, ...column } = definition;
      checkProperties(column, ['type', 'mode', 'notNull', 'primaryKey', 'unique', 'renameFrom'], path);
      if (choices !== undefined && (!Array.isArray(choices) || choices.some(choice => typeof choice !== 'string'))) {
        throw new Error(`${path}.enum: expected an array of strings`);
      }
      return {
        ...column,
        name: columnName,
        enum: choices === undefined ? undefined : [...choices],
        default: normalizeObjectDefault(value, path),
        references: references && { table: references.table, column: references.column, onDelete: references.onDelete },
      };
    });
    const indexes = Object.entries(table.indexes ?? {}).map(([index, definition]) => ({
      name: index, columns: [...definition.columns], unique: definition.unique,
    }));
    return {
      name,
      columns,
      indexes: indexes.length ? indexes : undefined,
      checks: table.checks ? [...table.checks] : undefined,
      comment: table.comment,
    };
  });
  return { name: schema.name, version: schema.version, tables, virtualTables: normalizeVirtualTables(schema.virtualTables) };
}

function normalizeObjectDefault(value: DefaultValue | { sql: string } | undefined, path: string): SqlDefault | undefined {
  if (value === undefined) return undefined;
  if (value && typeof value === 'object' && typeof value.sql === 'string' && value.sql.trim()) {
    return { kind: 'raw', sql: value.sql };
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
    return { kind: 'value', value };
  }
  throw new Error(`${path}.default: expected a literal or { sql: string }`);
}

function validateNormalizedSchema(schema: DatabaseSchema): DatabaseSchema {
  if (typeof schema.name !== 'string' || !schema.name.trim()) throw new Error('name: expected a schema name');
  if (schema.version !== undefined && (!Number.isSafeInteger(schema.version) || schema.version < 1)) {
    throw new Error('version: expected a positive integer');
  }
  const tables = new Map(schema.tables.map(table => [table.name, new Set(table.columns.map(column => column.name))]));
  for (const table of schema.tables) {
    const path = `tables.${table.name}`;
    if (!table.columns.length) throw new Error(`${path}.columns: expected at least one column`);
    for (const column of table.columns) {
      const columnPath = `${path}.columns.${column.name}`;
      if (!['text', 'integer', 'real', 'blob', 'json'].includes(column.type)) {
        throw new Error(`${columnPath}.type: unknown column type ${JSON.stringify(column.type)}`);
      }
      if (column.mode !== undefined && (column.type !== 'integer' || !['boolean', 'timestamp_ms'].includes(column.mode))) {
        throw new Error(`${columnPath}.mode: expected boolean or timestamp_ms on an integer column`);
      }
      if (column.enum?.length === 0) throw new Error(`${columnPath}.enum: expected at least one value`);
      if (column.default?.kind === 'value') {
        const value = column.default.value;
        if (value === null && column.notNull) throw new Error(`${columnPath}.default: null conflicts with notNull`);
        if (column.enum && value !== null && !column.enum.some(choice => choice === value)) {
          throw new Error(`${columnPath}.default: ${JSON.stringify(value)} is outside the enum`);
        }
      }
      const reference = column.references;
      if (reference && !tables.get(reference.table)?.has(reference.column)) {
        throw new Error(`${columnPath}.references: unknown target ${reference.table}.${reference.column}`);
      }
      if (reference?.onDelete !== undefined && !['cascade', 'restrict', 'set null', 'set default', 'no action'].includes(reference.onDelete)) {
        throw new Error(`${columnPath}.references.onDelete: unknown foreign key action`);
      }
    }
    for (const index of table.indexes ?? []) {
      if (!index.columns.length) throw new Error(`${path}.indexes.${index.name}.columns: expected at least one column`);
      for (const column of index.columns) {
        if (!tables.get(table.name)?.has(column)) throw new Error(`${path}.indexes.${index.name}: unknown column ${column}`);
      }
    }
  }
  return schema;
}

/** Convert and validate an authored schema without accessing a database. */
export function normalizeSchema(schema: KuniiSchemaDefinition): DatabaseSchema {
  return validateNormalizedSchema(normalizeDefinition(schema));
}

/** Validate a definition or its normalized form and return the effective schema. */
export function validateSchema(schema: KuniiSchema): DatabaseSchema {
  return isDatabaseSchema(schema) ? validateNormalizedSchema(schema) : normalizeSchema(schema);
}

/** Accept authoring inputs and already-normalized schemas at the shared runtime boundary. */
export function ensureNormalizedSchema(schema: KuniiSchema): DatabaseSchema {
  return isDatabaseSchema(schema) ? schema : normalizeSchema(schema);
}
