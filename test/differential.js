// Differential test: random tables, an R2RML mapping over them and random SPARQL queries.
// The same RDF, built here directly from the rows, is loaded into Oxigraph, and both answers must agree.
// node test/differential.js [rounds] [seed] [squirreling]
// ROUND=n runs one round, QUERY=... replaces the random queries, SHOWQ=1 (or sql) prints each query, SLOW=ms prints slow ones
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import oxigraph from 'oxigraph';
import { DataFactory } from 'n3';
import { compileMapping, translate, Unsupported } from '../src/index.js';
import * as engine from 'squirreling';
import { rowSource, run } from '../src/squirreling.js';
import { openDb, tableColumns, toTerm, blankNamer, nquads, solutions } from './harness.js';

const { namedNode, literal, blankNode, quad } = DataFactory;
const EX = 'http://example.org/', XSD = 'http://www.w3.org/2001/XMLSchema#', RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const dialect = process.argv[4] ?? 'duckdb';
const rounds = Number(process.argv[2] ?? 100), seed0 = Number(process.argv[3] ?? 1);

// ---------- random ----------
const prng = seed => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
let rnd = prng(seed0);
const pick = xs => xs[Math.floor(rnd() * xs.length)];
const chance = p => rnd() < p;
const maybeNull = (v, p = 0.15) => (chance(p) ? null : v);

// ---------- data ----------
const NAMES = ['Alice', 'alice', 'Bob', '', 'a b', "O'Neil", '東京', 'Zoë', 'x1'];
const CITIES = ['Tokyo', 'New York', '京都市', 'a/b', 'Osaka', '50%'];
const SCORES = [0, 1.5, -2.25, 1e10, 0.1, 3, 100, -0.5];
const DATES = ['2024-01-31', '1999-12-31', '2026-12-24', '2000-02-29'];

const TIMES = ['2024-01-31 10:20:30', '1999-12-31 23:59:59'];

const makeRows = () => {
  const n = 2 + Math.floor(rnd() * 7);
  const person = Array.from({ length: n }, (_, i) => ({
    id: i + 1, name: maybeNull(pick(NAMES)), age: maybeNull(Math.floor(rnd() * 90) - 5), score: maybeNull(pick(SCORES)),
    city: maybeNull(pick(CITIES)), born: maybeNull(pick(DATES)), active: maybeNull(chance(0.5)), nick: maybeNull(pick(NAMES), 0.5), seen: maybeNull(pick(TIMES)),
  }));
  const knows = Array.from({ length: Math.floor(rnd() * 2 * n) }, () => ({ a: 1 + Math.floor(rnd() * n), b: 1 + Math.floor(rnd() * n) }));
  return { person, knows };
};

const sql = v => (v === null ? 'NULL' : typeof v === 'string' ? `'${v.replaceAll("'", "''")}'` : typeof v === 'boolean' ? String(v) : String(v));
const createTables = async (db, { person, knows }) => {
  await db.run('CREATE TABLE person (id INTEGER, name VARCHAR, age INTEGER, score DOUBLE, city VARCHAR, born DATE, active BOOLEAN, nick VARCHAR, seen TIMESTAMP)');
  await db.run(`INSERT INTO person VALUES ${person.map(p => `(${[p.id, p.name, p.age, p.score, p.city, p.born, p.active, p.nick, p.seen].map(sql).join(', ')})`).join(', ')}`);
  await db.run('CREATE TABLE knows (a INTEGER, b INTEGER)');
  if (knows.length) await db.run(`INSERT INTO knows VALUES ${knows.map(k => `(${k.a}, ${k.b})`).join(', ')}`);
};

const MAPPING = `@prefix rr: <http://www.w3.org/ns/r2rml#> .
@prefix ex: <${EX}> .
<#P> rr:logicalTable [ rr:tableName "person" ];
  rr:subjectMap [ rr:template "${EX}person/{id}"; rr:class ex:Person ];
  rr:predicateObjectMap [ rr:predicate ex:name; rr:objectMap [ rr:column "name" ] ],
    [ rr:predicate ex:age; rr:objectMap [ rr:column "age" ] ],
    [ rr:predicate ex:score; rr:objectMap [ rr:column "score" ] ],
    [ rr:predicate ex:city; rr:objectMap [ rr:template "${EX}city/{city}" ] ],
    [ rr:predicate ex:born; rr:objectMap [ rr:column "born" ] ],
    [ rr:predicate ex:active; rr:objectMap [ rr:column "active" ] ],
    [ rr:predicate ex:nick; rr:objectMap [ rr:column "nick"; rr:language "en" ] ],
    [ rr:predicate ex:seen; rr:objectMap [ rr:column "seen" ] ],
    [ rr:predicate ex:pair; rr:objectMap [ rr:template "${EX}pair/{city}-{age}" ] ],
    [ rr:predicate ex:tag; rr:objectMap [ rr:template "t{id}"; rr:termType rr:BlankNode ] ].
<#K> rr:logicalTable [ rr:tableName "knows" ];
  rr:subjectMap [ rr:template "${EX}person/{a}" ];
  rr:predicateObjectMap [ rr:predicate ex:knows; rr:objectMap [ rr:template "${EX}person/{b}" ] ].
`;

