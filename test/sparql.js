// W3C SPARQL 1.1 query evaluation tests: https://github.com/w3c/rdf-tests (sparql/sparql11)
// The test data is RDF, so each test's dataset is stored in tables and described with a generated R2RML mapping:
// one table per kind of triple (subject kind, object kind and datatype or language, default or named graph).
// Results are compared as multisets of solutions, with blank nodes up to renaming.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Parser, DataFactory } from 'n3';
import { RdfXmlParser } from 'rdfxml-streaming-parser';
import { compileMapping, translate, Unsupported } from '../src/index.js';
import * as engine from 'squirreling';
import { run } from '../src/squirreling.js';
import { openDb, tableColumns, toTerm, blankNamer, nquads, canonical, solutions } from './harness.js';

// node test/sparql.js [sparql11|sparql10] [squirreling] [name filter]
const dialect = process.argv.includes('squirreling') ? 'squirreling' : 'duckdb';
const suite = ['sparql10', 'sparql11'].includes(process.argv[2]) ? process.argv[2] : 'sparql11';
const root = path.resolve(import.meta.dirname, 'w3c/rdf-tests/sparql', suite);
const WEB = `https://w3c.github.io/rdf-tests/sparql/${suite}/`;
const MF = 'http://www.w3.org/2001/sw/DataAccess/tests/test-manifest#', QT = 'http://www.w3.org/2001/sw/DataAccess/tests/test-query#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#', XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';
const { namedNode, blankNode, literal, quad } = DataFactory;
const only = process.argv.slice(2).find(a => !['sparql10', 'sparql11', 'squirreling'].includes(a));

const fileOf = iri => path.join(root, iri.slice(WEB.length));
const parseRdf = async (iri, prefix) => {
  const text = await readFile(fileOf(iri), 'utf8');
  if (!iri.endsWith('.rdf')) return new Parser({ baseIRI: iri, blankNodePrefix: prefix }).parse(text);
  const quads = [];
  const p = new RdfXmlParser({ baseIRI: iri, dataFactory: { ...DataFactory, blankNode: v => DataFactory.blankNode(`${prefix}${v ?? quads.length}`) } });
  await new Promise((resolve, reject) => { p.on('data', q => quads.push(q)).on('error', reject).on('end', resolve); p.end(text); });
  return quads;
};

// result sets written in RDF (http://www.w3.org/2001/sw/DataAccess/tests/result-set#)
const RS = 'http://www.w3.org/2001/sw/DataAccess/tests/result-set#';
const readRdfResults = quads => {
  const objs = (s, p) => quads.filter(q => q.subject.equals(s) && q.predicate.value === RS + p).map(q => q.object);
  const set = quads.find(q => q.predicate.value === RDF + 'type' && q.object.value === RS + 'ResultSet')?.subject;
  const b = objs(set, 'boolean')[0];
  if (b) return { boolean: b.value === 'true' };
  const asJson = t => (t.termType === 'NamedNode' ? { type: 'uri', value: t.value } : t.termType === 'BlankNode' ? { type: 'bnode', value: t.value }
    : { type: 'literal', value: t.value, lang: t.language || undefined, datatype: t.datatype?.value });
  return { rows: objs(set, 'solution').map(sol => Object.fromEntries(objs(sol, 'binding').map(bd => [objs(bd, 'variable')[0].value, asJson(objs(bd, 'value')[0])]))) };
};

// ---------- dataset -> tables + R2RML ----------
const sqlLit = s => `'${String(s).replaceAll("'", "''")}'`;
const shapeOf = (q, graph) => {
  const o = q.object;
  const obj = o.termType === 'Literal' ? (o.language ? `@${o.language}` : `^${o.datatype.value}`) : o.termType;
  return JSON.stringify([q.subject.termType, obj, Boolean(graph)]);
};
const load = async (db, graphs, tables) => {
  const shapes = new Map();
  for (const { quads, graph } of graphs) for (const q of quads) {
    const k = shapeOf(q, graph);
    if (!shapes.has(k)) shapes.set(k, []);
    shapes.get(k).push([q.subject.value, q.predicate.value, q.object.value, graph ?? null]);
  }
  const maps = [];
  let i = 0;
  for (const [k, rows] of shapes) {
    const [sKind, obj] = JSON.parse(k), named = JSON.parse(k)[2];
    const t = `t${++i}`;
    await db.run(`CREATE TABLE ${t} (s VARCHAR, p VARCHAR, o VARCHAR, g VARCHAR)`);
    await db.run(`INSERT INTO ${t} VALUES ${rows.map(r => `(${r.map(v => (v === null ? 'NULL' : sqlLit(v))).join(', ')})`).join(', ')}`);
    tables[t] = rows.map(([s, p, o, g]) => ({ s, p, o, g }));
    const termType = kind => ({ NamedNode: 'rr:IRI', BlankNode: 'rr:BlankNode' }[kind]);
    const om = obj.startsWith('@') ? `rr:column "o"; rr:language "${obj.slice(1)}"`
      : obj.startsWith('^') ? `rr:column "o"; rr:datatype <${obj.slice(1)}>` : `rr:column "o"; rr:termType ${termType(obj)}`;
    maps.push(`<#${t}> rr:logicalTable [ rr:tableName "${t}" ];
  rr:subjectMap [ rr:column "s"; rr:termType ${termType(sKind)}${named ? '; rr:graphMap [ rr:column "g" ]' : ''} ];
  rr:predicateObjectMap [ rr:predicateMap [ rr:column "p" ]; rr:objectMap [ ${om} ] ].`);
  }
  return `@prefix rr: <http://www.w3.org/ns/r2rml#> .\n${maps.join('\n')}\n`;
};

