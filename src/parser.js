// Adapt Traqula's SPARQL 1.1 tree to the terms and patterns used by the SQL translator.
import { sparql11ParserBuilder } from '@traqula/parser-sparql-1-1';
import { AstFactory, completeParseContext, lex, updateNoReuseBlankNodeLabels } from '@traqula/rules-sparql-1-1';
import { Unsupported } from './errors.js';

const MAX_DEPTH = 200;
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const named = value => ({ termType: 'NamedNode', value });
// COUNT(*) serializes its wildcard as {} in the aggregate column key.
const wildcard = Object.create({ termType: 'Wildcard', value: '*' });

// Share the grammar, but give every parse its own blank node counter and prefix map.
// Source positions distinguish abbreviated triples and numbers from explicit terms.
const grammar = lex.sparql11LexerBuilder;
const parser = sparql11ParserBuilder.build({ tokenVocabulary: grammar.tokenVocabulary, lexerConfig: { positionTracking: 'full' } });
let lexer;
function tokens(source) {
  lexer ??= grammar.build({ positionTracking: 'onlyOffset', skipValidations: true });
  return lexer.tokenize(source).tokens;
}

function checkDepth(source) {
  if (source.length <= MAX_DEPTH) return;
  let opens = 0;
  for (const ch of source) if ((ch === '(' || ch === '[' || ch === '{') && ++opens > MAX_DEPTH) break;
  if (opens <= MAX_DEPTH) return;

  let depth = 0;
  for (const { image } of tokens(source)) {
    if (image === '(' || image === '{' || image === '[') {
      if (++depth > MAX_DEPTH) throw new Unsupported(`brackets nested deeper than ${MAX_DEPTH}`);
    } else if (image === ')' || image === '}' || image === ']') depth--;
  }
}

// Keep escaped backslashes intact. A codepoint denoting a quote, backslash or line
// break in a literal must survive lexing without terminating or escaping the string.
function escapes(source) {
  return source.replace(/\\\\|\\u([\da-fA-F]{4})|\\U([\da-fA-F]{8})/g, (match, short, long) => {
    if (!short && !long) return match;
    const code = Number.parseInt(short ?? long, 16);
    if (code > 0x10ffff) throw new Error('Invalid Unicode codepoint');
    const ch = String.fromCodePoint(code);
    return ({ '\n': '\\n', '\r': '\\r', '"': '\\"', "'": "\\'", '\\': '\\\\' })[ch] ?? ch;
  });
}

