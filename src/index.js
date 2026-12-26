// SPARQL -> SQL over R2RML mappings. Pure JS (sparqljs + n3), runs in Workers and browsers.
// The SQL targets DuckDB, or Squirreling with { dialect: 'squirreling' }. Every variable becomes two columns: "<v>" (lexical form) and "<v>__t" (term tag).
// Tag: 'I' = IRI, 'B' = blank node, '@<lang>' = language-tagged string, otherwise the datatype IRI.
import { Parser } from 'sparqljs';
import { Parser as TurtleParser } from 'n3';
import { Unsupported } from './errors.js';
import { squirreling } from './squirreling.js';

const RR = 'http://www.w3.org/ns/r2rml#';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const X = n => XSD + n;
const NUMERIC = ['integer', 'decimal', 'double', 'float', 'int', 'long', 'short', 'byte', 'nonNegativeInteger', 'positiveInteger',
  'negativeInteger', 'nonPositiveInteger', 'unsignedInt', 'unsignedLong', 'unsignedShort', 'unsignedByte'].map(X);
const INTEGERS = NUMERIC.filter(t => !['decimal', 'double', 'float'].map(X).includes(t));

export { Unsupported };
const unsupported = what => { throw new Unsupported(what); };

// ---------- SQL helpers ----------
// a NUL would end the statement early in DuckDB's C API
const noNul = s => (String(s).includes('\0') ? unsupported('a NUL character') : String(s));
const lit = s => `'${noNul(s).replaceAll("'", "''")}'`;
const qid = s => `"${noNul(s).replaceAll('"', '""')}"`;
const col = (alias, name) => `${alias}.${qid(name)}`;
const V = v => qid(v), T = v => qid(v + '__t');
const inList = xs => xs.map(lit).join(', ');
let aliasCounter = 0;
let currentCtx;
// the SQL dialect of the query being translated: null for DuckDB, otherwise the object made in squirreling.js
let dialect = null;
const NULL_TEXT = () => (dialect ? 'NULL' : 'NULL::VARCHAR');
let maxSqlLength = Infinity;
const checkSize = s => (s.length > maxSqlLength ? unsupported(`a query that needs more than ${maxSqlLength} characters of SQL`) : s);
const fresh = p => `${p}${++aliasCounter}`;

// ---------- mapping ----------
export class MappingError extends Error {}
const invalid = what => { throw new MappingError(what); };

