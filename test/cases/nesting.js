// Exercise grammar boundaries inside deep expressions and graph patterns.
const groups = (n, text) => '{'.repeat(n) + text + '}'.repeat(n);
const parens = (n, text) => '('.repeat(n) + text + ')'.repeat(n);
const one = '"1"^^integer';

export default [
  ...['xsd:boolean', '<http://www.w3.org/2001/XMLSchema#boolean>'].map(cast => [
    'SELECT * { VALUES ?x { 1 } FILTER ' + cast + '(' + parens(180, '?x') + ') }', one,
  ]),
  ['SELECT ?n { <http://e/p/1> ' + parens(199, 'ex:n') + ' ?n }', '"5"^^integer'],
  ['SELECT * WHERE' + groups(23, 'BIND(' + parens(175, '1') + ' AS ?x)'), one],
  ['SELECT * WHERE' + groups(23, 'SELECT (' + parens(175, '1') + ' AS ?x) WHERE {}'), one],
  ['SELECT * WHERE' + groups(22, 'SELECT (COUNT(*) AS ?n) WHERE {BIND(' + parens(175, '1') + ' AS ?x)}'), one],
  ['SELECT (' + parens(198, 'COUNT(*)') + ' AS ?n) WHERE {}', one],
  ['SELECT ?x WHERE' + groups(22, 'VALUES (?x ?y) {(1 2)} FILTER ' + parens(177, '?x < ?y')), one],
  ['SELECT ?x WHERE {} GROUP BY (' + parens(198, '1') + ' AS ?x)', one],
];
