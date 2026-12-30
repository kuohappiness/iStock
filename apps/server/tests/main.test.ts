// 伺服器的進入點（docs/tasks/skeleton.md 第 3 段）：用模擬行情跑幾秒、正常關機；資料夾改到 git 的工作樹裡就拒絕啟動，訊息不帶路徑。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const REPO = join(dirname(MAIN), '..', '..', '..');

test('跑幾秒之後正常關機：log 一行一筆、兩個資料庫都建好了', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'istock-main-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const dir = join(base, 'server');
  const result = spawnSync(process.execPath, [MAIN, '--data-dir', dir, '--port', '0', '--clock', 'fast', '--speed', '60', '--run-for', '2'], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(join(dir, 'market.sqlite')) && existsSync(join(dir, 'userdata.sqlite')));
  const logs = readdirSync(join(dir, 'logs'));
  // 一天一個檔：剛好跑過台北的午夜會有兩個。
  assert.ok(logs.length === 1 || logs.length === 2, String(logs.length));
  const events = logs.flatMap((name) => readFileSync(join(dir, 'logs', name), 'utf8').trim().split('\n')).map((line) => (JSON.parse(line) as { event: string }).event);
  for (const event of ['core.start', 'server.ready', 'server.stopping', 'core.stopped', 'server.stopped']) assert.ok(events.includes(event), event);
  assert.ok(!existsSync(join(dir, 'admin', 'admin.key')), '關機時刪掉管理通道的通行碼');
  assert.ok(!result.stdout.includes(base), '畫面上不印資料夾的路徑');
});

test('資料夾在這個 repo 的工作樹裡（.local/ 以外）：拒絕啟動，訊息不帶路徑', () => {
  const inside = join(REPO, 'apps', 'server', 'not-a-data-dir');
  const result = spawnSync(process.execPath, [MAIN, '--data-dir', inside, '--run-for', '1'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /資料夾不能用：資料夾在 git 的工作樹裡/);
  assert.ok(!result.stderr.includes(REPO));
  assert.equal(existsSync(inside), false, '沒有建資料夾');
});

test('骨架回顧 S3：接真的來源時不收 --tailscale（換掉查 Funnel 的指令會讓檢查失效）；--serve-status-dir 要完整的路徑', () => {
  const tailscale = spawnSync(process.execPath, [MAIN, '--source', 'sinopac', '--tailscale', 'node'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(tailscale.status, 2);
  assert.match(tailscale.stderr, /接永豐時不能給模擬行情的參數：--tailscale/);
  const relative = spawnSync(process.execPath, [MAIN, '--serve-status-dir', 'status'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(relative.status, 2);
  assert.match(relative.stderr, /--serve-status-dir 要寫完整的路徑/);
});

test('參數不對時印用法', () => {
  for (const args of [['--clock', 'live'], ['--port', '70000'], ['--port', 'abc'], ['--vault', 'disk'], ['--unknown'], ['--operator-sid', 'Users'], ['--operator-sid', 'S-1-5-32-545'], ['--source', 'other'], ['--source', 'sinopac', '--clock', 'fast'], ['--source', 'sinopac', '--vault', 'memory'], ['--record', 'day1'], ['--measure']]) {
    const result = spawnSync(process.execPath, [MAIN, ...args], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /用法/);
  }
});
