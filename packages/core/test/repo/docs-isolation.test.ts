// docs/ is for humans only: no product code may read from or resolve a path into it, and no package may ship it.
// Comments that cite a doc section ("docs/06 §6.2") are fine; string literals naming docs are not.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';

const PACKAGES = fileURLToPath(new URL('../../../', import.meta.url));
const REPO = join(PACKAGES, '..');

function walk(dir: string, keep: (path: string) => boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__pycache__' || name === 'test' || name.startsWith('.')) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path, keep));
    else if (keep(path)) out.push(path);
  }
  return out;
}

/** Product source: core src and bin, the Hermes plugin (TS and Python), the Claude Code plugin. Tests excluded. */
function productFiles(): string[] {
  const code = (p: string) => /\.(ts|mjs|js|py)$/.test(p) && !/\.test\.(ts|mjs)$/.test(p);
  return [
    ...walk(join(PACKAGES, 'core', 'src'), code),
    ...walk(join(PACKAGES, 'core', 'bin'), code),
    ...walk(join(PACKAGES, 'hermes'), code),
    ...walk(join(PACKAGES, 'claude-code'), code),
  ];
}

function stripComments(source: string, python: boolean): string {
  if (python) return source.replace(/(^|\s)#.*$/gm, '$1');
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

/** String literals in code (comments removed) that name a docs directory. */
export function docsReferences(source: string, python: boolean): string[] {
  const code = stripComments(source, python);
  return [...code.matchAll(/(['"`])((?:(?!\1)[^\n\\]|\\.)*)\1/g)]
    .map((m) => m[2] ?? '')
    .filter((s) => /(^|[\/\\])docs([\/\\]|$)/.test(s));
}

describe('docs isolation', () => {
  test('the detector flags path literals into docs/ and ignores comments citing a section', () => {
    assert.deepEqual(docsReferences("// docs/06 §6.2\nconst x = 1;", false), []);
    assert.deepEqual(docsReferences("/* see docs/04_data_model.md */", false), []);
    assert.deepEqual(docsReferences("readFileSync('../../docs/README.md')", false), ['../../docs/README.md']);
    assert.deepEqual(docsReferences("join(root, 'docs', 'x.md')", false), ['docs']);
    assert.deepEqual(docsReferences('new URL(`../docs/${n}`, import.meta.url)', false), ['../docs/${n}']);
    assert.deepEqual(docsReferences('# docs/06 §6.5\nx = 1', true), []);
    assert.deepEqual(docsReferences('path = ROOT / "docs" / "a.md"', true), ['docs']);
  });

  test('no product source file reads from or resolves a path into docs/', () => {
    const files = productFiles();
    assert.ok(files.length > 30, `expected product sources, found ${files.length}`);
    const hits = files.flatMap((f) =>
      docsReferences(readFileSync(f, 'utf8'), f.endsWith('.py')).map((s) => `${relative(REPO, f)}: ${s}`));
    assert.deepEqual(hits, []);
  });

  test('every package `files` field stays inside the package and never names docs', () => {
    for (const name of readdirSync(PACKAGES).filter((n) => statSync(join(PACKAGES, n)).isDirectory())) {
      const manifest = JSON.parse(readFileSync(join(PACKAGES, name, 'package.json'), 'utf8')) as { files?: string[] };
      assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0, `${name}: files field missing`);
      for (const pattern of manifest.files) {
        assert.ok(!pattern.includes('..') && !pattern.startsWith('/'), `${name}: ${pattern} leaves the package`);
        assert.ok(!/(^|\/)docs(\/|$)/.test(pattern), `${name}: ${pattern} names docs`);
      }
    }
  });
});
