// tools/stop-server.mjs（installer/istock-stop.cmd）與控制面板 installer/istock-panel.ps1（installer/istock.cmd）。
// 查服務、停止服務換成記下指令的假的；Windows 上另外真的跑一次 .cmd 與面板的 -Check（沒有的服務名稱，不動到任何服務）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stop } from '../tools/stop-server.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 假的 Windows：service 是服務查到的那一行（'missing' 或 'Running|Manual'），stopCode(line) 是停止那一行的結束代碼。 */
function fakeWindows({ service = 'Running|Manual', stopCode = () => 0 } = {}) {
  const calls = [];
  return {
    calls,
    run: (cmd, args) => { const line = [cmd, ...args].join(' '); calls.push(line); return stopCode(line); },
    capture: (cmd, args) => { calls.push([cmd, ...args].join(' ')); return { code: 0, stdout: `${service}\r\n`, stderr: '' }; },
  };
}
const AFTER_CLOSE = new Date('2026-12-08T10:00:00Z'); // 台北 18:00，週二
const MIDDAY = new Date('2026-12-08T02:00:00Z'); // 台北 10:00，週二
const base = { platform: 'win32', now: AFTER_CLOSE, ask: () => assert.fail('收盤後不用問') };
const stopCalls = (fake) => fake.calls.filter((c) => c.includes('Stop-Service'));
/** 用自己的帳號停止失敗（沒有權限），系統管理員身分的成功。 */
const noRight = (line) => (line.includes('-Verb RunAs') ? 0 : 2);

test('收盤後、開著：用自己的帳號停止、不跳確認視窗，確認停了', async () => {
  const fake = fakeWindows();
  const lines = [];
  const result = await stop({ ...base, run: fake.run, capture: fake.capture, log: (l) => lines.push(l) });
  assert.equal(result.status, 'stopped');
  assert.equal(stopCalls(fake).length, 1);
  assert.match(stopCalls(fake)[0], /^powershell\.exe .*Stop-Service -Name istock .*-ne 'Stopped'/, '停完要確認是 Stopped，不是 Running');
  assert.doesNotMatch(stopCalls(fake)[0], /RunAs/);
  assert.ok(lines.some((l) => l.includes('伺服器關掉了')));
});

test('本來就關著：不停止', async () => {
  const fake = fakeWindows({ service: 'Stopped|Manual' });
  const result = await stop({ ...base, run: fake.run, capture: fake.capture, log: () => {} });
  assert.equal(result.status, 'stopped-already');
  assert.equal(stopCalls(fake).length, 0);
});

test('沒有這個服務：不停止', async () => {
  const fake = fakeWindows({ service: 'missing' });
  const result = await stop({ ...base, run: fake.run, capture: fake.capture, log: () => {} });
  assert.equal(result.status, 'missing');
  assert.equal(stopCalls(fake).length, 0);
});

test('盤中：先問，答 n 不停；答 y 才停', async () => {
  const no = fakeWindows();
  const asked = [];
  const kept = await stop({ ...base, now: MIDDAY, run: no.run, capture: no.capture, ask: (q) => { asked.push(q); return false; }, log: () => {} });
  assert.equal(kept.status, 'postponed');
  assert.equal(stopCalls(no).length, 0);
  assert.match(asked[0], /盤中/);
  const yes = fakeWindows();
  const done = await stop({ ...base, now: MIDDAY, run: yes.run, capture: yes.capture, ask: () => true, log: () => {} });
  assert.equal(done.status, 'stopped');
  assert.equal(stopCalls(yes).length, 1);
});

test('盤中、沒有人在電腦前：沒加 --yes 不停、不問；加了就停', async () => {
  const fake = fakeWindows();
  const noAsk = () => assert.fail('沒有人在電腦前不問');
  assert.equal((await stop({ ...base, now: MIDDAY, interactive: false, run: fake.run, capture: fake.capture, ask: noAsk, log: () => {} })).status, 'postponed');
  assert.equal(stopCalls(fake).length, 0);
  assert.equal((await stop({ ...base, now: MIDDAY, interactive: false, yes: true, run: fake.run, capture: fake.capture, ask: noAsk, log: () => {} })).status, 'stopped');
  assert.equal(stopCalls(fake).length, 1);
});

test('自己的帳號沒有停止的權限、有人在電腦前：改用系統管理員身分（跳確認視窗）', async () => {
  const fake = fakeWindows({ stopCode: noRight });
  const lines = [];
  const result = await stop({ ...base, run: fake.run, capture: fake.capture, log: (l) => lines.push(l) });
  assert.equal(result.status, 'stopped');
  assert.equal(stopCalls(fake).length, 2);
  assert.match(stopCalls(fake)[1], /-Verb RunAs .*Stop-Service -Name istock/);
  assert.ok(lines.some((l) => l.includes('沒有停止這個服務的權限')));
});

