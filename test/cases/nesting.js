// Parentheses recurse through every operator precedence level, so they use the most stack.
const groups = (n, text) => '{'.repeat(n) + text + '}'.repeat(n);
const parens = (n, text) => '('.repeat(n) + text + ')'.repeat(n);
const one = '"1"^^integer';

export default [
  ...['xsd:boolean', '<http://www.w3.org/2001/XMLSchema#boolean>'].map(cast => [
    'SELECT * { VALUES ?x { 1 } FILTER ' + cast + '(' + parens(40, '?x') + ') }', one,
  ]),
  ['SELECT ?n { <http://e/p/1> ' + parens(40, 'ex:n') + ' ?n }', '"5"^^integer'],
  ['SELECT * WHERE' + groups(10, 'BIND(' + parens(30, '1') + ' AS ?x)'), one],
  ['SELECT * WHERE' + groups(10, 'SELECT (' + parens(30, '1') + ' AS ?x) WHERE {}'), one],
  ['SELECT * WHERE' + groups(10, 'SELECT (COUNT(*) AS ?n) WHERE {BIND(' + parens(30, '1') + ' AS ?x)}'), one],
  ['SELECT (' + parens(40, 'COUNT(*)') + ' AS ?n) WHERE {}', one],
  ['SELECT ?x WHERE' + groups(10, 'VALUES (?x ?y) {(1 2)} FILTER ' + parens(30, '?x < ?y')), one],
  ['SELECT ?x WHERE {} GROUP BY (' + parens(40, '1') + ' AS ?x)', one],
];
