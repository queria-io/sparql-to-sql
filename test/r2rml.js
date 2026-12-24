// W3C R2RML test cases: https://www.w3.org/2001/sw/rdb2rdf/test-cases/
// For each mapping, read every quad back through SPARQL and compare with the expected N-Quads (blank nodes up to renaming).
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Parser } from 'n3';
import { openDb, dump, nquads, canonical } from './harness.js';

const dir = path.resolve(import.meta.dirname, 'w3c/r2rml');
const T = 'http://purl.org/NET/rdb2rdf-test#', DC = 'http://purl.org/dc/elements/1.1/';
const BASE = 'http://example.com/base/';

const results = [];
for (const d of (await readdir(dir)).filter(x => /^D\d+/.test(x)).sort()) {
  const quads = new Parser({ baseIRI: 'http://www.w3.org/2001/sw/rdb2rdf/test-cases/#' }).parse(await readFile(path.join(dir, d, 'manifest.ttl'), 'utf8'));
  const val = (s, p) => quads.find(q => q.subject.equals(s) && q.predicate.value === p)?.object.value;
  const sqlFile = quads.find(q => q.predicate.value === T + 'sqlScriptFile')?.object.value;
  const tests = quads.filter(q => q.object.value === T + 'R2RML').map(q => q.subject);
  for (const t of tests) {
    const id = val(t, DC + 'identifier');
    const expectOutput = val(t, T + 'hasExpectedOutput') === 'true';
    const mappingFile = val(t, T + 'mappingDocument'), outFile = val(t, T + 'output');
    let status, detail = '';
    try {
      const db = await openDb();
      // DuckDB spells binary columns BLOB and has no X'..' literals
      const sql = (await readFile(path.join(dir, d, sqlFile), 'utf8')).replace(/VARBINARY\(\d+\)/g, 'BLOB').replace(/X'([0-9A-F]+)'/g, "unhex('$1')");
      await db.run('SET preserve_identifier_case = false');
      await db.run(sql);
      const mapping = await readFile(path.join(dir, d, mappingFile), 'utf8');
      const got = await dump(db, mapping, { baseIRI: BASE, identifiers: 'lower' });
      if (!expectOutput) { status = 'fail'; detail = 'expected an error, got ' + got.length + ' quads'; }
      else {
        const expected = (await readFile(path.join(dir, d, outFile), 'utf8')).split('\n').filter(l => !l.startsWith('#')).join('\n');
        const [g, e] = [await canonical(nquads(got)), await canonical(expected)];
        const missing = e.filter(x => !g.includes(x)), extra = g.filter(x => !e.includes(x));
        status = missing.length || extra.length ? 'fail' : 'pass';
        if (status === 'fail') detail = JSON.stringify({ missing: missing.slice(0, 3), extra: extra.slice(0, 3) });
      }
    } catch (err) {
      status = expectOutput ? 'error' : 'pass';
      detail = String(err.message ?? err).split('\n')[0].slice(0, 200);
    }
    results.push({ id, status, detail });
    console.log(status.padEnd(6), id, status === 'pass' ? '' : detail);
  }
}
const count = s => results.filter(r => r.status === s).length;
console.log(`\npass ${count('pass')} / ${results.length}, fail ${count('fail')}, error ${count('error')}`);
await writeFile(path.resolve(import.meta.dirname, 'r2rml-results.json'), JSON.stringify(results, null, 1));
