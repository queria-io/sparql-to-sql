// Hand-written queries with the answer that SPARQL 1.1 gives, on both dialects.
// node test/cases.js
// A file in test/cases exports a list of [query, answer] or [query, answer, dialect]. An answer lists the rows in order,
// separated by " | ", and the terms of a row by a space: <iri>, "text"@lang, "1"^^integer, or - for unbound.
import { readdir } from 'node:fs/promises';
import * as engine from 'squirreling';
import { compileMapping, toSparqlJson, translate } from '../src/index.js';
import { run } from '../src/squirreling.js';
import { openDb, tableColumns } from './harness.js';

const PREFIXES = 'PREFIX ex: <http://e/> PREFIX xsd: <http://www.w3.org/2001/XMLSchema#> ';
const MAPPING = `@prefix rr: <http://www.w3.org/ns/r2rml#> . @prefix ex: <http://e/> .
<#P> rr:logicalTable [ rr:tableName "p" ]; rr:subjectMap [ rr:template "http://e/p/{id}" ];
  rr:predicateObjectMap [ rr:predicate ex:name, ex:any; rr:objectMap [ rr:column "name" ] ],
    [ rr:predicate ex:n, ex:any; rr:objectMap [ rr:column "n" ] ],
    [ rr:predicate ex:any; rr:objectMap [ rr:template "http://e/c/{name}" ] ].
<#G> rr:logicalTable [ rr:tableName "p" ]; rr:subjectMap [ rr:template "http://e/p/{id}"; rr:graphMap [ rr:template "http://e/g/{name}" ] ];
  rr:predicateObjectMap [ rr:predicate ex:m; rr:objectMap [ rr:column "n" ] ].
<#T> rr:logicalTable [ rr:tableName "t" ]; rr:subjectMap [ rr:template "http://e/t/{id}" ];
  rr:predicateObjectMap [ rr:predicate ex:at; rr:objectMap [ rr:column "at" ] ], [ rr:predicate ex:f; rr:objectMap [ rr:column "f" ] ].`;
const P = [[1, 'Tokyo', 5], [2, 'Osaka', 30], [3, 'Kyoto', 10], [4, 'Osaka', 1], [5, 'zoo', null]].map(([id, name, n]) => ({ id, name, n }));

const db = await openDb();
// the answers must not depend on where the session runs
await db.run("SET TimeZone = 'Asia/Tokyo'");
await db.run(`CREATE TABLE p (id INTEGER, name VARCHAR, n INTEGER); INSERT INTO p VALUES ${P.map(r => `(${r.id}, '${r.name}', ${r.n})`).join(', ')}`);
await db.run(`CREATE TABLE t (id INTEGER, "at" TIMESTAMPTZ, f DOUBLE);
  INSERT INTO t VALUES (1, '2024-01-01 00:00:00+00', 'inf'), (2, '2024-01-01 12:00:00.5+00', 'nan'), (3, NULL, '-inf'), (4, NULL, 1e-7)`);
const mapping = compileMapping(MAPPING, { columns: await tableColumns(db, MAPPING), keys: () => ['id'] });

const text = t => (!t ? '-' : t.type === 'uri' ? `<${t.value}>` : t.type === 'bnode' ? '_:' : `"${t.value}"${t['xml:lang'] ? `@${t['xml:lang']}` : t.datatype ? `^^${t.datatype.replace(/.*#/, '')}` : ''}`);
const answer = async (query, dialect) => {
  const q = translate(PREFIXES + query, mapping, { dialect });
  const rows = dialect === 'duckdb' ? (await db.runAndReadAll(q.sql)).getRowObjectsJson() : await run(engine, q, { p: P });
  const { head, results } = toSparqlJson(q, rows);
  return results.bindings.map(b => head.vars.map(v => text(b[v])).join(' ')).join(' | ');
};

let total = 0, failed = 0;
for (const file of (await readdir(new URL('cases/', import.meta.url))).sort()) {
  const { default: cases } = await import(`./cases/${file}`);
  for (const [query, expected, only] of cases) for (const dialect of only ? [only] : ['duckdb', 'squirreling']) {
    total++;
    const got = await answer(query, dialect).catch(e => `${e.name}: ${e.message.split('\n')[0]}`);
    if (got === expected) continue;
    failed++;
    console.log(`fail ${file} (${dialect})\n  ${query}\n  got      ${got}\n  expected ${expected}`);
  }
}
console.log(`pass ${total - failed} / ${total}`);
process.exitCode = failed ? 1 : 0;
