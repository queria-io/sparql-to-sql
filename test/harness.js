// Shared helpers for the conformance tests: run a translated query in DuckDB and compare RDF results
import { DuckDBInstance } from '@duckdb/node-api';
import { DataFactory, Writer } from 'n3';
import canonize from 'rdf-canonize';
import { compileMapping, mappingTables, translate } from '../src/index.js';

const { namedNode, literal, blankNode, quad, defaultGraph } = DataFactory;
const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';

// a row's term columns -> RDF/JS term
export const toTerm = (value, tag, bnodes) => (value == null ? null
  : tag === 'I' ? namedNode(value)
  : tag === 'B' ? blankNode(bnodes(value))
  : tag.startsWith('@') ? literal(value, tag.slice(1))
  : literal(value, tag === XSD_STRING ? undefined : namedNode(tag)));

export const blankNamer = () => {
  const names = new Map();
  return v => { if (!names.has(v)) names.set(v, `b${names.size}`); return names.get(v); };
};

export const nquads = quads => new Writer({ format: 'N-Quads' }).quadsToString(quads);
export const canonical = async text => (await canonize.canonize(text, { algorithm: 'RDFC-1.0', inputFormat: 'application/n-quads', format: 'application/n-quads', maxWorkFactor: 3 }))
  .split('\n').filter(Boolean).sort();

export const openDb = async () => (await DuckDBInstance.create(':memory:')).connect();

// columns of every logical table of a mapping
export const tableColumns = async (db, turtle) => {
  const cols = new Map();
  for (const t of mappingTables(turtle)) {
    // describe a query itself: SELECT * FROM (query) would rename duplicate columns
    const rows = (await db.runAndReadAll(t.startsWith('(') ? `DESCRIBE ${t.slice(1, -1)}` : `DESCRIBE SELECT * FROM ${t}`)).getRowObjectsJson();
    cols.set(t, rows.map(r => ({ name: r.column_name, type: r.column_type })));
  }
  return t => cols.get(t);
};

// every quad an R2RML mapping produces, read back through SPARQL
export const dump = async (db, turtle, options = {}) => {
  const branches = compileMapping(turtle, { columns: await tableColumns(db, turtle), ...options });
  const q = 'SELECT ?s ?p ?o ?g WHERE { { ?s ?p ?o } UNION { GRAPH ?g { ?s ?p ?o } } }';
  const tr = translate(q, branches, options);
  const rows = (await db.runAndReadAll(tr.sql)).getRowObjectsJson();
  const bn = blankNamer();
  return rows.map(r => quad(toTerm(r.s, r.s__t, bn), toTerm(r.p, r.p__t, bn), toTerm(r.o, r.o__t, bn), r.g == null ? defaultGraph() : toTerm(r.g, r.g__t, bn)));
};

// A computed number is a value: SPARQL fixes its datatype but not its lexical form ("2.5E0" and "2.5" are the same xsd:double).
// So numbers are compared in a canonical form of their datatype; every other term is compared as it is.
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const canonicalNumber = (v, dt) => {
  try {
    if (dt === XSD + 'integer') return BigInt(v.trim().replace(/^\+/, '')).toString();
    if (dt === XSD + 'decimal') {
      const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(v.trim());
      if (!m) return v;
      const int = m[2].replace(/^0+(?=\d)/, '') || '0', frac = (m[3] ?? '').replace(/0+$/, '') || '0';
      // division and AVG are computed as doubles, so a long fraction is compared to 15 significant digits
      if (frac.length > 12) return String(Number(Number(v).toPrecision(15)));
      return `${m[1] === '-' && (int !== '0' || frac !== '0') ? '-' : ''}${int}.${frac}`;
    }
    if (dt === XSD + 'double' || dt === XSD + 'float') {
      const n = Number(v.trim().replace(/^\+/, '').replace(/^(-?)INF$/, '$1Infinity'));
      // 15 significant digits: the last bits of a computed double depend on the order of the additions
      return Number.isNaN(n) && !/^NaN$/.test(v.trim()) ? v : String(Number((dt === XSD + 'float' ? Math.fround(n) : n).toPrecision(15)));
    }
  } catch { return v; }
  return v;
};
const normal = t => (t?.termType === 'Literal' && [XSD + 'integer', XSD + 'decimal', XSD + 'double', XSD + 'float'].includes(t.datatype.value)
  ? literal(canonicalNumber(t.value, t.datatype.value), t.datatype) : t);

// solutions -> canonical N-Quads lines (each solution is a blank node with one triple per bound variable)
export const solutions = async (rows, weak = false) => {
  // without blank nodes in the values, each solution is its own sorted line: no canonicalization needed
  // (which gets very slow for thousands of solutions that look alike)
  // Past a few hundred solutions with blank nodes, canonicalization takes minutes: compare with every blank node
  // replaced by the same token (a weaker check, which still catches missing, extra and wrong values)
  const big = weak || rows.length > 300;
  if (big || !rows.some(r => Object.values(r).some(t => t?.termType === 'BlankNode'))) {
    rows = big ? rows.map(r => Object.fromEntries(Object.entries(r).map(([k, t]) => [k, t?.termType === 'BlankNode' ? blankNode('b') : t]))) : rows;
    return rows.map(r => Object.entries(r).filter(([, t]) => t).map(([k, t]) => `${k}=${nquads([quad(blankNode('s'), namedNode('urn:v'), normal(t))]).trim()}`).sort().join(' ')).sort();
  }
  const bn = blankNamer();
  return canonical(nquads(rows.flatMap((r, i) => {
    const row = blankNode(`row${i}`);
    return Object.entries(r).filter(([, t]) => t).map(([k, t]) => quad(row, namedNode(`urn:var:${k}`), normal(t)));
  }).map(q => (q.object.termType === 'BlankNode' ? quad(q.subject, q.predicate, blankNode(bn(q.object.value))) : q))));
};

