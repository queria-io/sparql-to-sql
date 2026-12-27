// Safety of the generated SQL. node test/security.js [squirreling]
// 1. Hostile text in every place a query can hold text never changes the shape of the SQL (compared as the engine's syntax tree).
// 2. Short queries never become huge SQL.
// 3. Odd names and terms give right answers or an Unsupported error, never another error.
import assert from 'node:assert/strict';
import * as engine from 'squirreling';
import { compileMapping, translate as translateTo, toSparqlJson, Unsupported } from '../src/index.js';
import { run as runIn } from '../src/squirreling.js';
import { openDb, tableColumns } from './harness.js';

const MAPPING = `@prefix rr: <http://www.w3.org/ns/r2rml#> . @prefix ex: <http://e/> .
<#P> rr:logicalTable [ rr:tableName "edges" ]; rr:subjectMap [ rr:template "http://e/p/{id}"; rr:graph ex:g ];
  rr:predicateObjectMap [ rr:predicate ex:name; rr:objectMap [ rr:column "name" ] ], [ rr:predicate ex:next; rr:objectMap [ rr:template "http://e/p/{next}" ] ],
    [ rr:predicate ex:age; rr:objectMap [ rr:column "age" ] ].
<#D> rr:logicalTable [ rr:tableName "edges" ]; rr:subjectMap [ rr:template "http://e/p/{id}" ];
  rr:predicateObjectMap [ rr:predicate ex:name; rr:objectMap [ rr:column "name" ] ], [ rr:predicate ex:next; rr:objectMap [ rr:template "http://e/p/{next}" ] ],
    [ rr:predicate ex:age; rr:objectMap [ rr:column "age" ] ].`;
