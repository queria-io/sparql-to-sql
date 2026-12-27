// Runs the complete examples of the README, and checks what they print and their types.
// node test/readme.js
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const readme = await readFile(path.join(root, 'README.md'), 'utf8');
// an example is a js block, followed by a json block with its output
const examples = [...readme.matchAll(/```js\n((?:(?!```)[\s\S])*)```\n+Output:\n+```json\n([\s\S]*?)```/g)];
if (examples.length !== 2) throw new Error(`expected 2 examples in the README, found ${examples.length}`);

// inside the package, so that its own name resolves to it
const dir = await mkdtemp(path.join(root, 'test/.readme-'));
try {
  for (const [i, [, code, output]] of examples.entries()) {
    // .mts, to check the types with tsc too
    const file = path.join(dir, `example${i}.mts`);
    await writeFile(file, code);
    const got = JSON.parse(execFileSync('node', ['--experimental-strip-types', '--no-warnings', file], { encoding: 'utf8' }));
    if (JSON.stringify(got) !== JSON.stringify(JSON.parse(output))) throw new Error(`example ${i + 1} printed ${JSON.stringify(got, null, 2)}`);
    execFileSync('npx', ['tsc', '--ignoreConfig', '--noEmit', '--strict', '--skipLibCheck', '--target', 'es2024', '--module', 'nodenext', '--types', 'node', file], { cwd: root, stdio: 'inherit' });
  }
  console.log(`pass ${examples.length} / ${examples.length}`);
} finally { await rm(dir, { recursive: true }); }
