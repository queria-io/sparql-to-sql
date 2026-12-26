// An expression with an error has no value: the variable stays unbound, and COALESCE and COUNT skip it
export default [
  ['SELECT (COALESCE(IRI("a b"), "x") AS ?r) {}', '"x"'],
  ['SELECT (COALESCE(STR(BNODE()), "x") AS ?r) {}', '"x"'],
  ['SELECT (COALESCE(STRDT("a", "not an IRI"), "x") AS ?r) {}', '"x"'],
  ['SELECT (COALESCE(TIMEZONE("2020-01-01T00:00:00Z"), "x") AS ?r) {}', '"x"'],
  ['SELECT ?name { ?s ex:name ?name BIND(IRI(CONCAT(?name, " ")) AS ?x) FILTER(!BOUND(?x)) } ORDER BY ?name LIMIT 1', '"Kyoto"'],
  ['SELECT (COUNT(?x) AS ?r) { ?s ex:name ?name BIND(IRI(CONCAT(?name, " ")) AS ?x) }', '"0"^^integer'],
  ['SELECT (COUNT(IRI(CONCAT(?name, " "))) AS ?r) { ?s ex:name ?name }', '"0"^^integer'],
  ['SELECT ?name ?x { ?s ex:name ?name BIND(IRI(CONCAT(?name, " ")) AS ?x) OPTIONAL { ?s ex:n ?x } FILTER(?name = "Tokyo") }', '"Tokyo" "5"^^integer'],
  ['SELECT (COUNT(*) AS ?r) { { SELECT (IRI(CONCAT(?name, " ")) AS ?x) { ?s ex:name ?name } } FILTER(BOUND(?x)) }', '"0"^^integer'],
  ['SELECT ?name ?x { ?s ex:name ?name BIND(LANG(?s) AS ?x) OPTIONAL { ?s ex:n ?x } FILTER(?name = "Tokyo") }', '"Tokyo" "5"^^integer'],
  ['SELECT ?name ?x { ?s ex:name ?name BIND(1 / 0 AS ?x) OPTIONAL { ?s ex:n ?x } FILTER(?name = "Tokyo") }', '"Tokyo" "5"^^integer'],
  ['SELECT (COUNT(*) AS ?r) { ?s ex:name ?name } GROUP BY (IRI(CONCAT(?name, " ")) AS ?k)', '"5"^^integer'],
  ['SELECT (COALESCE(xsd:string(IRI("a b")), "x") AS ?r) {}', '"x"'],
];
