/**
 * Core ORM â€” query builder + table API + factory
 *
 * Zero dependencies. Worker-safe. No Node APIs.
 */

import type {
  Primitive, Where, OrderBy, SqlExecutor, SqlCondition,
  FullDbClient, IncludeSpec, IncludeConfig, QueryResult, SelectSpec, Table,
  BatchCallback, BatchInsertOptions, BatchResult, BatchTransaction, OrmClient,
  OrmAdapterConfig, SelectPreview, SqlStatement, UpsertOptions, WritePreview,
} from './types.js';
import { ensureNormalizedSchema } from './schema.js';
import { runDurableObjectMigrations } from './migrations/durable-object.js';
import type { DatabaseSchema, KuniiSchema } from './schema.js';
import type { SchemaQueryClient } from './query-types.js';
import { renderDefaultValue } from './migrations/generator.js';

// â”€â”€ Helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

function isObject(v: any): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Description of a hasMany relation as seen from the parent table.
 *
 * For example, given `posts.userId -> users.id`, from `users`'s
 * perspective `posts` is a hasMany relation with:
 *   { table: 'posts', foreignKey: 'userId', localKey: 'id' }
 *
 * Relations are derived from the schema's `references` declarations on
 * column definitions (for example `references: { table: 'users', column: 'id' }`).
 */
type Relation = {
  table: string;
  foreignKey: string;
  localKey: string;
};

type IncludeRelation = Relation & { single: boolean };

type IncludeMetadata = {
  columnsByTable: Map<string, Set<string>>;
  relationsByTable: Map<string, Map<string, IncludeRelation[]>>;
};

type PlannedInclude = {
  as: string;
  config: IncludeConfig;
  relation: IncludeRelation;
  /** For unmodeled tables, preserve the conventional key lookup on returned rows. */
  conventionalKeys?: string[];
};

type IncludeProjection = {
  sql: string;
  matchingAliases: Map<string, string>;
  hidden: Set<string>;
  usedNames: Set<string>;
};

function includeIdentifier(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

function reserveIncludeAlias(base: string, usedNames: Set<string>): string {
  let alias = base;
  for (let suffix = 1; usedNames.has(alias.toLowerCase()); suffix++) alias = `${base}_${suffix}`;
  usedNames.add(alias.toLowerCase());
  return alias;
}

// ── JSON path helpers ───────────────────────────────────────
//
// When the user writes a dotted key (e.g. `'meta.tier'`) and the LHS column
// is declared `type: 'json'` in the schema, we compile to surgical SQLite
// JSON SQL: `meta ->> '$.tier'` for reads/predicates and `json_set(meta, ...)`
// for writes. This eliminates round-trips that would otherwise haul the
// whole JSON blob into TS for client-side filtering.

/**
 * Parse a dotted user key against the JSON column registry.
 * Returns null when the key is a normal column (no path traversal).
 *
 * The first segment must match a known JSON column. We split on `.` only —
 * users can also use `[idx]` array syntax inline, e.g. `'tags[0].name'`.
 */
function parseJsonRef(
  key: string,
  jsonCols?: Set<string>
): { column: string; path: string } | null {
  if (!jsonCols || !jsonCols.size) return null;
  const dot = key.indexOf('.');
  const bracket = key.indexOf('[');
  let split = -1;
  if (dot >= 0 && bracket >= 0) split = Math.min(dot, bracket);
  else if (dot >= 0) split = dot;
  else if (bracket >= 0) split = bracket;
  if (split <= 0) return null;
  const column = key.slice(0, split);
  if (!jsonCols.has(column)) return null;
  const rest = key.slice(split);
  // Normalize to JSON path: leading `.foo` -> `$.foo`; leading `[0]` -> `$[0]`.
  const path = rest.startsWith('[') ? `$${rest}` : `$${rest}`;
  return { column, path };
}

/** Build the SQL fragment used to read a JSON path as a SQL-typed value. */
function jsonReadRef(column: string, path: string): string {
  // `->>` returns the value with SQL type semantics (TEXT/INTEGER/REAL),
  // which is the right shape for predicates and projections.
  return `${column} ->> '${path}'`;
}

/** Bound-param value for a JSON write: stringify if non-primitive. */
function isComplexJsonValue(v: any): boolean {
  return v !== null && typeof v === 'object';
}
function jsonWriteValueSql(v: any): { sql: string; param: any } {
  if (v === undefined || v === null) return { sql: '?', param: v };
  if (typeof v === 'boolean' || isComplexJsonValue(v)) return { sql: 'json(?)', param: JSON.stringify(v) };
  return { sql: '?', param: v };
}

function omitUndefinedFields<T extends Record<string, any>>(row: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value !== undefined) (out as any)[key] = value;
  }
  return out;
}

/**
 * Escape a literal substring for use inside a LIKE pattern.
 *
 * SQLite LIKE treats `%` and `_` as wildcards. When the user passes a
 * literal substring via `{ contains }`, we wrap it in `%...%` and escape
 * any wildcards in the input so a search for `'50%'` doesn't blow up to
 * "anything containing the digit 5". Backslash is the escape char and
 * is conveyed via `ESCAPE '\\'` in the emitted SQL.
 */
