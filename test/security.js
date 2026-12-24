// Safety of the generated SQL. node test/security.js
// 1. Hostile text in every place a query can hold text never changes the shape of the SQL (compared as DuckDB's syntax tree).
// 2. Short queries never become huge SQL.
// 3. Odd names and terms give right answers or an Unsupported error, never another error.
import assert from 'node:assert/strict';
import { compileMapping, translate, toSparqlJson, Unsupported } from '../src/index.js';
import { openDb, tableColumns } from './harness.js';

const MAPPING = `@prefix rr: <http://www.w3.org/ns/r2rml#> . @prefix ex: <http://e/> .
<#P> rr:logicalTable [ rr:tableName "edges" ]; rr:subjectMap [ rr:template "http://e/p/{id}"; rr:graph ex:g ];
  rr:predicateObjectMap [ rr:predicate ex:name; rr:objectMap [ rr:column "name" ] ], [ rr:predicate ex:next; rr:objectMap [ rr:template "http://e/p/{next}" ] ],
    [ rr:predicate ex:age; rr:objectMap [ rr:column "age" ] ].
<#D> rr:logicalTable [ rr:tableName "edges" ]; rr:subjectMap [ rr:template "http://e/p/{id}" ];
  rr:predicateObjectMap [ rr:predicate ex:name; rr:objectMap [ rr:column "name" ] ], [ rr:predicate ex:next; rr:objectMap [ rr:template "http://e/p/{next}" ] ],
    [ rr:predicate ex:age; rr:objectMap [ rr:column "age" ] ].`;
const db = await openDb();
await db.run(`CREATE TABLE edges AS SELECT * FROM (VALUES ('a', 'b', 'O''Neil', 3), ('b', 'c/d', '"; DROP TABLE edges; --', 40), ('c/d', 'a', 'x', 5)) AS t(id, next, name, age)`);
const mapping = compileMapping(MAPPING, { columns: await tableColumns(db, MAPPING), keys: () => ['id'] });
const P = 'PREFIX ex: <http://e/> PREFIX xsd: <http://www.w3.org/2001/XMLSchema#> ';
const run = async (q, options) => {
  const t = translate(P + q, mapping, options);
  return toSparqlJson(t, (await db.runAndReadAll(t.sql)).getRowObjectsJson());
};
const count = async q => (await run(q)).results?.bindings.length;
const tests = [];
const test = (name, f) => tests.push([name, f]);

