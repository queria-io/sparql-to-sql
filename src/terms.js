// RDF terms and SPARQL expressions evaluated in JavaScript, for SQL engines that take JavaScript functions.
// A term is { v, t }: the lexical form and the tag ('I', 'B', '@<lang>' or the datatype IRI). undefined stands for
// unbound and for an error, which SPARQL treats alike in every place an expression is used here.
import { md5, sha1 } from '@noble/hashes/legacy.js';
import { sha256, sha384, sha512 } from '@noble/hashes/sha2.js';

const XSD = 'http://www.w3.org/2001/XMLSchema#';
const X = n => XSD + n;
const INTEGERS = new Set(['integer', 'int', 'long', 'short', 'byte', 'nonNegativeInteger', 'positiveInteger', 'negativeInteger',
  'nonPositiveInteger', 'unsignedInt', 'unsignedLong', 'unsignedShort', 'unsignedByte'].map(X));
const isNumeric = t => INTEGERS.has(t) || t === X('decimal') || t === X('double') || t === X('float');

const term = (v, t) => (v === undefined || v === null ? undefined : { v: String(v), t });
const string = v => term(v, X('string'));
const bool = b => (b === undefined ? undefined : { v: String(b), t: X('boolean') });
const isString = x => x.t === X('string') || x.t.startsWith('@');
const boolValue = x => (['true', '1'].includes(x.v) ? true : ['false', '0'].includes(x.v) ? false : undefined);

// ---------- numbers ----------
// integers and decimals are exact: { i, s } is i / 10^s. Doubles and floats are { n }
const MAX_DIGITS = 1000;
const exact = s => {
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || !(m[2] || m[3]) || s.length > MAX_DIGITS) return undefined;
  const f = (m[3] ?? '').replace(/0+$/, '');
  return { i: BigInt(m[2] + f) * (m[1] === '-' ? -1n : 1n), s: f.length };
};
const double = s => (/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(s) ? Number(s) : /^\+?INF$/.test(s) ? Infinity : s === '-INF' ? -Infinity : s === 'NaN' ? NaN : undefined);
const number = x => {
  if (!x || !isNumeric(x.t)) return undefined;
  const s = x.v.trim();
  if (x.t === X('double') || x.t === X('float')) { const n = double(s); return n === undefined ? undefined : { n, t: x.t }; }
  const e = x.t === X('decimal') || !s.includes('.') ? exact(s) : undefined;
  return e ? { ...e, t: x.t } : undefined;
};
const toDouble = a => (a.n !== undefined ? a.n : Number(exactText(a)));
const exactText = ({ i, s }) => {
  const d = (i < 0n ? -i : i).toString().padStart(s + 1, '0');
  return `${i < 0n ? '-' : ''}${s ? `${d.slice(0, -s)}.${d.slice(-s)}` : d}`;
};
const scale = (a, s) => a.i * 10n ** BigInt(s - a.s);
const doubleText = n => (Number.isNaN(n) ? 'NaN' : n === Infinity ? 'INF' : n === -Infinity ? '-INF' : String(n));
const trimmed = ({ i, s }) => { while (s > 0 && i % 10n === 0n) { i /= 10n; s--; } return { i, s }; };
const numberTerm = a => {
  if (a === undefined) return undefined;
  if (a.n !== undefined) return term(doubleText(a.t === X('float') ? Math.fround(a.n) : a.n), a.t);
  const text = exactText(trimmed(a));
  return term(a.t === X('decimal') && !text.includes('.') ? `${text}.0` : text, a.t);
};
const compareNumbers = (a, b) => {
  if (a.n === undefined && b.n === undefined) { const s = Math.max(a.s, b.s), [x, y] = [scale(a, s), scale(b, s)]; return x < y ? -1 : x > y ? 1 : 0; }
  const [x, y] = [toDouble(a), toDouble(b)];
  return x < y ? -1 : x > y ? 1 : x === y ? 0 : undefined;
};
// division keeps 18 digits after the point, rounded half away from zero
const DIVISION_DIGITS = 18;
const divide = (a, b) => {
  const s = Math.max(a.s, b.s), n = scale(a, s) * 10n ** BigInt(DIVISION_DIGITS), d = scale(b, s);
  const q = n / d, r = n % d, abs = x => (x < 0n ? -x : x);
  return { i: abs(r) * 2n >= abs(d) ? q + ((n < 0n) === (d < 0n) ? 1n : -1n) : q, s: DIVISION_DIGITS };
};
const arithmetic = (op, a, b) => {
  if (!a || !b) return undefined;
  const t = [X('double'), X('float')].find(k => a.t === k || b.t === k) ?? (op === '/' || a.t === X('decimal') || b.t === X('decimal') ? X('decimal') : X('integer'));
  if (a.n !== undefined || b.n !== undefined) {
    const [x, y] = [toDouble(a), toDouble(b)];
    return { n: op === '+' ? x + y : op === '-' ? x - y : op === '*' ? x * y : x / y, t };
  }
  if (op === '/') return b.i === 0n ? undefined : { ...divide(a, b), t };
  if (op === '*') return { i: a.i * b.i, s: a.s + b.s, t };
  const s = Math.max(a.s, b.s);
  return { i: op === '+' ? scale(a, s) + scale(b, s) : scale(a, s) - scale(b, s), s, t };
};
const rounded = (op, a) => {
  if (a.n !== undefined) return { ...a, n: op === 'abs' ? Math.abs(a.n) : op === 'ceil' ? Math.ceil(a.n) : op === 'floor' ? Math.floor(a.n) : Math.floor(a.n + 0.5) };
  if (op === 'abs') return { ...a, i: a.i < 0n ? -a.i : a.i };
  if (a.s === 0) return a;
  const d = 10n ** BigInt(a.s), floor = i => i / d - (i % d < 0n ? 1n : 0n);
  return { ...a, s: 0, i: op === 'floor' ? floor(a.i) : op === 'ceil' ? -floor(-a.i) : floor(a.i + d / 2n) };
};