function resolve(iri, base) {
  if (/^[a-z][a-z0-9.+-]*:/i.test(iri)) return iri;
  if (!base) throw new Error(`Cannot resolve relative IRI ${iri} without a base IRI`);
  if (!iri || iri.startsWith('#')) return base + iri;
  if (iri.startsWith('?')) return base.split('?')[0] + iri;
  if (iri.startsWith('/')) return base.match(/^(?:[a-z]+:\/*)?[^/]*/)[0] + iri;
  return base.slice(0, Math.max(base.lastIndexOf('/'), base.lastIndexOf(':')) + 1) + iri;
}

// Some engines run out of stack below 200 nested expressions. On that path
// parse inner arguments separately, then substitute them only in expressions.
function nestedExpressions(source, context, parts) {
  let prefix = '__nested';
  while (source.includes(prefix)) prefix += prefix;
  const stack = [];
  let start = 0, text = '';
  for (const token of tokens(source)) {
    const { image, startOffset } = token;
    if (image === '(') {
      text += source.slice(start, startOffset + 1);
      stack.push(text);
      start = startOffset + 1;
      text = '';
    } else if (image === ')' && stack.length) {
      text += source.slice(start, startOffset);
      if (stack.length % 24 === 0) {
        const args = parser.expressionList('(' + text + ')', context).val;
        text = args.map(arg => {
          const name = prefix + parts.size;
          parts.set(name, arg);
          return '?' + name;
        }).join(',');
      }
      text = stack.pop() + text + ')';
      start = startOffset + 1;
    }
  }
  if (!parts.size || stack.length) throw new Unsupported('a query this deeply nested');
  return parser.queryOrUpdate(text + source.slice(start), context);
}

export function parse(source, prefixes, base) {
  source = escapes(source);
  checkDepth(source);
  const context = () => completeParseContext({ skipValidation: true, astFactory: new AstFactory() });
  const parts = new Map();
  let ast;
  try {
    ast = parser.queryOrUpdate(source, context());
  } catch (e) {
    // With validation disabled, an overlong VALUES row indexes past the variable list.
    if (e instanceof TypeError) throw new Error(e.message, { cause: e });
    if (!(e instanceof RangeError)) throw e;
    ast = nestedExpressions(source, context(), parts);
  }
  const namespaces = new Map(Object.entries(prefixes));
  for (const def of ast.context ?? []) {
    const iri = resolve(def.value.value, base);
    if (def.subType === 'base') base = iri;
    else namespaces.set(def.key, iri);
  }
  if (ast.type === 'update') {
    updateNoReuseBlankNodeLabels(ast);
    return { type: 'update' };
  }

  function term(t) {
    if (t.type === 'wildcard') return wildcard;
    if (t.type === 'path') return { type: 'path', pathType: t.subType, items: t.items.map(term) };
    if (t.type === 'tripleCollection') return term(t.identifier);
    const { value, prefix, langOrIri } = t;
    switch (t.subType) {
      case 'variable':
        if (parts.has(value)) throw new Unsupported('a query this deeply nested');
        return { termType: 'Variable', value };
      case 'blankNode': return { termType: 'BlankNode', value: t.label.replace(/^e_e_/, 'e_') };
      case 'namedNode':
        if (prefix === undefined) return named(resolve(value, base));
        if (!namespaces.has(prefix)) throw new Error(`Unknown prefix: ${prefix}`);
        return named(resolve(namespaces.get(prefix) + value, base));
      case 'literal': {
        if (!value.isWellFormed()) throw new Error('Invalid Unicode surrogate pair');
        const language = typeof langOrIri === 'string' ? langOrIri : '';
        const datatype = language ? named(RDF + 'langString') : langOrIri ? term(langOrIri) : named(XSD + 'string');
        const shorthand = langOrIri?.loc?.sourceLocationType === 'noMaterialize';
        return { termType: 'Literal', value: shorthand ? value.replace(/^\+/, '').toLowerCase() : value, language, datatype };
      }
      default: throw new Error(`Unexpected term: ${t.subType}`);
    }
  }

  // Emit the enclosing triples before expanding their children. Lists and
  // comma-separated objects keep their order. Semicolon groups expand last to first.
  function triples(nodes, list = false) {
    const result = [];
    let pending = [];
    const flush = () => {
      if (!list) pending.reverse();
      for (const { objects } of pending) for (const node of objects) result.push(...triples(node.triples, node.subType === 'list'));
      pending = [];
    };
    for (const node of nodes) {
      if (node.type === 'tripleCollection') {
        flush();
        result.push(...triples(node.triples, node.subType === 'list'));
        continue;
      }
      const { subject, predicate, object } = node;
      if (subject.loc.start !== undefined) flush();
      if (subject.triples) pending.push({ objects: [subject] });
      result.push({ subject: term(subject), predicate: term(predicate), object: term(object) });
      if (object.triples) {
        const start = predicate.loc.start;
        if (start === undefined || pending.at(-1)?.start !== start) pending.push({ start, objects: [] });
        pending.at(-1).objects.push(object);
      }
    }
    flush();
    return result;
  }

  function expression(e) {
    if (e.subType === 'variable' && parts.has(e.value)) return expression(parts.get(e.value));
    if (e.type !== 'expression') return term(e);
    const { subType, distinct, aggregation, separator } = e;
    if (subType === 'aggregate') {
      // The translator hashes this object to name aggregate columns.
      return { expression: expression(e.expression[0]), type: 'aggregate', aggregation, distinct, separator };
    }
    if (subType === 'functionCall') return { type: subType, args: e.args.map(expression), distinct, function: term(e.function) };
    const operator = ['uplus', 'uminus'].includes(e.operator) ? e.operator.toUpperCase() : e.operator;
    const args = subType === 'patternOperation' ? [unwrap(pattern(e.args))] : e.args.map(expression);
    return { type: 'operation', operator, args: ['in', 'notin'].includes(operator) ? [args[0], args.slice(1)] : args };
  }

  const unwrap = p => p.type === 'group' && p.patterns.length === 1 ? p.patterns[0] : p;
  const values = p => p.values.map(row => Object.fromEntries(p.variables.map(({ value }) => {
    if (!Object.hasOwn(row, value)) throw new Error('Inconsistent VALUES length');
    return ['?' + value, row[value] && term(row[value])];
  })));
  function pattern(p) {
    if (p.type === 'query') return query(p);
    const type = p.subType;
    switch (type) {
      case 'bgp': return { type, triples: triples(p.triples) };
      case 'values': return { type, values: values(p) };
      case 'filter': return { type, expression: expression(p.expression) };
      case 'bind': return { type, variable: term(p.variable), expression: expression(p.expression) };
      case 'union': return { type, patterns: p.patterns.map(pattern).map(unwrap) };
      default: return { type, patterns: patterns(p.patterns), name: p.name && term(p.name) };
    }
  }

  // Even in permissive mode, BIND cannot reuse a triple variable from a
  // preceding basic pattern or group at this level.
  function patterns(nodes) {
    const result = nodes.map(pattern);
    if (result.some(p => p.type === 'bind')) {
      const bound = new Set();
      const collect = p => {
        for (const triple of p.triples ?? []) for (const t of Object.values(triple))
          if (t.termType === 'Variable') bound.add(t.value);
        p.patterns?.forEach(collect);
      };
      for (const p of result) {
        if (p.type === 'bgp' || p.type === 'group') collect(p);
        if (p.type === 'bind' && bound.has(p.variable.value)) throw new Error(`Already bound: ?${p.variable.value}`);
      }
    }
    return result;
  }

  function query(q) {
    const { group, having, order, limitOffset } = q.solutionModifiers;
    const where = patterns(q.where?.patterns ?? []);
    const variables = q.variables?.map(v => v.expression ? { expression: expression(v.expression), variable: term(v.variable) } : term(v));
    if (q.subType === 'select') {
      const name = v => (v.variable ?? v).value;
      if (group && variables[0] === wildcard) throw new Error('SELECT * with GROUP BY');
      if (new Set(variables.map(name)).size !== variables.length) throw new Error('Duplicate SELECT variable');
      for (const p of where) if (p.type === 'query') {
        const inner = new Set(p.variables.map(name));
        for (const v of variables) if (v.variable && inner.has(name(v))) throw new Error(`Already selected: ?${name(v)}`);
      }
    }
    const from = { default: [], named: [] };
    for (const c of q.datasets.clauses) from[c.clauseType].push(term(c.value));
    // Keep the public Unsupported result for standalone template nodes.
    if (q.template?.triples.some(t => t.type === 'tripleCollection')) throw new Unsupported('standalone collection in a CONSTRUCT template');
    return {
      type: 'query', queryType: q.subType.toUpperCase(), base, distinct: q.distinct, reduced: q.reduced,
      variables, template: q.template && triples(q.template.triples), from, where,
      group: group?.groupings.map(g => g.variable ? { expression: expression(g.value), variable: term(g.variable) } : { expression: expression(g) }),
      having: having?.having.map(expression),
      order: order?.orderDefs.map(o => ({ expression: expression(o.expression), descending: o.descending })),
      limit: limitOffset?.limit, offset: limitOffset?.offset,
      values: q.values && values(q.values),
    };
  }
  return query(ast);
}
