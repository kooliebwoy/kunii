import type { Column, Table } from '../schema.js';
import { renderColumnDef, renderCreateTableSql } from './generator.js';

/** SQL tokens preserve string contents while ignoring layout and identifier quoting. */
export function sqlTokens(sql: string): string[] {
  const tokens = sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[A-Za-z_][A-Za-z_0-9]*|\d+(?:\.\d+)?|[^\s]/g) ?? [];
  return tokens.map(token => {
    if (token.startsWith("'")) return token;
    if (token.startsWith('"')) return token.slice(1, -1).replace(/""/g, '"').toUpperCase();
    if (token.startsWith('`')) return token.slice(1, -1).replace(/``/g, '`').toUpperCase();
    if (token.startsWith('[')) return token.slice(1, -1).toUpperCase();
    return token.toUpperCase();
  });
}

/** Split a CREATE TABLE body into complete column and table constraint clauses. */
export function tableClauses(sql: string): string[][] {
  return tableBody(sqlTokens(sql)).clauses;
}

function tableBody(tokens: string[]): { clauses: string[][]; options: string[] } {
  const clauses: string[][] = [];
  const start = tokens.indexOf('(');
  if (start < 0) return { clauses, options: tokens };
  let clause: string[] = [];
  let depth = 0;
  for (let i = start + 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === ')' && depth === 0) {
      clauses.push(clause);
      const options = tokens.slice(i + 1);
      if (options.at(-1) === ';') options.pop();
      return { clauses, options };
    }
    if (token === ',' && depth === 0) {
      clauses.push(clause);
      clause = [];
    } else {
      clause.push(token);
      if (token === '(') depth++;
      if (token === ')') depth--;
    }
  }
  return { clauses: [], options: tokens };
}

export function sameSql(a: string[], b: string[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function matchesColumnDefinition(actual: string[], column: Column): boolean {
  if (sameSql(actual, sqlTokens(renderColumnDef(column)))) return true;
  if (!column.notNull || column.default?.kind !== 'value' || column.default.value === null ||
    column.primaryKey || column.unique || column.references || column.enum?.length) return false;
  // Older Kunii ADD COLUMN rendered this exact literal DEFAULT before NOT NULL.
  return sameSql(actual, sqlTokens(renderColumnDef({ ...column, notNull: false }) + ' NOT NULL'));
}

export function matchesTableDefinition(sql: string, table: Table): boolean {
  const actual = tableBody(sqlTokens(sql));
  const expected = tableBody(sqlTokens(renderCreateTableSql(table)));
  return sameSql(actual.options, expected.options) && actual.clauses.length === expected.clauses.length &&
    actual.clauses.every((clause, i) => i < table.columns.length
      ? matchesColumnDefinition(clause, table.columns[i])
      : sameSql(clause, expected.clauses[i]));
}
