// 1-5 模組邊界（docs/tasks/skeleton.md 第 1 段、tools/boundary.mjs）。只用 Node 內建的模組：沒裝套件也能跑。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkBoundary, checkPlatform, findImports, findPlatformUses } from '../tools/boundary.mjs';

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
    ['import.meta.glob 跑出自己的資料夾', "const m = import.meta.glob('../../b/src/*.ts');\n", /:1: 引用跑出自己的資料夾/],
    ['import.meta.glob 的陣列裡有一個跑出去', "\nconst m = import.meta.glob(['./x/*.ts', '../../b/*.ts'], { eager: true });\n", /:2: 引用跑出自己的資料夾：\.\.\/\.\.\/b/],
    ['import.meta.glob 的樣式是變數', "const p = './*.ts';\nimport.meta.glob(p);\n", /:2: 引用的對象要寫成字面的字串/],
    ['import.meta.resolve 沒列的套件', "const u = import.meta.resolve('rootonly');\n", /:1: rootonly 沒列/],
    ['require.resolve 別的模組', "require.resolve('@istock/b');\n", /:1: 模組只能引用 @istock\/sdk/],
    ['new Worker 跑出自己的資料夾', "new Worker('../../b/w.js');\n", /:1: 引用跑出自己的資料夾/],
    ['new Worker(new URL(…, import.meta.url)) 跑出自己的資料夾', "new Worker(new URL('../../b/w.ts', import.meta.url), { type: 'module' });\n", /:1: 引用跑出自己的資料夾/],
    ['new URL(變數, import.meta.url)', "const f = 'x';\nconst u = new URL(f, import.meta.url);\n", /:2: 引用的對象要寫成字面的字串/],
    ['new URL 讀別的模組的檔', "readFile(new URL('../../b/data.json', import.meta.url));\n", /:1: 引用跑出自己的資料夾/],
    ['測試資料夾以外引用測試資料夾', "import { fs } from '../tests/helper.ts';\n", /:1: 測試資料夾以外的檔不能引用測試資料夾/],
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
  test('相依用別名或路徑連到別的套件：workspace: 的別名、link:、file:、npm: 的別名、git、網址（S1）', () => {
    const deps = {
      m: 'workspace:@istock/model@*', srv: 'link:../../apps/server', bb: 'file:../b', z: 'npm:zod@4.6.7',
      g: 'github:someone/x', u: 'https://example.com/x.tgz', h: 'someone/x', w: 'workspace:*',
    };
    const more = { back: '..\\..\\packages\\model', rel: '../b', dot: './x', home: '~/x', tar: 'x.tgz', tar2: '1.0.0.tgz', cat: 'catalog:', empty: '' };
    for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      const all = { ...deps, ...more };
      const problems = checkBoundary(fakeRepo({ 'modules/a/package.json': JSON.stringify({ name: '@istock/a', dependencies: { '@istock/sdk': 'workspace:*' }, [key]: all }) })).join('\n');
      for (const name of Object.keys(all)) assert.match(problems, new RegExp(`modules/a/package\\.json: ${name} 只能寫登錄處的版本範圍`), `${key}.${name}`);
    }
  });
  test('登錄處的版本範圍照常通過', () => {
    const ranges = ['1.2.3', '^1.2.3', '~1.2', '>=1 <2', '1.x', '*', 'latest', '1.2.3 - 2.0.0', '^1 || ^2', '1.0.0-beta.1', '=1.2.3', 'x', '>1.0.0+build.5'];
    const deps = Object.fromEntries(ranges.map((range, i) => [`p${i}`, range]));
    const problems = checkBoundary(fakeRepo({ 'modules/a/package.json': JSON.stringify({ name: '@istock/a', dependencies: { '@istock/sdk': 'workspace:*', listed: '1.0.0', ...deps } }) }));
    assert.deepEqual(problems, []);
  });
  test('@istock/sdk 用別名或不是 workspace:*；套件名稱不是 @istock/ 開頭（模組與 apps、packages 都查）', () => {
    const problems = checkBoundary(fakeRepo({
      'modules/a/package.json': JSON.stringify({ name: '@istock/a', dependencies: { '@istock/sdk': 'workspace:@istock/model@*' } }),
      'modules/b/package.json': JSON.stringify({ name: 'b', dependencies: { '@istock/sdk': 'workspace:*' } }),
      'packages/p/package.json': JSON.stringify({ name: 'plain' }),
    })).join('\n');
    assert.match(problems, /modules\/a\/package\.json: @istock\/sdk 要寫成 workspace:\*/);
    assert.match(problems, /modules\/b\/package\.json: 套件名稱要用 @istock\/ 開頭：b/);
    assert.match(problems, /packages\/p\/package\.json: 套件名稱要用 @istock\/ 開頭：plain/);
  });
  test('名稱開頭一樣的另一個模組（modules/a 引用 modules/ab）', () => {
    const problems = checkBoundary(fakeRepo({ 'modules/ab/package.json': JSON.stringify({ name: '@istock/ab' }), 'modules/a/src/index.ts': "import '../../ab/x.ts';\n" }));
    assert.ok(problems.some((p) => /modules\/a\/src\/index\.ts:1: 引用跑出自己的資料夾/.test(p)), problems.join('\n'));
  });
  test('Windows 的絕對路徑與 file: 網址', () => {
    const problems = problemsFor("import 'C:\\\\x\\\\y.js';\nimport 'file:///etc/x.js';\nimport 'D:/x.js';\n").join('\n');
    for (const line of [1, 2, 3]) assert.match(problems, new RegExp(`index\\.ts:${line}: 不能用絕對路徑`), String(line));
  });
  test('模組沒有自己的 package.json', () => {
    const root = fakeRepo({ 'modules/c/src/index.ts': 'export {};\n' });
    assert.ok(checkBoundary(root).includes('modules/c: 模組資料夾要有自己的 package.json'));
  });
  test('.mjs、.cjs、.jsx、.tsx 也掃', () => {
    for (const ext of ['mjs', 'cjs', 'jsx', 'tsx', 'js', 'mts', 'cts']) {
      const problems = problemsFor("import '@istock/model';\n", `modules/a/src/x.${ext}`);
      assert.ok(problems.some((p) => p.startsWith(`modules/a/src/x.${ext}:1: `)), ext);
    }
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
      "const styles = import.meta.glob(['./style.css', './themes/*.css']);",
      "const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });",
      "const link = new URL('/api/x', location.origin);",
      "const page = new URL(location.href);",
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

// 只有某個作業系統才有的程式集中在 src/platform/（docs/tasks/skeleton.md〈共同規則〉）。
describe('findPlatformUses：platform/ 以外擋下的寫法', () => {
  const cases = [
    ['process.platform', "if (process.platform === 'win32') {}", /process\.platform/],
    ['node:os 的 platform()', "import os from 'node:os';\nos.platform();", /os\.platform/],
    ['import * as os 的 type()', "import * as os from 'node:os';\nconst t = os.type();", /os\.type/],
    ['直接引用 platform', "import { platform } from 'node:os';", /引用 platform/],
    ['改名引用 platform', "import { homedir, platform as p } from 'node:os';", /引用 platform/],
    ['require 的 os.release()', "const os = require('os');\nos.release();", /os\.release/],
    ['呼叫 powershell', "spawn('powershell', ['-c', 'x']);", /只有某個作業系統才有的工具/],
    ['讀 LOCALAPPDATA', 'const p = process.env.LOCALAPPDATA;', /LOCALAPPDATA/],
    ["讀 env['APPDATA']", "const p = process.env['APPDATA'];", /APPDATA/],
    ['讀 XDG_DATA_HOME', 'const x = env.XDG_DATA_HOME;', /XDG_DATA_HOME/],
    ['chmodSync', 'fs.chmodSync(f, 0o600);', /chmodSync/],
    ['mode: 0o600', 'writeFileSync(f, d, { mode: 0o600 });', /mode/],
    ['/proc', "readFileSync('/proc/meminfo');", /只有某個作業系統才有的工具/],
    ['具名管道', "connect('\\\\\\\\.\\\\pipe\\\\x');", /只有某個作業系統才有的工具/],
  ];
  for (const [name, text, expected] of cases) {
    test(name, () => {
      const found = findPlatformUses(text);
      assert.ok(found.some((f) => expected.test(f.what)), JSON.stringify(found));
    });
  }
  test('照常通過：homedir、自己的 platform 變數、註解與字串裡的字、一般的 mode', () => {
    for (const text of [
      "import { homedir } from 'node:os';\nhomedir();",
      "const platform = 'web';\nconst x = obj.platform;",
      '// process.platform in a comment',
      "const s = 'the process.platform word';",
      "const mode = 'fast'; const o = { mode: 'x' };",
    ]) assert.deepEqual(findPlatformUses(text), [], text);
  });
});

test('checkPlatform：platform/ 與測試資料夾可以寫，其他地方擋下並寫出檔名與那一行；apps/web 不管', () => {
  const root = fakeRepo({
    'apps/server/src/platform/windows/index.ts': "export const dir = (env) => env.LOCALAPPDATA;\nif (process.platform === 'win32') {}\n",
    'apps/server/src/core/x.ts': "export {};\nconst win = process.platform === 'win32';\n",
    'apps/server/tests/x.test.ts': "if (process.platform === 'win32') {}\n",
    'packages/model/src/a.ts': "spawn('icacls');\n",
    'apps/web/src/a.ts': "if (process.platform) {}\n",
  });
  const problems = checkPlatform(root);
  assert.equal(problems.length, 2, problems.join('\n'));
  assert.match(problems[0], /^apps\/server\/src\/core\/x\.ts:2: 直接判斷作業系統/);
  assert.match(problems[1], /^packages\/model\/src\/a\.ts:1: /);
});

test('repo 本身守住平台的規則', () => {
  assert.deepEqual(checkPlatform(REPO), []);
});
