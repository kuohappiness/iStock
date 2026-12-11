// tools/update-server.mjs：伺服器那台的一鍵更新（D-008 第 6 點）。
// git 照真的跑（暫存資料夾裡一個當 origin 的 repo 和一份 clone）；pnpm 與重開服務換成記下指令的假的。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inTradingHours, plan, update } from '../tools/update-server.mjs';

const temps = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }).trim();

const stateFile = (clone) => join(clone, '.git', 'istock-update.json');
const applied = (clone) => (existsSync(stateFile(clone)) ? JSON.parse(readFileSync(stateFile(clone), 'utf8')).applied : undefined);

/** origin（一般的 repo，在 main 上提交）與一份 clone（伺服器那台）。recorded：clone 已經用一鍵更新更新到現在這一版（預設）。 */
function repos({ recorded = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'istock-update-'));
  temps.push(dir);
  const origin = join(dir, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  write(origin, 'README.md', 'v1\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'v1');
  const clone = join(dir, 'clone');
  git(dir, 'clone', '-q', origin, clone);
  if (recorded) writeFileSync(stateFile(clone), JSON.stringify({ applied: git(clone, 'rev-parse', 'HEAD') }));
  return { origin, clone };
}

function write(repo, file, text) {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
}

function release(origin, files) {
  for (const [file, text] of Object.entries(files)) write(origin, file, text);
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'release');
  return git(origin, 'rev-parse', 'HEAD');
}

/** 假的 run：記下每個指令，回傳 code（給函式時照指令決定）。 */
function recorder(code = 0) {
  const calls = [];
  return { calls, run: (cmd, args) => { const line = [cmd, ...args].join(' '); calls.push(line); return typeof code === 'function' ? code(line) : code; } };
}
/** 用自己的帳號重開失敗（沒有權限），系統管理員身分的成功。 */
const noRight = (line) => (line.startsWith('powershell.exe') && !line.includes('-Verb RunAs') ? 2 : 0);

const AFTER_CLOSE = new Date('2026-12-08T10:00:00Z'); // 台北 18:00，週二
const MIDDAY = new Date('2026-12-08T02:00:00Z'); // 台北 10:00，週二
const quiet = () => {};

test('plan：照改到的檔決定步驟', () => {
  assert.deepEqual(plan(['docs/roadmap.md', 'tools/leak-scan.mjs']), { install: false, buildWeb: false, restart: false });
  assert.deepEqual(plan(['apps/web/src/app.ts']), { install: false, buildWeb: true, restart: false });
  assert.deepEqual(plan(['modules/kline-chart/src/index.ts']), { install: false, buildWeb: true, restart: false });
  assert.deepEqual(plan(['assets/icons/icon-192.png']), { install: false, buildWeb: true, restart: false });
  assert.deepEqual(plan(['apps/server/src/main.ts']), { install: false, buildWeb: false, restart: true });
  assert.deepEqual(plan(['adapters/sinopac/src/index.ts']), { install: false, buildWeb: false, restart: true });
  assert.deepEqual(plan(['packages/model/src/index.ts']), { install: false, buildWeb: true, restart: true });
  assert.deepEqual(plan(['pnpm-lock.yaml']), { install: true, buildWeb: true, restart: true });
  assert.deepEqual(plan(['apps/web/package.json']), { install: true, buildWeb: true, restart: true });
  assert.deepEqual(plan([]), { install: false, buildWeb: false, restart: false });
});

test('inTradingHours：台北時間週一到週五 08:30～13:45', () => {
  assert.equal(inTradingHours(new Date('2026-12-08T00:29:00Z')), false); // 週二 08:29
  assert.equal(inTradingHours(new Date('2026-12-08T00:30:00Z')), true); // 週二 08:30
  assert.equal(inTradingHours(MIDDAY), true);
  assert.equal(inTradingHours(new Date('2026-12-08T05:44:00Z')), true); // 週二 13:44
  assert.equal(inTradingHours(new Date('2026-12-08T05:45:00Z')), false); // 週二 13:45
  assert.equal(inTradingHours(AFTER_CLOSE), false);
  assert.equal(inTradingHours(new Date('2026-12-06T02:00:00Z')), false); // 週日 10:00
  assert.equal(inTradingHours(new Date('2026-12-07T16:30:00Z')), false); // 週二 00:30（UTC 還是週一）
});

