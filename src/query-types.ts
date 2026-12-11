import type { KuniiColumnDefinition, KuniiSchema, KuniiSchemaDefinition, Reference } from './schema.js';
import type { BatchInsertOptions, BatchResult, IncludeConfig, OrmClient, QueryResult, SelectPreview, SqlStatement, Table, Where, WhereValue } from './types.js';

type Names<T> = Extract<keyof T, string>;
type Flatten<T> = { [K in keyof T]: T[K] };
type QueryTables = Record<string, {
  row: object;
  json: string;
  boolean: string;
  references: Record<string, Reference>;
  required?: string;
  nonNull?: string;
  conflicts?: string | readonly string[];
}>;
type TableName<T extends QueryTables> = Names<T>;
type Row<T extends QueryTables, N extends TableName<T>> = T[N]['row'];
type WriteRow<T extends QueryTables, N extends TableName<T>> = {
  [K in keyof Row<T, N>]: K extends T[N]['json']
    ? unknown extends Row<T, N>[K] ? K extends T[N]['nonNull'] ? Exclude<JsonValue, null> : JsonValue : Row<T, N>[K]
    : Row<T, N>[K] | (K extends T[N]['boolean'] ? boolean : never);
};
type ColumnName<T extends QueryTables, N extends TableName<T>> = Names<Row<T, N>>;
type JsonPath<T extends QueryTables, N extends TableName<T>> = `${T[N]['json']}.${string}` | `${T[N]['json']}[${number}]${string}`;
type Field<T extends QueryTables, N extends TableName<T>> = ColumnName<T, N> | JsonPath<T, N>;

type StorageValue<Type extends KuniiColumnDefinition['type']> = Type extends 'json' ? unknown
  : Type extends 'blob' ? ArrayBuffer | number[] : Type extends 'text' ? string : number;

type ColumnValue<C extends KuniiColumnDefinition> = C extends { type: 'text'; enum: readonly string[] }
  ? C['enum'][number] : StorageValue<C['type']>;

type DefinitionRow<C extends Record<string, KuniiColumnDefinition>> = {
  -readonly [K in keyof C]: ColumnValue<C[K]> |
    (C[K] extends { notNull: true } | { type: 'integer'; primaryKey: true } ? never : null);
};

type ColumnsWith<C, Option> = Names<{ [K in keyof C as C[K] extends Option ? K : never]: C[K] }>;

type RequiredColumns<C> = Names<{
  [K in keyof C as C[K] extends { notNull: true }
    ? C[K] extends { type: 'integer'; primaryKey: true } ? never
      : C[K] extends { default: infer D } ? undefined extends D ? K : never : K
    : never]: C[K];
}>;

type UniqueIndexes<V> = V extends { indexes: infer Indexes }
  ? Indexes[keyof Indexes] extends infer I ? I extends { unique: true; columns: infer C extends readonly string[] } ? C : never : never
  : never;

type DefinitionTables<S extends KuniiSchemaDefinition> = {
  [N in keyof S['tables']]: {
    row: DefinitionRow<S['tables'][N]['columns']>;
    json: ColumnsWith<S['tables'][N]['columns'], { type: 'json' }>;
    boolean: ColumnsWith<S['tables'][N]['columns'], { mode: 'boolean' }>;
    required: RequiredColumns<S['tables'][N]['columns']>;
    nonNull: ColumnsWith<S['tables'][N]['columns'], { notNull: true }>;
    conflicts: ColumnsWith<S['tables'][N]['columns'], { primaryKey: true } | { unique: true }> | UniqueIndexes<S['tables'][N]>;
    references: {
      [K in keyof S['tables'][N]['columns'] as S['tables'][N]['columns'][K] extends { references: Reference } ? K : never]:
        S['tables'][N]['columns'][K] extends { references: infer Ref extends Reference } ? Ref : never;
    };
  };
};

type DefinitionVirtualTables<S extends KuniiSchemaDefinition> = S extends {
  virtualTables: infer V extends NonNullable<KuniiSchemaDefinition['virtualTables']>;
} ? {
  [N in Exclude<keyof V, keyof S['tables']>]: {
    row: Record<V[N]['columns'][number], unknown>;
    json: never;
    boolean: never;
    references: {};
    required: never;
    nonNull: never;
    conflicts: never;
  };
} : {};