// ---------- 1. injection ----------
const HOSTILE = ["'", "''", "' OR 1=1 --", "'; DROP TABLE edges; --", '"', '"; DROP TABLE edges; --', "\\'", "\\", "\\\\' --", '/* ', '*/', '$$', '$a$', "E'\\''", '\n--\n', '%27', '\u2019', '\u02bc', '\ud83d\ude00', "') UNION SELECT * FROM duckdb_secrets() --", '${x}', '$&', "$'", '$1', '{id}', '?', ':x'];
const str = s => JSON.stringify(s).replace(/\\u([0-9a-f]{4})/g, '\\u$1');
const iri = (s, path = '') => `<http://e/${path}${[...s].map(c => (/[\x00-\x2c/:-@[-^`{-\x7f]/.test(c) ? `%${c.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase()}` : c)).join('')}>`;
const lang = 'en';
const PLACES = {
  'literal object': s => `SELECT * { ?x ex:name ${str(s)} }`,
  'IRI subject': s => `SELECT * { ${iri(s, 'p/')} ?p ?o }`,
  'IRI predicate': s => `SELECT * { ?x ${iri(s)} ?o }`,
  'filter, language and datatype': s => `SELECT * { ?x ex:name ?n FILTER(?n = ${str(s)} || ?n = ${str(s)}@${lang} || ?n = ${str(s)}^^${iri(s)} || ?n IN (${str(s)}, ${iri(s)})) }`,
  'string functions': s => `SELECT (CONCAT(?n, ${str(s)}) AS ?a) (STRBEFORE(?n, ${str(s)}) AS ?b) (STRLANG(?n, ${str(s)}) AS ?c) (STRDT(?n, ${iri(s)}) AS ?d) (IRI(${str(s)}) AS ?e) { ?x ex:name ?n FILTER(CONTAINS(?n, ${str(s)}) || STRSTARTS(?n, ${str(s)})) }`,
  'regex and replace': s => `SELECT (REPLACE(?n, ${str(s)}, ${str(s)}, ${str(s)}) AS ?r) { ?x ex:name ?n FILTER REGEX(?n, ${str(s)}, "i") }`,
  'values': s => `SELECT * { VALUES (?n ?x) { (${str(s)} ${iri(s, 'p/')}) (${str(s)}@en UNDEF) } ?x ex:name ?n }`,
  'group_concat separator': s => `SELECT (GROUP_CONCAT(?n; SEPARATOR=${str(s)}) AS ?r) { ?x ex:name ?n }`,
  'graph, from and base': s => `SELECT * FROM ${iri(s)} FROM NAMED ${iri(s)} { GRAPH ${iri(s)} { ?x ex:name ?n } }`,
  'paths': s => `SELECT * { ${iri(s)} (${iri(s)}|!(${iri(s)}|^${iri(s)}))* ?y }`,
  'construct': s => `CONSTRUCT { ?x ${iri(s)} ${str(s)} . _:b ex:p ${str(s)}@en } WHERE { ?x ex:name ?n }`,
};
// the syntax tree with every string constant that is part of the payload left out
const shape = async sql => {
  const [row] = (await db.runAndReadAll(`SELECT json_serialize_sql(CAST($1 AS VARCHAR)) AS j`, [sql])).getRowObjectsJson();
  const tree = JSON.parse(typeof row.j === 'string' ? row.j : JSON.stringify(row.j));
  assert.equal(tree.error, false, `${tree.error_message}`);
  assert.equal(tree.statements.length, 1);
  // (an aggregate's internal column name is a hash of its expression)
  return JSON.stringify(tree, (k, v) => (k.startsWith('query_location') ? undefined : ['value', 'text'].includes(k) && typeof v === 'string' ? '' : v)).replace(/__agg_\w+/g, '__agg');
};
for (const [place, q] of Object.entries(PLACES)) test(`injection: ${place}`, async () => {
  const plain = await shape(translate(P + q('zz'), mapping).sql);
  for (const s of HOSTILE) assert.equal(await shape(translate(P + q(s), mapping).sql), plain, `shape changed by ${str(s)}`);
});
test('injection: base IRI and values still match', async () => {
  await run('SELECT (IRI("x") AS ?i) { }', { baseIRI: "http://e/'; DROP TABLE edges; --/" });
  assert.equal(await count(`SELECT * { ?x ex:name "O'Neil" }`), 1);
  assert.equal(await count(`SELECT * { ?x ex:name "\\"; DROP TABLE edges; --" }`), 1);
  assert.equal(await count('SELECT * { <http://e/p/c%2Fd> ex:name ?n }'), 1);
});
test('NUL characters are refused', () => assert.throws(() => translate(`${P}SELECT * { ?x ex:name "a\\u0000b" }`, mapping), Unsupported));

// ---------- 2. size ----------
const nest = (n, f, x = '?n') => Array.from({ length: n }).reduce(f, x);
const DEEP = d => ({
  plus: nest(d, e => `(${e} + 1)`), minus: nest(d, e => `(- ${e})`), equal: nest(d, e => `(${e} = ?n)`), not: nest(d, e => `(!(${e} + 1))`),
  if: nest(d, e => `IF(${e}, ${e.length > 200 ? '1' : e}, ?n)`), coalesce: nest(d, e => `COALESCE(${e}, 1)`), concat: nest(d, e => `CONCAT(${e}, "a")`),
  replace: nest(d, e => `REPLACE(${e}, "a", "b")`), cast: nest(d, e => `xsd:string(xsd:integer(${e}))`), in: nest(d, e => `(${e} IN (1, ?n))`), strbefore: nest(d, e => `STRBEFORE(${e}, "a")`),
  mixed: nest(d, e => `(!(${e} = 1) && (${e.length > 200 ? '1' : e} + 1 < 3))`),
});
for (const name of Object.keys(DEEP(1))) test(`size: nested ${name} grows linearly`, async () => {
  const [short, { sql }] = [6, 12].map(d => DEEP(d)[name]).map(e => translate(`${P}SELECT * { ?x ex:age ?n FILTER(${e}) BIND(${e} AS ?r) }`, mapping));
  assert.ok(sql.length < 2.5 * short.sql.length, `${short.sql.length} -> ${sql.length} characters`);
  await db.run(`EXPLAIN ${sql}`);
});
test('size: over the limit is Unsupported', () => assert.throws(() => translate(`${P}SELECT * { ${'?x ?p ?o . '.repeat(50)} }`, mapping, { maxSqlLength: 10_000 }), Unsupported));
test('size: deep nesting is Unsupported, not a crash', () => assert.throws(() => translate(`${P}SELECT * { ${'{'.repeat(20_000)} ?x ex:name ?n ${'}'.repeat(20_000)} }`, mapping), Unsupported));