// the RDF of the mapping, written out here without the library (R2RML natural forms)
const iriSafe = s => [...s].map(c => (/[A-Za-z0-9._~-]/.test(c) || c.codePointAt(0) > 127 ? c : encodeURIComponent(c).replace(/[!'()*]/g, x => `%${x.charCodeAt(0).toString(16).toUpperCase()}`))).join('');
const double = x => {
  if (x === 0) return '0.0E0';
  const [m, e] = x.toExponential().split('e');
  return `${m.includes('.') ? m : `${m}.0`}E${Number(e)}`;
};
const quadsOf = ({ person, knows }) => {
  const P = id => namedNode(`${EX}person/${id}`), p = n => namedNode(EX + n);
  const typed = (v, t) => literal(v, namedNode(XSD + t));
  return [
    ...person.flatMap(r => [
      quad(P(r.id), namedNode(RDF_TYPE), p('Person')),
      r.name !== null && quad(P(r.id), p('name'), literal(r.name)),
      r.age !== null && quad(P(r.id), p('age'), typed(String(r.age), 'integer')),
      r.score !== null && quad(P(r.id), p('score'), typed(double(r.score), 'double')),
      r.city !== null && quad(P(r.id), p('city'), namedNode(`${EX}city/${iriSafe(r.city)}`)),
      r.born !== null && quad(P(r.id), p('born'), typed(r.born, 'date')),
      r.active !== null && quad(P(r.id), p('active'), typed(String(r.active), 'boolean')),
      r.nick !== null && quad(P(r.id), p('nick'), literal(r.nick, 'en')),
      r.seen !== null && quad(P(r.id), p('seen'), typed(r.seen.replace(' ', 'T'), 'dateTime')),
      r.city !== null && r.age !== null && quad(P(r.id), p('pair'), namedNode(`${EX}pair/${iriSafe(r.city)}-${r.age}`)),
      quad(P(r.id), p('tag'), blankNode(`t${r.id}`)),
    ].filter(Boolean)),
    ...knows.map(k => quad(P(k.a), p('knows'), P(k.b))),
  ];
};

// ---------- queries ----------
const VARS = ['?a', '?b', '?c', '?x', '?y'];
const PREDS = ['ex:name', 'ex:age', 'ex:score', 'ex:city', 'ex:born', 'ex:active', 'ex:nick', 'ex:knows', 'ex:tag', 'ex:seen', 'ex:pair', 'a'];
const term = role => (chance(0.8) ? pick(VARS) : role === 's' ? `<${EX}person/${1 + Math.floor(rnd() * 4)}>`
  : pick(['"Alice"', '3', '"東京"@en', `<${EX}person/2>`, 'ex:Person', '"2024-01-31"^^xsd:date', 'true']));
// constants that a column of this predicate can hold (chosen from the data, so that they often match)
let CONSTANTS = {};
const setConstants = quads => { CONSTANTS = Object.fromEntries(['score', 'seen', 'pair', 'city'].map(n => [`ex:${n}`, quads.filter(q => q.predicate.value === EX + n).map(q => (q.object.termType === 'NamedNode' ? `<${q.object.value}>` : `"${q.object.value}"^^<${q.object.datatype.value}>`))])); };
// Oxigraph gives no zero-length match for a constant end of a path (the spec gives one), so * and + paths end in variables
const triple = () => {
  const p = chance(0.1) ? pick(['ex:knows+', 'ex:knows*', '^ex:knows', 'ex:knows/ex:name', '(ex:name|ex:nick)']) : pick(PREDS);
  // Oxigraph also gives no zero-length match for a constant that is not in the data (the W3C tests expect one)
  const o = p === 'a' ? (chance(0.7) ? 'ex:Person' : pick(VARS)) : /[*+]/.test(p) ? pick(VARS) : CONSTANTS[p]?.length && chance(0.25) ? pick(CONSTANTS[p]) : term('o');
  return `${/[*+]/.test(p) ? pick(VARS) : term('s')} ${p} ${o} .`;
};
const expr = (d = 0) => {
  const v = pick(VARS);
  // no STRLEN(STR(?v)): Oxigraph forgets the lexical form of a double ("0.0E0" reads back as "0")
  const leaf = () => pick([
    `${v} > ${pick(['3', '0', '1.5', '"a"'])}`, `${v} = ${pick(['"Alice"', '3', '"東京"@en', 'true', `<${EX}person/1>`])}`, `${v} != ${pick(['"Alice"', '3', '""'])}`,
    `bound(${v})`, `isIRI(${v})`, `isLiteral(${v})`, `isBlank(${v})`, `isNumeric(${v})`, `lang(${v}) = "en"`, `datatype(${v}) = xsd:integer`,
    `STRSTARTS(STR(${v}), "http://example.org/p")`, `CONTAINS(STR(${v}), "o")`, `STRSTARTS(${v}, "A")`, `REGEX(STR(${v}), "^a", "i")`, `${v} + 1 > 10`, `${v} * 2 = ${v} + ${v}`,
    `${v} < ${pick(VARS)}`, `sameTerm(${v}, ${pick(VARS)})`, `UCASE(${v}) = "ALICE"`, `${v} IN (1, "Bob", ${EX.length > 0 ? `<${EX}city/Tokyo>` : '1'})`,
    `COALESCE(${v}, 0) >= 0`, `IF(bound(${v}), true, false)`, `YEAR(${v}) > 2000`, `STRBEFORE(${v}, "b") = "a "`,
  ]);
  if (d < 2 && chance(0.3)) return `(${expr(d + 1)} ${pick(['&&', '||'])} ${expr(d + 1)})`;
  // no negation: Oxigraph makes < on IRIs false where the spec makes it an error, which only shows under !
  return leaf();
};
// No OPTIONAL or MINUS inside EXISTS: SPARQL 1.1 substitutes the outer solution into the pattern, which leaves open what
// they mean there for an outer variable (an open issue of the spec); Oxigraph and this library differ there.
const group = (d = 0, inExists = false) => {
  const parts = Array.from({ length: 1 + Math.floor(rnd() * 3) }, triple);
  if (d < 2 && !inExists && chance(0.35)) parts.push(`OPTIONAL { ${group(d + 1)} }`);
  if (d < 2 && chance(0.15)) parts.push(`{ ${group(d + 1, inExists)} } UNION { ${group(d + 1, inExists)} }`);
  if (d < 2 && !inExists && chance(0.1)) parts.push(`MINUS { ${group(d + 1, inExists)} }`);
  if (d < 2 && chance(0.1)) parts.push(`FILTER ${pick(['EXISTS', 'NOT EXISTS'])} { ${group(d + 1, true)} }`);
  if (chance(0.15)) parts.push(`FILTER (!bound(${pick(VARS)}))`);
  if (chance(0.35)) parts.push(`FILTER (${expr()})`);
  if (chance(0.15)) parts.push(`BIND (${pick(['STR(?a)', '?x + 1', 'LCASE(?b)', 'CONCAT(STR(?a), "-")', 'ABS(?y)', 'DATATYPE(?c)'])} AS ?z${d})`);
  return parts.join(' ');
};
const query = () => {
  const where = group();
  const used = [...new Set(where.match(/\?[a-z][a-z0-9]*/g) ?? [])];
  const prefix = `PREFIX ex: <${EX}> PREFIX xsd: <${XSD}>\n`;
  if (chance(0.1)) return `${prefix}ASK { ${where} }`;
  if (chance(0.25) && used.length) {
    const k = pick(used), v = pick(used);
    // no MIN and MAX: the order between literals of different types is up to the implementation
    const agg = pick([`COUNT(*)`, `COUNT(${v})`, `COUNT(DISTINCT ${v})`, `SUM(${v})`, `AVG(${v})`]);
    return `${prefix}SELECT ${chance(0.6) ? k : ''} (${agg} AS ?agg) WHERE { ${where} } ${chance(0.6) ? `GROUP BY ${k}` : ''}`.replace(/SELECT  \(/, 'SELECT (')
      .replace(/^(.*SELECT) (\?\w+) (\(.*\)) WHERE (.*) $/s, (m0, s1, kk, a1, w) => (w.includes('GROUP BY') ? m0 : `${s1} ${a1} WHERE ${w}`));
  }
  return `${prefix}SELECT ${chance(0.3) ? 'DISTINCT ' : ''}* WHERE { ${where} }`;
};

// ---------- compare ----------
const fromOx = t => (t.termType === 'NamedNode' ? namedNode(t.value) : t.termType === 'BlankNode' ? blankNode(t.value)
  : literal(t.value, t.language || (t.datatype.value === XSD + 'string' ? undefined : namedNode(t.datatype.value))));

const failures = [];
let total = 0, compared = 0, unsupported = 0, skipped = 0;
for (let round = 0; round < rounds; round++) {
  rnd = prng(seed0 * 100003 + round);
  if (process.env.ROUND && round !== Number(process.env.ROUND)) continue;
  if (process.env.SLOW) console.error('round', round);
  const rows = makeRows();
  const db = await openDb();
  await createTables(db, rows);
  // the same rows for Squirreling, with dates as JavaScript dates
  const tables = { person: rows.person.map(p => ({ ...p, born: p.born && new Date(p.born), seen: p.seen && new Date(`${p.seen.replace(' ', 'T')}Z`) })), knows: rowSource(['a', 'b'], () => rows.knows) };
  const branches = compileMapping(MAPPING, { columns: await tableColumns(db, MAPPING), keys: t => (t === 'person' ? ['id'] : null) });
  const store = new oxigraph.Store();
const quads = quadsOf(rows);
  setConstants(quads);
  store.load(nquads(quads), { format: 'application/n-quads' });
  for (let i = 0; i < 20; i++) {
    const q = process.env.QUERY ?? query();
    total++;
    let expected;
    try { expected = store.query(q); } catch { skipped++; continue; }
    let tr;
    try { tr = translate(q, branches, { dialect }); } catch (e) { if (e instanceof Unsupported) { unsupported++; continue; } failures.push({ q, error: String(e) }); continue; }
    let got;
    if (process.env.SHOWQ) console.error('Q', q, process.env.SHOWQ === 'sql' ? tr.sql : '');
    const t0 = performance.now();
    try { got = dialect === 'squirreling' ? await run(engine, tr, tables) : (await db.runAndReadAll(tr.sql)).getRowObjectsJson(); } catch (e) { if (e instanceof Unsupported) { unsupported++; continue; } failures.push({ q, error: String(e.message).split('\n')[0] }); continue; }
    compared++;
    if (process.env.SLOW && performance.now() - t0 > Number(process.env.SLOW)) console.error('slow', round, Math.round(performance.now() - t0), q);
    if (tr.form === 'ASK') {
      if (Boolean(got[0]?.ask) !== expected) failures.push({ q, got: Boolean(got[0]?.ask), expected });
      continue;
    }
    const bn = blankNamer(), bn2 = blankNamer();
    // Oxigraph keeps numbers as values and forgets the lexical form ("1.5E0"^^xsd:double reads back as "1.5"),
    // so a string made from a double (STR, CONCAT) is compared as the number it spells
    const plain = t => (t?.termType === 'Literal' && t.datatype.value === XSD + 'string' ? literal(t.value.replace(/-?\d\.\d+E-?\d+/g, m => String(Number(m)))) : t);
    const ours = got.map(r => Object.fromEntries(tr.vars.map(v => [v, plain(toTerm(r[v], r[`${v}__t`], bn))])));
    const theirs = [...expected].map(b => Object.fromEntries([...b.keys()].map(k => [k, plain((t => (t.termType === 'BlankNode' ? blankNode(bn2(t.value)) : t))(fromOx(b.get(k))))])));
    // canonicalization gives up on some answers with many look-alike blank nodes: both sides then get the weaker comparison
    const both = weak => Promise.all([solutions(ours, weak), solutions(theirs, weak)]);
    const [g, e] = await both(false).catch(() => both(true));
    if (g.length !== e.length || g.some((x, j) => x !== e[j])) failures.push({ round, q, got: ours.length, expected: theirs.length, missing: e.filter(x => !g.includes(x)).slice(0, 3), extra: g.filter(x => !e.includes(x)).slice(0, 3) });
  }
}
console.log(`queries ${total}, compared ${compared}, unsupported ${unsupported}, rejected by Oxigraph ${skipped}, failures ${failures.length}`);
for (const f of failures.slice(0, 5)) console.log(JSON.stringify(f, null, 1));
await writeFile(path.resolve(import.meta.dirname, dialect === 'duckdb' ? 'differential-results.json' : 'differential-results-squirreling.json'), JSON.stringify({ total, compared, unsupported, skipped, failures }, null, 1));
process.exitCode = failures.length ? 1 : 0;