/** Uses literal schema metadata when available and supports runtime-built schemas. */
export type SchemaQueryClient<S extends KuniiSchema> = S extends KuniiSchemaDefinition
  ? string extends keyof S['tables'] ? OrmClient : TypedQueryClient<DefinitionTables<S> & DefinitionVirtualTables<S>>
  : OrmClient;

/** Table names and row metadata shared by authored schemas and code generation. */
export type TypedQueryClient<T extends QueryTables> = {
  [N in Exclude<TableName<T>, 'batch' | 'previewBatch'>]: TypedTable<T, N>;
} & {
  batch(callback: TypedBatchCallback<T>): Promise<BatchResult>;
  previewBatch(callback: TypedBatchCallback<T>): Promise<SqlStatement[]>;
};

type References<T extends QueryTables, N extends TableName<T>> = T[N]['references'];
type ForeignKeysTo<T extends QueryTables, From extends TableName<T>, To extends TableName<T>> = {
  [K in Names<References<T, From>>]: References<T, From>[K]['table'] extends To ? K : never;
}[Names<References<T, From>>];

type ChildNames<T extends QueryTables, N extends TableName<T>> = {
  [Other in TableName<T>]: ForeignKeysTo<T, Other, N> extends never ? never : Other;
}[TableName<T>];

type RelationNames<T extends QueryTables, N extends TableName<T>> = ChildNames<T, N> |
  Extract<References<T, N>[Names<References<T, N>>]['table'], TableName<T>>;

type Comparisons<V> = {
  eq?: V; ne?: V; gt?: V; gte?: V; lt?: V; lte?: V;
  between?: readonly [V, V]; notBetween?: readonly [V, V];
};

type FieldFilter<V> = V | readonly V[] | (Comparisons<V> & {
  in?: readonly V[];
  notIn?: readonly V[];
  isNull?: boolean;
} & (Extract<V, string> extends never ? {} : { contains?: string; like?: string; notLike?: string }));

type FilterValue<T extends QueryTables, N extends TableName<T>, K extends ColumnName<T, N>> =
  K extends T[N]['json'] ? WhereValue : FieldFilter<Row<T, N>[K] | (K extends T[N]['boolean'] ? boolean : never)>;

type TypedWhere<T extends QueryTables, N extends TableName<T>> = {
  [K in Exclude<ColumnName<T, N>, ChildNames<T, N>>]?: FilterValue<T, N, K>;
} & { [K in JsonPath<T, N>]?: WhereValue } & {
  [Other in ChildNames<T, N>]?: number | Comparisons<number> | { any: TypedWhere<T, Other> } | { none: TypedWhere<T, Other> };
};

type CheckedWhere<Input, Allowed> = string extends keyof Input ? Where : {
  [K in keyof Input]: K extends keyof Allowed ? [Input[K]] extends [Allowed[K]] ? Input[K] : never : never;
};

type Direction = 'asc' | 'desc';
type SortItem<F extends string> = F | `${F} ${Direction | Uppercase<Direction>}` | { [K in F]?: Direction };
type Sort<F extends string> = SortItem<F> | readonly SortItem<F>[];
type CheckedSort<O, F extends string> = O extends readonly unknown[] ? { [K in keyof O]: CheckedSort<O[K], F> }
  : O extends object ? { [K in keyof O]: K extends F ? O[K] extends Direction ? O[K] : never : never }
  : O extends SortItem<F> | undefined ? O : never;

type Aggregate<F> = { count: F | '*' } | { countDistinct: F } | { sum: F } | { avg: F } | { min: F } | { max: F };
type Selection<T extends QueryTables, N extends TableName<T>> =
  readonly (Field<T, N> | '*')[] | Record<string, true | Field<T, N> | Aggregate<Field<T, N>>>;

type CheckSelection<T extends QueryTables, N extends TableName<T>, S> = S extends readonly string[] ? S : {
  [K in keyof S]: S[K] extends true ? K extends Field<T, N> ? true : never : S[K];
};