// ---------- expected results ----------
const unxml = s => s.replace(/&(lt|gt|amp|quot|apos|#x[0-9a-fA-F]+|#\d+);/g, (_, e) => ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[e]
  ?? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))));
const attr = (s, name) => { const m = new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(s); return m ? unxml(m[2] ?? m[3]) : undefined; };
const readSrx = text => {
  const b = /<boolean>\s*(true|false)\s*<\/boolean>/.exec(text);
  if (b) return { boolean: b[1] === 'true' };
  const rows = [...text.matchAll(/<result>([\s\S]*?)<\/result>|<result\s*\/>/g)].map(([, body = '']) => Object.fromEntries(
    [...body.matchAll(/<binding\s+name\s*=\s*["']([^"']+)["']\s*>\s*([\s\S]*?)\s*<\/binding>/g)].map(([, name, v]) => {
      const uri = /^<uri>([\s\S]*)<\/uri>$/.exec(v), bnode = /^<bnode>([\s\S]*)<\/bnode>$/.exec(v);
      const litm = /^<literal([^>]*)>([\s\S]*)<\/literal>$|^<literal([^>]*)\/>$/.exec(v);
      return [name, uri ? { type: 'uri', value: unxml(uri[1]) } : bnode ? { type: 'bnode', value: unxml(bnode[1]) }
        : { type: 'literal', value: unxml(litm[2] ?? ''), lang: attr(litm[1] ?? litm[3], 'xml:lang'), datatype: attr(litm[1] ?? litm[3], 'datatype') }];
    })));
  return { rows };
};
const readSrj = text => {
  const j = JSON.parse(text);
  if ('boolean' in j) return { boolean: j.boolean };
  return { rows: j.results.bindings.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k,
    { type: v.type === 'typed-literal' ? 'literal' : v.type, value: v.value, lang: v['xml:lang'], datatype: v.datatype }]))) };
};
const jsonTerm = (v, bn) => (v.type === 'uri' ? namedNode(v.value) : v.type === 'bnode' ? blankNode(bn(v.value))
  : literal(v.value, v.lang ? v.lang.toLowerCase() : v.datatype && v.datatype !== XSD_STRING ? namedNode(v.datatype) : undefined));

// ---------- tests ----------
const manifests = suite === 'sparql11'
  ? ['aggregates', 'bind', 'bindings', 'cast', 'exists', 'functions', 'grouping', 'negation', 'project-expression', 'property-path', 'subquery']
  : [...(await readFile(path.join(root, 'manifest-evaluation.ttl'), 'utf8')).matchAll(/<([a-z0-9-]+)\/manifest\.ttl>/g)].map(m => m[1]);
