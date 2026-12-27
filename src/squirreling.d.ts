import type { AsyncDataSource, collect, executeSql } from 'squirreling';
import type { Translated } from './index.js';

/**
 * Runs a query translated with `dialect: 'squirreling'` and returns the rows, to pass to `toSparqlJson`.
 * Throws `Unsupported` where the engine cannot reach an outer variable used deep inside an EXISTS
 */
export function run(
  /** The squirreling module */
  engine: { collect: typeof collect; executeSql: typeof executeSql },
  translated: Translated,
  /** Squirreling data sources, or arrays of rows, by `rr:tableName` */
  tables: Record<string, AsyncDataSource | Record<string, unknown>[]>,
  options?: { signal?: AbortSignal },
): Promise<Record<string, unknown>[]>;

/** A Squirreling data source over rows that are read once the engine asks for them */
export function rowSource(
  columns: string[],
  rows: () => Record<string, unknown>[] | Promise<Record<string, unknown>[]>,
): AsyncDataSource;
