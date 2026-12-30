// 控制面板連過主機之後的視窗（installer/istock-panel.ps1、istock-panel-host.ps1）：在 Windows PowerShell 真的畫出每一種畫面，
// 再真的經標準輸入輸出和一個小程式說一次話（中文、路徑有空白）。畫面的字與按鈕怎麼決定的在 panel-ui.test.mjs。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scenes } from './panel-scenes.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const windowsOnly = { skip: process.platform === 'win32' ? false : '只在 Windows 跑' };

const panel = (base, args) => new Promise((resolve) => {
  const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(base, 'installer', 'istock-panel.ps1'), ...args], { cwd: base, timeout: 120_000 });
  let out = '';
  for (const stream of [child.stdout, child.stderr]) { stream.setEncoding('utf8'); stream.on('data', (text) => { out += text; }); }
  child.on('close', (code) => { resolve({ code, out }); });
});

test('每一種畫面都在 Windows PowerShell 畫得出來', windowsOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'istock-panel-scenes-'));
  try {
    const waiting = await scenes();
    const draw = async () => {
      for (let one = waiting.shift(); one; one = waiting.shift()) {
        const { name, list, ...scene } = one;
        const id = name.slice(0, 2);
        const [json, png] = [join(dir, `${id}.json`), join(dir, `${id}.png`)];
        writeFileSync(json, JSON.stringify(scene));
        const { code, out } = await panel(REPO, ['-Scene', json, '-Snapshot', png, ...(list ? ['-View', 'Devices'] : []), ...(scene.view.tabs ? [] : ['-Preview', 'Running'])]);
        assert.equal(code, 0, `${name}：${out}`);
        const tab = scene.view.tabs?.[scene.side];
        // 中文經主控台的字碼頁可能變亂碼：只比數量與英文。
        if (tab) assert.ok(out.includes(`|power=${tab.power ? 'act' : 'none'}|update=${tab.update ? 'True' : 'False'}|`), `${name}：${out}`);
        if (tab) assert.ok(out.includes(`|tabs=Visible|extra=${tab.blocks.length}|`), `${name}：${out}`);
        const fields = (scene.page?.blocks ?? []).filter((block) => block.kind === 'input' || block.kind === 'check').map((block) => block.id);
        if (scene.page) assert.ok(out.includes(`/${scene.page.blocks.length}|`) && out.trim().endsWith(`|fields=${fields.join(',')}`), `${name}：${out}`);
        if (list) assert.ok(out.includes('|devices=2|code=K7MP 4QRW|'), `${name}：${out}`);
        const bytes = readFileSync(png);
        assert.equal(bytes.subarray(1, 4).toString('latin1'), 'PNG');
        if (['36', '37', '41', '55'].includes(id)) console.log(`SHOT ${id} ${bytes.toString('base64')}`);
        assert.ok(bytes.length > 5000, `${name} 只有 ${bytes.length} 位元組`);
      }
    };
    await Promise.all([draw(), draw(), draw()]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('面板和小程式真的說一次話：送得到中文與填的字，讀得到樣子與頁面，關掉標準輸入它就結束', windowsOnly, async () => {
  const root = mkdtempSync(join(tmpdir(), 'istock-panel-live-'));
  const base = join(root, '安裝 測試');
  try {
    mkdirSync(join(base, 'installer'), { recursive: true });
    for (const file of ['istock-panel.ps1', 'istock-panel-host.ps1']) cpSync(join(REPO, 'installer', file), join(base, 'installer', file));
    cpSync(join(REPO, 'assets', 'icons'), join(base, 'assets', 'icons'), { recursive: true });
    const [scene] = await scenes();
    writeFileSync(join(base, 'fake.mjs'), `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const say = (event) => { process.stdout.write(JSON.stringify(event) + '\\n'); };
say({ event: 'view', view: ${JSON.stringify({ ...scene.view, first: 'pc' })} });
for await (const raw of createInterface({ input: process.stdin })) {
  const line = raw.replace(/^\\uFEFF/, '');
  appendFileSync(new URL('./got.txt', import.meta.url), line + '\\n');
  const { id, args } = JSON.parse(line);
  say({ event: 'page', page: null, side: 'host' });
  // 要做一陣子的：等面板打開別的頁再回答。
  if (args.act === 'hand-back') { setTimeout(() => { say({ id, ok: true, result: { page: null, side: 'pc' } }); }, 3000); continue; }
  say({ id, ok: true, result: { page: { title: 'T', blocks: [{ kind: 'text', text: args.args.word }, { kind: 'input', id: 'dir', label: '資料夾', folder: true }] } } });
}
`);
    writeFileSync(join(base, 'installer', 'istock-host.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0..\\fake.mjs" %*\r\n`);
    const json = join(root, 'live.json');
    writeFileSync(json, JSON.stringify({ live: { act: 'open', args: { page: 'more', word: '換到這台電腦 😀', same: ['sinopac-S1'] } } }));
    const { code, out } = await panel(base, ['-Scene', json]);
    assert.equal(code, 0, out);
    assert.ok(out.includes('|page=T/2|side=host|exited=True/False|fields=dir'), out);
    assert.deepEqual(JSON.parse(readFileSync(join(base, 'got.txt'), 'utf8').trim()), { id: 1, cmd: 'press', args: { act: 'open', args: { page: 'more', word: '換到這台電腦 😀', same: ['sinopac-S1'] } } }, '只有一項的清單也還是清單');
    // 換到一半打開別的頁填字：做完的回答不會把它關掉，也不會換到另一台的分頁。
    writeFileSync(json, JSON.stringify({ live: { act: 'hand-back', args: {}, page: { title: 'KEEP', blocks: [{ kind: 'input', id: 'address', label: '網址' }] } } }));
    const other = await panel(base, ['-Scene', json]);
    assert.ok(other.out.includes('|page=KEEP/1|side=host|exited=True/False|fields=address'), other.out);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