const results = [];
for (const dir of manifests) {
  const base = `${WEB}${dir}/manifest.ttl`;
  const m = await parseRdf(base, 'm');
  const val = (s, p) => m.find(q => q.subject.equals(s) && q.predicate.value === p)?.object;
  const vals = (s, p) => m.filter(q => q.subject.equals(s) && q.predicate.value === p).map(q => q.object);
  // the tests are the manifest's mf:entries list (some described tests are left out of it on purpose)
  const list = node => (!node || node.value === RDF + 'nil' ? [] : [val(node, RDF + 'first'), ...list(val(node, RDF + 'rest'))]);
  const isEval = t => m.some(q => q.subject.equals(t) && q.predicate.value === RDF + 'type' && q.object.value === MF + 'QueryEvaluationTest');
  const tests = list(m.find(q => q.predicate.value === MF + 'entries')?.object).filter(isEval);
  for (const t of tests) {
    const name = `${dir}/${val(t, MF + 'name')?.value ?? t.value.split('#').pop()}`;
    if (only && !name.includes(only)) continue;
    const action = val(t, MF + 'action'), result = val(t, MF + 'result')?.value;
    const queryIri = val(action, QT + 'query').value;
    let status, detail = '';
    try {
      if (!/\.(sr[xj]|ttl|rdf)$/.test(result ?? '')) throw new Unsupported(`result format ${path.extname(result ?? '')}`);
      const data = val(action, QT + 'data')?.value;
      // without qt:data, the dataset is what the query names with FROM and FROM NAMED
      const queryText = await readFile(fileOf(queryIri), 'utf8');
      const fromIris = data || vals(action, QT + 'graphData').length ? []
        : [...new Set([...queryText.matchAll(/FROM\s+(?:NAMED\s+)?<([^>]*)>/gi)].map(m => new URL(m[1], queryIri).href))];
      const graphs = [
        ...await Promise.all(fromIris.map(async (g, i) => ({ quads: await parseRdf(g, `f${i}`), graph: g }))),
        // a TriG file holds named graphs too
        ...(data ? (await parseRdf(data, 'd')).reduce((gs, q) => {
          const g = q.graph.termType === 'DefaultGraph' ? null : q.graph.value;
          (gs.find(x => x.graph === g) ?? gs[gs.push({ quads: [], graph: g }) - 1]).quads.push(q);
          return gs;
        }, []) : []),
        ...await Promise.all(vals(action, QT + 'graphData').map(async (g, i) => ({ quads: await parseRdf(g.value, `g${i}`), graph: g.value }))),
      ];
      const db = await openDb();
      const tables = {};
      const mapping = await load(db, graphs, tables);
      const branches = compileMapping(mapping, { columns: await tableColumns(db, mapping) });
      const tr = translate(queryText, branches, { baseIRI: queryIri, dialect });
      const rows = dialect === 'squirreling' ? await run(engine, tr, tables) : (await db.runAndReadAll(tr.sql)).getRowObjectsJson();
      const text = await readFile(fileOf(result), 'utf8');
      const expected = result.endsWith('.srx') ? readSrx(text) : result.endsWith('.srj') ? readSrj(text) : tr.form === 'CONSTRUCT' ? null : readRdfResults(await parseRdf(result, 'r'));
      if (tr.form === 'CONSTRUCT') {
        const bn = blankNamer();
        const got = rows.map(r => quad(toTerm(r.s, r.s__t, bn), toTerm(r.p, r.p__t, bn), toTerm(r.o, r.o__t, bn)));
        const [g, e] = [await canonical(nquads(got)), await canonical(nquads(await parseRdf(result, 'r')))];
        const missing = e.filter(x => !g.includes(x)), extra = g.filter(x => !e.includes(x));
        status = missing.length || extra.length ? 'fail' : 'pass';
        detail = status === 'fail' ? JSON.stringify({ missing: missing.slice(0, 2), extra: extra.slice(0, 2) }) : '';
      } else
      if (tr.form === 'ASK') {
        const got = Boolean(rows[0]?.ask);
        status = got === expected.boolean ? 'pass' : 'fail';
        detail = status === 'fail' ? `got ${got}` : '';
      } else {
        const bn = blankNamer(), bn2 = blankNamer();
        const got = rows.map(r => Object.fromEntries(tr.vars.map((v, i) => [v, toTerm(r[tr.columns[i]], r[`${tr.columns[i]}__t`], bn)])));
        const exp = expected.rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, jsonTerm(v, bn2)])));
        // REDUCED may drop any duplicates, so compare the distinct solutions
        const reduced = /\bREDUCED\b/i.test(queryText);
        const dedupe = rs => (reduced ? rs.filter((r, i) => rs.findIndex(x => JSON.stringify(x) === JSON.stringify(r)) === i) : rs);
        const [g, e] = [await solutions(dedupe(got)), await solutions(dedupe(exp))];
        const missing = e.filter(x => !g.includes(x)), extra = g.filter(x => !e.includes(x));
        status = missing.length || extra.length ? 'fail' : 'pass';
        if (status === 'fail') detail = `rows ${got.length}/${exp.length} ` + JSON.stringify({ missing: missing.slice(0, 2), extra: extra.slice(0, 2) });
      }
    } catch (err) {
      status = err instanceof Unsupported ? 'unsupported' : 'error';
      detail = String(err.message ?? err).split('\n')[0].slice(0, 200);
    }
    results.push({ name, status, detail });
    console.log(status.padEnd(11), name, status === 'pass' ? '' : detail);
  }
}
// what is known not to pass (see README.md)
const KNOWN = {
  sparql10: ['basic/Basic - Term 8', 'construct/dawg-construct-reification-1'],
  sparql11: ['functions/BNODE(str)', ...(dialect === 'duckdb' ? ['SHA384', 'SHA512'].flatMap(f => [`functions/${f}()`, `functions/${f}() on Unicode data`]) : [])],
}[suite];
const count = s => results.filter(r => r.status === s).length;
console.log(`\npass ${count('pass')} / ${results.length}, fail ${count('fail')}, error ${count('error')}, unsupported ${count('unsupported')}`);
if (!only) await writeFile(path.resolve(import.meta.dirname, dialect === 'duckdb' ? 'sparql-results.json' : 'sparql-results-squirreling.json'), JSON.stringify(results, null, 1));
const unexpected = results.filter(r => r.status !== 'pass' && !KNOWN.includes(r.name));
if (unexpected.length) console.log(`not known to fail: ${unexpected.map(r => r.name).join(', ')}`);
process.exitCode = unexpected.length || !results.length ? 1 : 0;
