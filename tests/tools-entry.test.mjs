// tools/ 底下會直接執行的程式，判斷「是不是直接執行」時兩邊都要換成真正的路徑再比：只比字面時，經符號連結或
// Windows 的 junction 執行就什麼都不做、exit 0（骨架第 1 段 pnpm check、第 2 段探針的獨立查核都抓到這一類）。
// 這裡列舉 tools/ 裡每個 .mjs，用到 process.argv[1] 與 import.meta.url 的，都要用 realpathSync 比兩邊。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const temps = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(path);
    return entry.name.endsWith('.mjs') ? [path] : [];
  });
}

test('tools/ 裡判斷「直接執行」的程式都用真正的路徑比兩邊', () => {
  const offenders = [];
  let checked = 0;
  for (const file of walk(join(REPO, 'tools'))) {
    const text = readFileSync(file, 'utf8');
    if (!text.includes('process.argv[1]') || !text.includes('import.meta.url')) continue;
    checked += 1;
    if (!/realpathSync\(process\.argv\[1\]\)\s*===\s*realpathSync\(fileURLToPath\(import\.meta\.url\)\)/.test(text)) {
      offenders.push(relative(REPO, file));
    }
  }
  assert.ok(checked >= 7, `只找到 ${checked} 支`);
  assert.deepEqual(offenders, []);
});

test('經符號連結執行 serve-shape：照樣有輸出', { skip: process.platform === 'win32' && '要建符號連結的權限' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'istock-link-'));
  temps.push(dir);
  const link = join(dir, 'repo');
  symlinkSync(REPO, link, 'dir');
  const result = spawnSync(process.execPath, [join(link, 'tools/probes/device/serve-shape.mjs'), '--stdin'], { input: '{"TCP":{}}', encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"TCP"/);
});