test('size: brackets cannot hide behind strings, comments or escapes', () => {
  const deep = `${'{'.repeat(1000)} ?x ex:name ?n ${'}'.repeat(1000)}`;
  for (const q of [`?x ex:name """a"b""" . ${deep} ?x ex:name ""`, `#\r ${deep} \n`, `?x ex:a\\# ?z . ${deep} \n`])
    assert.throws(() => translate(`${P}SELECT * { ${q} }`, mapping), { message: /nested deeper/ });
});
test('time: matching an IRI against a template with many columns is linear', () => {
  const branches = compileMapping(`@prefix rr: <http://www.w3.org/ns/r2rml#> . <#M> rr:logicalTable [ rr:tableName "t" ];
    rr:subjectMap [ rr:template "http://e/{a}/{b}/{c}/{d}/x"; rr:class <http://e/C> ].`);
  const start = performance.now();
  translate(`SELECT * { <http://e/${'/'.repeat(20_000)}y> a ?c }`, branches);
  assert.ok(performance.now() - start < 1000);
  const { sql } = translate('SELECT * { <http://e/1/2//4%2F5/x> a ?c }', branches);
  for (const c of [`"a" AS VARCHAR) = '1'`, `"b" AS VARCHAR) = '2'`, `"c" AS VARCHAR) = ''`, `"d" AS VARCHAR) = '4/5'`]) assert.ok(sql.includes(c) || sql.includes(c.replace(' AS VARCHAR)', '')), c);
});

// ---------- 3. names and terms ----------
test('names: ?a and ?A are two variables', async () => {
  const { head, results } = await run('SELECT ?a ?A { ?a ex:name ?A } ORDER BY ?A');
  assert.deepEqual(head.vars, ['a', 'A']);
  assert.ok(results.bindings.every(b => b.a.type === 'uri' && b.A.type === 'literal'));
});
test('names: a variable cannot stand for the type of another', async () => {
  const { results } = await run('SELECT ?n ?n__t { ?x ex:name ?n BIND("I" AS ?n__t) }');
  assert.ok(results.bindings.length === 3 && results.bindings.every(b => b.n.type === 'literal' && b.n__t.value === 'I'));
});
test('names: internal and odd names', async () => {
  assert.equal(await count('SELECT * { ?__one ex:name ?__path1 . ?__row ex:next+ ?__gk1 . ?__one ex:next ?__proto__ }'), 27);
  assert.equal((await run('SELECT ?__proto__ { ?__proto__ ex:name "x" }')).results.bindings.length, 1);
});
test('names: a variable named like a property every object has', async () => {
  assert.deepEqual((await run('SELECT * { VALUES (?constructor ?toString) { (UNDEF 1) } }')).results.bindings.map(b => Object.keys(b)), [['toString']]);
});
test('syntax the parser cannot read is Unsupported', () => assert.throws(() => translate(`${P}CONSTRUCT { [ ex:p ?n ] . } { ?x ex:name ?n }`, mapping), Unsupported));
test('names: blank nodes with similar labels', async () => assert.equal(await count('SELECT * { _:a.b ex:name ?n . _:ab ex:name ?m }'), 9));
test('names: a table called edges works in paths', async () => assert.equal(await count('SELECT * { ?x (ex:next+)* ?y }'), 15));
test('terms: IRIs match exactly', async () => {
  for (const i of ['%zz', '%61', 'c/d', 'c%2fd', '%']) assert.equal(await count(`SELECT * { <http://e/p/${i}> ex:name ?n }`), 0, i);
});
test('terms: a query cannot make a string into an IRI by its datatype', async () => {
  const { results } = await run('SELECT (STRDT("x", IRI("I")) AS ?a) (STRLANG("x", "") AS ?b) (IRI("a> <b") AS ?c) { }');
  assert.deepEqual(results.bindings, [{}]);
});

let failed = 0;
for (const [name, f] of tests) {
  const t = performance.now(); try { await f(); console.log(`pass  ${name} ${Math.round(performance.now() - t)}ms`); } catch (e) { failed++; console.log(`fail  ${name}: ${String(e.message).slice(0, 300)}`); }
}
console.log(`pass ${tests.length - failed} / ${tests.length}`);
process.exitCode = failed ? 1 : 0;
