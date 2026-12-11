// 進入點先查 Node 的版本、載入失敗不印本機路徑（骨架回顧改善 6，S7、S8；main.ts、node-version.ts、safe-error.ts）。
// 進入點的接法用「複製到暫存資料夾、旁邊放假的 package.json 與 run.ts」來測：版本的範圍與載入失敗都能自己做出來，不用換 Node。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineRange, nodeVersionProblem, WRONG_NODE_EXIT } from '../src/node-version.ts';
import { loadFailureDetail } from '../src/safe-error.ts';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const REPO = fileURLToPath(new URL('../../../', import.meta.url));

test('版本在範圍裡才算對：>=26.13.1 <27', () => {
  const range = '>=26.13.1 <27';
  for (const ok of ['26.13.1', '26.13.2', '26.20.0', 'v26.99.99']) assert.equal(nodeVersionProblem(ok, range), undefined, ok);
  assert.equal(nodeVersionProblem('24.13.0', range), 'iStock 的伺服器要 Node >=26.13.1 <27，現在是 24.13.0');
  assert.equal(nodeVersionProblem('26.13.0', range), 'iStock 的伺服器要 Node >=26.13.1 <27，現在是 26.13.0');
  assert.equal(nodeVersionProblem('27.0.0', range), 'iStock 的伺服器要 Node >=26.13.1 <27，現在是 27.0.0');
  assert.equal(nodeVersionProblem('22.23.5', range), 'iStock 的伺服器要 Node >=26.13.1 <27，現在是 22.23.5');
});

test('其他比較符號：>、<=、=、不寫符號', () => {
  assert.equal(nodeVersionProblem('26.0.0', '>26.0.0'), 'iStock 的伺服器要 Node >26.0.0，現在是 26.0.0');
  assert.equal(nodeVersionProblem('26.0.1', '>26.0.0'), undefined);
  assert.equal(nodeVersionProblem('26.0.0', '<=26.0.0'), undefined);
  assert.equal(nodeVersionProblem('26.0.1', '<=26.0.0'), 'iStock 的伺服器要 Node <=26.0.0，現在是 26.0.1');
  assert.equal(nodeVersionProblem('26.13.1', '26.13.1'), undefined);
  assert.equal(nodeVersionProblem('26.13.2', '=26.13.1'), 'iStock 的伺服器要 Node =26.13.1，現在是 26.13.2');
});

test('看不懂的範圍或版本算不對（往不啟動的方向）', () => {
  for (const range of [undefined, '', '^26.13.1', '26.x', '>=26.13.1 || 28', '>=26.13.1 <27 <28 <29 <30']) {
    assert.match(nodeVersionProblem('26.13.1', range) ?? '', /^package\.json 的 engines\.node 看不懂/, String(range));
  }
  assert.match(nodeVersionProblem('26.13.1-pre', '>=26.13.1 <27') ?? '', /^看不懂這個 Node 的版本/);
});

test('repo 的 engines.node 下限就是 tools/toolchain.json 固定的那一版（升版時兩邊一起改，服務才會被提醒換 Node）', () => {
  const toolchain = JSON.parse(readFileSync(join(REPO, 'tools', 'toolchain.json'), 'utf8')) as { node: { version: string } };
  const major = Number(toolchain.node.version.split('.')[0]);
  assert.equal(engineRange(), `>=${toolchain.node.version} <${major + 1}`);
  assert.equal(engineRange(), '>=26.13.1 <27');
  assert.equal(nodeVersionProblem(toolchain.node.version, engineRange()), undefined);
});

test('載入失敗的訊息：只有錯誤代碼與套件名稱，名稱是路徑就不印', () => {
  const missing = Object.assign(new Error("Cannot find package '@istock/model' imported from /home/someone/x/main.ts"), { code: 'ERR_MODULE_NOT_FOUND' });
  assert.equal(loadFailureDetail(missing), '錯誤代碼 ERR_MODULE_NOT_FOUND（找不到套件 @istock/model：在 repo 的資料夾跑 pnpm install --frozen-lockfile）');
  const file = Object.assign(new Error("Cannot find module '/home/someone/x/run.ts' imported from /home/someone/x/main.ts"), { code: 'ERR_MODULE_NOT_FOUND' });
  assert.equal(loadFailureDetail(file), '錯誤代碼 ERR_MODULE_NOT_FOUND（找不到要載入的程式：在 repo 的資料夾跑 pnpm install --frozen-lockfile）');
  assert.equal(loadFailureDetail(new SyntaxError('Unexpected token in /home/someone/x/run.ts')), 'SyntaxError（訊息可能帶本機路徑，不印）');
});

