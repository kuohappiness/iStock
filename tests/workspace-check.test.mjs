// 1-7 測試資料與說明書的檢查（docs/tasks/skeleton.md 第 1 段、tools/workspace-check.mjs）。
// 測試資料的部分只用 Node 內建的模組；說明書的部分要 Zod（pnpm install 之後），沒裝時略過，CI 的 check（ISTOCK_REQUIRE_TOOLCHAIN=1）算失敗。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkFixtures, checkManifests, checkTestCodes, fixtureFiles, withoutPaths } from '../tools/workspace-check.mjs';
import { checkColors } from '../tools/color-check.mjs';
import { checkTsconfig } from '../tools/tsconfig-check.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = join(REPO, 'tools/workspace-check.mjs');
const run = (args, options = {}) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', timeout: 60_000, ...options });
const temps = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

function fakeRepo(files) {
  const root = mkdtempSync(join(tmpdir(), 'istock-workspace-'));
  temps.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const GENERATOR = 'export function fixture({ seed, params }) {\n  return `# generator: gen/make.mjs seed: ${seed} params: ${JSON.stringify(params)}\\n` + Array.from({ length: params.n }, (_, i) => `row ${i * seed}`).join(\'\\n\') + \'\\n\';\n}\n';
const good = (seed, n) => `# generator: gen/make.mjs seed: ${seed} params: {"n":${n}}\n${Array.from({ length: n }, (_, i) => `row ${i * seed}`).join('\n')}\n`;

describe('測試資料：照第一行的產生器重新產生、逐字比對（1-7）', () => {
  test('和產生器的輸出一樣的通過；手改一個字就失敗', async () => {
    const root = fakeRepo({ 'gen/make.mjs': GENERATOR, 'pkg/tests/fixtures/a.txt': good(3, 4), 'tests/fixtures/b.txt': good(2, 2) });
    assert.deepEqual(await checkFixtures(root), []);
    writeFileSync(join(root, 'pkg/tests/fixtures/a.txt'), good(3, 4).replace('row 6', 'row 7'));
    const problems = await checkFixtures(root);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /pkg\/tests\/fixtures\/a\.txt: 和產生器的輸出不同（第 4 行起）/);
  });
  test('沒有產生器檔頭的檔、找不到的產生器、跑出 repo 的產生器都失敗', async () => {
    const root = fakeRepo({
      'gen/make.mjs': GENERATOR,
      'tests/fixtures/no-header.txt': 'row 0\n',
      'tests/fixtures/missing.txt': '# generator: gen/nope.mjs seed: 1 params: {}\n',
      'tests/fixtures/outside.txt': '# generator: ../x.mjs seed: 1 params: {}\n',
      'tests/fixtures/README.md': '說明\n',
    });
    const problems = (await checkFixtures(root)).join('\n');
    assert.match(problems, /no-header\.txt: 第一行沒寫產生器、種子與參數/);
    assert.match(problems, /missing\.txt: 找不到產生器 gen\/nope\.mjs/);
    assert.match(problems, /outside\.txt: /);
    assert.doesNotMatch(problems, /README/);
  });
  test('--write 照產生器重寫', async () => {
    const root = fakeRepo({ 'gen/make.mjs': GENERATOR, 'tests/fixtures/a.txt': good(5, 3).replace('row 5', 'row 9') });
    assert.deepEqual(await checkFixtures(root, { write: true }), []);
    assert.equal(readFileSync(join(root, 'tests/fixtures/a.txt'), 'utf8'), good(5, 3));
  });
  test('逐字比對：多一個換行也算不同', async () => {
    const root = fakeRepo({ 'gen/make.mjs': GENERATOR, 'tests/fixtures/a.txt': `${good(2, 2)}\n` });
    assert.match((await checkFixtures(root)).join('\n'), /a\.txt: 和產生器的輸出不同/);
  });
  test('產生器在 repo 以外（檔真的存在）、沒匯出 fixture、出錯都失敗；錯誤訊息不帶本機路徑', async () => {
    const outside = fakeRepo({ 'make.mjs': GENERATOR });
    const root = fakeRepo({
      'gen/make.mjs': GENERATOR,
      'gen/none.mjs': 'export const x = 1;\n',
      'gen/throws.mjs': "export function fixture() { throw new Error('壞了：' + import.meta.url); }\n",
      'tests/fixtures/outside.txt': `# generator: gen/../../${outside.split(/[\\/]/).at(-1)}/make.mjs seed: 1 params: {"n":1}\n`,
      'tests/fixtures/none.txt': '# generator: gen/none.mjs seed: 1 params: {}\n',
      'tests/fixtures/throws.txt': '# generator: gen/throws.mjs seed: 1 params: {}\n',
    });
    const problems = (await checkFixtures(root)).join('\n');
    assert.match(problems, /outside\.txt: 找不到產生器/);
    assert.match(problems, /none\.txt: 產生器 gen\/none\.mjs 沒有匯出 fixture/);
    assert.match(problems, /throws\.txt: 產生器 gen\/throws\.mjs 出錯：壞了：/);
    assert.match(problems, /出錯：壞了：\.\/gen\/throws\.mjs/);
    assert.ok(!problems.includes(root), problems);
  });
  test('只看測試資料夾底下的 fixtures/', () => {
    const root = fakeRepo({ 'docs/fixtures/x.txt': 'x\n', 'a/test/fixtures/y.txt': 'y\n', 'a/__tests__/fixtures/deep/z.txt': 'z\n', 'node_modules/p/tests/fixtures/w.txt': 'w\n' });
    assert.deepEqual(fixtureFiles(root).map((f) => f.slice(root.length + 1).replaceAll('\\', '/')), ['a/__tests__/fixtures/deep/z.txt', 'a/test/fixtures/y.txt']);
  });
  test('repo 本身的測試資料都和產生器的輸出一樣', async () => {
    if (!existsSync(join(REPO, 'node_modules/.pnpm'))) return; // 產生器是 TypeScript、引用 workspace 的套件，要先 pnpm install
    assert.deepEqual(await checkFixtures(REPO), []);
    assert.ok(fixtureFiles(REPO).length >= 1);
  });
});