type ValueAt<R, K> = K extends keyof R ? R[K] : unknown;
type SelectedFields<R, S> = { [K in Exclude<S, '*'> & string]: ValueAt<R, K> };
type Project<R, S, Json extends string = never> = S extends readonly string[]
  ? S extends readonly [] ? R
    : number extends S['length'] ? Partial<R & SelectedFields<R, S[number]>>
    : '*' extends S[number] ? Flatten<R & SelectedFields<R, S[number]>> : SelectedFields<R, S[number]>
  : keyof S extends never ? R : {
    -readonly [K in keyof S]: S[K] extends true ? ValueAt<R, K> : S[K] extends string
      ? S[K] extends Exclude<Json, K> ? unknown : ValueAt<R, S[K]>
      : S[K] extends { count: unknown } | { countDistinct: unknown } ? number
      : S[K] extends { min: infer F } | { max: infer F } ? ValueAt<R, F> | null : number | null;
  };

type IncludeInput = Record<string, boolean | object>;
type Target<T extends QueryTables, N extends TableName<T>, K, V> = Extract<
  V extends { table: infer Other } ? Other : K,
  V extends { localKey: string; foreignKey: string } ? TableName<T> : TableName<T> & RelationNames<T, N>
>;

type TypedIncludeConfig<T extends QueryTables, N extends TableName<T>, Other extends TableName<T>> =
  Omit<IncludeConfig, 'table' | 'localKey' | 'foreignKey' | 'where' | 'orderBy' | 'select' | 'include'> & {
    table?: Other;
    localKey?: ColumnName<T, N>;
    foreignKey?: ColumnName<T, Other>;
    where?: TypedWhere<T, Other>;
    orderBy?: Sort<Field<T, Other>>;
    select?: readonly (Field<T, Other> | '*')[];
  };

type CheckedInclude<T extends QueryTables, N extends TableName<T>, Other extends TableName<T>, V,
  Allowed = TypedIncludeConfig<T, N, Other>> = {
  [K in keyof V]: K extends 'include'
    ? V[K] extends IncludeInput ? CheckedIncludes<T, Other, V[K]> : never
    : K extends 'where' ? CheckedWhere<V[K], TypedWhere<T, Other>>
    : K extends 'orderBy' ? CheckedSort<V[K], Field<T, Other>>
    : K extends keyof Allowed ? [V[K]] extends [Allowed[K]] ? V[K] : never : never;
};

type CheckedIncludes<T extends QueryTables, N extends TableName<T>, I extends IncludeInput> = {
  [K in keyof I]: Target<T, N, K, I[K]> extends infer Other extends TableName<T>
    ? [Other] extends [never] ? never : I[K] extends boolean ? I[K] : CheckedInclude<T, N, Other, I[K]>
    : never;
};

type Links<T extends QueryTables, N extends TableName<T>, Other extends TableName<T>> = {
  [K in ForeignKeysTo<T, N, Other>]: { localKey: K; foreignKey: References<T, N>[K]['column']; single: true };
}[ForeignKeysTo<T, N, Other>] | {
  [K in ForeignKeysTo<T, Other, N>]: { localKey: References<T, Other>[K]['column']; foreignKey: K; single: false };
}[ForeignKeysTo<T, Other, N>];

type MatchingCardinality<Link, V> = Link extends { localKey: string; foreignKey: string; single: boolean }
  ? Link extends Pick<V, Extract<keyof V, 'localKey' | 'foreignKey'>> ? Link['single'] : never : never;

type WithRelations<R, I> = Flatten<Omit<R, keyof I> & I>;
type RelatedRow<T extends QueryTables, Other extends TableName<T>> = {
  [K in keyof Row<T, Other>]: K extends T[Other]['json'] ? unknown : Row<T, Other>[K];
};

type IncludedRow<T extends QueryTables, Other extends TableName<T>, V> = WithRelations<
  V extends { select: infer S } ? Project<RelatedRow<T, Other>, S> : RelatedRow<T, Other>,
  (V extends { include: infer Nested extends IncludeInput } ? Included<T, Other, Nested> : {})
>;

