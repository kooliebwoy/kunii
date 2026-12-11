import type { KuniiSchema } from '../schema.js';
import { previewMigrationsSync, runMigrationsSync, type MigrateOptions, type MigrateResult, type MigrationPreview } from './runner.js';

/** Adapt synchronous DO SQLite operations to the shared migration engine. */
function durableObjectOptions(storage: any, schema: KuniiSchema): MigrateOptions {
  const sql = storage?.sql ?? storage;
  if (typeof sql?.exec !== 'function') throw new Error('Expected Durable Object storage or SqlStorage');
  const transaction = typeof storage?.transactionSync === 'function'
    ? storage.transactionSync.bind(storage)
    : typeof sql.transactionSync === 'function' ? sql.transactionSync.bind(sql) : undefined;
  const execute = (statement: string, params: any[] = []) => {
    const data = sql.exec(statement, ...params).toArray();
    return { success: true, data };
  };
  const prepare = (statement: string) => ({
    statement,
    params: [] as any[],
    bind(...params: any[]) { return { statement, params }; },
  });
  const client = transaction ? {
    prepare,
    batch: (statements: { statement: string; params: any[] }[]) =>
      transaction(() => statements.map(statement => execute(statement.statement, statement.params))),
  } : undefined;
  return { execute, client, schema };
}

export function runDurableObjectMigrations(storage: any, schema: KuniiSchema): MigrateResult {
  return runMigrationsSync(durableObjectOptions(storage, schema));
}

/** Pass DurableObjectStorage to inspect the plan with transactionSync capabilities. */
export function previewDurableObjectMigrations(storage: any, schema: KuniiSchema): MigrationPreview {
  return previewMigrationsSync(durableObjectOptions(storage, schema));
}