// ---------- dates ----------
const DATE = /^(-?\d{4,})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d):(\d\d)(\.\d+)?)?(Z|[+-]\d\d:\d\d)?$/;
const date = (x, types = [X('dateTime')]) => {
  const m = types.includes(x.t) ? DATE.exec(x.v.trim()) : null;
  if (!m || (x.t === X('dateTime') && m[4] === undefined) || (x.t === X('date') && m[4] !== undefined)) return undefined;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(p => Number(p ?? 0));
  const base = new Date(0); base.setUTCFullYear(y, mo - 1, d);
  if (base.getUTCMonth() !== mo - 1 || base.getUTCDate() !== d || (h > 23 && !(h === 24 && !mi && !s && !Number(m[7] ?? 0))) || mi > 59 || s > 59) return undefined;
  const z = m[8], offset = !z || z === 'Z' ? 0 : (z[0] === '-' ? -1 : 1) * (Number(z.slice(1, 3)) * 60 + Number(z.slice(4)));
  // microseconds, so that values of the same instant in different time zones are equal
  return { y, mo, d, h, mi, s, fraction: m[7] ?? '', zone: z ?? '', time: (base.getTime() + ((h * 60 + mi - offset) * 60 + s) * 1000) * 1000 + Math.round(Number(m[7] ?? 0) * 1e6) };
};

