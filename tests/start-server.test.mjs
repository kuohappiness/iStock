// tools/start-server.mjs：伺服器那台的一鍵啟動（installer/istock-start.cmd）。
// 查服務、啟動服務、問伺服器的狀態都換成記下指令的假的；Windows 上另外真的跑一次 .cmd（沒有的服務名稱）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { serviceDataDir, start } from '../tools/start-server.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 假的 Windows：service 是服務查到的那一行（'missing' 或 'Stopped|Manual'），
 * startCode(line) 是啟動那一行的結束代碼，statusCodes 依序是每次問狀態的結束代碼（用完就一直是最後一個）。
 */
function fakeWindows({ service = 'Stopped|Manual', startCode = () => 0, statusCodes = [0] } = {}) {
  const calls = [];
  let asked = 0;
  return {
    calls,
    run: (cmd, args) => { const line = [cmd, ...args].join(' '); calls.push(line); return startCode(line); },
    capture: (cmd, args) => {
      const line = [cmd, ...args].join(' ');
      calls.push(line);
      if (line.includes('Get-Service') && line.includes("'missing'")) return { code: 0, stdout: `${service}\r\n`, stderr: '' };
      const code = statusCodes[Math.min(asked++, statusCodes.length - 1)];
      return code === 0 ? { code, stdout: '行情：有真的來源\n能不能服務：可以\n', stderr: '' } : { code, stdout: '', stderr: '連不上伺服器的管理通道\n' };
    },
  };
}
const noSleep = async () => {};
const base = { platform: 'win32', dataDir: 'C:\\ProgramData\\iStock\\data\\istock', sleep: noSleep };
/** 用自己的帳號啟動失敗（沒有權限），系統管理員身分的成功。 */
const noRight = (line) => (line.includes('-Verb RunAs') ? 0 : 2);

test('停著：用自己的帳號啟動、不跳確認視窗，等到伺服器回應再印狀態', async () => {
  const fake = fakeWindows({ statusCodes: [1, 1, 0] });
  const lines = [];
  const result = await start({ ...base, run: fake.run, capture: fake.capture, log: (l) => lines.push(l) });
  assert.equal(result.status, 'started');
  const startCalls = fake.calls.filter((c) => c.includes('Start-Service'));
  assert.equal(startCalls.length, 1);
  assert.match(startCalls[0], /^powershell\.exe .*Start-Service -Name istock/);
  assert.doesNotMatch(startCalls[0], /RunAs/);
  const statusCalls = fake.calls.filter((c) => c.includes('admin-cli.ts status'));
  assert.equal(statusCalls.length, 3, '伺服器還沒回應就再問');
  assert.ok(statusCalls[0].endsWith('--data-dir C:\\ProgramData\\iStock\\data\\istock'));
  assert.ok(lines.some((l) => l.includes('能不能服務：可以')));
  assert.equal(lines.at(-1), '伺服器在跑了。');
});

test('本來就在跑：不啟動，只印狀態', async () => {
  const fake = fakeWindows({ service: 'Running|Manual' });
  const lines = [];
  const result = await start({ ...base, run: fake.run, capture: fake.capture, log: (l) => lines.push(l) });
  assert.equal(result.status, 'running');
  assert.ok(!fake.calls.some((c) => c.includes('Start-Service')));
  assert.ok(lines.some((l) => l.includes('本來就在跑')));
});

test('不改啟動方式：手動啟動的服務不提示、不跑 Set-Service', async () => {
  const fake = fakeWindows({ service: 'Stopped|Manual' });
  const lines = [];
  await start({ ...base, run: fake.run, capture: fake.capture, log: (l) => lines.push(l) });
  assert.ok(!fake.calls.some((c) => c.includes('Set-Service')));
  assert.ok(!lines.some((l) => l.includes('自動')));
});

test('自己的帳號沒有啟動的權限、有人在電腦前：改用系統管理員身分（跳確認視窗）', async () => {
  const fake = fakeWindows({ startCode: noRight });
  const lines = [];
  const result = await start({ ...base, run: fake.run, capture: fake.capture, log: (l) => lines.push(l) });
  assert.equal(result.status, 'started');
  const startCalls = fake.calls.filter((c) => c.includes('Start-Service'));
  assert.equal(startCalls.length, 2);
  assert.match(startCalls[1], /-Verb RunAs .*Start-Service -Name istock/);
  assert.ok(lines.some((l) => l.includes('沒有啟動這個服務的權限') && l.includes('確認視窗按「是」')));
});