test('沒有人在電腦前、沒有權限：不跳確認視窗，回報失敗、說怎麼給權限', async () => {
  const fake = fakeWindows({ stopCode: noRight });
  const lines = [];
  const result = await stop({ ...base, interactive: false, run: fake.run, capture: fake.capture, log: (l) => lines.push(l) });
  assert.equal(result.status, 'failed');
  assert.ok(!fake.calls.some((c) => c.includes('RunAs')));
  assert.ok(lines.some((l) => l.includes('dev-service.ps1 -Name istock -Update')));
});

test('服務名稱不對、不是 Windows：什麼都不跑', async () => {
  const fake = fakeWindows();
  assert.equal((await stop({ ...base, service: 'istock; Stop-Computer', run: fake.run, capture: fake.capture, log: () => {} })).status, 'refused');
  assert.equal((await stop({ ...base, platform: 'linux', run: fake.run, capture: fake.capture, log: () => {} })).status, 'refused');
  assert.deepEqual(fake.calls, []);
});

const windowsOnly = { skip: process.platform !== 'win32' && '只在 Windows 跑' };

test('installer/istock-stop.cmd：接上固定版本的 Node，跑到 tools/stop-server.mjs（真的查服務）', windowsOnly, () => {
  const result = spawnSync('cmd.exe', ['/d', '/c', join(REPO, 'installer', 'istock-stop.cmd'), '--service', 'istock-not-installed'], { cwd: REPO, encoding: 'utf8', input: '\r\n', timeout: 120_000 });
  assert.match(result.stdout, /沒有叫 istock-not-installed 的服務/, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
});

test('installer/istock-panel.ps1 -Check：Windows PowerShell 讀得懂、建得出視窗；沒有服務時電源鈕與更新都不能按', windowsOnly, () => {
  // 輸出經主控台的字碼頁，中文可能變亂碼：只比對英文的部分。
  const result = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(REPO, 'installer', 'istock-panel.ps1'), '-Name', 'istock-not-installed', '-Check'], { cwd: REPO, encoding: 'utf8', timeout: 120_000 });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /\|power=none\|update=False\|trayicons=3/, `${result.stdout}\n${result.stderr}`);
});

