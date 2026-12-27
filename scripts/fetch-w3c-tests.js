// Download the W3C test suites into test/w3c/ (not committed):
// - R2RML: https://www.w3.org/2001/sw/rdb2rdf/test-cases/
// - SPARQL 1.0 and 1.1 query evaluation: https://github.com/w3c/rdf-tests
// node scripts/fetch-w3c-tests.js [r2rml|sparql]
import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../test/w3c');
const RAW = 'https://dvcs.w3.org/hg/rdb2rdf-tests/raw-file/default/';

const get = async url => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return Buffer.from(await res.arrayBuffer());
};

const r2rml = async () => {
  const index = (await get('https://www.w3.org/2001/sw/rdb2rdf/test-cases/')).toString();
  const files = [...new Set([...index.matchAll(/https:\/\/dvcs\.w3\.org\/hg\/rdb2rdf-tests\/raw-file\/default\/([^"<>#\s]+)/g)].map(m => m[1]))];
  const dirs = [...new Set(files.map(f => path.dirname(f)))];
  const all = [...files, ...dirs.map(d => `${d}/manifest.ttl`)];
  for (const f of all) {
    const out = path.join(root, 'r2rml', f);
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, await get(RAW + f));
  }
  console.log(`r2rml: ${all.length} files`);
};

const sparql = () => {
  const dir = path.join(root, 'rdf-tests');
  if (!existsSync(dir)) execFileSync('git', ['clone', '--depth', '1', 'https://github.com/w3c/rdf-tests.git', dir], { stdio: 'inherit' });
  console.log('sparql: test/w3c/rdf-tests/sparql');
};

const only = process.argv[2];
if (only !== 'r2rml') sparql();
if (only !== 'sparql') await r2rml();
