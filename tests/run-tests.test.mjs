// tools/run-tests.mjs（pnpm test、pnpm e2e）：找不到測試就失敗，子資料夾與 modules/*/tests/ 的測試也會跑（獨立查核 C1）；分成幾份時一個檔都不漏。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = join(REPO, 'tools', 'run-tests.mjs');
const temps = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

function fakeRepo(files) {
  const root = mkdtempSync(join(tmpdir(), 'istock-run-tests-'));
  temps.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const run = (root, ...args) => spawnSync(process.execPath, [TOOL, '--root', root, ...args], { encoding: 'utf8', timeout: 60_000 });
/** 這次交給 node --test 的檔。 */
const listed = (result) => /^測試檔 \d+ 個.*?：(.+)$/m.exec(result.stderr)?.[1].split('、') ?? [];
const PASS = "import { test } from 'node:test';\ntest('ok', () => {});\n";
const FAIL = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fails', () => assert.fail('故意失敗'));\n";

test('一個測試檔都沒有：exit 1', () => {
  const result = run(fakeRepo({ 'packages/p/src/index.ts': 'export {};\n' }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /找不到任何 \.test\.ts/);
});

test('子資料夾與 modules/*/tests/ 的測試也跑：其中一個失敗就 exit 1', () => {
  const ok = { 'packages/p/tests/a.test.ts': PASS, 'apps/s/tests/b.test.ts': PASS };
  assert.equal(run(fakeRepo(ok)).status, 0);
  for (const where of ['packages/p/tests/sub/c.test.ts', 'modules/m/tests/d.test.ts']) {
    const result = run(fakeRepo({ ...ok, [where]: FAIL }));
    assert.equal(result.status, 1, where);
    assert.match(result.stderr, new RegExp(where.replaceAll('.', '\\.')), where);
  }
});

test('node_modules 與 dist 裡的不算', () => {
  const result = run(fakeRepo({ 'packages/p/tests/a.test.ts': PASS, 'node_modules/x/y.test.ts': FAIL, 'apps/w/dist/z.test.ts': FAIL }));
  assert.equal(result.status, 0, result.stderr);
});

test('路徑有 [ ] { } ( ) 這類樣式字元、或是符號連結：exit 1（node --test 不一定會跑到）', () => {
  for (const where of ['packages/p/tests/[draft]/bad.test.ts', 'packages/p/tests/{a}.test.ts', 'packages/p/tests/(x)/c.test.ts']) {
    const result = run(fakeRepo({ 'packages/p/tests/a.test.ts': PASS, [where]: FAIL }));
    assert.equal(result.status, 1, where);
    assert.match(result.stderr, /測試檔的路徑不能有/, where);
  }
  if (process.platform !== 'win32') {
    const root = fakeRepo({ 'packages/p/tests/a.test.ts': PASS, 'elsewhere/real.ts': FAIL });
    symlinkSync(join(root, 'elsewhere/real.ts'), join(root, 'packages/p/tests/link.test.ts'));
    assert.equal(run(root).status, 1);
  }
});

test('--e2e 只跑 .e2e.ts，沒寫時只跑 .test.ts；各自一個都找不到時 exit 1', () => {
  const root = fakeRepo({ 'apps/w/tests/a.test.ts': PASS, 'apps/w/e2e/b.e2e.ts': PASS });
  assert.deepEqual(listed(run(root)), ['apps/w/tests/a.test.ts']);
  assert.deepEqual(listed(run(root, '--e2e')), ['apps/w/e2e/b.e2e.ts']);
  assert.equal(run(fakeRepo({ 'apps/w/tests/a.test.ts': FAIL, 'apps/w/e2e/b.e2e.ts': PASS }), '--e2e').status, 0);
  assert.equal(run(fakeRepo({ 'apps/w/tests/a.test.ts': PASS, 'apps/w/e2e/b.e2e.ts': FAIL }), '--e2e').status, 1);
  const none = run(fakeRepo({ 'apps/w/tests/a.test.ts': PASS }), '--e2e');
  assert.equal(none.status, 1);
  assert.match(none.stderr, /找不到任何 \.e2e\.ts/);
});

test('--e2e 一次只跑一個檔', () => {
  // 兩個檔都在開始時建同一個資料夾、結束時刪掉：同時跑的話，後面那個建不起來。
  const alone = "import { test } from 'node:test';\nimport { mkdirSync, rmdirSync } from 'node:fs';\ntest('alone', async () => {\n  mkdirSync('busy');\n  await new Promise((r) => { setTimeout(r, 700); });\n  rmdirSync('busy');\n});\n";
  const result = run(fakeRepo({ 'e2e/a.e2e.ts': alone, 'e2e/b.e2e.ts': alone, 'e2e/c.e2e.ts': alone }), '--e2e');
  assert.equal(result.status, 0, result.stdout);
});

test('--shard：每個檔剛好在一份裡；失敗的檔只讓它那一份 exit 1', () => {
  const names = ['a', 'b', 'c', 'd', 'e'].map((name) => `apps/w/e2e/${name}.e2e.ts`);
  const root = fakeRepo({ ...Object.fromEntries(names.map((name) => [name, PASS])), [names[3]]: FAIL });
  for (const total of [1, 2, 3, 5]) {
    const parts = Array.from({ length: total }, (_, i) => run(root, '--e2e', '--shard', `${i + 1}/${total}`));
    assert.deepEqual(parts.flatMap(listed).sort(), names, `共 ${total} 份`);
    for (const part of parts) assert.equal(part.status, listed(part).includes(names[3]) ? 1 : 0, `共 ${total} 份：${listed(part)}`);
  }
});

test('這個 repo 裡每個測試檔都有被挑到：五份合起來和 git 列的一樣', () => {
  for (const [suffix, ...kind] of [['.test.ts'], ['.e2e.ts', '--e2e']]) {
    // 還沒 git add 的新檔也算；刪了還沒提交的不算。
    const git = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', `*${suffix}`], { cwd: REPO, encoding: 'utf8' });
    assert.equal(git.status, 0, git.stderr);
    const expected = git.stdout.split('\0').filter((f) => f && existsSync(join(REPO, f))).sort();
    assert.ok(expected.length > 20, `git 只列出 ${expected.length} 個 ${suffix}`);
    const parts = [1, 2, 3, 4, 5].map((n) => run(REPO, ...kind, '--shard', `${n}/5`, '--list'));
    for (const part of parts) assert.equal(part.status, 0, part.stderr);
    assert.deepEqual(parts.flatMap(listed).sort(), expected, suffix);
  }
});

test('跑測試的 node 被系統砍掉：exit 1', () => {
  const kill = "import { test } from 'node:test';\ntest('kill', () => { process.kill(process.ppid, 'SIGKILL'); });\n";
  assert.equal(run(fakeRepo({ 'e2e/a.e2e.ts': kill }), '--e2e').status, 1);
});

test('--shard 寫錯、份數比檔數多、不認得的參數：exit 1，不是跑 0 個測試', () => {
  const root = fakeRepo({ 'packages/p/tests/a.test.ts': PASS, 'packages/p/tests/b.test.ts': PASS });
  for (const bad of ['', '1', '0/2', '3/2', '1/0', '1/2/3', 'a/b', '-1/2', '1.5/2', '01/2', '1/100']) {
    const result = run(root, `--shard=${bad}`);
    assert.equal(result.status, 1, bad);
    assert.match(result.stderr, /--shard 要寫成/, bad);
  }
  const empty = run(root, '--shard', '3/3');
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /第 3\/3 份沒有測試檔/);
  for (const args of [['--shard'], ['--shards', '1/2'], ['--e2']]) {
    const result = run(root, ...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /參數不對/, args.join(' '));
  }
});

test('寫了測試檔就只跑那幾個；有一個找不到就 exit 1', () => {
  const root = fakeRepo({ 'packages/p/tests/a.test.ts': PASS, 'packages/p/tests/b.test.ts': FAIL });
  const one = run(root, 'packages/p/tests/a.test.ts');
  assert.equal(one.status, 0);
  assert.deepEqual(listed(one), ['packages/p/tests/a.test.ts']);
  const missing = run(root, 'packages/p/tests/a.test.ts', 'packages/p/tests/nope.test.ts');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /有的測試檔找不到/);
});
