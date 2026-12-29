// 1-5 模組邊界（docs/tasks/skeleton.md 第 1 段、tools/boundary.mjs）。只用 Node 內建的模組：沒裝套件也能跑。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkBoundary, checkPlatform, findImports, findPlatformUses, STANDALONE_PACKAGES } from '../tools/boundary.mjs';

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

describe('packages/accounting 要能獨立（docs/tasks/accounting.md AC-1-7）', () => {
  const PKG = 'packages/accounting/package.json';
  const plain = JSON.stringify({ name: '@istock/accounting' });
  const problems = (files) => checkBoundary(fakeRepo({ 'packages/model/package.json': JSON.stringify({ name: '@istock/model' }), 'packages/model/src/index.ts': 'export {};\n', [PKG]: plain, ...files }));
  for (const [name, text, expected] of [
    ['套件名稱', "import type { Micros } from '@istock/model';\n", /packages\/accounting\/src\/index\.ts:1: 這個套件要能獨立，不能引用 @istock\/model/],
    ['@istock/sdk 也不行', "import { x } from '@istock/sdk';\n", /:1: 這個套件要能獨立，不能引用 @istock\/sdk/],
    ['相對路徑', "export * from '../../model/src/index.ts';\n", /:1: 引用跑出自己的資料夾/],
    ['動態引用', "\nawait import('@istock/model');\n", /:2: 這個套件要能獨立/],
    ['看不出對象的', "const name = '@istock/model';\nawait import(name);\n", /:2: 引用的對象要寫成字面的字串/],
    ['createRequire', "import { createRequire } from 'node:module';\ncreateRequire(import.meta.url)('@istock/model');\n", /:2: 這個套件要能獨立，不能用 createRequire/],
    ['三條斜線的引用', '/// <reference path="../../model/src/index.ts" />\n', /:1: 這個套件要能獨立，不能用/],
    ['註解裡的型別', "/** @type {import('@istock/model').Micros} */\n", /:1: 這個套件要能獨立，不能用/],
    ['註解裡的型別，用相對路徑', "/** @type {import('../../model/src/index.ts').Micros} */\n", /:1: 這個套件要能獨立，不能用/],
    ['沒列在 package.json 的外部套件', "import z from 'zod';\n", /:1: zod 沒列在 packages\/accounting\/package\.json/],
  ]) {
    test(`擋下：${name}（測試資料夾也一樣）`, () => {
      for (const dir of ['src', 'tests']) {
        const found = problems({ [`packages/accounting/${dir}/index.ts`]: text });
        assert.ok(found.some((p) => expected.test(p.replace(`accounting/${dir}/`, 'accounting/src/'))), found.join('\n'));
      }
    });
  }
  test('擋下：package.json 相依任何 @istock/ 的套件（別名也算）', () => {
    for (const [key, dependencies] of [['dependencies', { '@istock/sdk': 'workspace:*' }], ['devDependencies', { '@istock/model': 'workspace:*' }], ['dependencies', { other: 'workspace:@istock/model@*' }]]) {
      const found = problems({ [PKG]: JSON.stringify({ name: '@istock/accounting', [key]: dependencies }) });
      assert.ok(found.some((p) => p.startsWith(PKG)), JSON.stringify(dependencies));
    }
  });
  test('通過：自己的檔、node: 的內建模組；packages/ 的其他套件照舊可以互相引用', () => {
    assert.deepEqual(problems({
      'packages/accounting/src/index.ts': "import { DatabaseSync } from 'node:sqlite';\nexport * from './raw.ts';\n", 'packages/accounting/src/raw.ts': 'export {};\n',
      'packages/sdk/package.json': JSON.stringify({ name: '@istock/sdk', dependencies: { '@istock/model': 'workspace:*' } }), 'packages/sdk/src/index.ts': "export * from '@istock/model';\n",
    }), []);
  });
  test('清單裡的資料夾真的在：搬走或改名時，規則不會默默失效', () => {
    assert.deepEqual(STANDALONE_PACKAGES.filter((path) => !existsSync(join(REPO, path, 'package.json'))), []);
    assert.ok(STANDALONE_PACKAGES.includes('packages/accounting'));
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
    // backlog〈技術債〉「平台的程式集中在 platform/ 的檢查還沒看幾種寫法」那一列
    ['解構的 require', "const { platform } = require('node:os');", /取出 platform/],
    ['解構的 require 改名、沒有 node:', "const { homedir, type: t } = require('os');", /取出 type/],
    ['require 直接接 .platform()', "const p = require('os').platform();", /node:os 的 platform/],
    ['動態 import 取名稱', "const os = await import('node:os');\nos.platform();", /os\.platform/],
    ['動態 import 解構', "const { release } = await import('node:os');", /取出 release/],
    ['動態 import 的 default', "const { default: o } = await import('node:os');\no.type();", /o\.type/],
    ['動態 import 包括號直接取', "const p = (await import('node:os')).platform();", /node:os 的 platform/],
    ['動態 import 的 then', "import('node:os').then((os) => os.platform());", /看不出用了哪個函式/],
    ['動態 import 傳給函式', "use(await import('node:os'));", /看不出用了哪個函式/],
    ['process.getBuiltinModule', "const os = process.getBuiltinModule('os');\nos.platform();", /os\.platform/],
    ['createRequire 的 require', "const req = createRequire(import.meta.url);\nconst { platform } = req('node:os');", /取出 platform/],
    ["process['platform']", "if (process['platform'] === 'win32') {}", /process\.platform/],
    ['process?.platform', "if (process?.platform === 'win32') {}", /process\.platform/],
    ["process?.['platform']", "if (process?.['platform'] === 'win32') {}", /process\.platform/],
    ['globalThis.process.platform', "globalThis.process.platform;", /process\.platform/],
    ['從 process 解構 platform', 'const { arch, platform: p } = process;', /從 process 取出 platform/],
    ['process 另取名稱', 'const proc = process;\nproc.platform;', /proc\.platform/],
    ['從 os 解構', "import * as os from 'node:os';\nconst { platform } = os;", /取出 platform/],
    ['os 另取名稱', "import os from 'node:os';\nconst o = os;\no.version();", /o\.version/],
    ["os['type']", "import os from 'node:os';\nos['type']();", /os\.type/],
    ['os?.machine', "import os from 'node:os';\nos?.machine();", /os\.machine/],
    ['export * from node:os', "export * from 'node:os';", /整個轉出 node:os/],
    ['path.win32', "import path from 'node:path';\npath.win32.join(a, b);", /win32/],
    ['import { win32 } from node:path', "import { win32 } from 'node:path';", /win32/],
    ['解構 win32', "const { win32: w } = require('node:path');", /win32/],
    ["path['win32']", "path['win32'].join(a);", /win32/],
    ['node:path/win32', "import p from 'node:path/win32';", /win32/],
    ["sep === '\\\\'", "import { sep } from 'node:path';\nif (sep === '\\\\') {}", /分隔符號/],
    ["path.sep !== '/'", "if (path.sep !== '/') {}", /分隔符號/],
    ["'\\\\' == sep", "if ('\\\\' == path.sep) {}", /分隔符號/],
    ['樣板字串的 \\\\', 'if (sep === `\\\\`) {}', /分隔符號/],
    ['process.env.OS', "if (process.env.OS === 'Windows_NT') {}", /環境變數 OS/],
    ["env['OS'] 小寫", "const o = process.env['os'];", /環境變數 os/],
    ['從 process.env 解構 OS', 'const { OS } = process.env;', /環境變數 OS/],
    ['從 process 巢狀解構', 'const { env: { LOCALAPPDATA } } = process;', /環境變數 LOCALAPPDATA/],
    ['env 另取名稱', 'const e = process.env;\ne.OS;', /環境變數 OS/],
    ['讀 HOMEPATH', 'const p = process.env.HOMEPATH;', /HOMEPATH/],
    ["execFile('reg', …)", "execFile('reg', ['query', key]);", /只有某個作業系統才有的工具/],
    ["'reg query' 指令", "exec('reg query HKLM\\\\Software');", /只有某個作業系統才有的工具/],
    ['登錄的路徑', "const hive = 'HKEY_CURRENT_USER\\\\Software';", /只有某個作業系統才有的工具/],
    ["spawn('cmd', …)", "spawn('cmd', ['/c', 'x']);", /只有某個作業系統才有的工具/],
    ['taskkill', "spawnSync('taskkill.exe', ['/pid', '1']);", /只有某個作業系統才有的工具/],
    ['xdg-open', "spawn('xdg-open', [url]);", /只有某個作業系統才有的工具/],
    ['process.getuid', 'const uid = process.getuid();', /POSIX/],
    ['從 process 解構 getuid', 'const { getuid } = process;', /POSIX/],
    ["'reg delete' 指令", "exec('reg delete foo /f');", /只有某個作業系統才有的工具/],
    ['別的名稱的 require 直接接 .platform()', "const p = req('node:os').platform();", /node:os 的 platform/],
    ['require 直接接 ?.platform()', "const p = require('os')?.platform();", /node:os 的 platform/],
    ['從 globalThis.process 解構', 'const { platform } = globalThis.process;', /從 process 取出 platform/],
    ['process 解構剩下的', 'const { pid, ...rest } = process;\nrest.platform;', /rest\.platform/],
    ['從 process 解構 env 另取名稱', 'const { env: e } = process;\ne.OS;', /環境變數 OS/],
    ['動態 import 的 default 巢狀解構', "const { default: { platform } } = await import('node:os');", /取出 platform/],
    // 第 1 輪獨立查核（Fable 5.2 high）建議修 1～6
    ["import { type } from 'node:os'", "import { type } from 'node:os';\nif (type() === 'Windows_NT') {}", /引用 type/],
    ["import { type as osType }", "import { homedir, type as osType } from 'node:os';", /引用 type/],
    ["export { type } from 'node:os'", "export { type } from 'node:os';", /引用 type/],
    ['沒分號的連續 import', "import { a } from './a'\nimport { release } from 'node:os'", /引用 release/],
    ['樣板字串拼的 icacls', 'execSync(`icacls "${file}" /inheritance:r`);', /只有某個作業系統才有的工具/],
    ['樣板字串拼的 reg query', 'exec(`reg query ${key}`);', /只有某個作業系統才有的工具/],
    ['樣板字串拼的具名管道', 'connect(`\\\\\\\\.\\\\pipe\\\\${name}`);', /只有某個作業系統才有的工具/],
    ['樣板字串拼的 /proc', 'readFileSync(`/proc/${pid}/status`);', /只有某個作業系統才有的工具/],
    ['有型別註記的 os 另取名稱', "const o: OsModule = require('node:os');\no.platform();", /o\.platform/],
    ['有型別註記的 env 解構', 'const e: NodeJS.ProcessEnv = process.env;\nconst { LOCALAPPDATA } = e;', /LOCALAPPDATA/],
    ['參數預設值的 env', 'function f(e: NodeJS.ProcessEnv = process.env) { return e.OS; }', /環境變數 OS/],
    ['有型別註記的 process 另取名稱', 'const p: Proc = process;\np.platform;', /p\.platform/],
    ['class 欄位的 process', 'class A { private readonly p: NodeJS.Process = process; f() { return this.p.platform; } }', /p\.platform/],
    ['泛型的型別註記', "const m: Record<string, string> = process.env;\nm.OS;", /環境變數 OS/],
    ['聯集的型別註記', 'const p: Foo | Proc = process;\np.platform;', /p\.platform/],
    ['有型別註記的解構', 'const { OS }: NodeJS.ProcessEnv = process.env;', /環境變數 OS/],
    ["import { default as o } from 'node:os'", "import { default as o } from 'node:os';\no.platform();", /o\.platform/],
    ['沒寫完的 require', "const os = require('node:os', ", /看不出用了哪個函式/],
    ['from 前面不是 import 或 export', "x from 'node:os';", /看不出用了哪個函式/],
    ['x! / y 後面同一行', 'const r = x! / y; if (process.platform) w = r / 2;', /process\.platform/],
    ['f()! / y 後面同一行', 'const r = f()! / y; if (process.platform) w = r / 2;', /process\.platform/],
    ['return ! 後面的正規表示式', "return !/['\"]/.test(s) || process.platform;", /process\.platform/],
    ['行尾的 \\ 不讓正規表示式接到下一行', 'const q = [/ \\\nprocess.platform, 1 / 2];', /process\.platform/],
    ["import { platform } from 'node:process'", "import { platform } from 'node:process';", /引用 platform/],
    ["import proc from 'node:process'", "import proc from 'node:process';\nproc.platform;", /proc\.platform/],
    ["import * as p from 'node:process'", "import * as p from 'node:process';\np.getuid();", /POSIX/],
    ["import { env } from 'node:process'", "import { env as e } from 'node:process';\ne.OS;", /環境變數 OS/],
    ["require('node:process').platform", "const x = require('node:process').platform;", /node:process 的 platform/],
    ["require('node:process').env.OS", "const x = require('node:process').env.OS;", /環境變數 OS/],
    ["解構 require('node:process')", "const { platform } = require('node:process');", /從 process 取出 platform/],
    ['createRequire 直接呼叫', "const os = createRequire(import.meta.url)('node:os');\nos.platform();", /看不出用了哪個函式/],
    ['getBuiltinModule?.()', "const os = process.getBuiltinModule?.('node:os');", /看不出用了哪個函式/],
    ['import() 帶選項', "const os = await import('node:os', {});\nos.platform();", /os\.platform/],
    ["export { default } from 'node:os'", "export { default } from 'node:os';", /整個轉出 node:os/],
    ["export { default as os } from 'node:os'", "export { default as os } from 'node:os';", /整個轉出 node:os/],
    ["export * as os from 'node:os'", "export * as os from 'node:os';", /整個轉出 node:os/],
    ["require('os')['platform']()", "require('os')['platform']();", /node:os 的 platform/],
    ['require(os)[變數]', "require('os')[name]();", /看不出用了哪個函式/],
    ["'\\\\' === path?.sep", "if ('\\\\' === path?.sep) {}", /分隔符號/],
    ['解構預設值裡有逗號', 'const { a = [1, 2], platform } = process;', /從 process 取出 platform/],
    ["沒有 node: 的 import('os')", "const os = await import('os');\nos.type();", /os\.type/],
    ["'path/win32'", "import w from 'path/win32';", /win32/],
    ["getenv('APPDATA')", "const p = getenv('APPDATA');", /APPDATA/],
    ['別的物件的 .LOCALAPPDATA', 'const p = vars.LOCALAPPDATA;', /LOCALAPPDATA/],
    ["exec('cmd /c …')", "exec('cmd /c dir');", /只有某個作業系統才有的工具/],
    // 第 2 輪獨立查核（Fable 5.2 high）建議修 1～4
    ['解構改名加預設值的 env', 'function f({ env: e = process.env } = {}) { return e.OS; }', /環境變數 OS/],
    ['解構改名加預設值的 process', 'function f({ proc: p = process }) { return p.platform; }', /p\.platform/],
    ['case 後面直接指定', 'switch (k) { case 1: p = process; }\np.platform;', /p\.platform/],
    ['typeof 的型別註記', 'function detect(proc: typeof process = process) { return proc.platform; }', /proc\.platform/],
    ['typeof 一串的型別註記', 'const e: typeof process.env = process.env;\ne.OS;', /環境變數 OS/],
    ['class 的可選欄位', 'class A { p?: NodeJS.Process = process; f() { return this.p.platform; } }', /p\.platform/],
    ['物件型別的註記', 'const e: { [k: string]: string } = process.env;\ne.OS;', /環境變數 OS/],
    ['交集的型別註記', 'const p: A & B = process;\np.platform;', /p\.platform/],
    ['泛型裡有物件型別', 'const m: Map<string, { a: number }> = process.env;\nm.OS;', /環境變數 OS/],
    ["import type, { platform }", "import type, { platform } from 'node:os';", /引用 platform/],
    ["預設引用叫 type", "import type from 'node:os';\ntype.platform();", /type\.platform/],
    ["沒有 node: 的 'process'", "import { platform } from 'process';", /引用 platform/],
    ["require('process')", "const p = require('process');\np.platform;", /p\.platform/],
    ['載入後接 .default', "(await import('node:os')).default.platform();", /看不出用了哪個函式/],
    ['node:process 的 default 改名', "const { default: p } = await import('node:process');\np.platform;", /p\.platform/],
    ['node:process 的 default 巢狀', "const { default: { platform } } = await import('node:process');", /從 process 取出 platform/],
    ["跳脫的換行後面的工具", "exec('echo hi\\nwhoami');", /只有某個作業系統才有的工具/],
    ["樣板字串跳脫的 Tab 後面的工具", 'exec(`\\treg query ${k}`);', /只有某個作業系統才有的工具/],
    ["跳脫的 \\r 後面的工具", "exec('x\\rwhoami');", /只有某個作業系統才有的工具/],
  ];
  // 清單裡的每一個名稱都要擋到（拿掉清單裡的一個，這裡就失敗）
  const lists = [
    ['工具', ['powershell', 'pwsh', 'icacls', 'powercfg', 'winsw', 'cmd.exe', 'reg.exe', 'sc.exe', 'schtasks', 'wmic', 'takeown', 'whoami', 'taskkill', 'tasklist', 'netsh', 'System32', 'SetThreadExecutionState', 'ProtectedData', 'CryptProtectData', 'CryptUnprotectData', 'dpapi', 'launchctl', 'systemctl', 'loginctl', 'caffeinate', 'osascript', 'xdg-open', 'reg', 'cmd'].map((w) => `spawn('${w}');`), /只有某個作業系統才有的工具/],
    ['reg 的子指令', ['query', 'add', 'delete', 'import', 'export', 'save', 'load', 'copy', 'compare'].map((w) => `exec('reg ${w} x');`), /只有某個作業系統才有的工具/],
    ['登錄的縮寫', ['HKLM', 'HKCU', 'HKCR', 'HKCC', 'HKU'].map((w) => `const hive = '${w}\\\\Software';`), /只有某個作業系統才有的工具/],
    ['環境變數', ['LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA', 'ALLUSERSPROFILE', 'USERPROFILE', 'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'HOMEDRIVE', 'HOMEPATH', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'COMPUTERNAME', 'PROCESSOR_ARCHITECTURE', 'XDG_CONFIG_HOME', 'OS'].map((w) => `const x = process.env['${w}'];`), /環境變數/],
    ['process 上只有 POSIX 的函式', ['getuid', 'geteuid', 'getgid', 'getegid', 'getgroups', 'setuid', 'seteuid', 'setgid', 'setegid', 'setgroups', 'initgroups'].map((w) => `process.${w}();`), /POSIX/],
    ['node:os 判斷作業系統的函式', ['platform', 'type', 'release', 'version', 'machine'].map((w) => `import * as os from 'node:os';\nos.${w}();`), /直接判斷作業系統/],
  ];
  for (const [name, texts, expected] of lists) {
    test(`清單：${name}`, () => {
      for (const text of texts) assert.ok(findPlatformUses(text).some((f) => expected.test(f.what)), text);
    });
  }
  // 第 3 輪獨立查核建議修 3：同一類（解構、另取名稱）改成整類的性質測試，不再逐個補例子。
  // 每個來源 × 每種解構寫法、每種另取名稱的寫法（含各種型別註記），都要擋到。
  const sources = [
    ['process', 'platform'], ['process', 'getuid'], ['process.env', 'OS'], ['process.env', 'APPDATA'],
    ["require('node:os')", 'platform'], ["await import('node:os')", 'type'], ["require('node:process')", 'platform'],
  ];
  const destructures = [
    (k, src) => `const { ${k} } = ${src};`,
    (k, src) => `const { ${k}: x } = ${src};`,
    (k, src) => `const { ${k} = 1 } = ${src};`,
    (k, src) => `const { ${k} }: T = ${src};`,
    (k, src) => `async function f({ ${k} } = ${src}) {}`,
    (k, src) => `async function f({ w: { ${k} } = ${src} } = {}) {}`,
    (k, src) => `const { w: { ${k} } = ${src} } = o;`,
    (k, src) => `for (const { w: { ${k} } = ${src} } of list) {}`,
  ];
  const aliases = [
    (src) => `const N = ${src};`,
    (src) => `const N: T = ${src};`,
    (src) => `const N: NodeJS.T = ${src};`,
    (src) => `const N: typeof process = ${src};`,
    (src) => `const N: keyof T = ${src};`,
    (src) => `const N: A | B = ${src};`,
    (src) => `const N: A & B = ${src};`,
    (src) => `const N: A | typeof process = ${src};`,
    (src) => `const N: A & { x: 1 } = ${src};`,
    (src) => `const N: { a: 1 } | { b: 2 } = ${src};`,
    (src) => `const N: { [k: string]: string } = ${src};`,
    (src) => `const N: Map<string, { a: number }> = ${src};`,
    (src) => `const N: string[] = ${src};`,
    (src) => `async function f(N: T = ${src}) {}`,
    (src) => `async function f({ w: N = ${src} } = {}) {}`,
    (src) => `switch (k) { case 1: N = ${src}; }`,
    (src) => `class A { N?: T = ${src}; }`,
  ];
  // 第 4 輪建議修 1：有型別註記的解構 × 另取名稱那張表用的同一批型別（解構後面的型別是物件型別時，要看解構、不是看型別）
  const annotations = ['T', 'NodeJS.T', 'typeof process', 'A | B', 'A & B', 'A & { x: 1 }', '{ a: 1 } | { b: 2 }', '{ [k: string]: string }',
    '{ pid: number; x: string }', '{ readonly x: string }', '{ homedir(): string; x(): string }', 'Map<string, { a: number }>'];
  test('整類：有型別註記的解構 × 每種型別 × 每個來源都擋到', () => {
    for (const [src, key] of sources) {
      for (const type of annotations) {
        for (const text of [
          `const { pid, ${key} }: ${type} = ${src};`,
          `async function f({ arch, ${key} }: ${type} = ${src}) {}`,
          `const { a, ...r }: ${type} = ${src};\nr.${key};`,
        ]) assert.ok(findPlatformUses(text).length > 0, text);
      }
    }
  });
  test('整類：每個來源 × 每種解構與另取名稱的寫法都擋到', () => {
    for (const [src, key] of sources) {
      for (const make of destructures) {
        const text = make(key, src);
        assert.ok(findPlatformUses(text).length > 0, text);
      }
      for (const make of aliases) {
        const text = `${make(src)}\nN.${key};`;
        assert.ok(findPlatformUses(text).some((f) => f.line === 2), text);
      }
    }
  });
  test('整類的對照：同樣的寫法，來源不是 process、node:os、環境變數時照常通過', () => {
    for (const make of destructures) assert.deepEqual(findPlatformUses(make('platform', 'options')), [], make('platform', 'options'));
    for (const make of aliases) assert.deepEqual(findPlatformUses(`${make('options')}\nN.platform;`), [], make('options'));
  });

  test('同一行同一件事只報一次', () => {
    assert.equal(findPlatformUses('const p = process.env.APPDATA;').length, 1);
  });
  test('行號：樣板字串與引號字串裡跳脫的換行也算一行', () => {
    assert.deepEqual(findPlatformUses('const s = `a\\\nb`;\nprocess.platform;').map((f) => f.line), [3]);
    assert.deepEqual(findPlatformUses("const s = 'a\\\nb';\nprocess.platform;").map((f) => f.line), [3]);
  });
  test('看錯成正規表示式時不吃掉後面的程式（TypeScript 的 !、i++ / n、shebang）', () => {
    // 同一行後半的平台用法也要看到（不是整行吃掉）
    for (const text of [
      'const r = arr[i]! / n; if (process.platform) w = r / 2;',
      'const r = i++ / n; process.platform; const z = a / b;',
      'const r = i-- / n; process.platform; const z = a / b;',
      'const kb = `${t.in / 1024} / ${t.out / 1024}`; process.platform;',
      'const r = i++ / n; // 註解裡有單數個反引號 `\nprocess.platform;',
    ]) assert.ok(findPlatformUses(text).some((f) => /process\.platform/.test(f.what)), text);
    assert.deepEqual(findImports('function f() { return `${`0${h}`.slice(-2)}:${mm}`; }\nimport a from "m2";\nconst b = require("m1");').map((f) => f.spec), ['m2', 'm1']);
    assert.deepEqual(findImports('const r = i++ / n; const q = require("m1"); const z = a / b;').map((f) => f.spec), ['m1']);
    assert.deepEqual(findImports('const r = /a/ / 2; const q = require("m1"); const z = a / b;').map((f) => f.spec), ['m1']);
    // 前置的 + 後面照樣是正規表示式
    assert.deepEqual(findImports('const r = f(a) + /\'/.source; const q = require("m1");').map((f) => f.spec), ['m1']);
    // 第 3 輪 S2：二元的 - 接一元的 - 再接正規表示式（不是後置的 --）；字串 '.' 後面的關鍵字照樣是關鍵字
    assert.deepEqual(findImports('const n = a - -/`/.exec(s).index; const q = require("m1");').map((f) => f.spec), ['m1']);
    assert.deepEqual(findImports('const n = a + +/"/.exec(s).index; const q = require("m1");').map((f) => f.spec), ['m1']);
    assert.ok(findPlatformUses("const sep = '.'\nreturn /'/.test(s) || process.platform;").some((f) => f.line === 2));
    // 到行尾都沒收尾的 /，換行與下一行照常讀
    assert.deepEqual(findPlatformUses('const q = [/ \nprocess.platform];').map((f) => f.line), [2]);
    for (const text of [
      'const pct = `${Math.round(done! / total! * 100)}%`;\nprocess.platform;',
      'const half = count! / 2;\nprocess.platform;',
      'let i = 0; const r = i++ / n;\nprocess.platform;',
      '#!/usr/bin/env node\nprocess.platform;',
    ]) assert.deepEqual(findPlatformUses(text).map((f) => f.line), [text.split('\n').length], text);
    assert.deepEqual(findImports('const pct = `${a! / b}`;\nimport x from "@istock/model";').map((f) => f.spec), ['@istock/model']);
  });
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
      // 平台無關的 node:os、node:path 與一般的字串
      "const { homedir, tmpdir } = require('node:os');",
      "const os = await import('node:os');\nos.homedir();",
      "const dir = require('os').tmpdir();",
      "type Os = typeof import('node:os');",
      "import { join, sep } from 'node:path';\nconst p = rel.includes(`..${sep}`);\nconst q = a + sep + b;",
      "const parts = name.split('/'); if (name.includes('\\\\')) {}",
      "const s = '/'; const sep2 = ','; if (sep2 === '/') {}",
      "const { HOME, PATH } = process.env;\nconst e = process.env[name];",
      "const label = 'OS'; const x = obj.OS;",
      "const { pid, argv } = process;\nconst { platform } = options;",
      "spawn(python, ['-s', '-X', 'utf8']); const r = 'register'; const c = { cmd };",
      "const msg = '請在 installer\\\\dev-service.ps1 那一步重跑';",
      "export type Target = 'win32-x64' | 'linux-x64';",
      "const sep = ','; if (sep === ',') {}",
      "const os = process.getBuiltinModule('os');\nos.homedir();",
      "const a = process['argv'];\nconst { platform } = a;",
      "const b = process?.['argv'];\nconst { platform } = b;",
      "import { type platform } from 'node:os';",
      "import type { platform } from 'node:os';\nimport type os from 'node:os';",
      "obj.proc = process;\nproc.platform;",
      "const t = cond ? x : y\nconst [first] = process.env\nx.OS",
      "import { homedir } from 'node:os'\nimport { platform } from './platform/index.ts'",
      'const name = `${dir}/${file}`; const msg = `已經停了：${reason}`;',
      "const { cwd, argv } = require('node:process');\nconst e: Env = makeEnv();\ne.OS;",
      "this.root = process.cwd();\nconst x: number = count;",
      // 正規表示式照常讀（! 後面、關鍵字後面）
      "if (!/['\"]/.test(s)) {}\nconst a = !/x/.test(y);\nreturn /\\/proc\\//;",
      "const t = obj.typeof;\nconst s = 'a\\nb';",
      // = 左邊往回找型別註記時，停在 ;、,、=、不成對的括號
      "lbl: x; [a] = process.env;\nlbl.OS",
      "let q: T, [a] = process.env;\nq.OS",
      "k: z = [a] = process.env;\nk.OS",
      "lbl: ([a] = process.env);\nlbl.OS",
      "(lbl: x)([a] = process.env);\nlbl.OS",
      "switch (k) { case 1: e = process.env; }\nlet n = 0;\nn.OS;",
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