describe('測試資料夾裡不准有真的市場的股票代號（D-002 第 7 點 C 批）', () => {
  // 例子的代號在執行時才接起來（這個檔本身也在測試資料夾裡），用的是字母、不是真的代號的樣子。
  const tw = (symbol) => ['TWSE', symbol].join(':');
  const tp = (symbol) => ['TPEX', symbol].join(':');
  test('每一層的測試資料夾、fixtures、各種副檔名都查；寫出檔名與行號', () => {
    const root = fakeRepo({
      'apps/x/tests/a.test.ts': `const ok = 'SIM:A001';\nconst bad = '${tw('QQ01')}';\n`,
      'apps/x/tests/fixtures/f.json': `{"i":"${tp('ZZ02')}"}\n`,
      'packages/y/test/deep/b.mjs': `x('${tw('Q9')}')\n`,
      'z/__tests__/c.txt': `${tp('QZ03L')}\n`,
    });
    assert.deepEqual(checkTestCodes(root).map((p) => p.split(':').slice(0, 2).join(':')), [
      'apps/x/tests/a.test.ts:2', 'apps/x/tests/fixtures/f.json:1', 'packages/y/test/deep/b.mjs:1', 'z/__tests__/c.txt:1',
    ]);
  });
  test('0000 開頭的自編代號、SIM:、測試資料夾以外的檔都放行；一行兩個只報一次', () => {
    const root = fakeRepo({
      'apps/x/tests/a.test.ts': `parse('${tw('00000X')}'); parse('${tp('0000AB')}');\n`,
      'apps/x/src/venues.ts': `const TWSE = '${tw('QQ01')}';\n`,
      'apps/x/tests/b.test.ts': `['${tw('QQ01')}', '${tw('QQ02')}']\n`,
    });
    assert.deepEqual(checkTestCodes(root).map((p) => p.split(':').slice(0, 2).join(':')), ['apps/x/tests/b.test.ts:1']);
  });
  test('指令：codes 有問題時 exit 1，repo 本身通過', () => {
    const root = fakeRepo({ 'tests/a.test.mjs': `'${tw('QQ01')}'\n` });
    const bad = run(['codes', '--root', root]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /tests\/a\.test\.mjs:1: 測試裡的 TWSE、TPEX 代號/);
    const repo = run(['codes']);
    assert.equal(repo.status, 0, repo.stderr);
  });
});

