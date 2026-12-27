// SPARQL syntax that changes the terms, graph patterns or solution modifiers
export default [
  ['BASE <http://e/> PREFIX p: <p/> SELECT * { p:1 <name> ?name }', '"Tokyo"'],
  ['SELECT * { VALUES (?a ?b ?c ?d ?e) { (+2 -1.5 2.5E0 TRUE false) } }', '"+2"^^integer "-1.5"^^decimal "2.5e0"^^double "true"^^boolean "false"^^boolean'],
  ['SELECT * WHERE { VALUES (?i ?d ?f) { (+5 +1.5 +2E3) } }', '"+5"^^integer "+1.5"^^decimal "+2e3"^^double'],
  ['SELECT ?name WHERE { [ ex:n 5; ex:name ?name ] . }', '"Tokyo"'],
  ['SELECT ?name WHERE { [ ex:n +5; ex:name ?name ] . }', ''],
  [String.raw`SELECT * { VALUES ?s { "a\\b\u0041\U0001F600" } }`, '"a\\bA😀"'],
  ['SELECT * { [ ex:name ?city, "Tokyo"; ex:n ?n ] }', '"Tokyo" "5"^^integer'],
  ['SELECT * { _:x ex:name ?city FILTER(?n IN (1, 10)) _:x ex:n ?n } ORDER BY ?n', '"Osaka" "1"^^integer | "Kyoto" "10"^^integer'],
  ['SELECT * { [] ex:name "Tokyo" . _:g_0 ex:name ?name; ex:n 30 }', '"Osaka"'],
  ['SELECT * { <http://e/p/1> ex:name/^ex:name/ex:n ?n }', '"5"^^integer'],
  ['SELECT ?city (COUNT(DISTINCT ?s) AS ?c) { ?s ex:name ?name } GROUP BY (?name AS ?city) HAVING(COUNT(*) > 0) ORDER BY DESC(?c) ?city LIMIT 2', '"Osaka" "2"^^integer | "Kyoto" "1"^^integer'],
  ['SELECT ?name ?tag { { SELECT ?s ?name { ?s ex:name ?name } } FILTER NOT EXISTS { ?s ex:n 30 } } VALUES (?name ?tag) { ("Osaka" UNDEF) }', '"Osaka" -'],
  ['SELECT ?n ?m FROM <http://e/g/Tokyo> FROM NAMED <http://e/g/Kyoto> { ?s ex:m ?n GRAPH ?g { ?t ex:m ?m } }', '"5"^^integer "10"^^integer'],
];