// ---------- comparison ----------
// UTF-8 byte order, which differs from JavaScript's for characters past U+FFFF
const unit = (s, i) => { const u = s.charCodeAt(i); return u >= 0xe000 ? u - 0x800 : u >= 0xd800 ? u + 0x2000 : u; };
const compareText = (a, b) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return unit(a, i) - unit(b, i);
  return a.length - b.length;
};
// the order of two literals whose values are known and of the same kind
const order = (a, b) => {
  const [x, y] = [number(a), number(b)];
  if (x && y) return { c: compareNumbers(x, y) };
  if (a.t !== b.t) return undefined;
  if (a.t === X('string')) return { c: compareText(a.v, b.v) };
  if (a.t === X('boolean')) { const [p, q] = [boolValue(a), boolValue(b)]; return p === undefined || q === undefined ? undefined : { c: Number(p) - Number(q) }; }
  if (a.t === X('dateTime') || a.t === X('date')) { const [p, q] = [date(a, [a.t]), date(b, [b.t])]; return p && q ? { c: p.time - q.time } : undefined; }
  return undefined;
};
const kind = x => (number(x) ? 'n' : x.t === X('string') ? 's' : x.t === X('boolean') && boolValue(x) !== undefined ? 'b'
  : x.t === X('dateTime') && date(x) ? 'd' : x.t === X('date') && date(x, [X('date')]) ? 'D' : undefined);
// RDFterm-equal: values for known types, identity otherwise; two different literals of unknown types are an error
const equal = (a, b) => {
  if (!a || !b) return undefined;
  const o = order(a, b);
  if (o) return o.c === 0;
  if (a.v === b.v && a.t === b.t) return true;
  if ([a, b].some(x => x.t === 'I' || x.t === 'B' || x.t.startsWith('@'))) return false;
  const [p, q] = [kind(a), kind(b)];
  return p && q && p !== q ? false : undefined;
};
const less = { '<': c => c < 0, '>': c => c > 0, '<=': c => c <= 0, '>=': c => c >= 0 };
const compare = (op, a, b) => {
  if (!a || !b) return undefined;
  const o = order(a, b);
  return o ? (o.c === undefined ? false : less[op](o.c)) : undefined;
};

/** The effective boolean value */
export const ebv = x => {
  if (!x) return undefined;
  if (x.t === X('boolean')) return boolValue(x) ?? false;
  if (isNumeric(x.t)) { const n = number(x); return n ? (n.n !== undefined ? n.n !== 0 && !Number.isNaN(n.n) : n.i !== 0n) : false; }
  return isString(x) ? x.v.length > 0 : undefined;
};

