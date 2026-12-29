// 第 4 段 4b 第 3 點：帳密保管處。一個介面、三個實作：Windows 的（4-13，只在 Windows 的執行機跑）、測試用的假實作、
// Linux 的一律拒絕。
// Linux 部署用的加密檔和 Windows 的跑同一組共用測試；只有它才有的在 vault-linux.test.ts。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { currentPlatform } from '../src/platform/index.ts';
import { createFileVault } from '../src/platform/linux/vault.ts';
import { powershellExe } from '../src/platform/windows/system.ts';
import { createMemoryVault, isVaultName, isVaultValue } from '../src/vault/vault.ts';
import type { Vault } from '../src/vault/vault.ts';
import { tempDir } from './harness.ts';

const platform = currentPlatform();
const quiet = { info() {}, warn() {} };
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
  const vault = platform.createVault(file, quiet);
  await vault.load();
  assert.equal(vault.kind, 'refuse');
  await assert.rejects(vault.set('sinopac.api-key', FAKE), /不存真的帳密/);
  assert.deepEqual(vault.names(), []);
  assert.equal(existsSync(file), false);
});

/** 斷電留下空的保管處，加密的帳務檔就再也打不開（docs/tasks/accounting.md〈加密段〉）。 */
test('存檔的保管處先真的寫到硬碟，才換成正式的檔名', async (t) => {
  const steps: string[] = [];
  const watch = (name: 'writeFileSync' | 'fsyncSync' | 'renameSync', say: (args: unknown[]) => string | undefined) => {
    const real = fs[name] as (...args: unknown[]) => unknown;
    t.mock.method(fs, name, ((...args: unknown[]) => { const out = real(...args); const step = say(args); if (step) steps.push(step); return out; }) as never);
  };
  watch('writeFileSync', (args) => ((args[2] as { flush?: boolean } | undefined)?.flush ? 'flush' : undefined));
  watch('fsyncSync', () => 'flush');
  watch('renameSync', () => 'rename');
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const vault = fileVault(tempDir(t));
  await vault.load();
  steps.length = 0;
  await vault.set('a.key', FAKE);
  assert.ok(steps.indexOf('flush') >= 0 && steps.indexOf('flush') < steps.indexOf('rename'), steps.join('、'));
});

/** 這個作業系統上真的會存檔的保管處（Windows 是正式用的那一份；Linux 是 Linux 部署用的加密檔）。dir 底下的檔都是它寫的。 */
function fileVault(dir: string): Vault {
  if (platform.name === 'windows') return platform.createVault(join(dir, 'vault.json'), quiet);
  for (const name of ['data', 'key']) mkdirSync(join(dir, name), { recursive: true, mode: 0o700 });
  return createFileVault({ file: join(dir, 'data', 'vault.json'), keyFile: join(dir, 'key', 'vault.key'), log: quiet });
}

test('存檔的保管處（Windows 與 Linux 同一組）：存了讀得回、重開讀得回、蓋掉舊的值；檔裡沒有明文、權限只有自己；values() 給 log 遮蔽', async (t) => {
  const dir = tempDir(t);
  const vault = fileVault(dir);
  await vault.load();
  assert.equal(vault.kind, 'protected');
  assert.deepEqual([vault.names(), vault.values(), vault.get('a.key')], [[], [], undefined]);

  const long = '長'.repeat(4096);
  await vault.set('b.key', 'old-value-3Jq8');
  await vault.set('b.key', FAKE);
  await vault.set('a.key', long);
  const same = (v: Vault) => {
    assert.deepEqual(v.names(), ['a.key', 'b.key']);
    assert.equal(v.get('a.key'), long);
    assert.equal(v.get('b.key'), FAKE);
    assert.deepEqual(new Set(v.values()), new Set([long, FAKE]));
  };
  same(vault);

  // 名稱或值不對：拒絕，原本的不動。
  await assert.rejects(vault.set('bad name', 'x'), /格式不對/);
  await assert.rejects(vault.set('__proto__', 'x'), /格式不對/);
  await assert.rejects(vault.set('b.key', 'a\nb'), /格式不對/);
  same(vault);

  const again = fileVault(dir);
  await again.load();
  same(again);
  // 重開之後再存一個：原本的還在。
  await again.set('c.key', 'three');
  const third = fileVault(dir);
  await third.load();
  assert.deepEqual(third.names(), ['a.key', 'b.key', 'c.key']);
  assert.equal(third.get('b.key'), FAKE);

  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  assert.ok(files.length >= 1);
  for (const file of files) {
    const raw = readFileSync(file);
    for (const value of [FAKE, 'old-value-3Jq8', long]) {
      for (const form of [Buffer.from(value, 'utf8'), Buffer.from(Buffer.from(value, 'utf8').toString('base64')), Buffer.from(value, 'utf16le')]) assert.equal(raw.indexOf(form), -1);
    }
    const check = platform.checkPrivate(file, 'file');
    assert.equal(check.ok, true, check.detail);
  }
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
  const vault = platform.createVault(file, quiet);
  await vault.load();
  assert.equal(vault.kind, 'protected');
  const started = Date.now();
  await vault.set('sinopac.api-key', FAKE);
  t.diagnostic(`存一把要 ${Date.now() - started} 毫秒`);
  const raw = readFileSync(file, 'utf8');
  assert.ok(!raw.includes(FAKE) && !raw.includes(plain));
  const check = platform.checkPrivate(file, 'file');
  assert.equal(check.ok, true, check.detail);
  const again = platform.createVault(file, quiet);
  await again.load();
  assert.equal(again.get('sinopac.api-key'), FAKE);
});