type IncludeCardinality<Link, V> = V extends { single: infer Single extends boolean } ? Single :
  [MatchingCardinality<Link, V>] extends [never] ? false : MatchingCardinality<Link, V>;

type IncludedValue<T extends QueryTables, N extends TableName<T>, Other extends TableName<T>, V> =
  IncludeCardinality<Links<T, N, Other>, V> extends infer Single
    ? Single extends true ? IncludedRow<T, Other, V> | undefined : IncludedRow<T, Other, V>[]
    : never;

type IncludeAlias<K, V> = V extends { as: infer Alias extends string } ? Alias : K;
type Included<T extends QueryTables, N extends TableName<T>, I extends IncludeInput> = {
  -readonly [K in keyof I as false extends I[K] ? never : IncludeAlias<K, I[K]>]:
    IncludedValue<T, N, Target<T, N, K, I[K]>, I[K]>;
} & {
  -readonly [K in keyof I as boolean extends I[K] ? K : never]?:
    IncludedValue<T, N, Target<T, N, K, I[K]>, I[K]>;
};

type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue | undefined };
type RequiredWriteKeys<T extends QueryTables, N extends TableName<T>> = Extract<T[N]['required'], keyof WriteRow<T, N>>;
type InsertRow<T extends QueryTables, N extends TableName<T>> = Flatten<
  Pick<WriteRow<T, N>, RequiredWriteKeys<T, N>> & Partial<Omit<WriteRow<T, N>, RequiredWriteKeys<T, N>>>
>;
type InsertInput<T extends QueryTables, N extends TableName<T>> = InsertRow<T, N> | readonly InsertRow<T, N>[];
type UpdateInput<T extends QueryTables, N extends TableName<T>> = Partial<WriteRow<T, N>> & { [K in JsonPath<T, N>]?: JsonValue };

type ExactFields<Input, Allowed> = { [K in keyof Input]: K extends keyof Allowed ? Input[K] : never };
type CheckInsert<Input, Allowed> = Input extends readonly object[]
  ? { [K in keyof Input]: ExactFields<Input[K], Allowed> } : ExactFields<Input, Allowed>;

type AsTuple<T> = T extends string ? readonly [T] : T extends readonly string[] ? T : never;
type MatchesConflict<Input, Declared> = Declared extends string | readonly string[]
  ? AsTuple<Input>['length'] extends AsTuple<Declared>['length']
    ? [AsTuple<Input>[number]] extends [AsTuple<Declared>[number]]
      ? [AsTuple<Declared>[number]] extends [AsTuple<Input>[number]] ? Input : never
      : never
    : never
  : never;

type Conflict<T extends QueryTables, N extends TableName<T>, Input> = T[N] extends { conflicts: infer C }
  ? MatchesConflict<Input, C>
  : Input extends ColumnName<T, N> | readonly ColumnName<T, N>[] ? Input : never;

type UpsertInput<T extends QueryTables, N extends TableName<T>> = {
  values: InsertInput<T, N>;
  onConflict: ColumnName<T, N> | readonly ColumnName<T, N>[];
  update: 'all' | 'ignore' | UpdateInput<T, N>;
};
type CheckUpsert<T extends QueryTables, N extends TableName<T>, U extends UpsertInput<T, N>> = {
  values: CheckInsert<U['values'], InsertRow<T, N>>;
  onConflict: Conflict<T, N, U['onConflict']>;
  update: U['update'] extends object ? ExactFields<U['update'], UpdateInput<T, N>> : U['update'];
} & ExactFields<U, UpsertInput<T, N>>;

type TypedWritePreview<T extends QueryTables, N extends TableName<T>> =
  | { insert: InsertInput<T, N> }
  | { upsert: UpsertInput<T, N> }
  | { update: UpdateInput<T, N> }
  | { delete: true };

type CheckWritePreview<T extends QueryTables, N extends TableName<T>, P extends TypedWritePreview<T, N>> =
  P extends { insert: infer I } ? { insert: CheckInsert<I, InsertRow<T, N>> } & ExactFields<P, { insert: unknown }>
  : P extends { upsert: infer U extends UpsertInput<T, N> } ? { upsert: CheckUpsert<T, N, U> } & ExactFields<P, { upsert: unknown }>
  : P extends { update: infer U } ? { update: ExactFields<U, UpdateInput<T, N>> } & ExactFields<P, { update: unknown }>
  : ExactFields<P, { delete: true }>;