describe('寫死的顏色（第一批 B1-2-1）：外殼與模組只讀樣式變數', () => {
  const where = (root) => checkColors(root).map((p) => p.split(':').slice(0, 2).join(':'));
  test('每一種寫法都擋：CSS 屬性值的色碼與顏色函式、顏色名稱，TypeScript 整個字串是色碼或有顏色函式，Svelte 的 <style> 與 style="…"', () => {
    const root = fakeRepo({
      'apps/web/src/a.css': '.a { color: #abc; }\n.b { color: #abcd; }\n.c { background: #aabbcc; }\n.d { background: #aabbccdd; }\n',
      'apps/web/src/b.css': '.a { color: rgb(1, 2, 3); }\n.b { color: rgba(1, 2, 3, 0.5); }\n.c { color: hsl(1 2% 3%); }\n.d { color: hsla(1, 2%, 3%, 0.4); }\n.e { color: oklch(0.5 0.1 20); }\n.f { color: color(display-p3 1 0 0); }\n',
      'modules/m/src/style.css': '.a { color: red; }\n.b { border: 1px solid White; }\n.c {\n  --x: #fff;\n}\n',
      'modules/m/src/index.ts': "const a = '#ef4b4b';\nconst b = \"#fff\";\nconst c = `rgba(1,2,3,0.4)`;\nconst d = 'hsl(1 2% 3%)';\n",
      'apps/web/src/ui/X.svelte': '<script lang="ts">\n  const c = \'#123456\';\n</script>\n<div style="color: blue"></div>\n<style>\n  .a { color: #fff; }\n</style>\n',
    });
    assert.deepEqual(where(root), [
      'apps/web/src/a.css:1', 'apps/web/src/a.css:2', 'apps/web/src/a.css:3', 'apps/web/src/a.css:4',
      'apps/web/src/b.css:1', 'apps/web/src/b.css:2', 'apps/web/src/b.css:3', 'apps/web/src/b.css:4', 'apps/web/src/b.css:5', 'apps/web/src/b.css:6',
      'apps/web/src/ui/X.svelte:6', 'apps/web/src/ui/X.svelte:2', 'apps/web/src/ui/X.svelte:4',
      'modules/m/src/index.ts:1', 'modules/m/src/index.ts:2', 'modules/m/src/index.ts:3', 'modules/m/src/index.ts:4',
      'modules/m/src/style.css:1', 'modules/m/src/style.css:2', 'modules/m/src/style.css:4',
    ]);
  });
  test('審查補的寫法也擋：Svelte 的 style:、style 裡的 {…}、fill；hwb、lab、lch、oklab；系統顏色；url(data:…;…) 後面的色碼；樣板字串 ${…} 裡的字串；註解裡的引號不吃掉後面的字串', () => {
    const root = fakeRepo({
      'apps/web/src/ui/Y.svelte': '<div style:color="red"></div>\n<div style="color: {up ? \'#f00\' : \'#0f0\'}"></div>\n<svg><path fill="red"></path></svg>\n<p class={on ? \'#123456\' : \'\'}></p>\n',
      'apps/web/src/c.css': '.a { color: hwb(1 2% 3%); }\n.b { color: lab(50% 1 2); }\n.c { color: lch(50% 1 2); }\n.d { color: oklab(0.5 0.1 0.1); }\n.e { color: Canvas; }\n.f { background: url(data:image/png;base64,AAAA) #fff; }\n',
      'modules/m/src/a.ts': "/* it's */ const a = '#fff';\n// 一個反引號 `\nconst b = '#abc';\nconst c = `${up ? '#f00' : 'x'}`;\n",
    });
    assert.deepEqual(where(root), [
      'apps/web/src/c.css:1', 'apps/web/src/c.css:2', 'apps/web/src/c.css:3', 'apps/web/src/c.css:4', 'apps/web/src/c.css:5', 'apps/web/src/c.css:6',
      'apps/web/src/ui/Y.svelte:1', 'apps/web/src/ui/Y.svelte:2', 'apps/web/src/ui/Y.svelte:2', 'apps/web/src/ui/Y.svelte:3', 'apps/web/src/ui/Y.svelte:4',
      'modules/m/src/a.ts:1', 'modules/m/src/a.ts:3', 'modules/m/src/a.ts:4',
    ]);
  });
  test('第二輪審查補的：Svelte 其他屬性整個值是色碼、巢狀 {…} 裡的字串；正規表示式裡的 /* 與 // 不當註解；-webkit- 與 filter 的顏色名稱', () => {
    const root = fakeRepo({
      'apps/web/src/ui/Z.svelte': '<input type="color" value="#ef4b4b">\n<Foo upColor="#ef4b4b" />\n<p>{fn(\'#fff\', { a: 1 })}</p>\n<a href="#add">x</a> <!-- \'#fff\' -->\n',
      'modules/m/src/b.ts': "const a = /\\/*$/;\nconst b = '#fff';\nconst c = /^https?:\\/\\//.test(u) ? '#000' : '';\nconst d = x / 2; const e = '#abc';\n",
      'apps/web/src/d.css': '.a { -webkit-text-fill-color: red; }\n.b { -webkit-tap-highlight-color: black; }\n.c { filter: drop-shadow(0 0 2px red); }\n',
    });
    assert.deepEqual(where(root), [
      'apps/web/src/d.css:1', 'apps/web/src/d.css:2', 'apps/web/src/d.css:3',
      'apps/web/src/ui/Z.svelte:1', 'apps/web/src/ui/Z.svelte:2', 'apps/web/src/ui/Z.svelte:3',
      'modules/m/src/b.ts:2', 'modules/m/src/b.ts:3', 'modules/m/src/b.ts:4',
    ]);
  });
  test('不擋：顏色名稱出現在不吃顏色的屬性（font-family: Tan、grid-area: gold、animation-name: pink）；註解裡的色碼', () => {
    const root = fakeRepo({
      'apps/web/src/a.css': '.a { font-family: Tan, serif; grid-area: gold; animation-name: pink; }\n',
      'modules/m/src/a.ts': "// 原本是 '#0f1115'\n/* '#fff' */\nconst ok = 1;\n",
    });
    assert.deepEqual(where(root), []);
  });
  test('不擋：選擇器（#add、:hover）、transparent、currentColor、inherit、變數、字串裡夾著的 # 加數字、字型名稱、註解', () => {
    const root = fakeRepo({
      'apps/web/src/a.css': '/* 原本是 #0f1115，紅色 red */\n#add, a:hover, .x:not(#abc) { color: var(--up); background: transparent; border-color: currentColor; outline-color: inherit; }\n.f { font-family: "Red Hat", serif; animation: wl-flash-red-0 1s; }\n',
      'modules/m/src/index.ts': "const label = `第 #12 筆`;\nconst id = 'SIM:#A1';\nconst css = 'var(--up)';\nconst sel = '#pair-code';\n",
      'apps/web/src/ui/X.svelte': '<div class="red" style="color: var(--up)"></div>\n',
    });
    assert.deepEqual(where(root), []);
  });
  test('變數定義檔、測試與量測的資料夾、外殼與模組以外的檔都放行', () => {
    const root = fakeRepo({
      'apps/web/src/styles/tokens.css': ':root { --up: #ef4b4b; }\n',
      'apps/web/e2e/a.e2e.ts': "const c = '#ef4b4b';\n",
      'modules/m/tests/a.test.ts': "const c = '#ef4b4b';\n",
      'apps/server/src/a.ts': "const c = '#ef4b4b';\n",
      'apps/web/node_modules/x/a.css': '.a { color: red; }\n',
    });
    assert.deepEqual(where(root), []);
  });
  test('指令：colors 有問題時 exit 1、寫出檔名與行號；repo 本身通過', () => {
    const root = fakeRepo({ 'modules/m/src/style.css': '.a {\n  color: #fff;\n}\n' });
    const bad = run(['colors', '--root', root]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /modules\/m\/src\/style\.css:2: color 寫死了顏色 #fff/);
    const repo = run(['colors']);
    assert.equal(repo.status, 0, repo.stderr);
  });
});

describe('型別檢查的模組清單（技術債 R1-N7）：每個有程式的模組剛好被該用的設定涵蓋', () => {
  const ROOT_TS = (exclude) => `{\n  // 註解\n  "include": ["modules/*/src"],\n  "exclude": ${JSON.stringify(exclude)}\n}\n`;
  const WEB_TS = (include) => `{\n  // 註解\n  "extends": "../../tsconfig.json",\n  "include": ${JSON.stringify(include)}\n}\n`;
  const mod = (runsOn) => JSON.stringify({ runsOn });
  const repo = (exclude, include, extra = {}) => fakeRepo({
    'tsconfig.json': ROOT_TS(exclude),
    'apps/web/tsconfig.json': WEB_TS(include),
    'modules/panel/manifest.json': mod(['device']), 'modules/panel/src/index.ts': '',
    'modules/both/manifest.json': mod(['device', 'server']), 'modules/both/src/index.ts': '',
    'modules/theme/manifest.json': mod(['device']),
    ...extra,
  });
  test('兩邊都寫對的通過；只有說明書的模組不用寫', () => {
    assert.deepEqual(checkTsconfig(repo(['apps/web/src', 'modules/panel'], ['src', '../../modules/panel/src', '../../modules/both/src'])), []);
  });
  test('新的畫面模組漏寫任何一邊都擋', () => {
    const extra = { 'modules/fresh/manifest.json': mod(['device']), 'modules/fresh/src/index.ts': '' };
    const both = checkTsconfig(repo(['modules/panel'], ['../../modules/panel/src', '../../modules/both/src'], extra));
    assert.equal(both.length, 2);
    assert.match(both.join('\n'), /include 少了 "\.\.\/\.\.\/modules\/fresh\/src"/);
    assert.match(both.join('\n'), /exclude 少了 "modules\/fresh"/);
    assert.equal(checkTsconfig(repo(['modules/panel', 'modules/fresh'], ['../../modules/panel/src', '../../modules/both/src'], extra)).length, 1);
    assert.equal(checkTsconfig(repo(['modules/panel'], ['../../modules/panel/src', '../../modules/both/src', '../../modules/fresh/src'], extra)).length, 1);
  });
  test('也跑在伺服器上的不能被根目錄排除；寫到不存在的模組也擋', () => {
    assert.match(checkTsconfig(repo(['modules/panel', 'modules/both'], ['../../modules/panel/src', '../../modules/both/src'])).join('\n'), /exclude 不能有 "modules\/both"/);
    const gone = checkTsconfig(repo(['modules/panel', 'modules/gone'], ['../../modules/panel/src', '../../modules/both/src', '../../modules/old/src']));
    assert.equal(gone.length, 2);
    assert.match(gone.join('\n'), /"modules\/gone" 不存在/);
    assert.match(gone.join('\n'), /"\.\.\/\.\.\/modules\/old\/src" 不存在/);
  });
  test('開頭的 ./ 照認；萬用字元擋；有模組卻少了一份 tsconfig 也擋（獨立查核第 1 輪 12）', () => {
    assert.deepEqual(checkTsconfig(repo(['./modules/panel'], ['src', './../../modules/panel/src', '../../modules/both/src'])), []);
    const glob = checkTsconfig(repo(['modules/*'], ['../../modules/*/src']));
    assert.match(glob.join('\n'), /exclude 的 "modules\/\*" 有萬用字元/);
    assert.match(glob.join('\n'), /include 的 "\.\.\/\.\.\/modules\/\*\/src" 有萬用字元/);
    for (const wide of ['modules', '**/src', '*']) assert.match(checkTsconfig(repo(['modules/panel', wide], ['../../modules/panel/src', '../../modules/both/src'])).join('\n'), /會蓋到模組/, wide);
    const noWeb = fakeRepo({ 'tsconfig.json': ROOT_TS([]), 'modules/panel/manifest.json': mod(['device']), 'modules/panel/src/index.ts': '' });
    assert.deepEqual(checkTsconfig(noWeb), ['apps/web/tsconfig.json: 不存在（有模組要做型別檢查）']);
    assert.deepEqual(checkTsconfig(fakeRepo({ 'modules/theme/manifest.json': mod(['device']) })), []);
  });
  test('指令：tsconfig 有問題 exit 1；repo 本身通過', () => {
    const bad = run(['tsconfig', '--root', repo([], ['../../modules/both/src'])]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /modules\/panel/);
    const ok = run(['tsconfig']);
    assert.equal(ok.status, 0, ok.stderr);
  });
});

describe('指令本身（W1）：有問題就 exit 1、不認得的參數 exit 2、不會靜靜通過', () => {
  const broken = () => fakeRepo({
    'gen/make.mjs': GENERATOR,
    'tests/fixtures/a.txt': good(3, 2).replace('row 3', 'row 4'),
    'modules/m/package.json': JSON.stringify({ name: '@istock/m' }),
    'modules/m/src/index.ts': "import '@istock/model';\n",
  });
  test('三個子指令與不帶子指令：有問題都 exit 1', () => {
    const root = broken();
    for (const args of [['fixtures'], ['boundary'], ['manifests'], []]) {
      const result = run([...args, '--root', root]);
      assert.equal(result.status, 1, `${args.join(' ') || '（全部）'}\n${result.stderr}`);
    }
  });
  test('打錯的子指令、--write 配錯、--root 少了資料夾：exit 2，什麼都不查', () => {
    for (const args of [['fixture'], ['boundary', '--write'], ['--root'], ['--wirte']]) {
      const result = run(args);
      assert.equal(result.status, 2, args.join(' '));
      assert.doesNotMatch(result.stderr, /^通過$/m, args.join(' '));
    }
  });
  test('產生器呼叫 process.exit(0)：算沒通過，前面查到的邊界問題照樣印出來', () => {
    const root = broken();
    writeFileSync(join(root, 'gen/make.mjs'), 'process.exit(0);\n');
    const result = run(['--root', root]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /modules\/m\/src\/index\.ts:1: 模組只能引用 @istock\/sdk/);
    assert.match(result.stderr, /檢查沒跑完就結束了/);
  });
  test('產生器留下計時器：照樣結束', () => {
    const root = fakeRepo({ 'gen/make.mjs': `setInterval(() => {}, 1000);\n${GENERATOR}`, 'tests/fixtures/a.txt': good(2, 2) });
    const result = run(['fixtures', '--root', root]);
    assert.equal(result.status, 0, result.stderr);
  });
  test('產生器留下沒接住的 Promise 拒絕：算沒通過', () => {
    const root = fakeRepo({ 'gen/make.mjs': `Promise.reject(new Error('沒接住'));\n${GENERATOR}`, 'tests/fixtures/a.txt': good(2, 2) });
    const result = run(['fixtures', '--root', root]);
    assert.equal(result.status, 1, result.stderr);
  });
  test('產生器把 process.exit 換成一律 exit 0：有問題照樣 exit 1', () => {
    const swap = 'const realExit = process.exit.bind(process);\nprocess.exit = () => realExit(0);\n';
    const root = fakeRepo({ 'gen/make.mjs': `${swap}${GENERATOR}`, 'tests/fixtures/a.txt': good(2, 2).replace('row 2', 'row 9') });
    const result = run(['fixtures', '--root', root]);
    assert.equal(result.status, 1, result.stderr);
  });
  test('產生器在檢查跑完之後才呼叫 process.exit(0)（setImmediate、計時器、nextTick）：有問題照樣 exit 1', () => {
    for (const later of ['setImmediate(() => process.exit(0));', 'setTimeout(() => process.exit(0), 0);', 'process.nextTick(() => setImmediate(() => process.exit(0)));']) {
      const gen = `export function fixture({ seed, params }) {\n  ${later}\n  return \`# generator: gen/make.mjs seed: \${seed} params: \${JSON.stringify(params)}\\n\`;\n}\n`;
      const root = fakeRepo({ 'gen/make.mjs': gen, 'tests/fixtures/a.txt': '# generator: gen/make.mjs seed: 1 params: {}\nrow\n' });
      const result = run(['fixtures', '--root', root]);
      assert.equal(result.status, 1, `${later}\n${result.stderr}`);
    }
  });
  test('問題很多時接管線也全部印出來', () => {
    const files = { 'gen/make.mjs': GENERATOR };
    for (let i = 0; i < 6000; i++) files[`tests/fixtures/${'f'.repeat(150)}${i}.txt`] = 'row\n';
    const result = run(['fixtures', '--root', fakeRepo(files)], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim().split('\n').length, 6001);
  });
  test('經符號連結的路徑執行也照樣查', { skip: process.platform === 'win32' }, () => {
    const link = join(fakeRepo({}), 'link');
    symlinkSync(REPO, link);
    const result = spawnSync(process.execPath, [join(link, 'tools/workspace-check.mjs'), 'fixtures', '--root', broken()], { encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
  });
});

describe('出錯時不印本機路徑（骨架回顧改善 6，S7）', () => {
  test('壞掉的 package.json：算一個問題、只印去掉路徑的一行，不印堆疊，其他項照查', () => {
    const root = fakeRepo({ 'apps/x/package.json': '{bad', 'tests/fixtures/a.txt': 'no header\n' });
    const result = run(['boundary', 'fixtures', '--root', root]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /^boundary 檢查出錯：SyntaxError：Expected property name/m);
    assert.match(result.stderr, /tests\/fixtures\/a\.txt: 第一行沒寫產生器/);
    assert.match(result.stderr, /沒通過：2 個問題\n$/);
    assert.ok(!result.stderr.includes(root) && !/\n\s+at /.test(result.stderr), result.stderr);
  });
  test('被載入的程式留下沒接住的 Promise 拒絕（訊息帶路徑）：exit 1、路徑換掉、不印堆疊', () => {
    const gen = `Promise.reject(new Error('壞在 ' + import.meta.url + ' 與 ' + ${JSON.stringify(homedir())}));\n${GENERATOR}`;
    const root = fakeRepo({ 'gen/make.mjs': gen, 'tests/fixtures/a.txt': good(2, 2) });
    const result = run(['fixtures', '--root', root]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /被載入的程式出錯（沒接住）：Error：壞在 /);
    assert.ok(!result.stderr.includes(root) && !result.stderr.includes(homedir()) && !/\n\s+at /.test(result.stderr), result.stderr);
  });
  test('withoutPaths：repo、暫存、家目錄與其他人的使用者資料夾都換掉', () => {
    assert.equal(withoutPaths(`at ${join(REPO, 'tools', 'x.mjs')}`), `at .${sep}${join('tools', 'x.mjs')}`);
    assert.equal(withoutPaths(`at ${pathToFileURL(join(homedir(), 'zz-not-a-repo', 'x.mjs')).href}`), 'at ~/zz-not-a-repo/x.mjs');
    // 別人的使用者資料夾（名字有空白、大小寫不同、正反斜線）：名字那一段換掉。名字用佔位符，不寫像真名的字。
    const who = '<使用者> 甲';
    assert.equal(withoutPaths(`open C:\\Users\\${who}\\AppData\\x.json failed`), 'open <使用者資料夾>\\AppData\\x.json failed');
    assert.equal(withoutPaths(`open d:/users/${who}/x.json failed`), 'open <使用者資料夾>/x.json failed');
    assert.equal(withoutPaths("Cannot find '/home/<乙>/x.mjs' or /Users/<丙>/y"), "Cannot find '<使用者資料夾>/x.mjs' or <使用者資料夾>/y");
    assert.equal(withoutPaths('第一行\n第二行 /home/<乙>'), '第一行');
    // Windows 的暫存資料夾在家目錄底下：長的先換，才會是 <暫存> 而不是 ~\AppData\…
    assert.equal(withoutPaths(join(tmpdir(), 'x.mjs')), join('<暫存>', 'x.mjs'));
  });
});

const noZod = !existsSync(join(REPO, 'packages/model/node_modules/zod')) ? '還沒 pnpm install（說明書的定義用 Zod）' : false;
if (noZod && process.env.ISTOCK_REQUIRE_TOOLCHAIN === '1') test('這裡一定要裝好套件', () => assert.fail(noZod));

describe('說明書：過定義、進入點的匯出對得上（1-4 的 repo 部分）', { skip: noZod }, () => {
  const manifest = (extra = {}) => JSON.stringify({
    manifest: 0, id: 'istock.indicator-x', name: 'X', version: '0.1.0', core: '>=0 <1', runsOn: ['server'], activation: ['indicator:x'],
    provides: { indicators: [{ id: 'x', title: 'X', input: 'bar', params: [], outputs: [{ id: 'x', title: 'X', plot: 'line', place: 'pane' }], warmup: '1' }] },
    entry: { server: 'src/index.mjs' }, ...extra,
  });
  test('對得上的通過；少匯出、多匯出、說明書錯了、沒有說明書都失敗', async () => {
    const root = fakeRepo({
      'modules/ok/manifest.json': manifest(),
      'modules/ok/src/index.mjs': 'export const indicators = { x: () => ({}) };\n',
      'modules/less/manifest.json': manifest({ id: 'istock.indicator-less' }),
      'modules/less/src/index.mjs': 'export const indicators = {};\n',
      'modules/more/manifest.json': manifest({ id: 'istock.indicator-more' }),
      'modules/more/src/index.mjs': 'export const indicators = { x() {}, y() {} };\n',
      'modules/bad/manifest.json': manifest({ id: 'Bad' }),
      'modules/none/src/index.mjs': '',
      'modules/broken/manifest.json': manifest({ id: 'istock.indicator-broken' }),
      'modules/twin/manifest.json': manifest(),
      'modules/twin/src/index.mjs': 'export const indicators = { x: () => ({}) };\n',
      'modules/broken/src/index.mjs': 'throw new Error("載入時出錯");\n',
    });
    const problems = (await checkManifests(root)).join('\n');
    assert.doesNotMatch(problems, /^modules\/ok\//m);
    assert.match(problems, /modules\/less\/manifest\.json: entry\.server：少匯出 indicators\.x/);
    assert.match(problems, /modules\/more\/manifest\.json: entry\.server：多匯出 indicators\.y/);
    assert.match(problems, /modules\/bad\/manifest\.json: id：/);
    assert.match(problems, /modules\/none: 沒有 manifest\.json/);
    assert.match(problems, /modules\/broken\/manifest\.json: entry\.server 載入失敗：載入時出錯/);
    assert.match(problems, /modules\/twin\/manifest\.json: id：istock\.indicator-x 和 modules\/ok\/manifest\.json 重複/);
  });
  test('兩個市場模組寫了同一個市場代碼或同名的升降單位：失敗（台指期第 1 段）', async () => {
    const taiwan = readFileSync(join(REPO, 'modules/market-tw/manifest.json'), 'utf8');
    const root = fakeRepo({ 'modules/a/manifest.json': taiwan, 'modules/b/manifest.json': taiwan.replace('istock.market-tw', 'istock.market-b').replace('"id": "tw"', '"id": "b"') });
    const problems = (await checkManifests(root)).join('\n');
    assert.match(problems, /市場代碼重複：TWSE/);
    assert.match(problems, /升降單位的名稱重複：tw-stock/);
    assert.match(problems, /id 重複：sim/);
    assert.deepEqual(await checkManifests(fakeRepo({ 'modules/a/manifest.json': taiwan })), []);
  });
  test('「轉接器」的兩個定義要一致：adapters/ 底下沒有 provides.adapter、modules/ 底下有 provides.adapter 都失敗（W2）', async () => {
    const adapterManifest = readFileSync(join(REPO, 'adapters/sim/manifest.json'), 'utf8');
    const root = fakeRepo({
      'adapters/notadapter/manifest.json': manifest(),
      'adapters/notadapter/src/index.mjs': 'export const indicators = { x: () => ({}) };\n',
      'modules/relay/manifest.json': adapterManifest,
    });
    const problems = (await checkManifests(root)).join('\n');
    assert.match(problems, /adapters\/notadapter\/manifest\.json: adapters\/ 底下的要是轉接器/);
    assert.match(problems, /modules\/relay\/manifest\.json: 轉接器（provides\.adapter）要放在 adapters\//);
  });
  test('不帶子指令時說明書也查（只有說明書錯的 repo exit 1）', () => {
    const root = fakeRepo({
      'modules/m/package.json': JSON.stringify({ name: '@istock/m', dependencies: { '@istock/sdk': 'workspace:*' } }),
      'modules/m/manifest.json': manifest({ id: 'Bad' }),
    });
    const result = run(['--root', root]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /modules\/m\/manifest\.json: id：/);
  });
  test('進入點在模組的資料夾以外（檔真的存在）', async () => {
    for (const server of ['../b/index.mjs', 'src/../../b/index.mjs']) {
      const root = fakeRepo({ 'modules/a/manifest.json': manifest({ entry: { server } }), 'modules/b/manifest.json': manifest(), 'modules/b/index.mjs': 'export const indicators = { x() {} };\n' });
      assert.match((await checkManifests(root)).join('\n'), /modules\/a\/manifest\.json: entry\.server/, server);
    }
  });
  test('repo 本身通過（pnpm check 整支）', () => {
    const result = spawnSync(process.execPath, [join(REPO, 'tools/workspace-check.mjs')], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  });
});
