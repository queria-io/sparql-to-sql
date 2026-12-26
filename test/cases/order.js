// ORDER BY: unbound, blank nodes, IRIs, literals (SPARQL 1.1, 15.1), and values that the query does not return
const dateTimes = '"2020-01-01T09:00:00+09:00"^^xsd:dateTime "2020-01-01T08:00:00Z"^^xsd:dateTime "2020-01-01T07:00:00Z"^^xsd:dateTime';
export default [
  ['SELECT ?o { <http://e/p/2> ex:any ?o } ORDER BY ?o', '<http://e/c/Osaka> | "Osaka" | "30"^^integer'],
  ['SELECT ?o { <http://e/p/2> ex:any ?o } ORDER BY DESC(?o)', '"30"^^integer | "Osaka" | <http://e/c/Osaka>'],
  ['SELECT ?o { { ?s ex:any ?o } UNION { ?s ex:name ?x } } ORDER BY ?o OFFSET 4 LIMIT 2', '- | <http://e/c/Kyoto>'],
  [`SELECT ?t { VALUES ?t { ${dateTimes} } } ORDER BY ?t`, '"2020-01-01T09:00:00+09:00"^^dateTime | "2020-01-01T07:00:00Z"^^dateTime | "2020-01-01T08:00:00Z"^^dateTime'],
  [`SELECT (MIN(?t) AS ?min) (MAX(?t) AS ?max) { VALUES ?t { ${dateTimes} } }`, '"2020-01-01T09:00:00+09:00"^^dateTime "2020-01-01T08:00:00Z"^^dateTime'],
  ['SELECT ?name { ?s ex:name ?name } GROUP BY ?name ORDER BY DESC(COUNT(?s)) ?name', '"Osaka" | "Kyoto" | "Tokyo" | "zoo"'],
  ['SELECT DISTINCT ?name { ?s ex:name ?name; ex:n ?n } ORDER BY DESC(?n) LIMIT 2', '"Osaka" | "Kyoto"'],
  ['SELECT DISTINCT ?name { ?s ex:name ?name; ex:n ?n } ORDER BY ?n', '"Osaka" | "Tokyo" | "Kyoto"'],
  ['SELECT REDUCED ?name { ?s ex:name ?name; ex:n ?n } ORDER BY ?n', '"Osaka" | "Tokyo" | "Kyoto"'],
  ['SELECT * { { SELECT DISTINCT ?name { ?s ex:name ?name; ex:n ?n } ORDER BY DESC(?n) LIMIT 1 } }', '"Osaka"'],
  ['SELECT DISTINCT ?name { ?s ex:name ?name } ORDER BY DESC(LCASE(?name)) LIMIT 2', '"zoo" | "Tokyo"'],
  ['SELECT ?g ?s { GRAPH ?g { SELECT ?s { ?s ex:m ?m } ORDER BY ?m LIMIT 1 } } ORDER BY ?g', '<http://e/g/Kyoto> <http://e/p/3> | <http://e/g/Osaka> <http://e/p/4> | <http://e/g/Tokyo> <http://e/p/1>'],
  ['SELECT ?s { ?s ex:n ?n } ORDER BY DATATYPE(?s) DESC(?n) LIMIT 1', '<http://e/p/2>'],
];