// ---------- strings ----------
const compatible = (a, b) => a && b && isString(a) && isString(b) && (b.t === X('string') || b.t === a.t);
const escapeRegex = s => s.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
// XPath regular expression flags (s, m, i, x, q)
const regexes = new Map();
const regex = (pattern, flags, extra = '') => {
  const key = `${flags}/${extra}/${pattern}`;
  if (!regexes.has(key)) {
    if (regexes.size > 100) regexes.clear();
    let p = pattern;
    if (flags.includes('q')) p = escapeRegex(p);
    else if (flags.includes('x')) { let inside = false; p = [...p].filter(c => { if (c === '[') inside = true; if (c === ']') inside = false; return inside || !/[\t\n\r ]/.test(c); }).join(''); }
    const compile = f => { try { return new RegExp(p, f + ['i', 'm', 's'].filter(x => flags.includes(x)).join('') + extra); } catch { return undefined; } };
    regexes.set(key, /[^smixq]/.test(flags) ? undefined : compile('u') ?? compile(''));
  }
  return regexes.get(key);
};
const encoder = new TextEncoder();
const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
const HASHES = { md5, sha1, sha256, sha384, sha512 };
export const encodeUri = s => [...encoder.encode(s)].map(b => (/[A-Za-z0-9._~-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`)).join('');
const ABSOLUTE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const IRI = /^[^\x00-\x20<>"{}|^`\\]*$/;
const canonicalDouble = n => {
  if (!Number.isFinite(n)) return doubleText(n);
  if (n === 0) return Object.is(n, -0) ? '-0.0E0' : '0.0E0';
  const [m, e] = n.toExponential().split('e');
  return `${m.includes('.') ? m : `${m}.0`}E${Number(e)}`;
};

// ---------- casts ----------
const casts = {
  [X('string')]: a => {
    if (a.t === 'B') return undefined;
    if (a.t === X('boolean')) return string(boolValue(a));
    const n = number(a);
    if (!n) return isNumeric(a.t) ? undefined : string(a.v);
    if (n.n === undefined) return string(exactText(trimmed(n)));
    const x = Math.abs(n.n);
    return string(!Number.isFinite(x) || x === 0 || (x >= 1e-6 && x < 1e6) ? doubleText(n.n) : canonicalDouble(n.n));
  },
  [X('boolean')]: a => {
    const n = number(a);
    return bool(n ? ebv(a) : a.t === X('boolean') || a.t === X('string') ? boolValue({ v: a.v.trim() }) : undefined);
  },
  [X('date')]: a => {
    const d = date(a, [X('date'), X('dateTime')]) ?? (a.t === X('string') ? date({ v: a.v, t: X('date') }, [X('date')]) : undefined);
    return d && term(/^-?\d{4,}-\d\d-\d\d/.exec(a.v.trim())[0] + d.zone, X('date'));
  },
  [X('dateTime')]: a => {
    const full = date(a.t === X('string') ? { v: a.v, t: X('dateTime') } : a);
    if (full) return term(a.v.trim(), X('dateTime'));
    const d = date(a, [X('date')]);
    return d && term(`${/^-?\d{4,}-\d\d-\d\d/.exec(a.v.trim())[0]}T00:00:00${d.zone}`, X('dateTime'));
  },
};
const castNumber = (type, a) => {
  const n = number(a) ?? (a.t === X('boolean') && boolValue(a) !== undefined ? { i: boolValue(a) ? 1n : 0n, s: 0 } : a.t === X('string') ? number({ v: a.v, t: type }) : undefined);
  if (!n) return undefined;
  if (type === X('double') || type === X('float')) return numberTerm({ n: toDouble(n), t: type });
  const e = n.n === undefined ? n : Number.isFinite(n.n) ? exactOfDouble(n.n) : undefined;
  return e && numberTerm(type === X('integer') ? { i: e.i / 10n ** BigInt(e.s), s: 0, t: type } : { ...e, t: type });
};
const exactOfDouble = n => {
  const [, sign, a, b = '', e] = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(n.toExponential());
  const s = b.length - Number(e), i = BigInt(sign + a + b);
  return s >= 0 ? { i, s } : { i: i * 10n ** BigInt(-s), s: 0 };
};

// ---------- functions ----------
const part = (a, k) => { const d = a && date(a, [X('dateTime'), X('date')]); return d && term(d[k], X('integer')); };
const withString = (a, f) => (a && isString(a) ? term(f(a.v), a.t) : undefined);
const numeric = (a, f) => { const n = number(a); return n && numberTerm(f(n)); };
const FUNCTIONS = {
  '=': (a, b) => bool(equal(a, b)),
  '!=': (a, b) => { const e = equal(a, b); return bool(e === undefined ? undefined : !e); },
  ...Object.fromEntries(Object.keys(less).map(op => [op, (a, b) => bool(compare(op, a, b))])),
  ...Object.fromEntries(['+', '-', '*', '/'].map(op => [op, (a, b) => numberTerm(arithmetic(op, number(a), number(b)))])),
  'unary-': a => numeric(a, n => ({ ...(n.n !== undefined ? { n: -n.n } : { i: -n.i, s: n.s }), t: INTEGERS.has(n.t) ? X('integer') : n.t })),
  uplus: a => numeric(a, n => ({ ...n, t: INTEGERS.has(n.t) ? X('integer') : n.t })),
  isiri: a => a && bool(a.t === 'I'),
  isblank: a => a && bool(a.t === 'B'),
  isliteral: a => a && bool(a.t !== 'I' && a.t !== 'B'),
  isnumeric: a => a && bool(number(a) !== undefined),
  str: a => (a && a.t !== 'B' ? string(a.v) : undefined),
  lang: a => (a && a.t !== 'I' && a.t !== 'B' ? string(a.t.startsWith('@') ? a.t.slice(1) : '') : undefined),
  datatype: a => (a && a.t !== 'I' && a.t !== 'B' ? term(a.t.startsWith('@') ? 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString' : a.t, 'I') : undefined),
  contains: (a, b) => (compatible(a, b) ? bool(a.v.includes(b.v)) : undefined),
  strstarts: (a, b) => (compatible(a, b) ? bool(a.v.startsWith(b.v)) : undefined),
  strends: (a, b) => (compatible(a, b) ? bool(a.v.endsWith(b.v)) : undefined),
  regex: (a, p, f) => { const r = a && p && isString(a) && regex(p.v, f?.v ?? ''); return r ? bool(r.test(a.v)) : undefined; },
  replace: (a, p, r, f) => {
    const re = a && p && r && isString(a) && regex(p.v, f?.v ?? '', 'g');
    // XPath writes groups as $1 and escapes as \$; $& and $` mean nothing there
    return re ? term(a.v.replace(re, (...m) => r.v.replace(/\\(.)|\$(\d)/g, (_, c, d) => c ?? (d === '0' ? m[0] : typeof m[Number(d)] === 'string' && Number(d) < m.findIndex(x => typeof x === 'number') ? m[Number(d)] : ''))), a.t) : undefined;
  },
  strlen: a => (a && isString(a) ? term([...a.v].length, X('integer')) : undefined),
  ucase: a => withString(a, s => s.toUpperCase()),
  lcase: a => withString(a, s => s.toLowerCase()),
  // the language tag survives only when every argument has the same one
  concat: (...xs) => (xs.every(x => x && isString(x)) ? term(xs.map(x => x.v).join(''), xs.length && xs.every(x => x.t === xs[0].t) ? xs[0].t : X('string')) : undefined),
  substr: (a, s, ...rest) => {
    const [from, length] = [s, ...rest].map(x => { const n = x && number(x); return n && Math.floor(toDouble(n) + 0.5); });
    if (!a || !isString(a) || from === undefined || (rest.length && length === undefined)) return undefined;
    return term([...a.v].filter((_, i) => i + 1 >= from && (length === undefined || i + 1 < from + length)).join(''), a.t);
  },
  ...Object.fromEntries(['abs', 'ceil', 'floor', 'round'].map(op => [op, a => numeric(a, n => rounded(op, n))])),
  year: a => part(a, 'y'), month: a => part(a, 'mo'), day: a => part(a, 'd'), hours: a => part(a, 'h'), minutes: a => part(a, 'mi'),
  seconds: a => { const d = a && date(a); return d && numberTerm({ ...exact(`${d.s}${d.fraction}`), t: X('decimal') }); },
  tz: a => { const d = a && date(a, [X('dateTime'), X('date')]); return d && string(d.zone); },
  timezone: a => {
    const z = a && date(a, [X('dateTime'), X('date')])?.zone;
    if (!z) return undefined;
    const [h, m] = z === 'Z' ? [0, 0] : [Number(z.slice(1, 3)), Number(z.slice(4))];
    return term(h || m ? `${z[0] === '-' ? '-' : ''}PT${h ? `${h}H` : ''}${m ? `${m}M` : ''}` : 'PT0S', X('dayTimeDuration'));
  },
  sameterm: (a, b) => (a && b ? bool(a.v === b.v && a.t === b.t) : undefined),
  // no match gives an empty simple literal; a match keeps the first argument's tag
  strbefore: (a, b) => { if (!compatible(a, b)) return undefined; const i = a.v.indexOf(b.v); return i < 0 ? string('') : term(a.v.slice(0, i), a.t); },
  strafter: (a, b) => { if (!compatible(a, b)) return undefined; const i = a.v.indexOf(b.v); return i < 0 ? string('') : term(a.v.slice(i + b.v.length), a.t); },
  ...Object.fromEntries(Object.entries(HASHES).map(([n, f]) => [n, a => (a && isString(a) ? string(hex(f(encoder.encode(a.v)))) : undefined)])),
  encode_for_uri: a => (a && isString(a) ? string(encodeUri(a.v)) : undefined),
  langmatches: (a, b) => (a && b ? bool(b.v === '*' ? a.v !== '' : a.v.toLowerCase() === b.v.toLowerCase() || a.v.toLowerCase().startsWith(`${b.v.toLowerCase()}-`)) : undefined),
  strlang: (a, l) => (a?.t === X('string') && l && isString(l) && /^[A-Za-z]+(-[A-Za-z0-9]+)*$/.test(l.v) ? term(a.v, `@${l.v.toLowerCase()}`) : undefined),
  strdt: (a, d) => (a?.t === X('string') && d?.t === 'I' && d.v.includes(':') ? term(a.v, d.v) : undefined),
  uuid: () => term(`urn:uuid:${crypto.randomUUID()}`, 'I'),
  struuid: () => string(crypto.randomUUID()),
  rand: () => numberTerm({ n: Math.random(), t: X('double') }),
  // one blank node per call and solution
  bnode: () => term(`bnode${crypto.randomUUID().replaceAll('-', '')}`, 'B'),
  ...Object.fromEntries(Object.entries(casts).map(([t, f]) => [t, a => a && f(a)])),
  ...Object.fromEntries(['integer', 'decimal', 'double', 'float'].map(X).map(t => [t, a => a && castNumber(t, a)])),
};
const ALIASES = { isuri: 'isiri', uri: 'iri', unaryminus: 'unary-', uminus: 'unary-' };
const LAZY = new Set(['&&', '||', '!', 'if', 'coalesce', 'in', 'notin', 'bound', 'exists', 'notexists', 'now', 'iri']);
const operator = e => { const op = e.type === 'functionCall' ? e.function.value : e.operator.toLowerCase(); return ALIASES[op] ?? op; };

/** Whether evaluate knows the function */
export const isSupported = e => { const op = operator(e); return LAZY.has(op) || Object.hasOwn(FUNCTIONS, op); };

/**
 * A SPARQL expression as a function of its leaves. leaf(e) gives, for a variable, an aggregate or an EXISTS, a function
 * from the row's values to a term (a boolean for EXISTS)
 */
export const evaluator = (e, leaf, { baseIRI, now }) => {
  const compile = x => {
    if (x.termType === 'NamedNode') { const c = term(x.value, 'I'); return () => c; }
    if (x.termType === 'Literal') { const c = term(x.value, x.language ? `@${x.language.toLowerCase()}` : x.datatype.value); return () => c; }
    if (x.termType || x.type === 'aggregate') return leaf(x);
    const op = operator(x);
    if (op === 'exists' || op === 'notexists') { const f = leaf(x); return row => bool(f(row) === (op === 'exists')); }
    if (op === 'bound') return leaf(x);
    if (op === 'in' || op === 'notin') {
      const a = compile(x.args[0]), list = x.args[1].map(compile);
      return row => {
        const v = a(row), found = list.map(f => equal(v, f(row)));
        const r = found.includes(true) ? true : found.includes(undefined) ? undefined : false;
        return bool(op === 'in' || r === undefined ? r : !r);
      };
    }
    const args = x.args.map(compile);
    switch (op) {
      case '&&': return row => { const a = ebv(args[0](row)); if (a === false) return bool(false); const b = ebv(args[1](row)); return bool(b === false ? false : a === undefined || b === undefined ? undefined : true); };
      case '||': return row => { const a = ebv(args[0](row)); if (a === true) return bool(true); const b = ebv(args[1](row)); return bool(b === true ? true : a === undefined || b === undefined ? undefined : false); };
      case '!': return row => { const a = ebv(args[0](row)); return bool(a === undefined ? undefined : !a); };
      case 'if': return row => { const c = ebv(args[0](row)); return c === undefined ? undefined : args[c ? 1 : 2](row); };
      case 'coalesce': return row => { for (const f of args) { const v = f(row); if (v) return v; } return undefined; };
      case 'now': return () => now;
      case 'iri': return row => {
        const a = args[0](row);
        if (!a || !(a.t === 'I' || (a.t === X('string') && IRI.test(a.v)))) return undefined;
        return term(ABSOLUTE.test(a.v) || !baseIRI ? a.v : baseIRI.replace(/[^/]*$/, '') + a.v, 'I');
      };
      default: { const f = FUNCTIONS[op]; return row => f(...args.map(a => a(row))); }
    }
  };
  return compile(e);
};

// ---------- aggregates ----------
/** The aggregate of a group's terms, one entry per solution, undefined where the expression has no value */
export const aggregate = (name, all, { distinct, separator = ' ' }) => {
  const bound = all.filter(Boolean);
  const xs = distinct ? [...new Map(bound.map(x => [`${x.t}\n${x.v}`, x])).values()] : bound;
  const sum = () => xs.map(number).reduce((a, b) => a && b && arithmetic('+', a, b), { i: 0n, s: 0, t: X('integer') });
  switch (name) {
    // an unbound or non-numeric value in the group makes the sum an error
    case 'sum': return bound.length < all.length ? undefined : numberTerm(sum());
    case 'avg': {
      if (bound.length < all.length) return undefined;
      return numberTerm(xs.length ? arithmetic('/', sum(), { i: BigInt(xs.length), s: 0, t: X('integer') }) : sum());
    }
    case 'min': case 'max': {
      const rank = x => (x.t === 'B' ? 1 : x.t === 'I' ? 2 : number(x) ? 3 : 4);
      const cmp = (a, b) => rank(a) - rank(b) || (rank(a) === 3 ? compareNumbers(number(a), number(b)) : (sortNumber(a.v, a.t) ?? 0) - (sortNumber(b.v, b.t) ?? 0)) || compareText(a.v, b.v);
      return xs.reduce((a, b) => (a === undefined || (name === 'min' ? cmp(b, a) < 0 : cmp(b, a) > 0) ? b : a), undefined);
    }
    // any value is allowed; take the smallest so that answers do not change between runs
    case 'sample': return xs.reduce((a, b) => (a === undefined || compareText(b.v, a.v) < 0 ? b : a), undefined);
    // CONCAT accepts only strings, so a number or IRI in the group is an error
    case 'group_concat': return xs.every(isString) ? string(xs.map(x => x.v).join(separator)) : undefined;
    default: return undefined;
  }
};
export const AGGREGATES = new Set(['sum', 'avg', 'min', 'max', 'sample', 'group_concat']);

// ---------- columns ----------
/** The RDF lexical form of a column's JavaScript value (R2RML 10.2) */
export const lexicalForm = (value, xsd) => {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) { const s = value.toISOString(); return xsd === X('date') ? s.slice(0, 10) : s.replace(/\.?0*Z$/, ''); }
  if (xsd === X('double')) { const n = Number(value); return canonicalDouble(n); }
  if (xsd === X('hexBinary') && value instanceof Uint8Array) return hex(value).toUpperCase();
  if (xsd === X('dateTime')) return String(value).replace(' ', 'T');
  return String(value);
};
/** The number an ORDER BY key sorts by (seconds since 1970 for a date-time), or null */
export const sortNumber = (v, t) => { const x = v == null || t == null ? undefined : { v, t }, n = number(x), d = x && !n && date(x); return n ? toDouble(n) : d ? d.time / 1e6 : null; };
export const checkedIri = (v, base) => {
  if (v == null) return null;
  const full = ABSOLUTE.test(v) ? v : (base ?? '') + v;
  if (!ABSOLUTE.test(full) || !IRI.test(full)) throw new Error(`data error: not an IRI: ${full}`);
  return full;
};
export const resolveIri = (v, base) => (v == null ? null : ABSOLUTE.test(v) ? v : base + v);
