// The Squirreling dialect: expressions, aggregates and lexical forms are JavaScript functions passed to the engine with
// the query, and a path closure is a table computed from its edges. Everything else is plain SQL.
import { Unsupported } from './errors.js';
import { AGGREGATES, aggregate, checkedIri, ebv, encodeUri, evaluator, isSupported, lexicalForm, resolveIri, sortNumber } from './terms.js';

const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';
const SELECTIVE = 8;
const lit = s => `'${String(s).replaceAll("'", "''")}'`;
const pair = (v, t) => (v == null || t == null ? undefined : { v: String(v), t });
const safe = s => (/^[A-Za-z0-9._~-]*$/.test(s) ? s : [...s].map(c => (c.codePointAt(0) > 127 ? c : encodeUri(c))).join(''));
const truth = b => (b === undefined ? null : b);

const BASE = {
  __iri_safe: v => (v == null ? null : safe(String(v))),
  __iri_checked: (v, base) => checkedIri(v, base),
  __iri_resolved: (v, base) => resolveIri(v, base),
  __lexical: (v, xsd) => lexicalForm(v, xsd),
  __number: (v, t) => sortNumber(v, t),
  __ebv: (v, t) => truth(ebv(pair(v, t))),
  // terms as one value, or null when none is bound
  __term: (...xs) => (xs.every(x => x == null) ? null : JSON.stringify(xs)),
};

export const squirreling = () => {
  const functions = Object.fromEntries(Object.entries(BASE).map(([n, apply]) => [n, { apply, arguments: { min: 0 } }]));
  const closures = {};
  let count = 0;
  const now = { v: new Date().toISOString(), t: 'http://www.w3.org/2001/XMLSchema#dateTime' };
  const define = apply => { const name = `__f${++count}`; functions[name] = { apply, arguments: { min: 0 } }; return name; };
  const term = (...xs) => `__term(${xs.flatMap(x => [x.v, x.t]).join(', ')})`;
  return {
    functions,
    closures,
    term,
    iriSafe: s => `__iri_safe(${s})`,
    checkedIri: (s, base) => `__iri_checked(${s}${base === undefined ? '' : `, ${lit(base)}`})`,
    resolveIri: (s, base) => `__iri_resolved(${s}, ${lit(base)})`,
    // The engine builds a join from the side with more conditions, and IS NOT NULL counts as much as an equality.
    // Saying an equality several times makes the side with the constant win
    selective: cond => (/ IS NOT NULL$/.test(cond) ? [cond] : Array(SELECTIVE).fill(cond)),
    lexical: (e, xsd) => (xsd === XSD_STRING ? e : `__lexical(${e}, ${lit(xsd)})`),
    sortNumber: e => `__number(${e.v}, ${e.t})`,
    ebv: e => `__ebv(${e.v}, ${e.t})`,
    count: n => ({ v: `CAST(${n} AS VARCHAR)`, t: "'http://www.w3.org/2001/XMLSchema#integer'" }),
    // leaf(e): the SQL of a variable or an aggregate ({ v, t, col }) or of an EXISTS ({ exists })
    expression: (e, leaf, { baseIRI, unsupported }) => {
      const args = [];
      const arg = sql => { const i = args.indexOf(sql); return i < 0 ? args.push(sql) - 1 : i; };
      const check = x => {
        if (x.termType || x.type === 'aggregate') return;
        if (x.type !== 'operation' && x.type !== 'functionCall') unsupported(`expression ${x.type}`);
        if (!isSupported(x)) unsupported(`function ${x.type === 'functionCall' ? x.function.value : x.operator}`);
        if (!/exists$/i.test(x.operator ?? '')) x.args.flat().forEach(check);
      };
      check(e);
      const f = evaluator(e, x => {
        if (x.type === 'operation' && x.operator === 'bound') {
          const r = leaf(x.args[0]), i = arg(r.col ?? r.v);
          return row => ({ v: String(row[i] != null), t: 'http://www.w3.org/2001/XMLSchema#boolean' });
        }
        const r = leaf(x);
        if (r.exists) { const i = arg(r.exists); return row => row[i]; }
        const [i, j] = [arg(r.v), arg(r.t)];
        return row => pair(row[i], row[j]);
      }, { baseIRI, now });
      const call = g => `${define((...row) => g(f(row)))}(${args.join(', ')})`;
      return {
        get v() { return call(x => x?.v ?? null); },
        get t() { return call(x => x?.t ?? null); },
        get ebv() { return call(x => truth(ebv(x))); },
      };
    },
    aggregate: (name, x, { distinct, separator }) => {
      if (!AGGREGATES.has(name)) return undefined;
      // COALESCE keeps an entry for a solution without a value
      const run = g => define(xs => g(aggregate(name, (xs ?? []).map(s => (s === '' ? undefined : pair(...JSON.parse(s)))), { distinct, separator })) ?? null);
      const all = `ARRAY_AGG(COALESCE(${term(x)}, ''))`;
      return { v: `${run(y => y?.v)}(${all})`, t: `${run(y => y?.t)}(${all})` };
    },
    closure: (edges, start) => { const name = `__closure${++count}`; closures[name] = { edges, start }; return name; },
  };
};

const key = (...xs) => JSON.stringify(xs);
// every pair that one or more steps connect, within one graph
const closureRows = (edges, start) => {
  const next = Map.groupBy(edges, e => key(e.x, e.xt, e.g));
  const starts = [...next.values()].map(es => es[0]).filter(e => !start || (e.x === start.v && e.xt === start.t));
  return starts.flatMap(({ x, xt, g, gt }) => {
    const seen = new Set(), rows = [], queue = [[x, xt]];
    while (queue.length) for (const { y, yt } of next.get(key(...queue.pop(), g)) ?? []) {
      const k = key(y, yt);
      if (!seen.has(k)) { seen.add(k); rows.push({ x, xt, y, yt, g, gt }); queue.push([y, yt]); }
    }
    return rows;
  });
};
const CLOSURE_COLUMNS = ['x', 'xt', 'y', 'yt', 'g', 'gt'];

/** A Squirreling data source over rows that are read once the engine asks for them */
export const rowSource = (columns, rows) => ({
  columns,
  scan: () => ({ appliedWhere: false, appliedLimitOffset: false, async *rows() {
    for (const row of await rows()) yield { columns, cells: Object.fromEntries(columns.map(c => [c, () => Promise.resolve(row[c])])) };
  } }),
});

/**
 * Run a query translated with { dialect: 'squirreling' }. engine is the squirreling module, tables its data sources.
 * Returns the rows, to pass to toSparqlJson.
 * Throws Unsupported where the engine cannot reach an outer variable used deep inside an EXISTS
 */
export const run = ({ executeSql, collect }, { sql, functions, closures }, tables, { signal } = {}) => {
  const all = { ...tables };
  const query = async text => {
    try { return await collect(executeSql({ tables: all, functions, query: text, ...(signal ? { signal } : {}) })); } catch (e) {
      if (/^Table "[a-z]+\d+" not found in "/.test(e.message)) throw new Unsupported('an outer variable this deep inside EXISTS');
      throw e;
    }
  };
  for (const [name, { edges, start }] of Object.entries(closures)) {
    let rows;
    all[name] = rowSource(CLOSURE_COLUMNS, () => (rows ??= query(edges).then(es => closureRows(es, start))));
  }
  return query(sql);
};
