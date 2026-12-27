// Adapt Traqula's SPARQL 1.1 tree to the terms and patterns used by the SQL translator.
import { LexerBuilder, ParserBuilder } from '@traqula/core';
import { queryUnitParserBuilder, updateParserBuilder } from '@traqula/parser-sparql-1-1';
import { AstFactory, completeParseContext, gram, lex, updateNoReuseBlankNodeLabels } from '@traqula/rules-sparql-1-1';
import { Unsupported } from './errors.js';

const MAX_DEPTH = 200;
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const named = value => ({ termType: 'NamedNode', value });
// COUNT(*) serializes its wildcard as {} in the aggregate column key.
const wildcard = Object.create({ termType: 'Wildcard', value: '*' });

// Share the grammar, but give every parse its own blank node counter and prefix map.
// Source positions distinguish abbreviated triples and numbers from explicit terms.
// Match separators only at token boundaries. Like GROUP BY, NOT and the next
// keyword may also be adjacent. Prefixed names take precedence over keywords.
const gap = `(?:${lex.patterns.atLeastOneBlankPattern.source})?`;
const grammar = LexerBuilder.create(lex.sparql11LexerBuilder)
  .replace({ ...lex.builtIn.notexists, PATTERN: new RegExp(`not${gap}exists`, 'i') })
  .replace({ ...lex.notIn, PATTERN: new RegExp(`not${gap}in`, 'i') })
  // SPARQL DECIMAL allows zero digits before the decimal point.
  .replace({ ...lex.terminals.decimal, PATTERN: /\d*\.\d+/ })
  .replace({ ...lex.terminals.decimalPositive, PATTERN: /\+\d*\.\d+/ })
  .replace({ ...lex.terminals.decimalNegative, PATTERN: /-\d*\.\d+/ });
const config = { tokenVocabulary: grammar.tokenVocabulary, lexerConfig: { positionTracking: 'full' } };
// Check row length while the parser still has positional values. Repeated
// variable names coalesce into a single key in the resulting VALUES object.
function build(builder) {
  return ParserBuilder.create(builder).patchRule({
    ...gram.inlineDataFull,
    impl: dsl => {
      const read = gram.inlineDataFull.impl(dsl);
      return context => read({ ...context, skipValidation: false });
    },
  }).patchRule({
    // PathNegatedPropertySet also permits an empty set. The lexer emits
    // NIL for both () and ( WS* ), distinct from an opening parenthesis.
    ...gram.pathNegatedPropertySet,
    impl: ({ ACTION, CONSUME, OR, OPTION, MANY, SUBRULE1, SUBRULE2, SUBRULE3 }) => context => {
      const f = context?.astFactory;
      const start = CONSUME(lex.symbols.exclamation);
      // The factory requires a nonempty path. Comments inside an empty
      // pair of parentheses produce separate tokens instead of NIL.
      const empty = end => ({ type: 'path', subType: '!', items: [], loc: f.sourceLocation(start, end) });
      return OR([
        { ALT: () => {
          const nil = CONSUME(lex.terminals.nil);
          return ACTION(() => empty(nil));
        } },
        { ALT: () => {
          const item = SUBRULE1(gram.pathOneInPropertySet);
          return ACTION(() => f.path('!', [item], f.sourceLocation(start, item)));
        } },
        { ALT: () => {
          const open = CONSUME(lex.symbols.LParen);
          const items = [];
          OPTION(() => {
            items.push(SUBRULE2(gram.pathOneInPropertySet));
            MANY(() => {
              CONSUME(lex.symbols.pipe);
              items.push(SUBRULE3(gram.pathOneInPropertySet));
            });
          });
          const close = CONSUME(lex.symbols.RParen);
          return ACTION(() => {
            if (!items.length) return empty(close);
            const item = items.length === 1 ? items[0] : f.path('|', items, f.sourceLocation(open, close));
            return f.path('!', [item], f.sourceLocation(start, close));
          });
        } },
      ]);
    },
  }).build(config);
}
const parser = build(queryUnitParserBuilder);
let updates;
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
  for (const { image, tokenType } of tokens(source)) {
    const empty = tokenType === lex.terminals.nil || tokenType === lex.terminals.anon;
    if (empty || image === '(' || image === '{' || image === '[') {
      if (++depth > MAX_DEPTH) throw new Unsupported(`brackets nested deeper than ${MAX_DEPTH}`);
      if (empty) depth--;
    } else if (image === ')' || image === '}' || image === ']') depth--;
  }
}

