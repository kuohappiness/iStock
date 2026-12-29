// tools/update-server.mjs：伺服器那台的一鍵更新（D-008 第 6 點）。
// git 照真的跑（暫存資料夾裡一個當 origin 的 repo 和一份 clone）；pnpm 與重開服務換成記下指令的假的。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, win32 } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultToolchain, inTradingHours, plan, prependPath, update as realUpdate } from '../tools/update-server.mjs';
import { installedBin } from '../tools/toolchain.mjs';
import { defaultRun, devServiceUpdateCommand } from '../tools/windows-service.mjs';

/** 測試預設不真的裝 Node 與 pnpm（toolchain 換成假的，回兩個假的 bin 資料夾）。 */
const FAKE_BINS = ['/fake/node-bin', '/fake/pnpm-bin'];
const update = (options) => realUpdate({ toolchain: () => FAKE_BINS, ...options });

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
  assert.deepEqual(plan(['docs/roadmap.md', 'tools/leak-scan.mjs']), { toolchain: false, install: false, buildWeb: false, restart: false });
  assert.deepEqual(plan(['apps/web/src/app.ts']), { toolchain: false, install: false, buildWeb: true, restart: false });
  assert.deepEqual(plan(['modules/kline-chart/src/index.ts']), { toolchain: false, install: false, buildWeb: true, restart: false });
  assert.deepEqual(plan(['assets/icons/icon-192.png']), { toolchain: false, install: false, buildWeb: true, restart: false });
  assert.deepEqual(plan(['apps/server/src/main.ts']), { toolchain: false, install: false, buildWeb: false, restart: true });
  assert.deepEqual(plan(['adapters/sinopac/src/index.ts']), { toolchain: false, install: false, buildWeb: false, restart: true });
  assert.deepEqual(plan(['packages/model/src/index.ts']), { toolchain: false, install: false, buildWeb: true, restart: true });
  assert.deepEqual(plan(['pnpm-lock.yaml']), { toolchain: false, install: true, buildWeb: true, restart: true });
  assert.deepEqual(plan(['apps/web/package.json']), { toolchain: false, install: true, buildWeb: true, restart: true });
  assert.deepEqual(plan([]), { toolchain: false, install: false, buildWeb: false, restart: false });
  // 固定的 Node、pnpm 換版：先裝新的，再裝套件、打包、重開（改善 15）。
  assert.deepEqual(plan(['tools/toolchain.json']), { toolchain: true, install: true, buildWeb: true, restart: true });
  assert.deepEqual(plan(['tools/toolchain.mjs']), { toolchain: false, install: false, buildWeb: false, restart: false });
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
  assert.deepEqual(result.steps, { toolchain: false, install: false, buildWeb: true, restart: false });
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
  assert.equal(fake.calls.filter((c) => c.includes('-EncodedCommand')).length, 1, '遠端不跳確認視窗換 Node（只有第一次在電腦前時換過一次）');
  nodeCode = 0;
  const again = await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', run: fake.run, capture, read: () => xml, log: quiet });
  assert.equal(again.status, 'updated');
  assert.ok(fake.calls.some((c) => c.includes('Restart-Service')), '修好之後補重開');
});

