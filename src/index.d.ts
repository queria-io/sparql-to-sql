/** A query that uses a feature this library or the engine does not have */
export class Unsupported extends Error {}
/** A mapping that does not conform to R2RML */
export class MappingError extends Error {}

/** A compiled mapping. Pass it to `translate` as it is */
export type Mapping = { readonly __mapping: unique symbol };

export type Column = {
  name: string;
  /** DuckDB type, such as `VARCHAR` or `DECIMAL(18,3)` */
  type: string;
};

export type MappingOptions = {
  /** The columns of a table or `rr:sqlQuery`, to check column references and choose the datatype of literals */
  columns?: (table: string) => Column[] | undefined;
  /** Columns that identify a row and are never NULL (a primary key), or null */
  keys?: (table: string) => string[] | null | undefined;
  /** Base IRI for relative IRIs made by templates and columns */
  baseIRI?: string;
  /** How a column reference matches a column name. Default: `'insensitive'`, as DuckDB */
  identifiers?: 'insensitive' | 'lower' | 'upper';
};

/** Reads an R2RML mapping (Turtle). Throws `MappingError` for a mapping that does not conform to R2RML */
export function compileMapping(turtle: string, options?: MappingOptions): Mapping;
/** The tables and queries that a mapping reads */
export function mappingTables(turtle: string): string[];
/** The prefixes that a mapping declares, for the `prefixes` option of `translate` */
export function mappingPrefixes(turtle: string): Record<string, string>;
/** Adds RDFS entailment from an ontology (Turtle) by rewriting the mapping */
export function saturate(mapping: Mapping, ontologyTurtle: string): Mapping;

export type TranslateOptions = {
  prefixes?: Record<string, string>;
  baseIRI?: string;
  /** A query that needs more SQL than this throws `Unsupported`. Default: 2,000,000 characters */
  maxSqlLength?: number;
  /** Default: `'duckdb'` */
  dialect?: 'duckdb' | 'squirreling';
};

export type Translated = {
  sql: string;
  form: 'SELECT' | 'ASK' | 'CONSTRUCT';
  /** The variables of the answer. Empty for ASK */
  vars: string[];
  /** The column of each variable in `vars`. Only for SELECT */
  columns?: string[];
  /** The functions that the SQL calls. Only for `dialect: 'squirreling'` */
  functions?: Record<string, {
    apply: (...args: unknown[]) => string | number | boolean | null;
    arguments: { min: number };
  }>;
  /** The property paths to compute before the SQL. Only for `dialect: 'squirreling'` */
  closures?: Record<string, unknown>;
};

/** Translates a SPARQL query to SQL. Throws `Unsupported` for a feature that it does not translate */
export function translate(sparql: string, mapping: Mapping, options?: TranslateOptions): Translated;

export type SparqlTerm = {
  type: 'uri' | 'bnode' | 'literal';
  value: string;
  'xml:lang'?: string;
  datatype?: string;
};

/** SPARQL 1.1 Query Results JSON Format */
export type SparqlJson = {
  head: { vars?: string[] };
  boolean?: boolean;
  results?: { bindings: Record<string, SparqlTerm>[] };
};

/** The rows of a translated SELECT or ASK query as SPARQL 1.1 Query Results JSON */
export function toSparqlJson(
  translated: Pick<Translated, 'vars' | 'columns' | 'form'>,
  rows: Record<string, unknown>[],
): SparqlJson;
