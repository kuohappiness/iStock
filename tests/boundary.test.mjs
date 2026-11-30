// 1-5 模組邊界（docs/tasks/skeleton.md 第 1 段、tools/boundary.mjs）。只用 Node 內建的模組：沒裝套件也能跑。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkBoundary, findImports } from '../tools/boundary.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const temps = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

/** 一個假的 repo：files 是 { 路徑: 內容 }。 */
function fakeRepo(files) {
  const root = mkdtempSync(join(tmpdir(), 'istock-boundary-'));
  temps.push(root);
  const base = {
    'modules/a/package.json': JSON.stringify({ name: '@istock/a', dependencies: { '@istock/sdk': 'workspace:*', listed: '1.0.0' } }),
    'modules/b/package.json': JSON.stringify({ name: '@istock/b', dependencies: { '@istock/sdk': 'workspace:*' } }),
    'modules/b/src/index.ts': 'export const b = 1;\n',
    'adapters/x/package.json': JSON.stringify({ name: '@istock/adapter-x', dependencies: { '@istock/sdk': 'workspace:*' } }),
    'apps/server/src/main.ts': 'export {};\n',
    'node_modules/rootonly/index.js': 'export default 1;\n',
  };
  for (const [path, text] of Object.entries({ ...base, ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const problemsFor = (text, path = 'modules/a/src/index.ts') => checkBoundary(fakeRepo({ [path]: text }));

describe('擋下的引用：寫出檔名與那一行', () => {
  const cases = [
    ['引用別的模組（相對路徑）', "import { b } from '../../b/src/index.ts';\n", /modules\/a\/src\/index\.ts:1: 引用跑出自己的資料夾/],
    ['引用別的模組（套件名稱）', "\nimport { b } from '@istock/b';\n", /modules\/a\/src\/index\.ts:2: 模組只能引用 @istock\/sdk/],
    ['引用 apps/server', "export * from '../../../apps/server/src/main.ts';\n", /:1: 引用跑出自己的資料夾/],
    ['直接引用 @istock/model', "import type { Trade } from '@istock/model';\n", /:1: 模組只能引用 @istock\/sdk，不能引用 @istock\/model/],
    ['引用只裝在根目錄、自己的 package.json 沒列的套件', "const x = await import('rootonly');\n", /:1: rootonly 沒列在 modules\/a\/package\.json/],
    ['require 沒列的套件', "const y = require('rootonly/sub');\n", /:1: rootonly 沒列/],
    ['import x = require', "import z = require('rootonly');\n", /:1: rootonly 沒列/],
    ['看不出對象的動態引用', "const name = 'rootonly';\nawait import(name);\n", /:2: 引用的對象要寫成字面的字串/],
    ['絕對路徑', "import '/etc/x.js';\n", /:1: 不能用絕對路徑/],
    ['畫面與運算模組用 Node 的內建模組', "import { readFileSync } from 'node:fs';\n", /:1: 畫面與運算模組不能用 Node 的內建模組/],
    ['不帶 node: 的內建模組', "import fs from 'fs';\n", /:1: fs 沒列/],
  ];
  for (const [name, text, expected] of cases) {
    test(name, () => {
      const problems = problemsFor(text);
      assert.ok(problems.some((p) => expected.test(p)), problems.join('\n'));
    });
  }
  test('轉接器引用模組', () => {
    const problems = problemsFor("import { b } from '../../../modules/b/src/index.ts';\n", 'adapters/x/src/index.ts');
    assert.ok(problems.some((p) => /adapters\/x\/src\/index\.ts:1: 引用跑出自己的資料夾/.test(p)), problems.join('\n'));
  });
  test('package.json 相依 @istock/sdk 以外的 @istock 套件', () => {
    const problems = checkBoundary(fakeRepo({ 'modules/a/package.json': JSON.stringify({ dependencies: { '@istock/model': 'workspace:*' } }) }));
    assert.ok(problems.some((p) => /modules\/a\/package\.json: 模組只能相依 @istock\/sdk/.test(p)), problems.join('\n'));
  });
  test('@istock/sdk 沒列在自己的 package.json', () => {
    const problems = checkBoundary(fakeRepo({ 'modules/a/package.json': JSON.stringify({}), 'modules/a/src/index.ts': "import '@istock/sdk';\n" }));
    assert.ok(problems.some((p) => /@istock\/sdk 要列在自己的 package\.json/.test(p)), problems.join('\n'));
  });
});

test('只引用自己的檔、@istock/sdk 與自己列出的套件的通過；轉接器與 tests/ 可以用 node: 的內建模組', () => {
  const root = fakeRepo({
    'modules/a/src/index.ts': [
      "import type { Trade } from '@istock/sdk';",
      "import { helper } from './helper.ts';",
      "export { other } from './deep/other.ts';",
      "import listed from 'listed/sub/path.js';",
      "const lazy = () => import('./lazy.ts');",
      "// import { b } from '@istock/b';  註解裡的不算",
      "const text = \"import x from '@istock/b'\";",
      "const tpl = `require('rootonly') ${'from'} x`;",
      "const re = /from '@istock\\/b'/;",
      "const fromValue = { from: 'x' }.from;",
      "console.log(import.meta.url, Array.from('ab'));",
      '',
    ].join('\n'),
    'modules/a/tests/a.test.ts': "import { test } from 'node:test';\nimport '../src/index.ts';\n",
    'adapters/x/src/index.ts': "import { request } from 'node:http';\nimport type { Adapter } from '@istock/sdk';\n",
  });
  assert.deepEqual(checkBoundary(root), []);
});

test('repo 本身通過', () => {
  assert.deepEqual(checkBoundary(REPO), []);
});

test('findImports 找得到每種寫法，跳過註解與字串', () => {
  const text = [
    "import a from 'p1';",
    "import { b } from \"p2\";",
    "import 'p3';",
    "export * from 'p4';",
    "export { c } from 'p5';",
    "await import('p6');",
    "require('p7');",
    "import type { D } from 'p8';",
    'import(`p9`);',
    "/* import 'no1' */ // import 'no2'",
    "const s = 'import \"no3\"';",
    "const t = `${await import('p10')}`;",
    "import(\n  'p11'\n);",
  ].join('\n');
  assert.deepEqual(findImports(text).map((f) => f.spec), ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11']);
  assert.equal(findImports("import(\n  'p11'\n);")[0].line, 2);
});
