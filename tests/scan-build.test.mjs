// tools/scan-build.mjs：打包的輸出的外流檢查（骨架 4-14 的後半）。測試裡的位址在執行時才組出來，這個檔本身不含位址。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanText } from '../tools/leak-scan.mjs';
import { scanBuild } from '../tools/scan-build.mjs';

const SCRIPT = fileURLToPath(new URL('../tools/scan-build.mjs', import.meta.url));
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tempBuild = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'scan-build-'));
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
};
// 私人網路的網域（Tailscale 的 MagicDNS 那種：主機名稱、tail 加幾個字、ts、net 四段），執行時才組出來
const privateHost = `${['w', 's', 's'].join('')}:/${'/'}${['pc', ['tail', '0a1b'].join(''), 'ts', 'net'].join('.')}`;

test('子資料夾裡打包的程式有私人網路的網域：擋下，只印位置與規則', () => {
  const dir = tempBuild({ 'index.html': '<!doctype html>', 'assets/app-x.js': `const a=1;const u="${privateHost}/ws";` });
  const { found, files } = scanBuild(dir);
  assert.equal(files, 2);
  assert.ok(found.length >= 1);
  for (const f of found) assert.deepEqual([f.file, f.finding.rule], ['assets/app-x.js', 'server']);
  const run = spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /assets\/app-x\.js:1/);
  assert.doesNotMatch(run.stderr + run.stdout, /ts\.net/);
});

test('壓縮過的程式裡像金鑰的指定與亂的長字串不算（原始碼已經擋過）；圖示不讀', () => {
  const minified = 'var e={token:"q8Zr2LmX0vB7nP4kT1sW9yD3",secret:"aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gI"};'; // leak-ok: 自編的假值，測試壓縮過的程式不算
  assert.ok(scanText(minified, { path: 'vendor-y.js' }).some((f) => f.rule === 'assigned-secret'), '這一行本來會命中');
  const dir = tempBuild({ 'assets/vendor-y.js': minified, 'icons/icon.png': `\u0089PNG${privateHost}` });
  assert.deepEqual(scanBuild(dir).found, []);
  assert.equal(spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' }).status, 0);
});

test('私人字詞清單有錯：算失敗，不當成沒有清單', () => {
  const dir = tempBuild({ 'index.html': '<!doctype html>' });
  const run = spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_REMOTE: 'true', LEAK_SCAN_WORDS: 'abc' } });
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /私人字詞清單有錯/);
});

test('空的資料夾（還沒打包）算失敗', () => {
  const dir = tempBuild({});
  assert.equal(spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' }).status, 1);
});