test('installer/istock-panel.ps1 -Preview：開著時電源鈕是關閉、關著時是開始，更新都能按；-Snapshot 畫得出 PNG', windowsOnly, () => {
  const dir = mkdtempSync(join(tmpdir(), 'istock-panel-'));
  try {
    for (const [state, expected] of [['Running', '|power=stop|update=True|trayicons=3'], ['Stopped', '|power=start|update=True|trayicons=3']]) {
      const png = join(dir, `${state}.png`);
      const result = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(REPO, 'installer', 'istock-panel.ps1'), '-Preview', state, '-Snapshot', png], { cwd: REPO, encoding: 'utf8', timeout: 120_000 });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.ok(result.stdout.includes(expected), `${state}：${result.stdout}\n${result.stderr}`);
      const bytes = readFileSync(png);
      assert.equal(bytes.subarray(1, 4).toString('latin1'), 'PNG');
      assert.ok(bytes.length > 2000, `${state}.png 只有 ${bytes.length} 位元組`);
      console.log(`SHOT ${state} ${bytes.toString('base64')}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installer/istock-panel.ps1 -View Devices：開著時列出裝置、產生配對碼（配對鈕收起來）；關著時配對不能按、不列裝置；-Snapshot 畫得出 PNG', windowsOnly, () => {
  const dir = mkdtempSync(join(tmpdir(), 'istock-panel-devices-'));
  try {
    for (const [state, expected] of [['Running', '|devices=2|code=K7MP 4QRW|pair=Collapsed/True|'], ['Stopped', '|devices=0|code=|pair=Visible/False|']]) {
      const png = join(dir, `${state}.png`);
      const result = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(REPO, 'installer', 'istock-panel.ps1'), '-Preview', state, '-View', 'Devices', '-Snapshot', png], { cwd: REPO, encoding: 'utf8', timeout: 120_000 });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.ok(result.stdout.includes(expected), `${state}：${result.stdout}\n${result.stderr}`);
      const bytes = readFileSync(png);
      assert.equal(bytes.subarray(1, 4).toString('latin1'), 'PNG');
      assert.ok(bytes.length > 2000, `${state}.png 只有 ${bytes.length} 位元組`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 真的在背景跑 istock-devices.cmd（換成假的，印固定的 JSON）：面板放在有中文與空格的資料夾，讀得到回應、照順序呼叫、不像的回應不顯示。
test('installer/istock-panel.ps1 -View Devices -Check：背景呼叫 istock-devices.cmd、讀回應；中文與空格的路徑也行；壞的回應不顯示配對碼', windowsOnly, () => {
  const root = mkdtempSync(join(tmpdir(), 'istock-panel-async-'));
  const base = join(root, '安裝 測試');
  try {
    mkdirSync(join(base, 'installer'), { recursive: true });
    for (const file of ['istock-panel.ps1', 'istock-panel-host.ps1']) cpSync(join(REPO, 'installer', file), join(base, 'installer', file));
    cpSync(join(REPO, 'assets', 'icons'), join(base, 'assets', 'icons'), { recursive: true });
    const fake = [
      '@echo off',
      'echo %*>>"%~dp0calls.txt"',
      'if "%1"=="devices" if "%ISTOCK_FAKE%"=="down" (echo {"ok":false,"error":"server down"}& exit /b 1)',
      // paired：第二次讀清單時多一台配對時間晚於拿到配對碼（issued 4000）的裝置。
      'if "%1"=="devices" if "%ISTOCK_FAKE%"=="paired" if exist "%~dp0listed.txt" (echo {"ok":true,"result":{"devices":[{"id":"bbbbbbbbbbbbbbbbbb","label":"New Pad","paired":"12/14 09:01","pairedMs":5000,"lastSeen":"now"},{"id":"aaaaaaaaaaaaaaaaaa","label":"Test Phone","name":"Phone A","paired":"12/14 09:00","pairedMs":3000,"lastSeen":"now"}],"revoked":0}}& exit /b 0)',
      'if "%1"=="devices" echo.>"%~dp0listed.txt"',
      'if "%1"=="devices" echo {"ok":true,"result":{"devices":[{"id":"aaaaaaaaaaaaaaaaaa","label":"Test Phone","name":"Phone A","paired":"12/14 09:00","pairedMs":3000,"lastSeen":"now"}],"revoked":0}}',
      'if "%1"=="pair" if "%ISTOCK_FAKE%"=="bad" (echo {"ok":true,"result":{"code":"K7MP4QRW","seconds":0,"issued":4000}}& exit /b 0)',
      'if "%1"=="pair" echo {"ok":true,"result":{"code":"K7MP4QRW","seconds":287,"until":"09:05","issued":4000}}',
      '',
    ].join('\r\n');
    writeFileSync(join(base, 'installer', 'istock-devices.cmd'), fake);
    const calls = join(base, 'installer', 'calls.txt');
    const run = (mode) => {
      rmSync(calls, { force: true });
      rmSync(join(base, 'installer', 'listed.txt'), { force: true });
      const result = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(base, 'installer', 'istock-panel.ps1'), '-Preview', 'Running', '-View', 'Devices', '-Check'], { cwd: root, encoding: 'utf8', timeout: 120_000, env: { ...process.env, ISTOCK_FAKE: mode } });
      assert.equal(result.status, 0, `${mode}：${result.stdout}\n${result.stderr}`);
      return { out: result.stdout, calls: readFileSync(calls, 'utf8').trim().split(/\r?\n/).map((line) => line.trim()) };
    };
    const ok = run('ok');
    assert.deepEqual(ok.calls, ['devices --service istock', 'pair --service istock', 'devices --service istock']);
    assert.ok(ok.out.includes('|devices=1|code=K7MP 4QRW|pair=Collapsed/True|titles=Phone A|editing=|'), ok.out);
    assert.ok(ok.out.includes('|note=每台裝置各要一組'), ok.out);
    // 名字經命令列傳時的 base64url：面板編的和 tools/panel-devices.mjs 解的是同一種
    assert.ok(ok.out.includes(`|namearg=${Buffer.from('我的 iPhone 😀', 'utf8').toString('base64url')}|`), ok.out);
    const bad = run('bad');
    assert.deepEqual(bad.calls, ['devices --service istock', 'pair --service istock']);
    assert.ok(bad.out.includes('|devices=1|code=|pair=Visible/True|'), bad.out);
    assert.ok(bad.out.includes('|note=配對碼的回應不對'), bad.out);
    const down = run('down');
    assert.deepEqual(down.calls, ['devices --service istock', 'pair --service istock', 'devices --service istock']);
    assert.ok(down.out.includes('|devices=0|code=K7MP 4QRW|'), down.out);
    // 配好了：配對碼收起來、配對鈕回來、寫出新的那台，那一列直接變成輸入框請他取名。
    const paired = run('paired');
    assert.deepEqual(paired.calls, ['devices --service istock', 'pair --service istock', 'devices --service istock']);
    assert.ok(paired.out.includes('|devices=2|code=|pair=Visible/True|titles=/Phone A|editing=bbbbbbbbbbbbbbbbbb|'), paired.out);
    assert.ok(paired.out.includes('|note=✓ 配對好了：New Pad。替它取個名字'), paired.out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('assets/icons 的 Windows 圖示：ICO 格式、該有的尺寸都在', () => {
  const sizesOf = (file) => {
    const bytes = readFileSync(join(REPO, 'assets', 'icons', file));
    assert.equal(bytes.readUInt16LE(0), 0);
    assert.equal(bytes.readUInt16LE(2), 1, `${file} 不是 ICO`);
    const count = bytes.readUInt16LE(4);
    return Array.from({ length: count }, (_, i) => {
      const at = 6 + i * 16;
      const size = bytes[at] || 256;
      const offset = bytes.readUInt32LE(at + 12);
      const length = bytes.readUInt32LE(at + 8);
      assert.ok(offset + length <= bytes.length, `${file} 的第 ${i + 1} 張超出檔尾`);
      // 256 的存 PNG，其餘存 BITMAPINFOHEADER 開頭的點陣（.NET 讀小尺寸的 PNG 不可靠）。
      if (size === 256) assert.equal(bytes.subarray(offset + 1, offset + 4).toString('latin1'), 'PNG');
      else assert.equal(bytes.readUInt32LE(offset), 40, `${file} 的 ${size} 像素不是點陣`);
      return size;
    });
  };
  for (const size of [16, 24, 32, 48, 256]) assert.ok(sizesOf('istock-mark.ico').includes(size), `istock-mark.ico 沒有 ${size}`);
  for (const state of ['on', 'off', 'busy']) {
    for (const size of [16, 20, 24, 32]) assert.ok(sizesOf(`istock-${state}.ico`).includes(size), `istock-${state}.ico 沒有 ${size}`);
  }
});

test('installer/istock-shortcut.ps1：建出開控制面板、帶 iStock 圖示的捷徑，登記通知用的身分；面板開起來就是那個身分', windowsOnly, () => {
  const dir = mkdtempSync(join(tmpdir(), 'istock-shortcut-'));
  // 測試用自己的身分，不動到真的 iStock.ControlPanel；收尾刪掉。
  const appId = `iStock.Test${process.pid}`;
  const key = `HKCU:\\Software\\Classes\\AppUserModelId\\${appId}`;
  const ps = (command) => spawnSync('powershell.exe', ['-NoProfile', '-Command', command], { encoding: 'utf8', timeout: 60_000 });
  const panel = (id) => spawnSync('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(REPO, 'installer', 'istock-panel.ps1'), '-Preview', 'Stopped', '-Check', '-AppId', id], { cwd: REPO, encoding: 'utf8', timeout: 120_000 });
  try {
    // 還沒登記：面板不設身分（沒登記的身分，通知會寫出代號）。
    const before = panel(appId);
    assert.equal(before.status, 0, `${before.stdout}\n${before.stderr}`);
    assert.match(before.stdout, /\|appid=\s*$/, before.stdout);

    const made = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(REPO, 'installer', 'istock-shortcut.ps1'), '-Desktop', dir, '-AppId', appId], { cwd: REPO, encoding: 'utf8', timeout: 120_000 });
    assert.equal(made.status, 0, `${made.stdout}\n${made.stderr}`);
    const read = ps(`$l = (New-Object -ComObject WScript.Shell).CreateShortcut('${join(dir, 'iStock.lnk')}'); "$($l.TargetPath)|$($l.Arguments)|$($l.IconLocation)"`);
    assert.equal(read.status, 0, read.stderr);
    const [target, args, icon] = read.stdout.trim().split('|');
    assert.match(target, /powershell\.exe$/i);
    assert.match(args, /-WindowStyle Hidden .*istock-panel\.ps1" -AppId iStock\.Test\d+$/);
    assert.match(icon, /assets\\icons\\istock-mark\.ico,0$/i);

    const registered = ps(`$p = Get-ItemProperty -LiteralPath '${key}'; "$($p.DisplayName)|$(Test-Path -LiteralPath $p.IconUri)|$([IO.Path]::GetFileName($p.IconUri))"`);
    assert.equal(registered.status, 0, registered.stderr);
    assert.equal(registered.stdout.trim(), 'iStock|True|icon-192.png');

    const after = panel(appId);
    assert.equal(after.status, 0, `${after.stdout}\n${after.stderr}`);
    assert.ok(after.stdout.trim().endsWith(`|appid=${appId}`), after.stdout);
  } finally {
    ps(`Remove-Item -LiteralPath '${key}' -Recurse -Force -ErrorAction SilentlyContinue`);
    rmSync(dir, { recursive: true, force: true });
  }
});
