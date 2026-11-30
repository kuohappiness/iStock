// tools/run-tests.mjs（pnpm test）：找不到測試就失敗，子資料夾與 modules/*/tests/ 的測試也會跑（獨立查核 C1）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const TOOL = join(dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'run-tests.mjs');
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
const run = (root) => spawnSync(process.execPath, [TOOL, '--root', root], { encoding: 'utf8', timeout: 60_000 });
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