const dialect = process.argv[2] ?? 'duckdb';
const translate = (q, m, options) => translateTo(q, m, { dialect, ...options });
const db = await openDb();
await db.run(`CREATE TABLE edges AS SELECT * FROM (VALUES ('a', 'b', 'O''Neil', 3), ('b', 'c/d', '"; DROP TABLE edges; --', 40), ('c/d', 'a', 'x', 5)) AS t(id, next, name, age)`);
const mapping = compileMapping(MAPPING, { columns: await tableColumns(db, MAPPING), keys: () => ['id'] });
const tableRows = async t => (await db.runAndReadAll(`SELECT * FROM ${t}`)).getRowObjectsJS();
const rowsOf = async (t, table = 'edges') => (dialect === 'squirreling' ? runIn(engine, t, { [table]: await tableRows(table) }) : (await db.runAndReadAll(t.sql)).getRowObjectsJson());
const P = 'PREFIX ex: <http://e/> PREFIX xsd: <http://www.w3.org/2001/XMLSchema#> ';
const run = async (q, options) => {
  const t = translate(P + q, mapping, options);
  return toSparqlJson(t, await rowsOf(t));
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
const squirrelingShape = ({ sql, functions }) => JSON.stringify(engine.parseSql({ query: sql, functions }), (k, v) => (/^position/.test(k) ? undefined : typeof v === 'bigint' ? '' : k === 'value' && typeof v === 'string' ? '' : v)).replace(/__agg_\w+/g, '__agg');
const shape = async t => {
  if (dialect === 'squirreling') return [t, ...Object.values(t.closures).map(c => ({ sql: c.edges, functions: t.functions }))].map(squirrelingShape).join('\n');
  const { sql } = t;
  const [row] = (await db.runAndReadAll(`SELECT json_serialize_sql(CAST($1 AS VARCHAR)) AS j`, [sql])).getRowObjectsJson();
  const tree = JSON.parse(typeof row.j === 'string' ? row.j : JSON.stringify(row.j));
  assert.equal(tree.error, false, `${tree.error_message}`);
  assert.equal(tree.statements.length, 1);
  // (an aggregate's internal column name is a hash of its expression)
  return JSON.stringify(tree, (k, v) => (k.startsWith('query_location') ? undefined : ['value', 'text'].includes(k) && typeof v === 'string' ? '' : v)).replace(/__agg_\w+/g, '__agg');
};
for (const [place, q] of Object.entries(PLACES)) test(`injection: ${place}`, async () => {
  const plain = await shape(translate(P + q('zz'), mapping));
  for (const s of HOSTILE) assert.equal(await shape(translate(P + q(s), mapping)), plain, `shape changed by ${str(s)}`);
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
  if (dialect === 'duckdb') await db.run(`EXPLAIN ${sql}`);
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
  for (const c of dialect === 'squirreling' ? [] : [`"a" AS VARCHAR) = '1'`, `"b" AS VARCHAR) = '2'`, `"c" AS VARCHAR) = ''`, `"d" AS VARCHAR) = '4/5'`]) assert.ok(sql.includes(c) || sql.includes(c.replace(' AS VARCHAR)', '')), c);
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
test('parser: standalone property lists create a blank node per solution', async () => {
  const rows = await rowsOf(translate(`${P}CONSTRUCT { [ ex:p ?n ] . } { ?x ex:name ?n }`, mapping));
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map(r => r.s)).size, 3);
  assert.ok(rows.every(r => r.s__t === 'B' && r.p === 'http://e/p'));
});
test('parser: ASK matches a property list by the lexical form of its object', async () => {
  assert.equal((await run('ASK WHERE { [ ex:age 5 ] . }')).boolean, true);
  assert.equal((await run('ASK WHERE { [ ex:age +5 ] . }')).boolean, false);
});
test('names: variables named like lambda parameters', async () => {
  const names = Array.from({ length: 40 }, (_, i) => `h${i}`);
  assert.equal(await count(`SELECT * { ?h1 ex:age ?h2 ${names.slice(3).map(n => `BIND(1 AS ?${n})`).join(' ')} FILTER(((?h2 + 1) + 1) + 1 > 0) BIND(((?h2 + 1) * 2) + 1 AS ?z) }`), 3);
});
test('names: blank nodes with similar labels', async () => assert.equal(await count('SELECT * { _:a.b ex:name ?n . _:ab ex:name ?m }'), 9));
test('names: a table called edges works in paths', async () => assert.equal(await count('SELECT * { ?x (ex:next+)* ?y }'), 15));
test('terms: IRIs match exactly', async () => {
  for (const i of ['%zz', '%61', 'c/d', 'c%2fd', '%']) assert.equal(await count(`SELECT * { <http://e/p/${i}> ex:name ?n }`), 0, i);
});
test('terms: constants match columns by their RDF form', async () => {
  await db.run(`CREATE TABLE forms AS SELECT 'x-y' AS a, 'z' AS b, 2.5::DOUBLE AS d, 1.50::DECIMAL(5, 2) AS m, TIMESTAMP '2024-01-31 10:20:30' AS t, 'ab'::BLOB AS h, 'rel' AS r`);
  const M = `@prefix rr: <http://www.w3.org/ns/r2rml#> . @prefix ex: <http://e/> .
    <http://m/F> rr:logicalTable [ rr:tableName "forms" ]; rr:subjectMap [ rr:template "http://e/{a}-{b}" ];
      ${[...'dmth'].map(c => `rr:predicateObjectMap [ rr:predicate ex:${c}; rr:objectMap [ rr:column "${c}" ] ];`).join('\n')}
      rr:predicateObjectMap [ rr:predicate ex:r; rr:objectMap [ rr:column "r"; rr:termType rr:IRI ], [ rr:template "{r}/{b}" ] ];
      rr:predicateObjectMap [ rr:predicate ex:l; rr:objectMap [ rr:template "{a} {b}"; rr:termType rr:Literal ] ].`;
  const branches = compileMapping(M, { columns: await tableColumns(db, M), baseIRI: 'http://base/' });
  const matches = async pattern => (await rowsOf(translate(`${P}ASK { ${pattern} }`, branches), 'forms'))[0].ask;
  for (const o of ['ex:d 2.5E0', 'ex:d "2.5E0"^^xsd:double', 'ex:m 1.5', 'ex:t "2024-01-31T10:20:30"^^xsd:dateTime', 'ex:h "6162"^^xsd:hexBinary', 'ex:r <http://base/rel>', 'ex:r <http://base/rel/z>', 'ex:l "x-y z"'])
    assert.ok(await matches(`<http://e/x-y-z> ${o}`), o);
  for (const o of ['ex:d 2.5', 'ex:d 2.6E0', 'ex:r <http://e/rel>', 'ex:l "x-y  z"']) assert.ok(!await matches(`<http://e/x-y-z> ${o}`), o);
  assert.ok(!await matches('<http://e/x-yz> ex:d ?d'));
});
test('terms: a query cannot make a string into an IRI by its datatype', async () => {
  const { results } = await run('SELECT (STRDT("x", IRI("I")) AS ?a) (STRLANG("x", "") AS ?b) (IRI("a> <b") AS ?c) { }');
  assert.deepEqual(results.bindings, [{}]);
});

test('parser: calls have independent prefixes, bases, blank nodes and errors', () => {
  const q = 'SELECT * { [ p:name ?n ] . <p/a> p:age ?a }';
  const options = { prefixes: { p: 'http://e/' }, baseIRI: 'http://e/' };
  const expected = translate(q, mapping, options).sql;
  const declared = 'BASE <http://e/> PREFIX p: <http://e/> ' + q;
  assert.equal(translate(declared, mapping, { prefixes: { p: 'http://other/' }, baseIRI: 'http://other/' }).sql, expected);
  const syntaxError = e => e.constructor === Error;
  for (const invalid of [q, 'SELECT * { [] p:name ?n }', 'SELECT * { <p/a> ?p ?o }', 'SELECT * { ?x ?y }'])
    assert.throws(() => translate(invalid, mapping), syntaxError);
  assert.equal(translate(q, mapping, options).sql, expected);
});
test('parser: collections and a expand into triples', () => {
  const short = 'SELECT * { ("a" 2) a ?type }';
  const expanded = 'SELECT * { _:x rdf:type ?type; rdf:first "a"; rdf:rest _:y . _:y rdf:first 2; rdf:rest rdf:nil }';
  assert.equal(translate(short, mapping).sql, translate(expanded, mapping).sql);
});
test('parser: depth counts real tokens only', () => {
  const group = n => `SELECT *${'{'.repeat(n)} ?s ?p ?o ${'}'.repeat(n)}`;
  assert.deepEqual(translate(group(100), mapping).vars, ['s', 'p', 'o']);
  const filter = n => `SELECT *{FILTER${'('.repeat(n)}true${')'.repeat(n)}}`;
  assert.equal(translate(filter(40), mapping).sql, translate(filter(1), mapping).sql);
  // A nesting that exhausts the stack is refused and leaves the shared parser usable.
  const mixed = `SELECT * { ?s ?p ${'[?p('.repeat(99)}?x${')]'.repeat(99)} FILTER${'('.repeat(150)}true${')'.repeat(150)} }`;
  try { translate(mixed, mapping); } catch (e) { assert.ok(e instanceof Unsupported); }
  assert.equal(translate(filter(40), mapping).sql, translate(filter(1), mapping).sql);
  assert.throws(() => translate(filter(200), mapping), Unsupported);
  assert.throws(() => translate(group(201), mapping), Unsupported);
  for (const [open, close] of [['(', ')'], ['[ ex:next ', ']']])
    assert.throws(() => translate(`${P}SELECT * { ?s ex:next ${open.repeat(10_000)}?x${close.repeat(10_000)} }`, mapping), Unsupported);
  for (const term of ['[]', '( )', '[ ]', '()']) {
    const query = n => 'SELECT *' + '{'.repeat(n) + '?s ?p ' + term + '}'.repeat(n);
    assert.deepEqual(translate(query(100), mapping).vars, ['s', 'p']);
    assert.throws(() => translate(query(200), mapping), Unsupported);
  }
  const properties = '[<urn:next>'.repeat(80) + '?x' + ']'.repeat(80);
  assert.deepEqual(translate('SELECT *{?s ?p' + properties + '}', []).vars, ['s', 'p', 'x']);
  const brackets = '('.repeat(201);
  translate(`SELECT * { # ${brackets}\n ?s <http://e/${brackets}> "${brackets}" }`, mapping);
});
test('parser: literal escapes are decoded once', () => {
  const q = String.raw`SELECT * { VALUES ?s { "\\u0041" "\u005Cn" "\u0022" "\u000A" } }`;
  const plain = String.raw`SELECT * { VALUES ?s { "\\u0041" "\\n" '\"' "\n" } }`;
  assert.equal(translate(q, mapping).sql, translate(plain, mapping).sql);
});
test('parser: lone surrogates are syntax errors', () => {
  for (const q of [String.raw`{ VALUES ?x { <urn:\uD800> } }`, String.raw`{ VALUES ?x { "\uDCA1" } }`, '{ VALUES ?x { <urn:\uD800> } }'])
    assert.throws(() => translate('SELECT * ' + q, mapping), e => e.constructor === Error);
  assert.throws(() => translate(String.raw`SELECT (GROUP_CONCAT(?s; separator="\uD800") AS ?g) { ?s ?p ?o }`, mapping), e => e.constructor === Error);
  assert.throws(() => translate(String.raw`PREFIX p: <urn:\uD800> SELECT * { VALUES ?x { p:a } }`, mapping), e => e.constructor === Error);
});
test('parser: invalid rows and variable reuse are syntax errors', () => {
  for (const q of ['SELECT * { VALUES (?x ?x) { (1) } }', 'SELECT * { VALUES (?a ?b) { (1) } }', 'SELECT * { VALUES (?a) { (1 2) } }',
    'SELECT ?x ?x {}', 'SELECT * { ?s ?p ?o BIND(1 AS ?o) }'])
    assert.throws(() => translate(q, mapping), e => e.constructor === Error);
});

test('parser: resolve update IRIs before reporting unsupported operations', () => {
  for (const q of ['INSERT DATA { ex:s ex:p 1 }', 'INSERT DATA { <s> <p> 1 }'])
    assert.throws(() => translate(q, mapping), e => e.constructor === Error);
  assert.throws(() => translate('PREFIX ex: <urn:x:> INSERT DATA { ex:s ex:p 1 }; DELETE WHERE { ex:s ex:p ?o }', mapping), Unsupported);
});

let failed = 0;
for (const [name, f] of tests) {
  const t = performance.now(); try { await f(); console.log(`pass  ${name} ${Math.round(performance.now() - t)}ms`); } catch (e) { failed++; console.log(`fail  ${name}: ${String(e.message).slice(0, 300)}`); }
}
console.log(`pass ${tests.length - failed} / ${tests.length}`);
process.exitCode = failed ? 1 : 0;