/** 暫存資料夾裡的假 repo：package.json 的 engines 與 run.ts 自己給，main.ts 等三支照抄。 */
function fakeRepo(t: { after: (fn: () => void) => void }, engines: string, run: string): { dir: string; main: string } {
  const dir = mkdtempSync(join(tmpdir(), 'istock-entry-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, 'apps', 'server', 'src');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fake', private: true, type: 'module', engines: { node: engines } }));
  for (const f of ['main.ts', 'node-version.ts', 'safe-error.ts']) copyFileSync(join(SRC, f), join(src, f));
  writeFileSync(join(src, 'run.ts'), run);
  return { dir, main: join(src, 'main.ts') };
}

const OK_RUN = "export async function run(argv: string[]): Promise<void> { console.log('跑了 ' + argv.join(' ')); }\n";

test('進入點：版本不在範圍就不載入 run.ts、exit 3、說怎麼修，不印路徑', (t) => {
  const { dir, main } = fakeRepo(t, '>=99.0.0 <100', "throw new Error('不該載入');\n");
  const result = spawnSync(process.execPath, [main, '--self-check'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, WRONG_NODE_EXIT, result.stderr);
  assert.equal(result.stdout, '');
  assert.ok(result.stderr.startsWith(`iStock 的伺服器要 Node >=99.0.0 <100，現在是 ${process.versions.node}：沒有啟動。`), result.stderr);
  assert.match(result.stderr, /dev-service\.ps1 -Name istock -Update/);
  assert.ok(!result.stderr.includes(dir), result.stderr);
});

test('進入點：版本對就照參數呼叫 run()', (t) => {
  const { main } = fakeRepo(t, `>=${process.versions.node}`, OK_RUN);
  const result = spawnSync(process.execPath, [main, '--port', '0'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '跑了 --port 0\n');
});

test('進入點：套件沒裝時只印錯誤代碼與套件名稱、exit 1，不印 Node 預設帶的路徑', (t) => {
  const { dir, main } = fakeRepo(t, `>=${process.versions.node}`, "import '@istock/not-installed';\n" + OK_RUN);
  const result = spawnSync(process.execPath, [main, '--self-check'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, '伺服器的程式載入失敗：錯誤代碼 ERR_MODULE_NOT_FOUND（找不到套件 @istock/not-installed：在 repo 的資料夾跑 pnpm install --frozen-lockfile）\n');
  assert.ok(!(result.stdout + result.stderr).includes(dir));
});

test('進入點：自我檢查接到沒預料的錯誤之後，run() 跑完把結束代碼設回 0 也不算通過', (t) => {
  const run = "export async function run(): Promise<void> { setTimeout(() => { throw new Error('壞了'); }, 0); await new Promise((r) => setTimeout(r, 30)); process.exitCode = 0; }\n";
  const { main } = fakeRepo(t, `>=${process.versions.node}`, run);
  const result = spawnSync(process.execPath, [main, '--self-check'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, '自我檢查沒跑完：Error（訊息可能帶本機路徑，不印）\n');
});

test('進入點：自我檢查時沒接住的 Promise 拒絕只印錯誤的種類、exit 1，不印堆疊', (t) => {
  const run = "export async function run(): Promise<void> { Promise.reject(new Error('壞在 ' + import.meta.url)); console.log('自我檢查通過：4 項'); }\n";
  const { dir, main } = fakeRepo(t, `>=${process.versions.node}`, run);
  const result = spawnSync(process.execPath, [main, '--self-check'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, '自我檢查沒跑完：Error（訊息可能帶本機路徑，不印）\n');
  assert.ok(!(result.stdout + result.stderr).includes(dir));
});

test('直接執行 node-version.ts：對的 exit 0、不印；不對的 exit 3、印原因', (t) => {
  const bad = fakeRepo(t, '>=99.0.0', OK_RUN);
  const wrong = spawnSync(process.execPath, [join(bad.dir, 'apps', 'server', 'src', 'node-version.ts')], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(wrong.status, WRONG_NODE_EXIT);
  assert.match(wrong.stderr, /^iStock 的伺服器要 Node >=99\.0\.0，現在是 /);
  const good = fakeRepo(t, `>=${process.versions.node}`, OK_RUN);
  const right = spawnSync(process.execPath, [join(good.dir, 'apps', 'server', 'src', 'node-version.ts')], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(right.status, 0, right.stderr);
  assert.equal(right.stdout + right.stderr, '');
});
