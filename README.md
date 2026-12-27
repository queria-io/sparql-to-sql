# sparql-to-sql

Translate SPARQL queries into SQL over tables described by an [R2RML](https://www.w3.org/TR/r2rml/) mapping. The RDF is never materialized: the query runs on the tables as they are.

- Pure JavaScript (ES modules, with TypeScript types). Runs in Node.js 22.12 or later, browsers and Cloudflare Workers.
- The SQL targets [DuckDB](https://duckdb.org/), so it works on Parquet files, local or over HTTP, including DuckDB-WASM in the browser.
- Checked against the W3C test suites for R2RML, SPARQL 1.0 and SPARQL 1.1, and against [Oxigraph](https://github.com/oxigraph/oxigraph) on random queries.

## Usage

```bash
npm install sparql-to-sql @duckdb/node-api
```

A mapping says how the rows of a table become RDF. This one gives each row of `company` an IRI, a class and a name:

```js
import { DuckDBInstance } from '@duckdb/node-api';
import { compileMapping, toSparqlJson, translate } from 'sparql-to-sql';

const db = await (await DuckDBInstance.create()).connect();
await db.run("CREATE TABLE company AS SELECT * FROM (VALUES (1, 'Acme'), (2, 'Globex')) AS t(id, name)");

const mapping = compileMapping(
  `
  @prefix rr: <http://www.w3.org/ns/r2rml#> .
  @prefix schema: <https://schema.org/> .

  <#Company>
    rr:logicalTable [ rr:tableName "company" ];
    rr:subjectMap [ rr:template "https://example.com/company/{id}"; rr:class schema:Organization ];
    rr:predicateObjectMap [ rr:predicate schema:name; rr:objectMap [ rr:column "name" ] ].
  `,
  {
    columns: () => [{ name: 'id', type: 'INTEGER' }, { name: 'name', type: 'VARCHAR' }],
    keys: () => ['id'],
  },
);

const query = translate(
  `
  PREFIX schema: <https://schema.org/>
  SELECT ?company ?name WHERE {
    ?company a schema:Organization ; schema:name ?name .
    FILTER (STRSTARTS(?name, "A"))
  }
  `,
  mapping,
);

const rows = (await db.runAndReadAll(query.sql)).getRowObjectsJson();
console.log(JSON.stringify(toSparqlJson(query, rows), null, 2));
```

Output:

```json
{
  "head": {
    "vars": [
      "company",
      "name"
    ]
  },
  "results": {
    "bindings": [
      {
        "company": {
          "type": "uri",
          "value": "https://example.com/company/1"
        },
        "name": {
          "type": "literal",
          "value": "Acme"
        }
      }
    ]
  }
}
```

To query a Parquet file, use it as the table: `rr:sqlQuery "SELECT * FROM 'https://example.com/company.parquet'"`.

### `compileMapping(turtle, options)`

Reads an R2RML mapping (Turtle) and checks it. Throws `MappingError` for a mapping that does not conform to R2RML.

| Option | Description |
| --- | --- |
| `columns(table)` | The columns of a table or `rr:sqlQuery`, as `[{ name, type }]`. Used to check column references and to choose the datatype of literals. |
| `keys(table)` | Columns that identify a row and are never NULL (a primary key). Optional. With keys, the SQL skips `DISTINCT` where rows are already distinct and reads a row once for patterns that share its subject. |
| `baseIRI` | Base IRI for relative IRIs made by templates and columns. |
| `identifiers` | How a column reference matches a column name: `'insensitive'` (default, as DuckDB), `'lower'` or `'upper'` (SQL standard folding of unquoted names). |

`mappingTables(turtle)` lists the tables and queries a mapping reads, so that `columns` can be built with `DESCRIBE`.

`saturate(mapping, ontologyTurtle)` adds RDFS entailment (`rdfs:subClassOf`, `rdfs:subPropertyOf`, `rdfs:domain`, `rdfs:range`) by rewriting the mapping.

### `translate(sparql, mapping, options)`

Returns `{ sql, vars, columns, form }`. `form` is `'SELECT'`, `'ASK'` or `'CONSTRUCT'`. For SELECT, the variable `vars[i]` comes back as two columns: `columns[i]` (the lexical form) and the same name with `__t` (`I` for an IRI, `B` for a blank node, `@lang` for a language-tagged string, otherwise the datatype IRI). Throws `Unsupported` for a feature it does not translate. The column name is the variable name, except where names would clash (`?a` and `?A`).

CONSTRUCT returns a row for each triple, with the columns `s`, `p` and `o` in the same form. ASK returns one row with the boolean column `ask`.

| Option | Description |
| --- | --- |
| `prefixes` | Prefixes that a query can use without declaring them, as `{ schema: 'https://schema.org/' }`. `mappingPrefixes(turtle)` gives those of a mapping. |
| `baseIRI` | Base IRI for the relative IRIs of the query. |
| `maxSqlLength` | A query that needs more SQL than this throws `Unsupported`. Default: 2,000,000 characters. |
| `dialect` | `'duckdb'` (default) or `'squirreling'` (see [Without DuckDB](#without-duckdb)). |

### `toSparqlJson(query, rows)`

Turns the rows of a SELECT or ASK query into [SPARQL 1.1 Query Results JSON](https://www.w3.org/TR/sparql11-results-json/). `rows` are objects by column name.

## Without DuckDB

`dialect: 'squirreling'` writes SQL for [Squirreling](https://github.com/hyparam/squirreling), an SQL engine in plain JavaScript that runs in Cloudflare Workers. Translate and run in the same process: expressions are JavaScript functions that go to the engine with the SQL.

```bash
npm install sparql-to-sql squirreling
```

```js
import * as engine from 'squirreling';
import { compileMapping, toSparqlJson, translate } from 'sparql-to-sql';
import { run } from 'sparql-to-sql/squirreling';

const mapping = compileMapping(
  `
  @prefix rr: <http://www.w3.org/ns/r2rml#> .
  @prefix schema: <https://schema.org/> .

  <#Company>
    rr:logicalTable [ rr:tableName "company" ];
    rr:subjectMap [ rr:template "https://example.com/company/{id}" ];
    rr:predicateObjectMap [ rr:predicate schema:name; rr:objectMap [ rr:column "name" ] ].
  `,
  { columns: () => [{ name: 'id', type: 'INTEGER' }, { name: 'name', type: 'VARCHAR' }] },
);
const query = translate(
  'SELECT (COUNT(*) AS ?companies) WHERE { ?company <https://schema.org/name> ?name }',
  mapping,
  { dialect: 'squirreling' },
);

// tables by rr:tableName: arrays of rows, or Squirreling data sources
const tables = { company: [{ id: 1, name: 'Acme' }, { id: 2, name: 'Globex' }] };
const rows = await run(engine, query, tables, { signal: AbortSignal.timeout(10_000) });
console.log(JSON.stringify(toSparqlJson(query, rows), null, 2));
```

Output:

```json
{
  "head": {
    "vars": [
      "companies"
    ]
  },
  "results": {
    "bindings": [
      {
        "companies": {
          "type": "literal",
          "value": "2",
          "datatype": "http://www.w3.org/2001/XMLSchema#integer"
        }
      }
    ]
  }
}
```

Use `rr:tableName` with your own data sources rather than `rr:sqlQuery`, so that conditions and join keys reach the source. Regular expressions run on JavaScript's engine, which backtracks: give untrusted queries a CPU limit. Aggregates other than COUNT keep a group's values in memory.

## Supported

SELECT, ASK and CONSTRUCT; basic graph patterns, OPTIONAL, UNION, MINUS, FILTER, BIND, VALUES, subqueries, GRAPH and FROM / FROM NAMED; property paths (with recursive CTEs); aggregates and GROUP BY / HAVING; ORDER BY, LIMIT, OFFSET, DISTINCT, REDUCED; EXISTS and NOT EXISTS; the SPARQL 1.1 functions and XPath casts except those listed below.

Not supported: SPARQL Update, DESCRIBE, SERVICE, and with DuckDB `SHA384` and `SHA512`. With Squirreling, a few queries that use an outer variable deep inside an EXISTS.

With DuckDB, decimal arithmetic other than SUM is done in double precision, so results are exact to about 15 digits. With Squirreling it is exact, and division keeps 18 decimal places.

## Conformance

The tests download the W3C suites (`pnpm fetch-tests`) and compare answers as multisets of solutions, with blank nodes compared up to renaming.

| Suite | Result | Not passing |
| --- | --- | --- |
| R2RML test cases | 62 / 63 | TC0018a: `CHAR(n)` padding (DuckDB has no fixed-length strings) |
| SPARQL 1.1 query tests | 237 / 242 | `SHA384` and `SHA512` (4, not in DuckDB), `BNODE(str)` (1) |
| SPARQL 1.0 query tests | 285 / 285 | None |
| Random queries against Oxigraph | 13,200 / 13,200 | None |

With `dialect: 'squirreling'` (the R2RML test cases are written for a SQL database and are not run):

| Suite | Result | Not passing |
| --- | --- | --- |
| SPARQL 1.1 query tests | 241 / 242 | `BNODE(str)` |
| SPARQL 1.0 query tests | 285 / 285 | None |
| Random queries against Oxigraph | 13,176 / 13,200 | 24 queries reference an outer variable deep inside `EXISTS` |

```bash
pnpm install
pnpm test                         # README examples, hand-written queries, security and random queries, on both dialects
pnpm fetch-tests                  # downloads the W3C suites; `pnpm fetch-tests sparql` for SPARQL only
pnpm test:sparql                  # SPARQL 1.1 and 1.0, on both dialects
pnpm test:r2rml
# The tables include the 60 rounds with seed 11 in pnpm test and these two runs per dialect.
for seed in 12 37; do
  node test/differential.js 300 "$seed"
  node test/differential.js 300 "$seed" squirreling
done
```

The random test builds small tables with nulls, Unicode, numbers of every kind, dates and IRIs that need escaping, an R2RML mapping over them and the same RDF built directly in JavaScript, and checks that both engines give the same answers. It leaves out a few cases where Oxigraph and the specification differ:

- `<a> < <b>` is `false` in Oxigraph, an error in SPARQL.
- A zero-length path (`*`, `?`) from a constant that is not in the data gives no solution in Oxigraph; the W3C tests expect one.
- Oxigraph keeps doubles as numbers, so `STR` of `"0.0E0"^^xsd:double` gives `"0"`.
- An OPTIONAL or MINUS inside EXISTS that uses an outer variable, where SPARQL 1.1 leaves the meaning open.
- MIN and MAX over values of different types, whose order the specification leaves to the implementation.

## Security

- Queries can come from anyone. Text from a query only ever ends up in quoted SQL strings and identifiers, and only a fixed set of SQL functions is used. `pnpm test:security` puts hostile text in every place a query can hold text and checks that DuckDB's syntax tree does not change.
- Mappings cannot. `rr:sqlQuery` and `rr:tableName` are SQL and run as written, so treat a mapping as code.
- A query can still be expensive to run (a cross join, a long path). Run it with a time limit and a `memory_limit`, on a connection that can only read what the mapping needs.
- The SQL grows linearly with the query. Queries with brackets nested deeper than 200 or more SQL than `maxSqlLength` are refused with `Unsupported`. A query that runs out of stack before that is refused the same way. With the default stack of Node.js, an expression can nest about 60 parentheses or function calls. Limit the length of the query text yourself.

## How the SQL is made

Each triple pattern becomes a union of the mapping's term maps that can match it. IRIs built from a one-column template are kept as the column value until they must be shown, so joins between patterns compare columns and DuckDB can use Parquet statistics for constants. Patterns on the same subject and table are read from one scan when the table has a key.

## License

MIT