test('沒有人在電腦前（遠端操作）、沒有權限：不跳確認視窗，回報失敗、說怎麼給權限', async () => {
  const fake = fakeWindows({ startCode: noRight });
  const lines = [];
  const result = await start({ ...base, interactive: false, run: fake.run, capture: fake.capture, log: (l) => lines.push(l) });
  assert.equal(result.status, 'failed');
  assert.ok(!fake.calls.some((c) => c.includes('RunAs')));
  assert.ok(!fake.calls.some((c) => c.includes('admin-cli.ts')), '沒起來就不問狀態');
  assert.ok(lines.some((l) => l.includes('dev-service.ps1 -Name istock -Update')));
});

test('沒有這個服務：說要先註冊，不啟動', async () => {
  const fake = fakeWindows({ service: 'missing' });
  const lines = [];
  const result = await start({ ...base, run: fake.run, capture: fake.capture, log: (l) => lines.push(l) });
  assert.equal(result.status, 'missing');
  assert.equal(fake.calls.length, 1);
  assert.ok(lines.some((l) => l.includes('第 11 步')));
});

test('服務被停用：說怎麼改回，不啟動', async () => {
  const fake = fakeWindows({ service: 'Stopped|Disabled' });
  const result = await start({ ...base, run: fake.run, capture: fake.capture, log: () => {} });
  assert.equal(result.status, 'disabled');
  assert.ok(!fake.calls.some((c) => c.includes('Start-Service')));
});

test('服務起來了、伺服器一直沒回應：問完次數就停，說去看 log', async () => {
  const fake = fakeWindows({ statusCodes: [1] });
  const lines = [];
  const result = await start({ ...base, tries: 4, run: fake.run, capture: fake.capture, log: (l) => lines.push(l) });
  assert.equal(result.status, 'no-answer');
  assert.equal(fake.calls.filter((c) => c.includes('admin-cli.ts status')).length, 4);
  assert.ok(lines.some((l) => l.includes('連不上伺服器的管理通道')));
  assert.ok(lines.some((l) => l.includes('logs')));
});

test('服務名稱不對、不是 Windows：什麼都不跑', async () => {
  const fake = fakeWindows();
  assert.equal((await start({ ...base, service: 'istock; Stop-Computer', run: fake.run, capture: fake.capture, log: () => {} })).status, 'refused');
  assert.equal((await start({ ...base, platform: 'linux', run: fake.run, capture: fake.capture, log: () => {} })).status, 'refused');
  assert.deepEqual(fake.calls, []);
});

test('serviceDataDir：讀服務設定裡的 --data-dir，讀不到用預設', () => {
  const env = { ProgramData: 'C:\\ProgramData' };
  const xml = '<service>\n  <arguments>&quot;D:\\repo\\apps\\server\\src\\main.ts&quot; --data-dir &quot;E:\\istock data&amp;x&quot; --port 8700</arguments>\n</service>';
  const read = (path) => { assert.equal(path, 'C:\\ProgramData\\iStock\\service\\istock\\istock.xml'); return xml; };
  assert.equal(serviceDataDir('istock', env, read), 'E:\\istock data&x');
  assert.equal(serviceDataDir('istock', env, () => { throw new Error('ENOENT'); }), 'C:\\ProgramData\\iStock\\data\\istock');
  assert.equal(serviceDataDir('istock', env, () => '<service><arguments>main.ts --port 8700</arguments></service>'), 'C:\\ProgramData\\iStock\\data\\istock');
});

test('installer/istock-start.cmd：接上固定版本的 Node，跑到 tools/start-server.mjs（真的查服務）', { skip: process.platform !== 'win32' && '只在 Windows 跑' }, () => {
  // 沒有的服務名稱：真的用 PowerShell 查，回「沒有這個服務」，不會動到執行機上的任何服務。pause 讀到空的輸入就結束。
  const result = spawnSync('cmd.exe', ['/d', '/c', join(REPO, 'installer', 'istock-start.cmd'), '--service', 'istock-not-installed'], { cwd: REPO, encoding: 'utf8', input: '\r\n', timeout: 120_000 });
  assert.match(result.stdout, /沒有叫 istock-not-installed 的服務/, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
});
