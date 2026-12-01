// 第 4 段 4b 第 3 點：帳密保管處。一個介面、三個實作：Windows 的（4-13，只在 Windows 的執行機跑）、測試用的假實作、
// Linux 的一律拒絕。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { currentPlatform } from '../src/platform/index.ts';
import { powershellExe } from '../src/platform/windows/system.ts';
import { createMemoryVault, isVaultName, isVaultValue } from '../src/vault/vault.ts';
import { tempDir } from './harness.ts';

const platform = currentPlatform();
const FAKE = 'fake-credential-4-13-Rk7Vq2Lm9Xw3';

test('名稱與值的格式；測試用的假實作只放在記憶體', async () => {
  for (const ok of ['sinopac.api-key', 'a', 'x'.repeat(40)]) assert.ok(isVaultName(ok), ok);
  for (const bad of ['', 'A', '1abc', 'a b', 'a/b', 'x'.repeat(41), '__proto__']) assert.ok(!isVaultName(bad), bad);
  for (const ok of ['v', 'x'.repeat(4096), 'with space']) assert.ok(isVaultValue(ok));
  for (const bad of ['', 'x'.repeat(4097), 'a\nb', 'a\u0000b', 'a\tb']) assert.ok(!isVaultValue(bad), JSON.stringify(bad));
  const vault = createMemoryVault();
  await vault.set('b.key', 'two');
  await vault.set('a.key', 'one');
  assert.deepEqual(vault.names(), ['a.key', 'b.key']);
  assert.equal(vault.get('a.key'), 'one');
  assert.deepEqual(vault.values().sort(), ['one', 'two']);
  await assert.rejects(vault.set('bad name', 'x'), /格式不對/);
});

test('Linux 的保管處一律拒絕存真的帳密，也不留下檔', async (t) => {
  if (platform.name !== 'linux') { t.skip('只在 Linux 跑'); return; }
  const file = join(tempDir(t), 'vault.json');
  const vault = platform.createVault(file);
  await vault.load();
  assert.equal(vault.kind, 'refuse');
  await assert.rejects(vault.set('sinopac.api-key', FAKE), /不存真的帳密/);
  assert.deepEqual(vault.names(), []);
  assert.equal(existsSync(file), false);
});

test('4-13 Windows：用假的帳密加密再解開得回來；呼叫的當下所有程序的命令列裡找不到那組假帳密；檔裡沒有明文、權限只有自己', async (t) => {
  if (platform.name !== 'windows') { t.skip('只在 Windows 的執行機跑'); return; }
  const { runDpapi } = await import('../src/platform/windows/vault.ts');
  const plain = Buffer.from(FAKE, 'utf8').toString('base64');
  let listed = '';
  const [sealed] = await runDpapi('Protect', [plain], {
    // PowerShell 已經啟動、值還沒送進去：列出這台電腦上所有程序的命令列。
    async beforeInput() {
      listed = execFileSync(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }'], { encoding: 'utf8', windowsHide: true, maxBuffer: 16 << 20 });
    },
  });
  assert.ok(listed.length > 0, '列得到命令列');
  assert.ok(listed.toLowerCase().includes('-encodedcommand'), '列到了正在跑的 PowerShell');
  assert.ok(!listed.includes(FAKE) && !listed.includes(plain), '命令列裡沒有假帳密');
  assert.notEqual(sealed, plain);
  const [opened] = await runDpapi('Unprotect', [sealed!]);
  assert.equal(Buffer.from(opened!, 'base64').toString('utf8'), FAKE);

  // 整個保管處：存進去、另一個實例讀回來；檔裡沒有明文，權限只有自己、SYSTEM、Administrators。
  const file = join(tempDir(t), 'vault.json');
  const vault = platform.createVault(file);
  await vault.load();
  assert.equal(vault.kind, 'protected');
  const started = Date.now();
  await vault.set('sinopac.api-key', FAKE);
  t.diagnostic(`存一把要 ${Date.now() - started} 毫秒`);
  const raw = readFileSync(file, 'utf8');
  assert.ok(!raw.includes(FAKE) && !raw.includes(plain));
  const check = platform.checkPrivate(file, 'file');
  assert.equal(check.ok, true, check.detail);
  const again = platform.createVault(file);
  await again.load();
  assert.equal(again.get('sinopac.api-key'), FAKE);
});