function escapeLikeLiteral(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/**
 * Optional compile context. Carries everything `compileWhere` needs to
 * recognize JSON paths and relation predicates without an ever-growing
 * parameter list.
 *
 * `relations` is the registry FOR THE PARENT TABLE (relations *off* of
 * `parentTable`). `relationsByTable` is the full registry, used to walk
 * down nested relation predicates (e.g. users → posts → comments).
 * `jsonColsByTable` is the per-child JSON column registry so JSON paths
 * inside a nested relation's where also compile correctly.
 */
type WhereCtx = {
  jsonCols?: Set<string>;
  relations?: Map<string, Relation>;
  /** The table being queried — used to prefix the parent FK in EXISTS. */
  parentTable?: string;
  /** Full registry, indexed by parent table — for nested predicates. */
  relationsByTable?: Map<string, Map<string, Relation>>;
  /** Per-table JSON columns — for JSON paths inside nested predicates. */
  jsonColsByTable?: Map<string, Set<string>>;
};

/**
 * Compile a relation predicate against a hasMany relation.
 *
 * Recognized shapes:
 *   - `{ any: <where> }`            → EXISTS (...)
 *   - `{ none: <where> }`           → NOT EXISTS (...)
 *   - primitive number              → (count subquery) = ?
 *   - `{ eq | ne | gt | gte | lt | lte: number }`  → count compare
 *   - `{ between | notBetween: [a,b] }`             → count range
 */
function compileRelationPredicate(
  parentTable: string,
  rel: Relation,
  rawValue: any,
  ctx?: WhereCtx
): { sql: string; params: any[] } {
  const params: any[] = [];

  // ── EXISTS / NOT EXISTS ───────────────────────────────────
  if (isObject(rawValue) && (rawValue.any !== undefined || rawValue.none !== undefined)) {
    const isAny = rawValue.any !== undefined;
    const innerWhere = isAny ? rawValue.any : rawValue.none;
    const fkClause = `${rel.table}.${rel.foreignKey} = ${parentTable}.${rel.localKey}`;
    let sql = `SELECT 1 FROM ${rel.table} WHERE ${fkClause}`;
    if (innerWhere && Object.keys(innerWhere).length > 0) {
      // The inner predicate is evaluated against the *related* table,
      // so swap parentTable + relations + jsonCols to that table's set
      // before recursing. This is what makes nested relation predicates
      // work: users.posts.comments resolves each level correctly.
      const innerCtx: WhereCtx = {
        ...ctx,
        parentTable: rel.table,
        relations: ctx?.relationsByTable?.get(rel.table),
        jsonCols: ctx?.jsonColsByTable?.get(rel.table),
      };
      const inner = compileWhere(innerWhere, innerCtx);
      if (inner.sql) {
        const stripped = inner.sql.replace(/^WHERE\s+/i, '');
        sql += ` AND (${stripped})`;
        params.push(...inner.params);
      }
    }
    return {
      sql: `${isAny ? 'EXISTS' : 'NOT EXISTS'} (${sql})`,
      params,
    };
  }

  // ── Count comparisons ─────────────────────────────────────
  // Covers: bare number → equality, and operator object (gt/gte/lt/lte/eq/ne/between/notBetween).
  // Plain numeric value: { posts: 5 } means "exactly 5 posts".
  const countSubquery = `(SELECT count(*) FROM ${rel.table} WHERE ${rel.table}.${rel.foreignKey} = ${parentTable}.${rel.localKey})`;

  if (typeof rawValue === 'number') {
    return { sql: `${countSubquery} = ?`, params: [rawValue] };
  }

  if (isObject(rawValue)) {
    const ops: string[] = [];
    if (rawValue.eq !== undefined) { ops.push(`${countSubquery} = ?`); params.push(rawValue.eq); }
    if (rawValue.ne !== undefined) { ops.push(`${countSubquery} <> ?`); params.push(rawValue.ne); }
    if (rawValue.gt !== undefined) { ops.push(`${countSubquery} > ?`); params.push(rawValue.gt); }
    if (rawValue.gte !== undefined) { ops.push(`${countSubquery} >= ?`); params.push(rawValue.gte); }
    if (rawValue.lt !== undefined) { ops.push(`${countSubquery} < ?`); params.push(rawValue.lt); }
    if (rawValue.lte !== undefined) { ops.push(`${countSubquery} <= ?`); params.push(rawValue.lte); }
    if (rawValue.between !== undefined) {
      if (!Array.isArray(rawValue.between) || rawValue.between.length !== 2) {
        throw new Error("'between' on a relation requires a [low, high] tuple");
      }
      ops.push(`${countSubquery} BETWEEN ? AND ?`);
      params.push(rawValue.between[0], rawValue.between[1]);
    }
    if (rawValue.notBetween !== undefined) {
      if (!Array.isArray(rawValue.notBetween) || rawValue.notBetween.length !== 2) {
        throw new Error("'notBetween' on a relation requires a [low, high] tuple");
      }
      ops.push(`${countSubquery} NOT BETWEEN ? AND ?`);
      params.push(rawValue.notBetween[0], rawValue.notBetween[1]);
    }
    if (ops.length > 0) {
      return { sql: ops.join(' AND '), params };
    }
  }

  throw new Error(
    `Unrecognized relation predicate for '${rel.table}'. Use { any: {...} }, { none: {...} }, a number, or { gt|gte|lt|lte|eq|ne|between|notBetween: ... }.`
  );
}

function compileWhere(
  where?: Where,
  ctxOrJsonCols?: WhereCtx | Set<string>
): { sql: string; params: any[] } {
  // Back-compat: callers historically passed `jsonCols` directly. Still work.
  const ctx: WhereCtx | undefined =
    ctxOrJsonCols instanceof Set
      ? { jsonCols: ctxOrJsonCols }
      : ctxOrJsonCols;
  const jsonCols = ctx?.jsonCols;
  const relations = ctx?.relations;
  const parentTable = ctx?.parentTable;

  if (!where || Object.keys(where).length === 0) return { sql: '', params: [] };
  const clauses: string[] = [];
  const params: any[] = [];

  for (const [rawKey, val] of Object.entries(where)) {
    // ── Relation predicate ──────────────────────────────────
    const rel = relations?.get(rawKey);
    if (rel && parentTable) {
      const compiled = compileRelationPredicate(parentTable, rel, val, ctx);
      clauses.push(compiled.sql);
      params.push(...compiled.params);
      continue;
    }

    const ref = parseJsonRef(rawKey, jsonCols);
    const lhs = ref ? jsonReadRef(ref.column, ref.path) : rawKey;

    // ── Value-shape shortcuts ──────────────────────────────
    // null → IS NULL. Plain `where({ deleted_at: null })` works.
    if (val === null) {
      clauses.push(`${lhs} IS NULL`);
      continue;
    }
    // Array → IN. Plain `where({ tier: ['pro', 'enterprise'] })` works.
    // Uses json_each for parity with explicit `{ in: [...] }`.
    if (Array.isArray(val)) {
      if (val.length === 0) {
        // IN of empty set matches nothing — predictable result for
        // dynamic arrays so callers don't need a length guard.
        clauses.push('0');
        continue;
      }
      clauses.push(`${lhs} IN (SELECT value FROM json_each(?))`);
      params.push(JSON.stringify(val));
      continue;
    }
    // Other primitives → equality. Bare strings are ALWAYS equality —
    // `{ contains }` / `{ like }` / `{ notLike }` are the only paths
    // to LIKE. No magic on `%` in input strings.
    if (!isObject(val)) {
      clauses.push(`${lhs} = ?`);
      params.push(val);
      continue;
    }

    // ── Operator object ────────────────────────────────────
    const ops: string[] = [];
    if (val.eq !== undefined) { ops.push(`${lhs} = ?`); params.push(val.eq); }
    if (val.ne !== undefined) { ops.push(`${lhs} <> ?`); params.push(val.ne); }
    if (val.gt !== undefined) { ops.push(`${lhs} > ?`); params.push(val.gt); }
    if (val.gte !== undefined) { ops.push(`${lhs} >= ?`); params.push(val.gte); }
    if (val.lt !== undefined) { ops.push(`${lhs} < ?`); params.push(val.lt); }
    if (val.lte !== undefined) { ops.push(`${lhs} <= ?`); params.push(val.lte); }
    if (val.contains !== undefined) {
      // Auto-escape wildcards in the input so a literal needle like
      // 'discount_50%' matches the literal substring, not any 5-char
      // string starting with 'discount'.
      ops.push(`${lhs} LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeLikeLiteral(val.contains)}%`);
    }
    if (val.like !== undefined) {
      ops.push(`${lhs} LIKE ?`);
      params.push(val.like);
    }
    if (val.notLike !== undefined) {
      ops.push(`${lhs} NOT LIKE ?`);
      params.push(val.notLike);
    }
    if (val.in !== undefined) {
      if (!Array.isArray(val.in)) {
        // Defensive: treat non-array as empty.
        ops.push('0');
      } else if (val.in.length === 0) {
        ops.push('0');
      } else {
        ops.push(`${lhs} IN (SELECT value FROM json_each(?))`);
        params.push(JSON.stringify(val.in));
      }
    }
    if (val.notIn !== undefined) {
      if (!Array.isArray(val.notIn) || val.notIn.length === 0) {
        // NOT IN of empty set matches everything — emit a tautology.
        ops.push('1');
      } else {
        ops.push(`${lhs} NOT IN (SELECT value FROM json_each(?))`);
        params.push(JSON.stringify(val.notIn));
      }
    }
    if (val.between !== undefined) {
      if (!Array.isArray(val.between) || val.between.length !== 2) {
        throw new Error("'between' requires a [low, high] tuple");
      }
      ops.push(`${lhs} BETWEEN ? AND ?`);
      params.push(val.between[0], val.between[1]);
    }
    if (val.notBetween !== undefined) {
      if (!Array.isArray(val.notBetween) || val.notBetween.length !== 2) {
        throw new Error("'notBetween' requires a [low, high] tuple");
      }
      ops.push(`${lhs} NOT BETWEEN ? AND ?`);
      params.push(val.notBetween[0], val.notBetween[1]);
    }
    if (Object.prototype.hasOwnProperty.call(val, 'isNull')) {
      ops.push(`${lhs} IS ${val.isNull ? 'NULL' : 'NOT NULL'}`);
    }
    if (ops.length === 0) {
      // Empty operator object — fall back to direct equality with the
      // object as the value (preserves prior behavior for edge cases).
      ops.push(`${lhs} = ?`);
      params.push((val as any) as Primitive);
    }
    const part = ops.join(' AND ');
    clauses.push(part);
  }
  const formatted = clauses.length > 1 ? clauses.map((c) => `(${c})`) : clauses;
  return { sql: `WHERE ${formatted.join(' AND ')}`, params };
}

function compileOrderBy(orderBy?: OrderBy, jsonCols?: Set<string>): string {
  if (!orderBy) return '';
  const parts: string[] = [];
  const arr = Array.isArray(orderBy) ? orderBy : [orderBy];
  for (const item of arr) {
    if (typeof item === 'string') {
      const ref = parseJsonRef(item, jsonCols);
      parts.push(ref ? jsonReadRef(ref.column, ref.path) : item);
    } else {
      for (const [col, dir] of Object.entries(item)) {
        const ref = parseJsonRef(col, jsonCols);
        const lhs = ref ? jsonReadRef(ref.column, ref.path) : col;
        parts.push(`${lhs} ${String(dir).toUpperCase()}`);
      }
    }
  }
  return parts.length ? `ORDER BY ${parts.join(', ')}` : '';
}

/**
 * Compile a SELECT projection.
 *
 * - Array form (`['id', 'email']`) — plain column names with JSON-path
 *   support: `'meta.tier'` becomes `meta ->> '$.tier' AS "meta.tier"`.
 * - Object form (`{ name: spec }`) — each entry's key becomes the SQL
 *   alias; the value is either `true` (column with same name as alias),
 *   a string (column name), or an aggregate descriptor.
 *
 * Object form pairs with `groupBy` / `having` for aggregate queries.
 */
function compileSelect(
  select?: string[] | Record<string, any>,
  jsonCols?: Set<string>
): string {
  if (!select) return '*';

  if (Array.isArray(select)) {
    if (!select.length) return '*';
    return select
      .map((s) => {
        const ref = parseJsonRef(s, jsonCols);
        if (!ref) return s;
        return `${jsonReadRef(ref.column, ref.path)} AS "${s}"`;
      })
      .join(', ');
  }

  // Object form — alias → spec.
  const entries = Object.entries(select);
  if (!entries.length) return '*';
  return entries.map(([alias, spec]) => compileSelectColumn(alias, spec, jsonCols)).join(', ');
}

function compileSelectColumn(
  alias: string,
  spec: any,
  jsonCols?: Set<string>
): string {
  // `true` → bare column with the alias name. JSON paths in the alias
  // get the same `->>` treatment as the array form.
  if (spec === true) {
    const ref = parseJsonRef(alias, jsonCols);
    if (ref) return `${jsonReadRef(ref.column, ref.path)} AS "${alias}"`;
    return alias;
  }
  // String → that column projected as the given alias.
  if (typeof spec === 'string') {
    const ref = parseJsonRef(spec, jsonCols);
    const expr = ref ? jsonReadRef(ref.column, ref.path) : spec;
    return spec === alias && !ref ? alias : `${expr} AS "${alias}"`;
  }
  // Aggregate descriptor.
  if (spec && typeof spec === 'object') {
    if (typeof spec.count === 'string') {
      const target = spec.count === '*' ? '*' : spec.count;
      return `COUNT(${target}) AS "${alias}"`;
    }
    if (typeof spec.countDistinct === 'string') {
      return `COUNT(DISTINCT ${spec.countDistinct}) AS "${alias}"`;
    }
    if (typeof spec.sum === 'string') return `SUM(${spec.sum}) AS "${alias}"`;
    if (typeof spec.avg === 'string') return `AVG(${spec.avg}) AS "${alias}"`;
    if (typeof spec.min === 'string') return `MIN(${spec.min}) AS "${alias}"`;
    if (typeof spec.max === 'string') return `MAX(${spec.max}) AS "${alias}"`;
  }
  throw new Error(
    `Unrecognized select column for alias '${alias}'. ` +
      `Use true, a column name, or { count | sum | avg | min | max | countDistinct: '<col>' }.`
  );
}

/**
 * Compile a SET clause for UPDATE.
 *
 * Plain columns become `col = ?`. Dotted keys against JSON columns are
 * grouped per column and merged into a single `col = json_set(col, ...)`
 * call. Whole-object writes against a JSON column are stringified.
 */
function compileUpdateSet(
  values: Record<string, any>,
  jsonCols?: Set<string>
): { sql: string; params: any[] } {
  const plain: { col: string; valueSql: string; param: any }[] = [];
  // jsonPaths: column -> ordered list of [path, valueSql, param]
  const jsonPaths = new Map<
    string,
    { path: string; valueSql: string; param: any }[]
  >();

  for (const [key, value] of Object.entries(values)) {
    const ref = parseJsonRef(key, jsonCols);
    if (ref) {
      const w = jsonWriteValueSql(value);
      const list = jsonPaths.get(ref.column) ?? [];
      list.push({ path: ref.path, valueSql: w.sql, param: w.param });
      jsonPaths.set(ref.column, list);
      continue;
    }
    // Whole-column write: stringify if it's a JSON column with a complex value.
    if (jsonCols?.has(key) && (typeof value === 'boolean' || isComplexJsonValue(value))) {
      plain.push({ col: key, valueSql: '?', param: JSON.stringify(value) });
      continue;
    }
    plain.push({ col: key, valueSql: '?', param: value });
  }

  const setParts: string[] = [];
  const params: any[] = [];

  for (const p of plain) {
    if (jsonPaths.has(p.col)) continue;
    setParts.push(`${p.col} = ${p.valueSql}`);
    params.push(p.param);
  }
  for (const [col, list] of jsonPaths) {
    const args = list
      .map((e) => `'${e.path.replace(/'/g, "''")}', ${e.valueSql}`)
      .join(', ');
    const replacement = plain.find(value => value.col === col);
    setParts.push(`${col} = json_set(${replacement ? '?' : col}, ${args})`);
    if (replacement) params.push(replacement.param);
    for (const e of list) params.push(e.param);
  }

  return { sql: setParts.join(', '), params };
}

function compileWhereGroupsWithRaw(
  groups: Where[],
  rawGroups: { sql: string; params: any[] }[][],
  ctxOrJsonCols?: WhereCtx | Set<string>
): { sql: string; params: any[] } {
  const G = groups || [];
  const RG = rawGroups || [];
  const groupCount = Math.max(G.length, RG.length);
  if (groupCount === 0) return { sql: '', params: [] };

  const groupSqls: string[] = [];
  const allParams: any[] = [];

  for (let i = 0; i < groupCount; i++) {
    const base = compileWhere(G[i] || {}, ctxOrJsonCols);
    const raws = (RG[i] || []).filter((r) => r && r.sql && r.sql.trim().length);

    const parts: string[] = [];
    const params: any[] = [];

    if (base.sql) {
      const inner = base.sql.replace(/^WHERE\s+/i, '');
      parts.push(inner);
      params.push(...base.params);
    }
    for (const r of raws) {
      parts.push(r.sql);
      if (r.params && r.params.length) params.push(...r.params);
    }

    if (parts.length === 0) continue;
    const combined = parts.length > 1 ? `(${parts.join(' AND ')})` : parts[0];
    groupSqls.push(combined);
    allParams.push(...params);
  }

  if (groupSqls.length === 0) return { sql: '', params: [] };
  if (groupSqls.length === 1) return { sql: `WHERE ${groupSqls[0]}`, params: allParams };
  return { sql: `WHERE ${groupSqls.map((s) => `(${s})`).join(' OR ')}`, params: allParams };
}

// â”€â”€ Query Builder â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

type WritePlan = SqlStatement | { error: string } | undefined;

class QueryBuilder<Row = any> {
  private whereGroups: Where[] = [];
  private rawWhereGroups: { sql: string; params: any[] }[][] = [];
  private order?: OrderBy;
  private limitN?: number;
  private offsetN?: number;
  private includeSpec?: IncludeSpec;
  private selectCols?: any;
  private groupCols?: string[];
  private havingFilter?: Where;
  /** When set, write terminals append RETURNING and surface affected rows. */
  private _returningCols?: string[] | true;

  constructor(
    private readonly tableName: string,
    private readonly execute: SqlExecutor,
    private readonly fullClient?: FullDbClient,
    private readonly _jsonCols?: Set<string>,
    private readonly _allColumns?: Set<string>,
    private readonly _relations?: Map<string, Relation>,
    private readonly _relationsByTable?: Map<string, Map<string, Relation>>,
    private readonly _jsonColsByTable?: Map<string, Set<string>>,
    private readonly includeMetadata?: IncludeMetadata,
    private readonly columnDefaults?: Map<string, string>,
  ) {}

  /** Build the WHERE compile context for this builder. */
  private get _ctx(): WhereCtx {
    return {
      jsonCols: this._jsonCols,
      relations: this._relations,
      parentTable: this.tableName,
      relationsByTable: this._relationsByTable,
      jsonColsByTable: this._jsonColsByTable,
    };
  }

  returning(cols?: readonly string[]): this {
    this._returningCols = cols?.length ? [...cols] : true;
    return this;
  }

  /** Build the `RETURNING ...` clause when `_returningCols` is set. */
  private compileReturning(): string {
    if (!this._returningCols) return '';
    if (this._returningCols === true) return 'RETURNING *';
    return `RETURNING ${compileSelect(this._returningCols, this._jsonCols)}`;
  }

  /** Build ORDER BY / LIMIT / OFFSET for write terminals. */
  private compileWriteTail(): string {
    const order = compileOrderBy(this.order, this._jsonCols);
    const limit = typeof this.limitN === 'number' ? `LIMIT ${this.limitN}` : '';
    const offset = typeof this.offsetN === 'number' ? `OFFSET ${this.offsetN}` : '';
    return [order, limit, offset].filter(Boolean).join(' ');
  }

  /** Parse JSON columns on returned rows so RETURNING data matches reads. */
  private parseReturnedRows(rows: any[]): any[] {
    if (!this._jsonCols?.size) return rows;
    return rows.map((row) => {
      const copy: any = { ...row };
      for (const col of this._jsonCols!) {
        const v = copy[col];
        if (v === undefined || v === null) continue;
        if (typeof v === 'string') {
          try { copy[col] = JSON.parse(v); } catch { /* keep as string */ }
        }
      }
      return copy;
    });
  }

  where(filter: Where): this {
    if (this.whereGroups.length === 0) {
      this.whereGroups.push({});
      this.rawWhereGroups.push([]);
    }
    Object.assign(this.whereGroups[this.whereGroups.length - 1], filter || {});
    return this;
  }

  whereAny(conditions: Where[]): this {
    if (!conditions || conditions.length === 0) return this;
    const orParts: string[] = [];
    const allParams: any[] = [];
    for (const condition of conditions) {
      const compiled = compileWhere(condition, this._ctx);
      if (compiled.sql) {
        const sqlPart = compiled.sql.replace(/^WHERE\s+/i, '');
        orParts.push(sqlPart);
        allParams.push(...compiled.params);
      }
    }
    if (orParts.length > 0) {
      const orClause = orParts.length > 1
        ? `(${orParts.join(' OR ')})`
        : orParts[0];
      return this.sql({ query: orClause, params: allParams });
    }
    return this;
  }

  sql(condition: SqlCondition): this {
    if (this.whereGroups.length === 0) {
      this.whereGroups.push({});
      this.rawWhereGroups.push([]);
    }
    const idx = this.whereGroups.length - 1;
    const query = String(condition?.query ?? '').trim();
    const params = Array.isArray(condition?.params) ? condition!.params! : [];

    if (query.includes('${') || /\$\{.*\}/.test(query)) {
      throw new Error('Potential SQL injection detected. Use ? placeholders and params array.');
    }
    if (/["'`]\s*\+|concat\s*\(/i.test(query)) {
      throw new Error('String concatenation detected in SQL. Use ? placeholders instead.');
    }
    if (/;\s*(drop|delete|insert|update|create)\s+/i.test(query)) {
      throw new Error('Potentially dangerous SQL detected. Multiple statements not allowed.');
    }

    if (!query) return this;
    this.rawWhereGroups[idx].push({ sql: query, params });
    return this;
  }

  orderBy(order: OrderBy | string): this {
    this.order = typeof order === 'string' ? order : order;
    return this;
  }

  limit(n: number): this { this.limitN = n; return this; }
  offset(n: number): this { this.offsetN = n; return this; }
  include(spec: IncludeSpec): this { this.includeSpec = spec; return this; }
  select(cols: any): this { this.selectCols = cols; return this; }

  groupBy(cols: string | string[]): this {
    this.groupCols = Array.isArray(cols) ? cols.slice() : [cols];
    return this;
  }

  having(filter: Where): this {
    if (!this.havingFilter) {
      this.havingFilter = { ...filter };
    } else {
      Object.assign(this.havingFilter, filter);
    }
    return this;
  }

  async distinct(column: string): Promise<QueryResult<any[]>> {
    const w = compileWhereGroupsWithRaw(
      this.whereGroups,
      this.rawWhereGroups,
      this._ctx
    );
    // Allow `distinct('payload.kind')` against JSON columns.
    const ref = parseJsonRef(column, this._jsonCols);
    const sel = ref ? `${jsonReadRef(ref.column, ref.path)} AS "${column}"` : column;
    const sql = `SELECT DISTINCT ${sel} FROM ${this.tableName} ${w.sql}`.trim();
    const ret = await this.execute(sql, w.params);
    if (!ret || ret.success === false) return ret as any;
    const rows = ((ret as any).data ?? (ret as any).results ?? []) as any[];
    return { success: true, data: rows.map(r => r[column]) };
  }

  async count(): Promise<QueryResult<number>> {
    const w = compileWhereGroupsWithRaw(
      this.whereGroups,
      this.rawWhereGroups,
      this._ctx
    );
    const sql = `SELECT COUNT(*) as count FROM ${this.tableName} ${w.sql}`.trim();
    const ret = await this.execute(sql, w.params);
    if (!ret || ret.success === false) return ret as any;
    const rows = ((ret as any).data ?? (ret as any).results ?? []) as any[];
    const count = rows[0]?.count ?? 0;
    return { success: true, data: count };
  }

  /**
   * Run a single-aggregate scalar query: `SELECT <fn>(<col>) AS v FROM ...`.
   * Used by sum/avg/min/max. Returns null when no rows match (SQL semantics).
   * JSON-path columns are honored (`.sum('payload.amount')` works).
   */
  private async runScalarAggregate(
    fn: 'SUM' | 'AVG' | 'MIN' | 'MAX',
    column: string
  ): Promise<QueryResult<any>> {
    const w = compileWhereGroupsWithRaw(
      this.whereGroups,
      this.rawWhereGroups,
      this._ctx
    );
    const ref = parseJsonRef(column, this._jsonCols);
    const expr = ref ? jsonReadRef(ref.column, ref.path) : column;
    const sql = `SELECT ${fn}(${expr}) as v FROM ${this.tableName} ${w.sql}`.trim();
    const ret = await this.execute(sql, w.params);
    if (!ret || ret.success === false) return ret as any;
    const rows = ((ret as any).data ?? (ret as any).results ?? []) as any[];
    const v = rows[0]?.v ?? null;
    return { success: true, data: v };
  }

  async sum(column: string): Promise<QueryResult<number | null>> {
    return this.runScalarAggregate('SUM', column);
  }

  async avg(column: string): Promise<QueryResult<number | null>> {
    return this.runScalarAggregate('AVG', column);
  }

  async min(column: string): Promise<QueryResult<any>> {
    return this.runScalarAggregate('MIN', column);
  }

  async max(column: string): Promise<QueryResult<any>> {
    return this.runScalarAggregate('MAX', column);
  }

  async update(values: Record<string, any>): Promise<QueryResult<any>> {
    return this.executeWrite(this.compileUpdate(values));
  }

  private compileUpdate(values: Record<string, any>): WritePlan {
    const cleanValues = values ? omitUndefinedFields(values) : {};
    if (!Object.keys(cleanValues).length) return { error: 'No update values provided' };
    const where = compileWhereGroupsWithRaw(this.whereGroups, this.rawWhereGroups, this._ctx);
    if (!where.sql) return { error: 'update() requires a where clause' };

    const set = compileUpdateSet(cleanValues, this._jsonCols);
    const sql = [
      'UPDATE ' + this.tableName + ' SET ' + set.sql,
      where.sql, this.compileReturning(), this.compileWriteTail(),
    ].filter(Boolean).join(' ');
    return { sql, params: [...set.params, ...where.params] };
  }

  async delete(): Promise<QueryResult<any>> {
    return this.executeWrite(this.compileDelete());
  }

  private compileDelete(): WritePlan {
    const where = compileWhereGroupsWithRaw(this.whereGroups, this.rawWhereGroups, this._ctx);
    if (!where.sql) return { error: 'Delete requires a where clause for safety' };
    const sql = ['DELETE FROM ' + this.tableName, where.sql, this.compileReturning(), this.compileWriteTail()]
      .filter(Boolean).join(' ');
    return { sql, params: where.params };
  }

  private async executeWrite(plan: WritePlan): Promise<QueryResult<any>> {
    if (!plan) return { success: true };
    if ('error' in plan) return { success: false, error: plan.error };
    const decode = this.returningDecoder();
    const result = await this.execute(plan.sql, plan.params);
    return decode ? decode(result) : result;
  }

  returningDecoder(): ((result: QueryResult<any>) => QueryResult<any>) | undefined {
    if (!this._returningCols) return undefined;
    return result => {
      if (!result || result.success === false) return result;
      const rows = this.parseReturnedRows(result.data ?? result.results ?? []);
      return { ...result, data: rows, results: rows };
    };
  }

  async insert(values: Partial<Row> | readonly Partial<Row>[]): Promise<QueryResult<any>> {
    return this.executeWrite(this.compileInsert(values));
  }

  private compileInsert(values: Partial<Row> | readonly Partial<Row>[], ifPreviousUpdateMatched = false): WritePlan {
    const input = this.prepareInsertRows(values);
    if (!input.rows.length) return undefined;
    const returning = this.compileReturning();
    if (!input.columns.length && input.omitted && input.rows.length === 1 && !ifPreviousUpdateMatched) {
      return { sql: ['INSERT INTO ' + this.tableName + ' DEFAULT VALUES', returning].filter(Boolean).join(' '), params: [] };
    }
    if (!input.columns.length && input.omitted) {
      const firstColumn = this._allColumns?.values().next().value;
      if (firstColumn) input.columns.push(firstColumn);
      else if (ifPreviousUpdateMatched) return { error: 'A conditional insert with all values omitted requires a declared table schema' };
    }
    if (!input.columns.length) return { error: 'No valid columns to insert' };
    const statement = this.compileValues(input.columns, input.rows, ifPreviousUpdateMatched);
    return { sql: [statement.sql, returning].filter(Boolean).join(' '), params: statement.params };
  }

  private prepareInsertRows(values: Partial<Row> | readonly Partial<Row>[]) {
    const skipped = new Set<string>();
    let omitted = true;
    const input = Array.isArray(values) ? values : [values];
    const rows: Record<string, any>[] = input.map(row => Object.fromEntries(Object.entries(row ?? {}).filter(([column, value]) => {
      if (value === undefined) return false;
      omitted = false;
      if (!this._allColumns || this._allColumns.has(column)) return true;
      skipped.add(column);
      return false;
    })));
    if (skipped.size) {
      console.warn("[kunii] Skipping fields not in schema for table '" + this.tableName + "': " + [...skipped].join(', '));
    }
    return { rows, columns: [...new Set(rows.flatMap(Object.keys))], omitted };
  }

  private compileValues(columns: string[], rows: Record<string, any>[], ifPreviousUpdateMatched = false): SqlStatement {
    const params: unknown[] = [];
    const tuples = rows.map(row => '(' + columns.map(column => {
      if (!Object.hasOwn(row, column)) {
        const defaultValue = this.columnDefaults?.get(column);
        if (defaultValue !== undefined) return defaultValue;
        params.push(null);
      } else {
        const value = row[column];
        const encode = this._jsonCols?.has(column) && (typeof value === 'boolean' || isComplexJsonValue(value));
        params.push(encode ? JSON.stringify(value) : value);
      }
      return '?';
    }).join(', ') + ')');
    const values = 'VALUES ' + tuples.join(', ');
    // SQLite exposes the preceding statement's row count on the same connection.
    const source = ifPreviousUpdateMatched ? `SELECT * FROM (${values}) WHERE changes() > 0` : values;
    return { sql: `INSERT INTO ${this.tableName} (${columns.join(', ')}) ${source}`, params };
  }

  async upsert(options: UpsertOptions<Row>): Promise<QueryResult<any>> {
    return this.executeWrite(this.compileUpsert(options));
  }

  private compileUpsert(options: UpsertOptions<Row>): WritePlan {
    if (!options?.values) return { error: 'upsert() requires { values, onConflict, update }' };
    const input = this.prepareInsertRows(options.values);
    if (!input.rows.length) return undefined;
    const target = typeof options.onConflict === 'string' ? [options.onConflict] : options.onConflict;
    if (!target?.length || target.some(column => !column)) {
      return { error: 'upsert() requires onConflict: column name(s)' };
    }
    if (!input.columns.length && input.omitted && target.every(column => this._allColumns?.has(column))) {
      input.columns.push(...target);
    }
    if (!input.columns.length) return { error: 'No valid columns to upsert' };
    const statement = this.compileValues(input.columns, input.rows);

    let set: { sql: string; params: unknown[] } = { sql: '', params: [] };
    if (options.update === 'all') {
      set.sql = input.columns.filter(column => !target.includes(column))
        .map(column => column + ' = excluded.' + column).join(', ');
    } else if (options.update && typeof options.update === 'object') {
      set = compileUpdateSet(omitUndefinedFields(options.update), this._jsonCols);
    } else if (options.update !== 'ignore') {
      return { error: "upsert() update must be 'all', 'ignore', or an object" };
    }
    const conflict = 'ON CONFLICT(' + target.join(', ') + ') ' + (set.sql ? 'DO UPDATE SET ' + set.sql : 'DO NOTHING');
    return {
      sql: [statement.sql, conflict, this.compileReturning()].filter(Boolean).join(' '),
      params: [...statement.params, ...set.params],
    };
  }

  async exists(): Promise<boolean> {
    const w = compileWhereGroupsWithRaw(
      this.whereGroups,
      this.rawWhereGroups,
      this._ctx
    );
    const sql = `SELECT EXISTS(SELECT 1 FROM ${this.tableName} ${w.sql} LIMIT 1) as e`;
    const ret = await this.execute(sql, w.params);
    if (!ret || ret.success === false) return false;
    const rows = (ret as any).data ?? (ret as any).results ?? [];
    return Array.isArray(rows) && rows.length > 0 && (rows[0]?.e === 1 || rows[0]?.e === true);
  }

  /** Compile GROUP BY + HAVING fragments. Returns SQL parts and params. */
  private compileGroupAndHaving(): { groupSql: string; havingSql: string; params: any[] } {
    const groupSql = this.groupCols && this.groupCols.length
      ? `GROUP BY ${this.groupCols.join(', ')}`
      : '';
    if (!this.havingFilter || Object.keys(this.havingFilter).length === 0) {
      return { groupSql, havingSql: '', params: [] };
    }
    // HAVING uses the same operator vocabulary as where, but operates on
    // SELECT aliases — no JSON-path detection or relation expansion.
    const compiled = compileWhere(this.havingFilter);
    if (!compiled.sql) return { groupSql, havingSql: '', params: [] };
    return {
      groupSql,
      havingSql: compiled.sql.replace(/^WHERE/i, 'HAVING'),
      params: compiled.params,
    };
  }

  async many(): Promise<QueryResult<Row[]>> {
    if (!this.includeSpec) return this.selectMany(compileSelect(this.selectCols, this._jsonCols));
    try {
      const includes = this.planIncludes(this.includeSpec, this.selectCols);
      const projection = this.includeProjection(this.selectCols, includes);
      const result = await this.selectMany(projection.sql);
      if (!result.success || !result.data?.length) return result;
      return { success: true, data: await this.applyIncludes(result.data, includes, projection) };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  toSQL(): SelectPreview;
  toSQL(write: WritePreview<Row>): SqlStatement | undefined;
  toSQL(write?: WritePreview<Row>): SelectPreview | undefined {
    if (write) return this.compileWriteStatement(write);
    const includes = this.includeSpec ? this.planIncludes(this.includeSpec, this.selectCols) : [];
    if (!includes.length) return this.compileRead(compileSelect(this.selectCols, this._jsonCols));
    const projection = this.includeProjection(this.selectCols, includes);
    return { ...this.compileRead(projection.sql), deferredIncludes: includes.map(include => include.as) };
  }

  compileWriteStatement(write: WritePreview<Row>, ifPreviousUpdateMatched = false): SqlStatement | undefined {
    let plan: WritePlan;
    if ('insert' in write) plan = this.compileInsert(write.insert, ifPreviousUpdateMatched);
    else if ('upsert' in write) plan = this.compileUpsert(write.upsert);
    else if ('update' in write) plan = this.compileUpdate(write.update);
    else if (write.delete === true) plan = this.compileDelete();
    else throw new Error('Specify an insert, upsert, update, or delete to preview.');
    if (plan && 'error' in plan) throw new Error(plan.error);
    return plan;
  }

  private compileRead(sel: string): SqlStatement {
    const w = compileWhereGroupsWithRaw(
      this.whereGroups,
      this.rawWhereGroups,
      this._ctx
    );
    const gh = this.compileGroupAndHaving();
    const order = compileOrderBy(this.order, this._jsonCols);
    const limit = typeof this.limitN === 'number' ? `LIMIT ${this.limitN}` : '';
    const offset = typeof this.offsetN === 'number' ? `OFFSET ${this.offsetN}` : '';
    const head = `SELECT ${sel} FROM ${this.tableName}`;
    // Standard SQL ordering: WHERE → GROUP BY → HAVING → ORDER BY → LIMIT/OFFSET.
    const sql = [head, w.sql, gh.groupSql, gh.havingSql, order, limit, offset]
      .filter(Boolean)
      .join(' ');
    return { sql, params: [...w.params, ...gh.params] };
  }

  private async selectMany(sel: string): Promise<QueryResult<Row[]>> {
    const statement = this.compileRead(sel);
    const ret = await this.execute(statement.sql, statement.params);
    if (!ret || ret.success === false) return ret as any;
    return { success: true, data: ret.data ?? ret.results ?? [] };
  }

  async first(): Promise<QueryResult<Row | undefined>> {
    // Fast path: use the native `first()` API when available, but ONLY
    // when we don't have an include spec or aggregates — relations and
    // GROUP BY need many() so the loader and group SQL run correctly.
    const hasAggregates = !!(this.groupCols?.length || this.havingFilter);
    if (
      this.fullClient?.first &&
      typeof this.limitN !== 'number' &&
      !this.includeSpec &&
      !hasAggregates
    ) {
      const sel = compileSelect(this.selectCols, this._jsonCols);
      const w = compileWhereGroupsWithRaw(
        this.whereGroups,
        this.rawWhereGroups,
        this._ctx
      );
      const order = compileOrderBy(this.order, this._jsonCols);
      const sql = [`SELECT ${sel} FROM ${this.tableName}`, w.sql, order, 'LIMIT 1'].filter(Boolean).join(' ');
      const res = await this.fullClient.first(sql, w.params);
      if (!res || res.success === false) return res as any;
      const row = (res as any).data != null ? (res as any).data : undefined;
      return { success: true, data: row };
    }
    if (typeof this.limitN !== 'number') {
      this.limitN = 1;
    }
    const res = await this.many();
    if (!res.success) return res as any;
    const rows = (res as any).data ?? (res as any).results;
    const first = Array.isArray(rows) ? rows[0] : undefined;
    return { success: true, data: first };
  }

  async one(): Promise<QueryResult<Row>> {
    this.limitN = 2;
    const res = await this.many();
    if (!res.success) return res as any;
    const rows = ((res as any).data ?? (res as any).results ?? []) as Row[];
    if (rows.length !== 1) {
      return { success: false, error: rows.length === 0 ? 'Not found' : 'Expected exactly one row' } as any;
    }
    return { success: true, data: rows[0] } as any;
  }

  private singularize(name: string): string {
    return name.endsWith('s') ? name.slice(0, -1) : name;
  }

  private planIncludes(spec: IncludeSpec, select?: SelectSpec): PlannedInclude[] {
    const plans: PlannedInclude[] = [];
    for (const [key, value] of Object.entries(spec)) {
      if (value === false) continue;
      const config = typeof value === 'object' && value ? value : {};
      const table = config.table ?? key;
      const as = config.as ?? key;
      const declared = this.includeMetadata?.relationsByTable.get(this.tableName)?.get(table) ?? [];
      const matches = declared.filter(link =>
        (config.localKey === undefined || config.localKey === link.localKey) &&
        (config.foreignKey === undefined || config.foreignKey === link.foreignKey));
      if (matches.length > 1) {
        throw new Error(`Include ${this.tableName}.${as} is ambiguous. Specify localKey and foreignKey.`);
      }
      if (matches.length === 1) {
        const link = matches[0];
        plans.push({ as, config, relation: { ...link, single: config.single ?? link.single } });
        continue;
      }
      if (declared.length && (config.localKey === undefined || config.foreignKey === undefined)) {
        throw new Error(`Include ${this.tableName}.${as} does not match a declared foreign key. Check localKey and foreignKey.`);
      }

      const conventional = [`${this.singularize(table)}Id`, `${table}Id`];
      const useConvention = config.localKey === undefined && config.foreignKey === undefined;
      const localKey = useConvention ? conventional.find(column => this._allColumns?.has(column) ||
        (Array.isArray(select) ? select.includes(column) : select?.[column] === true || select?.[column] === column)) : undefined;
      plans.push({
        as,
        config,
        relation: {
          table,
          localKey: localKey ?? config.localKey ?? 'id',
          foreignKey: config.foreignKey ?? (localKey ? 'id' : `${this.singularize(this.tableName)}Id`),
          single: config.single ?? (localKey !== undefined),
        },
        conventionalKeys: useConvention && !localKey && !this._allColumns ? conventional : undefined,
      });
    }
    return plans;
  }

  private includeProjection(select: SelectSpec | undefined, plans: PlannedInclude[], matchKey?: string): IncludeProjection {
    let sql = compileSelect(select, this._jsonCols);
    const fields = Array.isArray(select) ? select : Object.keys(select ?? {});
    const usedNames = new Set([...(this._allColumns ?? []), ...fields].map(column => column.toLowerCase()));
    if (Array.isArray(select)) {
      for (const field of select) {
        const alias = /\s+AS\s+(?:"([^"]+)"|([\w]+))\s*$/i.exec(field);
        if (alias) usedNames.add((alias[1] ?? alias[2]).toLowerCase());
      }
    }
    const hidden = new Set<string>();
    const matchingAliases = new Map<string, string>();
    const selectsAll = sql === '*' || (Array.isArray(select) && select.some(field => field === '*' || field === `${this.tableName}.*`));
    if (!selectsAll) {
      const keys = new Set(plans.map(plan => plan.relation.localKey));
      if (matchKey !== undefined) keys.add(matchKey);
      for (const key of keys) {
        const alreadySelected = Array.isArray(select) ? select.includes(key) : select?.[key] === true || select?.[key] === key;
        if (alreadySelected) continue;
        if ((this.groupCols?.length || isObject(select) && Object.values(select).some(isObject)) && !this.groupCols?.includes(key)) {
          throw new Error(`Include on ${this.tableName} needs ${key} in the GROUP BY to match rows.`);
        }
        const alias = reserveIncludeAlias('__kunii_match', usedNames);
        sql += `, ${includeIdentifier(key)} AS ${alias}`;
        matchingAliases.set(key, alias);
        hidden.add(alias);
      }
    }
    return { sql, matchingAliases, hidden, usedNames };
  }

  /**
   * Compose a fully-qualified `WHERE fk IN (...) AND <user-where>` clause
   * for the child query. Returns `{ sql, params }` where `sql` includes
   * the leading `WHERE`.
   */
  private compileIncludeWhere(
    fkColumn: string,
    parentIds: any[],
    userWhere: Where | undefined,
    childTable: string
  ): { sql: string; params: any[] } {
    const fkClause = `${includeIdentifier(fkColumn)} IN (SELECT value FROM json_each(?))`;
    const fkParam = JSON.stringify(parentIds);
    if (!userWhere || Object.keys(userWhere).length === 0) {
      return { sql: `WHERE ${fkClause}`, params: [fkParam] };
    }
    const userCompiled = compileWhere(userWhere, {
      jsonCols: this._jsonColsByTable?.get(childTable),
      relations: this._relationsByTable?.get(childTable),
      parentTable: childTable,
      relationsByTable: this._relationsByTable,
      jsonColsByTable: this._jsonColsByTable,
    });
    if (!userCompiled.sql) {
      return { sql: `WHERE ${fkClause}`, params: [fkParam] };
    }
    const userInner = userCompiled.sql.replace(/^WHERE\s+/i, '');
    return {
      sql: `WHERE ${fkClause} AND (${userInner})`,
      params: [fkParam, ...userCompiled.params],
    };
  }

  private makeChildBuilder(tableName: string): QueryBuilder<any> {
    return new QueryBuilder(
      tableName,
      this.execute,
      this.fullClient,
      this._jsonColsByTable?.get(tableName),
      this.includeMetadata?.columnsByTable.get(tableName),
      this._relationsByTable?.get(tableName),
      this._relationsByTable,
      this._jsonColsByTable,
      this.includeMetadata
    );
  }

  private async applyIncludes(rows: any[], plans: PlannedInclude[], projection: IncludeProjection): Promise<any[]> {
    if (!plans.length && !projection.hidden.size) return rows;
    const out = rows.map(row => {
      const visible = { ...row };
      for (const key of projection.hidden) delete visible[key];
      return visible;
    });
    if (!rows.length) return out;

    for (const plan of plans) {
      const { as, config } = plan;
      const conventionalKey = plan.conventionalKeys?.find(key => Object.hasOwn(rows[0], key));
      const relation = conventionalKey
        ? { ...plan.relation, localKey: conventionalKey, foreignKey: 'id', single: config.single ?? true }
        : plan.relation;
      const sourceKey = projection.matchingAliases.get(relation.localKey) ?? relation.localKey;
      const sourceValues = rows.map(row => row[sourceKey]);
      const ids = [...new Set(sourceValues.filter(value => value != null))];
      const groups = ids.length ? await this.loadInclude(plan, relation, ids) : new Map<any, any[]>();
      for (let i = 0; i < out.length; i++) {
        const matches = groups.get(sourceValues[i]);
        out[i][as] = relation.single ? matches?.[0] : matches ?? [];
      }
    }
    return out;
  }

  private async loadInclude(plan: PlannedInclude, relation: IncludeRelation, ids: any[]): Promise<Map<any, any[]>> {
    const { table, foreignKey } = relation;
    const { config } = plan;
    const child = this.makeChildBuilder(table);
    const nested = config.include ? child.planIncludes(config.include, config.select) : [];
    const projection = child.includeProjection(config.select, nested, foreignKey);
    const where = this.compileIncludeWhere(foreignKey, ids, config.where, table);
    const order = compileOrderBy(config.orderBy, child._jsonCols);
    const from = `FROM ${includeIdentifier(table)}`;
    let sql = [`SELECT ${projection.sql}`, from, where.sql, order].filter(Boolean).join(' ');
    let params = where.params;
    if (!relation.single && typeof config.limit === 'number' && config.limit > 0) {
      const key = includeIdentifier(foreignKey);
      const rank = reserveIncludeAlias('__rn', projection.usedNames);
      projection.hidden.add(rank);
      const windowOrder = order ? order.replace(/^ORDER BY /i, '') : key;
      const inner = `SELECT ${projection.sql}, ROW_NUMBER() OVER (PARTITION BY ${key} ORDER BY ${windowOrder}) AS ${rank} ${from} ${where.sql}`;
      sql = `SELECT * FROM (${inner}) WHERE ${rank} <= ? ORDER BY ${rank}`;
      params = [...params, config.limit];
    }

    const context = `Include ${this.tableName}.${plan.as} (${table}) failed`;
    let result: QueryResult<any>;
    try {
      result = await this.execute(sql, params);
    } catch (error) {
      throw new Error(`${context}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (!result?.success) throw new Error(`${context}: ${result?.error ?? 'No successful query result'}`);

    const rawRows = (result.data ?? result.results ?? []) as any[];
    const matchingKey = projection.matchingAliases.get(foreignKey) ?? foreignKey;
    const matchValues = rawRows.map(row => row[matchingKey]);
    const visibleRows = await child.applyIncludes(rawRows, nested, projection);
    const groups = new Map<any, any[]>();
    for (let i = 0; i < visibleRows.length; i++) {
      const key = matchValues[i];
      const group = groups.get(key);
      if (group) group.push(visibleRows[i]);
      else groups.set(key, [visibleRows[i]]);
    }
    return groups;
  }
}

// â”€â”€ createRuntimeOrm â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export function createRuntimeOrm(
  execute: SqlExecutor,
  schema?: Pick<DatabaseSchema, 'tables'>,
  fullClient?: FullDbClient
) {
  const schemaColumnsByTable = new Map<string, Set<string>>();
  const defaultsByTable = new Map<string, Map<string, string>>();
  const jsonColsByTable = new Map<string, Set<string>>();

  // Relation registry built from schema's `references` declarations.
  // Keyed by parent table name, then by relation name (= child table).
  // E.g. { users: { posts: { table: 'posts', foreignKey: 'userId', localKey: 'id' } } }
  const relationsByTable = new Map<string, Map<string, Relation>>();
  const includeMetadata: IncludeMetadata = { columnsByTable: schemaColumnsByTable, relationsByTable: new Map() };
  const registerInclude = (from: string, link: IncludeRelation) => {
    let targets = includeMetadata.relationsByTable.get(from);
    if (!targets) includeMetadata.relationsByTable.set(from, targets = new Map());
    const links = targets.get(link.table);
    if (links) links.push(link);
    else targets.set(link.table, [link]);
  };

  if (schema?.tables) {
    for (const table of schema.tables) {
      const columns = new Set(table.columns.map(col => col.name));
      schemaColumnsByTable.set(table.name, columns);
      const jsonCols = new Set<string>();
      const defaults = new Map<string, string>();
      for (const col of table.columns) {
        if ((col as any).type === 'json') jsonCols.add(col.name);
        if (col.default) defaults.set(col.name, renderDefaultValue(col.default));
      }
      if (jsonCols.size) jsonColsByTable.set(table.name, jsonCols);
      if (defaults.size) defaultsByTable.set(table.name, defaults);
    }

    // Walk every column with a `references` declaration to build the
    // hasMany registry. From the parent's POV (the referenced table),
    // each child table that points to it becomes a relation keyed by
    // the child table name.
    for (const table of schema.tables) {
      for (const col of table.columns) {
        const ref = col.references;
        if (!ref || !ref.table || !ref.column) continue;
        // Parent: ref.table. Child: table.name. FK: col.name. LocalKey: ref.column.
        let parentRelations = relationsByTable.get(ref.table);
        if (!parentRelations) {
          parentRelations = new Map<string, Relation>();
          relationsByTable.set(ref.table, parentRelations);
        }
        // Use the child table name as the relation key. If two FKs point
        // to the same parent from the same child (rare), the second
        // overwrites — users with that shape can use named relations
        // (a future feature) or fall back to db.raw.
        const relation = {
          table: table.name,
          foreignKey: col.name,
          localKey: ref.column,
        };
        parentRelations.set(table.name, relation);
        registerInclude(ref.table, { ...relation, single: false });
        registerInclude(table.name, { table: ref.table, foreignKey: ref.column, localKey: col.name, single: true });
      }
    }
  }

  /**
   * Returns a `Table<Row>` for the given name. Each call creates a fresh
   * builder so callers cannot accidentally leak chain state between queries.
   *
   * `db.users` and `db.users.where(...).orderBy(...)` are the same shape.
   * Chain methods mutate-and-return-this on the underlying builder; terminals
   * return a Promise. There is no separate "table handle" vs. "query" type.
   */
  function table<Row = any>(tableName: string): Table<Row> {
    const jsonCols = jsonColsByTable.get(tableName);
    const allColumns = schemaColumnsByTable.get(tableName);
    const relations = relationsByTable.get(tableName);
    return new QueryBuilder<Row>(
      tableName,
      execute,
      fullClient,
      jsonCols,
      allColumns,
      relations,
      relationsByTable,
      jsonColsByTable,
      includeMetadata,
      defaultsByTable.get(tableName)
    ) as unknown as Table<Row>;
  }

  return { table, raw: execute };
}

// â”€â”€ Schema-aware client (auto JSON parse on reads) â”€â”€â”€â”€â”€â”€â”€â”€
//
// All write-side serialization (INSERT stringify, UPDATE json_set + json(?))
// happens inside `createRuntimeOrm` because it knows the schema's JSON
// columns. This wrapper is only responsible for parsing JSON columns back
// into objects on reads — the inverse of what the runtime does on writes.
//
// We use a Proxy so we don't have to enumerate the entire `Table` surface
// (which is the whole point of having a single interface). New methods on
// `Table<Row>` work here automatically; only the read terminals (`many`,
// `first`, `one`) need parse interception.

export function createSchemaClient(
  execute: SqlExecutor,
  schema: Pick<DatabaseSchema, 'tables'>,
  opts?: { client?: FullDbClient }
): Record<string, Table> {
  const fullClient = opts?.client;
  const jsonColsByTable = new Map<string, Set<string>>();
  for (const t of schema.tables) {
    const s = new Set<string>();
    for (const col of t.columns) {
      if ((col as any).type === 'json') s.add(col.name);
    }
    if (s.size > 0) jsonColsByTable.set(t.name, s);
  }

  const base = createRuntimeOrm(execute, schema, fullClient);

  const deserializeRows = (tableName: string, rows: any[]): any[] => {
    const jsonCols = jsonColsByTable.get(tableName);
    if (!jsonCols?.size || !Array.isArray(rows) || !rows.length) return rows;
    return rows.map((row: any) => {
      const copy: any = { ...row };
      for (const col of jsonCols) {
        const v = copy[col];
        if (v === undefined || v === null) continue;
        if (typeof v === 'string') {
          try { copy[col] = JSON.parse(v); } catch { /* leave as string */ }
        }
      }
      return copy;
    });
  };

  /**
   * Wrap a `Table<Row>` so that read terminals deserialize JSON columns.
   *
   * Chain methods are passed through and re-wrapped so the deserialization
   * follows the chain. Write terminals pass through unchanged — they don't
   * surface JSON-column row data to the caller.
   */
  const READ_TERMINALS = new Set(['many', 'first', 'one']);

  function wrap(tableName: string, target: Table<any>): Table<any> {
    return new Proxy(target as any, {
      get(t, prop: PropertyKey, receiver) {
        const value = Reflect.get(t, prop, receiver);
        if (typeof value !== 'function') return value;

        const propName = String(prop);

        if (READ_TERMINALS.has(propName)) {
          return async (...args: any[]) => {
            const res = await value.apply(t, args);
            if (!res || res.success === false) return res;
            const data = (res as any).data;
            if (Array.isArray(data)) {
              return { ...res, data: deserializeRows(tableName, data) };
            }
            if (data && typeof data === 'object') {
              return { ...res, data: deserializeRows(tableName, [data])[0] };
            }
            return res;
          };
        }

        // Other methods: invoke; if the return is the same Table (chain
        // continuation), wrap it; otherwise pass through (terminals like
        // insert/update/delete/count/exists/distinct return Promises).
        return (...args: any[]) => {
          const out = value.apply(t, args);
          if (out === t) return receiver;
          if (out && typeof out === 'object' && typeof (out as any).many === 'function') {
            return wrap(tableName, out as Table<any>);
          }
          return out;
        };
      },
    });
  }

  // Each access to `db.users` MUST return a fresh wrapped Table — chain
  // state lives on the underlying QueryBuilder instance, so reusing a single
  // wrapper across calls would cross-contaminate filters between queries.
  const knownTables = new Set(schema.tables.map((t) => t.name));
  return new Proxy({} as Record<string, Table>, {
    get(_, prop: PropertyKey) {
      if (typeof prop !== 'string') return undefined;
      // Only wrap declared tables; unknown access falls back to the raw
      // base table (no JSON parsing). This keeps `db.unknownTable` working
      // for ad-hoc usage.
      if (!knownTables.has(prop)) return base.table(prop);
      return wrap(prop, base.table(prop));
    },
  });
}

// â”€â”€ D1 helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/**
 * Convert a SQL error into a more actionable message when it points to
 * a likely missing-migration situation. The framework no longer auto-runs
 * migrations on cold start (that opt-out happened when `kuratchi.config.ts`
 * went away) — so seeing "no such table" usually means the user forgot to
 * wire `autoMigrate` into their middleware. We surface that in the error
 * message rather than silently returning `success: false`.
 */
function explainSqlError(message: string | undefined): string | undefined {
  if (!message) return message;
  const m = /no such table:\s*(\S+)/i.exec(message);
  if (m) {
    return `${message}. Did you forget to wire \`autoMigrate({ <BINDING>: schema })\` into your middleware? See https://kuratchi.dev/docs/orm/auto-migrate for details.`;
  }
  return message;
}

function d1Executor(database: any): { execute: SqlExecutor; fullClient: FullDbClient } {
  const execute: SqlExecutor = async (sql, params) => {
    try {
      let stmt = database.prepare(sql);
      if (params?.length) stmt = stmt.bind(...params);
      const result = await stmt.all();
      return {
        success: result.success ?? true,
        data: result.results,
        results: result.results,
        error: explainSqlError(result.error),
        meta: result.meta
      };
    } catch (error: any) {
      return { success: false, error: explainSqlError(error?.message || String(error)) };
    }
  };

  const fullClient: FullDbClient = {
    first: async (sql, params, column) => {
      try {
        let stmt = database.prepare(sql);
        if (params?.length) stmt = stmt.bind(...params);
        const result = column ? await stmt.first(column) : await stmt.first();
        return { success: true, data: result, results: result ? [result] : [] };
      } catch (error: any) {
        return { success: false, error: explainSqlError(error?.message || String(error)) };
      }
    },
    batch: async (queries) => {
      try {
        const stmts = queries.map(q => {
          let stmt = database.prepare(q.query);
          if (q.params?.length) stmt = stmt.bind(...q.params);
          return stmt;
        });
        const results = await database.batch(stmts);
        return { success: true, results: results.map((r: any) => r.results || []) };
      } catch (error: any) {
        return { success: false, error: explainSqlError(error?.message || String(error)) };
      }
    },
    run: async (sql, params) => {
      try {
        let stmt = database.prepare(sql);
        if (params?.length) stmt = stmt.bind(...params);
        const result = await stmt.run();
        return { success: result.success ?? true, meta: result.meta, error: explainSqlError(result.error) };
      } catch (error: any) {
        return { success: false, error: explainSqlError(error?.message || String(error)) };
      }
    },
    raw: async (sql, params) => {
      try {
        let stmt = database.prepare(sql);
        if (params?.length) stmt = stmt.bind(...params);
        const result = await stmt.raw();
        return { success: true, data: result, results: result };
      } catch (error: any) {
        return { success: false, error: explainSqlError(error?.message || String(error)) };
      }
    }
  };

  return { execute, fullClient };
}

// Unified factory.

/**
 * Create an ORM client.
 *
 * - Pass a D1 binding directly for immediate use
 * - Pass a getter function for deferred binding (module-level singletons)
 * - Pass a config object for Durable Objects / custom executors
 *
 * @example D1 binding (inline)
 * ```ts
 * const db = kunii(env.DB);
 * await db.todos.many();
 * ```
 *
 * @example D1 getter (module-level â€” binding resolved at query time)
 * ```ts
 * const db = kunii(() => getEnv<Env>().DB);
 * await db.todos.orderBy({ created_at: 'desc' }).many();
 * ```
 *
 * @example Durable Object (inside DO class â€” direct SqlStorage)
 * ```ts
 * const db = kunii(this.sql);
 * await db.stats.where({ key: 'total_added' }).first();
 * ```
 */

/**
 * Run schema migrations. Two surfaces, one verb:
 *
 *   1. **Durable Object form** (synchronous):
 *      ```ts
 *      autoMigrate(ctx.storage, schema);
 *      this.db = kunii(ctx.storage.sql, schema);
 *      ```
 *      Runs the shared versioned migration engine synchronously for any
 *      newly-declared columns. Idempotent across DO restarts. Call this
 *      inside the DO constructor before any `this.db` access.
 *
 *      Accepts either `ctx.storage` (preferred — enables atomic batch via
 *      `transactionSync`) or `ctx.storage.sql` (the SqlStorage surface).
 *
 *   2. **D1 middleware form** (async, per-isolate):
 *      ```ts
 *      export default defineMiddleware({
 *        migrate: autoMigrate({ DB: adminSchema }),
 *      });
 *      ```
 *      Returns a middleware step that runs `runMigrations` against every
 *      binding in the map on the first request per worker isolate, then
 *      short-circuits via an in-isolate flag.
 *
 * Replaces the older `initDO` (which conflated init / migrate / build-orm).
 * The framework no longer scrapes config to wire migrations -
 * users opt in explicitly by calling `autoMigrate` in their DO file or
 * middleware. This makes it obvious where DDL runs and lets users disable
 * auto-migration without a config knob (e.g. CI-managed migrations).
 */
export function autoMigrate(
  storage: any,
  schema: KuniiSchema
): void;
export function autoMigrate(
  bindings: Record<string, KuniiSchema>
): { request: (ctx: any, next: () => Promise<Response>) => Promise<Response> };
export function autoMigrate(
  arg0: any,
  schema?: KuniiSchema
): void | { request: (ctx: any, next: () => Promise<Response>) => Promise<Response> } {
  // DO synchronous form: autoMigrate(storage, schema).
  if (schema !== undefined) {
    autoMigrateDO(arg0, schema);
    return;
  }

  // D1 middleware form: autoMigrate({ BINDING: schema, ... }).
  if (!arg0 || typeof arg0 !== 'object') {
    throw new Error('[kunii] autoMigrate: expected a binding map (e.g. { DB: schema }) or a (storage, schema) pair.');
  }
  // Guard against accidental SqlStorage being passed without a schema —
  // that shape would silently fall through and never migrate anything.
  if (typeof (arg0 as any).exec === 'function' || typeof (arg0 as any).sql?.exec === 'function') {
    throw new Error('[kunii] autoMigrate(storage) called without a schema. Pass `autoMigrate(ctx.storage, schema)` for the DO form.');
  }
  return autoMigrateMiddleware(arg0 as Record<string, KuniiSchema>);
}

function autoMigrateDO(storageOrSql: any, schema: KuniiSchema): void {
  const sql = storageOrSql?.sql ?? storageOrSql;
  const transactionSync = typeof storageOrSql?.transactionSync === 'function'
    ? storageOrSql.transactionSync.bind(storageOrSql)
    : undefined;
  runDurableObjectMigrations(storageOrSql, schema);

  // When transactionSync is available, attach it to the SqlStorage object
  // (a benign augmentation) so `kunii` picks it up for atomic batch.
  if (transactionSync && !sql.transactionSync) {
    try {
      Object.defineProperty(sql, 'transactionSync', {
        value: transactionSync,
        writable: false,
        configurable: false,
      });
    } catch {
      // Some SqlStorage implementations are frozen — fall back silently.
      (sql as any).transactionSync = transactionSync;
    }
  }
}

function autoMigrateMiddleware(
  bindings: Record<string, KuniiSchema>
): { request: (ctx: any, next: () => Promise<Response>) => Promise<Response> } {
  const migratedBindings = new Set<string>();
  return {
    async request(ctx: any, next: () => Promise<Response>) {
      if (migratedBindings.size < Object.keys(bindings).length) {
        // Both backends use the same versioned migration engine.
        const { runMigrations } = await import('./migrations/runner.js');
        const failures: string[] = [];
        for (const [bindingName, schema] of Object.entries(bindings)) {
          if (migratedBindings.has(bindingName)) continue;
          const binding = (ctx?.env as Record<string, any>)?.[bindingName];
          if (!binding) {
            console.warn(`[kunii] autoMigrate: env binding "${bindingName}" not found; skipping.`);
            continue;
          }
          if (typeof binding.prepare !== 'function') {
            console.warn(`[kunii] autoMigrate: env.${bindingName} is not a D1-compatible binding (no .prepare()); skipping.`);
            continue;
          }
          try {
            const execute: SqlExecutor = (sql, params) => {
              let stmt = binding.prepare(sql);
              if (params?.length) stmt = stmt.bind(...params);
              return stmt.all().then((r: any) => ({
                success: r.success ?? true,
                data: r.results,
                results: r.results,
              }));
              };
              const result = await runMigrations({ execute, schema, client: binding });
              migratedBindings.add(bindingName);
              if (result.applied) {
                console.log(`[kunii] ${bindingName}: migrated (${result.statementsRun} statements)`);
              }
              for (const w of result.warnings) {
                console.warn(`[kunii] ${bindingName}: ${w}`);
              }
            } catch (err: any) {
            const message = err?.message ?? String(err);
            console.error(`[kunii] ${bindingName} migration failed: ${message}`);
            failures.push(`${bindingName}: ${message}`);
            }
          }
        if (failures.length > 0) {
          throw new Error(
            `[kunii] autoMigrate failed for ${failures.length} binding(s): ${failures.join(' | ')}`
          );
        }
        }
      return next();
    },
  };
}

/**
 * Dev-only sanity check: throws if the live database schema differs from
 * the declared schema. Use during development to catch "I forgot to wire
 * `autoMigrate`" before it surfaces as a confusing `no such table` at
 * runtime.
 *
 * Runs once per worker isolate. Logs (does not throw) for missing bindings —
 * drift is the failure mode this guards against, not configuration mistakes.
 *
 * @example
 * ```ts
 * import { assertSchemaInSync } from '@kuratchi/kunii';
 *
 * export default defineMiddleware({
 *   schemaCheck: import.meta.env.DEV ? assertSchemaInSync({ DB: adminSchema }) : null,
 * });
 * ```
 */
export function assertSchemaInSync(
  bindings: Record<string, KuniiSchema>
): { request: (ctx: any, next: () => Promise<Response>) => Promise<Response> } {
  let checked = false;
  return {
    async request(ctx: any, next: () => Promise<Response>) {
      if (!checked) {
        checked = true;
        const { hasPendingMigrations } = await import('./migrations/runner.js');
        for (const [bindingName, schema] of Object.entries(bindings)) {
          const binding = (ctx?.env as Record<string, any>)?.[bindingName];
          if (!binding || typeof binding.prepare !== 'function') continue;
          const execute: SqlExecutor = (sql, params) => {
            let stmt = binding.prepare(sql);
            if (params?.length) stmt = stmt.bind(...params);
            return stmt.all().then((r: any) => ({ success: r.success ?? true, data: r.results, results: r.results }));
          };
          const pending = await hasPendingMigrations({ execute, schema });
          if (pending) {
            const normalized = ensureNormalizedSchema(schema);
            throw new Error(
              `[kunii] Schema drift on env.${bindingName} (schema "${normalized.name}"). ` +
              `The database has pending migrations. Wire \`autoMigrate({ ${bindingName}: ${normalized.name}Schema })\` ` +
              `into your middleware, or apply migrations out-of-band before booting.`
            );
          }
        }
      }
      return next();
    },
  };
}

function execSqlStorage(storage: any, sql: string, params: readonly unknown[] = []) {
  // D1 binds booleans as SQLite integers. Apply the same mapping for SqlStorage.
  const bindings = params.some(value => typeof value === 'boolean')
    ? params.map(value => typeof value === 'boolean' ? Number(value) : value)
    : params;
  return storage.exec(sql, ...bindings);
}

function sqlStorageExecutor(storage: any): { execute: SqlExecutor } {
  const execute: SqlExecutor = async (sql: string, params?: any[]) => {
    try {
      const cursor = execSqlStorage(storage, sql, params);
      // .exec() returns a Cursor â€” .toArray() gives us rows
      const rows = cursor?.toArray?.() ?? [];
      return { success: true, data: rows, results: rows };
    } catch (error: any) {
      return { success: false, error: explainSqlError(error?.message || String(error)) };
    }
  };
  return { execute };
}

/**
 * Detect whether an object is SqlStorage (DO) vs D1 binding.
 * SqlStorage has .exec() but no .prepare().
 * D1 has .prepare().
 */
function isSqlStorage(obj: any): boolean {
  return typeof obj?.exec === 'function' && typeof obj?.prepare !== 'function';
}

function resolveExecutor(binding: any): { execute: SqlExecutor; fullClient?: FullDbClient } {
  if (isSqlStorage(binding)) {
    return sqlStorageExecutor(binding);
  }
  return d1Executor(binding);
}

// ── Batch (atomic multi-write) ──────────────────────────────
//
// Inside a batch callback, write terminals stage SQL+params instead of
// executing. After the callback resolves, all staged statements commit
// atomically:
//
//   - D1: collect into a single `db.batch([...])` call → one HTTP RTT
//   - DO SqlStorage: replay synchronously inside `ctx.storage.transactionSync()`
//   - Plain executor (no native batch): run sequentially without atomicity
//
// Read terminals are NOT supported inside the callback — run them
// outside, before/after the batch.
type StagedWrite = {
  kind: 'insert' | 'upsert' | 'update' | 'delete';
  statement: SqlStatement;
  decode: ReturnType<QueryBuilder['returningDecoder']>;
  ifPreviousUpdateMatched: boolean;
};
type BatchStage = { writes: StagedWrite[]; error?: string };

/** Compile the writes in callback order without executing them. */
function makeBatchTransaction(
  stage: BatchStage,
  buildBuilder: (tableName: string) => QueryBuilder
): BatchTransaction {
  const readTerminals = new Set(['many', 'first', 'one', 'exists', 'count', 'distinct', 'sum', 'avg', 'min', 'max']);
  const wrapBuilder = (b: QueryBuilder) =>
    new Proxy(b, {
      get(target, prop: PropertyKey, receiver) {
        if (typeof prop === 'string' && readTerminals.has(prop)) {
          return () => {
            const error = `'${prop}' is not supported inside batch(). Run reads before or after the batch.`;
            stage.error ??= error;
            throw new Error(error);
          };
        }
        if (prop === 'insert' || prop === 'upsert' || prop === 'update' || prop === 'delete') {
          return async (values: unknown, options?: BatchInsertOptions) => {
            try {
              const conditional = prop === 'insert' && options?.ifPreviousUpdateMatched === true;
              const write = (prop === 'delete' ? { delete: true } : { [prop]: values }) as WritePreview;
              const statement = target.compileWriteStatement(write, conditional);
              if (!statement) return;
              if (conditional && stage.writes.at(-1)?.kind !== 'update') {
                throw new Error('A conditional insert must immediately follow an update in the same batch');
              }
              stage.writes.push({
                kind: prop, statement, decode: target.returningDecoder(), ifPreviousUpdateMatched: conditional,
              });
            } catch (error) {
              stage.error ??= error instanceof Error ? error.message : String(error);
            }
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

  return new Proxy({} as BatchTransaction, {
    get(_t, prop: PropertyKey) {
      if (typeof prop !== 'string') return undefined;
      return wrapBuilder(buildBuilder(prop));
    },
  });
}

/**
 * Commit a queue of staged statements atomically against the underlying
 * binding. Picks the best available transport per backend.
 */
async function commitBatch(
  queue: StagedWrite[],
  binding: any,
  execute: SqlExecutor
): Promise<BatchResult> {
  if (queue.length === 0) {
    return { success: true, results: [] };
  }

  // D1 path: native db.batch([...]) — single HTTP round-trip, atomic.
  if (typeof binding?.batch === 'function' && typeof binding?.prepare === 'function') {
    try {
      const stmts = queue.map(({ statement }) => {
        let stmt = binding.prepare(statement.sql);
        if (statement.params.length) stmt = stmt.bind(...statement.params);
        return stmt;
      });
      const raw = await binding.batch(stmts);
      const results: QueryResult<any>[] = (raw as any[]).map((r, index) => {
        const result = { success: r.success ?? true, data: r.results ?? [], results: r.results ?? [], meta: r.meta };
        return queue[index].decode?.(result) ?? result;
      });
      return { success: true, results };
    } catch (error: any) {
      return { success: false, results: [], error: String(error?.message ?? error) };
    }
  }

  const durableStorage = isSqlStorage(binding);
  const hasTransaction = durableStorage && typeof binding.transactionSync === 'function';
  if (!hasTransaction && queue.some(write => write.ifPreviousUpdateMatched)) {
    return { success: false, results: [], error: 'Conditional inserts require D1 batch() or Durable Object transactionSync()' };
  }

  if (durableStorage) {
    try {
      const results: QueryResult<any>[] = [];
      // SqlStorage exposes `transactionSync(callback)` for synchronous
      // atomic blocks. Fall back to plain sequential exec if unavailable.
      const runAll = () => {
        for (const { statement, decode } of queue) {
          const cursor = execSqlStorage(binding, statement.sql, statement.params);
          const rows = cursor?.toArray?.() ?? [];
          const result = { success: true, data: rows, results: rows };
          results.push(decode?.(result) ?? result);
        }
      };
      if (hasTransaction) {
        binding.transactionSync(runAll);
      } else {
        runAll();
      }
      return { success: true, results };
    } catch (error: any) {
      return { success: false, results: [], error: String(error?.message ?? error) };
    }
  }

  // Custom executor path: run sequentially. No atomicity guarantee, but
  // works for adapter configs and tests with a mock executor.
  const results: QueryResult<any>[] = [];
  for (const { statement, decode } of queue) {
    const r = await execute(statement.sql, statement.params);
    results.push(decode?.(r) ?? r);
    if (!r || r.success === false) {
      return {
        success: false,
        results,
        error: (r as any)?.error ?? 'batch statement failed',
      };
    }
  }
  return { success: true, results };
}

/**
 * Create an ORM client.
 *
 * @param binding - A D1 binding, a DO `SqlStorage`, a getter function that
 *                  resolves to a binding lazily, or an executor adapter config.
 * @param schema  - Optional schema. When supplied, the ORM:
 *                    - Filters insert payloads to only schema columns
 *                    - Auto-stringifies whole-object writes to JSON columns
 *                    - Compiles dotted keys against JSON columns to surgical
 *                      `->>` reads and `json_set(...)` writes
 *                    - Parses JSON columns back to objects on reads
 *
 * Without a schema the ORM still works for raw queries — but JSON columns
 * stay opaque (you'd handle stringify/parse yourself), and dotted keys are
 * treated as literal column names.
 */
export function kuniiORM<const S extends KuniiSchema>(binding: any, schema: S): SchemaQueryClient<S>;
export function kuniiORM(binding: any, schema?: KuniiSchema): OrmClient;
export function kuniiORM(
  binding: any | (() => any) | OrmAdapterConfig,
  schema?: KuniiSchema
): OrmClient {
  const normalizedSchema = schema ? ensureNormalizedSchema(schema) : undefined;

  /**
   * Build the per-binding base ORM (used for `db.tableName...` access
   * AND as the source of `QueryBuilder` instances inside `batch()`).
   * Returns the schema client when a schema was supplied so the user
   * sees JSON parsing + relation registry the same way for both paths.
   */
  const buildBaseClient = (
    execute: SqlExecutor,
    fullClient?: FullDbClient
  ): { tableProxy: Record<string, Table>; getBuilder: (name: string) => QueryBuilder } => {
    const batchRuntime = createRuntimeOrm(async () => {
      throw new Error('Batch queries must be staged before execution');
    }, normalizedSchema);
    const getBuilder = (name: string) => batchRuntime.table(name) as QueryBuilder;
    if (normalizedSchema) {
      const tableProxy = createSchemaClient(execute, normalizedSchema, {
        client: fullClient,
      });
      return { tableProxy, getBuilder };
    }
    const runtime = createRuntimeOrm(execute, undefined, fullClient);
    const tableProxy = new Proxy({} as Record<string, Table>, {
      get(_, prop: PropertyKey) {
        if (typeof prop !== 'string') return undefined;
        return runtime.table(prop);
      },
    });
    return { tableProxy, getBuilder };
  };

  /** Add batch execution and preview to the table proxy. */
  const wrapWithBatch = (
    base: ReturnType<typeof buildBaseClient>,
    bindingForCommit: any,
    execute: SqlExecutor
  ): OrmClient => {
    const stage = async (callback: BatchCallback): Promise<BatchStage> => {
      const staged: BatchStage = { writes: [] };
      const tx = makeBatchTransaction(staged, base.getBuilder);
      try {
        await callback(tx);
      } catch (error) {
        staged.error ??= `batch callback threw: ${error instanceof Error ? error.message : String(error)}`;
      }
      return staged;
    };
    const batch = async (callback: BatchCallback): Promise<BatchResult> => {
      const staged = await stage(callback);
      if (staged.error) return { success: false, results: [], error: staged.error };
      return commitBatch(staged.writes, bindingForCommit, execute);
    };
    const previewBatch = async (callback: BatchCallback): Promise<SqlStatement[]> => {
      const staged = await stage(callback);
      if (staged.error) throw new Error(staged.error);
      return staged.writes.map(write => write.statement);
    };

    return new Proxy({} as OrmClient, {
      get(_, prop: PropertyKey) {
        if (prop === 'batch') return batch;
        if (prop === 'previewBatch') return previewBatch;
        if (typeof prop !== 'string') return undefined;
        return base.tableProxy[prop];
      },
    }) as OrmClient;
  };

  // Getter function — resolve binding lazily, cache per binding reference.
  if (typeof binding === 'function') {
    let cachedBinding: any;
    let cachedClient: OrmClient | undefined;
    return new Proxy({} as OrmClient, {
      get(_, prop: PropertyKey) {
        const resolved = (binding as () => any)();
        if (resolved !== cachedBinding || !cachedClient) {
          cachedBinding = resolved;
          const { execute, fullClient } = resolveExecutor(resolved);
          const base = buildBaseClient(execute, fullClient);
          cachedClient = wrapWithBatch(base, resolved, execute);
        }
        return (cachedClient as any)[prop];
      },
    }) as OrmClient;
  }

  let execute: SqlExecutor;
  let fullClient: FullDbClient | undefined;
  let bindingForCommit: any = binding;

  // D1 binding (has .prepare()) or SqlStorage (has .exec()).
  if (typeof binding?.prepare === 'function' || isSqlStorage(binding)) {
    const resolved = resolveExecutor(binding);
    execute = resolved.execute;
    fullClient = resolved.fullClient;
  } else {
    // Adapter config (executor-only — for custom use cases).
    const config = binding as OrmAdapterConfig;
    if (config.adapter === 'executor') {
      execute = config.execute;
      fullClient = config.client;
      bindingForCommit = null; // no native batch path
    } else {
      throw new Error(`Unknown adapter: ${(config as any).adapter}`);
    }
  }

  const base = buildBaseClient(execute, fullClient);
  return wrapWithBatch(base, bindingForCommit, execute);
}

export const kunii = kuniiORM;

/** @deprecated Use `kunii` or `kuniiORM` instead. */
export const kuratchiORM = kuniiORM;


