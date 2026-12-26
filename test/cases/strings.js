// SUBSTR counts positions as XPath fn:substring does, and string functions take only strings
export default [
  ['SELECT (SUBSTR("hello", 2) AS ?a) (SUBSTR("hello"@en, 2, 2) AS ?b) (SUBSTR("hello", 1.5, 2.6) AS ?c) {}', '"ello" "el"@en "ell"'],
  ['SELECT (SUBSTR("hello", 0) AS ?a) (SUBSTR("hello", 0, 2) AS ?b) (SUBSTR("hello", -2) AS ?c) (SUBSTR("hello", -1, 3) AS ?d) {}', '"hello" "h" "hello" "h"'],
  ['SELECT (SUBSTR("hello", 2, 0) AS ?a) (SUBSTR("hello", 2, -1) AS ?b) (SUBSTR("hello", 9) AS ?c) (SUBSTR("hello", 9, 2) AS ?d) {}', '"" "" "" ""'],
  ['SELECT (SUBSTR(42, 1, 1) AS ?a) (SUBSTR(<http://e/x>, 1, 4) AS ?b) (SUBSTR("hello", "2") AS ?c) (SUBSTR("hello", 2, "2") AS ?d) {}', '- - - -'],
  ['SELECT (MD5(<http://e/x>) AS ?a) (SHA256(1) AS ?b) (ENCODE_FOR_URI(<http://e/x>) AS ?c) (ENCODE_FOR_URI("a b") AS ?d) {}', '- - - "a%20b"'],
];
