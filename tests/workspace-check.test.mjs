// 1-7 測試資料與說明書的檢查（docs/tasks/skeleton.md 第 1 段、tools/workspace-check.mjs）。
// 測試資料的部分只用 Node 內建的模組；說明書的部分要 Zod（pnpm install 之後），沒裝時略過，CI 的 check（ISTOCK_REQUIRE_TOOLCHAIN=1）算失敗。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkFixtures, checkManifests, fixtureFiles } from '../tools/workspace-check.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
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
      'modules/less/manifest.json': manifest(),
      'modules/less/src/index.mjs': 'export const indicators = {};\n',
      'modules/more/manifest.json': manifest(),
      'modules/more/src/index.mjs': 'export const indicators = { x() {}, y() {} };\n',
      'modules/bad/manifest.json': manifest({ id: 'Bad' }),
      'modules/none/src/index.mjs': '',
      'modules/broken/manifest.json': manifest(),
      'modules/broken/src/index.mjs': 'throw new Error("載入時出錯");\n',
    });
    const problems = (await checkManifests(root)).join('\n');
    assert.doesNotMatch(problems, /modules\/ok\//);
    assert.match(problems, /modules\/less\/manifest\.json: entry\.server：少匯出 indicators\.x/);
    assert.match(problems, /modules\/more\/manifest\.json: entry\.server：多匯出 indicators\.y/);
    assert.match(problems, /modules\/bad\/manifest\.json: id：/);
    assert.match(problems, /modules\/none: 沒有 manifest\.json/);
    assert.match(problems, /modules\/broken\/manifest\.json: entry\.server 載入失敗：載入時出錯/);
  });
  test('repo 本身通過（pnpm check 整支）', () => {
    const result = spawnSync(process.execPath, [join(REPO, 'tools/workspace-check.mjs')], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  });
});