const sqlTypeToXsd = t => {
  const u = t.toUpperCase();
  return /^(TINYINT|SMALLINT|INTEGER|INT|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT)/.test(u) ? X('integer')
    : /^(DECIMAL|NUMERIC)/.test(u) ? X('decimal')
    : /^(DOUBLE|FLOAT|REAL)/.test(u) ? X('double')
    : u === 'BOOLEAN' ? X('boolean')
    : u === 'DATE' ? X('date')
    : /^TIME(\(|$| WITH)/.test(u) ? X('time')
    : /^TIMESTAMP/.test(u) ? X('dateTime')
    : /^(BLOB|BYTEA|VARBINARY|BINARY)/.test(u) ? X('hexBinary')
    : X('string');
};

// {col} parts keep the column reference as written ("Name" is delimited, Name is regular)
const parseTemplate = t => [...t.matchAll(/\{((?:[^{}\\]|\\.)*)\}|((?:[^{}\\]|\\.)+)/g)]
  .map(([, c, s]) => (c !== undefined ? { ref: c.replace(/\\(.)/g, '$1') } : { str: s.replace(/\\(.)/g, '$1') }));

const sqlOf = q => `(${q.trim().replace(/;$/, '')})`;

// Logical tables of an R2RML mapping (to look up their columns before compiling)
export const mappingTables = turtle => {
  const quads = new TurtleParser().parse(turtle);
  return [...new Set(quads.filter(q => q.predicate.value === RR + 'sqlQuery' || q.predicate.value === RR + 'tableName')
    .map(q => (q.predicate.value === RR + 'sqlQuery' ? sqlOf(q.object.value) : q.object.value)))];
};

const SQL_VERSIONS = ['SQL2008', 'Oracle', 'MySQL', 'MSSQLServer', 'HSQLDB', 'PostgreSQL', 'DB2', 'Informix', 'Ingres', 'Progress',
  'SybaseASE', 'SybaseSQLAnywhere', 'Virtuoso', 'Firebird'].map(v => RR + v);
// BCP 47: a 2-3 letter primary language subtag (longer ones are not registered), or a private-use or grandfathered tag
const LANGUAGE = /^([a-zA-Z]{2,3}|[xXiI])(-[a-zA-Z0-9]{1,8})*$/;
const ABSOLUTE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

// IRI templates with one column are kept raw (just the column value) until they must be shown or compared
// with another kind of IRI. Tag '<n' marks a raw value of template n ('<' cannot start an IRI or a language tag).
const isRaw = tag => tag.startsWith('<');
const RAW = new Map();
const rawId = (prefix, suffix, type) => {
  const k = [prefix, suffix, type].join('\u0000');
  if (!RAW.has(k)) RAW.set(k, { id: RAW.size + 1, prefix, suffix, type });
  return RAW.get(k).id;
};
const rawOf = id => [...RAW.values()].find(r => r.id === id);

// R2RML (Turtle) -> branches: one per (triples map, predicate, object map, graph), plus rdf:type branches for rr:class.
// options.columns(table) -> [{ name, type }] lets the compiler check column references and pick literal types.
// options.identifiers: how a column reference matches a column name. 'insensitive' (default) ignores case, like DuckDB.
// 'lower' and 'upper' fold a regular identifier (Name) to lower or upper case and match a delimited one ("Name") exactly,
// as PostgreSQL (or DuckDB with preserve_identifier_case = false) and SQL:2008 do.
// options.keys(table) -> column names that identify a row and are never NULL (a primary key), to skip DISTINCT. options.baseIRI resolves relative IRIs.
export const compileMapping = (turtle, { columns = () => undefined, keys = () => null, baseIRI, identifiers = 'insensitive' } = {}) => {
  const quads = new TurtleParser({ baseIRI }).parse(turtle);
  const objs = (s, p) => quads.filter(q => q.subject.equals(s) && q.predicate.value === RR + p).map(q => q.object);
  const one = (s, p) => {
    const xs = objs(s, p);
    if (xs.length > 1) invalid(`more than one rr:${p}`);
    return xs[0];
  };
  const isMap = s => quads.some(q => q.subject.equals(s) && [RR + 'logicalTable', RR + 'subjectMap', RR + 'subject'].includes(q.predicate.value))
    || quads.some(q => q.subject.equals(s) && q.predicate.value === RDF_TYPE && q.object.value === RR + 'TriplesMap');
  const maps = quads.map(q => q.subject).filter((m, i, xs) => xs.findIndex(x => x.equals(m)) === i).filter(isMap);

  const tableOf = m => {
    const lt = one(m, 'logicalTable') ?? invalid('triples map without rr:logicalTable');
    const q = one(lt, 'sqlQuery'), name = one(lt, 'tableName');
    if (Boolean(q) === Boolean(name)) invalid('a logical table needs exactly one of rr:tableName and rr:sqlQuery');
    for (const v of objs(lt, 'sqlVersion')) if (!SQL_VERSIONS.includes(v.value)) invalid(`unknown SQL version ${v.value}`);
    return q ? sqlOf(q.value) : name.value;
  };
  // column reference -> { name, type } as the table has it
  const column = (table, ref) => {
    const delimited = /^".*"$/.test(ref);
    const name = delimited ? ref.slice(1, -1).replaceAll('""', '"') : ref;
    const cols = columns(table);
    if (!cols) return { name, type: 'VARCHAR' };
    const fold = { lower: x => x.toLowerCase(), upper: x => x.toUpperCase() }[identifiers];
    const hits = cols.filter(c => (fold ? c.name === (delimited ? name : fold(name)) : c.name.toLowerCase() === name.toLowerCase()));
    if (!hits.length) invalid(`no column ${ref} in ${table}`);
    if (hits.length > 1) invalid(`column ${ref} is ambiguous in ${table}`);
    return hits[0];
  };

  const termMap = (node, table, role) => {
    const constant = one(node, 'constant'), template = one(node, 'template'), columnRef = one(node, 'column');
    if ([constant, template, columnRef].filter(Boolean).length !== 1) invalid(`a ${role} map needs exactly one of rr:constant, rr:column and rr:template`);
    const termType = one(node, 'termType')?.value.replace(RR, '');
    const datatype = one(node, 'datatype')?.value, language = one(node, 'language')?.value;
    const kind = termType ?? (constant ? (constant.termType === 'Literal' ? 'Literal' : 'IRI')
      : role === 'object' && (columnRef || datatype || language) ? 'Literal' : 'IRI');
    if (!['IRI', 'BlankNode', 'Literal'].includes(kind)) invalid(`unknown term type ${kind}`);
    const allowed = { subject: ['IRI', 'BlankNode'], predicate: ['IRI'], graph: ['IRI'], object: ['IRI', 'BlankNode', 'Literal'] }[role];
    if (!allowed.includes(kind)) invalid(`a ${role} map cannot make a ${kind}`);
    if ((datatype || language) && kind !== 'Literal') invalid('rr:datatype and rr:language need a literal');
    if (datatype && language) invalid('rr:datatype and rr:language together');
    if (language && !LANGUAGE.test(language)) invalid(`invalid language tag ${language}`);
    if (constant) {
      const tag = kind === 'IRI' ? 'I' : constant.language ? '@' + constant.language.toLowerCase() : constant.datatype.value;
      return { constant: constant.value, tag };
    }
    const parts = template ? parseTemplate(template.value).map(p => (p.ref !== undefined ? { ...p, ...column(table, p.ref) } : p)) : null;
    const cols = parts ? parts.filter(p => p.ref !== undefined) : [column(table, columnRef.value)];
    const tag = kind === 'IRI' ? 'I' : kind === 'BlankNode' ? 'B' : language ? '@' + language.toLowerCase()
      : datatype ?? (columnRef ? sqlTypeToXsd(cols[0].type) : X('string'));
    const types = Object.fromEntries(cols.map(c => [c.name, c.type]));
    const tm = parts ? { template: parts.map(p => (p.ref !== undefined ? { col: p.name } : p)), tag, types } : { column: cols[0].name, tag, types };
    // relative IRIs are resolved against the base IRI by concatenation
    if (kind === 'IRI') {
      const head = parts?.[0]?.str ?? '';
      tm.base = ABSOLUTE.test(head) ? undefined : baseIRI;
      if (parts && tm.base !== undefined && head) { tm.template = [{ str: tm.base + head }, ...tm.template.slice(1)]; tm.base = undefined; }
    }
    const at = tm.template?.findIndex(p => p.col) ?? -1;
    if (tm.template && tag === 'I' && tm.base === undefined && cols.length === 1 && at <= 1 && tm.template.length - at <= 2) {
      const str = p => p?.str ?? '';
      if (['integer', 'string', 'date'].map(X).includes(sqlTypeToXsd(cols[0].type)) && !/^CHAR/i.test(cols[0].type)) tm.raw = rawId(at === 1 ? str(tm.template[0]) : '', str(tm.template[at + 1]), cols[0].type);
    }
    return tm;
  };
  const shortcut = (node, p, role, table) => {
    const tms = objs(node, p + 'Map').map(n => termMap(n, table, role));
    const consts = objs(node, p).map(c => (c.termType === 'Literal'
      ? (role === 'object' ? { constant: c.value, tag: c.language ? '@' + c.language.toLowerCase() : c.datatype.value } : invalid(`a ${role} cannot be a literal`))
      : { constant: c.value, tag: 'I' }));
    return [...consts, ...tms];
  };
  const inGraphs = (b, graphs) => (graphs.length ? graphs : [undefined])
    .map(g => (g?.constant === RR + 'defaultGraph' ? undefined : g))
    .filter((g, i, xs) => xs.findIndex(x => JSON.stringify(x) === JSON.stringify(g)) === i)
    .map(graph => ({ ...b, graph }));

  return maps.flatMap(m => {
    const table = tableOf(m);
    const key = keys(table);
    const subjects = [...objs(m, 'subjectMap'), ...objs(m, 'subject')];
    if (subjects.length !== 1) invalid('a triples map needs exactly one subject map');
    const sm = one(m, 'subjectMap');
    const subject = sm ? termMap(sm, table, 'subject') : shortcut(m, 'subject', 'subject', table)[0];
    const smGraphs = sm ? shortcut(sm, 'graph', 'graph', table) : [];
    const classes = (sm ? objs(sm, 'class') : []).flatMap(c => (c.termType === 'Literal' ? invalid('rr:class must be an IRI')
      : inGraphs({ table, key, subject, predicate: { constant: RDF_TYPE, tag: 'I' }, object: { constant: c.value, tag: 'I' } }, smGraphs)));
    const poms = objs(m, 'predicateObjectMap').flatMap(pom => {
      const preds = shortcut(pom, 'predicate', 'predicate', table);
      const objects = [...objs(pom, 'object').map(o => ({ constant: o.value, tag: o.termType === 'Literal' ? (o.language ? '@' + o.language.toLowerCase() : o.datatype.value) : 'I' })),
        ...objs(pom, 'objectMap').map(om => {
          const parent = one(om, 'parentTriplesMap');
          if (!parent) return termMap(om, table, 'object');
          if (!isMap(parent)) invalid('rr:parentTriplesMap is not a triples map');
          const parentTable = tableOf(parent);
          const joins = objs(om, 'joinCondition').map(j => ({
            child: column(table, (one(j, 'child') ?? invalid('join condition without rr:child')).value).name,
            parent: column(parentTable, (one(j, 'parent') ?? invalid('join condition without rr:parent')).value).name,
          }));
          if (!joins.length && parentTable !== table) invalid('a referencing object map on another logical table needs a join condition');
          const psm = one(parent, 'subjectMap');
          const ps = psm ? termMap(psm, parentTable, 'subject') : shortcut(parent, 'subject', 'subject', parentTable)[0];
          // same logical table and no join condition: the parent subject comes from the same row
          return joins.length ? { ...ps, parentTable, joins } : ps;
        })];
      if (!preds.length || !objects.length) invalid('a predicate-object map needs a predicate and an object');
      const graphs = [...smGraphs, ...shortcut(pom, 'graph', 'graph', table)];
      return preds.flatMap(predicate => objects.flatMap(object => inGraphs({ table, key, subject, predicate, object }, graphs)));
    });
    return [...classes, ...poms];
  });
};

// RDFS entailment by rewriting the mapping (like Ontop's T-mappings):
// rdfs:subClassOf, rdfs:subPropertyOf, rdfs:domain, rdfs:range; other triples of the ontology become constant facts
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#', OWL = 'http://www.w3.org/2002/07/owl#';
export const saturate = (branches, ontologyTurtle) => {
  const quads = new TurtleParser().parse(ontologyTurtle);
  const pairs = p => quads.filter(q => q.predicate.value === RDFS + p && q.object.termType === 'NamedNode').map(q => [q.subject.value, q.object.value]);
  const closure = edges => {
    const up = new Map();
    const reach = (x, seen = new Set()) => { for (const [a, b] of edges) if (a === x && !seen.has(b)) { seen.add(b); reach(b, seen); } return seen; };
    for (const [a] of edges) up.set(a, [...reach(a)]);
    return x => up.get(x) ?? [];
  };
  const superClasses = closure(pairs('subClassOf')), superProps = closure(pairs('subPropertyOf'));
  const domains = pairs('domain'), ranges = pairs('range').filter(([, c]) => !c.startsWith(XSD) && c !== RDFS + 'Literal');
  const typeBranch = (b, subject, c) => ({ table: b.table, subject, predicate: { constant: RDF_TYPE, tag: 'I' }, object: { constant: c, tag: 'I' } });
  const schemaPreds = [RDFS + 'subClassOf', RDFS + 'subPropertyOf', RDFS + 'domain', RDFS + 'range', RDFS + 'label', RDFS + 'comment'];
  const facts = quads.filter(q => !schemaPreds.includes(q.predicate.value) && !(q.predicate.value === RDF_TYPE && q.object.value.startsWith(OWL))
    && q.subject.termType === 'NamedNode')
    .map(q => ({ table: '(SELECT 1 AS one)', subject: { constant: q.subject.value, tag: 'I' }, predicate: { constant: q.predicate.value, tag: 'I' },
      object: { constant: q.object.value, tag: q.object.termType === 'NamedNode' ? 'I' : q.object.language ? '@' + q.object.language : q.object.datatype.value } }));
  const step = bs => bs.flatMap(b => {
    const p = b.predicate.constant;
    if (p === RDF_TYPE) return [b, ...superClasses(b.object.constant).map(c => typeBranch(b, b.subject, c))];
    const viaProps = superProps(p).map(q => ({ ...b, predicate: { constant: q, tag: 'I' } }));
    const props = [p, ...superProps(p)];
    const viaDomain = domains.filter(([x]) => props.includes(x)).flatMap(([, c]) => [c, ...superClasses(c)]).map(c => typeBranch(b, b.subject, c));
    const viaRange = b.object.tag === 'I' && !b.object.parentTable
      ? ranges.filter(([x]) => props.includes(x)).flatMap(([, c]) => [c, ...superClasses(c)]).map(c => typeBranch(b, b.object, c)) : [];
    return [b, ...viaProps, ...viaDomain, ...viaRange];
  });
  const all = step([...branches, ...facts]);
  const seen = new Set();
  return all.filter(b => { const k = JSON.stringify(b); return seen.has(k) ? false : seen.add(k); });
};

// ---------- term maps -> SQL ----------
// natural RDF lexical form of a SQL value (R2RML 10.2), from its SQL type
// (a column called m would win over a lambda parameter m in m.int, so parameters read as structs start with __)
const canonicalDouble = s => `(CASE WHEN ${s} IS NULL THEN NULL ELSE list_transform([${s}], lambda s:
  list_transform([regexp_extract(s, '^(-?)([0-9]*)\\.?([0-9]*)(?:e([-+]?[0-9]+))?$', ['sign', 'int', 'frac', 'exp'])], lambda __m:
  list_transform([ltrim(__m.int || __m.frac, '0')], lambda d:
  CASE WHEN rtrim(d, '0') = '' THEN '0.0E0'
    WHEN s IN ('inf', 'Infinity') THEN 'INF' WHEN s IN ('-inf', '-Infinity') THEN '-INF' WHEN s ILIKE 'nan' THEN 'NaN'
    ELSE __m.sign || left(rtrim(d, '0'), 1) || '.' || coalesce(nullif(substr(rtrim(d, '0'), 2), ''), '0') || 'E'
      || CAST(coalesce(TRY_CAST(nullif(__m.exp, '') AS INTEGER), 0) + length(__m.int) - 1 - (length(__m.int || __m.frac) - length(d)) AS VARCHAR) END
  )[1])[1])[1] END)`;
const canonicalDecimal = s => `(CASE WHEN ${s} LIKE '%.%' THEN regexp_replace(rtrim(${s}, '0'), '\\.$', '.0') ELSE ${s} END)`;
const lexical = (e, type = 'VARCHAR') => {
  if (dialect) return dialect.lexical(e, sqlTypeToXsd(type));
  const t = sqlTypeToXsd(type), s = `CAST(${e} AS VARCHAR)`;
  return t === X('double') ? canonicalDouble(s) : t === X('decimal') ? canonicalDecimal(s)
    : t === X('dateTime') ? `replace(${s}, ' ', 'T')` : t === X('hexBinary') ? `upper(hex(${e}))` : s;
};
// IRI-safe version of a string (R2RML 7.3): percent-encode ASCII characters other than unreserved ones
const iriSafe = s => dialect?.iriSafe(s) ?? `(CASE WHEN regexp_full_match(${s}, '[A-Za-z0-9._~-]*') THEN ${s} ELSE array_to_string(list_transform(string_split(${s}, ''),
  lambda c: CASE WHEN regexp_full_match(c, '[A-Za-z0-9._~-]') OR ord(c) > 127 THEN c ELSE url_encode(c) END), '') END)`;
const IRI_CHARS = '[^\\x00-\\x20<>"{}|^`\\\\]*';
// a column holding an IRI: resolve against the base and reject values that are not IRIs (a data error)
const checkedIri = (s, base) => {
  if (dialect) return dialect.checkedIri(s, base);
  const v = base === undefined ? s : `(CASE WHEN regexp_matches(${s}, '^[A-Za-z][A-Za-z0-9+.-]*:') THEN ${s} ELSE ${lit(base)} || ${s} END)`;
  return `(CASE WHEN ${v} IS NULL OR regexp_full_match(${v}, '[A-Za-z][A-Za-z0-9+.-]*:${IRI_CHARS}') THEN ${v} ELSE error('data error: not an IRI: ' || ${v}) END)`;
};
const templateIri = (s, base) => (base === undefined ? s : dialect ? dialect.resolveIri(s, base) : `(CASE WHEN regexp_matches(${s}, '^[A-Za-z][A-Za-z0-9+.-]*:') THEN ${s} ELSE ${lit(base)} || ${s} END)`);

const render = (tm, alias) => {
  if (tm.constant !== undefined) return lit(tm.constant);
  const value = c => lexical(col(alias, c), tm.types[c]);
  if (tm.column !== undefined) return tm.tag === 'I' ? checkedIri(value(tm.column), tm.base) : value(tm.column);
  const s = `(${tm.template.map(p => (p.str !== undefined ? lit(p.str) : tm.tag === 'I' ? iriSafe(value(p.col)) : value(p.col))).join(' || ')})`;
  return tm.tag === 'I' ? templateIri(s, tm.base) : s;
};
const columnsOf = tm => (tm.column !== undefined ? [tm.column] : tm.template ? tm.template.filter(p => p.col).map(p => p.col) : []);

// The string whose IRI-safe version is s, or undefined when no string has that version
const iriSafeJs = s => [...s].map(c => (/[A-Za-z0-9._~-]/.test(c) || c.codePointAt(0) > 127 ? c : '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))).join('');
const fromIriSafe = s => { try { const v = decodeURIComponent(s); return iriSafeJs(v) === s ? v : undefined; } catch { return undefined; } };

// The text at each column of a template, taking the first place where each literal part fits, or null.
// (A regular expression would backtrack: its time grows with a power of the number of columns.)
const splitByTemplate = (template, s) => {
  const values = [];
  let at = 0, open = false;
  for (const [i, p] of template.entries()) {
    if (p.str === undefined) { if (open) values.push(''); open = true; continue; }
    const last = i === template.length - 1;
    const found = !open ? (s.startsWith(p.str, at) ? at : -1) : last ? (s.endsWith(p.str) ? s.length - p.str.length : -1) : s.indexOf(p.str, at);
    if (found < at) return null;
    if (open) values.push(s.slice(at, found));
    at = found + p.str.length; open = false;
  }
  if (open) return [...values, s.slice(at)];
  return at === s.length ? values : null;
};

// Whether a term can be split into column values in one way only: between two columns there must be a character
// that an IRI-safe value never has ("{a}/{b}", but not "{a}-{b}")
const separable = tm => {
  const at = tm.template.flatMap((p, i) => (p.str === undefined ? [i] : []));
  return at.slice(1).every((i, k) => tm.tag === 'I' && tm.template.slice(at[k] + 1, i).some(p => /[^A-Za-z0-9._~%\x80-\uffff-]/.test(p.str)));
};

// Constant RDF term vs term map: false (never matches) or a list of SQL conditions
const matchConstant = (tm, term, alias) => {
  const tag = term.termType === 'NamedNode' ? 'I' : term.language ? '@' + term.language.toLowerCase() : term.datatype?.value ?? X('string');
  if (tag !== tm.tag) return false;
  if (tm.constant !== undefined) return tm.constant === term.value ? [] : false;
  // compare the column itself when it is text, so Parquet statistics can skip row groups
  // (sparqljs reads 2.5E0 as "2.5e0"; a SQL double is always written with E)
  const spelled = (c, v) => (sqlTypeToXsd(tm.types?.[c] ?? 'VARCHAR') === X('double') ? v.replace('e', 'E') : v);
  const eq = (c, v) => (/^VARCHAR/i.test(tm.types?.[c] ?? '') ? `${col(alias, c)} = ${lit(v)}` : `${lexical(col(alias, c), tm.types?.[c])} = ${lit(spelled(c, v))}`);
  if (tm.column !== undefined) return [tm.base === undefined ? eq(tm.column, term.value) : `${templateIri(lexical(col(alias, tm.column), tm.types[tm.column]), tm.base)} = ${lit(term.value)}`];
  if (tm.base !== undefined) return [`${render(tm, alias)} = ${lit(term.value)}`];
  // invert the template: literal parts must match, column parts become equalities
  const m = splitByTemplate(tm.template, term.value);
  if (!m) return false;
  if (!separable(tm)) return [`${render(tm, alias)} = ${lit(term.value)}`];
  const values = m.map(v => (tm.tag === 'I' ? fromIriSafe(v) : v));
  return values.includes(undefined) ? false : tm.template.filter(p => p.col).map((p, i) => eq(p.col, values[i]));
};

// Show a variable's value as a full term, whatever raw templates it may hold
const renderRef = (r, tags) => {
  const raws = [...(tags ?? [])].filter(isRaw);
  if (!raws.length) return r;
  const full = id => { const t = rawOf(Number(id.slice(1))); return `(${lit(t.prefix)} || ${iriSafe(r.v)} || ${lit(t.suffix)})`; };
  const plain = tags.size === raws.length;
  return {
    v: plain && raws.length === 1 ? full(raws[0]) : `(CASE ${r.t} ${raws.map(id => `WHEN ${lit(id)} THEN ${full(id)}`).join(' ')} ELSE ${r.v} END)`,
    t: `(CASE WHEN ${r.t} LIKE '<%' THEN 'I' ELSE ${r.t} END)`,
  };
};
const R_TAGS = new Set(['R']);
const sameRaw = (x, y) => x && y && x.size === 1 && y.size === 1 && [...x][0] === [...y][0] && isRaw([...x][0]);
const tagsOf = (R, v) => R.vars.get(v)?.tags ?? R_TAGS;
// Raw templates whose IRIs can never be equal: neither prefix starts the other
const rawDisjoint = (x, y) => { const [p, q] = [rawOf(Number(x.slice(1))).prefix, rawOf(Number(y.slice(1))).prefix]; return !p.startsWith(q) && !q.startsWith(p); };
// One side holds only raw template Tn and every other term on the other side can never equal such an IRI:
// the two can be compared on column values after checking the tag. Returns Tn, or null.
const narrowRaw = (x, y) => {
  const one = s => (s && s.size === 1 && isRaw([...s][0]) ? [...s][0] : null);
  const fits = (t, s) => [...s].every(u => u === t || (isRaw(u) ? rawDisjoint(t, u) : u !== 'I' && u !== 'R'));
  const t = one(x) ?? one(y);
  return t && fits(t, x) && fits(t, y) ? t : null;
};

// Two term maps that can never produce the same term
const disjointTM = (x, y) => {
  const kind = t => (t.tag === 'I' ? 'I' : t.tag);
  if (kind(x) !== kind(y)) return true;
  if (x.constant !== undefined && y.constant !== undefined) return x.constant !== y.constant;
  const fixed = t => (t.constant !== undefined ? [t.constant, ''] : t.template
    ? [t.template.slice(0, t.template.findIndex(p => p.col)).map(p => p.str).join(''), t.template.slice(t.template.findLastIndex(p => p.col) + 1).map(p => p.str).join('')] : ['', '']);
  const [px, sx] = fixed(x), [py, sy] = fixed(y);
  return !(px.startsWith(py) || py.startsWith(px)) || !(sx.endsWith(sy) || sy.endsWith(sx));
};
const disjointBranches = (a, b) => ['subject', 'predicate', 'object', 'graph'].some(k => a[k] && b[k] && disjointTM(a[k], b[k]));

// ---------- relations ----------
// A relation is { sql, vars: Map<name, { nullable }> } with columns "<v>" and "<v>__t" per var
const emptyRel = vars => ({ sql: `SELECT ${vars.length ? vars.map(v => `${NULL_TEXT()} AS ${V(v)}, ${NULL_TEXT()} AS ${T(v)}`).join(', ') : '1 AS "_"'} WHERE false`, vars: new Map(vars.map(v => [v, { nullable: false, tags: R_TAGS }])) });
const unitRel = () => ({ sql: 'SELECT 1 AS "_"', vars: new Map(), unit: true });
const selectList = (vars, f) => [...vars].map(v => f(v)).flat().join(', ') || '1 AS "_"';

// a one-column template's value as text. Squirreling moves join keys into the scan only when they are plain columns
const rawColumn = (c, tm) => (dialect ? dialect.lexical(c, sqlTypeToXsd(rawOf(Number(tm.raw)).type)) : `CAST(${c} AS VARCHAR)`);

// graph: undefined for the default graph, otherwise the GRAPH term (variable or IRI)
// dataset: the query's FROM (default) and FROM NAMED (named) IRIs, or undefined for the mapping's own dataset
const graphIn = (b, iris, alias) => {
  const cs = iris.map(i => matchConstant(b.graph, { termType: 'NamedNode', value: i.value }, alias)).filter(c => c !== false);
  return cs.length ? `(${cs.map(c => (c.length ? c.join(' AND ') : 'true')).join(' OR ')})` : false;
};
// known: variable -> raw template Tn that another pattern of the same BGP always binds it to;
// branches that can only give that variable other terms are left out
const triplePattern = (allBranches, tp0, graph, dataset, known = new Map()) => {
  // FROM: the default graph is the merge of the listed graphs
  const fromDefault = !graph && dataset?.default;
  const branches = allBranches.filter(b => (graph || fromDefault ? b.graph : !b.graph));
  const tp = graph ? { ...tp0, graph } : tp0;
  const pos = graph ? ['subject', 'predicate', 'object', 'graph'] : ['subject', 'predicate', 'object'];
  const varsIn = [...new Set(pos.map(k => tp[k]).filter(t => t.termType === 'Variable').map(t => t.value))];
  const used = [];
  const parts = branches.flatMap(b => {
    const a = 'c', pa = 'p';
    const aliasOf = k => (k === 'object' && b.object.parentTable ? pa : a);
    const conds = [];
    const restrict = graph ? dataset?.named : fromDefault ? dataset.default : undefined;
    if (restrict) {
      const c = graphIn(b, restrict, a);
      if (c === false) return [];
      conds.push(c);
    }
    for (const k of pos) {
      const tm = b[k], term = tp[k];
      if (term.termType === 'Variable') continue;
      const c = matchConstant(tm, term, aliasOf(k));
      if (c === false) return [];
      conds.push(...c);
    }
    const shown = k => ({ v: render(b[k], aliasOf(k)), t: lit(b[k].tag) });
    const exprOf = k => (b[k].raw ? { v: rawColumn(col(aliasOf(k), b[k].template.find(p => p.col).col), b[k]), t: lit('<' + b[k].raw), tag: '<' + b[k].raw }
      : { ...shown(k), tag: 'R' });
    const binding = new Map();
    for (const k of pos) {
      const term = tp[k];
      if (term.termType !== 'Variable') continue;
      const e = exprOf(k);
      if (binding.has(term.value)) {
        const prev = binding.get(term.value);
        conds.push(`${shown(prev.k).v} = ${shown(k).v} AND ${shown(prev.k).t} = ${shown(k).t}`);
      } else binding.set(term.value, { ...e, k });
    }
    for (const [v, e] of binding) {
      const n = known.get(v);
      if (n && e.tag !== n && (b[e.k].tag !== 'I' || (isRaw(e.tag) && rawDisjoint(e.tag, n)))) return [];
    }
    const notNull = [...columnsOf(b.subject).map(c => col(a, c)), ...columnsOf(b.predicate).map(c => col(a, c)),
      ...(graph ? columnsOf(b.graph).map(c => col(a, c)) : []),
      ...columnsOf(b.object).map(c => col(aliasOf('object'), c))].map(c => `${c} IS NOT NULL`);
    const from = b.object.parentTable
      ? `${b.table} AS ${a} JOIN ${b.object.parentTable} AS ${pa} ON ${b.object.joins.map(j => `${col(a, j.child)} = ${col(pa, j.parent)}`).join(' AND ') || 'true'}`
      : `${b.table} AS ${a}`;
    // a key column is never NULL and an equality already rules NULL out; saying it again only misleads the optimizer's row estimates
    const implied = [...(b.key ?? []).map(c => `${col(a, c)} IS NOT NULL`), ...conds.map(c => `${/^(?:CAST\()?([cp]\."(?:[^"]|"")*")(?: AS VARCHAR\))? = '/.exec(c)?.[1]} IS NOT NULL`)];
    const where = [...new Set(notNull)].filter(c => !implied.includes(c)).concat(conds);
    // rows of a table with a known key give distinct triples when the key columns are all in the triple
    const tripleCols = new Set([...columnsOf(b.subject), ...columnsOf(b.predicate), ...(b.object.parentTable ? [] : columnsOf(b.object)), ...(graph ? columnsOf(b.graph) : [])]);
    const unique = !fromDefault && !b.object.parentTable && b.key?.length && b.key.every(c => tripleCols.has(c));
    // variables whose columns hold the whole key: two patterns that agree on one read the same row
    const keyVars = unique ? [...binding].filter(([, e]) => isRaw(e.tag) && b.key.every(c => columnsOf(b[e.k]).includes(c))).map(([v]) => v) : [];
    used.push({ b, unique, binding, where, scan: unique && !b.object.parentTable && !graph && !dataset ? { table: b.table, where, keyVars } : null });
    return [`SELECT ${unique ? '' : 'DISTINCT '}${selectList(varsIn, v => [`${binding.get(v).v} AS ${V(v)}`, `${binding.get(v).t} AS ${T(v)}`])} FROM ${from}${whereSql(where)}`];
  });
  if (!parts.length) return emptyRel(varsIn);
  const allUnique = used.every(u => u.unique) && used.every((u, i) => used.slice(i + 1).every(w => disjointBranches(u.b, w.b)));
  const tags = v => new Set(used.map(u => u.binding.get(v).tag));
  // a constant subject: read its row once and list the terms of every branch, instead of one read per branch
  const byTable = Map.groupBy(used.map((u, i) => ({ ...u, i })), u => (u.b.object.parentTable ? `join ${u.i}` : u.b.table));
  if (!dialect && tp.subject.termType !== 'Variable' && varsIn.length && byTable.size < used.length) {
    parts.splice(0, parts.length, ...[...byTable.values()].map(us => {
      if (us.length === 1) return parts[us[0].i];
      const common = us[0].where.filter(c => us.every(u => u.where.includes(c)));
      const items = us.map(u => {
        const own = u.where.filter(c => !common.includes(c));
        const row = `struct_pack(${varsIn.flatMap(v => [`${V(v)} := ${u.binding.get(v).v}`, `${T(v)} := ${u.binding.get(v).t}`]).join(', ')})`;
        return own.length ? `CASE WHEN ${own.join(' AND ')} THEN ${row} END` : row;
      });
      return `SELECT ${us.every(u => u.unique) && allUnique ? '' : 'DISTINCT '}${selectList(varsIn, v => [`u.${V(v)} AS ${V(v)}`, `u.${T(v)} AS ${T(v)}`])} FROM (SELECT unnest([${items.join(', ')}]) AS u FROM ${us[0].b.table} AS c${common.length ? ' WHERE ' + common.join(' AND ') : ''}) WHERE u IS NOT NULL`;
    }));
  }
  const R = { sql: parts.join(allUnique ? '\nUNION ALL\n' : '\nUNION\n'), vars: new Map(varsIn.map(v => [v, { nullable: false, tags: tags(v) }])) };
  const u = used.length === 1 && used[0].scan;
  return u ? { ...R, scan: { ...u, cols: new Map(varsIn.map(v => [v, used[0].binding.get(v)])) } } : R;
};

const whereSql = conds => (conds.length ? ` WHERE ${(dialect ? conds.flatMap(dialect.selective) : conds).join(' AND ')}` : '');

// Two patterns over one table that agree on a variable holding the table's key read the same row:
// read the table once instead of joining it with itself
const scanSql = s => `SELECT ${selectList([...s.cols.keys()], v => [`${s.cols.get(v).v} AS ${V(v)}`, `${s.cols.get(v).t} AS ${T(v)}`])} FROM ${s.table} AS c${whereSql(s.where)}`;
const mergeScans = (A, B) => {
  const [x, y] = [A.scan, B.scan];
  if (!x || !y || x.table !== y.table) return null;
  const shared = [...x.cols.keys()].filter(v => y.cols.has(v));
  if (!shared.some(v => x.keyVars.includes(v) && y.keyVars.includes(v) && x.cols.get(v).v === y.cols.get(v).v && x.cols.get(v).tag === y.cols.get(v).tag)) return null;
  // other shared variables must hold the same term
  const eq = shared.filter(v => x.cols.get(v).v !== y.cols.get(v).v || x.cols.get(v).t !== y.cols.get(v).t).map(v => {
    const [p, q] = [x.cols.get(v), y.cols.get(v)];
    if (p.tag !== q.tag || !isRaw(p.tag)) return null;
    return `${p.v} = ${q.v}`;
  });
  if (eq.includes(null)) return null;
  const scan = { table: x.table, where: [...new Set([...x.where, ...y.where, ...eq])], keyVars: [...new Set([...x.keyVars, ...y.keyVars])], cols: new Map([...x.cols, ...y.cols]) };
  const vars = new Map([...A.vars, ...B.vars]);
  return { sql: scanSql(scan), vars, scan };
};

// SPARQL-compatible join condition for a shared variable
// Same raw template on both sides: compare the column values. Otherwise compare the full terms.
const compatible = (a, b, v, nullable, ta, tb) => {
  const [x, y] = sameRaw(ta, tb) ? [{ v: `${a}.${V(v)}`, t: `${a}.${T(v)}` }, { v: `${b}.${V(v)}`, t: `${b}.${T(v)}` }]
    : [renderRef({ v: `${a}.${V(v)}`, t: `${a}.${T(v)}` }, ta), renderRef({ v: `${b}.${V(v)}`, t: `${b}.${T(v)}` }, tb)];
  const n = !nullable && !sameRaw(ta, tb) && narrowRaw(ta, tb);
  if (n) return `${a}.${T(v)} = ${lit(n)} AND ${b}.${T(v)} = ${lit(n)} AND ${a}.${V(v)} = ${b}.${V(v)}`;
  const eq = sameRaw(ta, tb) ? `${x.v} = ${y.v}` : `${x.v} = ${y.v} AND ${x.t} = ${y.t}`;
  return nullable ? `(${a}.${V(v)} IS NULL OR ${b}.${V(v)} IS NULL OR (${eq}))` : eq;
};

const merged = (A, B, a, b, rightNullable = false) => {
  const vars = new Map();
  const both = v => A.vars.has(v) && B.vars.has(v);
  // a shared variable bound on both sides and compared on raw values (narrowRaw): after an inner join it holds only Tn;
  // after a left join it keeps the left side's values
  const narrowed = v => both(v) && !A.vars.get(v).nullable && !B.vars.get(v).nullable && !sameRaw(tagsOf(A, v), tagsOf(B, v)) && narrowRaw(tagsOf(A, v), tagsOf(B, v));
  const tags = v => (narrowed(v) ? (rightNullable ? tagsOf(A, v) : new Set([narrowed(v)]))
    : both(v) && A.vars.get(v).nullable ? (sameRaw(tagsOf(A, v), tagsOf(B, v)) ? tagsOf(A, v) : R_TAGS) : A.vars.has(v) ? tagsOf(A, v) : tagsOf(B, v));
  for (const [v, i] of A.vars) vars.set(v, { nullable: i.nullable && (!B.vars.has(v) || B.vars.get(v).nullable || rightNullable), tags: tags(v) });
  for (const [v, i] of B.vars) if (!A.vars.has(v)) vars.set(v, { nullable: i.nullable || rightNullable, tags: tags(v) });
  const side = (R, x, v) => ({ v: `${x}.${V(v)}`, t: `${x}.${T(v)}` });
  const ref = v => {
    if (!both(v) || narrowed(v)) return A.vars.has(v) ? side(A, a, v) : side(B, b, v);
    if (!A.vars.get(v).nullable) return side(A, a, v);
    if (sameRaw(tagsOf(A, v), tagsOf(B, v))) return { v: `COALESCE(${a}.${V(v)}, ${b}.${V(v)})`, t: `(CASE WHEN ${a}.${V(v)} IS NOT NULL THEN ${a}.${T(v)} ELSE ${b}.${T(v)} END)` };
    const [x, y] = [renderRef(side(A, a, v), tagsOf(A, v)), renderRef(side(B, b, v), tagsOf(B, v))];
    return { v: `COALESCE(${x.v}, ${y.v})`, t: `(CASE WHEN ${x.v} IS NOT NULL THEN ${x.t} ELSE ${y.t} END)` };
  };
  const shown = v => renderRef(ref(v), vars.get(v).tags);
  return { vars, ref, shown };
};

const join = (A, B, kind = 'JOIN', extra = null) => {
  if (B.valuesRows && !A.unit) B = values(B.valuesRows, A);
  else if (A.valuesRows && !B.unit && kind === 'JOIN') A = values(A.valuesRows, B);
  // only the unit relation (one empty solution) can be dropped from a join
  if (A.unit && kind === 'JOIN' && !extra) return B;
  if (B.unit && !extra) return A;
  if (kind === 'JOIN' && !extra) { const m = mergeScans(A, B); if (m) return m; }
  const a = fresh('l'), b = fresh('r');
  const { vars, ref, shown } = merged(A, B, a, b, kind === 'LEFT JOIN');
  const shared = [...A.vars.keys()].filter(v => B.vars.has(v));
  const conds = shared.map(v => compatible(a, b, v, A.vars.get(v).nullable || B.vars.get(v).nullable, tagsOf(A, v), tagsOf(B, v)));
  if (extra) conds.push(`(${extra(shown)})`);
  checkSize(A.sql); checkSize(B.sql);
  return {
    sql: `SELECT ${selectList(vars.keys(), v => [`${ref(v).v} AS ${V(v)}`, `${ref(v).t} AS ${T(v)}`])}\nFROM (${A.sql}) AS ${a} ${kind} (${B.sql}) AS ${b} ON ${conds.join(' AND ') || 'true'}`,
    vars,
  };
};

// OPTIONAL { B } with FILTER (!bound(?v)), where only B binds ?v and always does: the rows of A that B does not extend.
// The filter itself still runs, in case a later pattern binds ?v.
const unboundVars = e => (e.type !== 'operation' ? [] : e.operator === '&&' ? e.args.flatMap(unboundVars)
  : e.operator === '!' && e.args[0].type === 'operation' && e.args[0].operator === 'bound' ? [e.args[0].args[0].value] : []);
const antiJoin = (A, B) => {
  const a = fresh('l'), b = fresh('r');
  const conds = [...A.vars.keys()].filter(v => B.vars.has(v)).map(v => compatible(a, b, v, false, tagsOf(A, v), tagsOf(B, v)));
  const only = [...B.vars.keys()].filter(v => !A.vars.has(v));
  return {
    sql: `SELECT ${a}.*, ${only.flatMap(v => [`${NULL_TEXT()} AS ${V(v)}`, `${NULL_TEXT()} AS ${T(v)}`]).join(', ')}\nFROM (${A.sql}) AS ${a} ANTI JOIN (${B.sql}) AS ${b} ON ${conds.join(' AND ')}`,
    vars: new Map([...A.vars, ...only.map(v => [v, { nullable: true, tags: R_TAGS }])]),
  };
};

// graph keys (__gk*) stand for the active graph of GRAPH ?g: they must agree, but they do not count as shared variables
const isGraphKey = v => v.startsWith('__gk');
const minus = (A, B) => {
  const shared = [...A.vars.keys()].filter(v => B.vars.has(v));
  if (!shared.some(v => !isGraphKey(v))) return A;
  const a = fresh('l'), b = fresh('r');
  const cond = shared.map(v => compatible(a, b, v, true, tagsOf(A, v), tagsOf(B, v))).join(' AND ');
  const someBound = shared.filter(v => !isGraphKey(v)).map(v => `(${a}.${V(v)} IS NOT NULL AND ${b}.${V(v)} IS NOT NULL)`).join(' OR ');
  return { sql: `SELECT ${a}.* FROM (${A.sql}) AS ${a} WHERE NOT EXISTS (SELECT 1 FROM (${B.sql}) AS ${b} WHERE ${cond} AND (${someBound}))`, vars: A.vars };
};

const union = (A, B) => {
  const vars = new Map([...A.vars, ...B.vars].map(([v]) => [v, { nullable: !A.vars.has(v) || !B.vars.has(v) || A.vars.get(v).nullable || B.vars.get(v).nullable,
    tags: new Set([...(A.vars.has(v) ? tagsOf(A, v) : []), ...(B.vars.has(v) ? tagsOf(B, v) : [])]) }]));
  const side = R => `SELECT ${selectList(vars.keys(), v => (R.vars.has(v) ? [V(v), T(v)] : [`${NULL_TEXT()} AS ${V(v)}`, `${NULL_TEXT()} AS ${T(v)}`]))} FROM (${R.sql})`;
  return { sql: `${side(A)}\nUNION ALL\n${side(B)}`, vars };
};

// inside EXISTS, a variable the inner pattern does not bind takes the outer solution's value (substitution)
const NULL_TERM = { get v() { return NULL_TEXT(); }, get t() { return NULL_TEXT(); } };
const outerRef = v => currentCtx?.outer?.(v) ?? NULL_TERM;
// (also where the inner pattern leaves it unbound, as in an OPTIONAL that did not match)
const refIn = (A, a) => v => {
  if (!A.vars.has(v)) return outerRef(v);
  const inner = varRef(A, a, v);
  if (!A.vars.get(v).nullable || !currentCtx?.outer) return inner;
  const o = outerRef(v);
  return { v: `COALESCE(${inner.v}, ${o.v})`, t: `(CASE WHEN ${inner.v} IS NULL THEN ${o.t} ELSE ${inner.t} END)` };
};
const filter = (A, expr) => {
  const a = fresh('f');
  return { sql: `SELECT * FROM (${A.sql}) AS ${a} WHERE ${ebv(compileExpr(expr, refIn(A, a)))}`, vars: A.vars };
};
const extend = (A, v, expr) => {
  const a = fresh('e');
  const e = asTerm(compileExpr(expr, refIn(A, a)));
  const vars = new Map(A.vars); vars.set(v, { nullable: true, tags: R_TAGS });
  return { sql: `SELECT ${a}.*, ${e.v} AS ${V(v)}, ${e.t} AS ${T(v)} FROM (${A.sql}) AS ${a}`, vars };
};
// col is the stored column: NULL exactly when the variable is unbound, and one value per term when every term has the same raw template
const varRef = (A, a, v) => (A.vars.has(v) ? { ...renderRef({ v: `${a}.${V(v)}`, t: `${a}.${T(v)}` }, tagsOf(A, v)), col: `${a}.${V(v)}`, distinct: sameRaw(tagsOf(A, v), tagsOf(A, v)) } : NULL_TERM);

// The column value that raw template Tn turns into this IRI, or undefined
const rawValue = (tag, iri) => {
  const { prefix, suffix, type } = rawOf(Number(tag.slice(1)));
  if (!iri.startsWith(prefix) || !iri.endsWith(suffix) || iri.length < prefix.length + suffix.length) return undefined;
  const rest = iri.slice(prefix.length, iri.length - suffix.length);
  const v = fromIriSafe(rest);
  if (v === undefined) return undefined;
  const xsd = sqlTypeToXsd(type);
  if (xsd === X('integer') && !(/^-?[0-9]+$/.test(v) && String(BigInt(v)) === v)) return undefined;
  if (xsd === X('date') && !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(v)) return undefined;
  return v;
};
// VALUES. Joined with a relation where a variable is always bound to raw template Tn, the IRIs of that variable
// become column values (rows with other terms can never join and are dropped), so the join compares columns.
const values = (vals, other = null) => {
  const vars = [...new Set(vals.flatMap(row => Object.keys(row)))].map(k => k.replace(/^\?/, ''));
  if (!vars.length) return { sql: dialect ? vals.map(() => 'SELECT 1 AS "_"').join(' UNION ALL ') || 'SELECT 1 AS "_" WHERE false' : `SELECT 1 AS "_" FROM range(${vals.length})`, vars: new Map() };
  const at = (row, v) => row['?' + v];
  const rawTag = v => {
    const i = other?.vars.get(v);
    const t = i && !i.nullable && i.tags.size === 1 ? [...i.tags][0] : null;
    return t && isRaw(t) && vals.every(row => at(row, v)) ? t : null;
  };
  const raw = new Map(vars.map(v => [v, rawTag(v)]));
  const kept = vals.filter(row => vars.every(v => !raw.get(v) || (at(row, v).termType === 'NamedNode' && rawValue(raw.get(v), at(row, v).value) !== undefined)));
  const termSql = (v, t) => (!t ? ['NULL', 'NULL'] : raw.get(v) ? [lit(rawValue(raw.get(v), t.value)), lit(raw.get(v))]
    : [lit(t.value), lit(t.termType === 'NamedNode' ? 'I' : t.language ? '@' + t.language : t.datatype.value)]);
  const info = v => (raw.get(v) ? { nullable: false, tags: new Set([raw.get(v)]) } : { nullable: true, tags: R_TAGS });
  const cols = vars.flatMap(v => [V(v), T(v)]).join(', ');
  const row = r => vars.flatMap(v => termSql(v, at(r, v)).map((x, i) => `${x} AS ${i ? T(v) : V(v)}`)).join(', ');
  const sql = kept.length && dialect ? `SELECT * FROM (${kept.map(r => `SELECT ${row(r)}`).join(' UNION ALL ')}) AS t${whereSql(['true'])}` : kept.length ? `SELECT * FROM (VALUES ${kept.map(row => `(${vars.flatMap(v => termSql(v, at(row, v))).join(', ')})`).join(', ')}) AS t(${cols})`
    : `SELECT ${vars.flatMap(v => [`${NULL_TEXT()} AS ${V(v)}`, `${NULL_TEXT()} AS ${T(v)}`]).join(', ')} WHERE false`;
  return { sql, vars: new Map(vars.map(v => [v, info(v)])), valuesRows: vals };
};

// ---------- expressions ----------
// compiled expression: { v, t } (a term) or { b } (an SQL boolean)
const isNumT = t => `${t} IN (${inList(NUMERIC)})`;
const num = e => (e.n ? e.n : e.b ? `(CASE WHEN ${e.b} THEN 1 ELSE 0 END)` : `(CASE WHEN ${isNumT(e.t)} THEN TRY_CAST(${e.v} AS DOUBLE) END)`);
// Bind a value once and use it many times in a larger expression. Operators repeat their arguments (a value, its type,
// its numeric value), so without this the SQL would grow exponentially with the depth of an expression.
const bind = (value, body) => { const h = fresh('__h'); return `list_transform([${value}], lambda ${h}: ${body(h)})[1]`; };
const LARGE = 1500;
const sizeOf = e => (e.s ?? e.b ?? e.v + e.t).length;
// a term as one struct (v, t, n), with a single copy of a large expression
const structOf = e => (e.s ? e.s : e.b ? bind(e.b, h => structOf(asTerm({ b: h })))
  : `struct_pack(v := ${e.v}, t := ${e.t}, n := ${e.n ? `CAST(${e.n} AS DOUBLE)` : 'NULL::DOUBLE'})`);
const fieldsOf = (h, e) => ({ v: `${h}.v`, t: `${h}.t`, ...(e.n ? { n: `${h}.n` } : {}) });
const ebv = e => (e.ebv ? e.ebv : dialect && !e.b ? dialect.ebv(e) : e.b ? e.b : e.s ? bind(e.s, h => ebv(fieldsOf(h, e)))
  : `(CASE WHEN ${e.t} = ${lit(X('boolean'))} THEN ${e.v} IN ('true', '1') WHEN ${isNumT(e.t)} THEN TRY_CAST(${e.v} AS DOUBLE) <> 0 WHEN ${e.t} = ${lit(X('string'))} OR ${e.t} LIKE '@%' THEN length(${e.v}) > 0 END)`);
const asTerm = e => (e.b ? { v: `(CASE WHEN ${e.b} THEN 'true' WHEN NOT (${e.b}) THEN 'false' END)`, t: `(CASE WHEN (${e.b}) IS NOT NULL THEN ${lit(X('boolean'))} END)` } : e);
// a term without a value or without a type is an error, which leaves neither
const settled = ({ v, t }) => ({ v: `(CASE WHEN ${t} IS NOT NULL THEN ${v} END)`, t: `(CASE WHEN ${v} IS NOT NULL THEN ${t} END)` });
const isStr = e => `(${e.t} = ${lit(X('string'))} OR ${e.t} LIKE '@%')`;
const strTerm = (v, t = lit(X('string'))) => ({ v, t });
// two string arguments that a string function accepts together: the second is simple or has the first's language tag
const compat = (a, b) => `(${isStr(a)} AND ${isStr(b)} AND (${b.t} = ${lit(X('string'))} OR ${b.t} = ${a.t}))`;
const numTerm = (n, t) => ({ v: `(CASE WHEN ${t} IS NULL THEN NULL WHEN ${t} IN (${inList(INTEGERS)}) THEN CAST(CAST(${n} AS HUGEINT) AS VARCHAR) ELSE CAST(${n} AS VARCHAR) END)`, t, n });
const arithType = (a, b, op) => `(CASE WHEN ${a.t} IS NULL OR ${b.t} IS NULL OR NOT ${isNumT(a.t)} OR NOT ${isNumT(b.t)} THEN NULL
  WHEN ${a.t} = ${lit(X('double'))} OR ${b.t} = ${lit(X('double'))} THEN ${lit(X('double'))}
  WHEN ${a.t} = ${lit(X('float'))} OR ${b.t} = ${lit(X('float'))} THEN ${lit(X('float'))}
  WHEN ${op === '/' ? 'true' : 'false'} OR ${a.t} = ${lit(X('decimal'))} OR ${b.t} = ${lit(X('decimal'))} THEN ${lit(X('decimal'))}
  ELSE ${lit(X('integer'))} END)`;

// the kind of a literal whose value is known (number, string, boolean, date-time), or NULL (unknown type or invalid lexical form)
const known = e => `(CASE WHEN ${num(e)} IS NOT NULL THEN 'n' WHEN ${e.t} = ${lit(X('string'))} THEN 's'
  WHEN ${e.t} = ${lit(X('boolean'))} AND ${e.v} IN ('true', 'false', '1', '0') THEN 'b'
  WHEN ${e.t} = ${lit(X('dateTime'))} AND TRY_CAST(${e.v} AS TIMESTAMPTZ) IS NOT NULL THEN 'd'
  WHEN ${e.t} = ${lit(X('date'))} AND TRY_CAST(${e.v} AS DATE) IS NOT NULL THEN 'D' END)`;
const compare = (op, a, b) => {
  const sqlOp = op === '!=' ? '<>' : op;
  const same = `${a.t} = ${b.t}`;
  // RDFterm-equal: values for known types, identity otherwise; two different literals of unknown types are an error (NULL)
  if (op === '=' || op === '!=') {
    const yes = op === '=' ? 'true' : 'false', no = op === '=' ? 'false' : 'true';
    const dt = `TRY_CAST(${a.v} AS TIMESTAMPTZ) IS NOT NULL AND TRY_CAST(${b.v} AS TIMESTAMPTZ) IS NOT NULL`;
    return { b: `(CASE WHEN ${a.v} IS NULL OR ${b.v} IS NULL OR ${a.t} IS NULL OR ${b.t} IS NULL THEN NULL
      WHEN ${num(a)} IS NOT NULL AND ${num(b)} IS NOT NULL THEN ${num(a)} ${sqlOp} ${num(b)}
      WHEN ${a.t} = ${lit(X('boolean'))} AND ${b.t} = ${lit(X('boolean'))} AND ${a.v} IN ('true', 'false', '1', '0') AND ${b.v} IN ('true', 'false', '1', '0')
        THEN (${a.v} IN ('true', '1')) ${sqlOp} (${b.v} IN ('true', '1'))
      WHEN ${a.t} = ${lit(X('dateTime'))} AND ${b.t} = ${lit(X('dateTime'))} AND ${dt} THEN TRY_CAST(${a.v} AS TIMESTAMPTZ) ${sqlOp} TRY_CAST(${b.v} AS TIMESTAMPTZ)
      WHEN ${a.t} = ${lit(X('date'))} AND ${b.t} = ${lit(X('date'))} AND TRY_CAST(${a.v} AS DATE) IS NOT NULL AND TRY_CAST(${b.v} AS DATE) IS NOT NULL
        THEN TRY_CAST(${a.v} AS DATE) ${sqlOp} TRY_CAST(${b.v} AS DATE)
      WHEN ${a.t} = ${b.t} AND (${a.t} = ${lit(X('string'))} OR ${a.t} LIKE '@%' OR ${a.t} IN ('I', 'B')) THEN ${a.v} ${sqlOp} ${b.v}
      WHEN ${a.v} = ${b.v} AND ${a.t} = ${b.t} THEN ${yes}
      WHEN ${a.t} IN ('I', 'B') OR ${b.t} IN ('I', 'B') OR ${a.t} LIKE '@%' OR ${b.t} LIKE '@%' THEN ${no}
      WHEN ${known(a)} IS NOT NULL AND ${known(b)} IS NOT NULL AND ${known(a)} <> ${known(b)} THEN ${no}
      WHEN ${a.t} = ${lit(X('string'))} AND ${b.t} = ${lit(X('string'))} THEN ${no} END)` };
  }
  // < > <= >= are defined for numbers, strings, booleans and date-times; anything else is an error (NULL)
  return { b: `(CASE WHEN ${a.v} IS NULL OR ${b.v} IS NULL THEN NULL
      WHEN ${num(a)} IS NOT NULL AND ${num(b)} IS NOT NULL THEN ${num(a)} ${sqlOp} ${num(b)}
      WHEN ${a.t} = ${lit(X('string'))} AND ${b.t} = ${lit(X('string'))} THEN ${a.v} ${sqlOp} ${b.v}
      WHEN ${a.t} = ${lit(X('boolean'))} AND ${b.t} = ${lit(X('boolean'))} AND ${a.v} IN ('true', 'false', '1', '0') AND ${b.v} IN ('true', 'false', '1', '0')
        THEN (${a.v} IN ('true', '1')) ${sqlOp} (${b.v} IN ('true', '1'))
      WHEN ${a.t} = ${lit(X('dateTime'))} AND ${b.t} = ${lit(X('dateTime'))} THEN TRY_CAST(${a.v} AS TIMESTAMPTZ) ${sqlOp} TRY_CAST(${b.v} AS TIMESTAMPTZ)
      WHEN ${a.t} = ${lit(X('date'))} AND ${b.t} = ${lit(X('date'))} THEN TRY_CAST(${a.v} AS DATE) ${sqlOp} TRY_CAST(${b.v} AS DATE) END)` };
};

// XPath regular expression flags (s, m, i, x, q) -> an RE2 pattern
const xpathRegex = (pattern, flags, patternTerm) => {
  if (/[^smixq]/.test(flags)) unsupported(`regex flag ${flags}`);
  let p = pattern;
  if (flags.includes('q')) p = `regexp_escape(${p})`;
  else if (flags.includes('x')) {
    // whitespace is removed except inside character classes
    if (patternTerm?.termType !== 'Literal') unsupported('REGEX x flag with a variable pattern');
    let inClass = false;
    p = lit([...patternTerm.value].filter(c => { if (c === '[') inClass = true; if (c === ']') inClass = false; return inClass || !/[\t\n\r ]/.test(c); }).join(''));
  }
  const inline = ['i', 'm', 's'].filter(f => flags.includes(f)).join('');
  return `${lit(`(?${inline || ''}${flags.includes('s') ? '' : '-s'})`.replace('(?-s)', '(?-s)'))} || ${p}`;
};

const compileExpr = (e, resolve) => {
  if (dialect) return e.termType === 'Variable' ? resolve(e.value) : dialect.expression(e, x => (x.type === 'aggregate' ? resolve(aggKey(x)) : x.termType ? resolve(x.value) : { exists: existsSql(x, resolve) }), { baseIRI: currentCtx.baseIRI, unsupported });
  const bound = [];
  const r = compileTerm(e, resolve, bound);
  const { h, xs } = bound[0] ?? {};
  const out = !h ? r : (wrap => (r.b ? { b: wrap(r.b) } : (S => ({ s: S, v: `(${S}).v`, t: `(${S}).t`, ...(r.n ? { n: `(${S}).n` } : {}) }))(wrap(structOf(r)))))(
    body => `list_transform([struct_pack(${xs.map((x, i) => `a${i} := ${structOf(x)}`).join(', ')})], lambda ${h}: ${body})[1]`);
  checkSize(out.s ?? out.b ?? out.v);
  return out;
};
const compileTerm = (e, resolve, bound) => {
  if (e.termType === 'Variable') return resolve(e.value);
  if (e.termType === 'NamedNode') return { v: lit(e.value), t: "'I'" };
  if (e.termType === 'Literal') {
    const t = e.language ? '@' + e.language.toLowerCase() : e.datatype.value;
    const base = { v: lit(e.value), t: lit(t) };
    return NUMERIC.includes(t) ? { ...base, n: `TRY_CAST(${lit(e.value)} AS DOUBLE)` } : base;
  }
  if (e.type === 'aggregate') return resolve(aggKey(e));
  if (e.type !== 'operation' && e.type !== 'functionCall') unsupported(`expression ${e.type}`);
  const op = e.type === 'functionCall' ? e.function.value : e.operator.toLowerCase();
  const args = (es = e.args) => {
    const xs = es.map(x => compileExpr(x, resolve));
    if (xs.reduce((n, x) => n + sizeOf(x), 0) < LARGE) return xs.map(asTerm);
    const h = fresh('__h');
    bound.push({ h, xs });
    return xs.map((x, i) => fieldsOf(`${h}.a${i}`, x));
  };
  // logical operators take booleans as they are (turning them into terms and back would grow the SQL)
  const conds = () => e.args.map(x => compileExpr(x, resolve));
  switch (op) {
    case '&&': { const [a, b] = conds(); return { b: `(${ebv(a)} AND ${ebv(b)})` }; }
    case '||': { const [a, b] = conds(); return { b: `(${ebv(a)} OR ${ebv(b)})` }; }
    case '!': return { b: `(NOT ${ebv(conds()[0])})` };
    case '=': case '!=': case '<': case '>': case '<=': case '>=': { const [a, b] = args(); return compare(op, a, b); }
    case '+': case '-': case '*': case '/': {
      const [a, b] = args();
      const n = op === '/' ? `(${num(a)} / NULLIF(${num(b)}, 0))` : `(${num(a)} ${op} ${num(b)})`;
      return numTerm(n, arithType(a, b, op));
    }
    // unary operators keep the type; derived integer types become xsd:integer
    case 'unary-': case 'unaryminus': case 'uminus': case 'uplus': {
      const [a] = args();
      const t = `(CASE WHEN ${a.t} IN (${inList(INTEGERS)}) THEN ${lit(X('integer'))} WHEN ${isNumT(a.t)} THEN ${a.t} END)`;
      return numTerm(op === 'uplus' ? num(a) : `(- ${num(a)})`, t);
    }
    case 'bound': return { b: `(${(r => r.col ?? r.v)(resolve(e.args[0].value))} IS NOT NULL)` };
    case 'isiri': case 'isuri': return { b: `(${args()[0].t} = 'I')` };
    case 'isblank': return { b: `(${args()[0].t} = 'B')` };
    case 'isliteral': { const [a] = args(); return { b: `(${a.t} NOT IN ('I', 'B'))` }; }
    case 'isnumeric': return { b: isNumT(args()[0].t) };
    case 'str': { const [a] = args(); return settled(strTerm(a.v, `(CASE WHEN ${a.t} <> 'B' THEN ${lit(X('string'))} END)`)); }
    case 'lang': { const [a] = args(); return strTerm(`(CASE WHEN ${a.t} LIKE '@%' THEN substr(${a.t}, 2) WHEN ${a.t} NOT IN ('I', 'B') THEN '' END)`); }
    case 'datatype': { const [a] = args(); return { v: `(CASE WHEN ${a.t} LIKE '@%' THEN ${lit('http://www.w3.org/1999/02/22-rdf-syntax-ns#langString')} WHEN ${a.t} NOT IN ('I', 'B') THEN ${a.t} END)`, t: "'I'" }; }
    case 'iri': case 'uri': {
      const [a] = args();
      const base = currentCtx.baseIRI;
      const v = base ? `(CASE WHEN regexp_matches(${a.v}, '^[A-Za-z][A-Za-z0-9+.-]*:') THEN ${a.v} ELSE ${lit(base.replace(/[^/]*$/, ''))} || ${a.v} END)` : a.v;
      // a string with characters that no IRI has is an error
      return settled({ v, t: `(CASE WHEN ${a.t} = 'I' OR (${a.t} = ${lit(X('string'))} AND regexp_full_match(${a.v}, ${lit(IRI_CHARS)})) THEN 'I' END)` });
    }
    case 'contains': { const [a, b] = args(); return { b: `(CASE WHEN ${compat(a, b)} THEN contains(${a.v}, ${b.v}) END)` }; }
    case 'strstarts': { const [a, b] = args(); return { b: `(CASE WHEN ${compat(a, b)} THEN starts_with(${a.v}, ${b.v}) END)` }; }
    case 'strends': { const [a, b] = args(); return { b: `(CASE WHEN ${compat(a, b)} THEN suffix(${a.v}, ${b.v}) END)` }; }
    case 'regex': {
      const [a, b] = args();
      const flags = e.args[2]?.termType === 'Literal' ? e.args[2].value : e.args[2] ? unsupported('REGEX with variable flags') : '';
      return { b: `(CASE WHEN ${isStr(a)} THEN regexp_matches(${a.v}, ${xpathRegex(b.v, flags, e.args[1])}) END)` };
    }
    case 'strlen': { const [a] = args(); return numTerm(`(CASE WHEN ${isStr(a)} THEN length(${a.v}) END)`, `(CASE WHEN ${isStr(a)} THEN ${lit(X('integer'))} END)`); }
    case 'ucase': { const [a] = args(); return { v: `(CASE WHEN ${isStr(a)} THEN upper(${a.v}) END)`, t: `(CASE WHEN ${isStr(a)} THEN ${a.t} END)` }; }
    case 'lcase': { const [a] = args(); return { v: `(CASE WHEN ${isStr(a)} THEN lower(${a.v}) END)`, t: `(CASE WHEN ${isStr(a)} THEN ${a.t} END)` }; }
    // the language tag survives only when every argument has the same one
    case 'concat': {
      const xs = args();
      if (!xs.length) return strTerm("''");
      const ok = xs.map(isStr).join(' AND ');
      const same = xs.slice(1).map(x => `${x.t} = ${xs[0].t}`).join(' AND ') || 'true';
      return { v: `(CASE WHEN ${ok} THEN ${xs.map(x => x.v).join(' || ')} END)`, t: `(CASE WHEN ${ok} THEN (CASE WHEN ${same} THEN ${xs[0].t} ELSE ${lit(X('string'))} END) END)` };
    }
    // XPath keeps the positions from round(s) up to round(s) + round(l), where a start before the string uses up some of the length
    case 'substr': {
      const [a, s, l] = args();
      const [from, length] = [s, l].map(x => x && `CAST(floor(${num(x)} + 0.5) AS BIGINT)`);
      const start = `greatest(${from}, 1)`;
      const ok = `${isStr(a)} AND ${num(s)} IS NOT NULL${l ? ` AND ${num(l)} IS NOT NULL` : ''}`;
      return { v: `(CASE WHEN ${ok} THEN substr(${a.v}, ${start}${l ? `, greatest(${from} + ${length} - ${start}, 0)` : ''}) END)`, t: `(CASE WHEN ${ok} THEN ${a.t} END)` };
    }
    case 'abs': case 'ceil': case 'floor': case 'round': { const [a] = args(); return numTerm(`${op}(${num(a)})`, a.t); }
    case 'year': case 'month': case 'day': case 'hours': case 'minutes': {
      const [a] = args(); const part = { hours: 'hour', minutes: 'minute' }[op] ?? op;
      return numTerm(`date_part('${part}', TRY_CAST(${a.v} AS TIMESTAMP))`, lit(X('integer')));
    }
    case 'if': { const [c, a, b] = args(); return { v: `(CASE WHEN ${ebv(c)} THEN ${asTerm(a).v} WHEN NOT ${ebv(c)} THEN ${asTerm(b).v} END)`, t: `(CASE WHEN ${ebv(c)} THEN ${asTerm(a).t} WHEN NOT ${ebv(c)} THEN ${asTerm(b).t} END)` }; }
    case 'coalesce': { const xs = args().map(asTerm); if (!xs.length) return { v: 'NULL::VARCHAR', t: 'NULL::VARCHAR' }; return { v: `COALESCE(${xs.map(x => x.v).join(', ')})`, t: `COALESCE(${xs.map(x => `CASE WHEN ${x.v} IS NOT NULL THEN ${x.t} END`).join(', ')})` }; }
    case 'in': case 'notin': {
      const [a, ...list] = args([e.args[0], ...e.args[1]]);
      const any = list.map(x => compare('=', a, x).b).join(' OR ') || 'false';
      return { b: op === 'in' ? `(${any})` : `(NOT (${any}))` };
    }
    case 'sameterm': { const [a, b] = args(); return { b: `(${a.v} = ${b.v} AND ${a.t} = ${b.t})` }; }
    // casts follow the XPath casting rules: a string must be a valid lexical form of the target type
    case X('string'): {
      const [a] = args();
      const n = `TRY_CAST(${a.v} AS DOUBLE)`;
      const v = `(CASE WHEN ${a.t} = 'B' THEN NULL
        WHEN ${a.t} IN (${inList(INTEGERS)}) THEN CAST(TRY_CAST(${a.v} AS HUGEINT) AS VARCHAR)
        WHEN ${a.t} = ${lit(X('decimal'))} THEN regexp_replace(${canonicalDecimal(`CAST(TRY_CAST(${a.v} AS DECIMAL(38, 18)) AS VARCHAR)`)}, '\\.0$', '')
        WHEN ${a.t} IN (${inList([X('double'), X('float')])}) THEN (CASE WHEN isnan(${n}) THEN 'NaN' WHEN isinf(${n}) THEN (CASE WHEN ${n} > 0 THEN 'INF' ELSE '-INF' END)
          WHEN ${n} = 0 OR (abs(${n}) >= 1e-6 AND abs(${n}) < 1e6) THEN regexp_replace(CAST(CASE WHEN ${a.t} = ${lit(X('float'))} THEN CAST(${n} AS VARCHAR) ELSE CAST(${n} AS VARCHAR) END AS VARCHAR), '\\.0$', '')
          ELSE ${canonicalDouble(`CAST(${n} AS VARCHAR)`)} END)
        WHEN ${a.t} = ${lit(X('boolean'))} THEN (CASE WHEN ${a.v} IN ('true', '1') THEN 'true' WHEN ${a.v} IN ('false', '0') THEN 'false' END)
        ELSE ${a.v} END)`;
      return strTerm(v, `(CASE WHEN ${v} IS NOT NULL THEN ${lit(X('string'))} END)`);
    }
    case X('integer'): case X('decimal'): case X('double'): case X('float'): {
      const [a] = args();
      const s = `trim(${a.v})`;
      const valid = { [X('integer')]: '^[+-]?[0-9]+$', [X('decimal')]: '^[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)$' }[op]
        ?? '^([+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]+)?|[+-]?INF|NaN)$';
      const fromString = `(CASE WHEN regexp_matches(${s}, ${lit(valid)}) THEN TRY_CAST(replace(${s}, 'INF', 'Infinity') AS DOUBLE) END)`;
      const n0 = `(CASE WHEN ${isNumT(a.t)} THEN ${num(a)} WHEN ${a.t} = ${lit(X('boolean'))} THEN (CASE WHEN ${a.v} IN ('true', '1') THEN 1 WHEN ${a.v} IN ('false', '0') THEN 0 END) WHEN ${a.t} = ${lit(X('string'))} THEN ${fromString} END)`;
      // NaN and infinities have no integer or decimal value
      const finite = f => bind(n0, h => `(CASE WHEN isfinite(CAST(${h} AS DOUBLE)) THEN ${f(h)} END)`);
      const n = op === X('integer') ? finite(h => `trunc(${h})`) : op === X('decimal') ? finite(h => h) : n0;
      // an integer read from a string keeps all its digits
      const exact = op === X('integer') ? `(CASE WHEN (${a.t} = ${lit(X('string'))} OR ${a.t} IN (${inList(INTEGERS)})) AND regexp_matches(${s}, '^[+-]?[0-9]+$') THEN CAST(TRY_CAST(${s} AS HUGEINT) AS VARCHAR) END)` : null;
      const term = numTerm(n, `(CASE WHEN ${n} IS NOT NULL THEN ${lit(op)} END)`);
      return exact ? { ...term, v: `COALESCE(${exact}, ${term.v})` } : term;
    }
    case X('boolean'): {
      const [a] = args();
      const b = `(CASE WHEN ${isNumT(a.t)} THEN (CASE WHEN isnan(${num(a)}) THEN false ELSE ${num(a)} <> 0 END)
        WHEN ${a.t} IN (${inList([X('boolean'), X('string')])}) THEN (CASE WHEN trim(${a.v}) IN ('true', '1') THEN true WHEN trim(${a.v}) IN ('false', '0') THEN false END) END)`;
      return { b };
    }
    case X('date'): { const [a] = args(); const d = `CAST(TRY_CAST(${a.v} AS DATE) AS VARCHAR)`; return { v: d, t: `(CASE WHEN ${d} IS NOT NULL THEN ${lit(X('date'))} END)` }; }
    case X('dateTime'): { const [a] = args(); const d = `replace(CAST(TRY_CAST(${a.v} AS TIMESTAMP) AS VARCHAR), ' ', 'T')`; return { v: d, t: `(CASE WHEN ${d} IS NOT NULL THEN ${lit(X('dateTime'))} END)` }; }
    // no match gives an empty simple literal; a match keeps the first argument's tag
    case 'strbefore': case 'strafter': {
      const [a, b] = args();
      const at = `position(${b.v} IN ${a.v})`;
      const part = op === 'strbefore' ? `substr(${a.v}, 1, ${at} - 1)` : `substr(${a.v}, ${at} + length(${b.v}))`;
      return { v: `(CASE WHEN ${compat(a, b)} THEN (CASE WHEN ${at} > 0 THEN ${part} ELSE '' END) END)`,
        t: `(CASE WHEN ${compat(a, b)} THEN (CASE WHEN ${at} > 0 THEN ${a.t} ELSE ${lit(X('string'))} END) END)` };
    }
    case 'replace': { const [a, p, r, f] = args(); return { v: `(CASE WHEN ${isStr(a)} THEN regexp_replace(${a.v}, ${p.v}, regexp_replace(${r.v}, '\\$(\\d)', '\\\\\\1', 'g'), 'g' || ${f ? f.v : "''"}) END)`, t: `(CASE WHEN ${isStr(a)} THEN ${a.t} END)` }; }
    case 'md5': case 'sha1': case 'sha256': { const [a] = args(); return strTerm(`(CASE WHEN ${isStr(a)} THEN ${op}(${a.v}) END)`); }
    case 'encode_for_uri': { const [a] = args(); return strTerm(`(CASE WHEN ${isStr(a)} THEN url_encode(${a.v}) END)`); }
    case 'langmatches': { const [a, b] = args(); return { b: `(CASE WHEN ${b.v} = '*' THEN ${a.v} <> '' ELSE lower(${a.v}) = lower(${b.v}) OR starts_with(lower(${a.v}), lower(${b.v}) || '-') END)` }; }
    case 'seconds': { const [a] = args(); return numTerm(`(epoch_ms(TRY_CAST(${a.v} AS TIMESTAMP)) % 60000) / 1000.0`, lit(X('decimal'))); }
    case 'strlang': { const [a, l] = args(); return settled({ v: a.v, t: `(CASE WHEN ${a.t} = ${lit(X('string'))} AND ${isStr(l)} AND regexp_full_match(${l.v}, '[A-Za-z]+(-[A-Za-z0-9]+)*') THEN '@' || lower(${l.v}) END)` }); }
    case 'strdt': { const [a, d] = args(); return settled({ v: a.v, t: `(CASE WHEN ${a.t} = ${lit(X('string'))} AND ${d.t} = 'I' AND contains(${d.v}, ':') THEN ${d.v} END)` }); }
    case 'uuid': return { v: `('urn:uuid:' || CAST(gen_random_uuid() AS VARCHAR))`, t: "'I'" };
    case 'struuid': return strTerm('CAST(gen_random_uuid() AS VARCHAR)');
    case 'rand': return numTerm('random()', lit(X('double')));
    // one blank node per call and solution
    case 'bnode': return { v: `('bnode' || replace(CAST(gen_random_uuid() AS VARCHAR), '-', ''))`, t: "'B'" };
    case 'now': return { v: "strftime(get_current_timestamp(), '%Y-%m-%dT%H:%M:%S.%fZ')", t: lit(X('dateTime')) };
    case 'tz': { const [a] = args(); return strTerm(`(CASE WHEN ${a.t} IN (${inList([X('dateTime'), X('date'), X('time')])}) THEN regexp_extract(${a.v}, '(Z|[+-][0-9]{2}:[0-9]{2})$') END)`); }
    case 'timezone': {
      const [a] = args();
      const z = `regexp_extract(${a.v}, '(Z|[+-][0-9]{2}:[0-9]{2})$')`;
      const h = `CAST(substr(${z}, 2, 2) AS INTEGER)`, m = `CAST(substr(${z}, 5, 2) AS INTEGER)`;
      const v = `(CASE WHEN ${z} = '' THEN NULL WHEN ${z} = 'Z' THEN 'PT0S' ELSE (CASE WHEN left(${z}, 1) = '-' THEN '-' ELSE '' END) || 'PT'
        || (CASE WHEN ${h} > 0 THEN CAST(${h} AS VARCHAR) || 'H' ELSE '' END) || (CASE WHEN ${m} > 0 THEN CAST(${m} AS VARCHAR) || 'M' ELSE '' END)
        || (CASE WHEN ${h} = 0 AND ${m} = 0 THEN '0S' ELSE '' END) END)`;
      return settled({ v, t: `(CASE WHEN ${a.t} = ${lit(X('dateTime'))} AND ${z} <> '' THEN ${lit(X('dayTimeDuration'))} END)` });
    }
    // EXISTS { P }: P has a solution compatible with the current one (its bound variables agree)
    case 'exists': case 'notexists': { const ex = existsSql(e, resolve); return { b: op === 'exists' ? ex : `(NOT ${ex})` }; }
    default: unsupported(`function ${op}`);
  }
};

const existsSql = (e, resolve) => {
  // the outer solution is looked up in the outer context
  const outerCtx = currentCtx;
  const outer = v => { const inner = currentCtx; currentCtx = outerCtx; try { return resolve(v); } finally { currentCtx = inner; } };
  const B = groupPattern({ ...currentCtx, outer }, e.args[0].type === 'group' ? e.args[0].patterns : [e.args[0]]);
  currentCtx = outerCtx;
  const x = fresh('x');
  const conds = [...B.vars.keys()].map(v => {
    const outer = resolve(v), inner = renderRef({ v: `${x}.${V(v)}`, t: `${x}.${T(v)}` }, tagsOf(B, v));
    return `(${outer.v} IS NULL OR ${inner.v} IS NULL OR (${inner.v} = ${outer.v} AND ${inner.t} = ${outer.t}))`;
  });
  return `EXISTS (SELECT 1 FROM (${B.sql}) AS ${x}${conds.length ? ' WHERE ' + conds.join(' AND ') : ''})`;
};

// ---------- order ----------
// unbound, blank nodes, IRIs, then literals. The specification leaves the order between kinds of literals open:
// here strings and other text, then numbers by value and date-times by the instant
const sortNumber = e => (dialect ? dialect.sortNumber(e)
  : `COALESCE(${num(e)}, CASE WHEN ${e.t} = ${lit(X('dateTime'))} THEN epoch(TRY_CAST(${e.v} AS TIMESTAMPTZ)) END)`);
const orderKeys = (e, dir) => [`(CASE WHEN ${e.v} IS NULL OR ${e.t} IS NULL THEN NULL WHEN ${e.t} = 'B' THEN 1 WHEN ${e.t} = 'I' THEN 2 ELSE 3 END)`, sortNumber(e), e.v].map(k => `${k} ${dir}`).join(', ');

// ---------- aggregates ----------
const aggKey = a => `__agg_${JSON.stringify([a.aggregation, a.distinct, a.separator, a.expression]).replace(/[^A-Za-z0-9]/g, '').slice(0, 40)}_${hash(JSON.stringify(a))}`;
const hash = s => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(36);
const collectAggs = (e, acc = []) => {
  if (!e || typeof e !== 'object') return acc;
  if (e.type === 'aggregate') acc.push(e);
  else if (Array.isArray(e)) e.forEach(x => collectAggs(x, acc));
  else if (e.args) e.args.forEach(x => collectAggs(x, acc));
  else if (e.expression) collectAggs(e.expression, acc);
  return acc;
};

const aggregateSql = (agg0, resolve) => {
  const agg = { ...agg0, vars: agg0.vars && [...agg0.vars] };
  const d = agg.distinct ? 'DISTINCT ' : '';
  if (agg.expression.type === 'wildcard' || agg.expression.value === '*') {
    // COUNT(DISTINCT *) counts distinct solutions
    const vs = [...(agg.vars ?? [])].filter(v => !v.startsWith('__'));
    const row = vs.length && !dialect ? `struct_pack(${vs.flatMap(v => [`${qid(v)} := ${resolve(v).v}`, `${qid(v + '__t')} := ${resolve(v).t}`]).join(', ')})` : '1';
    const all = agg.vars && [...agg.vars].includes('__one') ? `COUNT(${resolve('__one').v})` : 'COUNT(*)';
    if (dialect) return dialect.count(agg.distinct ? `COUNT(DISTINCT ${vs.length ? dialect.term(...vs.map(resolve)) : '1'})` : all);
    return numTerm(agg.distinct ? `COUNT(DISTINCT ${row})` : all, lit(X('integer')));
  }
  const x = asTerm(compileExpr(agg.expression, resolve));
  if (dialect) {
    const name = agg.aggregation.toLowerCase();
    if (name === 'count') return dialect.count(agg.distinct ? `COUNT(DISTINCT ${x.distinct ? x.col : dialect.term(x)})` : `COUNT(${x.col ?? x.v})`);
    return dialect.aggregate(name, x, agg) ?? unsupported(`aggregate ${agg.aggregation}`);
  }
  const key = `(${x.v} || '|' || ${x.t})`;
  switch (agg.aggregation.toLowerCase()) {
    case 'count': return numTerm(`COUNT(${d}${agg.distinct ? (x.distinct ? x.col : key) : x.col ?? x.v})`, lit(X('integer')));
    case 'sum': {
      const t = `(CASE WHEN COUNT(*) > COUNT(${x.v}) OR NOT COALESCE(bool_and(${isNumT(x.t)}), true) THEN NULL WHEN COUNT(${x.v}) = 0 OR bool_and(${x.t} IN (${inList(INTEGERS)})) THEN ${lit(X('integer'))} WHEN bool_or(${x.t} IN (${inList([X('double'), X('float')])})) THEN ${lit(X('double'))} WHEN bool_and(${isNumT(x.t)}) THEN ${lit(X('decimal'))} END)`;
      // integers and decimals are added exactly
      const exact = `COALESCE(SUM(${d}TRY_CAST(${x.v} AS DECIMAL(38, 18))), 0)`;
      // an unbound or non-numeric value in the group makes the sum an error
      const term = numTerm(`COALESCE(SUM(${d}${num(x)}), 0)`, t);
      return { ...term, v: `(CASE WHEN ${t} IS NULL THEN NULL WHEN ${t} = ${lit(X('decimal'))} THEN ${canonicalDecimal(`CAST(${exact} AS VARCHAR)`)} WHEN ${t} = ${lit(X('integer'))} THEN CAST(CAST(${exact} AS HUGEINT) AS VARCHAR) ELSE ${term.v} END)` };
    }
    case 'avg': {
      const t = `(CASE WHEN COUNT(*) > COUNT(${x.v}) OR NOT COALESCE(bool_and(${isNumT(x.t)}), true) THEN NULL WHEN COUNT(${x.v}) = 0 THEN ${lit(X('integer'))} WHEN bool_or(${x.t} IN (${inList([X('double'), X('float')])})) THEN ${lit(X('double'))} WHEN bool_and(${isNumT(x.t)}) THEN ${lit(X('decimal'))} END)`;
      const term = numTerm(`COALESCE(AVG(${d}${num(x)}), 0)`, t);
      return { ...term, v: `(CASE WHEN ${t} IS NOT NULL THEN ${term.v} END)` };
    }
    case 'min': case 'max': {
      const f = agg.aggregation.toLowerCase();
      // the term itself, in ORDER BY order: blank nodes, IRIs, numbers by value, other literals by lexical form
      const key = `struct_pack(k := CASE WHEN ${x.t} = 'B' THEN 1 WHEN ${x.t} = 'I' THEN 2 WHEN ${num(x)} IS NOT NULL THEN 3 ELSE 4 END, n := COALESCE(${sortNumber(x)}, 0), s := ${x.v})`;
      return { v: `${f}_by(${x.v}, ${key})`, t: `${f}_by(${x.t}, ${key})` };
    }
    // any value is allowed; take the smallest so that answers do not change between runs
    case 'sample': return { v: `min(${x.v})`, t: `min_by(${x.t}, ${x.v})` };
    // CONCAT accepts only strings, so a number or IRI in the group is an error (unbound)
    case 'group_concat': {
      const ok = `COALESCE(bool_and(${x.v} IS NULL OR ${isStr(x)}), true)`;
      return { v: `(CASE WHEN ${ok} THEN COALESCE(string_agg(${d}${x.v}, ${lit(agg.separator ?? ' ')}), '') END)`, t: `(CASE WHEN ${ok} THEN ${lit(X('string'))} END)` };
    }
    default: unsupported(`aggregate ${agg.aggregation}`);
  }
};

// ---------- property paths ----------
let hiddenCounter = 0;
const hidden = () => ({ termType: 'Variable', value: `__path${++hiddenCounter}` });
const termTag = t => (t.termType === 'NamedNode' ? 'I' : t.termType === 'BlankNode' ? 'B' : t.language ? '@' + t.language.toLowerCase() : t.datatype?.value ?? X('string'));
// R with the given variables shown as full terms (no raw template values)
const shownRel = (R, vars) => {
  const a = fresh('m');
  return { sql: `SELECT ${selectList(vars, v => (r => [`${r.v} AS ${V(v)}`, `${r.t} AS ${T(v)}`])(varRef(R, a, v)))} FROM (${R.sql}) AS ${a}`,
    vars: new Map(vars.map(v => [v, { nullable: false, tags: R_TAGS }])) };
};
// pairs (x, y) of a relation -> solutions for the path ends s and o
const graphVar = ctx => (ctx.graph?.termType === 'Variable' ? ctx.graph.value : null);
const bindEnds = (ctx, pairsSql, s, o) => {
  const a = fresh('e');
  const conds = [], sel = [], vars = new Map();
  const g = graphVar(ctx);
  if (g) { vars.set(g, { nullable: false, tags: R_TAGS }); sel.push(`${a}.g AS ${V(g)}`, `${a}.gt AS ${T(g)}`); }
  const end = (term, c) => {
    if (term.termType === 'Variable') {
      if (vars.has(term.value)) {
        const other = term.value === g ? 'g' : c === 'y' ? 'x' : 'y';
        conds.push(`${a}.${c} = ${a}.${other} AND ${a}.${c}t = ${a}.${other}t`);
        return;
      }
      vars.set(term.value, { nullable: false, tags: R_TAGS });
      sel.push(`${a}.${c} AS ${V(term.value)}`, `${a}.${c}t AS ${T(term.value)}`);
    } else conds.push(`${a}.${c} = ${lit(term.value)} AND ${a}.${c}t = ${lit(termTag(term))}`);
  };
  end(s, 'x'); end(o, 'y');
  return { sql: `SELECT ${sel.join(', ') || '1 AS "_"'} FROM (${pairsSql}) AS ${a}${conds.length ? ' WHERE ' + conds.join(' AND ') : ''}`, vars };
};
// a path as pairs (x, xt, y, yt) of full terms
const pathPairs = (ctx, path) => {
  const [x, y] = [hidden(), hidden()];
  const g = graphVar(ctx);
  const R = shownRel(pathRel(ctx, x, path, y), [x.value, y.value, ...(g ? [g] : [])]);
  return `SELECT ${V(x.value)} AS x, ${T(x.value)} AS xt, ${V(y.value)} AS y, ${T(y.value)} AS yt, ${g ? `${V(g)} AS g, ${T(g)} AS gt` : 'NULL AS g, NULL AS gt'} FROM (${R.sql})`;
};
// every term in subject or object position of the active graph (for zero-length paths)
const nodes = ctx => {
  const [s, p, o] = [hidden(), hidden(), hidden()];
  const g = graphVar(ctx);
  const R = shownRel(triplePattern(ctx.branches, { subject: s, predicate: p, object: o }, ctx.graph, ctx.dataset), [s.value, o.value, ...(g ? [g] : [])]);
  const gc = g ? `${V(g)} AS g, ${T(g)} AS gt` : 'NULL AS g, NULL AS gt';
  return `SELECT ${V(s.value)} AS x, ${T(s.value)} AS xt, ${gc} FROM (${R.sql}) UNION SELECT ${V(o.value)}, ${T(o.value)}, ${gc} FROM (${R.sql})`;
};
const zeroLength = (ctx, s, o) => {
  const g = graphVar(ctx);
  // inside GRAPH ?g a constant end is paired with every graph name
  const consts = [s, o].filter(t => t.termType !== 'Variable').map(t => (g
    ? `SELECT ${lit(t.value)} AS x, ${lit(termTag(t))} AS xt, ${V(g)} AS g, ${T(g)} AS gt FROM (${graphNames(ctx, ctx.graph).sql})`
    : `SELECT ${lit(t.value)} AS x, ${lit(termTag(t))} AS xt, NULL AS g, NULL AS gt`));
  const ns = consts.length ? consts.join(' UNION ') : nodes(ctx);
  return `SELECT x, xt, x AS y, xt AS yt, g, gt FROM (${ns})`;
};
const closure = (ctx, inner, s) => {
  const e = pathPairs(ctx, inner);
  if (dialect) return `(SELECT * FROM ${dialect.closure(e, s.termType === 'Variable' ? null : { v: s.value, t: termTag(s) })})`;
  // start from the subject when it is known
  const [edges, reach] = [fresh('__edges'), fresh('__reach')];
  const seed = s.termType === 'Variable' ? `SELECT * FROM ${edges}` : `SELECT * FROM ${edges} WHERE x = ${lit(s.value)} AND xt = ${lit(termTag(s))}`;
  return `(WITH RECURSIVE ${edges} AS (${e}), ${reach}(x, xt, y, yt, g, gt) AS (${seed} UNION SELECT r.x, r.xt, e.y, e.yt, e.g, e.gt FROM ${reach} AS r JOIN ${edges} AS e ON r.y = e.x AND r.yt = e.xt AND r.g IS NOT DISTINCT FROM e.g) SELECT * FROM ${reach})`;
};
const pathRel = (ctx, s, path, o) => {
  if (path.termType === 'NamedNode') return triplePattern(ctx.branches, { subject: s, predicate: path, object: o }, ctx.graph, ctx.dataset);
  const [a, b] = path.items;
  switch (path.pathType) {
    case '^': return pathRel(ctx, o, a, s);
    case '/': return path.items.slice(1).reduce((acc, item, i) => {
      const mid = i === path.items.length - 2 ? o : hidden();
      return { rel: join(acc.rel, pathRel(ctx, acc.end, item, mid)), end: mid };
    }, (m => ({ rel: pathRel(ctx, s, a, m), end: m }))(path.items.length > 1 ? hidden() : o)).rel;
    case '|': return path.items.map(item => pathRel(ctx, s, item, o)).reduce(union);
    case '?': return bindEnds(ctx, `${zeroLength(ctx, s, o)} UNION ${pathPairs(ctx, a)}`, s, o);
    case '*': return bindEnds(ctx, `${zeroLength(ctx, s, o)} UNION SELECT * FROM ${closure(ctx, a, s)}`, s, o);
    case '+': return bindEnds(ctx, `SELECT DISTINCT * FROM ${closure(ctx, a, s)}`, s, o);
    case '!': {
      // negated property set: !(p1|^p2) = triples whose predicate is none of the forward ones, plus reversed ones for the inverse
      const items = path.items.flatMap(i => (i.pathType === '|' ? i.items : [i]));
      const fwd = items.filter(i => i.termType === 'NamedNode'), inv = items.filter(i => i.pathType === '^').map(i => i.items[0]);
      const step = (from, to, excluded) => {
        const p = hidden();
        const R = triplePattern(ctx.branches, { subject: from, predicate: p, object: to }, ctx.graph, ctx.dataset);
        const a2 = fresh('n');
        const ref = varRef(R, a2, p.value);
        const cond = excluded.length ? `${ref.v} NOT IN (${inList(excluded.map(i => i.value))})` : 'true';
        return { sql: `SELECT * FROM (${R.sql}) AS ${a2} WHERE ${cond}`, vars: R.vars };
      };
      const parts = [...(fwd.length || !inv.length ? [step(s, o, fwd)] : []), ...(inv.length ? [step(o, s, inv)] : [])];
      return parts.reduce(union);
    }
    default: unsupported(`property path ${path.pathType}`);
  }
};

// ---------- group graph patterns ----------
// the graph key k of X becomes the variable g (or must equal it when P bound g itself)
const bindGraph = (X, k, g) => {
  const a = fresh('k');
  const vars = new Map([...X.vars].filter(([v]) => v !== k));
  if (X.vars.has(g)) {
    const gv = varRef(X, a, g), kv = varRef(X, a, k);
    vars.set(g, { nullable: false, tags: R_TAGS });
    const rest = dialect && [...X.vars.keys()].filter(v => v !== k && v !== g).flatMap(v => [`${a}.${V(v)}`, `${a}.${T(v)}`]);
    return { sql: `SELECT ${rest ? [...rest, ''].join(', ') : `* EXCLUDE (${V(k)}, ${T(k)}, ${V(g)}, ${T(g)}), `}${kv.v} AS ${V(g)}, ${kv.t} AS ${T(g)} FROM (${X.sql}) AS ${a}
      WHERE ${gv.v} IS NULL OR (${gv.v} = ${kv.v} AND ${gv.t} = ${kv.t})`, vars };
  }
  vars.set(g, X.vars.get(k));
  if (dialect) return { sql: `SELECT ${selectList(X.vars.keys(), v => [`${a}.${V(v)} AS ${V(v === k ? g : v)}`, `${a}.${T(v)} AS ${T(v === k ? g : v)}`])} FROM (${X.sql}) AS ${a}`, vars };
  return { sql: `SELECT * RENAME (${V(k)} AS ${V(g)}, ${T(k)} AS ${T(g)}) FROM (${X.sql}) AS ${a}`, vars };
};
const graphNames = (ctx, name) => {
  const named = ctx.branches.filter(b => b.graph);
  const v = name.termType === 'Variable' ? name.value : null;
  const parts = named.flatMap(b => {
    const conds = [...columnsOf(b.graph).map(c => `${col('c', c)} IS NOT NULL`)];
    if (ctx.dataset?.named) { const c = graphIn(b, ctx.dataset.named, 'c'); if (c === false) return []; conds.push(c); }
    if (!v) { const c = matchConstant(b.graph, name, 'c'); if (c === false) return []; conds.push(...c); }
    const sel = v ? `${render(b.graph, 'c')} AS ${V(v)}, 'I' AS ${T(v)}` : '1 AS "_"';
    return [`SELECT DISTINCT ${sel} FROM ${b.table} AS c${conds.length ? ' WHERE ' + conds.join(' AND ') : ''}`];
  });
  if (!parts.length) return emptyRel(v ? [v] : []);
  return { sql: v ? parts.join('\nUNION\n') : `SELECT 1 AS "_" WHERE EXISTS (${parts.join('\nUNION ALL\n')})`, vars: new Map(v ? [[v, { nullable: false, tags: R_TAGS }]] : []) };
};

const groupPattern = (ctx, patterns) => {
  let R = unitRel();
  const filters = [];
  for (const p of patterns) {
    currentCtx = ctx;
    switch (p.type) {
      case 'bgp': {
        // a blank node in a pattern is a variable that is not returned
        const bn = t => (t.termType === 'BlankNode' ? { termType: 'Variable', value: `__bn_${t.value.replace(/[^A-Za-z0-9]/g, '')}` } : t);
        const rel = known => p.triples.map(tp => (tp.predicate.type === 'path' ? pathRel(ctx, bn(tp.subject), tp.predicate, bn(tp.object))
          : triplePattern(ctx.branches, { subject: bn(tp.subject), predicate: tp.predicate, object: bn(tp.object) }, ctx.graph, ctx.dataset, known)));
        const first = rel(new Map());
        const known = new Map(first.flatMap(r => [...r.vars].filter(([, i]) => !i.nullable && i.tags.size === 1 && isRaw([...i.tags][0])).map(([v, i]) => [v, [...i.tags][0]])));
        const rels = known.size ? rel(known) : first;
        // the patterns of a BGP join in any order: first read each row once for the patterns that share it
        const merged = rels.reduce((acc, r) => {
          const i = acc.findIndex(x => mergeScans(x, r));
          return i < 0 ? [...acc, r] : acc.map((x, j) => (j === i ? mergeScans(x, r) : x));
        }, []);
        R = merged.reduce((acc, r) => join(acc, r), R);
        break;
      }
      case 'filter': filters.push(p.expression); break;
      case 'optional': {
        const inner = p.patterns.filter(x => x.type !== 'filter');
        const innerFilters = p.patterns.filter(x => x.type === 'filter').map(x => x.expression);
        const B = groupPattern(ctx, inner);
        const shared = [...R.vars.keys()].filter(v => B.vars.has(v));
        if (!R.unit && !innerFilters.length && shared.length && shared.every(v => !R.vars.get(v).nullable && !B.vars.get(v).nullable)
          && !dialect && patterns.some(f => f.type === 'filter' && unboundVars(f.expression).some(v => B.vars.has(v) && !R.vars.has(v) && !B.vars.get(v).nullable))) {
          R = antiJoin(R, B);
          break;
        }
        R = join(R, B, 'LEFT JOIN', innerFilters.length
          ? ref => innerFilters.map(f => ebv(compileExpr(f, v => (B.vars.has(v) || R.vars.has(v) ? ref(v) : outerRef(v))))).join(' AND ')
          : null);
        break;
      }
      case 'minus': R = minus(R, groupPattern(ctx, p.patterns)); break;
      case 'union': R = join(R, p.patterns.map(x => groupPattern(ctx, x.type === 'group' ? x.patterns : [x])).reduce(union)); break;
      case 'group': R = join(R, groupPattern(ctx, p.patterns)); break;
      case 'bind': R = extend(R, p.variable.value, p.expression); break;
      case 'values': R = join(R, values(p.values)); break;
      case 'query': R = join(R, selectQuery(ctx, p)); break;
      // GRAPH g P: P in each named graph, joined with the names of the graphs in the dataset.
      // Inside, the active graph is a hidden key; it becomes ?g only after P is evaluated.
      case 'graph': {
        if (p.name.termType !== 'Variable') { R = join(R, join(graphNames(ctx, p.name), groupPattern({ ...ctx, graph: p.name }, p.patterns))); break; }
        const key = { termType: 'Variable', value: `__gk${++hiddenCounter}` };
        const X = join(graphNames(ctx, key), groupPattern({ ...ctx, graph: key }, p.patterns));
        R = join(R, bindGraph(X, key.value, p.name.value));
        break;
      }
      case 'service': unsupported('SERVICE');
      default: unsupported(`pattern ${p.type}`);
    }
  }
  currentCtx = ctx;
  checkSize(R.sql);
  return filters.reduce((acc, f) => filter(acc, f), R);
};

const selectQuery = (ctx, q) => {
  let R = groupPattern(ctx, q.where ?? []);
  const items = q.variables ?? [];
  const star = items.length === 1 && items[0].value === '*';
  const aggs = [...collectAggs(items.map(i => i.expression).filter(Boolean)), ...collectAggs(q.having ?? []), ...collectAggs((q.order ?? []).map(o => o.expression))];
  const grouped = Boolean(q.group) || aggs.length > 0;
  if (grouped) {
    // without GROUP BY, a subquery inside GRAPH ?g has one group per graph, even an empty one
    const gks = [...R.vars.keys()].filter(isGraphKey);
    if (!q.group && gks.length === 1) {
      const n = fresh('o');
      const marked = { sql: `SELECT *, '1' AS "__one", '1' AS "__one__t" FROM (${R.sql}) AS ${n}`, vars: new Map([...R.vars, ['__one', { nullable: false, tags: R_TAGS }]]) };
      R = join(graphNames(ctx, { termType: 'Variable', value: gks[0] }), marked, 'LEFT JOIN');
    }
    const a = fresh('g');
    const graphKeys = [...R.vars.keys()].filter(isGraphKey).map(k => ({ name: k, e: varRef(R, a, k) }));
    const keys = [...graphKeys, ...(q.group ?? []).map(g => {
      if (g.expression.termType === 'Variable' && !g.variable) return { name: g.expression.value, e: varRef(R, a, g.expression.value) };
      return { name: g.variable?.value ?? `__key${fresh('')}`, e: (e => (dialect || e.b ? asTerm(e) : settled(e)))(compileExpr(g.expression, v => varRef(R, a, v))) };
    })];
    const aggCols = aggs.map(ag => ({ name: aggKey(ag), e: aggregateSql({ ...ag, vars: R.vars.keys() }, v => varRef(R, a, v)) }));
    const cols = [...keys, ...aggCols];
    const gb = keys.flatMap(k => [k.e.v, k.e.t]);
    R = {
      sql: `SELECT ${cols.flatMap(c => [`${c.e.v} AS ${V(c.name)}`, `${c.e.t} AS ${T(c.name)}`]).join(', ') || '1 AS "_"'} FROM (${R.sql}) AS ${a}${gb.length ? ` GROUP BY ${gb.join(', ')}` : ''}`,
      vars: new Map(cols.map(c => [c.name, { nullable: true }])),
    };
    for (const h of q.having ?? []) R = filter(R, h);
  }
  // projection expressions (SELECT (expr AS ?x))
  // a VALUES clause after the query joins with its (grouped) solutions, before the SELECT expressions
  if (q.values) R = join(R, values(q.values));
  for (const i of items) if (i.expression && i.variable) R = extend(R, i.variable.value, i.expression);
  // graph keys always go out: a subquery inside GRAPH ?g is evaluated per graph
  const keysOut = [...R.vars.keys()].filter(isGraphKey);
  const out = [...keysOut, ...(star ? [...R.vars.keys()].filter(v => !v.startsWith('__')) : items.map(i => (i.variable ? i.variable.value : i.value)))];
  const a = fresh('s');
  const projected = { vars: new Map(out.map(v => [v, { nullable: true, tags: R_TAGS }])) };
  const orderBy = resolve => (q.order ?? []).map(o => orderKeys(asTerm(compileExpr(o.expression, resolve)), o.descending ? 'DESC NULLS LAST' : 'ASC NULLS FIRST')).join(', ');
  // whether the order needs a value that the query does not return
  let more = false;
  const order = orderBy(v => { more ||= R.vars.has(v) && !out.includes(v); return varRef(R, a, v); });
  // a value whose type could not be worked out is an error, so the variable is unbound
  const sel = out.flatMap(v => (R.vars.has(v) ? (r => [`(CASE WHEN ${r.t} IS NOT NULL THEN ${r.v} END) AS ${V(v)}`, `(CASE WHEN ${r.v} IS NOT NULL THEN ${r.t} END) AS ${T(v)}`])(varRef(R, a, v)) : [`${NULL_TEXT()} AS ${V(v)}`, `${NULL_TEXT()} AS ${T(v)}`]));
  const dedupe = q.distinct || q.reduced, perGraph = keysOut.length && (q.limit !== undefined || q.offset);
  let sql = `SELECT ${dedupe ? 'DISTINCT ' : ''}${sel.join(', ') || '1 AS "_"'} FROM (${R.sql}) AS ${a}`;
  let sorted = order && orderBy(v => varRef(projected, a, v));
  if (order && more && (dedupe || perGraph)) {
    // number the solutions while every value is there; a repeated solution keeps its first place
    const names = out.flatMap(v => [V(v), T(v)]).join(', ');
    sql = `SELECT ${sel.join(', ')}, ROW_NUMBER() OVER (ORDER BY ${order}) AS "__o" FROM (${R.sql}) AS ${a}`;
    if (dedupe) sql = `SELECT ${names}, MIN("__o") AS "__o" FROM (${sql}) AS ${a} GROUP BY ${names}`;
    sorted = '"__o"';
    if (!perGraph) sql = `SELECT ${names} FROM (${sql}) AS ${a} ORDER BY "__o"`;
  } else if (order && !perGraph) sql = dedupe ? `SELECT * FROM (${sql}) AS ${a} ORDER BY ${sorted}` : `${sql} ORDER BY ${order}`;
  if (perGraph) {
    // LIMIT and OFFSET apply within each graph
    const from = q.offset ?? 0, to = q.limit !== undefined ? ` AND "__rn" <= ${from + q.limit}` : '';
    sql = `SELECT ${out.flatMap(v => [V(v), T(v)]).join(', ')} FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY ${keysOut.flatMap(k => [`${a}.${V(k)}`, `${a}.${T(k)}`]).join(', ')}${order ? ` ORDER BY ${sorted}` : ''}) AS "__rn" FROM (${sql}) AS ${a}) WHERE "__rn" > ${from}${to}`;
    return { sql, vars: new Map(out.map(v => [v, { nullable: true }])) };
  }
  if (q.limit !== undefined) sql += ` LIMIT ${q.limit}`;
  if (q.offset) sql += ` OFFSET ${q.offset}`;
  return { sql, vars: new Map(out.map(v => [v, { nullable: true }])) };
};

// CONSTRUCT: one row (s, p, o) per template triple and solution; template blank nodes are new for each solution
const construct = (ctx, q) => {
  const R = selectQuery(ctx, { ...q, variables: [{ termType: 'Wildcard', value: '*' }] });
  const a = fresh('c');
  const numbered = `SELECT *, row_number() OVER () AS "__row" FROM (${R.sql})`;
  const term = t => (t.termType === 'Variable' ? (R.vars.has(t.value) ? { v: `${a}.${V(t.value)}`, t: `${a}.${T(t.value)}` } : { v: 'NULL', t: 'NULL' })
    : t.termType === 'BlankNode' ? { v: `('_c' || ${lit(t.value.replace(/[^A-Za-z0-9]/g, ''))} || '_' || CAST(${a}."__row" AS VARCHAR))`, t: "'B'" }
    : { v: lit(t.value), t: lit(termTag(t)) });
  const parts = (q.template ?? []).map(tp => {
    const [s0, p0, o0] = [term(tp.subject), term(tp.predicate), term(tp.object)];
    return `SELECT ${s0.v} AS "s", ${s0.t} AS "s__t", ${p0.v} AS "p", ${p0.t} AS "p__t", ${o0.v} AS "o", ${o0.t} AS "o__t" FROM __solutions AS ${a}
      WHERE ${s0.t} IN ('I', 'B') AND ${p0.t} = 'I' AND ${o0.v} IS NOT NULL AND ${o0.t} IS NOT NULL`;
  });
  // number the solutions once, so that every template triple of a solution sees the same number
  const sql = parts.length ? `WITH __solutions AS ${dialect ? '' : 'MATERIALIZED '}(${numbered})\n${parts.join('\nUNION\n')}` : `SELECT NULL AS "s", NULL AS "s__t", NULL AS "p", NULL AS "p__t", NULL AS "o", NULL AS "o__t" WHERE false`;
  return { sql: checkSize(sql), vars: ['s', 'p', 'o'], form: 'CONSTRUCT' };
};

// RFC 3986 remove_dot_segments for IRIs resolved by the parser (which keeps ./ and ../)
const removeDots = iri => {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*:(?:\/\/[^/?#]*)?)([^?#]*)(.*)$/.exec(iri);
  if (!m || !/(^|\/)\.\.?(\/|$)/.test(m[2])) return iri;
  const out = [];
  for (const seg of m[2].split('/')) {
    if (seg === '.') continue;
    if (seg === '..') { if (out.length > 1) out.pop(); continue; }
    out.push(seg);
  }
  const last = m[2].split('/').pop();
  return m[1] + out.join('/') + (last === '.' || last === '..' ? '/' : '') + m[3];
};
// only IRIs on the base's scheme and authority can come from resolving a relative reference
const normalizeIris = (x, origin) => {
  if (!origin) return;
  if (Array.isArray(x)) x.forEach(y => normalizeIris(y, origin));
  else if (x && typeof x === 'object') {
    if (x.termType === 'NamedNode' && typeof x.value === 'string' && x.value.startsWith(origin)) x.value = removeDots(x.value);
    Object.values(x).forEach(y => normalizeIris(y, origin));
  }
};

// Column names: DuckDB ignores case (?a and ?A), "<v>__t" holds a type and "__" starts internal names.
// Variables that would clash get a name with '~', which SPARQL names cannot have; blank node labels become numbers.
const renameVariables = q => {
  const names = new Map(), taken = new Set(), labels = new Map(), seen = new Set();
  const nameOf = v => {
    if (!names.has(v)) {
      const clash = v.startsWith('__') || /__t$/i.test(v) || taken.has(v.toLowerCase());
      names.set(v, clash ? `v~${names.size}` : v);
      taken.add(v.toLowerCase());
    }
    return names.get(v);
  };
  const walk = x => {
    if (!x || typeof x !== 'object' || seen.has(x)) return;
    seen.add(x);
    if (x.termType === 'Variable') x.value = nameOf(x.value);
    else if (x.termType === 'BlankNode') { if (!labels.has(x.value)) labels.set(x.value, `b${labels.size}`); x.value = labels.get(x.value); }
    for (const [k, y] of Object.entries(x)) {
      if (k.startsWith('?')) { const n = '?' + nameOf(k.slice(1)); if (n !== k) { delete x[k]; x[n] = y; } }
      walk(y);
    }
  };
  walk(q);
  return new Map([...names].map(([v, n]) => [n, v]));
};

// Entry point: SPARQL text -> { sql, vars, form }
const DEFAULT_PREFIXES = { xsd: XSD, rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#', rdfs: 'http://www.w3.org/2000/01/rdf-schema#', owl: 'http://www.w3.org/2002/07/owl#' };
export const mappingPrefixes = turtle => { const p = {}; new TurtleParser().parse(turtle, null, (k, v) => { p[k] = v.value ?? v; }); return p; };
// Brackets nested deeper than any hand-written query: the parser's time grows with the square of the depth
const MAX_DEPTH = 200;
// counted on the parser's own tokens, so strings, IRIs and comments cannot hide a bracket
const limitDepth = parser => {
  const { lexer } = parser;
  let depth = 0;
  parser.lexer = Object.create(lexer, { lex: { value() {
    const token = lexer.lex.call(this);
    if (['(', '{', '['].includes(this.yytext)) { if (++depth > MAX_DEPTH) unsupported(`brackets nested deeper than ${MAX_DEPTH}`); }
    else if ([')', '}', ']'].includes(this.yytext)) depth--;
    return token;
  } } });
  return parser;
};
// sparqljs fails with a TypeError on a few valid forms, such as { [ ex:p ?o ] . } in a CONSTRUCT template
const parse = (parser, sparql) => {
  try { return limitDepth(parser).parse(sparql); } catch (e) { if (e instanceof TypeError) unsupported('syntax the parser cannot read'); throw e; }
};
// Running out of stack or string length means the query is too deeply nested, not that something is broken
export const translate = (...args) => {
  try {
    const translated = translateQuery(...args);
    return dialect ? { ...translated, functions: dialect.functions, closures: dialect.closures } : translated;
  } catch (e) { if (e instanceof RangeError) unsupported('a query this deeply nested'); throw e; } finally { dialect = null; }
};
const translateQuery = (sparql, branches, { prefixes = {}, baseIRI, maxSqlLength: limit = 2_000_000, dialect: name = 'duckdb' } = {}) => {
  if (name !== 'duckdb' && name !== 'squirreling') throw new TypeError(`unknown dialect: ${name}`);
  dialect = name === 'squirreling' ? squirreling() : null;
  aliasCounter = 0; hiddenCounter = 0; maxSqlLength = limit;
  const q = parse(new Parser({ skipValidation: true, prefixes: { ...DEFAULT_PREFIXES, ...prefixes }, baseIRI }), sparql);
  normalizeIris(q, /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*\//.exec(q.base ?? baseIRI ?? '')?.[0]);
  const names = renameVariables(q);
  const ctx = currentCtx = { branches, baseIRI: q.base ?? baseIRI, dataset: q.from && (q.from.default.length || q.from.named.length) ? { default: q.from.default, named: q.from.named } : undefined };
  if (q.type !== 'query') unsupported('update');
  if (q.queryType === 'ASK') {
    const R = q.values ? join(groupPattern(ctx, q.where), values(q.values)) : groupPattern(ctx, q.where);
    return { sql: checkSize(`SELECT EXISTS (${R.sql}) AS "ask"`), vars: [], form: 'ASK' };
  }
  if (q.queryType === 'CONSTRUCT') return construct(ctx, q);
  if (q.queryType !== 'SELECT') unsupported(q.queryType);
  const R = selectQuery(ctx, q);
  const columns = [...R.vars.keys()];
  return { sql: checkSize(R.sql), vars: columns.map(c => names.get(c) ?? c), columns, form: 'SELECT' };
};

// SQL rows -> SPARQL JSON results
export const toSparqlJson = ({ vars, columns = vars, form }, rows) => (form === 'ASK'
  ? { head: {}, boolean: Boolean(rows[0]?.ask) }
  : {
    head: { vars },
    results: {
      bindings: rows.map(r => Object.fromEntries(vars.map((v, i) => [v, r[columns[i]], r[columns[i] + '__t']]).filter(([, value]) => value != null)
        .map(([v, value, t]) => [v, t === 'I' ? { type: 'uri', value } : t === 'B' ? { type: 'bnode', value }
          : t?.startsWith('@') ? { type: 'literal', value, 'xml:lang': t.slice(1) }
          : { type: 'literal', value, ...(t === X('string') ? {} : { datatype: t }) }]))),
    },
  });