// Keep escaped backslashes intact. A codepoint denoting a quote, backslash or line
// break in a literal must survive lexing without terminating or escaping the string.
function escapes(source) {
  if (!/\\[uU]/.test(source)) return source;
  const escape = /\\\\|\\u([\da-fA-F]{4})|\\U([\da-fA-F]{8})/g;
  // Locate comments without confusing a hash in an IRI or literal with a
  // comment. Mask escapes at the same offsets so the lexer can read them.
  const input = source.includes('#') && tokens(source.replace(escape, m => 'x'.repeat(m.length)));
  let i = 0;
  return source.replace(escape, (match, short, long, offset) => {
    if (!short && !long) return match;
    if (input) {
      while (i < input.length && input[i].startOffset + input[i].image.length <= offset) i++;
      const token = input[i];
      // Comments are skipped or included in a compound keyword.
      if (!token || offset < token.startOffset || /^(not|insert|delete)\s*#/i.test(token.image)) return match;
    }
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

// When the stack runs out below 200 levels, parse inner expressions and
// graph patterns separately. The placeholders cannot occur in the input.
function nestedQuery(source, context, parts) {
  let prefix = '__nested';
  while (source.includes(prefix)) prefix += prefix;
  const save = part => {
    const name = prefix + parts.size;
    parts.set(name, part);
    return '?' + name;
  };
  // Measure the remaining height from the leaves. A shallow sibling (such
  // as a VALUES row or COUNT(*)) never needs splitting at any outer depth.
  const stack = [{}];
  const calls = lex.builtIn.allBuiltInCalls.tokenVocabulary;
  const aggregates = ['count', 'sum', 'min', 'max', 'avg', 'sample', 'groupConcat'].map(k => lex.builtIn[k]);
  let start = 0, text = '', previous, beforePrevious;
  for (const { image, startOffset, tokenType } of tokens(source)) {
    const parent = stack.at(-1);
    if (image === '(' || image === '{' || image === '[') {
      text += source.slice(start, startOffset + 1);
      const group = image === '{';
      if (group) parent.hasGroup = true;
      const aggregate = aggregates.includes(previous);
      const expression = image === '(' && (parent.expression || previous === lex.bind ||
        previous === lex.filter || calls.includes(previous) ||
        // FILTER can take an IRI function call without surrounding parentheses.
        beforePrevious === lex.filter && [lex.terminals.iriRef, lex.terminals.pNameLn, lex.terminals.pNameNs].includes(previous));
      stack.push({ outer: text, open: image, height: 1, expression, aggregate,
        allowAggregate: !group && !aggregate && parent.allowAggregate });
      start = startOffset + 1;
      text = '';
    } else if ((image === ')' || image === '}' || image === ']') && stack.length > 1) {
      text += source.slice(start, startOffset);
      const frame = stack.pop();
      const outer = stack.at(-1);
      let close = image;
      if (frame.height >= 16) {
        if (image === '}' && frame.hasGroup) {
          const group = parser.groupGraphPattern('{' + text + '}', context);
          text = 'FILTER(' + save(group) + ')';
          frame.height = 1;
        } else if (image === ']' && outer.open === '[') {
          // Inside another property list this whole node is an object. The
          // outermost list may stand alone as a triple, so leave it intact.
          text = save(parser.blankNodePropertyListPath('[' + text + ']', context));
          frame.outer = frame.outer.slice(0, -1);
          close = '';
          frame.height = 1;
        } else if (image === ')' && outer.open === '(' && !frame.expression) {
          // Parenthesized graph terms can be either paths or collections.
          // Let the enclosing grammar determine the role of this IRI before
          // parsing the fragment. Only predicates can contain paths.
          const iri = 'urn:' + prefix + parts.size;
          const fragment = '(' + text + ')';
          parts.set(iri, {
            path: () => parser.path(fragment, context),
            collection: () => parser.collectionPath(fragment, context),
          });
          text = '<' + iri + '>';
          frame.outer = frame.outer.slice(0, -1);
          close = '';
          frame.height = 1;
        } else if (image === ')' && frame.expression && !frame.alias && !frame.aggregate) {
          // Keep AS, DISTINCT and aggregate-specific syntax in the enclosing
          // grammar. A function or IN may contain several separate arguments.
          const parseMode = new Set(context.parseMode);
          if (frame.allowAggregate) parseMode.add('canParseAggregate');
          const args = parser.expressionList('(' + text + ')', { ...context, parseMode });
          text = args.val.map(save).join(',');
          frame.height = 1;
        }
      }
      outer.height = Math.max(outer.height ?? 0, frame.height + 1);
      text = frame.outer + text + close;
      start = startOffset + 1;
    } else if (tokenType === lex.as || tokenType === lex.distinct) {
      parent.alias = true;
    } else if ([lex.select, lex.having, lex.order, lex.groupByGroup].includes(tokenType)) {
      parent.expression = true;
      parent.allowAggregate = tokenType !== lex.groupByGroup;
    } else if (tokenType === lex.values || tokenType === lex.where) {
      parent.expression = false;
      parent.allowAggregate = false;
    }
    beforePrevious = previous;
    previous = tokenType;
  }
  if (!parts.size || stack.length !== 1) throw new Unsupported('a query this deeply nested');
  return parser.queryUnit(text + source.slice(start), context);
}

export function parse(source, prefixes, base) {
  source = escapes(source);
  checkDepth(source);
  const context = () => completeParseContext({ skipValidation: true, astFactory: new AstFactory() });
  const parts = new Map();
  let ast;
  try {
    ast = parser.queryUnit(source, context());
  } catch (e) {
    if (e instanceof TypeError) throw new Error(e.message, { cause: e });
    if (e instanceof RangeError) ast = nestedQuery(source, context(), parts);
    else {
      // Only build the Update grammar on a failed query. Valid updates must
      // still raise Unsupported, while malformed requests remain syntax errors.
      updates ??= build(updateParserBuilder);
      try { ast = updates.updateUnit(source, context()); } catch { throw e; }
    }
  }
  const namespaces = new Map(Object.entries(prefixes));
  function declarations(defs) {
    for (const def of defs) {
      const iri = resolve(def.value.value, base);
      if (def.subType === 'base') base = iri;
      else namespaces.set(def.key, iri);
    }
  }
  if (ast.type === 'update') {
    updateNoReuseBlankNodeLabels(ast);
    // Each prologue applies to its operation and subsequent operations.
    for (const { context, operation } of ast.updates) {
      declarations(context);
      const pending = [operation];
      while (pending.length) {
        const node = pending.pop();
        if (node?.subType === 'namedNode') term(node);
        else if (node && typeof node === 'object') {
          for (const child of Object.values(node)) pending.push(child);
        }
      }
    }
    return { type: 'update' };
  }
  declarations(ast.context);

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
        if (parts.get(value)?.path) return term(parts.get(value).path());
        if (prefix === undefined) return named(resolve(value, base));
        if (!namespaces.has(prefix)) throw new Error(`Unknown prefix: ${prefix}`);
        return named(resolve(namespaces.get(prefix) + value, base));
      case 'literal': {
        if (!value.isWellFormed()) throw new Error('Invalid Unicode surrogate pair');
        const language = typeof langOrIri === 'string' ? langOrIri : '';
        const datatype = language ? named(RDF + 'langString') : langOrIri ? term(langOrIri) : named(XSD + 'string');
        const shorthand = langOrIri?.loc?.sourceLocationType === 'noMaterialize';
        return { termType: 'Literal', value: shorthand ? value.toLowerCase() : value, language, datatype };
      }
      default: throw new Error(`Unexpected term: ${t.subType}`);
    }
  }

  function graphNode(node) {
    const part = parts.get(node.value);
    if (node.subType === 'namedNode' && part?.collection) return part.collection();
    if (node.subType === 'variable' && part?.type === 'tripleCollection') return part;
    return node;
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
      const { predicate } = node;
      const subject = graphNode(node.subject), object = graphNode(node.object);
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
    // Traqula removes spaces from operator names but retains comments and tabs.
    let operator = e.operator;
    if (operator.startsWith('not')) operator = subType === 'patternOperation' ? 'notexists' : 'notin';
    if (operator === 'uplus' || operator === 'uminus') operator = operator.toUpperCase();
    const args = subType === 'patternOperation' ? [unwrap(pattern(e.args))] : e.args.map(expression);
    return { type: 'operation', operator, args: ['in', 'notin'].includes(operator) ? [args[0], args.slice(1)] : args };
  }

  const unwrap = p => p.type === 'group' && p.patterns.length === 1 ? p.patterns[0] : p;
  const values = p => p.values.map(row => Object.fromEntries(p.variables.map(({ value }) => {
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
    // Restore a split group's contents before checking BIND scope.
    if (parts.size && nodes.length === 1 && nodes[0].subType === 'filter') {
      const group = parts.get(nodes[0].expression.value);
      if (group?.subType === 'group') nodes = group.patterns;
    }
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
