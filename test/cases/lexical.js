// Compound keywords can span comments and any SPARQL whitespace.
export default [
  ...['!()', '!( # comment\n )', '! ( \t )'].map(path => [
    `SELECT DISTINCT ?o { <http://e/p/1> ${path} ?o } ORDER BY STR(?o)`,
    '"5"^^integer | "Tokyo" | <http://e/c/Tokyo>',
  ]),
  [String.raw`SELECT ("#\u0041" AS ?x) { # \UFFFFFFFF
    FILTER NOT # \UFFFFFFFF
    EXISTS { FILTER(false) } }`, '"#A"'],
  ['SELECT * { VALUES (?x ?x) { (1 2) } }', '"2"^^integer'],
  ...['', '  ', '\n', '\t', '\r\n', '# comment\n', ' # NOT EXISTS\n# IN\r\n  '].flatMap(gap => [
    [`SELECT ?s { VALUES ?s { <http://e/p/1> <http://e/p/2> } FILTER nOt${gap}ExIsTs { ?s ex:n 30 } }`, '<http://e/p/1>'],
    [`SELECT ?n { VALUES ?n { 1 2 } FILTER(?n NOT${gap}IN (2)) }`, '"1"^^integer'],
  ]),
  ['PREFIX NOTIN: <urn:x:> PREFIX NOTEXISTS: <urn:y:> SELECT * { VALUES (?a ?b) { (NOTIN:a NOTEXISTS:b) } }', '<urn:x:a> <urn:y:b>'],
  ['SELECT ?a ?b ?c { VALUES (?a ?b ?c) { ("NOT  EXISTS" """not#test\nin""" <urn:NOT#EXISTS>) } # NOT\n}', '"NOT  EXISTS" "not#test\nin" <urn:NOT#EXISTS>'],
  ['SELECT ?n (COUNT(*) AS ?c) { VALUES ?n { 1 2 1 } } GROUP# x\nBY ?n ORDER\tBY ?n', '"1"^^integer "2"^^integer | "2"^^integer "1"^^integer'],
  ['SELECT * { VALUES (?x ?y ?z) { (.5 +.5 -.5) } }', '".5"^^decimal "+.5"^^decimal "-.5"^^decimal'],
];