interface TypedWrites<T extends QueryTables, N extends TableName<T>, Result> {
  insert<const V extends InsertInput<T, N>>(values: V & NoInfer<CheckInsert<V, InsertRow<T, N>>>): Result;
  update<const V extends UpdateInput<T, N>>(values: V & NoInfer<ExactFields<V, UpdateInput<T, N>>>): Result;
  upsert<const U extends UpsertInput<T, N>>(options: U & NoInfer<CheckUpsert<T, N, U>>): Result;
  delete(): Result;
}

interface TypedPredicates<T extends QueryTables, N extends TableName<T>, SortFields extends string> {
  where<const F extends object>(filter: F & NoInfer<CheckedWhere<F, TypedWhere<T, N>>>): this;
  whereAny<const F extends readonly object[]>(conditions: F & NoInfer<{
    [K in keyof F]: CheckedWhere<F[K], TypedWhere<T, N>>;
  }>): this;
  orderBy<const O extends Sort<SortFields>>(order: O & NoInfer<CheckedSort<O, SortFields>>): this;
  limit(count: number): this;
  offset(count: number): this;
  groupBy(columns: string | string[]): this;
  having(filter: Where): this;
  sql(condition: Parameters<Table['sql']>[0]): this;
}

type ReturningFields<T extends QueryTables, N extends TableName<T>> = readonly (Field<T, N> | '*')[];
type TypedBatchCallback<T extends QueryTables> = (tx: { [N in TableName<T>]: TypedBatchTable<T, N> }) => Promise<void> | void;

interface TypedBatchTable<T extends QueryTables, N extends TableName<T>>
  extends TypedPredicates<T, N, Field<T, N>>, TypedWrites<T, N, Promise<void>> {
  insert<const V extends InsertInput<T, N>>(
    values: V & NoInfer<CheckInsert<V, InsertRow<T, N>>>,
    options?: BatchInsertOptions,
  ): Promise<void>;
  select<const S extends Selection<T, N>>(columns: S & CheckSelection<T, N, S>): this;
  returning(columns?: ReturningFields<T, N>): this;
}

/** Fluent query state with independent base columns, projection, and includes. */
export interface TypedTable<T extends QueryTables, N extends TableName<T>, Selected = Row<T, N>, Relations = {}, Returned = unknown>
  extends Omit<Table<WriteRow<T, N>>, 'where' | 'whereAny' | 'orderBy' | 'limit' | 'offset' | 'include' | 'select' |
    'groupBy' | 'having' | 'sql' | 'returning' | 'many' | 'first' | 'one' | 'insert' | 'update' | 'upsert' | 'delete' | 'toSQL'>,
    TypedPredicates<T, N, Field<T, N> | Names<Selected>>, TypedWrites<T, N, Promise<QueryResult<Returned>>> {
  include<const I extends IncludeInput>(spec: I & NoInfer<CheckedIncludes<T, N, I>>): TypedTable<T, N, Selected, Included<T, N, I>, Returned>;
  select<const S extends Selection<T, N>>(columns: S & CheckSelection<T, N, S>): TypedTable<T, N, Project<Row<T, N>, S, T[N]['json']>, Relations, Returned>;
  returning(columns?: undefined): TypedTable<T, N, Selected, Relations, Row<T, N>[]>;
  returning<const S extends ReturningFields<T, N>>(columns: S): TypedTable<T, N, Selected, Relations, Project<Row<T, N>, S>[]>;
  toSQL(): SelectPreview;
  toSQL<const P extends TypedWritePreview<T, N>>(write: P & NoInfer<CheckWritePreview<T, N, P>>): SqlStatement | undefined;
  many(): Promise<QueryResult<WithRelations<Selected, Relations>[]>>;
  first(): Promise<QueryResult<WithRelations<Selected, Relations> | undefined>>;
  one(): Promise<QueryResult<WithRelations<Selected, Relations>>>;
}