test('連接過一直開著的主機：關著當備援的不會被更新開起來，盤中也不問；開著的照樣重開；看不出來的不開、不記這一版', async () => {
  const xml = '<service><executable>C:\\n\\node.exe</executable></service>';
  /** saved 是面板存的設定（undefined 是沒有）；status 是服務每次問到的樣子，最後一個一直用。 */
  const go = async ({ saved, status, now = AFTER_CLOSE, nodeCode = 0, ...options }) => {
    const { origin, clone } = repos();
    const to = release(origin, { 'apps/server/src/main.ts': 'x\n' });
    const appData = join(clone, '..', 'appdata');
    if (saved !== undefined) write(appData, join('iStock', 'host-istock.json'), saved);
    const fake = recorder();
    const said = [].concat(status);
    const lines = [];
    let questions = 0;
    const result = await update({
      cwd: clone, platform: 'win32', now, run: fake.run, read: () => xml, vars: { ...process.env, APPDATA: appData }, log: (line) => lines.push(line), ask: async () => { questions++; return false; },
      capture: (cmd) => (cmd === 'powershell.exe' ? { code: said[0] === 'fails' ? 1 : 0, stdout: said[0] === 'missing' ? 'missing\r\n' : `${said.length > 1 ? said.shift() : said[0]}|Manual\r\n`, stderr: '' } : { code: nodeCode, stdout: '', stderr: '' }), ...options,
    });
    return { status: result.status, restarted: fake.calls.some((line) => line.includes('Restart-Service') || line.includes('Start-Service')), noted: applied(clone) === to, questions, said: lines.join('\n') };
  };
  const PAIRED = JSON.stringify({ host: { address: 'x' } });
  const short = ({ status, restarted, noted, questions }) => [status, restarted, noted, questions];
  const idle = await go({ saved: PAIRED, status: 'Stopped' });
  assert.deepEqual(short(idle), ['updated', false, true, 0]);
  assert.match(idle.said, /關著（當備援），沒有開它；下次開就是新版/);
  assert.deepEqual(short(await go({ saved: PAIRED, status: 'Stopped', now: MIDDAY })), ['updated', false, true, 0], '本來就關著，盤中不用問');
  assert.deepEqual(short(await go({ saved: PAIRED, status: 'Running' })), ['updated', true, true, 0]);
  assert.deepEqual(short(await go({ saved: PAIRED, status: 'Running', now: MIDDAY })), ['postponed', false, false, 1]);
  for (const status of ['fails', 'StopPending']) {
    const unsure = await go({ saved: PAIRED, status });
    assert.deepEqual(short(unsure), ['failed', false, false, 0], status);
    assert.match(unsure.said, /看不出這台電腦的伺服器開著沒/);
  }
  assert.deepEqual(short(await go({ saved: PAIRED, status: ['fails', 'Running'], now: MIDDAY })), ['postponed', false, false, 1], '看不出來的盤中照樣先問');
  // 關著的也先把服務的 Node 換好：主機壞掉、要用它的那一刻才發現開不了就太晚。
  const node = await go({ saved: PAIRED, status: 'Stopped', nodeCode: 3, interactive: false });
  assert.deepEqual(short(node), ['failed', false, false, 0]);
  assert.match(node.said, /本來就關著/);
  // 沒有人在電腦前（遠端更新）一樣不開。
  for (const now of [AFTER_CLOSE, MIDDAY]) assert.deepEqual(short(await go({ saved: PAIRED, status: 'Stopped', interactive: false, now })), ['updated', false, true, 0]);
  // 等確認視窗換 Node 的時候，在面板換回主機了：這台電腦剛停好，不能又開起來。
  for (const [after, expected] of [['Stopped', ['updated', false, true, 0]], ['fails', ['failed', false, false, 0]], ['Running', ['updated', true, true, 0]]]) {
    let swapped = false;
    const answer = (cmd) => (cmd === 'powershell.exe' ? { code: swapped && after === 'fails' ? 1 : 0, stdout: `${swapped ? after : 'Running'}|Manual\r\n`, stderr: '' } : { code: swapped ? 0 : 3, stdout: '', stderr: '' });
    const calls = [];
    const during = await go({ saved: PAIRED, status: 'Running', capture: answer, run: (cmd, args) => { const line = [cmd, ...args].join(' '); if (line.includes('-EncodedCommand')) swapped = true; calls.push(line); return 0; } });
    assert.ok(swapped);
    assert.deepEqual([during.status, calls.some((line) => line.includes('Restart-Service')), during.noted, during.questions], expected, after);
  }
  // 沒連接過的和以前一樣；設定讀不懂的當成連接過。
  assert.deepEqual(short(await go({ saved: JSON.stringify({ was: 'a'.repeat(64) }), status: 'Stopped' })), ['updated', false, true, 0], '中斷了的：那台主機照樣開著');
  for (const saved of [undefined, '{}', '{"host":null}']) assert.deepEqual(short(await go({ saved, status: 'Stopped' })), ['updated', true, true, 0], String(saved));
  assert.deepEqual(short(await go({ saved: '{"host":', status: 'Stopped' })), ['updated', false, true, 0]);
  assert.deepEqual(short(await go({ saved: PAIRED, status: 'Stopped', service: 'istock-dev' })), ['updated', true, true, 0], '連接過的是另一個服務');
  // 沒有這個服務、不是 Windows：和以前一樣。
  assert.deepEqual(short(await go({ saved: PAIRED, status: 'missing' })), ['updated', true, true, 0]);
  const other = await go({ saved: PAIRED, status: 'Stopped', platform: 'linux' });
  assert.match(other.said, /請自己重開伺服器/);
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

test('改善 15：Node 換版（toolchain.json 改了）：拉完先照新的 toolchain.json 裝好，裝套件、打包都用新的 Node 與 pnpm，一次就好', async () => {
  const { origin, clone } = repos();
  const head = release(origin, { 'tools/toolchain.json': '{"node":{"version":"新版"}}\n', 'package.json': '{"engines":{"node":">=新版"}}\n' });
  const calls = [];
  let seen;
  const toolchain = (cwd) => {
    // 拉完之後才裝：讀得到的是新版的 toolchain.json。
    seen = readFileSync(join(cwd, 'tools', 'toolchain.json'), 'utf8');
    calls.push('toolchain');
    return ['/new/node-bin', '/new/pnpm-bin'];
  };
  const run = (cmd, args, cwd, vars) => { calls.push({ line: [cmd, ...args].join(' '), path: vars?.PATH }); return 0; };
  const result = await realUpdate({ cwd: clone, now: AFTER_CLOSE, platform: 'linux', run, toolchain, vars: { PATH: '/old/node-bin', HOME: '/h' }, log: quiet });
  assert.equal(result.status, 'updated');
  assert.equal(applied(clone), head);
  assert.match(seen, /新版/);
  assert.equal(calls[0], 'toolchain', '先裝 Node 與 pnpm，再裝套件');
  const want = ['/new/node-bin', '/new/pnpm-bin', '/old/node-bin'].join(delimiter);
  assert.deepEqual(calls.slice(1), [
    { line: 'pnpm install --frozen-lockfile', path: want },
    { line: 'pnpm build:web', path: want },
  ]);
});

test('改善 15：沒換版時不動 PATH；裝 Node 與 pnpm 失敗：不裝套件、不記這一版、說再點一次', async () => {
  const { origin, clone } = repos();
  release(origin, { 'pnpm-lock.yaml': 'lock\n' });
  const paths = [];
  let installs = 0;
  const run = (cmd, args, cwd, vars) => { paths.push(vars?.PATH); return 0; };
  assert.equal((await realUpdate({ cwd: clone, now: AFTER_CLOSE, platform: 'linux', run, toolchain: () => { installs++; return FAKE_BINS; }, vars: { PATH: '/old' }, log: quiet })).status, 'updated');
  assert.equal(installs, 0, 'toolchain.json 沒改就不裝');
  assert.deepEqual(paths, ['/old', '/old']);
  release(origin, { 'tools/toolchain.json': '{}\n' });
  const fake = recorder();
  const lines = [];
  const result = await realUpdate({ cwd: clone, now: AFTER_CLOSE, platform: 'linux', run: fake.run, toolchain: () => undefined, log: (l) => lines.push(l) });
  assert.equal(result.status, 'failed');
  assert.deepEqual(fake.calls, [], '沒裝好就不裝套件');
  assert.notEqual(applied(clone), git(clone, 'rev-parse', 'HEAD'), '不記這一版');
  assert.ok(lines.some((l) => l.includes('再點一次一鍵更新')));
});

test('改善 15：第一次用（沒有紀錄）也先照 toolchain.json 裝好', async () => {
  const { clone } = repos({ recorded: false });
  let installs = 0;
  const fake = recorder();
  await realUpdate({ cwd: clone, now: AFTER_CLOSE, platform: 'linux', run: fake.run, toolchain: () => { installs++; return FAKE_BINS; }, log: quiet });
  assert.equal(installs, 1);
});

test('prependPath：Windows 的 Path 沿用原本的名稱，不多一個 PATH', () => {
  const win = prependPath({ Path: 'C:\\old', Other: '1' }, ['C:\\a', 'C:\\b']);
  assert.deepEqual(Object.keys(win).sort(), ['Other', 'Path']);
  assert.equal(win.Path, ['C:\\a', 'C:\\b', 'C:\\old'].join(delimiter));
  assert.equal(prependPath({}, ['/a']).PATH, '/a');
});

test('defaultRun 把給的環境變數交給子程序；defaultToolchain 跑新版的 tools/toolchain.mjs、拿它印的兩個 bin 資料夾', (t) => {
  assert.equal(defaultRun(process.execPath, ['-e', "process.exit(process.env.ISTOCK_RUN_TEST === 'x' ? 0 : 1)"], process.cwd(), { ...process.env, ISTOCK_RUN_TEST: 'x' }), 0);
  const dir = mkdtempSync(join(tmpdir(), 'istock-toolchain-'));
  temps.push(dir);
  write(dir, 'tools/toolchain.mjs', "if (process.argv.slice(2).join(' ') !== 'install node pnpm') process.exit(9);\nconsole.log('/n');\nconsole.log('/p');\n");
  assert.deepEqual(defaultToolchain(dir), ['/n', '/p']);
  write(dir, 'tools/toolchain.mjs', "console.log('/n');\nconsole.log('/p');\nprocess.exit(1);\n");
  assert.equal(defaultToolchain(dir), undefined);
});

test('改善 15：服務的 Node 不對、有人在電腦前：用系統管理員身分跑 dev-service.ps1 -Update 換成新的，查過對了就重開，一次就好', async () => {
  const { origin, clone } = repos();
  const head = release(origin, { 'apps/server/src/main.ts': 'x\n' });
  const xml = '<service><executable>C:\\Program Files\\nodejs\\node.exe</executable></service>';
  let updated = false;
  const fake = recorder((line) => {
    if (line.includes('-EncodedCommand')) { updated = true; return 0; }
    return 0;
  });
  const capture = (cmd) => {
    if (cmd === 'powershell.exe') return { code: 0, stdout: 'Running|Manual\r\n', stderr: '' };
    return updated ? { code: 0, stdout: '', stderr: '' } : { code: 3, stdout: '', stderr: 'iStock 的伺服器要 Node >=26.13.1 <27，現在是 24.13.0：沒有啟動。\n' };
  };
  const lines = [];
  const result = await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', run: fake.run, capture, read: () => xml, log: (l) => lines.push(l) });
  assert.equal(result.status, 'updated', lines.join('\n'));
  assert.equal(applied(clone), head);
  const elevate = fake.calls.findIndex((c) => c.includes('-EncodedCommand'));
  const restart = fake.calls.findIndex((c) => c.includes('Restart-Service'));
  assert.ok(elevate >= 0 && restart > elevate, '先換 Node 再重開');
  assert.match(fake.calls[elevate], /-Verb RunAs -Wait -PassThru/);
  assert.match(fake.calls[elevate], /'-ExecutionPolicy','Bypass'/);
  assert.match(fake.calls[elevate], /\$ErrorActionPreference = 'Stop'/);
  assert.match(fake.calls[elevate], /if \(\$p\.ExitCode -ne 0\) \{ exit 1 \}/);
  const encoded = /'-EncodedCommand','([A-Za-z0-9+/=]+)'/.exec(fake.calls[elevate])[1];
  const inner = Buffer.from(encoded, 'base64').toString('utf16le');
  assert.ok(inner.includes(`& '${win32.join(clone, 'installer', 'dev-service.ps1')}' -Name istock -Update`), inner);
  assert.ok(lines.some((l) => l.includes('確認視窗按「是」')));
});

test('改善 15：換 Node 的確認視窗按「否」，或換過還是不對：不重開、不記這一版', async () => {
  for (const [label, elevateCode] of [['按否', 1], ['換過還是不對', 0]]) {
    const { origin, clone } = repos();
    release(origin, { 'apps/server/src/main.ts': 'x\n' });
    const fake = recorder((line) => (line.includes('-EncodedCommand') ? elevateCode : 0));
    const capture = (cmd) => (cmd === 'powershell.exe' ? { code: 0, stdout: 'Running|Manual\r\n', stderr: '' } : { code: 3, stdout: '', stderr: 'iStock 的伺服器要 Node >=26.13.1 <27，現在是 24.13.0：沒有啟動。\n' });
    const result = await update({ cwd: clone, now: AFTER_CLOSE, platform: 'win32', run: fake.run, capture, read: () => '<service><executable>C:\\n\\node.exe</executable></service>', log: quiet });
    assert.equal(result.status, 'failed', label);
    assert.ok(!fake.calls.some((c) => c.includes('Restart-Service')), `${label}：不重開`);
    assert.equal(applied(clone) === git(clone, 'rev-parse', 'HEAD'), false, `${label}：不記這一版`);
  }
});

test('改善 15：系統管理員視窗跑的指令：路徑有中文、空白、單引號也照樣叫到 dev-service.ps1 -Name -Update；它失敗時結束代碼 1', { skip: process.platform !== 'win32' && '只在 Windows 跑' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'istock-elevate-'));
  temps.push(dir);
  const repo = join(dir, "程式 開發's O’Brien repo");
  const out = join(dir, 'called.txt');
  const stub = (body) => write(repo, 'installer/dev-service.ps1', `\ufeffparam([string]$Name, [switch]$Update)\n${body}\n`);
  const run = () => spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', devServiceUpdateCommand('istock-test', repo)], { encoding: 'utf8', input: '\r\n', timeout: 60_000 });
  stub(`Set-Content -LiteralPath '${out.replace(/'/g, "''")}' -Value "$Name|$Update"`);
  const ok = run();
  assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
  assert.equal(readFileSync(out, 'utf8').trim(), 'istock-test|True');
  stub("throw '假的失敗'");
  const failed = run();
  assert.equal(failed.status, 1, `${failed.stdout}\n${failed.stderr}`);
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


test('改善 15（Windows 實跑）：toolchain.json 改了，PATH 上第一個 node 是別的版本：照樣先接上固定的 Node，pnpm install 過了 engineStrict', { skip: process.platform !== 'win32' && '只在 Windows 跑', timeout: 300_000 }, (t) => {
  const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
  const { origin, clone } = repos({ recorded: false });
  for (const file of ['.gitattributes', 'package.json', 'pnpm-workspace.yaml', 'tools/toolchain.json', 'tools/toolchain.mjs', 'tools/update-server.mjs', 'tools/windows-service.mjs']) {
    write(origin, file, readFileSync(join(repo, file), 'utf8'));
  }
  // 沒有 devDependencies（不用下載套件）；打包換成什麼都不做的指令。engines.node 照 repo 的（固定的 Node 才過）。
  const pkg = JSON.parse(readFileSync(join(origin, 'package.json'), 'utf8'));
  delete pkg.devDependencies;
  pkg.scripts = { 'build:web': 'node -e 0' };
  write(origin, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
  const pnpmBin = installedBin('pnpm');
  const nodeBin = installedBin('node');
  assert.ok(pnpmBin && nodeBin, 'CI 先裝好了固定的 Node 與 pnpm');
  const lock = spawnSync(join(pnpmBin, 'pnpm.exe'), ['install', '--lockfile-only'], { cwd: origin, encoding: 'utf8', env: prependPath(process.env, [nodeBin]), timeout: 120_000 });
  assert.equal(lock.status, 0, `${lock.stdout}\n${lock.stderr}`);
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'v2');
  git(clone, 'pull', '-q', '--ff-only');
  writeFileSync(stateFile(clone), JSON.stringify({ applied: git(clone, 'rev-parse', 'HEAD') }));
  // 新版只改了 toolchain.json（真的換版要下載，這裡內容一樣、多一個換行：要走「先裝固定的 Node」那條路）。
  release(origin, { 'tools/toolchain.json': `${readFileSync(join(repo, 'tools', 'toolchain.json'), 'utf8')}\n` });
  // PATH：pnpm 在，但第一個 node 是執行機自己裝的（舊版的一鍵更新就是用它裝套件而被擋）；沒有的話照樣跑，至少走過整條路。
  const system = 'C:\\Program Files\\nodejs';
  const vars = prependPath(process.env, [pnpmBin, ...(existsSync(join(system, 'node.exe')) ? [system] : [])]);
  const result = spawnSync(process.execPath, [join(clone, 'tools', 'update-server.mjs'), '--service', 'istock-ci-none', '--yes'], { cwd: clone, encoding: 'utf8', env: vars, input: '', timeout: 240_000 });
  const out = `${result.stdout}\n${result.stderr}`;
  assert.match(out, /裝固定版本的 Node 與 pnpm、裝套件、打包網頁 App、重開伺服器/, out);
  assert.doesNotMatch(out, /裝固定版本的 Node 與 pnpm 失敗|裝套件失敗|打包網頁 App 失敗/, out);
  // 執行機上沒有這個服務：停在重開（沒有人在電腦前，不跳確認視窗）。
  assert.doesNotMatch(out, /現在是盤中/, out);
  assert.match(out, /伺服器沒有重開成功/, out);
  // 執行機自己裝的 Node 在不在 engines 範圍裡（在的話這個測試沒驗到舊 Node 被擋的那條路）。
  const own = spawnSync(join(system, 'node.exe'), ['--version'], { encoding: 'utf8' });
  t.diagnostic(`執行機自己的 Node：${own.stdout?.trim() || '沒有'}`);
});
