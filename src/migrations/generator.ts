/**
 * SQL Generation and Schema Diffing
 */

import type { Column, DatabaseSchema, Index, Table, VirtualTable } from '../schema.js';

// === SQL Generation ===

export function q(str: string): string {
  return `"${str.replace(/"/g, '""')}"`;
}

function sqlType(col: Column): string {
  switch (col.type) {
    case 'text': return 'TEXT';
    case 'integer': return 'INTEGER';
    case 'real': return 'REAL';
    case 'blob': return 'BLOB';
    case 'json': return 'TEXT';
    default: return 'TEXT';
  }
}

export function renderDefaultValue(d: NonNullable<Column['default']>): string {
  if (d.kind === 'raw') return d.sql;
  const v = d.value;
  if (v === null) return 'NULL';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? '1' : '0';
  const escaped = String(v).replace(/'/g, "''");
  return `'${escaped}'`;
}

function defaultSql(d?: Column['default']): string | undefined {
  return d ? `DEFAULT ${renderDefaultValue(d)}` : undefined;
}

function enumCheck(col: Column): string | undefined {
  if (!col.enum || !col.enum.length) return undefined;
  const values = col.enum.map((v) => `'${String(v).replace(/'/g, "''")}'`).join(', ');
  return `CHECK (${q(col.name)} IN (${values}))`;
}

function columnDef(col: Column): string {
  const parts: string[] = [q(col.name), sqlType(col)];
  if (col.notNull) parts.push('NOT NULL');
  if (col.unique) parts.push('UNIQUE');
  if (col.primaryKey) parts.push('PRIMARY KEY');
  const dsql = defaultSql(col.default);
  if (dsql) parts.push(dsql);
  if (col.references) {
    const ref = col.references;
    let r = `REFERENCES ${q(ref.table)}(${q(ref.column)})`;
    if (ref.onDelete) r += ` ON DELETE ${ref.onDelete.toUpperCase()}`;
    parts.push(r);
  }
  const chk = enumCheck(col);
  if (chk) parts.push(chk);
  return parts.join(' ');
}

function createTableSql(t: Table): string {
  const lines: string[] = t.columns.map((c) => `  ${columnDef(c)}`);
  if (t.checks && t.checks.length) {
    for (const c of t.checks) lines.push(`  CHECK (${c})`);
  }
  return `CREATE TABLE IF NOT EXISTS ${q(t.name)} (\n${lines.join(',\n')}\n)`;
}

function createIndexSql(table: Table, idx: Index, ifNotExists = true): string {
  const cols = idx.columns.map((c) => q(c)).join(', ');
  const uniq = idx.unique ? 'UNIQUE ' : '';
  const guard = ifNotExists ? 'IF NOT EXISTS ' : '';
  return `CREATE ${uniq}INDEX ${guard}${q(idx.name)} ON ${q(table.name)}(${cols})`;
}

function createVirtualTableSql(table: VirtualTable): string {
  if (table.module !== 'fts5') throw new Error(`Unsupported SQLite virtual table module: ${table.module}`);
  if (table.columns.length === 0) throw new Error(`Virtual table ${table.name} needs at least one column`);
  const args = [...table.columns.map(q), ...(table.options ?? [])].join(', ');
  return `CREATE VIRTUAL TABLE IF NOT EXISTS ${q(table.name)} USING fts5(${args})`;
}

export function schemaToSqlStatements(schema: DatabaseSchema): { tables: string[]; indexes: string[]; virtualTables: string[] } {
  const tables: string[] = [];
  const indexes: string[] = [];
  const virtualTables = (schema.virtualTables ?? []).map(createVirtualTableSql);
  for (const t of schema.tables) {
    tables.push(createTableSql(t));
    if (t.indexes) {
      for (const idx of t.indexes) indexes.push(createIndexSql(t, idx));
    }
  }
  return { tables, indexes, virtualTables };
}

export function buildInitialSql(schema: DatabaseSchema): string {
  const { tables, indexes, virtualTables } = schemaToSqlStatements(schema);
  return [...tables, ...indexes, ...virtualTables].map((s) => `${s};`).join('\n\n');
}

export function renderColumnDef(col: Column): string { return columnDef(col); }
export function renderCreateTableSql(t: Table): string { return createTableSql(t); }
export function renderCreateIndexSql(table: Table, idx: Index): string { return createIndexSql(table, idx); }
export function renderCreateVirtualTableSql(table: VirtualTable): string { return createVirtualTableSql(table); }

// === Schema Diffing ===

export type DiffResult = {
  statements: string[];
  warnings: string[];
  /** Existing definitions that need an explicit migration. */
  unresolved?: boolean;
};

function byName<T extends { name: string }>(arr: T[]): Map<string, T> {
  const m = new Map<T['name'], T>();
  for (const x of arr) m.set(x.name, x);
  return m;
}

export function sameIndexDefinition(a: Index, b: Index): boolean {
  return !!a.unique === !!b.unique && JSON.stringify(a.columns) === JSON.stringify(b.columns);
}

function safeAddColumnSql(table: Table, col: Column): { statements: string[]; warning?: string } {
  const tableName = q(table.name);
  const columnName = q(col.name);
  const added = addedColumnDefinition(col);
  const statements = [`ALTER TABLE ${tableName} ADD COLUMN ${columnDef(added)}`];
  let warning: string | undefined;

  if (col.default?.kind === 'raw') {
    warning = `Cannot preserve non-constant default when adding ${tableName}.${columnName} in SQLite; adding the column without a schema-level DEFAULT and backfilling existing rows.`;
    statements.push(`UPDATE ${tableName} SET ${columnName} = ${col.default.sql} WHERE ${columnName} IS NULL`);
  }

  if (col.notNull && !added.notNull) {
    const notNullWarning = `Cannot safely add NOT NULL column ${tableName}.${columnName} without a constant DEFAULT in SQLite; adding as nullable.`;
    warning = warning ? `${warning} ${notNullWarning}` : notNullWarning;
  }

  if (col.unique || col.primaryKey || col.references || (col.enum && col.enum.length)) {
    const w = `Constraints for ${tableName}.${columnName} (unique/pk/fk/check) require table rebuild; not applied in ADD COLUMN.`;
    warning = warning ? `${warning} ${w}` : w;
  }

  return { statements, warning };
}

export function addedColumnDefinition(column: Column): Column {
  const constant = column.default?.kind === 'value' ? column.default : undefined;
  return {
    name: column.name,
    type: column.type,
    default: constant,
    notNull: !!(column.notNull && constant && constant.value !== null),
  };
}

export function diffSchemas(
  from: DatabaseSchema,
  to: DatabaseSchema,
  { additiveOnly = false, canReplaceIndex, affectedTables }: {
    additiveOnly?: boolean;
    canReplaceIndex?: (table: Table, existing: Index) => boolean;
    affectedTables?: Set<string>;
  } = {},
): DiffResult {
  const indexDrops: string[] = [];
  const statements: string[] = [];
  const warnings: string[] = [];
  let unresolved = false;

  const fromTables = byName(from.tables);
  const toTables = byName(to.tables);

  const fromVirtual = byName(from.virtualTables ?? []);
  for (const table of to.virtualTables ?? []) {
    const existing = fromVirtual.get(table.name);
    if (!existing) {
      affectedTables?.add(table.name);
      statements.push(renderCreateVirtualTableSql(table) + ';');
    } else if (renderCreateVirtualTableSql(existing) !== renderCreateVirtualTableSql(table)) {
      affectedTables?.add(table.name);
      unresolved = true;
      warnings.push(`Virtual table ${q(table.name)} changed; an explicit migration is required.`);
    }
  }

  for (const [tname, t] of toTables) {
    if (!fromTables.has(tname)) {
      affectedTables?.add(tname);
      statements.push(renderCreateTableSql(t) + ';');
      if (t.indexes) {
        for (const idx of t.indexes) statements.push(createIndexSql(t, idx, !additiveOnly) + ';');
      }
    }
  }

  for (const [tname, tTo] of toTables) {
    const tFrom = fromTables.get(tname);
    if (!tFrom) continue;

    const fromCols = byName(tFrom.columns);
    const toCols = byName(tTo.columns);
    const rename = tTo.columns.find(column => {
      const source = column.renameFrom?.toLowerCase();
      return source && tFrom.columns.some(existing => existing.name.toLowerCase() === source);
    });
    if (rename?.renameFrom) {
      affectedTables?.add(tname);
      unresolved = true;
      warnings.push(`Rename ${q(tname)}.${q(rename.renameFrom)} to ${q(rename.name)} requires runtime planning. Use previewMigrations() or previewDurableObjectMigrations().`);
      continue;
    }
    for (const col of tTo.columns) {
      const existing = fromCols.get(col.name);
      if (!existing) {
        affectedTables?.add(tname);
        const { statements: addStatements, warning } = safeAddColumnSql(tTo, col);
        for (const statement of addStatements) statements.push(statement + ';');
        if (warning) {
          warnings.push(warning);
          unresolved = true;
        }
      } else if (columnDef(existing) !== columnDef(col)) {
        affectedTables?.add(tname);
        unresolved = true;
        warnings.push(`Column definition changed for ${q(tname)}.${q(col.name)}; an explicit migration is required.`);
      }
    }

    for (const [colName, colFrom] of fromCols) {
      if (!toCols.has(colName)) {
        if (additiveOnly) {
          warnings.push(`Column ${q(tname)}.${q(colName)} was omitted from the target schema and has been preserved.`);
        } else {
          affectedTables?.add(tname);
          statements.push(`ALTER TABLE ${q(tname)} DROP COLUMN ${q(colName)};`);
          warnings.push(`Dropping column ${q(tname)}.${q(colName)} removes existing data.${colFrom.primaryKey ? ' Ensure a new primary key is defined.' : ''}`);
        }
      }
    }

    const toIdx = new Map<string, Index>();
    if (tTo.indexes) for (const i of tTo.indexes) toIdx.set(i.name, i);
    const fromIdx = new Map<string, Index>();
    if (tFrom.indexes) for (const i of tFrom.indexes) fromIdx.set(i.name, i);

    for (const [iname, idx] of toIdx) {
      const existing = fromIdx.get(iname);
      const same = existing && sameIndexDefinition(existing, idx);
      if (existing && !same) {
        if (additiveOnly && !canReplaceIndex?.(tTo, existing)) {
          affectedTables?.add(tname);
          unresolved = true;
          warnings.push(`Index ${q(iname)} changed; an explicit migration is required.`);
          continue;
        }
        indexDrops.push(`DROP INDEX IF EXISTS ${q(iname)};`);
      }
      if (!same) {
        affectedTables?.add(tname);
        statements.push(createIndexSql(tTo, idx, !additiveOnly) + ';');
      }
    }

    for (const [iname, idxFrom] of fromIdx) {
      if (!toIdx.has(iname)) {
        if (!additiveOnly) {
          affectedTables?.add(tname);
          indexDrops.push(`DROP INDEX IF EXISTS ${q(iname)};`);
        }
        warnings.push(`Index ${q(iname)} on ${q(tname)} referencing columns (${idxFrom.columns.map(q).join(', ')}) ${additiveOnly ? 'preserved' : 'removed'}.`);
      }
    }

    if (JSON.stringify(tTo.checks ?? []) !== JSON.stringify(tFrom.checks ?? [])) {
      affectedTables?.add(tname);
      unresolved = true;
      warnings.push(`CHECK constraints changed for table ${q(tname)}; full table rebuild required.`);
    }
  }

  for (const [tname] of fromTables) {
    if (!toTables.has(tname)) {
      warnings.push(`Table ${q(tname)} removed in target schema; dropping tables is not performed automatically.`);
    }
  }

  return { statements: [...indexDrops, ...statements], warnings, ...(unresolved ? { unresolved } : {}) };
}

export function buildDiffSql(from: DatabaseSchema, to: DatabaseSchema): { sql: string; warnings: string[] } {
  const { statements, warnings } = diffSchemas(from, to);
  return { sql: statements.join('\n\n'), warnings };
}