test('已經是最新：什麼都不跑', async () => {
  const { clone } = repos();
  const fake = recorder();
  const result = await update({ cwd: clone, now: AFTER_CLOSE, run: fake.run, log: quiet });
  assert.equal(result.status, 'latest');
  assert.deepEqual(fake.calls, []);
});

test('收盤後：拉新版、裝套件、打包、在 Windows 上重開服務', async () => {
  const { origin, clone } = repos();
  const head = release(origin, { 'pnpm-lock.yaml': 'lock\n', 'apps/server/src/main.ts': 'x\n' });
  const fake = recorder();
  const result = await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', run: fake.run, ask: () => assert.fail('收盤後不用問'), log: quiet });
  assert.equal(result.status, 'updated');
  assert.equal(git(clone, 'rev-parse', 'HEAD'), head);
  assert.equal(fake.calls.length, 3);
  assert.equal(fake.calls[0], 'pnpm install --frozen-lockfile');
  assert.equal(fake.calls[1], 'pnpm build:web');
  assert.match(fake.calls[2], /^powershell\.exe .*Restart-Service -Name istock/);
  assert.doesNotMatch(fake.calls[2], /RunAs/, '先用自己的帳號重開，不跳確認視窗');
  assert.equal(applied(clone), head, '做完記下這一版');
  assert.equal((await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', run: fake.run, log: quiet })).status, 'latest');
  assert.equal(fake.calls.length, 3, '再跑一次什麼都不做');
});

test('中間手動 git pull 過：照上次記下的那一版補做（不會因為已經拉了就漏掉打包）', async () => {
  const { origin, clone } = repos();
  const head = release(origin, { 'apps/web/src/app.ts': 'x\n' });
  git(clone, 'pull', '-q', '--ff-only');
  const fake = recorder();
  const result = await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', run: fake.run, log: quiet });
  assert.equal(result.status, 'updated');
  assert.deepEqual(fake.calls, ['pnpm build:web']);
  assert.equal(applied(clone), head);
});

test('沒有紀錄（第一次用）：三步都做，做完記下', async () => {
  const { origin, clone } = repos({ recorded: false });
  const head = release(origin, { 'docs/a.md': 'x\n' });
  git(clone, 'pull', '-q', '--ff-only');
  const fake = recorder();
  const result = await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', run: fake.run, log: quiet });
  assert.equal(result.status, 'updated');
  assert.equal(fake.calls.length, 3);
  assert.equal(applied(clone), head);
});

test('紀錄壞了或不在新版的歷史裡：當成沒有紀錄，三步都做', async () => {
  for (const content of ['not json', JSON.stringify({ applied: 'f'.repeat(40) })]) {
    const { clone } = repos();
    writeFileSync(stateFile(clone), content);
    const fake = recorder();
    assert.equal((await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', run: fake.run, log: quiet })).status, 'updated');
    assert.equal(fake.calls.length, 3);
  }
});

test('做到一半失敗：不記下，下次再補做', async () => {
  const { origin, clone } = repos();
  release(origin, { 'apps/web/src/app.ts': 'x\n' });
  const before = applied(clone);
  assert.equal((await update({ cwd: clone, now: AFTER_CLOSE, run: recorder(1).run, log: quiet })).status, 'failed');
  assert.equal(applied(clone), before);
  const fake = recorder();
  assert.equal((await update({ cwd: clone, now: AFTER_CLOSE, run: fake.run, log: quiet })).status, 'updated');
  assert.deepEqual(fake.calls, ['pnpm build:web']);
});

test('只改網頁 App：打包，不重開服務', async () => {
  const { origin, clone } = repos();
  release(origin, { 'apps/web/src/app.ts': 'x\n' });
  const fake = recorder();
  const result = await update({ cwd: clone, now: MIDDAY, platform: 'win32', run: fake.run, ask: () => assert.fail('不重開就不用問'), log: quiet });
  assert.equal(result.status, 'updated');
  assert.deepEqual(fake.calls, ['pnpm build:web']);
});

test('盤中要重開、使用者說不要：整個不更新（不拉、不跑）', async () => {
  const { origin, clone } = repos();
  release(origin, { 'apps/server/src/main.ts': 'x\n' });
  const before = git(clone, 'rev-parse', 'HEAD');
  const fake = recorder();
  const asked = [];
  const result = await update({ cwd: clone, now: MIDDAY, platform: 'win32', run: fake.run, ask: async (q) => { asked.push(q); return false; }, log: quiet });
  assert.equal(result.status, 'postponed');
  assert.equal(asked.length, 1);
  assert.equal(git(clone, 'rev-parse', 'HEAD'), before);
  assert.deepEqual(fake.calls, []);
});

test('盤中加 --yes：不問，照樣重開', async () => {
  const { origin, clone } = repos();
  release(origin, { 'apps/server/src/main.ts': 'x\n' });
  const fake = recorder();
  const result = await update({ cwd: clone, now: MIDDAY, platform: 'win32', yes: true, run: fake.run, ask: () => assert.fail('--yes 不問'), log: quiet });
  assert.equal(result.status, 'updated');
  assert.equal(fake.calls.length, 1);
});

test('自己的帳號沒有重開的權限：改用系統管理員身分（跳確認視窗）', async () => {
  const { origin, clone } = repos();
  const head = release(origin, { 'apps/server/src/main.ts': 'x\n' });
  const fake = recorder(noRight);
  const lines = [];
  const result = await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', run: fake.run, log: (l) => lines.push(l) });
  assert.equal(result.status, 'updated');
  assert.equal(fake.calls.length, 2);
  assert.doesNotMatch(fake.calls[0], /RunAs/);
  assert.match(fake.calls[1], /^powershell\.exe .*-Verb RunAs .*Restart-Service -Name istock/);
  assert.ok(lines.some((l) => l.includes('確認視窗按「是」')));
  assert.equal(applied(clone), head);
});

test('沒有人在電腦前（遠端操作）：不跳確認視窗；沒有權限就回報失敗、說怎麼給權限', async () => {
  const { origin, clone } = repos();
  const before = applied(clone);
  release(origin, { 'apps/server/src/main.ts': 'x\n' });
  const fake = recorder(noRight);
  const lines = [];
  const result = await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', interactive: false, run: fake.run, log: (l) => lines.push(l) });
  assert.equal(result.status, 'failed');
  assert.equal(fake.calls.length, 1);
  assert.doesNotMatch(fake.calls[0], /RunAs/);
  assert.ok(lines.some((l) => l.includes('dev-service.ps1 -Name istock -Update')));
  assert.equal(applied(clone), before, '沒重開就不記新的一版，下次再補');
});

test('沒有人在電腦前、有權限：直接重開，不問', async () => {
  const { origin, clone } = repos();
  release(origin, { 'apps/server/src/main.ts': 'x\n' });
  const fake = recorder();
  const result = await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', interactive: false, run: fake.run, ask: () => assert.fail('收盤後不用問'), log: quiet });
  assert.equal(result.status, 'updated');
  assert.equal(fake.calls.length, 1);
});

test('沒有人在電腦前、盤中要重開：沒加 --yes 就不問、不更新；加了照樣重開', async () => {
  const { origin, clone } = repos();
  release(origin, { 'apps/server/src/main.ts': 'x\n' });
  const before = git(clone, 'rev-parse', 'HEAD');
  const fake = recorder();
  const lines = [];
  const result = await update({ cwd: clone, now: MIDDAY, platform: 'win32', interactive: false, run: fake.run, ask: () => assert.fail('沒有人可以問'), log: (l) => lines.push(l) });
  assert.equal(result.status, 'postponed');
  assert.equal(git(clone, 'rev-parse', 'HEAD'), before);
  assert.deepEqual(fake.calls, []);
  assert.ok(lines.some((l) => l.includes('--yes')));
  const again = await update({ cwd: clone, now: MIDDAY, platform: 'win32', interactive: false, yes: true, run: fake.run, ask: () => assert.fail('--yes 不問'), log: quiet });
  assert.equal(again.status, 'updated');
  assert.equal(fake.calls.length, 1);
});

test('重開失敗（確認視窗按否、服務起不來）：回報失敗', async () => {
  const { origin, clone } = repos();
  release(origin, { 'adapters/sim/src/index.ts': 'x\n' });
  const fake = recorder(1);
  const result = await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', run: fake.run, log: quiet });
  assert.equal(result.status, 'failed');
});

test('不是 Windows：不重開，請使用者自己重開', async () => {
  const { origin, clone } = repos();
  release(origin, { 'apps/server/src/main.ts': 'x\n' });
  const fake = recorder();
  const lines = [];
  const result = await update({ cwd: clone, now: AFTER_CLOSE, platform: 'linux', run: fake.run, log: (l) => lines.push(l) });
  assert.equal(result.status, 'updated');
  assert.deepEqual(fake.calls, []);
  assert.ok(lines.some((l) => l.includes('Restart-Service istock')));
});

test('有沒提交的修改、不在 main、本機多了 commit、服務名稱不對：拒絕，什麼都不動', async () => {
  const cases = [
    (clone) => write(clone, 'README.md', 'local edit\n'),
    (clone) => git(clone, 'switch', '-q', '-c', 'other'),
    (clone) => { write(clone, 'local.txt', 'x\n'); git(clone, 'add', '.'); git(clone, 'commit', '-q', '-m', 'local'); },
  ];
  for (const prepare of cases) {
    const { origin, clone } = repos();
    release(origin, { 'apps/server/src/main.ts': 'x\n' });
    prepare(clone);
    const before = git(clone, 'rev-parse', 'HEAD');
    const fake = recorder();
    const result = await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', run: fake.run, log: quiet });
    assert.equal(result.status, 'refused');
    assert.equal(git(clone, 'rev-parse', 'HEAD'), before);
    assert.deepEqual(fake.calls, []);
  }
  const { clone } = repos();
  assert.equal((await update({ cwd: clone, service: 'istock; Stop-Computer', log: quiet })).status, 'refused');
});

test('沒追蹤的檔不算改動（例如錄行情的資料夾）', async () => {
  const { origin, clone } = repos();
  release(origin, { 'docs/a.md': 'x\n' });
  write(clone, '.local/recordings/a.bin', 'x');
  const result = await update({ cwd: clone, now: AFTER_CLOSE, run: recorder().run, log: quiet });
  assert.equal(result.status, 'updated');
});

test('--dry-run：只印步驟，不拉', async () => {
  const { origin, clone } = repos();
  release(origin, { 'apps/web/src/app.ts': 'x\n' });
  const before = git(clone, 'rev-parse', 'HEAD');
  const fake = recorder();
  const result = await update({ cwd: clone, dryRun: true, run: fake.run, log: quiet });
  assert.equal(result.status, 'dry-run');
  assert.deepEqual(result.steps, { install: false, buildWeb: true, restart: false });
  assert.equal(git(clone, 'rev-parse', 'HEAD'), before);
  assert.deepEqual(fake.calls, []);
});

test('要重開、但服務的 Node 不對：不重開（舊版照跑）、說怎麼修、不記這一版，修好再跑會補重開（S8）', async () => {
  const { origin, clone } = repos();
  release(origin, { 'apps/server/src/main.ts': 'x\n' });
  const fake = recorder();
  const xml = '<service><executable>C:\\Program Files\\nodejs\\node.exe</executable></service>';
  let nodeCode = 3;
  const capture = (cmd, args) => {
    if (cmd === 'powershell.exe') return { code: 0, stdout: 'Running|Manual\r\n', stderr: '' };
    assert.equal(cmd, 'C:\\Program Files\\nodejs\\node.exe');
    assert.ok(args[0].endsWith(join('apps', 'server', 'src', 'node-version.ts')));
    return nodeCode === 0 ? { code: 0, stdout: '', stderr: '' } : { code: 3, stdout: '', stderr: 'iStock 的伺服器要 Node >=26.13.1 <27，現在是 24.13.0：沒有啟動。…\n' };
  };
  const lines = [];
  const result = await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', run: fake.run, capture, read: () => xml, log: (l) => lines.push(l) });
  assert.equal(result.status, 'failed');
  assert.ok(!fake.calls.some((c) => c.includes('Restart-Service')), '不重開');
  assert.ok(lines.some((l) => l.includes('現在是 24.13.0') && l.includes('舊版的伺服器還在跑')));
  assert.ok(lines.some((l) => l.includes('dev-service.ps1 -Name istock -Update')));
  // 沒有人在電腦前（從別的裝置遠端更新）也一樣先查。
  const remote = await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', interactive: false, run: fake.run, capture, read: () => xml, log: quiet });
  assert.equal(remote.status, 'failed');
  assert.ok(!fake.calls.some((c) => c.includes('Restart-Service')), '遠端也不重開');
  nodeCode = 0;
  const again = await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', run: fake.run, capture, read: () => xml, log: quiet });
  assert.equal(again.status, 'updated');
  assert.ok(fake.calls.some((c) => c.includes('Restart-Service')), '修好之後補重開');
});

test('沒有這個服務：不讀服務設定、不執行裡面寫的程式（F5）', async () => {
  const { origin, clone } = repos();
  release(origin, { 'apps/server/src/main.ts': 'x\n' });
  const fake = recorder();
  const capture = (cmd) => {
    assert.equal(cmd, 'powershell.exe', '只查服務，不執行設定檔裡的程式');
    return { code: 0, stdout: 'missing\r\n', stderr: '' };
  };
  // 讀到的錯會被 readServiceXml 吞掉，所以不用 assert.fail：給一份別人放的設定，數有沒有被讀（第 2 輪查核發現 1）。
  let reads = 0;
  const read = () => { reads++; return '<service><executable>C:\\planted\\node.exe</executable></service>'; };
  await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', run: fake.run, capture, read, log: quiet });
  assert.equal(reads, 0, '沒有服務就不讀設定');
  assert.ok(fake.calls.some((c) => c.includes('Restart-Service')), '照原本的路走（重開會失敗、說怎麼辦）');
});

test('installer/istock-update.cmd：接上固定版本的 Node 與 pnpm，跑到 pnpm istock-update', { skip: process.platform !== 'win32' && '只在 Windows 跑' }, () => {
  // 在暫存資料夾自己建一份在 main 上的 repo 與 clone 來跑，PR 的檢查也走到 main 才有的路徑。
  // 原本直接在 CI 取出的 repo 跑：PR 取出的不在 main，工具停在「只在 main 上做」，真的路徑只在合併到 main 之後才跑到
  // （骨架回顧的建議 4：#108 之後 main 是紅的，PR 都綠，到 #114 才發現）。
  const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
  const { origin, clone } = repos({ recorded: false });
  for (const file of ['.gitattributes', 'package.json', 'pnpm-workspace.yaml', 'installer/istock-update.cmd', 'tools/toolchain.json', 'tools/toolchain.mjs', 'tools/update-server.mjs', 'tools/windows-service.mjs']) {
    write(origin, file, readFileSync(join(repo, file), 'utf8'));
  }
  // 拿掉 devDependencies：沒有 node_modules 時 pnpm 會先自己裝套件（伺服器那台本來就裝好了）；這裡只驗 PATH 與指令接得上。
  const pkg = JSON.parse(readFileSync(join(origin, 'package.json'), 'utf8'));
  delete pkg.devDependencies;
  write(origin, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'v2');
  git(clone, 'pull', '-q', '--ff-only');
  // pause 讀到空的輸入就結束。--dry-run 不拉、不跑。
  const run = () => spawnSync('cmd.exe', ['/d', '/c', join(clone, 'installer', 'istock-update.cmd'), '--dry-run'], { cwd: clone, encoding: 'utf8', input: '\r\n', timeout: 120_000 });
  const first = run();
  assert.match(first.stdout, /第一次用一鍵更新/, `${first.stdout}\n${first.stderr}`);
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
  writeFileSync(stateFile(clone), JSON.stringify({ applied: git(clone, 'rev-parse', 'HEAD') }));
  const again = run();
  assert.match(again.stdout, /已經是最新版/, `${again.stdout}\n${again.stderr}`);
});
